'use strict';

/*
 * TRINE backend.
 *
 * Serves index.html and GET /api/picks. Once a day (from 07:00 Europe/Athens) it builds
 * two lists for today's first-division fixtures:
 *   - Ippo alert: one win pick per match, only when all three levels agree
 *   - Book alert: draws, only when all three levels show a high draw rate
 * The three levels are: league head-to-head history, the whole current season, and the last 7 matches.
 *
 * Match data comes from the configured provider. Nothing is estimated or filled in: a match with
 * too little history is simply not proposed.
 *
 * No npm dependencies. Needs Node >= 18.
 */

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { createHistoryLoader: createCsvLoader, matchTeam: csvMatchTeam, LEAGUE_MAP: CSV_LEAGUES } = require('./lib/footballdata-csv');
const { buildReport } = require('./lib/prematch');
const { addDay, toList } = require('./lib/history');
const { settlePick, pendingByDate, pickKey } = require('./lib/settle');
const { analyze } = require('./lib/analyst');
const zlib = require('node:zlib');
const { createSofascoreScan } = require('./providers/sofascore-scan');
const { createHighlightlyScan, createHighlightlyExtra } = require('./providers/highlightly-scan');
const { createSofascoreRefereeProvider } = require('./providers/sofascore-referee');
const { createWhistleIqProvider } = require('./providers/whistleiq');
const { createFootballDataProvider } = require('./providers/football-data');
const { createHighlightlyProvider } = require('./providers/highlightly');

/* ------------------------------------------------------------------ config */

function numEnv(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value)) throw new Error(`Environment variable ${name} must be a number, got "${raw}"`);
  return value;
}

const CUPS = [
  'eng.league_cup', 'eng.fa', 'eng.trophy', 'sco.tennents', 'sco.cis', 'sco.challenge', 'esp.copa_del_rey', 'ger.dfb_pokal',
  'ita.coppa_italia', 'fra.coupe_de_france', 'ned.cup', 'por.taca.portugal', 'usa.open', 'arg.copa', 'bra.copa_do_brazil',
  'chi.copa_chi', 'col.copa', 'bol.copa', 'ksa.kings.cup', 'usa.usl.l1.cup', 'uefa.super_cup',
  'conmebol.libertadores', 'conmebol.sudamericana', 'concacaf.champions', 'concacaf.champions_cup', 'concacaf.leagues.cup',
  'afc.champions', 'afc.cup', 'caf.champions', 'caf.confed',
  'eng.charity', 'esp.super_cup', 'ita.super_cup', 'fra.super_cup', 'ger.super_cup', 'ned.supercup', 'esp.joan_gamper', 'arg.supercopa', 'arg.copa_de_la_superliga',
  'arg.trofeo_de_la_campeones', 'bra.supercopa_do_brazil', 'chi.super_cup', 'col.superliga', 'par.1.supercopa', 'mex.campeon', 'campeones.cup', 'concacaf.central.american.cup',
  'eng.w.fa', 'eng.w.league_cup', 'esp.copa_de_la_reina', 'uefa.wchampions', 'uefa.w.europa', 'ned.w.knvb_cup', 'usa.nwsl.cup'
];

const LEAGUES = [
  'eng.1', 'sco.1', 'ger.1', 'ita.1', 'esp.1', 'fra.1', 'ned.1', 'bel.1', 'por.1', 'tur.1', 'gre.1', 'arg.1', 'aut.1',
  'bra.1', 'den.1', 'fin.1', 'irl.1', 'jpn.1', 'mex.1', 'nor.1', 'pol.1', 'rou.1', 'rus.1', 'swe.1', 'sui.1', 'usa.1',
  'col.1', 'chi.1', 'uru.1', 'ecu.1', 'par.1', 'per.1',
  // other first divisions in ESPN's list
  'ven.1', 'bol.1', 'hon.1', 'crc.1', 'gua.1', 'slv.1', 'chn.1', 'aus.1', 'ksa.1', 'ind.1', 'rsa.1',
  // second divisions available in ESPN
  'eng.2', 'esp.2', 'ger.2', 'ita.2', 'fra.2', 'ned.2', 'sco.2', 'bra.2', 'arg.2', 'uru.2', 'mex.2', 'usa.usl.1', 'ind.2',
  'uefa.champions', 'uefa.europa', 'uefa.europa.conf',
  // lower divisions and regional championships
  'eng.3', 'eng.4', 'eng.5', 'arg.3', 'usa.usl.l1', 'bra.camp.carioca', 'bra.camp.paulista', 'bra.camp.gaucho', 'bra.camp.mineiro',
  // women's leagues
  'eng.w.1', 'esp.w.1', 'fra.w.1', 'ned.w.1', 'mex.w.1', 'aus.w.1', 'usa.nwsl', 'usa.w.usl.1', 'can.w.nsl',
  // domestic cups, continental club competitions and women's cups (history = competition + the club's own league)
  ...CUPS
];
// European club competitions: a club plays few games in them, so its history is the competition PLUS its domestic league.
const EUROPEAN = new Set(['uefa.champions', 'uefa.europa', 'uefa.europa.conf']);
// Every cup-style competition: head-to-head is secondary and the history also includes the club's domestic league.
const CUP_LIKE = new Set([...EUROPEAN, ...CUPS]);

const DEFAULTS = {
  tz: 'Europe/Athens',
  runFromMinute: 7 * 60,            // 07:00 Athens
  retryMs: 15 * 60 * 1000,          // wait after a failed run
  maxPerList: 7,
  maxBook: 12,                      // Book alert list: more draws are listed than the other lists
  historySeasons: 8,                // seasons of head-to-head history fetched per team
  formGames: 7,
  minH2h: 4,                        // minimum past league meetings between the two teams
  minH2hEurope: 2,                  // (unused: in European ties head-to-head never blocks a pick)
  minSeasonHl: 4,                   // same, for the African (Highlightly) leagues, whose seasons are short and only half-way
  minSeason: 6,                     // minimum home games (home team) and away games (away team) this season
  winMin: 0.5,                      // Ippo: picked side must reach this share at every level
  drawMin: 0.34,                    // Book: combined draw share required at every level
  drawTeamMin: 0.28                 // Book: draw share each team's own record must reach at every level
};

function loadConfig() {
  return {
    ...DEFAULTS,
    historySeasons: numEnv('HISTORY_SEASONS', DEFAULTS.historySeasons),
    minH2h: numEnv('MIN_H2H', DEFAULTS.minH2h),
    minH2hEurope: numEnv('MIN_H2H_EUROPE', DEFAULTS.minH2hEurope),
    minSeason: numEnv('MIN_SEASON_GAMES', DEFAULTS.minSeason),
    minSeasonHl: numEnv('MIN_SEASON_GAMES_HL', DEFAULTS.minSeasonHl),
    winMin: numEnv('WIN_MIN', DEFAULTS.winMin),
    drawMin: numEnv('DRAW_MIN', DEFAULTS.drawMin),
    drawTeamMin: numEnv('DRAW_TEAM_MIN', DEFAULTS.drawTeamMin),
    maxPerList: numEnv('MAX_PER_LIST', DEFAULTS.maxPerList),
    maxBook: numEnv('MAX_BOOK', DEFAULTS.maxBook)
  };
}

/* -------------------------------------------------------------------- time */

function athensParts(ms, tz = DEFAULTS.tz) {
  const fmt = new Intl.DateTimeFormat('en-CA', {
    timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23'
  });
  const p = Object.fromEntries(fmt.formatToParts(new Date(ms)).map(x => [x.type, x.value]));
  return { date: `${p.year}-${p.month}-${p.day}`, minutes: Number(p.hour) * 60 + Number(p.minute), year: Number(p.year) };
}

// "2026-12-03" shifted by n days, returned as YYYYMMDD (the format the ESPN scoreboard expects).
function shiftDate(dateStr, days) {
  const [y, m, d] = dateStr.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d + days)).toISOString().slice(0, 10).replace(/-/g, '');
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

/* -------------------------------------------------------------- statistics */

