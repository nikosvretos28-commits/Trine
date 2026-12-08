'use strict';

/*
 * Tests for combining several match-data providers.
 *
 * Every match, team and result here is SYNTHETIC TEST DATA used only to check the merge rules.
 * The application never uses any of it.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const {
  buildPicksWithFallback, createApp, evaluateFixture, mergeFixtureLists, sameTeam, DEFAULTS
} = require('../server');

const DAY = 86400000;
const NOW = Date.parse('2026-12-03T07:00:00Z');
const KICKOFF = '2026-12-03T19:30:00.000Z';
const cfg = { ...DEFAULTS };

/* ------------------------------------------------------------------ helpers */

let uid = 0;
function games(teamId, results, { venue, endMs = NOW - DAY, stepDays = 7, opp = 'x' }) {
  return results.split('').map((r, i) => {
    const [mine, theirs] = r === 'W' ? [2, 0] : r === 'D' ? [1, 1] : [0, 2];
    const home = venue === 'home';
    return {
      id: `m${++uid}`, date: endMs - i * stepDays * DAY,
      homeId: home ? teamId : opp, awayId: home ? opp : teamId,
      hg: home ? mine : theirs, ag: home ? theirs : mine
    };
  });
}
function meetings(home, away, results) {
  const old = Date.parse('2021-01-01T00:00:00Z');
  const half = Math.ceil(results.length / 2);
  return [
    ...games(home, results.slice(0, half), { venue: 'home', opp: away, endMs: old, stepDays: 100 }),
    ...games(home, results.slice(half), { venue: 'away', opp: away, endMs: old - 600 * DAY, stepDays: 100 })
  ];
}
const newest = list => list.sort((a, b) => b.date - a.date);

// Histories (keyed by team id) in which the home side clearly dominates: all three levels agree.
function agreeing(homeId, awayId) {
  return {
    [homeId]: newest([...meetings(homeId, awayId, 'WWWWD'), ...games(homeId, 'WWWWWWDWWWLWWWDL', { venue: 'home' })]),
    [awayId]: newest([...meetings(homeId, awayId, 'WWWWD'), ...games(awayId, 'LLLLLLDLLLWLLDWL', { venue: 'away' })])
  };
}

const fixture = ({ id, league = 'eng.1', kickoff = KICKOFF, home, away }) => ({
  eventId: id, league, kickoff, kickoffMs: Date.parse(kickoff), state: 'pre', home, away
});
const team = (id, name) => ({ id, name });

// A provider that records every team id it is asked about.
function fakeProvider(name, { fixtures = [], ok = [], failed = [], histories = {}, failFixtures = null, failHistory = null } = {}) {
  const asked = [];
  return {
    name, asked,
    async getFixtures() {
      if (failFixtures) throw new Error(failFixtures);
      return { fixtures, okLeagues: ok, failedLeagues: failed };
    },
    async getTeamMatches(league, teamId) {
      asked.push(String(teamId));
      if (failHistory) throw new Error(failHistory);
      return histories[teamId] || [];
    }
  };
}

const run = (providers, onError) => buildPicksWithFallback(providers, '2026-12-03', NOW, cfg, onError);

/* ---------------------------------------------------------------- name rules */

test('sameTeam recognises one club under two provider spellings', () => {
  const pairs = [
    ['Manchester United FC', 'Manchester United'],
    ['Wolverhampton Wanderers FC', 'Wolverhampton Wanderers'],
    ['Brighton & Hove Albion', 'Brighton and Hove Albion FC'],
    ['FC Internazionale Milano', 'Inter Milan'],
    ['Bayer 04 Leverkusen', 'Bayer Leverkusen'],
    ['Club Atlético de Madrid', 'Atlético Madrid'],
    ['AS Roma', 'Roma'],
    ['PSV', 'PSV Eindhoven']
  ];
  for (const [a, b] of pairs) assert.ok(sameTeam(a, b), `${a} should equal ${b}`);
});

