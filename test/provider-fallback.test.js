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

test('uses both providers on partial coverage and reports the union of their real leagues', async () => {
  const calls = [];
  const primary = {
    name: 'primary',
    async getFixtures() {
      calls.push('primary-fixtures');
      return { fixtures: [], okLeagues: ['eng.1'], failedLeagues: ['gre.1', 'ita.1'] };
    },
    async getTeamMatches() { calls.push('primary-history'); return []; }
  };
  const fallback = {
    name: 'fallback',
    async getFixtures() {
      calls.push('fallback-fixtures');
      return { fixtures: [], okLeagues: ['eng.1', 'ita.1'], failedLeagues: ['gre.1'] };
    },
    async getTeamMatches() { calls.push('fallback-history'); return []; }
  };
  const result = await buildPicksWithFallback(
    [primary, fallback], '2026-12-03', Date.parse('2026-12-03T12:00:00Z'), DEFAULTS
  );
  assert.equal(result.coverage.provider, 'primary+fallback');
  assert.deepEqual(result.coverage.ok, ['eng.1', 'ita.1']);
  assert.deepEqual(result.coverage.failed, ['gre.1']);
  assert.deepEqual(calls, ['primary-fixtures', 'fallback-fixtures']);
  assert.deepEqual(result.coverage.attempts.map(x => x.status), ['partial', 'partial']);
});

test('keeps the best real partial result if the fallback provider fails', async () => {
  const primary = {
    name: 'primary',
    async getFixtures() {
      return { fixtures: [], okLeagues: ['eng.1', 'ita.1'], failedLeagues: ['gre.1'] };
    },
    async getTeamMatches() { return []; }
  };
  const fallback = {
    name: 'fallback',
    async getFixtures() { throw new Error('HTTP 403'); }
  };
  const result = await buildPicksWithFallback(
    [primary, fallback], '2026-12-03', Date.parse('2026-12-03T12:00:00Z'), DEFAULTS
  );
  assert.equal(result.coverage.provider, 'primary');
  assert.deepEqual(result.coverage.ok, ['eng.1', 'ita.1']);
  assert.deepEqual(result.coverage.attempts.map(x => x.status), ['partial', 'error']);
});

test('a fixture whose history fails on its own provider is skipped, never completed with the other provider\'s IDs', async () => {
  const historyCalls = [];
  const primary = {
    name: 'primary',
    async getFixtures() {
      return {
        fixtures: [{
          eventId: 'p-1', league: 'eng.1', kickoff: '2026-12-04T18:00:00.000Z',
          kickoffMs: Date.parse('2026-12-04T18:00:00.000Z'), state: 'pre',
          home: { id: 'h1', name: 'Home' }, away: { id: 'a1', name: 'Away' }
        }],
        okLeagues: ['eng.1'],
        failedLeagues: []
      };
    },
    async getTeamMatches() { throw new Error('history HTTP 403'); }
  };
  const fallback = {
    name: 'fallback',
    async getFixtures() {
      return { fixtures: [], okLeagues: ['eng.1', 'ita.1'], failedLeagues: [] };
    },
    async getTeamMatches(league, teamId) { historyCalls.push(teamId); return []; }
  };
  const result = await buildPicksWithFallback(
    [primary, fallback], '2026-12-03', Date.parse('2026-12-03T12:00:00Z'), DEFAULTS
  );
  assert.equal(result.coverage.provider, 'primary+fallback');
  assert.equal(result.fixtures, 1);
  assert.equal(result.skipped.length, 1);
  assert.equal(result.skipped[0].provider, 'primary');
  assert.deepEqual(historyCalls, [], 'the fallback must never be asked about the primary provider\'s team IDs');
  assert.equal(result.coverage.attempts[0].skippedFixtures, 1);
  assert.equal(result.coverage.attempts[0].status, 'partial');
});
