"use strict";
/**
 * Προ-αγωνιστικό δελτίο: στατιστικά ομάδων (όπως στην κάρτα του GoalMatrix) και προφίλ διαιτητή.
 * Πηγή: στήλες των αρχείων Football-Data.co.uk (μόνο κύρια πρωταθλήματα).
 * Δεν υπάρχουν στις δωρεάν πηγές: κατοχή, κερδισμένα πέναλτι.
 * Γραμμές ιστορικού: [t, home, away, hg, ag, stats?] όπου stats = { ref, hxg, axg, hsh, ash, hst, ast, hf, af, hc, ac, hy, ay, hr, ar }.
 */
const DAY = 86400000;
const MIN_SEASON_GAMES = 3;   // όλη η τρέχουσα σεζόν· μόνο στην αρχή της σεζόν (κάτω από 3 αγώνες) παίρνουμε τους τελευταίους 10
const MIN_REF_GAMES = 15;     // ελάχιστοι αγώνες διαιτητή για να σχολιαστεί

const ok = x => x != null && Number.isFinite(x);
const avg = list => { const v = list.filter(ok); return v.length ? v.reduce((a, b) => a + b, 0) / v.length : null; };
const round = (x, d = 2) => (ok(x) ? +x.toFixed(d) : null);
const pct = (list, f) => (list.length ? list.filter(f).length / list.length : null);
const sub = (a, b) => (ok(a) && ok(b) ? a - b : null);
const add = (a, b) => (ok(a) && ok(b) ? a + b : null);

function seasonStart(nowMs) {
  const d = new Date(nowMs);
  const y = d.getUTCMonth() >= 6 ? d.getUTCFullYear() : d.getUTCFullYear() - 1;
  return Date.UTC(y, 6, 1);
}

/** Τα στατιστικά ενός αγώνα από την πλευρά της ομάδας `team`. */
function side(r, team) {
  const home = r[1] === team, s = r[5] || {};
  return {
    gf: home ? r[3] : r[4], ga: home ? r[4] : r[3],
    xgf: home ? s.hxg : s.axg, xga: home ? s.axg : s.hxg,
    sot: home ? s.hst : s.ast, shots: home ? s.hsh : s.ash,
    corners: home ? s.hc : s.ac, yellow: home ? s.hy : s.ay, red: home ? s.hr : s.ar, fouls: home ? s.hf : s.af,
  };
}

function teamProfile(rows, team, nowMs) {
  const mine = rows.filter(r => (r[1] === team || r[2] === team) && r[0] <= nowMs);
  let games = mine.filter(r => r[0] >= seasonStart(nowMs)), window = "σεζόν";
  if (games.length < MIN_SEASON_GAMES) { games = mine.slice(-10); window = "τελευταίοι 10"; }
  const s = games.map(r => side(r, team));
  return {
    window, games: s.length,
    goalsTotal: s.reduce((a, x) => a + x.gf, 0),
    goalsFor: round(avg(s.map(x => x.gf))), goalsAgainst: round(avg(s.map(x => x.ga))),
    xg: round(avg(s.map(x => x.xgf))), xga: round(avg(s.map(x => x.xga))),
    shotsOnTarget: round(avg(s.map(x => x.sot)), 1),
    shotsOffTarget: round(avg(s.map(x => sub(x.shots, x.sot))), 1),
    corners: round(avg(s.map(x => x.corners)), 1),
    yellow: round(avg(s.map(x => x.yellow))),
    redTotal: s.some(x => ok(x.red)) ? s.reduce((a, x) => a + (ok(x.red) ? x.red : 0), 0) : null,
    cleanSheets: s.filter(x => x.ga === 0).length,
    drawStreak: (() => { let n = 0; for (let i = mine.length - 1; i >= 0 && mine[i][3] === mine[i][4]; i--) n++; return n; })(),
    fouls: round(avg(s.map(x => x.fouls)), 1),
    over25: round(pct(s, x => x.gf + x.ga > 2.5)), btts: round(pct(s, x => x.gf > 0 && x.ga > 0)),
  };
}

function leagueBaseline(rows, nowMs) {
  const recent = rows.filter(r => r[0] <= nowMs && r[0] >= nowMs - 3 * 365 * DAY);
  const st = r => r[5] || {};
  return {
    games: recent.length,
    goals: round(avg(recent.map(r => r[3] + r[4]))),
    yellow: round(avg(recent.map(r => add(st(r).hy, st(r).ay)))),
    red: round(avg(recent.map(r => add(st(r).hr, st(r).ar)))),
    fouls: round(avg(recent.map(r => add(st(r).hf, st(r).af))), 1),
    corners: round(avg(recent.map(r => add(st(r).hc, st(r).ac))), 1),
  };
}

