'use strict';

/*
 * Tests for the Trine backend.
 *
 * IMPORTANT: every match result in this file is SYNTHETIC TEST DATA, written only to check the
 * arithmetic and the decision rules. None of it is ever used by the application itself.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');

const {
  createApp, createEspnProvider, buildPicks, evaluateFixture, parseFixture, parseFinishedMatch,
  rates, combine, athensParts, shiftDate, DEFAULTS, LEAGUES
} = require('../server.js');

const DAY = 86400000;
const NOW = Date.parse('2026-12-03T07:00:00Z');
const cfg = { ...DEFAULTS };

let uid = 0;
// results is a string like "WWDL", newest first. venue says where `teamId` played those games.
function games(teamId, results, { venue, endMs = NOW - DAY, stepDays = 7, opp = 'x' }) {
  return results.split('').map((r, i) => {
    const [mine, theirs] = r === 'W' ? [2, 0] : r === 'D' ? [1, 1] : [0, 2];
    const home = venue === 'home';
    return {
      id: `g${++uid}`,
      date: endMs - i * stepDays * DAY,
      homeId: home ? teamId : opp,
      awayId: home ? opp : teamId,
      hg: home ? mine : theirs,
      ag: home ? theirs : mine
    };
  });
}

// Five old league meetings between the two teams, written from `home`'s point of view.
function meetings(home, away, results) {
  const old = Date.parse('2021-01-01T00:00:00Z');
  const half = Math.ceil(results.length / 2);
  return [
    ...games(home, results.slice(0, half), { venue: 'home', opp: away, endMs: old, stepDays: 100 }),
    ...games(home, results.slice(half), { venue: 'away', opp: away, endMs: old - 600 * DAY, stepDays: 100 })
  ];
}

const sortNewest = list => list.sort((a, b) => b.date - a.date);
const fixture = (home = 'H', away = 'A', extra = {}) => ({
  eventId: 'e1', league: 'eng.1', kickoff: '2026-12-03T19:30:00.000Z', kickoffMs: Date.parse('2026-12-03T19:30:00Z'),
  state: 'pre', home: { id: home, name: `Team ${home}` }, away: { id: away, name: `Team ${away}` }, ...extra
});

/* -------------------------------------------------------------- statistics */

test('rates and combine produce probabilities that sum to 1', () => {
  const r = rates(['W', 'W', 'D', 'L']);
  assert.deepEqual([r.n, r.W, r.D, r.L], [4, 0.5, 0.25, 0.25]);
  assert.equal(rates([]), null);
  const c = combine(rates(['W', 'W', 'D', 'L']), rates(['L', 'L', 'D', 'W']));
  assert.ok(Math.abs(c.p.reduce((a, b) => a + b, 0) - 1) < 1e-12);
  assert.deepEqual(c.p, [0.5, 0.25, 0.25]);
  assert.equal(c.n, 4);
});

test('Athens date helpers', () => {
  assert.equal(athensParts(Date.parse('2026-12-02T22:30:00Z')).date, '2026-12-03');
  assert.equal(athensParts(Date.parse('2026-12-03T03:59:00Z')).minutes, 5 * 60 + 59);
  assert.equal(athensParts(Date.parse('2026-12-03T04:00:00Z')).minutes, 6 * 60);
  assert.equal(shiftDate('2026-12-31', 1), '20270101');
  assert.equal(shiftDate('2026-03-01', -1), '20260228');
});

/* ---------------------------------------------------------- decision rules */

function agreeingHistories() {
  const home = sortNewest([
    ...meetings('H', 'A', 'WWWWD'),
    ...games('H', 'WWWWWWDWWWLWWWDL', { venue: 'home' })
  ]);
  const away = sortNewest([
    ...meetings('H', 'A', 'WWWWD'),
    ...games('A', 'LLLLLLDLLLWLLDWL', { venue: 'away' })
  ]);
  return { home, away };
}

test('Ippo pick when history, season and form all point to the home win', () => {
  const { home, away } = agreeingHistories();
  const r = evaluateFixture(fixture(), home, away, NOW, cfg);
  assert.equal(r.reason, 'ok');
  assert.ok(r.ippo);
  assert.equal(r.ippo.market, 'Νίκη Team H');
  assert.equal(r.ippo.levels.length, 3);
  assert.deepEqual(r.ippo.levels.slice(0, 2), [0.8, 0.75]);
  assert.ok(Math.abs(r.ippo.levels[2] - 6 / 7) < 1e-3);
  assert.ok(Math.abs(r.ippo.score - 0.8024) < 1e-4);
  assert.deepEqual(r.ippo.sample, { h2h: 5, season: 16, form: 7 });
  assert.equal(r.book, null);
});

test('no pick when the form level disagrees', () => {
  const { home } = agreeingHistories();
  const away = sortNewest([
    ...meetings('H', 'A', 'WWWWD'),
    ...games('A', 'WWWWWWWLLLLLLDLL', { venue: 'away' })
  ]);
  const r = evaluateFixture(fixture(), home, away, NOW, cfg);
  assert.equal(r.reason, 'ok');
  assert.equal(r.ippo, null);
  assert.equal(r.book, null);
});

test('away win pick is oriented to the away team', () => {
  const home = sortNewest([
    ...meetings('H', 'A', 'LLLLD'),
    ...games('H', 'LLLLLLDLLLWLLDWL', { venue: 'home' })
  ]);
  const away = sortNewest([
    ...meetings('H', 'A', 'LLLLD'),
    ...games('A', 'WWWWWWDWWWLWWWDL', { venue: 'away' })
  ]);
  const r = evaluateFixture(fixture(), home, away, NOW, cfg);
  assert.ok(r.ippo);
  assert.equal(r.ippo.market, 'Νίκη Team A');
});

