'use strict';

// Read-only diagnostic for the optional Highlightly source. It changes nothing and feeds no picks.
// Purpose: show, from real data, how many matches/leagues the free plan really returns and whether
// head-to-head history is usable, BEFORE we decide to build it into the analysis.
// The free plan allows 100 requests/day, so every call is counted, capped and cached.
const BASE = 'https://soccer.highlightly.net';

function summarize(matches) {
  const map = new Map();
  for (const m of matches || []) {
    const l = m && m.league; if (!l) continue;
    const key = `${(m.country && m.country.name) || ''}|${l.name}`;
    if (!map.has(key)) map.set(key, { country: (m.country && m.country.name) || null, league: l.name, leagueId: l.id != null ? l.id : null, matches: 0, example: null });
    const row = map.get(key); row.matches += 1;
    if (!row.example && m.homeTeam && m.awayTeam) row.example = `${m.homeTeam.name} – ${m.awayTeam.name}`;
  }
  return [...map.values()].sort((a, b) => String(a.country).localeCompare(String(b.country)) || String(a.league).localeCompare(String(b.league)));
}

function createHighlightlyScan({ key = process.env.HIGHLIGHTLY_KEY, fetchImpl = fetch, timeoutMs = 15000, nowFn = Date.now, ttlMs = 6 * 3600 * 1000, dailyCap = 20 } = {}) {
  const cache = new Map();
  let day = '', used = 0;
  async function call(path, params) {
    const today = new Date(nowFn()).toISOString().slice(0, 10);
    if (day !== today) { day = today; used = 0; }
    if (used >= dailyCap) throw new Error(`Highlightly diagnostic cap reached (${dailyCap}/day, to protect the 100/day free quota)`);
    used += 1;
    const url = `${BASE}${path}?${new URLSearchParams(params)}`;
    const response = await fetchImpl(url, { headers: { accept: 'application/json', 'x-rapidapi-key': key }, signal: AbortSignal.timeout(timeoutMs) });
    if (!response.ok) throw new Error(`Highlightly HTTP ${response.status}`);
    return response.json();
  }
  return {
    enabled: Boolean(key),
    async scan(date, { pages = 1, h2h = false, leagueId = null } = {}) {
      if (!key) throw new Error('HIGHLIGHTLY_KEY is not set');
      const ck = `${date}|${pages}|${h2h}|${leagueId}`;
      const hit = cache.get(ck);
      if (hit && nowFn() - hit.at < ttlMs) return hit.value;
      const matches = []; let totalCount = null, plan = null;
      for (let p = 0; p < Math.min(pages, 5); p += 1) {
        const data = await call('/matches', { date, limit: 100, offset: p * 100 });
        const list = Array.isArray(data && data.data) ? data.data : [];
        matches.push(...list);
        totalCount = data && data.pagination ? data.pagination.totalCount : totalCount;
        plan = data && data.plan ? data.plan : plan;
        if (list.length < 100) break;
      }
      const value = { date, fetched: matches.length, totalCount, plan, leagues: summarize(matches), requestsUsedToday: used, dailyCap };
      if (h2h) {
        const m = matches.find(x => x && x.homeTeam && x.awayTeam && (leagueId == null || String(x.league && x.league.id) === String(leagueId)));
        if (m) {
          try {
            const data = await call('/head-2-head', { teamIdOne: m.homeTeam.id, teamIdTwo: m.awayTeam.id });
            const list = Array.isArray(data) ? data : (data && data.data) || [];
            value.h2h = { for: `${m.homeTeam.name} – ${m.awayTeam.name}`, matches: list.length, sample: list.slice(0, 3).map(x => `${x.date} ${x.homeTeam && x.homeTeam.name} ${(x.state && x.state.score && x.state.score.current) || '?'} ${x.awayTeam && x.awayTeam.name}`) };
          } catch (err) { value.h2h = { error: String(err.message || err) }; }
          // Probe the other two history levels for the same fixture (counts only, to see if the free plan has depth).
          const brief = list => (Array.isArray(list) ? list : (list && list.data) || []);
          const fmt = x => `${String(x.date || '').slice(0, 10)} ${x.homeTeam && x.homeTeam.name} ${(x.state && x.state.score && x.state.score.current) || '?'} ${x.awayTeam && x.awayTeam.name}`;
          try {
            const last = await call('/last-five-games', { teamId: m.homeTeam.id });
            const l = brief(last);
            value.lastFive = { team: m.homeTeam.name, shape: Array.isArray(last) ? 'array' : Object.keys(last || {}), count: l.length, sample: l.slice(0, 3).map(fmt) };
          } catch (err) { value.lastFive = { error: String(err.message || err) }; }
          try {
            const season = await call('/matches', { homeTeamId: m.homeTeam.id, season: (m.league && m.league.season) || '', limit: 100 });
            const l = brief(season);
            value.teamSeason = { team: m.homeTeam.name, season: m.league && m.league.season, count: l.length, totalCount: season && season.pagination ? season.pagination.totalCount : null, sample: l.slice(0, 3).map(fmt) };
          } catch (err) { value.teamSeason = { error: String(err.message || err) }; }
        }
      }
      cache.set(ck, { at: nowFn(), value });
      return value;
    }
  };
}