// result of a match from the point of view of one team: 'W' | 'D' | 'L'
function resultFor(match, teamId) {
  const home = match.homeId === teamId;
  const goalsFor = home ? match.hg : match.ag;
  const goalsAgainst = home ? match.ag : match.hg;
  return goalsFor > goalsAgainst ? 'W' : goalsFor < goalsAgainst ? 'L' : 'D';
}

function rates(results) {
  const n = results.length;
  if (!n) return null;
  const count = { W: 0, D: 0, L: 0 };
  for (const r of results) count[r] += 1;
  return { n, W: count.W / n, D: count.D / n, L: count.L / n };
}

// Home team's record vs away team's record, folded into one [home win, draw, away win] estimate.
// The two records are kept in `teams` so a pick can require BOTH teams to point the same way,
// instead of letting one extreme team carry an average.
function combine(homeRates, awayRates) {
  if (!homeRates || !awayRates) return null;
  return {
    p: [(homeRates.W + awayRates.L) / 2, (homeRates.D + awayRates.D) / 2, (homeRates.L + awayRates.W) / 2],
    n: Math.min(homeRates.n, awayRates.n),
    teams: { home: homeRates, away: awayRates }
  };
}

// For outcome idx (0 = home win, 1 = draw, 2 = away win): the share each team's own record gives it.
// The head-to-head level has a single series, so it contributes one number.
function ownRates(level, idx) {
  if (!level.teams) return [level.p[idx]];
  return [level.teams.home['WDL'[idx]], level.teams.away['LDW'[idx]]];
}

// Level 1: league meetings between exactly these two teams, any venue, oriented to today's home team.
function levelHistory(homeId, awayId, homeHistory, cfg, minMeetings = cfg.minH2h) {
  const meetings = homeHistory.filter(m =>
    (m.homeId === homeId && m.awayId === awayId) || (m.homeId === awayId && m.awayId === homeId));
  const r = rates(meetings.map(m => resultFor(m, homeId)));
  if (!r || r.n < minMeetings) return null;
  return { p: [r.W, r.D, r.L], n: r.n };
}

// First day of the season that contains nowMs: 1 July (Athens calendar). Whole-season sample, as the owner asked.
// Leagues whose season is the calendar year (1 January to December). All others run from 1 July.
const CALENDAR_YEAR = new Set(['arg.1', 'bra.1', 'col.1', 'chi.1', 'uru.1', 'ecu.1', 'par.1', 'per.1', 'nor.1', 'swe.1', 'fin.1', 'jpn.1', 'usa.1', 'irl.1', 'chn.1', 'ven.1', 'bol.1', 'bra.2', 'arg.2', 'uru.2', 'usa.usl.1',
  'arg.3', 'usa.usl.l1', 'bra.camp.carioca', 'bra.camp.paulista', 'bra.camp.gaucho', 'bra.camp.mineiro', 'usa.nwsl', 'usa.w.usl.1', 'can.w.nsl',
  'conmebol.libertadores', 'conmebol.sudamericana', 'concacaf.champions', 'concacaf.champions_cup', 'concacaf.leagues.cup', 'usa.open', 'usa.usl.l1.cup', 'usa.nwsl.cup',
  'arg.copa', 'bra.copa_do_brazil', 'chi.copa_chi', 'col.copa', 'bol.copa',
  'arg.supercopa', 'arg.copa_de_la_superliga', 'arg.trofeo_de_la_campeones', 'bra.supercopa_do_brazil', 'chi.super_cup', 'col.superliga', 'par.1.supercopa', 'mex.campeon', 'concacaf.central.american.cup']);

function seasonStartMs(nowMs, league = null, tz = DEFAULTS.tz) {
  // Highlightly leagues: the provider returns only the current season, so every match it returns counts.
  if (league && String(league).startsWith('hl.')) return 0;
  const p = athensParts(nowMs, tz);
  if (league && CALENDAR_YEAR.has(league)) return Date.UTC(p.year, 0, 1);
  const month = Number(p.date.slice(5, 7));
  return Date.UTC(month >= 7 ? p.year : p.year - 1, 6, 1);
}

// Level 2: the whole current season. Home team's home games against the away team's away games.
function levelSeason(homeId, awayId, homeHistory, awayHistory, nowMs, cfg, league = null) {
  const since = seasonStartMs(nowMs, league);
  const homeGames = homeHistory.filter(m => m.homeId === homeId && m.date >= since).map(m => resultFor(m, homeId));
  const awayGames = awayHistory.filter(m => m.awayId === awayId && m.date >= since).map(m => resultFor(m, awayId));
  const level = combine(rates(homeGames), rates(awayGames));
  const need = String(league || '').startsWith('hl.') ? (cfg.minSeasonHl ?? cfg.minSeason) : cfg.minSeason;
  if (!level || level.n < need) return null;
  return level;
}

// Level 3: each team's last N league matches, any venue. Needs the full N for both teams.
function levelForm(homeId, awayId, homeHistory, awayHistory, nowMs, cfg) {
  const last = (history, teamId) => history.filter(m => m.date <= nowMs).slice(0, cfg.formGames).map(m => resultFor(m, teamId));
  const homeGames = last(homeHistory, homeId);
  const awayGames = last(awayHistory, awayId);
  if (homeGames.length < cfg.formGames || awayGames.length < cfg.formGames) return null;
  return combine(rates(homeGames), rates(awayGames));
}

const round4 = x => Math.round(x * 10000) / 10000;

const STREAK_MIN = 3; // draws in a row for the separate "draw streak" list

// Consecutive draws a team comes from (history is newest first). Only flagged from 2 upwards.
function drawStreak(history, teamId, nowMs) {
  let n = 0;
  for (const m of history) {
    if (m.date > nowMs) continue;
    if (resultFor(m, teamId) !== 'D') break;
    n += 1;
  }
  return n;
}