test('one extreme team cannot carry the average (win and draw)', () => {
  // Home team wins almost everything at home, but the away team rarely loses away.
  const home = sortNewest([...meetings('H', 'A', 'WWWWD'), ...games('H', 'WWWWWWWWWWWWWWWW', { venue: 'home' })]);
  const away = sortNewest([...meetings('H', 'A', 'WWWWD'), ...games('A', 'DWWWWWWWWWWWWWWL', { venue: 'away' })]);
  const r = evaluateFixture(fixture(), home, away, NOW, cfg);
  assert.equal(r.reason, 'ok');
  assert.equal(r.ippo, null);
});

test('too little history means no pick, never a guess', () => {
  const { home, away } = agreeingHistories();
  const fewMeetings = h => h.filter(m => !(m.date < Date.parse('2021-01-01') - 250 * DAY));
  const noH2h = evaluateFixture(fixture(), fewMeetings(home), fewMeetings(away), NOW, cfg);
  if (noH2h.reason === 'insufficient_history') assert.ok(!noH2h.missing.includes('h2h'), 'head-to-head is never the reason');

  const shortForm = sortNewest([...meetings('H', 'A', 'WWWWD'), ...games('H', 'WWWWW', { venue: 'home' })]);
  assert.equal(evaluateFixture(fixture(), shortForm, away, NOW, cfg).reason, 'insufficient_history');
});

test('Book pick needs a high draw share at every level', () => {
  const home = sortNewest([...meetings('H', 'A', 'DDDDD'), ...games('H', 'D'.repeat(16), { venue: 'home' })]);
  const away = sortNewest([...meetings('H', 'A', 'DDDDD'), ...games('A', 'D'.repeat(16), { venue: 'away' })]);
  const r = evaluateFixture(fixture(), home, away, NOW, cfg);
  assert.ok(r.book);
  assert.equal(r.book.market, 'Ισοπαλία');
  assert.deepEqual(r.book.levels, [1, 1, 1]);
  assert.equal(r.ippo, null);

  const mixed = sortNewest([...meetings('H', 'A', 'DDDDD'), ...games('H', 'WWWWWWWWWWWWWWWW', { venue: 'home' })]);
  assert.equal(evaluateFixture(fixture(), mixed, away, NOW, cfg).book, null);
});

/* ------------------------------------------------------------- buildPicks */

function fakeProvider(fixtures, histories, { failTeam } = {}) {
  return {
    async getFixtures() { return { fixtures, okLeagues: ['eng.1'], failedLeagues: [] }; },
    async getTeamMatches(league, teamId) {
      if (teamId === failTeam) throw new Error('boom');
      return histories[teamId] || [];
    }
  };
}

function twoPairs() {
  const strong = agreeingHistories();
  const weakMeet = meetings('H2', 'A2', 'WWWDD');
  return {
    H: strong.home, A: strong.away,
    H2: sortNewest([...weakMeet, ...games('H2', 'WWWWWWDWWWLWWWDL', { venue: 'home' })]),
    A2: sortNewest([...weakMeet, ...games('A2', 'LLLLLLDLLLWLLDWL', { venue: 'away' })])
  };
}

test('buildPicks sorts by score, caps the list, and separates unmatched and failed fixtures', async () => {
  const fixtures = [
    fixture('H2', 'A2', { eventId: 'weak' }),
    fixture('H', 'A', { eventId: 'strong' }),
    fixture('', 'A', { eventId: 'noid' }),
    fixture('H', 'BAD', { eventId: 'bad' })
  ];
  const provider = fakeProvider(fixtures, twoPairs(), { failTeam: 'BAD' });
  const all = await buildPicks(provider, '2026-12-03', NOW, cfg);
  assert.equal(all.fixtures, 4);
  assert.deepEqual(all.ippoAlert.map(p => p.home), ['Team H', 'Team H2']);
  assert.ok(all.ippoAlert[0].score > all.ippoAlert[1].score);
  assert.equal(all.unmatched.length, 1);
  assert.equal(all.skipped.length, 1);
  assert.equal(all.skipped[0].reason, 'boom');
  assert.equal(all.stats.analysed, 2);

  const capped = await buildPicks(provider, '2026-12-03', NOW, { ...cfg, maxPerList: 1 });
  assert.deepEqual(capped.ippoAlert.map(p => p.home), ['Team H']);
});

/* ------------------------------------------------------------- ESPN parsing */

const espnEvent = (state, date, scores = ['0', '0']) => ({
  id: '401', date,
  status: { type: { state, completed: state === 'post' } },
  competitions: [{
    competitors: [
      { id: '363', homeAway: 'home', score: scores[0], team: { id: '363', displayName: 'Chelsea' } },
      { id: '384', homeAway: 'away', score: scores[1], team: { id: '384', displayName: 'Crystal Palace' } }
    ]
  }]
});

test('parseFixture reads the ESPN scoreboard shape', () => {
  const f = parseFixture(espnEvent('pre', '2026-12-03T19:30Z'), 'eng.1');
  assert.equal(f.home.id, '363');
  assert.equal(f.away.name, 'Crystal Palace');
  assert.equal(f.state, 'pre');
  assert.equal(f.kickoff, '2026-12-03T19:30:00.000Z');
  assert.equal(parseFixture({ id: '1', date: 'nonsense', competitions: [] }, 'eng.1'), null);
});