test('sameTeam never joins different clubs that share a word', () => {
  const pairs = [
    ['Manchester City', 'Manchester United'],
    ['Real Madrid', 'Real Sociedad'],
    ['AC Milan', 'Inter Milan'],
    ['Atlético Madrid', 'Real Madrid'],
    ['Sheffield United', 'Sheffield Wednesday'],
    ['Arsenal', 'Aston Villa'],
    ['', 'Arsenal']
  ];
  for (const [a, b] of pairs) assert.equal(sameTeam(a, b), false, `${a} should differ from ${b}`);
});

/* ---------------------------------------------------------- fixture merging */

const A = (id, home, away, extra = {}) => fixture({ id, home: team(`a-${id}h`, home), away: team(`a-${id}a`, away), ...extra });
const B = (id, home, away, extra = {}) => fixture({ id, home: team(`b-${id}h`, home), away: team(`b-${id}a`, away), ...extra });

test('the same match from two providers becomes one entry, and the primary stays the first provider', () => {
  const result = mergeFixtureLists([
    { name: 'fd', fixtures: [A('1', 'Manchester United FC', 'Chelsea FC'), A('2', 'Liverpool FC', 'Everton FC')] },
    { name: 'espn', fixtures: [B('9', 'Everton', 'Liverpool')].concat([B('8', 'Liverpool', 'Everton'), B('7', 'Manchester United', 'Chelsea')]) }
  ]);
  assert.equal(result.entries.length, 3); // Everton-Liverpool (reversed) is a different fixture
  assert.equal(result.merged, 2);
  const united = result.entries.find(e => e.fixture.home.name === 'Manchester United FC');
  assert.equal(united.fixture.provider, 'fd');
  assert.equal(united.alternates.length, 1);
  assert.equal(united.alternates[0].provider, 'espn');
  assert.equal(united.alternates[0].home.id, 'b-7h'); // the alternate keeps its own provider's IDs
  assert.equal(united.fixture.home.id, 'a-1h');
});

test('different matches are never merged, even at the same kickoff in the same league', () => {
  const result = mergeFixtureLists([
    { name: 'fd', fixtures: [A('1', 'Manchester City', 'Arsenal')] },
    { name: 'espn', fixtures: [B('2', 'Manchester United', 'Chelsea')] }
  ]);
  assert.equal(result.entries.length, 2);
  assert.equal(result.merged, 0);
  assert.equal(result.possibleDuplicates.length, 0);
});

test('league and kickoff window must agree before two records are treated as one match', () => {
  const otherLeague = mergeFixtureLists([
    { name: 'fd', fixtures: [A('1', 'Sporting', 'Benfica', { league: 'por.1' })] },
    { name: 'espn', fixtures: [B('2', 'Sporting', 'Benfica', { league: 'bra.1' })] }
  ]);
  assert.equal(otherLeague.entries.length, 2);

  const farApart = mergeFixtureLists([
    { name: 'fd', fixtures: [A('1', 'Sporting', 'Benfica')] },
    { name: 'espn', fixtures: [B('2', 'Sporting', 'Benfica', { kickoff: '2026-12-03T22:45:00.000Z' })] }
  ]);
  assert.equal(farApart.entries.length, 2);

  const slightShift = mergeFixtureLists([
    { name: 'fd', fixtures: [A('1', 'Sporting', 'Benfica')] },
    { name: 'espn', fixtures: [B('2', 'Sporting', 'Benfica', { kickoff: '2026-12-03T20:00:00.000Z' })] }
  ]);
  assert.equal(slightShift.entries.length, 1);
});

test('a possible duplicate is flagged and kept, not guessed away', () => {
  const oneName = mergeFixtureLists([
    { name: 'fd', fixtures: [A('1', 'Bayern Munich', 'Köln')] },
    { name: 'espn', fixtures: [B('2', 'Bayern Munich', 'FC Cologne')] }
  ]);
  assert.equal(oneName.entries.length, 2);
  assert.equal(oneName.possibleDuplicates.length, 1);
  assert.equal(oneName.possibleDuplicates[0].reason, 'one_team_name_differs');

  const swapped = mergeFixtureLists([
    { name: 'fd', fixtures: [A('1', 'Roma', 'Lazio')] },
    { name: 'espn', fixtures: [B('2', 'Lazio', 'Roma')] }
  ]);
  assert.equal(swapped.entries.length, 2);
  assert.equal(swapped.possibleDuplicates[0].reason, 'home_away_swapped');
});

