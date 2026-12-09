"use strict";
/**
 * Ιστορικό από Football-Data.co.uk (αρχεία CSV, κύρια πρωταθλήματα από 1993/94) και αντιστοίχιση ονομάτων ομάδων.
 * Χρησιμοποιείται μόνο για το προ-αγωνιστικό δελτίο. Δεν επηρεάζει τις προτάσεις.
 */
const DAY = 86400000;
// Κωδικοί ESPN (όπως στο SCOREBOARD_LEAGUES) -> αρχείο Football-Data.co.uk
const LEAGUE_MAP = {
  "eng.1": ["main", "E0"], "sco.1": ["main", "SC0"], "ger.1": ["main", "D1"], "ita.1": ["main", "I1"],
  "esp.1": ["main", "SP1"], "fra.1": ["main", "F1"], "ned.1": ["main", "N1"], "bel.1": ["main", "B1"],
  "por.1": ["main", "P1"], "tur.1": ["main", "T1"], "gre.1": ["main", "G1"],
  "arg.1": ["extra", "ARG"], "aut.1": ["extra", "AUT"], "bra.1": ["extra", "BRA"], "den.1": ["extra", "DNK"],
  "fin.1": ["extra", "FIN"], "irl.1": ["extra", "IRL"], "jpn.1": ["extra", "JPN"], "mex.1": ["extra", "MEX"],
  "nor.1": ["extra", "NOR"], "pol.1": ["extra", "POL"], "rou.1": ["extra", "ROU"], "rus.1": ["extra", "RUS"],
  "swe.1": ["extra", "SWE"], "sui.1": ["extra", "SWZ"], "usa.1": ["extra", "USA"],
};
// ---------------------------------------------------------------- CSV

function parseCsv(text) {
  text = String(text || "").replace(/^﻿/, "");
  const rows = []; let row = [], f = "", q = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) {
      if (c === '"') { if (text[i + 1] === '"') { f += '"'; i++; } else q = false; } else f += c;
    } else if (c === '"') q = true;
    else if (c === ",") { row.push(f); f = ""; }
    else if (c === "\n") { row.push(f); rows.push(row); row = []; f = ""; }
    else if (c !== "\r") f += c;
  }
  if (f !== "" || row.length) { row.push(f); rows.push(row); }
  return rows;
}

function parseDate(s) {
  s = String(s || "").trim();
  let m = /^(\d{1,2})\/(\d{1,2})\/(\d{2,4})$/.exec(s);
  if (m) { let y = +m[3]; if (y < 100) y += y < 70 ? 2000 : 1900; return Date.UTC(y, +m[2] - 1, +m[1]); }
  m = /^(\d{4})-(\d{2})-(\d{2})/.exec(s);
  return m ? Date.UTC(+m[1], +m[2] - 1, +m[3]) : NaN;
}

/** Επιστρέφει [t, home, away, homeGoals, awayGoals] ή null αν λείπουν οι στήλες. */
function csvToMatches(text) {
  const csv = parseCsv(text);
  if (!csv.length) return null;
  const head = csv[0].map(x => x.trim());
  const col = names => { for (const n of names) { const k = head.indexOf(n); if (k >= 0) return k; } return -1; };
  const cd = col(["Date"]), ch = col(["HomeTeam", "Home"]), ca = col(["AwayTeam", "Away"]);
  const cg = col(["FTHG", "HG"]), cb = col(["FTAG", "AG"]);
  if ([cd, ch, ca, cg, cb].some(k => k < 0)) return null;
  const sc = {}; let hasStats = false;
  for (const n of ["Referee", "HxG", "AxG", "HS", "AS", "HST", "AST", "HF", "AF", "HC", "AC", "HY", "AY", "HR", "AR"]) {
    sc[n] = head.indexOf(n); if (sc[n] >= 0) hasStats = true;
  }
  const nv = (r, n) => { if (sc[n] < 0) return null; const x = parseFloat(r[sc[n]]); return Number.isFinite(x) ? x : null; };
  const statsOf = r => ({
    ref: sc.Referee >= 0 ? (r[sc.Referee] || "").trim() || null : null,
    hxg: nv(r, "HxG"), axg: nv(r, "AxG"), hsh: nv(r, "HS"), ash: nv(r, "AS"), hst: nv(r, "HST"), ast: nv(r, "AST"),
    hf: nv(r, "HF"), af: nv(r, "AF"), hc: nv(r, "HC"), ac: nv(r, "AC"), hy: nv(r, "HY"), ay: nv(r, "AY"), hr: nv(r, "HR"), ar: nv(r, "AR"),
  });
  const out = [];
  for (let i = 1; i < csv.length; i++) {
    const r = csv[i];
    const t = parseDate(r[cd]), h = (r[ch] || "").trim(), a = (r[ca] || "").trim();
    const hg = parseInt(r[cg], 10), ag = parseInt(r[cb], 10);
    if (Number.isNaN(t) || !h || !a || Number.isNaN(hg) || Number.isNaN(ag)) continue;
    out.push(hasStats ? [t, h, a, hg, ag, statsOf(r)] : [t, h, a, hg, ag]);
  }
  return out;
}

