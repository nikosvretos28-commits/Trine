'use strict';

// Football-Data.org v4 adapter. All returned IDs belong to this provider;
// never mix them with ESPN or API-Football IDs.
const BASE = 'https://api.football-data.org/v4';
const COMPETITIONS = {
  PL: 'eng.1', BL1: 'ger.1', SA: 'ita.1', PD: 'esp.1', FL1: 'fra.1',
  DED: 'ned.1', BJL: 'bel.1', PPL: 'por.1', BSA: 'bra.1'
};
const LEAGUES = [
  'eng.1', 'sco.1', 'ger.1', 'ita.1', 'esp.1', 'fra.1', 'ned.1', 'bel.1', 'por.1', 'tur.1', 'gre.1', 'arg.1', 'aut.1',
  'bra.1', 'den.1', 'fin.1', 'irl.1', 'jpn.1', 'mex.1', 'nor.1', 'pol.1', 'rou.1', 'rus.1', 'swe.1', 'sui.1', 'usa.1'
];
const ATHENS = 'Europe/Athens';

function dateInAthens(value) {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: ATHENS, year: 'numeric', month: '2-digit', day: '2-digit'
  }).format(new Date(value));
}
function seasonStart(year) {
  // Football-Data's season parameter is the calendar year in which the season starts.
  return Number(year);
}
function shiftDate(dateStr, days) {
  const [y, m, d] = dateStr.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d + days)).toISOString().slice(0, 10);
}
function normalizeFixture(match, leagueCode) {
  const home = match && match.homeTeam, away = match && match.awayTeam;
  const kickoffMs = Date.parse(match && match.utcDate || '');
  if (!home || !away || home.id == null || away.id == null || !Number.isFinite(kickoffMs)) return null;
  const status = String(match.status || '');
  if (!['SCHEDULED', 'TIMED'].includes(status)) return null;
  const ref = Array.isArray(match.referees) ? match.referees.find(r => r && r.name && (!r.type || r.type === 'REFEREE')) : null;
  return {
    ...(ref ? { referee: String(ref.name) } : {}),
    eventId: String(match.id), league: leagueCode,
    kickoff: new Date(kickoffMs).toISOString(), kickoffMs, state: 'pre',
    home: { id: String(home.id), name: String(home.name || '') },
    away: { id: String(away.id), name: String(away.name || '') }
  };
}
function normalizeFinished(match) {
  const home = match && match.homeTeam, away = match && match.awayTeam;
  const score = match && match.score && match.score.fullTime;
  const kickoffMs = Date.parse(match && match.utcDate || '');
  if (!home || !away || home.id == null || away.id == null || match.status !== 'FINISHED' ||
      !Number.isFinite(kickoffMs) || !score || score.home == null || score.away == null ||
      score.home === '' || score.away === '' ||
      !Number.isFinite(Number(score.home)) || !Number.isFinite(Number(score.away))) return null;
  return {
    id: String(match.id), date: kickoffMs,
    homeId: String(home.id), awayId: String(away.id),
    hg: Number(score.home), ag: Number(score.away)
  };
}
function createFootballDataProvider({
  apiKey = process.env.FOOTBALL_DATA_TOKEN || process.env.FOOTBALL_DATA_API_KEY || process.env.FOOTBALL_DATA_KEY || '',
  fetchImpl = fetch, dataDir = './data', timeoutMs = 15000,
  minIntervalMs = 6100, nowFn = Date.now
} = {}) {
  const fs = require('node:fs');
  const path = require('node:path');
  let lastRequestAt = 0;
  let queue = Promise.resolve();
  const seasonCache = new Map();
  let competitionCache = null;
  let competitionCacheAt = 0;

  async function throttle() {
    const wait = Math.max(0, minIntervalMs - (Date.now() - lastRequestAt));
    if (wait) await new Promise(resolve => setTimeout(resolve, wait));
    lastRequestAt = Date.now();
  }
  async function getJson(url) {
    if (!apiKey) {
      const error = new Error('FOOTBALL_DATA_TOKEN is not configured');
      error.code = 'FOOTBALL_DATA_NOT_CONFIGURED';
      throw error;
    }
    const task = queue.then(async () => {
      await throttle();
      const response = await fetchImpl(url, {
        headers: { accept: 'application/json', 'X-Auth-Token': apiKey },
        signal: AbortSignal.timeout(timeoutMs)
      });
      if (response.status === 429) {
        const retryAfter = Number(response.headers && response.headers.get && response.headers.get('Retry-After'));
        const error = new Error('Football-Data HTTP 429' + (Number.isFinite(retryAfter) && retryAfter > 0 ? ' (Retry-After ' + retryAfter + 's)' : ''));
        error.retryAfter = Number.isFinite(retryAfter) ? retryAfter : null;
        throw error;
      }
      if (!response.ok) throw new Error('Football-Data HTTP ' + response.status);
      return response.json();
    });
    queue = task.catch(() => {});
    return task;
  }
  function readCache(file, ttlMs) {
    try {
      const stat = fs.statSync(file);
      if (Date.now() - stat.mtimeMs > ttlMs) return null;
      return JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch (_) { return null; }
  }
  function writeCache(file, value) {
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, JSON.stringify(value));
    } catch (_) {}
  }
  const cacheDir = path.join(dataDir, 'football-data-cache');
  async function getCompetitions() {
    if (competitionCache && Date.now() - competitionCacheAt < 24 * 60 * 60 * 1000) return competitionCache;
    const file = path.join(cacheDir, 'competitions.json');
    const cached = readCache(file, 24 * 60 * 60 * 1000);
    if (cached) {
      competitionCache = cached;
      competitionCacheAt = Date.now();
      return cached;
    }
    const data = await getJson(BASE + '/competitions');
    competitionCache = (data.competitions || []).filter(c => COMPETITIONS[c.code]);
    competitionCacheAt = Date.now();
    writeCache(file, competitionCache);
    return competitionCache;
  }
  async function getSeasonMatches(code, season) {
    const key = code + ':' + season;
    if (seasonCache.has(key)) return seasonCache.get(key);
    const file = path.join(cacheDir, code + '-' + season + '.json');
    const ttl = season < new Date(nowFn()).getUTCFullYear() - 1 ? 30 * 86400000 : 6 * 60 * 60 * 1000;
    const cached = readCache(file, ttl);
    if (cached) {
      seasonCache.set(key, cached);
      return cached;
    }
    const pending = (async () => {
      const data = await getJson(BASE + '/competitions/' + encodeURIComponent(code) +
        '/matches?season=' + encodeURIComponent(season) + '&status=FINISHED');
      const matches = (data.matches || []).map(normalizeFinished).filter(Boolean);
      writeCache(file, matches);
      return matches;
    })();
    seasonCache.set(key, pending);
    try {
      const matches = await pending;
      seasonCache.set(key, matches);
      return matches;
    } catch (error) {
      seasonCache.delete(key);
      throw error;
    }
  }
  return {
    name: 'football-data.org',
    async getFixtures(dateStr) {
      const [competitions, data] = await Promise.all([
        getCompetitions(),
        getJson(BASE + '/matches?dateFrom=' + shiftDate(dateStr, -1) + '&dateTo=' + shiftDate(dateStr, 1))
      ]);
      const codeToLeague = new Map(competitions.map(c => [c.code, COMPETITIONS[c.code]]));
      const okLeagues = [...new Set(competitions.map(c => COMPETITIONS[c.code]))];
      const failedLeagues = LEAGUES.filter(league => !okLeagues.includes(league));
      const fixtures = [];
      const seen = new Set();
      for (const match of data.matches || []) {
        const league = codeToLeague.get(match.competition && match.competition.code);
        if (!league || dateInAthens(match.utcDate) !== dateStr) continue;
        const fixture = normalizeFixture(match, league);
        if (!fixture || seen.has(fixture.eventId)) continue;
        seen.add(fixture.eventId);
        fixtures.push(fixture);
      }
      fixtures.sort((a, b) => a.kickoffMs - b.kickoffMs);
      return { fixtures, okLeagues, failedLeagues };
    },
    async getTeamMatches(league, teamId, season) {
      const competition = Object.entries(COMPETITIONS).find(([, value]) => value === league);
      if (!competition) return [];
      const matches = await getSeasonMatches(competition[0], seasonStart(season));
      return matches.filter(m => m.homeId === String(teamId) || m.awayId === String(teamId));
    }
  };
}

module.exports = { createFootballDataProvider, COMPETITIONS, LEAGUES, normalizeFixture, normalizeFinished, dateInAthens, shiftDate };
