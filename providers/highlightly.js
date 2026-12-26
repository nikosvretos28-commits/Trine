'use strict';

// Highlightly adapter for African domestic leagues, which ESPN does not list.
// All IDs returned here belong to Highlightly: never mix them with the IDs of another provider.
//
// Request budget (free plan: 100/day, shared with the diagnostics): the day's whole match list is read once (about
// 1-5 pages), then filtered to the leagues below, plus the whole current season of a league (about 3-4 pages) once per cache period, only for leagues
// that actually play that day. A hard daily cap stops the calls before the free quota is used up.
const BASE = 'https://soccer.highlightly.net';
const ATHENS = 'Europe/Athens';

// code -> { id: Highlightly league id, name }. Egypt and Algeria are not here yet: Highlightly returned no
// league for them on the days checked. Add them once their ids are known. Do NOT add a league that ESPN or
// Football-Data already lists: the same match under two league codes would be analysed twice.
const HL_LEAGUES = {
  'hl.mar.1': { id: 170984, name: 'Botola Pro' },
  'hl.ken.1': { id: 235660, name: 'FKF Premier League' },
  'hl.nga.1': { id: 340333, name: 'NPFL' },
  'hl.sen.1': { id: 343737, name: 'Ligue 1' },
  'hl.tun.1': { id: 172686, name: 'Ligue 1' },
  'hl.gha.1': { id: 485854, name: 'Premier League' },
  'hl.civ.1': { id: 329270, name: 'Ligue 1' },
  'hl.cmr.1': { id: 350545, name: 'Elite One' },
  'hl.cod.1': { id: 361608, name: 'Ligue 1' },
  'hl.eth.1': { id: 309697, name: 'Premier League' },
  'hl.zam.1': { id: 341184, name: 'Super League' },
  'hl.mtn.1': { id: 649246, name: 'Premier League' },
  'hl.tun.2': { id: 705412, name: 'Ligue 2' },
  'hl.ken.2': { id: 236511, name: 'Super League' },
  'hl.gha.2': { id: 1018580, name: 'Division One League' },
  // Not covered by ESPN or Football-Data (checked against their league lists).
  'hl.cyp.1': { id: 271402, name: 'First Division' },
  'hl.isr.1': { id: 326717, name: "Ligat Ha'al" },
  'hl.isr.2': { id: 325866, name: 'Liga Leumit' },
  'hl.gre.2': { id: 421178, name: 'Super League 2' },
  'hl.tur.2': { id: 174388, name: '1. Lig' },
  'hl.aze.1': { id: 357353, name: 'Premier League' },
  'hl.ksa.2': { id: 262892, name: 'First Division League' },
  'hl.vie.1': { id: 290124, name: 'V.League 1' },
  'hl.idn.1': { id: 233958, name: 'Liga 1' },
  'hl.omn.1': { id: 346290, name: 'Professional League' }
};
const LEAGUES = Object.keys(HL_LEAGUES);

const NOT_PLAYABLE = /finish|full.?time|ended|after|live|half|progress|postpon|cancel|abandon|suspend|interrupt|awarded|walkover/i;
const FINISHED = /finish|full.?time|ended|after (extra|pen)/i;
const NOT_FINISHED_OR_VOID = /postpon|cancel|abandon|suspend|interrupt|awarded|walkover|live|half|progress/i;

function dateInAthens(value) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: ATHENS, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(value));
}
function shiftDate(dateStr, days) {
  const [y, m, d] = dateStr.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d + days)).toISOString().slice(0, 10);
}
function yearInAthens(ms) { return Number(dateInAthens(ms).slice(0, 4)); }

function parseScore(match) {
  const cur = match && match.state && match.state.score && match.state.score.current;
  const m = /^\s*(\d+)\s*[-:]\s*(\d+)\s*$/.exec(String(cur == null ? '' : cur));
  return m ? [Number(m[1]), Number(m[2])] : null;
}
function describe(match) { return String((match && match.state && match.state.description) || ''); }
function teamOf(t) { return t && t.id != null && t.name ? { id: String(t.id), name: String(t.name) } : null; }

function normalizeFixture(match, code) {
  const home = teamOf(match && match.homeTeam), away = teamOf(match && match.awayTeam);
  const kickoffMs = Date.parse(match && match.date || '');
  if (!home || !away || match.id == null || !Number.isFinite(kickoffMs)) return null;
  if (NOT_PLAYABLE.test(describe(match)) || parseScore(match)) return null; // only matches that have not started
  return {
    eventId: String(match.id), league: code,
    kickoff: new Date(kickoffMs).toISOString(), kickoffMs, state: 'pre',
    home, away
  };
}

