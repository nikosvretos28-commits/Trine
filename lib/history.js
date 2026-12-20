'use strict';

// Day-by-day record of everything the page showed: Ippo, Book, draw streaks and near picks.
// Same-date entries are merged (union) so a pick that disappeared from a later run is not lost.
const LISTS = ['ippoAlert', 'bookAlert', 'streakDraws', 'nearMisses'];
const MAX_DAYS = 90;
const keyOf = x => `${x.home}|${x.away}|${x.market}`;

function mergeList(a, b) {
  const seen = new Map();
  const out = [];
  for (const x of [...(b || []), ...(a || [])]) {
    if (!x) continue;
    const k = keyOf(x);
    if (seen.has(k)) { const kept = seen.get(k); if (!kept.result && x.result) kept.result = x.result; continue; }
    const copy = { ...x };
    seen.set(k, copy);
    out.push(copy);
  }
  return out;
}

// Pre-match bulletin: one entry per match. A later run replaces the earlier one, matches that vanished from it are kept.
function mergeReports(a, b) {
  const map = new Map();
  for (const r of [...(a || []), ...(b || [])]) if (r && r.home && r.away) map.set(`${r.home}|${r.away}`, r);
  return [...map.values()].sort((x, y) => String(x.kickoff).localeCompare(String(y.kickoff)));
}

function dayFrom(picks) {
  const day = { date: picks.date, fixtures: picks.fixtures || 0 };
  for (const name of LISTS) day[name] = Array.isArray(picks[name]) ? picks[name] : [];
  day.reports = Array.isArray(picks.reports) ? picks.reports : [];
  return day;
}

// history: { [date]: day }. Returns a new object.
function addDay(history, picks) {
  if (!picks || !/^\d{4}-\d{2}-\d{2}$/.test(picks.date || '')) return history || {};
  const next = { ...(history || {}) };
  const incoming = dayFrom(picks);
  const old = next[picks.date];
  if (old) {
    for (const name of LISTS) incoming[name] = mergeList(old[name], incoming[name]);
    incoming.reports = mergeReports(old.reports, incoming.reports);
  }
  next[picks.date] = incoming;
  const dates = Object.keys(next).sort().reverse();
  for (const d of dates.slice(MAX_DAYS)) delete next[d];
  return next;
}

const toList = history => Object.keys(history || {}).sort().reverse().map(d => history[d]);

module.exports = { addDay, toList, mergeList, mergeReports, LISTS };
