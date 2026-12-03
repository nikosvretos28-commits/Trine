'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  HOST, normalizeCareerStats, createWhistleIqProvider
} = require('../providers/whistleiq');

const response = (body, status = 200) => ({
  ok: status >= 200 && status < 300,
  status,
  json: async () => body
});

test('normalizes WhistleIQ career response and preserves missing metrics as null', () => {
  const result = normalizeCareerStats({
    content: [{
      officialId: 47, tournamentName: 'Premier League', timeInterval: 'Alltime',
      overall: {
        numGames: 184, yellowCdsPerGame: 3.62, redCdsPerGame: 0.14,
        foulsPerGame: 22.4, penaltiesAwardedAgainstPerGame: 0.21,
        homeWinRatio: 0.46, awayWinRatio: 0.27, drawRatio: 0.27
      },
      home: { foulsPerGame: 11.1, yellowCdsPerGame: 1.75 },
      away: { foulsPerGame: 11.3, yellowCdsPerGame: 1.87 }
    }, { officialId: 48, overall: { numGames: 0 } }],
    page: 0, size: 20, totalElements: 2, totalPages: 1
  });
  assert.equal(result.records[0].officialId, '47');
  assert.equal(result.records[0].numGames, 184);
  assert.equal(result.records[0].overall.yellowCardsPerGame, 3.62);
  assert.equal(result.records[0].overall.homeWinRatio, 0.46);
  assert.equal(result.records[1].overall.redCardsPerGame, null);
  assert.equal(result.records[1].home.yellowCardsPerGame, null);
  assert.equal(result.totalElements, 2);
});

test('calls the documented RapidAPI host, route and authentication headers', async () => {
  let captured;
  const provider = createWhistleIqProvider({
    apiKey: 'synthetic-test-key',
    fetchImpl: async (url, options) => {
      captured = { url, options };
      return response({ content: [{ officialId: 47, overall: { numGames: 10 } }], page: 0 });
    }
  });
  const result = await provider.getCareerStats(47, { timeInterval: 'ALLTIME', offset: 0, limit: 20 });
  assert.match(captured.url, new RegExp('https://' + HOST.replaceAll('.', '\\.') + '/api/v1/referees/47/career-stats'));
  assert.match(captured.url, /timeInterval=ALLTIME/);
  assert.equal(captured.options.headers['x-rapidapi-host'], HOST);
  assert.equal(captured.options.headers['x-rapidapi-key'], 'synthetic-test-key');
  assert.equal(result.records[0].numGames, 10);
});

test('does not call provider without key and rejects invalid IDs or intervals', async () => {
  const provider = createWhistleIqProvider({ apiKey: '', fetchImpl: async () => { throw new Error('must not call'); } });
  await assert.rejects(() => provider.getCareerStats(47), /WHISTLEIQ_RAPIDAPI_KEY/);
  const configured = createWhistleIqProvider({ apiKey: 'synthetic-test-key' });
  await assert.rejects(() => configured.getCareerStats('47x'), /numeric/);
  await assert.rejects(() => configured.getCareerStats(47, { timeInterval: 'UNKNOWN' }), /timeInterval/);
});

test('surfaces HTTP errors without turning them into empty statistics', async () => {
  const provider = createWhistleIqProvider({
    apiKey: 'synthetic-test-key',
    fetchImpl: async () => response({}, 429)
  });
  await assert.rejects(() => provider.getCareerStats(47), /HTTP 429/);
});
