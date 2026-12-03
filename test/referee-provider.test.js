'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {
  clean, namesMatch, refereeFromEvent, matchScheduledEvent, summarizeStats
} = require('../providers/sofascore-referee');

test('normalizes accented and suffixed team names for fixture matching', () => {
  assert.equal(namesMatch('AEK Athens FC', 'AEK Athens'), true);
  assert.equal(namesMatch('PAOK', 'Olympiacos'), false);
  assert.equal(clean('Panathinaïkos'), 'panathinaikos');
});

test('matches only the correct home-away pairing within four hours', () => {
  const fixture = {
    home: { name: 'AEK Athens' }, away: { name: 'PAOK' },
    kickoffMs: Date.parse('2026-12-03T18:00:00Z')
  };
  const event = {
    homeTeam: { name: 'AEK' }, awayTeam: { name: 'PAOK FC' },
    startTimestamp: Date.parse('2026-12-03T19:00:00Z') / 1000
  };
  assert.equal(matchScheduledEvent(fixture, event), true);
  assert.equal(matchScheduledEvent(fixture, { ...event, homeTeam: event.awayTeam, awayTeam: event.homeTeam }), false);
  assert.equal(matchScheduledEvent(fixture, { ...event, startTimestamp: Date.parse('2026-12-04T03:00:00Z') / 1000 }), false);
});

test('keeps missing referee fields unavailable', () => {
  assert.deepEqual(refereeFromEvent({ referee: null }), null);
  assert.deepEqual(refereeFromEvent({ referee: { id: 77, name: 'Referee X', country: { name: 'Greece' } } }),
    { id: '77', name: 'Referee X', country: 'Greece' });
});

test('normalizes career card statistics without inventing missing values', () => {
  const result = summarizeStats({ statistics: [
    { tournament: { name: 'League A' }, appearances: 10, yellowCards: 40 },
    { tournament: { name: 'League B' }, appearances: 3, redCards: 1 }
  ] });
  assert.deepEqual(result.competitions[0], {
    tournament: 'League A', appearances: 10, yellowCards: 40,
    redCards: null, yellowRedCards: null, penalties: null
  });
});
