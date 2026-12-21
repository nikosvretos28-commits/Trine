'use strict';

// Highlightly adapter for African domestic leagues, which ESPN does not list.
// All IDs returned here belong to Highlightly: never mix them with the IDs of another provider.
//
// Request budget (free plan: 100/day, shared with the diagnostics): one request per league per day for the
// fixtures, plus the whole current season of a league (about 3-4 pages) once per cache period, only for leagues
// that actually play that day. A hard daily cap stops the calls before the free quota is used up.
const BASE = 'https://soccer.highlightly.net';
const ATHENS = 'Europe/Athens';

// code -> { id: Highlightly league id, name }. Egypt and Algeria are not here yet: Highlightly returned no
// league for them on the day the list was made. Add them once their ids are known.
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
  'hl.mtn.1': { id: 649246, name: 'Premier League' }
};
const LEAGUES = Object.keys(HL_LEAGUES);

const NOT_PLAYABLE = /finish|full.?time|ended|after|live|half|progress|postpon|cancel|abandon|suspend|interrupt|awarded|walkover/i;
const FINISHED = /finish|full.?time|ended|after (extra|pen)/i;
const NOT_FINISHED_OR_VOID = /postpon|cancel|abandon|suspend|interrupt|awarded|walkover|live|half|progress/i;

function dateInAthens(value) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: ATHENS, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(value));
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

function createHighlightlyProvider({
  key = process.env.HIGHLIGHTLY_KEY, fetchImpl = fetch, dataDir = './data', timeoutMs = 15000,
  nowFn = Date.now, ttlMs = 6 * 3600 * 1000, dailyCap = Number(process.env.HL_DAILY_CAP) || 70, leagues = HL_LEAGUES
} = {}) {
  const fs = require('node:fs');
  const path = require('node:path');
  const cacheDir = path.join(dataDir, 'highlightly-cache');
  const seasonOf = new Map();      // league code -> Highlightly season label seen on today's fixtures
  const seasonCache = new Map();   // league code -> Promise of finished matches
  let day = '', used = 0;

  async function call(pathname, params) {
    if (!key) { const e = new Error('HIGHLIGHTLY_KEY is not set'); e.code = 'HIGHLIGHTLY_NOT_CONFIGURED'; throw e; }
    const today = new Date(nowFn()).toISOString().slice(0, 10);
    if (day !== today) { day = today; used = 0; }
    if (used >= dailyCap) throw new Error(`Highlightly daily budget reached (${dailyCap} requests)`);
    used += 1;
    const res = await fetchImpl(`${BASE}${pathname}?${new URLSearchParams(params)}`, {
      headers: { accept: 'application/json', 'x-rapidapi-key': key }, signal: AbortSignal.timeout(timeoutMs)
    });
    if (!res.ok) throw new Error(`Highlightly HTTP ${res.status}`);
    return res.json();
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
      const okLeagues = [], failedLeagues = [], fixtures = [], seen = new Set();
      for (const code of Object.keys(leagues)) {
        try {
          const data = await call('/matches', { leagueId: leagues[code].id, date: dateStr, timezone: ATHENS, limit: 100 });
          const list = listOf(data);
          for (const m of list) {
            if (m && m.league && m.league.season != null && !seasonOf.has(code)) seasonOf.set(code, m.league.season);
            const f = normalizeFixture(m, code);
            if (!f || dateInAthens(f.kickoffMs) !== dateStr || seen.has(f.eventId)) continue;
            seen.add(f.eventId); fixtures.push(f);
          }
          okLeagues.push(code);
        } catch (err) {
          failedLeagues.push(code);
          if (/daily budget/.test(String(err.message))) { for (const rest of Object.keys(leagues)) if (!okLeagues.includes(rest) && !failedLeagues.includes(rest)) failedLeagues.push(rest); break; }
        }
      }
      if (!okLeagues.length && failedLeagues.length) throw new Error('Highlightly: no league could be read');
      fixtures.sort((a, b) => a.kickoffMs - b.kickoffMs);
      return { fixtures, okLeagues, failedLeagues };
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

module.exports = { createHighlightlyProvider, HL_LEAGUES, LEAGUES, normalizeFixture, normalizeFinished, parseScore };
