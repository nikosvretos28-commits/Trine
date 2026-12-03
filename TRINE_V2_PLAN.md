# Trine v2 — referee, complete-history and market expansion plan

Status: design baseline only. This document does not change prediction thresholds, deploy anything, or claim that an external provider has been integrated.

## 1. Existing implementation: verified gaps

The current `main` implementation in `server.js`:

- Fetches upcoming fixtures and completed team schedules from ESPN.
- Loads only the current season plus the previous `HISTORY_SEASONS` window (default 8).
- Uses three decision levels: league H2H, home/away results over 3 years, and each team's last 7 matches.
- Produces home-win / away-win picks when all levels agree, and draw picks when all levels meet the draw threshold.
- Does not parse an assigned referee, match cards, referee career records, or referee-vs-team records.
- Does not calculate Over/Under, Both Teams To Score, or double-chance markets.

The current test suite uses synthetic match data and does not test referee data or referee-team career history.

## 2. Target data model

Keep provider-specific fields out of the decision engine. Normalize every completed fixture to:

```js
{
  id, competitionId, season, kickoff,
  home: { id, name }, away: { id, name },
  score: { home, away },
  referee: { id, name } | null,
  events: { goals: [], yellowCards: [], redCards: [] },
  stats: { ... } | null,
  source: { provider, fetchedAt, coverage }
}
```

A missing referee, card feed, or statistic remains `null` / unavailable. It must never be converted to zero.

## 3. Separate referee subsystem

Suggested modules:

- `providers/referee-provider.js`: provider adapter and capability declaration.
- `services/referee-history.js`: normalized fixture archive, deduplication and incremental updates.
- `services/referee-engine.js`: referee-level season and career aggregates.
- `services/referee-team-engine.js`: referee's career record for each participant team, independently.
- `services/referee-analysis.js`: fixture-level summary consumed by the central evaluator.
- `test/referee.test.js`: deterministic unit and integration tests with synthetic fixtures.

For each upcoming fixture, resolve the appointed referee, then independently calculate:

1. Referee's current-season matches: matches, home/draw/away outcomes, goals, Over/Under, yellow cards and red cards, with coverage counts.
2. Referee vs today's home team across every archived season available from the provider: appearances, team's W/D/L, home/away split, goals and cards where recorded.
3. The same career-to-date analysis independently for today's away team.
4. Sample size, date range, source, last successful refresh, and missing-field coverage for every aggregate.

Example: if referee R officiated Team A 10 times and Team A won 8, show 8/10 = 80%, not just 80%. Do not imply this is the referee's full career if the provider archive begins later.

The appointment may be unknown or change close to kickoff. Store appointment provenance and refresh it; never infer a referee from an old fixture.

## 4. History and pattern engine

- H2H: retrieve all available league meetings from the earliest date the provider can supply; remove the fixed 8-season cap. Clearly expose archive start/end dates and provider limits.
- Form: primary recent form = latest 8 completed matches; retain a wider current-season context separately.
- Pattern discovery: scan season and long-term histories for streaks (for example consecutive Over/Under 2.5, unbeaten runs, win/loss runs). Report the actual run length and denominator; do not turn a detected pattern into a pick by itself.
- Preserve competition, venue, and season boundaries; avoid mixing cup fixtures into league-only H2H unless explicitly configured.

## 5. Market layer

Represent markets as independent evaluators over the same normalized evidence:

- 1 (home win), X (draw), 2 (away win)
- 1X, X2, 12 (double chance)
- Over/Under 1.5, 2.5, 3.5
- Both Teams To Score (Yes/No)

Do not silently change existing `WIN_MIN`, `DRAW_MIN`, sample minima, ranking, or alert limits. New market thresholds and whether referee evidence can affect a pick require explicit approval before implementation. Referee statistics should initially be displayed as a separate evidence panel, not silently mixed into probabilities.

## 6. Provider feasibility — verified on 2026-12-03

### Football API (footballapi.org)

Official documentation says match records include referee, goals and cards, with match archive from 2015/16 (or competition start if later). It has referee stats by competition and season. However, the complimentary key is restricted to the current Premier League season and 50 calls/day; the documented membership is $29/month for 68 competitions back to 2015/16. This is useful for a limited pilot, but it does not prove full career-long coverage before 2015/16 or broad free coverage.

### Sportmonks

Official pricing lists a free test plan limited to the Danish Superliga and Scottish Premiership. Paid Starter starts at €29/month for five leagues; historical data older than three seasons is a separate one-time add-on starting at €29. It advertises referee data, but does not satisfy a no-cost, all-league, decades-long archive by default.

### API-Football

Its official free tier lists 100 requests/day and its documentation describes fixtures, events and statistics. The sources checked here do not establish that the free tier supplies the referee appointment and historical referee/team dataset required by this project. Do not select it for the referee engine until a real response and plan coverage are validated.

**Provider decision:** do not hard-wire any provider yet. First run a read-only proof-of-coverage for the exact target competitions: retrieve one upcoming fixture with appointed referee, then historical completed matches with referee IDs/names, scores and card events. Verify pagination, seasons, call quotas, and whether historical referee identity is populated. Keep ESPN as a fixture/team-results source until a tested replacement is approved.

## 7. Acceptance tests before merge

- A fixture with no referee still gets team-only analysis; referee panel says unavailable.
- Referee career sample and each team's referee sample are calculated separately.
- A 10-match sample with 8 wins renders 8/10 and 80%.
- No sample from outside the provider's documented archive is invented.
- Missing cards are unavailable, not zero.
- Repeated provider records are deduplicated by stable match ID.
- Appointment changes update the fixture's referee link without corrupting historic records.
- Current-season totals and career totals are distinct.
- H2H has no arbitrary 8-season cap.
- Form uses the latest 8 completed matches; current-season context is separate.
- Long streaks are detected and their exact sample is displayed.
- Market calculations are tested independently; existing thresholds remain unchanged.
- API failures, rate limits and partial coverage are visible and retried safely.
- Existing `node --test test/trine.test.js` remains green.

## 8. Implementation sequence

1. Validate provider coverage and quotas with real read-only samples.
2. Build normalized fixture/referee schemas and provider adapter.
3. Build archive, deduplication and incremental refresh.
4. Build referee season and referee-vs-team career aggregates.
5. Build expanded H2H, 8-match form and automatic pattern detection.
6. Add market evaluators behind disabled-by-default feature flags.
7. Add UI panels showing samples, source, archive range and freshness.
8. Run tests and compare against hand-checked real matches before enabling any new alert.

No deployment or merge is part of this plan.