// Schedule-only supplement: matches of competitions the main source does not list.
// It carries NO history, so these matches can never become a pick. Max 3 requests per date, cached.
function createHighlightlyExtra({ key = process.env.HIGHLIGHTLY_KEY, fetchImpl = fetch, timeoutMs = 15000, nowFn = Date.now, ttlMs = 3 * 3600 * 1000, maxPages = 3, tz = 'Europe/Athens' } = {}) {
  const cache = new Map();
  return {
    enabled: Boolean(key),
    async getExtra(date, known, sameTeam) {
      if (!key) return [];
      const hit = cache.get(date);
      let all;
      if (hit && nowFn() - hit.at < ttlMs) all = hit.value;
      else {
        all = [];
        for (let p = 0; p < maxPages; p += 1) {
          const url = `${BASE}/matches?${new URLSearchParams({ date, timezone: tz, limit: 100, offset: p * 100 })}`;
          const response = await fetchImpl(url, { headers: { accept: 'application/json', 'x-rapidapi-key': key }, signal: AbortSignal.timeout(timeoutMs) });
          if (!response.ok) throw new Error(`Highlightly HTTP ${response.status}`);
          const data = await response.json();
          const list = Array.isArray(data && data.data) ? data.data : [];
          all.push(...list);
          if (list.length < 100) break;
        }
        cache.set(date, { at: nowFn(), value: all });
      }
      const out = [];
      for (const m of all) {
        if (!m || !m.homeTeam || !m.awayTeam || !m.homeTeam.name || !m.awayTeam.name || !m.league) continue;
        const kickoffMs = Date.parse(m.date || '');
        if (!Number.isFinite(kickoffMs)) continue;
        const dup = (known || []).some(k => Math.abs(Date.parse(k.kickoff) - kickoffMs) <= 6 * 3600 * 1000 &&
          ((sameTeam(k.home, m.homeTeam.name) && sameTeam(k.away, m.awayTeam.name)) || (sameTeam(k.home, m.awayTeam.name) && sameTeam(k.away, m.homeTeam.name))));
        if (dup) continue;
        out.push({ country: (m.country && m.country.name) || '', league: m.league.name, home: m.homeTeam.name, away: m.awayTeam.name, kickoff: new Date(kickoffMs).toISOString() });
      }
      return out.sort((a, b) => a.kickoff.localeCompare(b.kickoff) || a.country.localeCompare(b.country));
    }
  };
}

module.exports = { createHighlightlyScan, createHighlightlyExtra, summarize };