// Decide whether a fixture produces an Ippo and/or a Book pick. homeHistory/awayHistory are sorted newest first.
function evaluateFixture(fixture, homeHistory, awayHistory, nowMs, cfg) {
  const homeId = fixture.home.id;
  const awayId = fixture.away.id;
  // European ties: head-to-head is secondary. It is shown when any meeting exists, but never blocks a pick
  // and does not count towards the score. The season and form levels decide.
  const euro = CUP_LIKE.has(fixture.league);
  const levels = [
    levelHistory(homeId, awayId, homeHistory, cfg, euro ? 1 : cfg.minH2h),
    levelSeason(homeId, awayId, homeHistory, awayHistory, nowMs, cfg, fixture.league),
    levelForm(homeId, awayId, homeHistory, awayHistory, nowMs, cfg)
  ];
  // Head-to-head is calculated and shown whenever enough old league meetings exist (minH2h, or any meeting in
  // European/cup ties), and counts in the score for domestic leagues. It never blocks a pick: the season and form
  // levels decide.
  const gating = levels.slice(1);
  const streaks = { home: drawStreak(homeHistory, homeId, nowMs), away: drawStreak(awayHistory, awayId, nowMs) };
  // Separate signal, independent of the three levels: a team that comes from STREAK_MIN or more draws in a row.
  const streakEntry = Math.max(streaks.home, streaks.away) >= STREAK_MIN ? {
    home: fixture.home.name, away: fixture.away.name, league: fixture.league, kickoff: fixture.kickoff,
    market: 'Ισοπαλία', streak: streaks, max: Math.max(streaks.home, streaks.away),
    teams: [
      ...(streaks.home >= STREAK_MIN ? [{ name: fixture.home.name, n: streaks.home, side: 'home' }] : []),
      ...(streaks.away >= STREAK_MIN ? [{ name: fixture.away.name, n: streaks.away, side: 'away' }] : [])
    ]
  } : null;
  if (gating.some(l => !l)) {
    const names = ['h2h', 'season', 'form'];
    const missing = levels.map((l, i) => (!l && i > 0 ? names[i] : null)).filter(Boolean);
    const meetings = homeHistory.filter(m => (m.homeId === homeId && m.awayId === awayId) || (m.homeId === awayId && m.awayId === homeId)).length;
    const depth = { meetings, homeGames: homeHistory.length, awayGames: awayHistory.length };
    return { ippo: null, book: null, streak: streakEntry, reason: 'insufficient_history', missing, depth };
  }

  const notes = [];
  if (streaks.home >= 2) notes.push(`${fixture.home.name}: ${streaks.home} ισοπαλίες στη σειρά`);
  if (streaks.away >= 2) notes.push(`${fixture.away.name}: ${streaks.away} ισοπαλίες στη σειρά`);
  const streakFields = notes.length ? { drawStreak: streaks, streakNote: notes.join(' · ') } : {};
  const sample = { h2h: levels[0] ? levels[0].n : 0, season: levels[1].n, form: levels[2].n };
  const make = (idx, market) => {
    const probs = levels.map(l => (l ? round4(l.p[idx]) : null));
    const counted = (euro ? probs.slice(1) : probs).filter(p => p !== null);
    return {
      home: fixture.home.name,
      away: fixture.away.name,
      market,
      league: fixture.league,
      kickoff: fixture.kickoff,
      score: round4(counted.reduce((a, b) => a + b, 0) / counted.length),
      levels: probs,
      sample,
      ...streakFields
    };
  };

  let ippo = null;
  for (const [idx, team] of [[0, fixture.home.name], [2, fixture.away.name]]) {
    const other = idx === 0 ? 2 : 0;
    const agrees = gating.every(l =>
      l.p[idx] >= cfg.winMin && l.p[idx] > l.p[1] && l.p[idx] > l.p[other] &&
      ownRates(l, idx).every(share => share >= cfg.winMin));
    if (agrees) ippo = make(idx, `Νίκη ${team}`);
  }
  const drawTeamMin = cfg.drawTeamMin ?? cfg.drawMin;
  const drawAgrees = gating.every(l => l.p[1] >= cfg.drawMin && ownRates(l, 1).every(share => share >= drawTeamMin));
  const book = drawAgrees ? make(1, 'Ισοπαλία') : null;

  // "Almost a pick": no pick, but all gating levels except one agree. Shown separately, never counted as a pick.
  let near = null;
  if (!ippo || !book) {
    const check = (l, idx) => idx === 1
      ? l.p[1] >= cfg.drawMin && ownRates(l, 1).every(share => share >= drawTeamMin)
      : l.p[idx] >= cfg.winMin && l.p[idx] > l.p[1] && l.p[idx] > l.p[idx === 0 ? 2 : 0] && ownRates(l, idx).every(share => share >= cfg.winMin);
    for (const [idx, market, taken] of [[0, `Νίκη ${fixture.home.name}`, ippo], [2, `Νίκη ${fixture.away.name}`, ippo], [1, 'Ισοπαλία', book]]) {
      if (taken) continue;
      const passed = gating.filter(l => check(l, idx)).length;
      if (passed < 1 || passed < gating.length - 1) continue;
      const candidate = { ...make(idx, market), passed, of: gating.length, list: idx === 1 ? 'book' : 'ippo' };
      if (!near || candidate.passed > near.passed || (candidate.passed === near.passed && candidate.score > near.score)) near = candidate;
    }
  }
  return { ippo, book, near, streak: streakEntry, reason: 'ok' };
}

function topStreaks(list, max) {
  const seen = new Set();
  return list.filter(x => { const k = `${x.home}|${x.away}|${x.kickoff}`; if (seen.has(k)) return false; seen.add(k); return true; })
    .sort((a, b) => b.max - a.max || String(a.kickoff).localeCompare(String(b.kickoff))).slice(0, max);
}
const bySignal = (a, b) => b.score - a.score || String(a.kickoff).localeCompare(String(b.kickoff));

// Keep fixtures and histories on the same provider: IDs from different providers are not interchangeable.
async function withProviderFallback(providers, operation, onFallback = () => {}) {
  const candidates = providers.filter(Boolean);
  if (!candidates.length) throw new Error('No match-data provider is configured');
  let lastError;
  for (let index = 0; index < candidates.length; index++) {
    const provider = candidates[index];
    try {
      return await operation(provider);
    } catch (error) {
      lastError = error;
      if (index + 1 < candidates.length) onFallback(provider, candidates[index + 1], error);
    }
  }
  throw lastError;
}

async function getFixturesWithFallback(providers, dateStr, onFallback) {
  return withProviderFallback(providers, provider => provider.getFixtures(dateStr), onFallback);
}

/* -------------------------------------------------- multi-provider merging
 *
 * Every provider contributes its own real fixtures. A fixture is tagged with the provider that
 * supplied it, and its team histories are loaded ONLY from that provider: team IDs of one provider
 * mean nothing to another, so IDs and histories are never mixed.
 *
 * The same real match can come from two providers. Those are merged into one entry (the first
 * provider in priority order is the primary; the others are kept as alternates). Nothing is invented:
 * an alternate is only a second real record of the same match.
 */

const SAME_MATCH_WINDOW_MS = 2 * 60 * 60 * 1000;
const TEAM_STOP_TOKENS = new Set(['fc', 'cf', 'sc', 'afc', 'club', 'the', 'de']);
const MAX_POSSIBLE_DUPLICATES = 20;

function teamTokens(name) {
  return String(name || '')
    .normalize('NFD').replace(/[̀-ͯ]/g, '')
    .toLowerCase().replace(/&/g, ' and ')
    .replace(/[^a-z0-9]+/g, ' ').trim().split(' ')
    .filter(token => token && !TEAM_STOP_TOKENS.has(token));
}

// Equal, or one is a prefix of the other (inter / internazionale). Short tokens must be equal.
function tokensMatch(a, b) {
  if (a === b) return true;
  return Math.min(a.length, b.length) >= 4 && (a.startsWith(b) || b.startsWith(a));
}

// Same club under two provider spellings: every word of the shorter name must be found in the longer one.
// "Manchester City" and "Manchester United" differ, "Wolverhampton Wanderers FC" and "Wolverhampton Wanderers" do not.
function sameTeam(left, right) {
  const a = teamTokens(left);
  const b = teamTokens(right);
  if (!a.length || !b.length) return false;
  const [small, large] = a.length <= b.length ? [a, b] : [b, a];
  return small.every(token => large.some(other => tokensMatch(token, other)));
}

const refereeOf = entry => (entry.fixture.referee || (entry.alternates.find(f => f.referee) || {}).referee || '');
const providerName = (provider, index) => (provider && provider.name) || `provider-${index + 1}`;

// sources: [{ name, fixtures }] in priority order. Returns the merged entries and what was merged or flagged.
function mergeFixtureLists(sources) {
  const entries = [];
  const possibleDuplicates = [];
  let merged = 0;
  let sameProviderDropped = 0;

  sources.forEach((source, sourceIndex) => {
    for (const fixture of source.fixtures || []) {
      const tagged = { ...fixture, provider: source.name };
      if (sourceIndex === 0) { entries.push({ fixture: tagged, alternates: [] }); continue; }

      const near = entries.filter(entry => entry.fixture.league === tagged.league &&
        Math.abs(entry.fixture.kickoffMs - tagged.kickoffMs) <= SAME_MATCH_WINDOW_MS);
      const same = near.filter(entry =>
        sameTeam(entry.fixture.home.name, tagged.home.name) && sameTeam(entry.fixture.away.name, tagged.away.name));
      const open = same.filter(entry => ![entry.fixture, ...entry.alternates].some(f => f.provider === source.name));

      if (open.length === 1) { open[0].alternates.push(tagged); merged += 1; continue; }
      if (same.length && !open.length) { sameProviderDropped += 1; continue; } // this provider already listed it

      entries.push({ fixture: tagged, alternates: [] });
      const reason = open.length > 1 ? 'ambiguous_match' : null;
      if (reason && possibleDuplicates.length < MAX_POSSIBLE_DUPLICATES) {
        possibleDuplicates.push({ league: tagged.league, kickoff: tagged.kickoff, reason, home: tagged.home.name, away: tagged.away.name, provider: source.name });
      }
      if (!reason) {
        for (const entry of near) {
          const homeSame = sameTeam(entry.fixture.home.name, tagged.home.name);
          const awaySame = sameTeam(entry.fixture.away.name, tagged.away.name);
          const swapped = sameTeam(entry.fixture.home.name, tagged.away.name) && sameTeam(entry.fixture.away.name, tagged.home.name);
          if ((homeSame || awaySame || swapped) && possibleDuplicates.length < MAX_POSSIBLE_DUPLICATES) {
            possibleDuplicates.push({
              league: tagged.league, kickoff: tagged.kickoff,
              reason: swapped ? 'home_away_swapped' : 'one_team_name_differs',
              a: `${entry.fixture.home.name} – ${entry.fixture.away.name} (${entry.fixture.provider})`,
              b: `${tagged.home.name} – ${tagged.away.name} (${tagged.provider})`
            });
          }
        }
      }
    }
  });

  entries.sort((x, y) => x.fixture.kickoffMs - y.fixture.kickoffMs || String(x.fixture.league).localeCompare(String(y.fixture.league)));
  return { entries, possibleDuplicates, merged, sameProviderDropped };
}

