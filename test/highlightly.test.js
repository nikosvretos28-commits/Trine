'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHighlightlyProvider, normalizeFixture, normalizeFinished, parseScore } = require('../providers/highlightly');
const { evaluateFixture, DEFAULTS } = require('../server');

// Every match below is SYNTHETIC TEST DATA, written only to check the adapter and the rules.
const NOW = Date.parse('2026-12-20T09:00:00Z');
const team = (id, name) => ({ id, name });
const match = (id, date, h, a, score, description) => ({
  id, date, league: { id: 235660, name: 'Test', season: 2026 }, homeTeam: team(h, 'T' + h), awayTeam: team(a, 'T' + a),
  state: { description, score: { current: score } }
});

test('score parsing and match normalisation', () => {
  assert.deepEqual(parseScore({ state: { score: { current: '2 - 1' } } }), [2, 1]);
  assert.equal(parseScore({ state: { score: { current: null } } }), null);
  assert.equal(normalizeFixture(match(1, '2026-12-20T15:00:00Z', 1, 2, null, 'Not started'), 'hl.ken.1').state, 'pre');
  assert.equal(normalizeFixture(match(2, '2026-12-20T15:00:00Z', 1, 2, '1 - 0', 'Finished'), 'hl.ken.1'), null);
  assert.equal(normalizeFixture(match(3, '2026-12-20T15:00:00Z', 1, 2, null, 'Postponed'), 'hl.ken.1'), null);
  const f = normalizeFinished(match(4, '2026-12-01T15:00:00Z', 1, 2, '1 - 1', 'Finished'), NOW);
  assert.deepEqual({ h: f.homeId, a: f.awayId, hg: f.hg, ag: f.ag }, { h: '1', a: '2', hg: 1, ag: 1 });
  assert.equal(normalizeFinished(match(5, '2026-12-01T15:00:00Z', 1, 2, null, 'Finished'), NOW), null);
  assert.equal(normalizeFinished(match(6, '2026-12-01T15:00:00Z', 1, 2, '1 - 0', 'Postponed'), NOW), null);
  assert.equal(normalizeFinished(match(7, '2027-01-01T15:00:00Z', 1, 2, '1 - 0', 'Finished'), NOW), null);
});

test('provider: fixtures for today, whole current season once, no old seasons, daily budget', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hl-'));
  const urls = [];
  const finished = Array.from({ length: 12 }, (_, i) => match(100 + i, `2026-1${i < 9 ? '0' : '1'}-0${(i % 9) + 1}T15:00:00Z`, i % 2 ? 1 : 2, i % 2 ? 2 : 1, '1 - 1', 'Finished'));
  const fetchImpl = async url => {
    urls.push(url);
    const q = new URL(url).searchParams;
    const data = q.get('date') ? [match(1, '2026-12-20T15:00:00Z', 1, 2, null, 'Not started')] : finished;
    return { ok: true, status: 200, json: async () => ({ data }) };
  };
  const leagues = { 'hl.ken.1': { id: 235660, name: 'x' } };
  const p = createHighlightlyProvider({ key: 'k', fetchImpl, dataDir: dir, nowFn: () => NOW, leagues, dailyCap: 5 });
  const fx = await p.getFixtures('2026-12-20');
  assert.equal(fx.fixtures.length, 1);
  assert.deepEqual(fx.okLeagues, ['hl.ken.1']);
  assert.deepEqual(fx.failedLeagues, []);
  assert.deepEqual(await p.getTeamMatches('hl.ken.1', '1', 2025), []);          // old season: no request
  const mine = await p.getTeamMatches('hl.ken.1', '1', 2026);
  assert.equal(mine.length, 12);
  await p.getTeamMatches('hl.ken.1', '2', 2026);                                  // second team: cached
  assert.equal(urls.length, 2);                                                   // 1 fixtures call + 1 season page
  const tight = createHighlightlyProvider({ key: 'k', fetchImpl, dataDir: dir, nowFn: () => NOW, leagues, dailyCap: 0 });
  await assert.rejects(() => tight.getFixtures('2026-12-20'), /daily budget/);
});