function normalizeFinished(match, nowMs) {
  const home = teamOf(match && match.homeTeam), away = teamOf(match && match.awayTeam);
  const kickoffMs = Date.parse(match && match.date || '');
  const score = parseScore(match);
  if (!home || !away || match.id == null || !Number.isFinite(kickoffMs) || !score) return null;
  const text = describe(match);
  const done = FINISHED.test(text) || (!NOT_FINISHED_OR_VOID.test(text) && kickoffMs < nowMs - 4 * 3600 * 1000);
  if (!done || kickoffMs > nowMs) return null;
  return { id: String(match.id), date: kickoffMs, homeId: home.id, awayId: away.id, hg: score[0], ag: score[1] };
}

// A finished (or void) match as the settlement code wants it: names, kickoff, status and score.
function normalizeResult(match, code, nowMs) {
  const home = teamOf(match && match.homeTeam), away = teamOf(match && match.awayTeam);
  const kickoffMs = Date.parse(match && match.date || '');
  if (!home || !away || !Number.isFinite(kickoffMs)) return null;
  const base = { league: code, kickoffMs, home: home.name, away: away.name };
  if (/postpon|cancel|abandon/i.test(describe(match))) return { ...base, status: 'void' };
  const fin = normalizeFinished(match, nowMs);
  return fin ? { ...base, status: 'final', hg: fin.hg, ag: fin.ag } : null;
}