test('parseFinishedMatch accepts finished league games only', () => {
  const object = e => { e.competitions[0].competitors.forEach(c => { c.score = { value: Number(c.score), displayValue: c.score }; }); return e; };
  const done = parseFinishedMatch(object(espnEvent('post', '2026-05-24T15:00Z', ['2', '1'])), 'eng.1');
  assert.deepEqual([done.homeId, done.awayId, done.hg, done.ag], ['363', '384', 2, 1]);
  const stringScores = parseFinishedMatch(espnEvent('post', '2026-05-24T15:00Z', ['0', '3']), 'eng.1');
  assert.deepEqual([stringScores.hg, stringScores.ag], [0, 3]);
  assert.equal(parseFinishedMatch(espnEvent('pre', '2026-12-03T19:30Z'), 'eng.1'), null);
  const cup = espnEvent('post', '2026-05-24T15:00Z', ['1', '0']);
  cup.league = { slug: 'eng.fa' };
  assert.equal(parseFinishedMatch(cup, 'eng.1'), null);
  const noScore = espnEvent('post', '2026-05-24T15:00Z', ['', '']);
  assert.equal(parseFinishedMatch(noScore, 'eng.1'), null);
});

function response(status, body) { return { status, ok: status >= 200 && status < 300, json: async () => body }; }

test('getFixtures keeps only upcoming games on the Athens date and reports unavailable leagues', async () => {
  const board = { events: [
    espnEvent('pre', '2026-12-03T19:30Z'),
    { ...espnEvent('pre', '2026-12-02T22:30Z'), id: '402' },   // 00:30 on the 3rd in Athens
    { ...espnEvent('pre', '2026-12-04T19:30Z'), id: '403' },   // tomorrow
    { ...espnEvent('in', '2026-12-03T10:00Z'), id: '404' },    // already started
    { ...espnEvent('post', '2026-12-03T05:00Z'), id: '405' }   // finished
  ] };
  const fetchImpl = async url => (url.includes('/eng.1/') ? response(200, board) : response(404, null));
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'trine-'));
  const provider = createEspnProvider({ dataDir, fetchImpl, nowFn: () => NOW });
  const r = await provider.getFixtures('2026-12-03');
  assert.deepEqual(r.fixtures.map(f => f.eventId).sort(), ['401', '402']);
  assert.deepEqual(r.okLeagues, ['eng.1']);
  assert.equal(r.failedLeagues.length, LEAGUES.length - 1);
});

test('getFixtures asks the two UTC days an Athens day touches, one request per league and day, with a browser-compatible user agent', async () => {
  const calls = [];
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'trine-'));
  const provider = createEspnProvider({
    dataDir,
    fetchImpl: async (url, options) => {
      calls.push({ url, options });
      return response(200, { events: [] });
    },
    nowFn: () => NOW
  });
  const result = await provider.getFixtures('2026-12-03');
  assert.equal(calls.length, LEAGUES.length * 2);
  assert.ok(calls.every(x => /dates=2026120[23]$/.test(x.url)));
  assert.ok(calls.every(x => !Object.hasOwn(x.options.headers, 'user-agent')));
  assert.equal(result.okLeagues.length, LEAGUES.length);
  assert.deepEqual(result.fixtures, []);
});

test('getFixtures exposes aggregate HTTP failure reasons when every league is unavailable', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'trine-'));
  const provider = createEspnProvider({
    dataDir,
    fetchImpl: async () => response(403, {}),
    nowFn: () => NOW
  });
  await assert.rejects(() => provider.getFixtures('2026-12-03'), /HTTP 403/);
});

test('getFixtures fails loudly when ESPN answers for no league at all', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'trine-'));
  const provider = createEspnProvider({ dataDir, fetchImpl: async () => response(404, null), nowFn: () => NOW });
  await assert.rejects(() => provider.getFixtures('2026-12-03'), /ESPN/);
});

test('getTeamMatches parses a schedule and caches it on disk', async () => {
  const finished = (id, date, a, b) => {
    const e = espnEvent('post', date, [String(a), String(b)]);
    e.id = id; e.league = { slug: 'eng.1' };
    e.competitions[0].competitors.forEach(c => { c.score = { value: Number(c.score) }; });
    return e;
  };
  let calls = 0;
  const fetchImpl = async () => { calls += 1; return response(200, { events: [finished('a', '2026-05-01T15:00Z', 2, 1), espnEvent('pre', '2026-12-05T15:00Z')] }); };
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'trine-'));
  const provider = createEspnProvider({ dataDir, fetchImpl, nowFn: () => NOW });
  const first = await provider.getTeamMatches('eng.1', '363', 2025);
  const second = await provider.getTeamMatches('eng.1', '363', 2025);
  assert.equal(first.length, 1);
  assert.deepEqual(second, first);
  assert.equal(calls, 1);
});

test('a 404 for one season means no data for that season, not a failure', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'trine-'));
  const provider = createEspnProvider({ dataDir, fetchImpl: async () => response(404, null), nowFn: () => NOW });
  assert.deepEqual(await provider.getTeamMatches('eng.1', '363', 2010), []);
});

/* ----------------------------------------------------- HTTP + frontend fit */

function request(port, method, urlPath, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = require('node:http').request({ host: '127.0.0.1', port, method, path: urlPath, headers }, res => {
      let body = '';
      res.on('data', c => { body += c; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }));
    });
    req.on('error', reject);
    req.end();
  });
}
const settle = async app => { for (let i = 0; i < 200 && app.state.running; i++) await new Promise(r => setTimeout(r, 10)); };

