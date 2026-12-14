'use strict';

// Automatic settlement of past picks. A pick is settled only from a real final score of the same league
// and the same two teams; if no such result exists it stays pending. Nothing is guessed.
function outcome(pick, hg, ag) {
  const m = String(pick.market || '');
  if (m === 'Ισοπαλία') return hg === ag ? 'won' : 'lost';
  if (m.startsWith('Νίκη ')) {
    const team = m.slice(5).trim();
    if (team === pick.home) return hg > ag ? 'won' : 'lost';
    if (team === pick.away) return ag > hg ? 'won' : 'lost';
  }
  return null; // unknown market: leave it for a manual override
}

function findResult(pick, results, sameTeam) {
  const ko = Date.parse(pick.kickoff || '');
  if (!Number.isFinite(ko)) return null;
  const hits = (results || []).filter(r => r.league === pick.league && Math.abs(r.kickoffMs - ko) <= 8 * 3600000 &&
    sameTeam(r.home, pick.home) && sameTeam(r.away, pick.away));
  return hits.length === 1 ? hits[0] : null;
}

const pickKey = (date, p) => `${date}|${p.home}|${p.away}|${p.market}`;

// Settles one pick in place. Returns true when something changed.
function settlePick(date, pick, results, sameTeam, overrides, nowMs) {
  const ov = overrides && overrides[pickKey(date, pick)];
  if (ov && ov.status) {
    const next = { status: ov.status, score: ov.score || null, manual: true, note: ov.note || null };
    if (JSON.stringify(pick.result) === JSON.stringify(next)) return false;
    pick.result = next; return true;
  }
  if (pick.result && pick.result.manual) return false;
  if (pick.result && (pick.result.status === 'won' || pick.result.status === 'lost' || pick.result.status === 'void')) return false;
  const ko = Date.parse(pick.kickoff || '');
  if (!Number.isFinite(ko) || nowMs < ko + 3 * 3600000) return false; // match cannot be over yet
  const r = findResult(pick, results, sameTeam);
  if (!r) return false;
  let next;
  if (r.status === 'void') next = { status: 'void', score: null, manual: false, note: 'αναβλήθηκε ή ακυρώθηκε' };
  else {
    const o = outcome(pick, r.hg, r.ag);
    if (!o) return false;
    next = { status: o, score: `${r.hg}-${r.ag}`, manual: false, note: null };
  }
  pick.result = next;
  return true;
}

// Candidate picks that still need a result (kickoff + 3h has passed), grouped by date -> leagues.
function pendingByDate(history, nowMs) {
  const out = new Map();
  for (const date of Object.keys(history || {})) {
    const day = history[date];
    for (const list of ['ippoAlert', 'bookAlert', 'streakDraws', 'nearMisses']) {
      for (const p of day[list] || []) {
        if (p.result && p.result.status && p.result.status !== 'pending') continue;
        const ko = Date.parse(p.kickoff || '');
        if (!Number.isFinite(ko) || nowMs < ko + 3 * 3600000) continue;
        if (nowMs - ko > 10 * 86400000) continue; // too old to look up: stays pending
        if (!out.has(date)) out.set(date, new Set());
        out.get(date).add(p.league);
      }
    }
  }
  return out;
}

function record(day, listName) {
  const items = (day && day[listName]) || [];
  const c = { won: 0, lost: 0, void: 0, pending: 0 };
  for (const p of items) { const s = p.result && p.result.status; if (s === 'won' || s === 'lost' || s === 'void') c[s] += 1; else c.pending += 1; }
  return c;
}

module.exports = { outcome, findResult, settlePick, pendingByDate, pickKey, record };