// ---------------------------------------------------------------- ονόματα ομάδων

function norm(name) {
  return String(name || "").normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase()
    .replace(/[^a-z0-9 ]/g, " ")
    .replace(/\b(fc|cf|afc|sc|fk|sk|ac|as|ssc|cd|ud|sv|vfb|vfl|tsg|rb|1)\b/g, " ")
    .replace(/\s+/g, " ").trim();
}

function similarity(a, b) {
  // Dice coefficient σε διγράμματα, αρκετό για να ταιριάξει "Man United" με "Manchester United".
  if (a === b) return 1;
  if (a.length < 2 || b.length < 2) return 0;
  const grams = s => { const m = new Map(); for (let i = 0; i < s.length - 1; i++) { const g = s.slice(i, i + 2); m.set(g, (m.get(g) || 0) + 1); } return m; };
  const ga = grams(a), gb = grams(b); let hit = 0;
  for (const [g, n] of ga) hit += Math.min(n, gb.get(g) || 0);
  return (2 * hit) / (a.length - 1 + b.length - 1);
}

// ESPN name -> names used by Football-Data.co.uk. Tried only when the exact name is missing; the first one present in the league wins.
const BUILT_IN_ALIASES = {
  "Rayo Vallecano de Madrid": ["Vallecano"], "Rayo Vallecano": ["Vallecano"], "Athletic Club": ["Ath Bilbao"], "Athletic Bilbao": ["Ath Bilbao"],
  "Atletico Madrid": ["Ath Madrid"], "Celta Vigo": ["Celta"], "Deportivo Alaves": ["Alaves"], "Real Valladolid": ["Valladolid"], "Real Betis": ["Betis"], "Real Sociedad": ["Sociedad"], "Espanyol": ["Espanol"],
  "Manchester City": ["Man City"], "Manchester United": ["Man United"], "Nottingham Forest": ["Nott'm Forest"], "Tottenham Hotspur": ["Tottenham", "Spurs"],
  "Wolverhampton Wanderers": ["Wolves"], "Newcastle United": ["Newcastle"], "Brighton & Hove Albion": ["Brighton"], "West Ham United": ["West Ham"], "Leeds United": ["Leeds"], "AFC Bournemouth": ["Bournemouth"],
  "Paris Saint-Germain": ["Paris SG"], "Olympique Marseille": ["Marseille"], "Olympique Lyonnais": ["Lyon"], "Saint-Etienne": ["St Etienne"], "AS Monaco": ["Monaco"], "Stade Rennais": ["Rennes"],
  "Borussia Monchengladbach": ["M'gladbach"], "Borussia Dortmund": ["Dortmund"], "Bayer Leverkusen": ["Leverkusen"], "VfB Stuttgart": ["Stuttgart"], "Eintracht Frankfurt": ["Ein Frankfurt"], "1. FC Union Berlin": ["Union Berlin"], "FSV Mainz 05": ["Mainz"],
  "Internazionale": ["Inter"], "Inter Milan": ["Inter"], "AC Milan": ["Milan"], "AS Roma": ["Roma"], "Hellas Verona": ["Verona"],
  "FC Porto": ["Porto"], "Sporting CP": ["Sp Lisbon", "Sporting"], "Sporting Braga": ["Sp Braga"], "SL Benfica": ["Benfica"],
  "PSV Eindhoven": ["PSV Eindhoven", "PSV"], "Feyenoord Rotterdam": ["Feyenoord"], "Royal Antwerp": ["Antwerp"],
  "Fenerbahce": ["Fenerbahce"], "Besiktas": ["Besiktas"], "AEK Athens": ["AEK"], "Olympiacos": ["Olympiakos"]
};
const ALIAS_BY_NORM = new Map(Object.entries(BUILT_IN_ALIASES).map(([k, v]) => [norm(k), v]));