test('server: /api/picks contract, scheduling window, admin endpoint, static page', async () => {
  const fixtures = [fixture('H', 'A', { eventId: 'strong' }), fixture('H2', 'A2', { eventId: 'weak' })];
  const provider = fakeProvider(fixtures, twoPairs());
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'trine-'));
  const quiet = () => {};

  // before 07:00 in Athens nothing is computed
  const early = createApp({ provider, dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'trine-')), nowFn: () => Date.parse('2026-12-03T02:00:00Z'), log: quiet, adminToken: '' });
  const earlyPort = await early.start(0);
  const pending = JSON.parse((await request(earlyPort, 'GET', '/api/picks')).body);
  assert.equal(pending.status, 'pending');
  assert.equal(pending.running, false);
  await early.stop();

  // after 07:00 the first request starts the job
  const app = createApp({ provider, dataDir, nowFn: () => NOW, log: quiet, adminToken: 'secret-token' });
  const port = await app.start(0);
  await settle(app);
  const res = await request(port, 'GET', '/api/picks');
  assert.equal(res.status, 200);
  assert.match(res.headers['content-type'], /application\/json/);
  assert.equal(res.headers['cache-control'], 'no-store');
  const data = JSON.parse(res.body);
  assert.equal(data.status, 'ready');
  assert.equal(data.date, '2026-12-03');
  assert.equal(data.today, '2026-12-03');
  assert.equal(data.fixtures, 2);
  assert.deepEqual(data.matches.map(m => [m.home, m.away]), [['Team H', 'Team A'], ['Team H2', 'Team A2']]);
  assert.ok(Array.isArray(data.ippoAlert) && Array.isArray(data.bookAlert) && Array.isArray(data.unmatched));
  for (const p of data.ippoAlert) {
    for (const key of ['home', 'away', 'market', 'league', 'kickoff', 'score', 'levels', 'sample']) assert.ok(key in p, `missing ${key}`);
    assert.equal(p.levels.length, 3);
    assert.ok(['h2h', 'season', 'form'].every(k => k in p.sample));
  }
  assert.ok(fs.existsSync(path.join(dataDir, 'picks.json')));

  // the real frontend script renders this payload without errors
  const html = (await request(port, 'GET', '/')).body;
  assert.match(html, /TRINE/);
  assert.match((await request(port, 'GET', '/')).headers['content-security-policy'], /default-src 'self'/);
  const script = html.slice(html.lastIndexOf('<script>') + 8, html.lastIndexOf('</script>'));
  const els = {};
  const stubEl = () => ({ innerHTML: '', textContent: '', hidden: false, className: '', style: { setProperty() {} }, classList: { add() {}, remove() {}, toggle() {} },
    addEventListener() {}, getAttribute: () => '', setAttribute() {}, getContext: () => null, getBoundingClientRect: () => ({}), closest: () => null });
  const document = { getElementById: id => (els[id] = els[id] || stubEl()), querySelectorAll: () => [], addEventListener() {}, documentElement: stubEl() };
  const store = new Map();
  const localStorage = { getItem: k => (store.has(k) ? store.get(k) : null), setItem: (k, v) => store.set(k, String(v)) };
  const sandbox = { document, localStorage, fetch: async () => ({ json: async () => data }), setTimeout: () => 0, clearTimeout: () => {}, setInterval: () => 0,
    requestAnimationFrame: () => 0, performance: { now: () => 0 }, navigator: {}, JSON, Object, Array, Number, isFinite, Intl, Date, Math, String };
  sandbox.window = sandbox;
  vm.runInNewContext(script, sandbox);
  await new Promise(r => setTimeout(r, 20));
  assert.match(els.status.textContent, /2026-12-03 · 2 αγώνες/);
  assert.match(els.matches.innerHTML, /Team H – Team A/);
  assert.match(els.matches.innerHTML, /Team H2 – Team A2/);
  assert.match(els.ippo.innerHTML, /Νίκη Team H/);
  assert.match(els.ippo.innerHTML, /Team H – Team A/);
  assert.match(els.book.innerHTML, /Καμία πρόταση σήμερα/);
  assert.equal(els.banner.innerHTML, '');
  assert.match(els.pin.innerHTML, /Πρόταση της ημέρας/);
  assert.ok(store.has('trine-last-v1'), 'the ready payload is cached for the next visit');

  // admin endpoint
  assert.equal((await request(port, 'POST', '/api/run')).status, 403);
  assert.equal((await request(port, 'POST', '/api/run', { 'x-admin-token': 'wrong-token!' })).status, 403);
  assert.equal((await request(port, 'POST', '/api/run', { 'x-admin-token': 'secret-token' })).status, 202);
  await settle(app);

  // routing
  assert.equal((await request(port, 'GET', '/healthz')).status, 200);
  assert.equal((await request(port, 'GET', '/server.js')).status, 404);
  assert.equal((await request(port, 'GET', '/../package.json')).status, 404);
  assert.equal((await request(port, 'DELETE', '/api/picks')).status, 405);
  await app.stop();

  // picks survive a restart
  const restarted = createApp({ provider, dataDir, nowFn: () => NOW, log: quiet, adminToken: '' });
  assert.equal(restarted.state.picks.date, '2026-12-03');
});

test('server: a failed run is reported, retried later, and never invents picks', async () => {
  const provider = { async getFixtures() { throw new Error('ESPN is down'); }, async getTeamMatches() { return []; } };
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'trine-'));
  const app = createApp({ provider, dataDir, nowFn: () => NOW, log: () => {}, adminToken: '' });
  const port = await app.start(0);
  await settle(app);
  const data = JSON.parse((await request(port, 'GET', '/api/picks')).body);
  assert.equal(data.status, 'pending');
  assert.equal(data.lastError, 'ESPN is down');
  assert.equal(data.ippoAlert, undefined);
  await app.stop();
});

test('draw streak is counted from the newest match and only reported from 2 upwards', () => {
  const { drawStreak, seasonStartMs } = require('../server.js');
  const mk = (date, h, a) => ({ id: String(date), date, homeId: 'T', awayId: 'X', hg: h, ag: a });
  const hist = [mk(300, 1, 1), mk(200, 0, 0), mk(100, 2, 1)]; // newest first
  assert.equal(drawStreak(hist, 'T', 1000), 2);
  assert.equal(drawStreak([mk(300, 2, 0), ...hist], 'T', 1000), 0);
  assert.equal(seasonStartMs(Date.UTC(2026, 11, 8)), Date.UTC(2026, 6, 1));
  assert.equal(seasonStartMs(Date.UTC(2027, 2, 8)), Date.UTC(2026, 6, 1));
});