test('a provider listing the same match twice contributes it once; an ambiguous match is flagged', () => {
  const twice = mergeFixtureLists([
    { name: 'fd', fixtures: [A('1', 'Napoli', 'Torino')] },
    { name: 'espn', fixtures: [B('2', 'Napoli', 'Torino'), B('3', 'Napoli', 'Torino')] }
  ]);
  assert.equal(twice.entries.length, 1);
  assert.equal(twice.merged, 1);
  assert.equal(twice.sameProviderDropped, 1);

  const ambiguous = mergeFixtureLists([
    { name: 'fd', fixtures: [A('1', 'Napoli', 'Torino'), A('2', 'Napoli', 'Torino', { kickoff: '2026-12-03T20:00:00.000Z' })] },
    { name: 'espn', fixtures: [B('3', 'Napoli', 'Torino')] }
  ]);
  assert.equal(ambiguous.entries.length, 3);
  assert.equal(ambiguous.possibleDuplicates[0].reason, 'ambiguous_match');
});

test('three providers can each add a record to the same match without duplicating it', () => {
  const result = mergeFixtureLists([
    { name: 'one', fixtures: [A('1', 'Ajax', 'Feyenoord')] },
    { name: 'two', fixtures: [B('2', 'Ajax', 'Feyenoord')] },
    { name: 'three', fixtures: [fixture({ id: '3', home: team('c-3h', 'AFC Ajax'), away: team('c-3a', 'Feyenoord Rotterdam') })] }
  ]);
  assert.equal(result.entries.length, 1);
  assert.deepEqual(result.entries[0].alternates.map(f => f.provider), ['two', 'three']);
});

/* ------------------------------------------------------ combined coverage */

test('real matches from BOTH providers are kept, and the covered leagues are the union', async () => {
  const fd = fakeProvider('fd', {
    fixtures: [A('1', 'Manchester United FC', 'Chelsea FC')],
    ok: ['eng.1', 'ger.1'], failed: ['gre.1', 'arg.1'],
    histories: agreeing('a-1h', 'a-1a')
  });
  const espn = fakeProvider('espn', {
    fixtures: [B('2', 'Olympiacos', 'Panathinaikos', { league: 'gre.1' })],
    ok: ['gre.1', 'eng.1'], failed: ['ger.1', 'arg.1'],
    histories: agreeing('b-2h', 'b-2a')
  });
  const result = await run([fd, espn]);

  assert.equal(result.fixtures, 2);
  assert.deepEqual(result.matches.map(m => m.league).sort(), ['eng.1', 'gre.1']);
  assert.deepEqual(result.matches.map(m => m.source).sort(), ['espn', 'fd']);
  assert.equal(result.coverage.provider, 'fd+espn');
  assert.deepEqual([...result.coverage.ok].sort(), ['eng.1', 'ger.1', 'gre.1']);
  assert.deepEqual(result.coverage.failed, ['arg.1']); // unavailable in both, and only then
  assert.equal(result.ippoAlert.length, 2);
});

test('each provider is only ever asked about its own team IDs', async () => {
  const fd = fakeProvider('fd', { fixtures: [A('1', 'Aston Villa', 'Fulham')], ok: ['eng.1'], histories: agreeing('a-1h', 'a-1a') });
  const espn = fakeProvider('espn', {
    fixtures: [B('2', 'Olympiacos', 'Panathinaikos', { league: 'gre.1' })], ok: ['gre.1'], histories: agreeing('b-2h', 'b-2a')
  });
  await run([fd, espn]);
  assert.ok(fd.asked.length > 0 && espn.asked.length > 0);
  assert.ok(fd.asked.every(id => id.startsWith('a-')), `fd was asked: ${[...new Set(fd.asked)]}`);
  assert.ok(espn.asked.every(id => id.startsWith('b-')), `espn was asked: ${[...new Set(espn.asked)]}`);
});