function matchTeam(name, teams, aliases = {}) {
  if (aliases[name] && teams.has(aliases[name])) return aliases[name];
  if (teams.has(name)) return name;
  const n = norm(name);
  for (const candidate of ALIAS_BY_NORM.get(n) || []) if (teams.has(candidate)) return candidate; let best = null, bestScore = 0;
  for (const t of teams) {
    const nt = norm(t);
    if (nt === n) return t;
    const s = similarity(n, nt);
    if (s > bestScore) { bestScore = s; best = t; }
  }
  return bestScore >= 0.6 ? best : null;
}

// ---------------------------------------------------------------- ιστορικό από Football-Data.co.uk

function seasonCodes(now = new Date()) {
  const cur = now.getUTCMonth() >= 6 ? now.getUTCFullYear() : now.getUTCFullYear() - 1;
  const list = [];
  for (let y = 1993; y <= cur; y++) list.push({ code: `${String(y % 100).padStart(2, "0")}${String((y + 1) % 100).padStart(2, "0")}`, current: y === cur });
  return list;
}

/**
 * Φορτώνει ιστορικό μιας κατηγορίας. Οι παλιές σεζόν κρατιούνται στη μνήμη για πάντα,
 * η τρέχουσα ανανεώνεται το πολύ μία φορά τις 20 ώρες. Σε αποτυχία κρατά ό,τι υπάρχει.
 */
function createHistoryLoader({ fetchImpl = fetch, now = () => new Date(), log = console, cacheDir = null } = {}) {
  const fs = cacheDir ? require("node:fs") : null;
  const path = cacheDir ? require("node:path") : null;
  const store = new Map(); // key -> { at, rows }
  async function get(url, key, maxAgeMs) {
    const hit = store.get(key);
    if (hit && Date.now() - hit.at < maxAgeMs) return hit.rows;
    const file = cacheDir ? path.join(cacheDir, key.replace(/[^A-Za-z0-9_-]/g, "_") + ".csv") : null;
    if (file) {
      try {
        if (Date.now() - fs.statSync(file).mtimeMs < maxAgeMs) {
          const cached = csvToMatches(fs.readFileSync(file, "utf8"));
          if (cached) { store.set(key, { at: Date.now(), rows: cached }); return cached; }
        }
      } catch { /* δεν υπάρχει αντίγραφο στον δίσκο */ }
    }
    try {
      const res = await fetchImpl(url, { headers: { "User-Agent": "trine-personal/1.0" }, signal: AbortSignal.timeout(60000) });
      if (!res.ok) throw new Error("HTTP " + res.status);
      const text = await res.text();
      const rows = csvToMatches(text);
      if (!rows) throw new Error("άγνωστη μορφή αρχείου");
      store.set(key, { at: Date.now(), rows });
      if (file) { try { fs.mkdirSync(cacheDir, { recursive: true }); fs.writeFileSync(file, text); } catch { /* ο δίσκος δεν γράφεται, συνεχίζουμε με τη μνήμη */ } }
      await new Promise(r => setTimeout(r, 600)); // ευγένεια προς τον server
      return rows;
    } catch (e) {
      log.warn?.("[Trine] αποτυχία λήψης", url, String(e.message || e).slice(0, 120));
      return hit ? hit.rows : null;
    }
  }
  return async function loadLeague(espnCode) {
    const [kind, code] = LEAGUE_MAP[espnCode];
    let rows = [];
    if (kind === "main") {
      for (const s of seasonCodes(now())) {
        const r = await get(`https://www.football-data.co.uk/mmz4281/${s.code}/${code}.csv`, `${code}/${s.code}`, s.current ? 20 * 3600e3 : Infinity);
        if (r) rows = rows.concat(r);
      }
    } else {
      rows = (await get(`https://www.football-data.co.uk/new/${code}.csv`, code, 20 * 3600e3)) || [];
    }
    const seen = new Set();
    return rows.filter(r => { const k = r[0] + "|" + r[1] + "|" + r[2]; if (seen.has(k)) return false; seen.add(k); return true; })
      .sort((a, b) => a[0] - b[0]);
  };
}
module.exports = { createHistoryLoader, csvToMatches, parseCsv, matchTeam, norm, similarity, LEAGUE_MAP, seasonCodes };