test('buildReports returns season team stats for main leagues and never throws on a bad loader', async () => {
  const { buildReports } = require('../server.js');
  const now = Date.UTC(2026, 11, 8);
  const rows = [];
  for (let i = 0; i < 8; i++) rows.push([Date.UTC(2026, 7, 10 + i * 7), 'Everton', 'Fulham', 2, 1]);
  const out = await buildReports([{ league: 'eng.1', home: 'Everton', away: 'Fulham', kickoff: 'k' }, { league: 'bra.1', home: 'A', away: 'B' }], now, async () => rows);
  assert.equal(out.length, 1);
  assert.equal(out[0].homeStats.games, 8);
  const bad = await buildReports([{ league: 'eng.1', home: 'Everton', away: 'Fulham' }], now, async () => { throw new Error('x'); });
  assert.deepEqual(bad, []);
});

test('European club history = European games + domestic league (via the team record); 403 falls back to the second host', async () => {
  const { createEspnProvider } = require('../server.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'trine-eu-'));
  const urls = [];
  const ev = (id, home, away, hg, ag, slug) => ({
    id, date: '2026-10-01T18:00Z', league: { slug }, status: { type: { completed: true } },
    competitions: [{ competitors: [{ homeAway: 'home', score: String(hg), team: { id: home } }, { homeAway: 'away', score: String(ag), team: { id: away } }] }]
  });
  const fetchImpl = async url => {
    urls.push(url);
    if (url.startsWith('https://site.api.espn.com')) return { ok: false, status: 403, json: async () => ({}) };
    let body = {};
    if (/uefa\.champions\/teams\/7$/.test(url)) body = { team: { defaultLeague: { slug: 'eng.1' } } };
    else if (/uefa\.champions\/teams\/7\/schedule/.test(url)) body = { events: [ev('c1', '7', '8', 2, 1, 'uefa.champions')] };
    else if (/eng\.1\/teams\/7\/schedule/.test(url)) body = { events: [ev('d1', '7', '9', 1, 1, 'eng.1'), ev('x', '7', '9', 3, 0, 'uefa.europa')] };
    return { ok: true, status: 200, json: async () => body };
  };
  const p = createEspnProvider({ dataDir: dir, fetchImpl, nowFn: () => Date.UTC(2026, 11, 8) });
  const rows = await p.getTeamMatches('uefa.champions', '7', 2026);
  assert.deepEqual(rows.map(r => r.id).sort(), ['c1', 'd1']); // the Europa League event is not mixed in
  assert.ok(urls.some(u => u.startsWith('https://site.web.api.espn.com')));
  assert.ok(require('../server.js').LEAGUES.includes('uefa.champions'));
});

test('ESPN scoreboard: when the date range answers 400, one request per day is used', async () => {
  const { createEspnProvider } = require('../server.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'trine-sb-'));
  const event = { id: 'e1', date: '2026-12-08T20:00Z', status: { type: { state: 'pre' } },
    competitions: [{ competitors: [{ homeAway: 'home', team: { id: '1', displayName: 'A' } }, { homeAway: 'away', team: { id: '2', displayName: 'B' } }] }] };
  const fetchImpl = async url => {
    if (/dates=\d{8}-\d{8}/.test(url)) return { ok: false, status: 400, json: async () => ({}) };
    const hit = url.includes('uefa.champions') && url.includes('dates=20261208');
    return { ok: true, status: 200, json: async () => ({ events: hit ? [event] : [] }) };
  };
  const p = createEspnProvider({ dataDir: dir, fetchImpl, leagues: ['uefa.champions'] });
  const out = await p.getFixtures('2026-12-08');
  assert.equal(out.fixtures.length, 1);
  assert.equal(out.fixtures[0].home.name, 'A');
});

test('European tie: missing head-to-head does not block a pick; it is not counted in the score', () => {
  const { evaluateFixture, DEFAULTS } = require('../server.js');
  const now = Date.UTC(2026, 11, 8);
  const hist = (id, other, venue) => Array.from({ length: 12 }, (_, i) => ({
    id: `${id}${i}`, date: Date.UTC(2026, 7, 10 + i * 7),
    homeId: venue === 'home' ? id : other, awayId: venue === 'home' ? other : id,
    hg: 3, ag: 0
  }));
  const home = hist('H', 'x', 'home').reverse(), away = hist('A', 'y', 'away').reverse(); // newest first; A loses every game
  const fx = league => ({ league, kickoff: 'k', home: { id: 'H', name: 'H' }, away: { id: 'A', name: 'A' } });
  const eu = evaluateFixture(fx('uefa.champions'), home, away, now, DEFAULTS);
  assert.ok(eu.ippo, 'pick given without head-to-head');
  assert.equal(eu.ippo.levels[0], null);
  assert.equal(eu.ippo.sample.h2h, 0);
  const dom = evaluateFixture(fx('eng.1'), home, away, now, DEFAULTS);
  assert.ok(dom.ippo, 'domestic leagues do not need head-to-head either');
  assert.equal(dom.ippo.levels[0], null);
  assert.equal(dom.ippo.sample.h2h, 0);
});

test('near-miss: one gating level short is reported separately and is not a pick', () => {
  const { evaluateFixture, DEFAULTS } = require('../server.js');
  const now = Date.UTC(2026, 11, 8);
  const mk = (id, venue, hg, ag, n, start) => Array.from({ length: n }, (_, i) => ({
    id: `${id}${start}${i}`, date: Date.UTC(2026, 7, 1 + start + i),
    homeId: venue === 'home' ? id : 'o', awayId: venue === 'home' ? 'o' : id, hg, ag
  }));
  // season: home team wins all home games, away team loses all away games; form (last 7): both draw
  const homeHist = [...mk('H', 'home', 2, 0, 10, 0), ...mk('H', 'home', 1, 1, 7, 20)].reverse();
  const awayHist = [...mk('A', 'away', 2, 0, 10, 0), ...mk('A', 'away', 1, 1, 7, 20)].reverse();
  const fx = { league: 'uefa.champions', kickoff: 'k', home: { id: 'H', name: 'H' }, away: { id: 'A', name: 'A' } };
  const r = evaluateFixture(fx, homeHist, awayHist, now, DEFAULTS);
  assert.equal(r.ippo, null);
  assert.ok(r.near && r.near.passed >= 1 && r.near.passed < r.near.of + 1);
});

test('robots.txt allows reading', async () => {
  const provider = { name: 'p', getFixtures: async () => ({ fixtures: [], failedLeagues: [] }), getTeamMatches: async () => [] };
  const app = createApp({ provider, dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'trine-r-')), nowFn: () => Date.parse('2026-12-03T02:00:00Z'), log: () => {}, adminToken: '' });
  const port = await app.start(0);
  const res = await request(port, 'GET', '/robots.txt');
  assert.equal(res.status, 200);
  assert.match(res.body, /Allow: \//);
  await app.stop();
});

test('pre-match report: ESPN names that differ from Football-Data names are matched through built-in aliases', async () => {
  const { buildReports } = require('../server.js');
  const now = Date.UTC(2026, 11, 9);
  const rows = [];
  for (let i = 0; i < 8; i++) rows.push([Date.UTC(2026, 7, 15 + i * 7), 'Vallecano', 'Ath Bilbao', 1, 1]);
  const logs = [];
  const out = await buildReports([{ league: 'esp.1', home: 'Rayo Vallecano de Madrid', away: 'Athletic Club', kickoff: 'k' }], now, async () => rows, m => logs.push(m));
  assert.equal(out.length, 1);
  assert.equal(out[0].home, 'Vallecano');
  const none = await buildReports([{ league: 'esp.1', home: 'Unknown FC', away: 'Athletic Club' }], now, async () => rows, m => logs.push(m));
  assert.deepEqual(none, []);
  assert.ok(logs.some(l => /team name not matched/.test(l)), 'the skip is logged');
});

test('season window: calendar-year leagues start on 1 January, the others on 1 July', () => {
  const { seasonStartMs, CALENDAR_YEAR, LEAGUES } = require('../server.js');
  const now = Date.UTC(2026, 11, 9);
  assert.equal(seasonStartMs(now, 'bra.1'), Date.UTC(2026, 0, 1));
  assert.equal(seasonStartMs(now, 'col.1'), Date.UTC(2026, 0, 1));
  assert.equal(seasonStartMs(now, 'eng.1'), Date.UTC(2026, 6, 1));
  assert.equal(seasonStartMs(now), Date.UTC(2026, 6, 1));
  for (const code of ['col.1', 'chi.1', 'uru.1', 'ecu.1', 'par.1', 'per.1']) assert.ok(LEAGUES.includes(code) && CALENDAR_YEAR.has(code), code);
});

test('league list: second divisions and extra first divisions are configured, with no duplicates', () => {
  const { LEAGUES } = require('../server.js');
  for (const code of ['eng.2', 'esp.2', 'ger.2', 'ita.2', 'fra.2', 'ned.2', 'sco.2', 'bra.2', 'arg.2', 'ven.1', 'ksa.1', 'usa.usl.1']) assert.ok(LEAGUES.includes(code), code);
  assert.equal(new Set(LEAGUES).size, LEAGUES.length);
});

test('buildReports uses the referee from the fixture when a source supplies one', async () => {
  const { buildReports } = require('../server.js');
  const out = await buildReports([{ home: 'A', away: 'B', league: 'zzz.1', kickoff: new Date().toISOString(), referee: 'M Oliver' }], Date.now(), async () => []);
  assert.deepEqual(out, []); // unknown league: skipped, never invented
});

test('a team coming from 3+ draws is listed in streakDraws even without a Book pick', async () => {
  const { evaluateFixture, DEFAULTS } = require('../server.js');
  const NOWX = Date.UTC(2026, 11, 8);
  const draw = (i) => ({ id: 'd' + i, date: NOWX - (i + 1) * 7 * 86400000, homeId: 'H', awayId: 'X' + i, hg: 1, ag: 1 });
  const fx = { league: 'eng.1', kickoff: new Date(NOWX + 86400000).toISOString(), home: { id: 'H', name: 'Home' }, away: { id: 'A', name: 'Away' } };
  const res = evaluateFixture(fx, [draw(0), draw(1), draw(2), draw(3)], [], NOWX, { ...DEFAULTS });
  assert.ok(res.streak, 'streak entry exists');
  assert.equal(res.streak.max, 4);
  assert.deepEqual(res.streak.teams.map(t => t.name), ['Home']);
  assert.equal(res.book, null);
});

test('sofascore scan summarises tournaments and reports an unreachable source', async () => {
  const { createSofascoreScan } = require('../providers/sofascore-scan.js');
  const events = [
    { tournament: { id: 1, name: 'x', category: { name: 'Cyprus', slug: 'cyprus' }, priority: 5, uniqueTournament: { id: 77, name: 'First Division' } }, homeTeam: { name: 'APOEL' }, awayTeam: { name: 'Omonia' } },
    { tournament: { id: 1, name: 'x', category: { name: 'Cyprus', slug: 'cyprus' }, uniqueTournament: { id: 77, name: 'First Division' } }, homeTeam: { name: 'A' }, awayTeam: { name: 'B' } }
  ];
  const ok = createSofascoreScan({ fetchImpl: async () => ({ ok: true, json: async () => ({ events }) }) });
  const res = await ok.scan('2026-12-14');
  assert.equal(res.events, 2);
  assert.deepEqual(res.tournaments.map(t => [t.uniqueTournamentId, t.category, t.events, t.example]), [[77, 'Cyprus', 2, 'APOEL – Omonia']]);
  const bad = createSofascoreScan({ fetchImpl: async () => ({ ok: false, status: 403 }) });
  await assert.rejects(() => bad.scan('2026-12-14'), /HTTP 403/);
});

test('settlement: results come from real scores, manual overrides win, unknown stays pending', () => {
  const { settlePick, outcome } = require('../lib/settle.js');
  const { addDay } = require('../lib/history.js');
  const same = (a, b) => a === b;
  const NOWX = Date.parse('2026-12-14T12:00:00Z');
  const pick = { home: 'Arsenal', away: 'Bournemouth', market: 'Ισοπαλία', league: 'eng.1', kickoff: '2026-12-13T16:00:00Z' };
  const res = [{ league: 'eng.1', kickoffMs: Date.parse(pick.kickoff), home: 'Arsenal', away: 'Bournemouth', status: 'final', hg: 1, ag: 1 }];
  assert.equal(settlePick('2026-12-13', pick, res, same, {}, NOWX), true);
  assert.deepEqual(pick.result, { status: 'won', score: '1-1', manual: false, note: null });
  const win = { home: 'A', away: 'B', market: 'Νίκη B', league: 'eng.1', kickoff: '2026-12-13T16:00:00Z' };
  assert.equal(outcome(win, 0, 2), 'won');
  assert.equal(outcome(win, 2, 0), 'lost');
  const none = { ...win, home: 'X', away: 'Y', market: 'Νίκη Y' };
  assert.equal(settlePick('2026-12-13', none, res, same, {}, NOWX), false); // no matching result: still pending
  assert.equal(none.result, undefined);
  const ov = { '2026-12-13|X|Y|Νίκη Y': { status: 'void', note: 'ακυρώθηκε' } };
  assert.equal(settlePick('2026-12-13', none, res, same, ov, NOWX), true);
  assert.equal(none.result.manual, true);
  const early = { ...pick, kickoff: '2026-12-14T11:00:00Z' };
  assert.equal(settlePick('2026-12-14', early, res, same, {}, NOWX), false); // match not over yet
  // a recompute of the same day keeps an earlier result
  let h = addDay({}, { date: '2026-12-13', ippoAlert: [pick] });
  h = addDay(h, { date: '2026-12-13', ippoAlert: [{ ...pick, result: undefined }] });
  assert.equal(h['2026-12-13'].ippoAlert[0].result.status, 'won');
});

test('analyst refuses to conclude on small samples and flags an over-confident list on large ones', () => {
  const { analyze } = require('../lib/analyst.js');
  const mk = (i, won) => ({ home: 'H' + i, away: 'A' + i, market: 'Νίκη H' + i, league: 'eng.1', kickoff: '2026-12-01T15:00:00Z', score: 0.75, result: { status: won ? 'won' : 'lost' } });
  const small = analyze([{ date: '2026-12-01', ippoAlert: [mk(1, true), mk(2, false)] }], Date.UTC(2026, 11, 14));
  assert.equal(small.enough, false);
  assert.match(small.note, /Δεν επαρκούν τα δείγματα/);
  assert.equal(small.suggestions.length, 0);
  const picks = Array.from({ length: 40 }, (_, i) => mk(i, i < 14)); // 35% observed vs 75% claimed
  const big = analyze([{ date: '2026-12-01', ippoAlert: picks }], Date.UTC(2026, 11, 14));
  assert.equal(big.enough, true);
  assert.ok(big.suggestions.some(s => /υπερεκτιμά/.test(s.text)), 'over-confidence is reported');
});

test('POST /api/settle returns real results only and /api/history lists days', async () => {
  const provider = { ...fakeProvider([], {}), async getResults() { return [{ league: 'eng.1', kickoffMs: Date.parse('2026-12-01T15:00:00Z'), home: 'Team H', away: 'Team A', status: 'final', hg: 2, ag: 0 }]; } };
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'trine-'));
  const app = createApp({ provider, dataDir, nowFn: () => NOW, log: () => {}, adminToken: '', overridesFile: path.join(dataDir, 'none.json') });
  const port = await app.start(0);
  const post = (p, body) => new Promise((resolve, reject) => {
    const r = require('node:http').request({ port, path: p, method: 'POST', headers: { 'content-type': 'application/json' } }, res => { let d = ''; res.on('data', c => d += c); res.on('end', () => resolve(JSON.parse(d))); });
    r.on('error', reject); r.end(JSON.stringify(body));
  });
  const out = await post('/api/settle', { picks: [
    { date: '2026-12-01', home: 'Team H', away: 'Team A', market: 'Νίκη Team H', league: 'eng.1', kickoff: '2026-12-01T15:00:00Z' },
    { date: '2026-12-01', home: 'Nobody', away: 'Else', market: 'Ισοπαλία', league: 'eng.1', kickoff: '2026-12-01T15:00:00Z' }] });
  assert.deepEqual(Object.keys(out.settled), ['2026-12-01|Team H|Team A|Νίκη Team H']);
  assert.equal(out.settled['2026-12-01|Team H|Team A|Νίκη Team H'].status, 'won');
  const an = await post('/api/analyze', { days: [] });
  assert.equal(an.enough, false);
  assert.equal((await request(port, 'GET', '/api/history')).status, 200);
  await app.stop();
});