// Collects real fixtures from every provider, merges duplicates, and evaluates each match with the
// history of the provider that supplied it. The decision rules are evaluateFixture's, unchanged.
async function buildPicksWithFallback(providers, dateStr, nowMs, cfg, onProviderError = () => {}) {
  const candidates = providers.filter(Boolean).map((provider, index) => ({ provider, name: providerName(provider, index) }));
  if (!candidates.length) throw new Error('No match-data provider is configured');

  const settled = await Promise.all(candidates.map(async candidate => {
    try { return { ...candidate, data: await candidate.provider.getFixtures(dateStr) }; }
    catch (error) { onProviderError(candidate.provider, error); return { ...candidate, error }; }
  }));

  const available = settled.filter(s => s.data);
  if (!available.length) {
    if (settled.length === 1) throw settled[0].error; // a single provider: report its own error unchanged
    const reasons = settled.map(s => `${s.name}: ${String(s.error && s.error.message || s.error)}`).join('; ');
    throw new Error(`All match-data providers failed (${reasons})`);
  }

  const { entries, possibleDuplicates, merged, sameProviderDropped } =
    mergeFixtureLists(available.map(s => ({ name: s.name, fixtures: s.data.fixtures })));
  const providerByName = new Map(available.map(s => [s.name, s.provider]));

  const unmatched = [];
  const skipped = [];
  const ippoAll = [];
  const bookAll = [];
  const nearAll = [];
  const streakAll = [];
  let insufficient = 0;
  const insufficientDetail = [];
  const missingCount = { h2h: 0, season: 0, form: 0 };

  const histories = new Map();
  const history = (name, league, teamId) => {
    const key = `${name}|${league}|${teamId}`;
    if (!histories.has(key)) histories.set(key, loadHistory(providerByName.get(name), league, teamId, nowMs, cfg));
    return histories.get(key);
  };

  await Promise.all(entries.map(async entry => {
    const options = [entry.fixture, ...entry.alternates];
    const reasons = [];
    let hadIds = false;
    let insufficientSeen = false;
    for (const fixture of options) {
      if (!fixture.home.id || !fixture.away.id) { reasons.push(`${fixture.provider}: missing team id`); continue; }
      hadIds = true;
      try {
        const [homeHistory, awayHistory] = await Promise.all([
          history(fixture.provider, fixture.league, fixture.home.id),
          history(fixture.provider, fixture.league, fixture.away.id)
        ]);
        const result = evaluateFixture(fixture, homeHistory, awayHistory, nowMs, cfg);
        if (result.streak) streakAll.push(result.streak);
        if (result.reason === 'ok') {
          if (result.ippo) ippoAll.push(result.ippo);
          if (result.book) bookAll.push(result.book);
          if (result.near) nearAll.push(result.near);
          return;
        }
        if (!insufficientSeen && result.missing) {
          result.missing.forEach(k => { missingCount[k] += 1; });
          insufficientDetail.push({ home: fixture.home.name, away: fixture.away.name, league: fixture.league, missing: result.missing, ...result.depth });
        }
        insufficientSeen = true;
        reasons.push(`${fixture.provider}: ${result.reason}`);
      } catch (error) {
        reasons.push(`${fixture.provider}: ${String(error && error.message || error)}`);
      }
    }
    if (!hadIds) unmatched.push({ home: entry.fixture.home.name || '?', away: entry.fixture.away.name || '?' });
    else if (insufficientSeen) insufficient += 1;
    else skipped.push({ home: entry.fixture.home.name, away: entry.fixture.away.name, reason: reasons.join('; '), provider: entry.fixture.provider });
  }));

  const okLeagues = [...new Set(available.flatMap(s => s.data.okLeagues || []))];
  const allLeagues = [...new Set(available.flatMap(s => [...(s.data.okLeagues || []), ...(s.data.failedLeagues || [])]))];
  const failedLeagues = allLeagues.filter(league => !okLeagues.includes(league));
  const countFor = (name, list) => list.filter(item => item.provider === name).length;

  const providerStatus = settled.map(s => s.data
    ? {
      name: s.name, status: 'ok',
      okLeagues: s.data.okLeagues || [], failedLeagues: s.data.failedLeagues || [],
      fixtures: (s.data.fixtures || []).length
    }
    : { name: s.name, status: 'error', error: String(s.error && s.error.message || s.error) });

  return {
    date: dateStr,
    fixtures: entries.length,
    matches: entries.map(entry => ({
      home: entry.fixture.home.name || '?',
      away: entry.fixture.away.name || '?',
      league: entry.fixture.league,
      kickoff: entry.fixture.kickoff,
      source: entry.fixture.provider,
      alsoIn: entry.alternates.map(f => f.provider),
      ...(refereeOf(entry) ? { referee: refereeOf(entry) } : {})
    })),
    ippoAlert: ippoAll.sort(bySignal).slice(0, cfg.maxPerList),
    bookAlert: bookAll.sort(bySignal).slice(0, cfg.maxBook ?? cfg.maxPerList),
    nearMisses: nearAll.sort(bySignal).slice(0, cfg.maxPerList),
    streakDraws: topStreaks(streakAll, cfg.maxPerList),
    unmatched,
    skipped,
    stats: { analysed: entries.length - unmatched.length - skipped.length, insufficientHistory: insufficient, missing: missingCount },
    insufficientDetail: insufficientDetail.sort((a, b) => String(a.league).localeCompare(String(b.league))).slice(0, 150),
    coverage: {
      provider: available.map(s => s.name).join('+'),
      ok: okLeagues,
      failed: failedLeagues,
      providers: providerStatus,
      attempts: providerStatus.map(p => p.status === 'error'
        ? { provider: p.name, status: 'error', error: p.error }
        : {
          provider: p.name,
          status: p.failedLeagues.length === 0 && countFor(p.name, skipped) === 0 ? 'complete' : 'partial',
          okLeagues: p.okLeagues.length, failedLeagues: p.failedLeagues.length, skippedFixtures: countFor(p.name, skipped)
        }),
      merge: { duplicatesMerged: merged, sameProviderDuplicatesDropped: sameProviderDropped, possibleDuplicates }
    },
    generatedAt: new Date(nowMs).toISOString()
  };
}

async function buildPicks(provider, dateStr, nowMs, cfg) {
  const { fixtures, okLeagues, failedLeagues } = await provider.getFixtures(dateStr);
  const unmatched = [];
  const skipped = [];
  const ippoAll = [];
  const bookAll = [];
  const nearAll = [];
  const streakAll = [];
  let insufficient = 0;

  const histories = new Map();
  const history = (league, teamId) => {
    const key = `${league}:${teamId}`;
    if (!histories.has(key)) histories.set(key, loadHistory(provider, league, teamId, nowMs, cfg));
    return histories.get(key);
  };

  await Promise.all(fixtures.map(async fixture => {
    if (!fixture.home.id || !fixture.away.id) {
      unmatched.push({ home: fixture.home.name || '?', away: fixture.away.name || '?' });
      return;
    }
    try {
      const [homeHistory, awayHistory] = await Promise.all([
        history(fixture.league, fixture.home.id),
        history(fixture.league, fixture.away.id)
      ]);
      const result = evaluateFixture(fixture, homeHistory, awayHistory, nowMs, cfg);
      if (result.streak) streakAll.push(result.streak);
      if (result.reason !== 'ok') insufficient += 1;
      if (result.ippo) ippoAll.push(result.ippo);
      if (result.book) bookAll.push(result.book);
      if (result.near) nearAll.push(result.near);
    } catch (err) {
      skipped.push({ home: fixture.home.name, away: fixture.away.name, reason: String(err && err.message || err) });
    }
  }));

  return {
    date: dateStr,
    fixtures: fixtures.length,
    matches: fixtures.map(fixture => ({
      home: fixture.home.name || '?',
      away: fixture.away.name || '?',
      league: fixture.league,
      kickoff: fixture.kickoff,
      ...(fixture.referee ? { referee: fixture.referee } : {})
    })),
    ippoAlert: ippoAll.sort(bySignal).slice(0, cfg.maxPerList),
    bookAlert: bookAll.sort(bySignal).slice(0, cfg.maxBook ?? cfg.maxPerList),
    nearMisses: nearAll.sort(bySignal).slice(0, cfg.maxPerList),
    streakDraws: topStreaks(streakAll, cfg.maxPerList),
    unmatched,
    skipped,
    stats: { analysed: fixtures.length - unmatched.length - skipped.length, insufficientHistory: insufficient },
    coverage: { provider: provider.name || 'custom', ok: okLeagues, failed: failedLeagues },
    generatedAt: new Date(nowMs).toISOString()
  };
}

