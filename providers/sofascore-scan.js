'use strict';

// Read-only diagnostic: can this server reach Sofascore, and which tournaments does it list for a date?
// It changes nothing and feeds no picks. It exists so real tournament ids can be chosen from live data.
const BASE = 'https://www.sofascore.com/api/v1';

function summarize(events) {
  const map = new Map();
  for (const e of events || []) {
    const t = e && e.tournament, u = t && t.uniqueTournament;
    if (!t) continue;
    const id = u && u.id != null ? u.id : `t${t.id}`;
    if (!map.has(id)) {
      map.set(id, {
        uniqueTournamentId: u && u.id != null ? u.id : null,
        tournament: (u && u.name) || t.name || null,
        category: t.category && t.category.name || null,
        categorySlug: t.category && t.category.slug || null,
        priority: t.priority != null ? t.priority : null,
        events: 0, example: null
      });
    }
    const row = map.get(id);
    row.events += 1;
    if (!row.example && e.homeTeam && e.awayTeam) row.example = `${e.homeTeam.name} – ${e.awayTeam.name}`;
  }
  return [...map.values()].sort((a, b) => String(a.category).localeCompare(String(b.category)) || String(a.tournament).localeCompare(String(b.tournament)));
}

function createSofascoreScan({ fetchImpl = fetch, timeoutMs = 12000, nowFn = Date.now, ttlMs = 10 * 60 * 1000 } = {}) {
  const cache = new Map();
  return {
    async scan(date) {
      const hit = cache.get(date);
      if (hit && nowFn() - hit.at < ttlMs) return hit.value;
      const response = await fetchImpl(`${BASE}/sport/football/scheduled-events/${date}`, {
        headers: { accept: 'application/json', 'user-agent': 'Mozilla/5.0 (compatible; Trine/2.0)' },
        signal: AbortSignal.timeout(timeoutMs)
      });
      if (!response.ok) throw new Error(`Sofascore HTTP ${response.status}`);
      const data = await response.json();
      const events = Array.isArray(data.events) ? data.events : [];
      const value = { date, events: events.length, tournaments: summarize(events) };
      cache.set(date, { at: nowFn(), value });
      return value;
    }
  };
}

module.exports = { createSofascoreScan, summarize };
