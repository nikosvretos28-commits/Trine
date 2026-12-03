'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { withProviderFallback, buildPicksWithFallback, DEFAULTS } = require('../server');

test('falls back after a provider error and records the fallback result', async () => {
  const calls = [];
  const primary = { name: 'primary', async getFixtures() { calls.push('primary'); throw new Error('HTTP 403'); } };
  const fallback = { name: 'fallback', async getFixtures() { calls.push('fallback'); return { fixtures: [], okLeagues: ['eng.1'], failedLeagues: [] }; } };
  const result = await withProviderFallback([primary, fallback], p => p.getFixtures('2026-12-03'));
  assert.deepEqual(calls, ['primary', 'fallback']);
  assert.deepEqual(result.okLeagues, ['eng.1']);
});

test('does not silently return partial data when every provider fails', async () => {
  const first = { name: 'first', async getFixtures() { throw new Error('403'); } };
  const second = { name: 'second', async getFixtures() { throw new Error('429'); } };
  await assert.rejects(() => withProviderFallback([first, second], p => p.getFixtures('2026-12-03')), /429/);
});

test('runs the full picks calculation on one provider only', async () => {
  const calls = [];
  const primary = { name: 'primary', async getFixtures() { calls.push('primary'); throw new Error('unavailable'); } };
  const fallback = {
    name: 'fallback',
    async getFixtures() { calls.push('fallback-fixtures'); return { fixtures: [], okLeagues: [], failedLeagues: [] }; },
    async getTeamMatches() { calls.push('fallback-history'); return []; }
  };
  const result = await buildPicksWithFallback([primary, fallback], '2026-12-03', Date.parse('2026-12-03T12:00:00Z'), DEFAULTS);
  assert.equal(result.coverage.provider, 'fallback');
  assert.deepEqual(calls, ['primary', 'fallback-fixtures']);
});