test('a Highlightly league with 3 draws in 7 for both teams produces a Book pick, history from the provider only', () => {
  const day = 86400000;
  const hist = (id, other, draws) => Array.from({ length: 14 }, (_, i) => ({
    id: `${id}-${i}`, date: NOW - (i + 1) * 5 * day, homeId: i % 2 ? id : String(other + i), awayId: i % 2 ? String(other + i) : id,
    hg: 1, ag: i < draws ? 1 : 0
  }));
  const fixture = { league: 'hl.ken.1', kickoff: '2026-12-20T15:00:00Z', home: { id: 'A', name: 'A' }, away: { id: 'B', name: 'B' } };
  const draws = hist('A', 100, 6), awayD = hist('B', 200, 6);
  const r = evaluateFixture(fixture, draws, awayD, NOW, DEFAULTS);
  assert.equal(r.reason, 'ok');
  assert.ok(r.book, 'both teams draw 6 of 14: Book pick');
  const dry = evaluateFixture(fixture, hist('A', 100, 0), hist('B', 200, 0), NOW, DEFAULTS);
  assert.equal(dry.book, null);
});

test('African leagues need 4 home/away games in the season, other leagues still 6', () => {
  const day = 86400000;
  // 5 home games for the home team, 5 away games for the away team: enough for hl.*, not for the others
  const games = (id, home) => Array.from({ length: 10 }, (_, i) => ({
    id: `${id}-${i}`, date: NOW - (i + 1) * 4 * day, homeId: (i % 2 === 0) === home ? id : `x${i}`, awayId: (i % 2 === 0) === home ? `x${i}` : id, hg: 1, ag: 1
  }));
  const mk = league => ({ league, kickoff: '2026-12-20T15:00:00Z', home: { id: 'A', name: 'A' }, away: { id: 'B', name: 'B' } });
  const h = games('A', true), a = games('B', false);
  assert.notEqual(evaluateFixture(mk('hl.ken.1'), h, a, NOW, DEFAULTS).reason, 'insufficient');
  assert.equal(evaluateFixture(mk('eng.1'), h, a, NOW, DEFAULTS).missing.includes('season'), true);
});

test('results: Highlightly settles its own leagues, ESPN-style providers keep theirs, nothing is looked up twice', async () => {
  const { createHighlightlyProvider } = require('../providers/highlightly');
  const urls = [];
  const day = [
    match(10, '2026-12-21T12:00:00Z', 1, 2, '1 - 1', 'Finished'),
    match(11, '2026-12-21T13:00:00Z', 3, 4, null, 'Postponed')
  ];
  const fetchImpl = async url => { urls.push(url); return { ok: true, status: 200, json: async () => ({ data: day }) }; };
  const leagues = { 'hl.ken.1': { id: 235660, name: 'x' } };
  const p = createHighlightlyProvider({ key: 'k', fetchImpl, dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'hl-')), nowFn: () => NOW + 2 * 86400000, leagues });
  const r = await p.getResults('2026-12-21', ['hl.ken.1', 'eng.1']);
  assert.deepEqual(r.map(x => x.status).sort(), ['final', 'void']);
  assert.deepEqual(r.find(x => x.status === 'final'), { league: 'hl.ken.1', kickoffMs: Date.parse('2026-12-21T12:00:00Z'), home: 'T1', away: 'T2', status: 'final', hg: 1, ag: 1 });
  assert.equal(p.handlesLeague('eng.1'), false);
  const before = urls.length;
  await p.getResults('2026-12-21', ['hl.ken.1']);
  assert.equal(urls.length, before, 'second look-up is served from the cache');

  const { lookupResults } = require('../server');
  const calls = [];
  const espn = { name: 'espn', async getResults(d, l) { calls.push(['espn', l]); return []; } };
  const hl = { name: 'hl', handlesLeague: l => l.startsWith('hl.'), async getResults(d, l) { calls.push(['hl', l]); return [{ league: 'hl.ken.1' }]; } };
  const out = await lookupResults([espn, hl], '2026-12-21', ['eng.1', 'hl.ken.1']);
  assert.deepEqual(calls, [['espn', ['eng.1']], ['hl', ['hl.ken.1']]]);
  assert.equal(out.length, 1);
});

test('requests run one at a time, and a 429 is retried instead of skipping the league', async () => {
  let running = 0, peak = 0, calls = 0;
  const fetchImpl = async () => {
    running += 1; peak = Math.max(peak, running); calls += 1;
    await new Promise(r => setTimeout(r, 5));
    running -= 1;
    if (calls === 1) return { ok: false, status: 429, headers: { get: () => '0.01' }, json: async () => ({}) };
    return { ok: true, status: 200, json: async () => ({ data: [] }) };
  };
  const p = createHighlightlyProvider({ key: 'k', fetchImpl, dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'hl-')), nowFn: () => NOW, gapMs: 1 });
  const [a, b] = await Promise.all([p.getFixtures('2026-12-20'), p.getFixtures('2026-12-20')]);
  assert.equal(peak, 1, 'never two requests at once');
  assert.ok(calls >= 3, 'the 429 was retried');
  assert.deepEqual([a.fixtures.length, b.fixtures.length], [0, 0]);
});
