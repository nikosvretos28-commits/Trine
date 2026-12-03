'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  createFootballDataProvider, normalizeFixture, normalizeFinished, shiftDate
} = require('../providers/football-data');

const response = (body, status = 200, retryAfter = null) => ({
  ok: status >= 200 && status < 300,
  status,
  headers: { get(name) { return name.toLowerCase() === 'retry-after' ? retryAfter : null; } },
  json: async () => body
});
const scheduled = (id, utcDate = '2026-12-03T19:00:00Z', code = 'PL') => ({
  id, utcDate, status: 'TIMED',
  competition: { code },
  homeTeam: { id: 64, name: 'Liverpool FC' },
  awayTeam: { id: 65, name: 'Manchester City FC' }
});
const finished = (id, team = 64) => ({
  id, utcDate: '2025-05-01T19:00:00Z', status: 'FINISHED',
  homeTeam: { id: team, name: 'Liverpool FC' },
  awayTeam: { id: 65, name: 'Manchester City FC' },
  score: { fullTime: { home: 2, away: 1 } }
});

test('normalizes only valid pre-match fixtures and finished score records', () => {
  const f = normalizeFixture(scheduled(10), 'eng.1');
  assert.equal(f.eventId, '10');
  assert.equal(f.home.id, '64');
  assert.equal(f.state, 'pre');
  assert.equal(normalizeFixture({ ...scheduled(11), status: 'IN_PLAY' }, 'eng.1'), null);
  assert.deepEqual(normalizeFinished(finished(20)), {
    id: '20', date: Date.parse('2025-05-01T19:00:00Z'),
    homeId: '64', awayId: '65', hg: 2, ag: 1
  });
  assert.equal(normalizeFinished({ ...finished(21), status: 'SCHEDULED' }), null);
  assert.equal(normalizeFinished({ ...finished(22), score: { fullTime: { home: null, away: 1 } } }), null);
});

test('uses an Athens-safe date range and returns only first-division fixtures for that Athens day', async () => {
  const calls = [];
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'trine-football-data-'));
  const provider = createFootballDataProvider({
    apiKey: 'synthetic-token', dataDir, minIntervalMs: 0,
    fetchImpl: async (url, options) => {
      calls.push({ url, options });
      if (url.endsWith('/competitions')) return response({ competitions: [
        { code: 'PL' }, { code: 'BL1' }, { code: 'ELC' }
      ] });
      return response({ matches: [
        scheduled(1, '2026-12-02T22:30:00Z', 'PL'),
        scheduled(2, '2026-12-03T19:00:00Z', 'PL'),
        scheduled(3, '2026-12-04T00:30:00Z', 'PL'),
        scheduled(4, '2026-12-03T19:00:00Z', 'ELC'),
        { ...scheduled(5), status: 'IN_PLAY' }
      ] });
    }
  });
  const result = await provider.getFixtures('2026-12-03');
  assert.deepEqual(result.fixtures.map(x => x.eventId), ['1', '2']);
  assert.ok(calls.some(x => /dateFrom=2026-12-02&dateTo=2026-12-04/.test(x.url)));
  assert.ok(calls.every(x => x.options.headers['X-Auth-Token'] === 'synthetic-token'));
  assert.ok(result.okLeagues.includes('eng.1'));
  assert.ok(!result.okLeagues.includes('eng.2'));
  assert.ok(result.failedLeagues.includes('gre.1'));
});

test('shares and persists one competition-season archive across teams', async () => {
  let seasonCalls = 0;
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'trine-football-history-'));
  const provider = createFootballDataProvider({
    apiKey: 'synthetic-token', dataDir, minIntervalMs: 0,
    nowFn: () => Date.parse('2026-12-03T12:00:00Z'),
    fetchImpl: async url => {
      if (url.endsWith('/competitions')) return response({ competitions: [{ code: 'PL' }] });
      if (url.includes('/competitions/PL/matches?season=2025')) {
        seasonCalls += 1;
        return response({ matches: [finished(1, 64), finished(2, 70)] });
      }
      throw new Error('Unexpected URL: ' + url);
    }
  });
  const [a, b] = await Promise.all([
    provider.getTeamMatches('eng.1', '64', 2025),
    provider.getTeamMatches('eng.1', '70', 2025)
  ]);
  assert.equal(seasonCalls, 1);
  assert.deepEqual(a.map(x => x.id), ['1']);
  assert.deepEqual(b.map(x => x.id), ['2']);

  const secondProcess = createFootballDataProvider({
    apiKey: 'synthetic-token', dataDir, minIntervalMs: 0,
    fetchImpl: async () => { throw new Error('disk cache should be used'); }
  });
  assert.deepEqual((await secondProcess.getTeamMatches('eng.1', '64', 2025)).map(x => x.id), ['1']);
});

test('fails explicitly without a token and preserves provider rate-limit information', async () => {
  const missing = createFootballDataProvider({ apiKey: '', minIntervalMs: 0 });
  await assert.rejects(() => missing.getFixtures('2026-12-03'), /FOOTBALL_DATA_TOKEN is not configured/);
  const limited = createFootballDataProvider({
    apiKey: 'synthetic-token', minIntervalMs: 0,
    fetchImpl: async () => response({}, 429, '30')
  });
  await assert.rejects(() => limited.getFixtures('2026-12-03'), /HTTP 429.*Retry-After 30s/);
});

test('shifts date boundaries without changing the Athens date contract', () => {
  assert.equal(shiftDate('2026-12-03', -1), '2026-12-02');
  assert.equal(shiftDate('2026-12-31', 1), '2027-01-01');
});

test('the browser page script remains syntactically valid after adding referee cards', () => {
  const vm = require('node:vm');
  const html = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');
  const start = html.indexOf('<script>');
  const end = html.indexOf('</script>', start);
  assert.ok(start >= 0 && end > start, 'inline application script exists');
  assert.doesNotThrow(() => new vm.Script(html.slice(start + 8, end)));
});