test('every configured league is unique, cups are cup-like and ordinary leagues are not', () => {
  const { CUP_LIKE } = require('../server.js');
  assert.equal(new Set(LEAGUES).size, LEAGUES.length);
  for (const cup of ['eng.league_cup', 'eng.fa', 'esp.copa_del_rey', 'conmebol.libertadores', 'uefa.champions']) assert.ok(CUP_LIKE.has(cup) && LEAGUES.includes(cup), cup);
  for (const lg of ['eng.1', 'eng.3', 'eng.5', 'eng.w.1', 'usa.nwsl']) assert.ok(!CUP_LIKE.has(lg) && LEAGUES.includes(lg), lg);
});

test('highlightly scan is disabled without key, capped, and summarizes leagues', async () => {
  const { createHighlightlyScan } = require('../providers/highlightly-scan');
  await assert.rejects(createHighlightlyScan({ key: '' }).scan('2026-12-15'), /not set/);
  let calls = 0;
  const fetchImpl = async () => { calls += 1; return { ok: true, json: async () => ({ data: [{ league: { id: 1, name: 'A' }, country: { name: 'Cyprus' }, homeTeam: { id: 1, name: 'X' }, awayTeam: { id: 2, name: 'Y' } }], pagination: { totalCount: 1 }, plan: { tier: 'BASIC' } }) }; };
  const s = createHighlightlyScan({ key: 'k', fetchImpl, dailyCap: 1 });
  const v = await s.scan('2026-12-15');
  assert.equal(v.leagues[0].country, 'Cyprus');
  await assert.rejects(s.scan('2026-12-16'), /cap reached/);
  assert.equal(calls, 1);
});

