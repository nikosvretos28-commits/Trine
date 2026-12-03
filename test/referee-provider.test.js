'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {
  clean, namesMatch, refereeFromEvent, matchScheduledEvent, summarizeStats
} = require('../providers/sofascore-referee');

test('normalizes accented and suffixed team names for fixture matching', () => {
  assert.equal(namesMatch('AEK Athens FC', 'AEK Athens'), true);
  assert.equal(namesMatch('PAOK', 'Olympiacos'), false);
  assert.equal(clean('Panathinaïkos'), 'panathinaikos');
});

test('matches only the correct home-away pairing within four hours', () => {
  const fixture = {
    home: { name: 'AEK Athens' }, away: { name: 'PAOK' },
    kickoffMs: Date.parse('2026-12-03T18:00:00Z')
  };
  const event = {
    homeTeam: { name: 'AEK' }, awayTeam: { name: 'PAOK FC' },
    startTimestamp: Date.parse('2026-12-03T19:00:00Z') / 1000
  };
  assert.equal(matchScheduledEvent(fixture, event), true);
  assert.equal(matchScheduledEvent(fixture, { ...event, homeTeam: event.awayTeam, awayTeam: event.homeTeam }), false);
  assert.equal(matchScheduledEvent(fixture, { ...event, startTimestamp: Date.parse('2026-12-04T03:00:00Z') / 1000 }), false);
});

test('keeps missing referee fields unavailable', () => {
  assert.deepEqual(refereeFromEvent({ referee: null }), null);
  assert.deepEqual(refereeFromEvent({ referee: { id: 77, name: 'Referee X', country: { name: 'Greece' } } }),
    { id: '77', name: 'Referee X', country: 'Greece' });
});

test('normalizes career card statistics without inventing missing values', () => {
  const result = summarizeStats({ statistics: [
    { tournament: { name: 'League A' }, appearances: 10, yellowCards: 40 },
    { tournament: { name: 'League B' }, appearances: 3, redCards: 1 }
  ] });
  assert.deepEqual(result.competitions[0], {
    tournament: 'League A', appearances: 10, yellowCards: 40,
    redCards: null, yellowRedCards: null, penalties: null
  });
});


// HTTP integration contract: exercise the actual /api/referees route with injected providers.
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createApp } = require('../server');

function get(port, pathName) {
  return new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port, path: pathName }, res => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', chunk => { body += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(body) }));
    }).on('error', reject);
  });
}

test('GET /api/referees returns fixture assignments and referee stats; disabled mode is explicit', async () => {
  const fixture = {
    eventId: 'espn-1', league: 'gre.1', kickoffMs: Date.parse('2026-12-03T18:00:00Z'),
    home: { id: '1', name: 'AEK Athens' }, away: { id: '2', name: 'PAOK' }
  };
  const provider = { async getFixtures(date) {
    assert.equal(date, '2026-12-03');
    return { fixtures: [fixture], okLeagues: ['gre.1'], failedLeagues: [] };
  } };
  const refereeProvider = {
    async getDailyAssignments(date, fixtures) {
      assert.equal(date, '2026-12-03');
      assert.equal(fixtures.length, 1);
      return [{ eventId: 'espn-1', referee: { id: '77', name: 'Referee X', country: 'Greece' }, status: 'assigned' }];
    },
    async getRefereeStats(id) {
      assert.equal(id, '77');
      return { competitions: [{ tournament: 'Greek Super League', appearances: 12, yellowCards: 50 }] };
    }
  };
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'trine-referee-'));
  const disabled = createApp({ provider, dataDir, nowFn: () => Date.parse('2026-12-03T07:00:00Z'), log: () => {} });
  const disabledPort = await disabled.start(0);
  try {
    const off = await get(disabledPort, '/api/referees?date=2026-12-03');
    assert.equal(off.status, 503);
    assert.equal(off.body.status, 'disabled');
  } finally { await disabled.stop(); }

  const enabled = createApp({ provider, refereeProvider, dataDir, nowFn: () => Date.parse('2026-12-03T07:00:00Z'), log: () => {} });
  const enabledPort = await enabled.start(0);
  try {
    const on = await get(enabledPort, '/api/referees?date=2026-12-03');
    assert.equal(on.status, 200);
    assert.equal(on.body.source, 'Sofascore (unofficial public web API)');
    assert.equal(on.body.assignments[0].referee.name, 'Referee X');
    assert.equal(on.body.refereeStats['77'].competitions[0].appearances, 12);
  } finally { await enabled.stop(); }
});
