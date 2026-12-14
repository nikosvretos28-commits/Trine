'use strict';

// Statistical analyst: reads the settled history and proposes improvements ONLY when the sample supports it.
// It is rule-based and fully explainable (no language model): every suggestion carries its evidence and sample size.
const MIN_TOTAL = 30;   // settled picks needed in a list before any conclusion is drawn
const MIN_BUCKET = 10;  // settled picks needed in a sub-group before it is compared
const DRAW_BASE = 0.26; // typical share of draws in top-flight football (assumption, stated in the output)

function wilson(w, n, z = 1.96) {
  if (!n) return { lo: 0, hi: 1 };
  const p = w / n, d = 1 + z * z / n, c = p + z * z / (2 * n), m = z * Math.sqrt(p * (1 - p) / n + z * z / (4 * n * n));
  return { lo: (c - m) / d, hi: (c + m) / d };
}
const pc = x => Math.round(x * 100) + '%';
const settled = items => (items || []).filter(p => p.result && (p.result.status === 'won' || p.result.status === 'lost'));
const rate = items => { const s = settled(items); return { n: s.length, w: s.filter(p => p.result.status === 'won').length }; };

function analyze(days, nowMs = Date.now()) {
  const lists = { ippoAlert: [], bookAlert: [], streakDraws: [], nearMisses: [] };
  for (const d of days || []) for (const k of Object.keys(lists)) for (const p of d[k] || []) lists[k].push({ ...p, _date: d.date });
  const out = { generatedAt: new Date(nowMs).toISOString(), sample: {}, findings: [], suggestions: [], enough: false, note: '' };
  const names = { ippoAlert: 'Ιππο', bookAlert: 'Book', streakDraws: 'Σερί ισοπαλιών', nearMisses: 'Σχεδόν' };
  for (const k of Object.keys(lists)) {
    const r = rate(lists[k]);
    out.sample[k] = { name: names[k], total: lists[k].length, settled: r.n, won: r.w, needed: MIN_TOTAL };
  }

  // 1) Ippo and Book: observed rate against the probability the page itself claimed (calibration)
  for (const k of ['ippoAlert', 'bookAlert']) {
    const s = settled(lists[k]);
    if (s.length < MIN_TOTAL) { out.findings.push({ list: names[k], text: `Δεν επαρκούν τα δείγματα: ${s.length} από ${MIN_TOTAL} διακανονισμένες προτάσεις.` }); continue; }
    out.enough = true;
    const w = s.filter(p => p.result.status === 'won').length, ci = wilson(w, s.length);
    const claimed = s.reduce((a, p) => a + (Number(p.score) || 0), 0) / s.length;
    out.findings.push({ list: names[k], text: `Επιτυχία ${pc(w / s.length)} (${w}/${s.length}, διάστημα εμπιστοσύνης ${pc(ci.lo)}–${pc(ci.hi)}). Η σελίδα έδειχνε κατά μέσο όρο ${pc(claimed)}.` });
    if (ci.hi < claimed - 0.03) out.suggestions.push({ list: names[k], text: `Η ${names[k]} υπερεκτιμά τις πιθανότητες: πέτυχε ${pc(w / s.length)} έναντι ${pc(claimed)} που υποσχόταν. Προτείνω αυστηρότερα όρια (WIN_MIN/DRAW_MIN) ή να μη θεωρούνται οι ενδείξεις ως πιθανότητες.`, evidence: `n=${s.length}, άνω όριο ${pc(ci.hi)}` });
    else if (ci.lo > claimed + 0.03) out.suggestions.push({ list: names[k], text: `Η ${names[k]} πετυχαίνει περισσότερο από όσο δείχνει (${pc(w / s.length)} έναντι ${pc(claimed)}). Υπάρχει περιθώριο να χαμηλώσουν ελαφρά τα όρια ώστε να βγαίνουν περισσότερες προτάσεις.`, evidence: `n=${s.length}, κάτω όριο ${pc(ci.lo)}` });

    // 2) score buckets
    const hi = s.filter(p => p.score >= 0.7), lo = s.filter(p => p.score < 0.7);
    if (hi.length >= MIN_BUCKET && lo.length >= MIN_BUCKET) {
      const a = hi.filter(p => p.result.status === 'won').length / hi.length, b = lo.filter(p => p.result.status === 'won').length / lo.length;
      if (a - b >= 0.12) out.suggestions.push({ list: names[k], text: `Οι προτάσεις με συμφωνία ≥70% πέτυχαν ${pc(a)} (n=${hi.length}) έναντι ${pc(b)} (n=${lo.length}) για τις χαμηλότερες. Προτείνω να προβάλλονται πρώτες ή να ανέβει το όριο.`, evidence: `διαφορά ${Math.round((a - b) * 100)} μονάδες` });
      else if (b - a >= 0.12) out.suggestions.push({ list: names[k], text: `Οι υψηλές συμφωνίες δεν πέτυχαν περισσότερο (${pc(a)} έναντι ${pc(b)}). Η βαθμολογία συμφωνίας δεν φαίνεται να προβλέπει το αποτέλεσμα· χρειάζεται επανεξέταση.`, evidence: `n=${hi.length}/${lo.length}` });
    }

    // 3) per league
    const byLg = {};
    for (const p of s) (byLg[p.league] = byLg[p.league] || []).push(p);
    for (const lg of Object.keys(byLg)) {
      const g = byLg[lg]; if (g.length < MIN_BUCKET) continue;
      const gw = g.filter(p => p.result.status === 'won').length, gci = wilson(gw, g.length);
      if (gci.hi < 0.4 && k === 'ippoAlert') out.suggestions.push({ list: names[k], text: `Στο πρωτάθλημα ${lg} η Ιππο πέτυχε μόνο ${pc(gw / g.length)} (${gw}/${g.length}). Προτείνω να αποκλειστεί ή να ελέγχεται η ποιότητα δεδομένων του.`, evidence: `άνω όριο ${pc(gci.hi)}` });
      if (gci.lo > 0.6 && k === 'ippoAlert') out.findings.push({ list: names[k], text: `Ισχυρό πρωτάθλημα: ${lg} με ${pc(gw / g.length)} (${gw}/${g.length}).` });
    }
  }

  // 4) draw streaks: do 3+ draws in a row predict a draw better than the typical rate?
  const ss = settled(lists.streakDraws);
  if (ss.length < MIN_TOTAL) out.findings.push({ list: names.streakDraws, text: `Δεν επαρκούν τα δείγματα: ${ss.length} από ${MIN_TOTAL}.` });
  else {
    out.enough = true;
    const w = ss.filter(p => p.result.status === 'won').length, ci = wilson(w, ss.length);
    out.findings.push({ list: names.streakDraws, text: `Ισοπαλία ήρθε σε ${pc(w / ss.length)} (${w}/${ss.length}, ${pc(ci.lo)}–${pc(ci.hi)}) έναντι τυπικού ~${pc(DRAW_BASE)} (παραδοχή).` });
    if (ci.lo > DRAW_BASE + 0.02) out.suggestions.push({ list: names.streakDraws, text: 'Το σερί ισοπαλιών φαίνεται να έχει αξία: ξεπερνά το τυπικό ποσοστό ισοπαλιών. Προτείνω να εξεταστεί ως επιπλέον κριτήριο στο Book alert.', evidence: `κάτω όριο ${pc(ci.lo)}` });
    else if (ci.hi < DRAW_BASE) out.suggestions.push({ list: names.streakDraws, text: 'Το σερί ισοπαλιών δεν βοηθά: οι ισοπαλίες ήρθαν λιγότερο από το τυπικό ποσοστό. Προτείνω να παραμείνει μόνο ως πληροφορία και όχι ως πρόταση.', evidence: `άνω όριο ${pc(ci.hi)}` });
    const long = ss.filter(p => p.max >= 4), short = ss.filter(p => p.max === 3);
    if (long.length >= MIN_BUCKET && short.length >= MIN_BUCKET) {
      const a = long.filter(p => p.result.status === 'won').length / long.length, b = short.filter(p => p.result.status === 'won').length / short.length;
      if (Math.abs(a - b) >= 0.12) out.suggestions.push({ list: names.streakDraws, text: `Σερί 4+: ${pc(a)} (n=${long.length}) έναντι σερί 3: ${pc(b)} (n=${short.length}).`, evidence: 'σύγκριση μήκους σερί' });
    }
  }

  // 5) near picks: is "one level missing" worse than a full pick?
  const nm = settled(lists.nearMisses), ip = settled(lists.ippoAlert).concat(settled(lists.bookAlert));
  if (nm.length >= MIN_TOTAL && ip.length >= MIN_TOTAL) {
    const a = nm.filter(p => p.result.status === 'won').length / nm.length, b = ip.filter(p => p.result.status === 'won').length / ip.length;
    if (a >= b - 0.02) out.suggestions.push({ list: names.nearMisses, text: `Οι «σχεδόν» προτάσεις πέτυχαν ${pc(a)} έναντι ${pc(b)} των κανονικών. Το τρίτο επίπεδο μάλλον δεν προσθέτει αξία· αξίζει έλεγχος αν χαλαρώσει ο κανόνας των τριών επιπέδων.`, evidence: `n=${nm.length}/${ip.length}` });
  }

  out.note = out.enough
    ? (out.suggestions.length ? '' : 'Υπάρχουν αρκετά δείγματα, αλλά τα δεδομένα δεν δείχνουν κάτι που να αξίζει αλλαγή αυτή τη στιγμή.')
    : 'Δεν επαρκούν τα δείγματα για προτάσεις βελτίωσης. Ο αναλυτής περιμένει τουλάχιστον ' + MIN_TOTAL + ' διακανονισμένες προτάσεις ανά κατηγορία και θα ξαναδοκιμάσει σε 2 ημέρες.';
  out.nextAt = new Date(nowMs + 2 * 86400000).toISOString();
  return out;
}

module.exports = { analyze, wilson, MIN_TOTAL, MIN_BUCKET };