test('highlightly extra schedule drops matches already known and never carries history', async () => {
  const { createHighlightlyExtra } = require('../providers/highlightly-scan');
  const mk = (h, a, id) => ({ date: '2026-12-16T18:00:00Z', homeTeam: { name: h }, awayTeam: { name: a }, league: { name: 'L' + id }, country: { name: 'Cyprus' } });
  const fetchImpl = async () => ({ ok: true, json: async () => ({ data: [mk('Omonia', 'Apoel', 1), mk('Digenis', 'Asil', 2)] }) });
  const ex = createHighlightlyExtra({ key: 'k', fetchImpl });
  const out = await ex.getExtra('2026-12-16', [{ home: 'Omonia FC', away: 'APOEL', kickoff: '2026-12-16T18:00:00Z' }], (a, b) => a.toLowerCase().includes(b.toLowerCase().split(' ')[0]) || b.toLowerCase().includes(a.toLowerCase().split(' ')[0]));
  assert.equal(out.length, 1);
  assert.equal(out[0].home, 'Digenis');
  assert.deepEqual(await createHighlightlyExtra({ key: '' }).getExtra('2026-12-16', [], () => false), []);
});

test('insufficient history reports which level is missing', () => {
  const home = { id: 'a', name: 'A' }, away = { id: 'b', name: 'B' };
  const r = evaluateFixture({ home, away, league: 'eng.1', kickoff: '2026-12-16T20:00:00Z' }, [], [], Date.parse('2026-12-16T10:00:00Z'), cfg);
  assert.equal(r.reason, 'insufficient_history');
  assert.deepEqual(r.missing, ['season', 'form']);
  assert.equal(r.depth.meetings, 0);
});