async function loadHistory(provider, league, teamId, nowMs, cfg) {
  const year = athensParts(nowMs).year;
  const seasons = [];
  for (let y = year; y >= year - cfg.historySeasons; y--) seasons.push(y);
  const parts = await Promise.all(seasons.map(season => provider.getTeamMatches(league, teamId, season)));
  const seen = new Set();
  const all = [];
  for (const part of parts) {
    for (const match of part) {
      if (seen.has(match.id)) continue;
      seen.add(match.id);
      all.push(match);
    }
  }
  return all.sort((a, b) => b.date - a.date);
}

/* ------------------------------------------------ pre-match team statistics
 * Season-to-date team metrics (goals, xG, shots, corners, cards, fouls) from Football-Data.co.uk CSV files,
 * main leagues only. Additive: a failure here never touches the Ippo/Book picks.
 */
async function buildReports(matches, nowMs, csvLoader, log = () => {}) {
  const reports = [];
  const rowsByLeague = new Map();
  for (const fx of matches) {
    const kind = CSV_LEAGUES[fx.league];
    if (!kind || kind[0] !== 'main') continue;
    try {
      if (!rowsByLeague.has(fx.league)) rowsByLeague.set(fx.league, csvLoader(fx.league));
      const rows = await rowsByLeague.get(fx.league);
      if (!rows || !rows.length) { log(`pre-match report skipped (${fx.home} - ${fx.away}): no history file for ${fx.league}`); continue; }
      const report = buildReport(fx, rows, { nowMs, matchTeam: csvMatchTeam, aliases: {}, refereeState: fx.referee ? 'enabled' : 'no-source' });
      if (report) reports.push(report);
      else log(`pre-match report skipped (${fx.home} - ${fx.away}): team name not matched in the ${fx.league} file, or no games this season`);
    } catch (err) { log(`pre-match report skipped (${fx.home} - ${fx.away}): ${String(err && err.message || err).slice(0, 100)}`); }
  }
  return reports.sort((a, b) => String(a.kickoff).localeCompare(String(b.kickoff)));
}

/* -------------------------------------------------------------- ESPN data */

const ESPN_BASE = 'https://site.api.espn.com/apis/site/v2/sports/soccer';
const ESPN_ALT_BASE = 'https://site.web.api.espn.com/apis/site/v2/sports/soccer'; // second host, tried when the first answers 403
// Do not override User-Agent: ESPN's CDN has been observed to reject scripted browser agents.

function createLimiter(max) {
  let active = 0;
  const queue = [];
  const next = () => {
    if (active >= max || !queue.length) return;
    active += 1;
    const { fn, resolve, reject } = queue.shift();
    fn().then(resolve, reject).finally(() => { active -= 1; next(); });
  };
  return fn => new Promise((resolve, reject) => { queue.push({ fn, resolve, reject }); next(); });
}

// Returns parsed JSON, null for 400/404 ("no such thing"), and throws after retries for anything else.
async function fetchJson(url, fetchImpl, tries = 3, onResponse) {
  let lastError;
  for (let attempt = 0; attempt < tries; attempt++) {
    try {
      const res = await fetchImpl(url, {
        headers: { accept: 'application/json' },
        signal: AbortSignal.timeout(15000)
      });
      if (onResponse) onResponse(res.status);
      if (res.status === 400 || res.status === 404) return null;
      if (res.ok) return await res.json();
      lastError = new Error(`HTTP ${res.status} from ${url}`);
      if (res.status !== 429 && res.status < 500) { lastError.noRetry = true; throw lastError; }
    } catch (err) {
      lastError = err;
      if (err && err.noRetry) break;
    }
    await sleep(500 * 2 ** attempt);
  }
  throw lastError;
}

const scoreValue = score => {
  const raw = score && typeof score === 'object' ? (score.value ?? score.displayValue) : score;
  if (raw === null || raw === undefined || raw === '') return NaN;
  return Number(raw);
};

// One upcoming fixture from a scoreboard event. Returns null if it is not usable.
function parseFixture(event, leagueCode) {
  const comp = event && event.competitions && event.competitions[0];
  if (!comp) return null;
  const sides = comp.competitors || [];
  const home = sides.find(s => s.homeAway === 'home');
  const away = sides.find(s => s.homeAway === 'away');
  if (!home || !away) return null;
  const kickoffMs = Date.parse(event.date || comp.date || '');
  if (!Number.isFinite(kickoffMs)) return null;
  const side = s => ({ id: String((s.team && s.team.id) || s.id || ''), name: String((s.team && s.team.displayName) || '') });
  return {
    eventId: String(event.id),
    league: leagueCode,
    kickoff: new Date(kickoffMs).toISOString(),
    kickoffMs,
    state: (event.status && event.status.type && event.status.type.state) || (comp.status && comp.status.type && comp.status.type.state) || '',
    home: side(home),
    away: side(away)
  };
}

// One finished league match from a team-schedule event. Returns null for anything else.
function parseFinishedMatch(event, leagueCode) {
  const comp = event && event.competitions && event.competitions[0];
  if (!comp) return null;
  if (event.league && event.league.slug && event.league.slug !== leagueCode) return null; // league matches only
  const type = (event.status && event.status.type) || (comp.status && comp.status.type) || {};
  if (type.completed !== true) return null;
  const sides = comp.competitors || [];
  const home = sides.find(s => s.homeAway === 'home');
  const away = sides.find(s => s.homeAway === 'away');
  if (!home || !away) return null;
  const hg = scoreValue(home.score);
  const ag = scoreValue(away.score);
  const date = Date.parse(event.date || comp.date || '');
  if (!Number.isFinite(hg) || !Number.isFinite(ag) || !Number.isFinite(date)) return null;
  const id = (s) => String((s.team && s.team.id) || s.id || '');
  if (!id(home) || !id(away)) return null;
  return { id: String(event.id), date, homeId: id(home), awayId: id(away), hg, ag };
}

const safeName = s => String(s).replace(/[^A-Za-z0-9._-]/g, '_');

