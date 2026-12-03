'use strict';

// Optional, no-key Sofascore referee data adapter.
// Sofascore's web API is undocumented and may change; keep this provider isolated.
const BASE = 'https://www.sofascore.com/api/v1';
const clean = value => String(value || '').normalize('NFD').replace(/[\\u0300-\\u036f]/g, '').toLowerCase().replace(/\\b(fc|afc|cf|sc|club)\\b/g, '').replace(/[^a-z0-9]/g, '');
const namesMatch = (a, b) => {
  const x = clean(a), y = clean(b);
  return !!x && !!y && (x === y || x.includes(y) || y.includes(x));
};
function refereeFromEvent(event) {
  const ref = event && event.referee;
  if (!ref || ref.id == null || !ref.name) return null;
  return { id: String(ref.id), name: String(ref.name), country: ref.country && ref.country.name || null };
}
function matchScheduledEvent(fixture, event) {
  const home = event && event.homeTeam, away = event && event.awayTeam;
  if (!home || !away || !namesMatch(fixture.home.name, home.name) || !namesMatch(fixture.away.name, away.name)) return false;
  const start = Number(event.startTimestamp) * 1000;
  return Number.isFinite(start) && Math.abs(start - fixture.kickoffMs) <= 4 * 60 * 60 * 1000;
}
function summarizeStats(data) {
  const rows = data && data.statistics || [];
  const byTournament = rows.map(row => ({
    tournament: row.tournament && row.tournament.name || null,
    appearances: row.appearances ?? null,
    yellowCards: row.yellowCards ?? null,
    redCards: row.redCards ?? null,
    yellowRedCards: row.yellowRedCards ?? null,
    penalties: row.penalties ?? null
  }));
  return { competitions: byTournament };
}
function createSofascoreRefereeProvider({ fetchImpl = fetch, timeoutMs = 12000 } = {}) {
  async function getJson(url) {
    const response = await fetchImpl(url, {
      headers: { accept: 'application/json', 'user-agent': 'Mozilla/5.0 (compatible; Trine/2.0)' },
      signal: AbortSignal.timeout(timeoutMs)
    });
    if (!response.ok) throw new Error(`Sofascore HTTP ${response.status}`);
    return response.json();
  }
  return {
    async getDailyAssignments(date, fixtures) {
      const data = await getJson(`${BASE}/sport/football/scheduled-events/${date}`);
      const events = data.events || [];
      return fixtures.map(fixture => {
        const candidates = events.filter(event => matchScheduledEvent(fixture, event));
        if (candidates.length !== 1) return {
          eventId: fixture.eventId, home: fixture.home.name, away: fixture.away.name,
          referee: null, status: candidates.length ? 'ambiguous_match' : 'not_found'
        };
        const event = candidates[0], referee = refereeFromEvent(event);
        return {
          eventId: fixture.eventId, home: fixture.home.name, away: fixture.away.name,
          sofascoreEventId: String(event.id), referee,
          status: referee ? 'assigned' : 'appointment_unavailable'
        };
      });
    },
    async getRefereeStats(refereeId) {
      const data = await getJson(`${BASE}/referee/${encodeURIComponent(refereeId)}/statistics`);
      return summarizeStats(data);
    }
  };
}
module.exports = { createSofascoreRefereeProvider, clean, namesMatch, refereeFromEvent, matchScheduledEvent, summarizeStats };