function createHighlightlyProvider({
  key = process.env.HIGHLIGHTLY_KEY, fetchImpl = fetch, dataDir = './data', timeoutMs = 15000,
  nowFn = Date.now, gapMs = 400, ttlMs = 6 * 3600 * 1000, dailyCap = Number(process.env.HL_DAILY_CAP) || 90, leagues = HL_LEAGUES
} = {}) {
  const fs = require('node:fs');
  const path = require('node:path');
  const cacheDir = path.join(dataDir, 'highlightly-cache');
  const seasonOf = new Map();      // league code -> Highlightly season label seen on today's fixtures
  const seasonCache = new Map();   // league code -> Promise of finished matches
  const resultsCache = new Map();  // date -> { at, list } of that day's raw matches
  let day = '', used = 0;

  // One request at a time with a short pause, and a retry when the plan answers 429 (too many requests per second).
  // Without this, many leagues loading their seasons at once were rejected and their fixtures skipped.
  let chain = Promise.resolve();
  const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
  function call(pathname, params, cap = dailyCap) {
    const run = chain.then(() => request(pathname, params, cap));
    chain = run.then(() => sleep(gapMs), () => sleep(gapMs));
    return run;
  }
  async function request(pathname, params, cap) {
    if (!key) { const e = new Error('HIGHLIGHTLY_KEY is not set'); e.code = 'HIGHLIGHTLY_NOT_CONFIGURED'; throw e; }
    for (let attempt = 1; ; attempt += 1) {
      const today = new Date(nowFn()).toISOString().slice(0, 10);
      if (day !== today) { day = today; used = 0; }
      if (used >= cap) throw new Error(`Highlightly daily budget reached (${cap} requests)`);
      used += 1;
      const res = await fetchImpl(`${BASE}${pathname}?${new URLSearchParams(params)}`, {
        headers: { accept: 'application/json', 'x-rapidapi-key': key }, signal: AbortSignal.timeout(timeoutMs)
      });
      if (res.status === 429 && attempt < 4) {
        const wait = Number(res.headers && res.headers.get && res.headers.get('retry-after'));
        await sleep(Math.min(10000, (Number.isFinite(wait) && wait > 0 ? wait * 1000 : 1500 * attempt)));
        continue;
      }
      if (!res.ok) throw new Error(`Highlightly HTTP ${res.status}`);
      return res.json();
    }
  }
  const listOf = data => (Array.isArray(data && data.data) ? data.data : Array.isArray(data) ? data : []);

  function readCache(file) {
    try {
      const stat = fs.statSync(file);
      if (nowFn() - stat.mtimeMs > ttlMs) return null;
      return JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch (_) { return null; }
  }
  function writeCache(file, value) {
    try { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, JSON.stringify(value)); } catch (_) { /* cache is optional */ }
  }

  async function loadSeason(code) {
    const season = seasonOf.get(code);
    const file = path.join(cacheDir, `${code}-${season}.json`);
    const cached = readCache(file);
    if (cached) return cached;
    const out = [], seen = new Set();
    for (let page = 0; page < 8; page += 1) {
      const data = await call('/matches', { leagueId: leagues[code].id, season, limit: 100, offset: page * 100 });
      const list = listOf(data);
      for (const m of list) {
        const n = normalizeFinished(m, nowFn());
        if (n && !seen.has(n.id)) { seen.add(n.id); out.push(n); }
      }
      if (list.length < 100) break;
    }
    writeCache(file, out);
    return out;
  }

  return {
    name: 'highlightly',
    async getFixtures(dateStr) {
      const byId = new Map(Object.keys(leagues).map(code => [String(leagues[code].id), code]));
      const fixtures = [], seen = new Set();
      let read = 0, complete = false, failure = null;
      try {
        for (let page = 0; page < 6; page += 1) {
          const data = await call('/matches', { date: dateStr, timezone: ATHENS, limit: 100, offset: page * 100 });
          const list = listOf(data);
          read += list.length;
          for (const m of list) {
            const code = byId.get(String(m && m.league && m.league.id));
            if (!code) continue;
            if (m.league.season != null && !seasonOf.has(code)) seasonOf.set(code, m.league.season);
            const f = normalizeFixture(m, code);
            if (!f || dateInAthens(f.kickoffMs) !== dateStr || seen.has(f.eventId)) continue;
            seen.add(f.eventId); fixtures.push(f);
          }
          if (list.length < 100) { complete = true; break; }
        }
      } catch (err) { failure = err; }
      if (!read && failure) throw failure;
      // A cut-off listing (budget or page limit) still returns what it read, but no league is called "complete".
      const codes = Object.keys(leagues);
      fixtures.sort((a, b) => a.kickoffMs - b.kickoffMs);
      return complete ? { fixtures, okLeagues: codes, failedLeagues: [] } : { fixtures, okLeagues: [], failedLeagues: codes };
    },
    handlesLeague: league => Boolean(leagues[league]),
    // Final scores for picks on one date. Reads that day (and the next, for late kickoffs) once and caches it for an hour.
    // Settlement may not use the last 10 requests of the day: they stay for tomorrow's fixtures.
    async getResults(dateStr, leagueList) {
      const wanted = new Set((leagueList || []).filter(l => leagues[l]));
      if (!wanted.size) return [];
      const byId = new Map([...wanted].map(code => [String(leagues[code].id), code]));
      const out = [], done = new Set();
      for (const day of [dateStr, shiftDate(dateStr, 1)]) {
        const cached = resultsCache.get(day);
        let list;
        if (cached && nowFn() - cached.at < 3600000) list = cached.list;
        else {
          list = [];
          for (let page = 0; page < 6; page += 1) {
            const data = await call('/matches', { date: day, timezone: ATHENS, limit: 100, offset: page * 100 }, Math.max(0, dailyCap - 10));
            const part = listOf(data);
            list.push(...part);
            if (part.length < 100) break;
          }
          resultsCache.set(day, { at: nowFn(), list });
        }
        for (const m of list) {
          const code = byId.get(String(m && m.league && m.league.id));
          const r = code && !done.has(m.id) && normalizeResult(m, code, nowFn());
          if (r) { done.add(m.id); out.push(r); }
        }
      }
      return out;
    },
    // Highlightly lists a whole season in one go, so only the first season Trine asks for (this calendar year)
    // returns matches: the current season of the league. Older seasons are not fetched, to save the quota.
    async getTeamMatches(league, teamId, season) {
      if (!leagues[league] || !seasonOf.has(league)) return [];
      if (Number(season) !== yearInAthens(nowFn())) return [];
      if (!seasonCache.has(league)) {
        const pending = loadSeason(league);
        seasonCache.set(league, pending);
        pending.then(() => setTimeout(() => seasonCache.delete(league), ttlMs).unref(), () => seasonCache.delete(league));
      }
      const all = await seasonCache.get(league);
      const id = String(teamId);
      return all.filter(m => m.homeId === id || m.awayId === id);
    }
  };
}

module.exports = { createHighlightlyProvider, HL_LEAGUES, LEAGUES, normalizeFixture, normalizeFinished, normalizeResult, parseScore };