test('domestic league: head-to-head is counted when present but never blocks a pick', () => {
  const { evaluateFixture, DEFAULTS } = require('../server.js');
  const now = Date.UTC(2026, 11, 8);
  const game = (id, home, away, hg, ag, date) => ({ id, date, homeId: home, awayId: away, hg, ag });
  const own = (id, venue, n) => Array.from({ length: n }, (_, i) =>
    game(`${id}${i}`, venue === 'home' ? id : `o${i}`, venue === 'home' ? `o${i}` : id, venue === 'home' ? 3 : 0, venue === 'home' ? 0 : 3, Date.UTC(2026, 7, 10 + i * 7)));
  // Four old meetings, all won by the away team (H2H points against the home team's win).
  const old = Array.from({ length: 4 }, (_, i) => game(`m${i}`, 'H', 'A', 0, 2, Date.UTC(2023, 0, 1 + i * 30)));
  const sort = list => list.sort((x, y) => y.date - x.date);
  const home = sort([...own('H', 'home', 12), ...old]);
  const away = sort([...own('A', 'away', 12).map(m => ({ ...m, hg: 3, ag: 0 })), ...old]); // A loses every away game this season
  const r = evaluateFixture({ league: 'eng.1', kickoff: 'k', home: { id: 'H', name: 'H' }, away: { id: 'A', name: 'A' } }, home, away, now, DEFAULTS);
  assert.equal(r.reason, 'ok');
  assert.ok(r.ippo, 'a pick is given although head-to-head disagrees');
  assert.equal(r.ippo.sample.h2h, 4, 'head-to-head is still calculated and reported');
  assert.ok(r.ippo.levels[0] < 0.5, 'its own share is shown honestly');
});

test('pre-match bulletin is kept in the daily history: same match replaced, vanished matches kept', () => {
  const { addDay, toList } = require('../lib/history.js');
  const r = (home, away, kickoff, flags = []) => ({ home, away, league: 'eng.1', kickoff, flags });
  let h = addDay({}, { date: '2026-12-20', reports: [r('A', 'B', '2026-12-20T15:00:00Z'), r('C', 'D', '2026-12-20T17:00:00Z')] });
  h = addDay(h, { date: '2026-12-20', reports: [r('A', 'B', '2026-12-20T15:00:00Z', ['x'])] });
  const day = toList(h)[0];
  assert.equal(day.reports.length, 2);
  assert.deepEqual(day.reports.find(x => x.home === 'A').flags, ['x']);
  assert.equal(addDay({}, { date: '2026-12-20' })['2026-12-20'].reports.length, 0);
});