/** Κλειδί διαιτητή: επώνυμο + αρχικό όνομα, ώστε "Michael Oliver" και "M Oliver" να ταιριάζουν. */
function refKey(name) {
  const t = String(name || "").normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase()
    .replace(/,.*$/, "").replace(/\./g, " ").replace(/[^a-z' -]/g, " ").split(/\s+/).filter(Boolean);
  if (!t.length) return "";
  return t.length === 1 ? t[0] : t[t.length - 1] + "|" + t[0][0];
}

function refereeProfile(rows, name, nowMs) {
  const key = refKey(name);
  if (!key) return null;
  const g = rows.filter(r => r[5] && r[5].ref && refKey(r[5].ref) === key && r[0] <= nowMs && r[0] >= nowMs - 3 * 365 * DAY);
  if (!g.length) return null;
  const s = r => r[5];
  return {
    games: g.length,
    yellow: round(avg(g.map(r => add(s(r).hy, s(r).ay)))), red: round(avg(g.map(r => add(s(r).hr, s(r).ar)))),
    fouls: round(avg(g.map(r => add(s(r).hf, s(r).af))), 1),
    homeWin: round(pct(g, r => r[3] > r[4])), draw: round(pct(g, r => r[3] === r[4])),
    over25: round(pct(g, r => r[3] + r[4] > 2.5)), goals: round(avg(g.map(r => r[3] + r[4]))),
  };
}

function flags(home, away, base, ref) {
  const out = [];
  const hi = (v, b, f) => ok(v) && ok(b) && v >= b * (1 + f), lo = (v, b, f) => ok(v) && ok(b) && v <= b * (1 - f);
  if (ref && ref.games >= MIN_REF_GAMES) {
    if (hi(ref.yellow, base.yellow, 0.15)) out.push(`Διαιτητής με πολλές κίτρινες: ${ref.yellow} ανά αγώνα (πρωτάθλημα: ${base.yellow}).`);
    if (lo(ref.yellow, base.yellow, 0.15)) out.push(`Διαιτητής με λίγες κίτρινες: ${ref.yellow} ανά αγώνα (πρωτάθλημα: ${base.yellow}).`);
    if (hi(ref.fouls, base.fouls, 0.1)) out.push(`Διαιτητής που σφυρίζει πολλά φάουλ: ${ref.fouls} ανά αγώνα (πρωτάθλημα: ${base.fouls}).`);
    if (lo(ref.fouls, base.fouls, 0.1)) out.push(`Διαιτητής που σφυρίζει λίγα φάουλ: ${ref.fouls} ανά αγώνα (πρωτάθλημα: ${base.fouls}).`);
  }
  for (const [t, p] of [["γηπεδούχοι", home], ["φιλοξενούμενοι", away]]) if (p.drawStreak >= 2) out.push(`Οι ${t} έρχονται από ${p.drawStreak} ισοπαλίες στη σειρά.`);
  if (ok(home.goalsFor) && ok(away.goalsAgainst) && ok(away.goalsFor) && ok(home.goalsAgainst) && ok(base.goals)) {
    const exp = (home.goalsFor + away.goalsAgainst) / 2 + (away.goalsFor + home.goalsAgainst) / 2;
    if (exp >= base.goals + 0.4) out.push(`Υψηλό αναμενόμενο σύνολο γκολ: ${round(exp)} (πρωτάθλημα: ${base.goals}).`);
    if (exp <= base.goals - 0.4) out.push(`Χαμηλό αναμενόμενο σύνολο γκολ: ${round(exp)} (πρωτάθλημα: ${base.goals}).`);
  }
  if (ok(home.corners) && ok(away.corners) && ok(base.corners)) {
    const c = home.corners + away.corners;
    if (c >= base.corners + 1) out.push(`Πολλά κόρνερ συνολικά: ${round(c, 1)} (πρωτάθλημα: ${base.corners}).`);
  }
  return out;
}

/**
 * @param fx  { league, home, away, kickoff, referee? }
 * @param rows ιστορικό της κατηγορίας
 * @param o   { nowMs, matchTeam, aliases, refereeState: "no-source" | "enabled" }
 */
function buildReport(fx, rows, o) {
  const teams = new Set(); rows.forEach(r => { teams.add(r[1]); teams.add(r[2]); });
  const home = o.matchTeam(fx.home, teams, o.aliases), away = o.matchTeam(fx.away, teams, o.aliases);
  if (!home || !away) return null;
  const hp = teamProfile(rows, home, o.nowMs), ap = teamProfile(rows, away, o.nowMs);
  if (!hp.games || !ap.games) return null;
  const base = leagueBaseline(rows, o.nowMs);
  let referee;
  if (o.refereeState === "no-source") referee = { state: "no-source" };
  else if (!fx.referee) referee = { state: "not-announced" };
  else {
    const p = refereeProfile(rows, fx.referee, o.nowMs);
    referee = { state: "known", name: fx.referee, profile: p };
  }
  return { league: fx.league, kickoff: fx.kickoff || null, home, away, homeStats: hp, awayStats: ap, baseline: base, referee,
    flags: flags(hp, ap, base, referee.profile || null) };
}

module.exports = { buildReport, teamProfile, leagueBaseline, refereeProfile, refKey, flags, seasonStart };