test('a match present in both providers is analysed once and produces one pick, not two', async () => {
  const fd = fakeProvider('fd', { fixtures: [A('1', 'Manchester United FC', 'Chelsea FC')], ok: ['eng.1'], histories: agreeing('a-1h', 'a-1a') });
  const espn = fakeProvider('espn', { fixtures: [B('2', 'Manchester United', 'Chelsea')], ok: ['eng.1'], histories: agreeing('b-2h', 'b-2a') });
  const result = await run([fd, espn]);

  assert.equal(result.fixtures, 1);
  assert.equal(result.matches.length, 1);
  assert.deepEqual(result.matches[0].alsoIn, ['espn']);
  assert.equal(result.ippoAlert.length, 1);
  assert.equal(result.coverage.merge.duplicatesMerged, 1);
  assert.equal(espn.asked.length, 0, 'the second provider is not queried when the primary has enough history');
});

test('when the primary provider has too little history, the same match is evaluated with the other provider\'s own data', async () => {
  const fd = fakeProvider('fd', { fixtures: [A('1', 'Manchester United FC', 'Chelsea FC')], ok: ['eng.1'], histories: {} });
  const espn = fakeProvider('espn', { fixtures: [B('2', 'Manchester United', 'Chelsea')], ok: ['eng.1'], histories: agreeing('b-2h', 'b-2a') });
  const result = await run([fd, espn]);

  assert.equal(result.fixtures, 1);
  assert.equal(result.ippoAlert.length, 1);
  assert.equal(result.ippoAlert[0].home, 'Manchester United'); // ESPN's record was the one that had history
  assert.equal(result.stats.insufficientHistory, 0);
  assert.ok(fd.asked.every(id => id.startsWith('a-')));
  assert.ok(espn.asked.every(id => id.startsWith('b-')));
});

test('a history error on the primary falls through to the other provider for the same match', async () => {
  const fd = fakeProvider('fd', { fixtures: [A('1', 'Manchester United FC', 'Chelsea FC')], ok: ['eng.1'], failHistory: 'HTTP 403' });
  const espn = fakeProvider('espn', { fixtures: [B('2', 'Manchester United', 'Chelsea')], ok: ['eng.1'], histories: agreeing('b-2h', 'b-2a') });
  const result = await run([fd, espn]);
  assert.equal(result.ippoAlert.length, 1);
  assert.equal(result.skipped.length, 0);
});

test('insufficient history on every provider is counted once and never produces a pick', async () => {
  const fd = fakeProvider('fd', { fixtures: [A('1', 'Manchester United FC', 'Chelsea FC')], ok: ['eng.1'] });
  const espn = fakeProvider('espn', { fixtures: [B('2', 'Manchester United', 'Chelsea')], ok: ['eng.1'] });
  const result = await run([fd, espn]);
  assert.equal(result.fixtures, 1);
  assert.equal(result.stats.insufficientHistory, 1);
  assert.deepEqual([result.ippoAlert, result.bookAlert], [[], []]);
});

test('a fixture without team IDs is reported as unmatched on every provider, never analysed', async () => {
  const noIds = fixture({ id: '1', home: team('', 'Mystery FC'), away: team('', 'Unknown United') });
  const fd = fakeProvider('fd', { fixtures: [noIds], ok: ['eng.1'] });
  const result = await run([fd, fakeProvider('espn', { ok: ['eng.1'] })]);
  assert.equal(result.unmatched.length, 1);
  assert.equal(result.stats.analysed, 0);
});

/* ------------------------------------------------------ failures and honesty */

test('one provider failing does not lose the other provider\'s real matches', async () => {
  const errors = [];
  const fd = fakeProvider('fd', { failFixtures: 'Football-Data HTTP 429' });
  const espn = fakeProvider('espn', { fixtures: [B('2', 'Olympiacos', 'Panathinaikos', { league: 'gre.1' })], ok: ['gre.1'], histories: agreeing('b-2h', 'b-2a') });
  const result = await run([fd, espn], (provider, error) => errors.push([provider.name, error.message]));

  assert.equal(result.fixtures, 1);
  assert.equal(result.coverage.provider, 'espn');
  assert.deepEqual(result.coverage.providers.map(p => [p.name, p.status]), [['fd', 'error'], ['espn', 'ok']]);
  assert.match(result.coverage.providers[0].error, /429/);
  assert.deepEqual(errors, [['fd', 'Football-Data HTTP 429']]);
  assert.equal(result.coverage.attempts[0].status, 'error');
});

