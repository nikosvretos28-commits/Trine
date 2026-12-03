'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const {
  createSofascoreRefereeProvider, clean, namesMatch, refereeFromEvent,
  matchScheduledEvent, summarizeStats
} = require('../providers/sofascore-referee');
const { createApp } = require('../server');

const kickoffMs = Date.parse('2026-12-03T18:00:00Z');
const fixture = {
  eventId: 'espn-1', kickoffMs,
  home: { id: '1', name: 'PAOK' }, away: { id: '2', name: 'AEK Athens' }
};
const event = (overrides = {}) => ({
  id: 987, startTimestamp: kickoffMs / 1000,
  homeTeam: { name: 'PAOK FC' }, awayTeam: { name: 'AEK' },
  referee: { id: 44, name: 'Example Referee', country: { name: 'Greece' } },
  ...overrides
});
const response = (body, status = 200) => ({
  ok: status >= 200 && status < 300, status, json: async () => body
});

test('normalizes names and matches the correct scheduled fixture', () => {
  assert.equal(clean('PAOK FC'), 'paok');
  assert.equal(namesMatch('AEK Athens', 'AEK'), true);
  assert.equal(matchScheduledEvent(fixture, event()), true);
  assert.equal(matchScheduledEvent(fixture, event({ startTimestamp: kickoffMs / 1000 + 20000 })), false);
  assert.equal(matchScheduledEvent(fixture, event({ awayTeam: { name: 'Olympiacos' } })), false);
});

test('extracts referee only when id and name are present', () => {
  assert.deepEqual(refereeFromEvent(event()), { id: '44', name: 'Example Referee', country: 'Greece' });
  assert.equal(refereeFromEvent(event({ referee: { name: 'Missing ID' } })), null);
  assert.equal(refereeFromEvent(event({ referee: null })), null);
});

test('summarizes available referee statistics and preserves missing values as null', () => {
  assert.deepEqual(summarizeStats({ statistics: [{
    tournament: { name: 'Greek Super League' }, appearances: 10,
    yellowCards: 42, redCards: 2, yellowRedCards: 1, penalties: 3
  }, { tournament: { name: 'Cup' } }] }), {
    competitions: [
      { tournament: 'Greek Super League', appearances: 10, yellowCards: 42, redCards: 2, yellowRedCards: 1, penalties: 3 },
      { tournament: 'Cup', appearances: null, yellowCards: null, redCards: null, yellowRedCards: null, penalties: null }
    ]
  });
  assert.deepEqual(summarizeStats({}), { competitions: [] });
});

test('provider fetches assignments and referee statistics from the expected endpoints', async () => {
  const calls = [];
  const fetchImpl = async url => {
    calls.push(url);
    if (url.includes('/scheduled-events/')) return response({ events: [event()] });
    if (url.includes('/referee/44/statistics')) return response({ statistics: [{ appearances: 10, yellowCards: 42 }] });
    throw new Error('unexpected URL');
  };
  const provider = createSofascoreRefereeProvider({ fetchImpl });
  const assignments = await provider.getDailyAssignments('2026-12-03', [fixture]);
  assert.equal(assignments.length, 1);
  assert.equal(assignments[0].status, 'assigned');
  assert.equal(assignments[0].sofascoreEventId, '987');
  assert.equal(assignments[0].referee.id, '44');
  assert.deepEqual(await provider.getRefereeStats('44'), {
    competitions: [{ tournament: null, appearances: 10, yellowCards: 42, redCards: null, yellowRedCards: null, penalties: null }]
  });
  assert.equal(calls.length, 2);
  assert.match(calls[0], /scheduled-events\/2026-12-03$/);
  assert.match(calls[1], /referee\/44\/statistics$/);
});

test('provider distinguishes missing and ambiguous matches and surfaces HTTP errors', async () => {
  const provider = createSofascoreRefereeProvider({
    fetchImpl: async () => response({ events: [event(), event({ id: 988 })] })
  });
  const [ambiguous] = await provider.getDailyAssignments('2026-12-03', [fixture]);
  assert.equal(ambiguous.status, 'ambiguous_match');
  assert.equal(ambiguous.referee, null);

  const missing = createSofascoreRefereeProvider({ fetchImpl: async () => response({ events: [] }) });
  assert.equal((await missing.getDailyAssignments('2026-12-03', [fixture]))[0].status, 'not_found');

  const failing = createSofascoreRefereeProvider({ fetchImpl: async () => response({}, 503) });
  await assert.rejects(() => failing.getDailyAssignments('2026-12-03', [fixture]), /HTTP 503/);
});

function request(port, path) {
  return new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port, path }, res => {
      let body = '';
      res.on('data', chunk => { body += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(body) }));
    }).on('error', reject);
  });
}

test('HTTP /api/referees returns assignments and statistics, or an explicit disabled status', async () => {
  const provider = {
    async getFixtures() { return { fixtures: [fixture], okLeagues: [], failedLeagues: [] }; }
  };
  const refereeProvider = {
    async getDailyAssignments() {
      return [{ eventId: 'espn-1', referee: { id: '44', name: 'Example Referee' }, status: 'assigned' }];
    },
    async getRefereeStats() { return { competitions: [{ appearances: 10 }] }; }
  };
  const app = createApp({
    provider, refereeProvider, nowFn: () => Date.parse('2026-12-03T12:00:00Z'),
    dataDir: '/tmp/trine-referee-test-' + process.pid, log: () => {}
  });
  const port = await app.start(0);
  try {
    const result = await request(port, '/api/referees?date=2026-12-03');
    assert.equal(result.status, 200);
    assert.equal(result.body.source, 'Sofascore (unofficial public web API)');
    assert.equal(result.body.assignments[0].referee.name, 'Example Referee');
    assert.equal(result.body.refereeStats['44'].competitions[0].appearances, 10);
  } finally {
    await app.stop();
  }

  const disabled = createApp({
    provider, refereeProvider: null,
    nowFn: () => Date.parse('2026-12-03T12:00:00Z'),
    dataDir: '/tmp/trine-referee-disabled-' + process.pid, log: () => {}
  });
  const disabledPort = await disabled.start(0);
  try {
    const result = await request(disabledPort, '/api/referees');
    assert.equal(result.status, 503);
    assert.equal(result.body.status, 'disabled');
  } finally {
    await disabled.stop();
  }
});