function createEspnProvider({ dataDir, fetchImpl = fetch, leagues = LEAGUES, concurrency = 5, nowFn = Date.now, tz = DEFAULTS.tz }) {
  const limited = createLimiter(concurrency);
  const cacheDir = path.join(dataDir, 'cache');

  // ESPN sometimes answers 403 to one host from a data-centre address; the second host often does not.
  async function espnJson(pathAndQuery, onResponse) {
    let first = null;
    try {
      return await fetchJson(ESPN_BASE + pathAndQuery, fetchImpl, 3, status => { first = status; if (onResponse) onResponse(status); });
    } catch (err) {
      if (first !== 403) throw err;
      return await fetchJson(ESPN_ALT_BASE + pathAndQuery, fetchImpl, 2, onResponse);
    }
  }

  const readCache = (file, ttlMs) => {
    try {
      const stat = fs.statSync(file);
      if (Date.now() - stat.mtimeMs > ttlMs) return null;
      return JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch (_) { return null; }
  };
  const writeCache = (file, value) => {
    try {
      fs.mkdirSync(cacheDir, { recursive: true });
      fs.writeFileSync(file, JSON.stringify(value));
    } catch (_) { /* the cache is only an optimisation */ }
  };

  return {
    async getFixtures(dateStr) {
      // ESPN accepts an inclusive YYYYMMDD-YYYYMMDD range. One request per league
      // avoids tripling the daily scoreboard traffic and reduces rate-limit failures.
      // ESPN rejects the date-range form (HTTP 400), so ask day by day. An Athens calendar day only touches two UTC days.
      const days = [shiftDate(dateStr, -1), dateStr];
      const jobs = leagues.map(league => ({ league }));

      const results = await Promise.all(jobs.map(async job => {
        let responseStatus = null;
        try {
          const parts = await Promise.all(days.map(day => limited(() => espnJson(`/${job.league}/scoreboard?dates=${day.replace(/-/g, '')}`, status => { responseStatus = status; }))));
          const events = [];
          for (const part of parts) if (part && part.events) events.push(...part.events);
          return { ...job, data: parts.some(Boolean) ? { events } : null, responseStatus };
        } catch (err) {
          return { ...job, data: null, responseStatus, error: err };
        }
      }));

      const okLeagues = new Set();
      const seen = new Set();
      const fixtures = [];
      for (const r of results) {
        if (!r.data) continue;
        okLeagues.add(r.league);
        for (const event of r.data.events || []) {
          const fixture = parseFixture(event, r.league);
          if (!fixture) continue;
          const key = `${fixture.league}:${fixture.eventId}`;
          if (seen.has(key)) continue;
          seen.add(key);
          // Keep the original pre-match-only rule and Athens calendar-day boundary.
          if (fixture.state !== 'pre') continue;
          if (athensParts(fixture.kickoffMs, tz).date !== dateStr) continue;
          fixtures.push(fixture);
        }
      }
      const failedLeagues = leagues.filter(l => !okLeagues.has(l));
      if (!okLeagues.size) {
        const counts = new Map();
        for (const r of results) {
          const reason = r.responseStatus == null
            ? (r.error ? String(r.error.message || r.error).slice(0, 120) : 'no response')
            : `HTTP ${r.responseStatus}`;
          counts.set(reason, (counts.get(reason) || 0) + 1);
        }
        const summary = [...counts].map(([reason, count]) => `${reason} ×${count}`).join('; ');
        throw new Error(`ESPN: καμία διοργάνωση δεν επέστρεψε scoreboard (${summary || 'άγνωστο σφάλμα'}).`);
      }
      fixtures.sort((a, b) => a.kickoffMs - b.kickoffMs);
      return { fixtures, okLeagues: [...okLeagues], failedLeagues };
    },

    // Final scores for the given leagues around one date (Athens day +1 for late kick-offs). Used to settle past picks.
    async getResults(dateStr, leagueList) {
      const out = [];
      const days = [dateStr, shiftDate(dateStr, 1)];
      await Promise.all((leagueList || []).flatMap(league => days.map(async day => {
        let data = null;
        try { data = await limited(() => espnJson(`/${league}/scoreboard?dates=${day.replace(/-/g, '')}`)); } catch (_) { return; }
        for (const event of (data && data.events) || []) {
          const comp = event.competitions && event.competitions[0];
          const sides = (comp && comp.competitors) || [];
          const home = sides.find(x => x.homeAway === 'home'), away = sides.find(x => x.homeAway === 'away');
          if (!home || !away) continue;
          const type = (event.status && event.status.type) || (comp.status && comp.status.type) || {};
          const kickoffMs = Date.parse(event.date || comp.date || '');
          if (!Number.isFinite(kickoffMs)) continue;
          const name = x => String((x.team && x.team.displayName) || '');
          const base = { league, kickoffMs, home: name(home), away: name(away) };
          if (/postponed|canceled|cancelled|abandoned/i.test(String(type.name || type.description || ''))) { out.push({ ...base, status: 'void' }); continue; }
          if (type.completed !== true) continue;
          const hg = scoreValue(home.score), ag = scoreValue(away.score);
          if (Number.isFinite(hg) && Number.isFinite(ag)) out.push({ ...base, status: 'final', hg, ag });
        }
      })));
      return out;
    },

    async getTeamMatches(league, teamId, season) {
      const currentYear = athensParts(nowFn(), tz).year;
      const ttl = season <= currentYear - 2 ? 30 * 86400000 : 12 * 3600000;
      const schedule = async code => {
        const file = path.join(cacheDir, `${safeName(code)}_${safeName(teamId)}_${safeName(season)}.json`);
        const cached = readCache(file, ttl);
        if (cached) return cached;
        const data = await limited(() => espnJson(`/${code}/teams/${teamId}/schedule?season=${season}`));
        const matches = [];
        for (const event of (data && data.events) || []) {
          const match = parseFinishedMatch(event, code);
          if (match) matches.push(match);
        }
        writeCache(file, matches);
        return matches;
      };
      const own = await schedule(league);
      if (!CUP_LIKE.has(league)) return own;
      // European club: add the matches of its domestic league, found through the team record.
      let domestic = null;
      try {
        const teamFile = path.join(cacheDir, `team_${safeName(teamId)}.json`);
        let info = readCache(teamFile, 30 * 86400000);
        if (!info) {
          const data = await limited(() => espnJson(`/${league}/teams/${teamId}`));
          const slug = data && data.team && data.team.defaultLeague && data.team.defaultLeague.slug;
          info = { domestic: slug || null };
          writeCache(teamFile, info);
        }
        domestic = info.domestic;
      } catch (_) { /* without the domestic league only the European games count */ }
      if (!domestic || CUP_LIKE.has(domestic) || !/^[a-z]{3}\.(w\.)?\d$/.test(domestic)) return own;
      const home = await schedule(domestic).catch(() => []);
      return [...own, ...home];
    }
  };
}

/* --------------------------------------------------------------------- app */

const SECURITY_HEADERS = {
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
  'content-security-policy': "default-src 'self'; script-src 'unsafe-inline'; style-src 'unsafe-inline' https://fonts.googleapis.com; " +
    "font-src https://fonts.gstatic.com; img-src 'self' data:; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'"
};

// Final scores for one date. Every provider looks up the leagues it knows: the first success settles its own leagues,
// and the leagues it does not handle (Highlightly's hl.* codes are unknown to ESPN) go on to the next provider.
async function lookupResults(providers, date, leagues, log = () => {}) {
  let remaining = [...leagues];
  const results = [];
  for (const provider of providers) {
    if (!remaining.length) break;
    if (!provider || typeof provider.getResults !== 'function') continue;
    const mine = typeof provider.handlesLeague === 'function'
      ? remaining.filter(l => provider.handlesLeague(l))
      : remaining.filter(l => !String(l).startsWith('hl.'));
    if (!mine.length) continue;
    try { results.push(...await provider.getResults(date, mine)); remaining = remaining.filter(l => !mine.includes(l)); }
    catch (err) { log(`results lookup failed for ${date}: ${String(err && err.message || err).slice(0, 100)}`); }
  }
  return results;
}

function createApp(options = {}) {
  const cfg = options.cfg || loadConfig();
  const nowFn = options.nowFn || Date.now;
  const dataDir = options.dataDir || process.env.DATA_DIR || path.join(__dirname, 'data');
  const footballDataKey = process.env.FOOTBALL_DATA_TOKEN || process.env.FOOTBALL_DATA_API_KEY || process.env.FOOTBALL_DATA_KEY || '';
  const primaryProvider = options.provider || (footballDataKey
    ? createFootballDataProvider({ dataDir, nowFn })
    : createEspnProvider({ dataDir, nowFn }));
  // Fail over as a complete provider run. Never combine fixture IDs from one provider
  // with history IDs from another provider.
  const fallbackProvider = options.fallbackProvider || (options.provider ? null : (footballDataKey
    ? createEspnProvider({ dataDir, nowFn })
    : null));
  // African leagues that ESPN does not list. Only active when HIGHLIGHTLY_KEY is set (or a provider is injected).
  const hlProvider = options.hlProvider !== undefined ? options.hlProvider
    : (options.provider || options.providers || !process.env.HIGHLIGHTLY_KEY ? null : createHighlightlyProvider({ dataDir, nowFn }));
  const providers = options.providers || [primaryProvider, fallbackProvider, hlProvider].filter(Boolean);
  const provider = primaryProvider;
  const sofaScan = options.sofaScan || createSofascoreScan();
  const hlScan = options.hlScan || createHighlightlyScan();
  const hlExtra = options.hlExtra || createHighlightlyExtra();
  const refereeProvider = options.refereeProvider || (process.env.REFEREE_PROVIDER === 'sofascore' ? createSofascoreRefereeProvider() : null);
  const whistleIqProvider = options.whistleIqProvider || (process.env.WHISTLEIQ_RAPIDAPI_KEY ? createWhistleIqProvider() : null);
  const adminToken = options.adminToken !== undefined ? options.adminToken : (process.env.ADMIN_TOKEN || '');
  const csvLoader = options.csvLoader !== undefined ? options.csvLoader : (options.providers ? null : createCsvLoader({ cacheDir: path.join(dataDir, 'csv'), log: { warn: (...a) => (options.log || console.log)('[trine]', ...a) } }));
  const indexFile = options.indexFile || path.join(__dirname, 'index.html');
  const picksFile = path.join(dataDir, 'picks.json');
  const historyFile = path.join(dataDir, 'history.json');
  const log = options.log || ((...args) => console.log('[trine]', ...args));

  const state = { picks: null, running: false, lastError: null, lastAttemptAt: 0 };

  try { state.picks = JSON.parse(fs.readFileSync(picksFile, 'utf8')); } catch (_) { /* first start */ }
  let history = {};
  try { history = JSON.parse(fs.readFileSync(historyFile, 'utf8')) || {}; } catch (_) { /* no history yet */ }
  if (state.picks) history = addDay(history, state.picks);

  const overridesFile = options.overridesFile || path.join(__dirname, 'history-overrides.json');
  const readOverrides = () => { try { return JSON.parse(fs.readFileSync(overridesFile, 'utf8')) || {}; } catch (_) { return {}; } };
  let settling = false, lastSettleAt = 0;
  // Settles every finished pick automatically from real scores; manual overrides from history-overrides.json always win.
  async function settleHistory() {
    if (settling) return;
    settling = true; lastSettleAt = Date.now();
    try {
      const now = nowFn();
      const overrides = readOverrides();
      let changed = false;
      const lists = ['ippoAlert', 'bookAlert', 'streakDraws', 'nearMisses'];
      const pending = pendingByDate(history, now);
      const results = [];
      for (const [date, leagueSet] of pending) {
        results.push(...await lookupResults(providers, date, [...leagueSet], log));
      }
      for (const date of Object.keys(history)) {
        for (const name of lists) {
          for (const pick of history[date][name] || []) if (settlePick(date, pick, results, sameTeam, overrides, now)) changed = true;
        }
      }
      if (changed) {
        try { fs.mkdirSync(dataDir, { recursive: true }); fs.writeFileSync(`${historyFile}.tmp`, JSON.stringify(history)); fs.renameSync(`${historyFile}.tmp`, historyFile); }
        catch (err) { log('could not save history.json:', err.message); }
      }
    } catch (err) { log('settlement failed:', String(err && err.message || err)); }
    finally { settling = false; }
  }

  async function runNow() {
    if (state.running) return false;
    state.running = true;
    state.lastAttemptAt = Date.now();
    const startedAt = nowFn();
    const dateStr = athensParts(startedAt, cfg.tz).date;
    log(`building picks for ${dateStr}`);
    try {
      const picks = await buildPicksWithFallback(providers, dateStr, startedAt, cfg, (failed, error) => {
        log(`provider ${failed.name || 'unnamed'} failed, continuing with the others: ${error.message || error}`);
      });
      if (csvLoader) {
        try { picks.reports = await buildReports(picks.matches || [], startedAt, csvLoader, log); }
        catch (err) { log('pre-match reports failed:', String(err && err.message || err)); picks.reports = []; }
      }
      try { picks.extraFixtures = await hlExtra.getExtra(dateStr, picks.matches || [], sameTeam); }
      catch (err) { log('extra schedule failed:', String(err && err.message || err)); picks.extraFixtures = []; }
      state.picks = picks;
      state.lastError = null;
      try {
        fs.mkdirSync(dataDir, { recursive: true });
        fs.writeFileSync(`${picksFile}.tmp`, JSON.stringify(picks));
        fs.renameSync(`${picksFile}.tmp`, picksFile);
      } catch (err) { log('could not save picks.json:', err.message); }
      try {
        history = addDay(history, picks);
        fs.writeFileSync(`${historyFile}.tmp`, JSON.stringify(history));
        fs.renameSync(`${historyFile}.tmp`, historyFile);
      } catch (err) { log('could not save history.json:', err.message); }
      log(`done: ${picks.fixtures} fixtures, ${picks.ippoAlert.length} ippo, ${picks.bookAlert.length} book, ` +
        `${picks.stats.insufficientHistory} without enough history, ${picks.skipped.length} skipped, ${picks.coverage.failed.length} leagues unavailable`);
      log('providers: ' + picks.coverage.providers.map(p => p.status === 'ok'
        ? `${p.name}=${p.fixtures} fixtures/${p.okLeagues.length} leagues`
        : `${p.name}=FAILED (${p.error})`).join(', ') +
        ` | merged duplicates: ${picks.coverage.merge.duplicatesMerged}, possible duplicates: ${picks.coverage.merge.possibleDuplicates.length}`);
    } catch (err) {
      state.lastError = String(err && err.message || err);
      log('run failed:', state.lastError);
    } finally {
      state.running = false;
    }
    return true;
  }

  // Runs the job when today's picks are missing and it is 07:00 or later in Athens.
  // Called by the timer and by every /api/picks request, so a sleeping host still catches up.
  function ensureFresh() {
    if (state.running) return;
    const now = athensParts(nowFn(), cfg.tz);
    if (now.minutes < cfg.runFromMinute) return;
    if (state.picks && state.picks.date === now.date) return;
    if (Date.now() - state.lastAttemptAt < cfg.retryMs) return;
    runNow();
  }

  function payload() {
    const base = { today: athensParts(nowFn(), cfg.tz).date, running: state.running, lastError: state.lastError };
    if (!state.picks) return { ...base, status: 'pending' };
    return { ...base, status: 'ready', ...state.picks };
  }

  const sendJson = (res, code, body, extra = {}) => {
    send(res, code, JSON.stringify(body), { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...extra });
  };
  const sendText = (res, code, text, type = 'text/plain; charset=utf-8') => {
    send(res, code, text, { 'content-type': type });
  };
  // Text over 1 KB is gzipped when the browser accepts it: the page and the picks load several times faster on mobile data.
  const send = (res, code, text, headers) => {
    const accepts = String(res.req && res.req.headers['accept-encoding'] || '');
    if (text.length > 1024 && /\bgzip\b/.test(accepts)) {
      const body = zlib.gzipSync(text);
      res.writeHead(code, { ...headers, ...SECURITY_HEADERS, 'content-encoding': 'gzip', vary: 'accept-encoding', 'content-length': body.length });
      res.end(body);
      return;
    }
    res.writeHead(code, { ...headers, ...SECURITY_HEADERS });
    res.end(text);
  };

  const readBody = (req, limit = 400000) => new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', c => { size += c.length; if (size > limit) { reject(new Error('too large')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => { try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')); } catch (e) { reject(new Error('bad json')); } });
    req.on('error', reject);
  });

  const tokenOk = req => {
    if (!adminToken) return false;
    const given = Buffer.from(String(req.headers['x-admin-token'] || ''));
    const wanted = Buffer.from(adminToken);
    return given.length === wanted.length && crypto.timingSafeEqual(given, wanted);
  };

  const server = http.createServer((req, res) => {
    let pathname;
    try { pathname = new URL(req.url, 'http://localhost').pathname; } catch (_) { return sendText(res, 400, 'Bad request'); }
    const isRead = req.method === 'GET' || req.method === 'HEAD';

    if (pathname === '/api/picks' && isRead) { ensureFresh(); return sendJson(res, 200, payload()); }
    if (pathname === '/api/history' && isRead) {
      if (Date.now() - lastSettleAt > 5 * 60 * 1000) settleHistory();
      return sendJson(res, 200, { days: toList(history), updatedAt: new Date().toISOString() });
    }
    if (pathname === '/api/analyze' && req.method === 'POST') {
      readBody(req).then(body => {
        const days = Array.isArray(body.days) ? body.days.slice(0, 120) : [];
        sendJson(res, 200, analyze(days, nowFn()));
      }).catch(() => sendJson(res, 400, { error: 'bad request' }));
      return;
    }
    if (pathname === '/api/settle' && req.method === 'POST') {
      // Looks up final scores for picks a browser still holds as pending (the server may have restarted and lost its own history).
      readBody(req).then(async body => {
        const picks = (Array.isArray(body.picks) ? body.picks : []).slice(0, 120).filter(p => p && p.home && p.away && p.market && p.league && /^\d{4}-\d{2}-\d{2}$/.test(p.date || ''));
        const now = nowFn(), overrides = readOverrides(), byDate = new Map();
        for (const p of picks) { if (!byDate.has(p.date)) byDate.set(p.date, new Set()); byDate.get(p.date).add(p.league); }
        const results = [];
        for (const [date, set] of [...byDate].slice(0, 12)) {
          results.push(...await lookupResults(providers, date, [...set].slice(0, 30)));
        }
        const settled = {};
        for (const p of picks) {
          const copy = { ...p }; delete copy.result;
          if (settlePick(p.date, copy, results, sameTeam, overrides, now) && copy.result) settled[pickKey(p.date, p)] = copy.result;
        }
        sendJson(res, 200, { settled });
      }).catch(() => sendJson(res, 400, { error: 'bad request' }));
      return;
    }
    if (pathname === '/api/hl-scan' && isRead) {
      const sp = new URL(req.url, 'http://localhost').searchParams;
      const q = sp.get('date');
      const date = /^\d{4}-\d{2}-\d{2}$/.test(q || '') ? q : athensParts(nowFn(), cfg.tz).date;
      if (!hlScan.enabled) return sendJson(res, 200, { reachable: false, source: 'Highlightly', error: 'HIGHLIGHTLY_KEY is not set' });
      hlScan.scan(date, { pages: Number(sp.get('pages')) || 1, h2h: sp.get('h2h') === '1', leagueId: sp.get('leagueId') })
        .then(data => sendJson(res, 200, { reachable: true, source: 'Highlightly (free plan), diagnostic only', ...data }))
        .catch(err => sendJson(res, 200, { reachable: false, source: 'Highlightly', error: String(err.message || err) }));
      return;
    }
    if (pathname === '/api/sofa-scan' && isRead) {
      const q = new URL(req.url, 'http://localhost').searchParams.get('date');
      const date = /^\d{4}-\d{2}-\d{2}$/.test(q || '') ? q : athensParts(nowFn(), cfg.tz).date;
      sofaScan.scan(date).then(data => sendJson(res, 200, { reachable: true, source: 'Sofascore (unofficial), diagnostic only', ...data }))
        .catch(err => sendJson(res, 200, { reachable: false, source: 'Sofascore', error: String(err.message || err) }));
      return;
    }
    if (pathname === '/api/referees' && isRead) {
      if (!refereeProvider) return sendJson(res, 503, { status: 'disabled', message: 'Set REFEREE_PROVIDER=sofascore to enable the optional referee source.' });
      const requestedDate = new URL(req.url, 'http://localhost').searchParams.get('date');
      const date = /^\d{4}-\d{2}-\d{2}$/.test(requestedDate || '') ? requestedDate : athensParts(nowFn(), cfg.tz).date;
      (async () => {
        const fixtureData = await getFixturesWithFallback(providers, date, (failed, next, error) => {
          log(`referee fixture fallback: ${failed.name || 'primary'} failed; trying ${next.name || 'fallback'}: ${error.message || error}`);
        });
        const assignments = await refereeProvider.getDailyAssignments(date, fixtureData.fixtures);
        const ids = [...new Set(assignments.filter(x => x.referee).map(x => x.referee.id))];
        const stats = await Promise.all(ids.map(async id => {
          try { return [id, await refereeProvider.getRefereeStats(id)]; }
          catch (err) { return [id, { unavailable: true, error: String(err.message || err) }]; }
        }));
        return { date, source: 'Sofascore (unofficial public web API)', assignments, refereeStats: Object.fromEntries(stats) };
      })().then(data => sendJson(res, 200, data)).catch(err => sendJson(res, 502, { status: 'provider_error', source: 'Sofascore', error: String(err.message || err) }));
      return;
    }
    const whistleMatch = pathname.match(/^\/api\/whistleiq\/referees\/(\d+)\/career-stats$/);
    if (whistleMatch && isRead) {
      if (!whistleIqProvider) return sendJson(res, 503, { status: 'disabled', message: 'WHISTLEIQ_RAPIDAPI_KEY is not configured.' });
      const query = new URL(req.url, 'http://localhost').searchParams;
      const timeInterval = query.get('timeInterval') || 'ALLTIME';
      const offset = query.get('offset') || '0';
      const limit = query.get('limit') || '20';
      whistleIqProvider.getCareerStats(whistleMatch[1], { timeInterval, offset, limit })
        .then(data => sendJson(res, 200, { source: 'WhistleIQ via RapidAPI', officialId: whistleMatch[1], ...data }))
        .catch(err => sendJson(res, err.code === 'WHISTLEIQ_NOT_CONFIGURED' ? 503 : 502, {
          status: 'provider_error', source: 'WhistleIQ', error: String(err.message || err)
        }));
      return;
    }
    if (pathname === '/healthz' && isRead) return sendText(res, 200, 'ok');
    if (pathname === '/robots.txt' && isRead) return sendText(res, 200, 'User-agent: *\nAllow: /\n');
    if ((pathname === '/' || pathname === '/index.html') && isRead) {
      try { return sendText(res, 200, fs.readFileSync(indexFile, 'utf8'), 'text/html; charset=utf-8'); }
      catch (_) { return sendText(res, 500, 'index.html λείπει από τον διακομιστή'); }
    }
    if (pathname === '/api/run' && req.method === 'POST') {
      if (!adminToken) return sendText(res, 404, 'Not found');
      if (!tokenOk(req)) return sendJson(res, 403, { error: 'forbidden' });
      runNow();
      return sendJson(res, 202, { started: true });
    }
    if (['/api/picks', '/api/referees', '/healthz', '/', '/index.html', '/api/run'].includes(pathname)) return sendText(res, 405, 'Method not allowed');
    return sendText(res, 404, 'Not found');
  });

  let timer = null;
  return {
    server,
    state,
    runNow,
    ensureFresh,
    start(port) {
      timer = setInterval(() => { ensureFresh(); if (Date.now() - lastSettleAt > 20 * 60 * 1000) settleHistory(); }, 60 * 1000);
      timer.unref();
      ensureFresh();
      return new Promise(resolve => server.listen(port, () => resolve(server.address().port)));
    },
    stop() {
      if (timer) clearInterval(timer);
      return new Promise(resolve => server.close(() => resolve()));
    }
  };
}

/* ------------------------------------------------------------------- main */

if (require.main === module) {
  const app = createApp();
  const port = numEnv('PORT', 3000);
  app.start(port).then(p => console.log(`[trine] listening on ${p}`));
  const shutdown = () => app.stop().then(() => process.exit(0));
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
  process.on('unhandledRejection', err => console.error('[trine] unhandled rejection:', err));
}

module.exports = {
  createApp, lookupResults, createEspnProvider, createFootballDataProvider, buildPicks, buildPicksWithFallback, withProviderFallback, evaluateFixture, parseFixture, parseFinishedMatch,
  mergeFixtureLists, sameTeam, teamTokens,
  rates, combine, resultFor, athensParts, shiftDate, DEFAULTS, LEAGUES, EUROPEAN, CUP_LIKE, CALENDAR_YEAR, buildReports, seasonStartMs, drawStreak
};