test('when every provider fails the run fails with every reason, and a single provider keeps its own message', async () => {
  const both = [fakeProvider('fd', { failFixtures: 'HTTP 429' }), fakeProvider('espn', { failFixtures: 'HTTP 403' })];
  await assert.rejects(() => run(both), error => /fd: HTTP 429/.test(error.message) && /espn: HTTP 403/.test(error.message));
  await assert.rejects(() => run([fakeProvider('only', { failFixtures: 'ESPN is down' })]), /^Error: ESPN is down$/);
  await assert.rejects(() => run([]), /No match-data provider/);
});

test('with no real fixtures nothing is shown: no matches, no picks, no invented data', async () => {
  const result = await run([fakeProvider('fd', { ok: ['eng.1'] }), fakeProvider('espn', { ok: ['gre.1'] })]);
  assert.equal(result.fixtures, 0);
  assert.deepEqual([result.matches, result.ippoAlert, result.bookAlert, result.unmatched, result.skipped], [[], [], [], [], []]);
});

/* --------------------------------------------------- criteria stay unchanged */

test('the merged path produces exactly what evaluateFixture produces on its own', async () => {
  const histories = agreeing('a-1h', 'a-1a');
  const fd = fakeProvider('fd', { fixtures: [A('1', 'Manchester United FC', 'Chelsea FC')], ok: ['eng.1'], histories });
  const direct = evaluateFixture(fd_fixture(), histories['a-1h'], histories['a-1a'], NOW, cfg);
  const merged = await run([fd, fakeProvider('espn', { ok: ['eng.1'] })]);

  assert.ok(direct.ippo);
  assert.deepEqual(merged.ippoAlert, [direct.ippo]);
  assert.deepEqual(merged.bookAlert, direct.book ? [direct.book] : []);

  function fd_fixture() { return { ...A('1', 'Manchester United FC', 'Chelsea FC'), provider: 'fd' }; }
});

test('the decision thresholds are the agreed ones (season level: 6 games)', () => {
  assert.deepEqual(
    [DEFAULTS.winMin, DEFAULTS.drawMin, DEFAULTS.minH2h, DEFAULTS.minSeason, DEFAULTS.formGames, DEFAULTS.maxPerList],
    [0.5, 0.34, 4, 6, 7, 7]
  );
});

/* ------------------------------------------------------------------ server */

function get(port, urlPath) {
  return new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port, path: urlPath }, res => {
      let body = '';
      res.on('data', chunk => { body += chunk; });
      res.on('end', () => resolve(JSON.parse(body)));
    }).on('error', reject);
  });
}

test('server: /api/picks shows matches and coverage from both providers and survives a restart', async () => {
  const providers = () => [
    fakeProvider('fd', { fixtures: [A('1', 'Manchester United FC', 'Chelsea FC')], ok: ['eng.1'], failed: ['gre.1'], histories: agreeing('a-1h', 'a-1a') }),
    fakeProvider('espn', { fixtures: [B('2', 'Olympiacos', 'Panathinaikos', { league: 'gre.1' })], ok: ['gre.1'], failed: ['eng.1'], histories: agreeing('b-2h', 'b-2a') })
  ];
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'trine-merge-'));
  const app = createApp({ providers: providers(), dataDir, nowFn: () => NOW, log: () => {}, adminToken: '' });
  const port = await app.start(0);
  try {
    for (let i = 0; i < 300 && (app.state.running || !app.state.picks); i++) await new Promise(r => setTimeout(r, 10));
    const data = await get(port, '/api/picks');
    assert.equal(data.status, 'ready');
    assert.equal(data.fixtures, 2);
    assert.deepEqual(data.matches.map(m => m.league).sort(), ['eng.1', 'gre.1']);
    assert.equal(data.coverage.provider, 'fd+espn');
    assert.deepEqual(data.coverage.failed, []);
    assert.equal(data.ippoAlert.length, 2);
    assert.ok(fs.existsSync(path.join(dataDir, 'picks.json')));
  } finally {
    await app.stop();
  }
  const restarted = createApp({ providers: providers(), dataDir, nowFn: () => NOW, log: () => {}, adminToken: '' });
  assert.equal(restarted.state.picks.fixtures, 2);
});
