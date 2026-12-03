'use strict';

// WhistleIQ via RapidAPI. Endpoint contract verified against whistleiq.dev.
// WhistleIQ officialId is provider-specific; never assume it equals a Sofascore ID.
const HOST = 'whistleiq-football-referee-statistics.p.rapidapi.com';
const BASE = `https://${HOST}`;

function nullableNumber(value) {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function normalizeCareerStats(payload) {
  const content = Array.isArray(payload && payload.content) ? payload.content : [];
  return {
    records: content.map(row => ({
      officialId: row.officialId == null ? null : String(row.officialId),
      tournamentName: row.tournamentName || null,
      timeInterval: row.timeInterval || null,
      numGames: nullableNumber(row.overall && row.overall.numGames),
      overall: {
        yellowCardsPerGame: nullableNumber(row.overall && row.overall.yellowCdsPerGame),
        redCardsPerGame: nullableNumber(row.overall && row.overall.redCdsPerGame),
        foulsPerGame: nullableNumber(row.overall && row.overall.foulsPerGame),
        penaltiesAwardedAgainstPerGame: nullableNumber(row.overall && row.overall.penaltiesAwardedAgainstPerGame),
        homeWinRatio: nullableNumber(row.overall && row.overall.homeWinRatio),
        drawRatio: nullableNumber(row.overall && row.overall.drawRatio),
        awayWinRatio: nullableNumber(row.overall && row.overall.awayWinRatio)
      },
      home: {
        foulsPerGame: nullableNumber(row.home && row.home.foulsPerGame),
        yellowCardsPerGame: nullableNumber(row.home && row.home.yellowCdsPerGame)
      },
      away: {
        foulsPerGame: nullableNumber(row.away && row.away.foulsPerGame),
        yellowCardsPerGame: nullableNumber(row.away && row.away.yellowCdsPerGame)
      }
    })),
    page: nullableNumber(payload && payload.page),
    size: nullableNumber(payload && payload.size),
    totalElements: nullableNumber(payload && payload.totalElements),
    totalPages: nullableNumber(payload && payload.totalPages)
  };
}

function createWhistleIqProvider({
  apiKey = process.env.WHISTLEIQ_RAPIDAPI_KEY,
  fetchImpl = fetch,
  timeoutMs = 12000
} = {}) {
  async function getCareerStats(officialId, { timeInterval = 'ALLTIME', offset = 0, limit = 20 } = {}) {
    if (!apiKey) {
      const error = new Error('WHISTLEIQ_RAPIDAPI_KEY is not configured');
      error.code = 'WHISTLEIQ_NOT_CONFIGURED';
      throw error;
    }
    if (!/^\\d+$/.test(String(officialId))) throw new Error('WhistleIQ officialId must be numeric');
    if (!['ALLTIME', 'CURRENT_SEASON', 'LAST_3_SEASONS'].includes(timeInterval)) {
      throw new Error('Unsupported WhistleIQ timeInterval');
    }
    const params = new URLSearchParams({
      timeInterval,
      offset: String(Math.max(0, Math.trunc(Number(offset) || 0))),
      limit: String(Math.min(100, Math.max(1, Math.trunc(Number(limit) || 20))))
    });
    const url = `${BASE}/api/v1/referees/${encodeURIComponent(String(officialId))}/career-stats?${params}`;
    const response = await fetchImpl(url, {
      headers: {
        accept: 'application/json',
        'x-rapidapi-host': HOST,
        'x-rapidapi-key': apiKey
      },
      signal: AbortSignal.timeout(timeoutMs)
    });
    if (!response.ok) {
      const error = new Error(`WhistleIQ HTTP ${response.status}`);
      error.status = response.status;
      throw error;
    }
    return normalizeCareerStats(await response.json());
  }

  return { getCareerStats };
}

module.exports = { HOST, normalizeCareerStats, createWhistleIqProvider };
