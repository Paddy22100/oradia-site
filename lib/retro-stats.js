// lib/retro-stats.js
// Statistiques partagées de l'étude rétrocausalité (api/admin/index.js :
// /experiment-stats, /experiment-public). Auparavant dupliqué à l'identique dans
// les deux routes ; centralisé ici pour n'avoir qu'une seule définition de ce
// qu'est un "bras" (passé ou futur) de l'étude, et des segmentations exploratoires
// (résonance subjective, concurrence de tirages) qui s'appuient dessus.

// p-value bilatérale depuis un z : erfc(|z|/√2), approx. Abramowitz & Stegun 7.1.26
function twoSidedP(z) {
  const x = Math.abs(z) / Math.SQRT2;
  const t = 1 / (1 + 0.3275911 * x);
  const erf = 1 - (((((1.061405429 * t - 1.453152027) * t) + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-x * x);
  return Math.max(0, Math.min(1, 1 - erf));
}

// Statistiques d'un "bras" : correspondance present_bit vs (past_bit|future_bit).
function arm(rows, key) {
  const valid = (rows || []).filter(r => r.present_bit != null && r[key] != null);
  const n = valid.length;
  if (n === 0) return { n: 0, matches: 0, rate: null, baseline: null, deviation: null, z: null, p: null, significant: false };
  let matches = 0, sumP = 0, sumO = 0;
  for (const r of valid) { if (r.present_bit === r[key]) matches++; sumP += r.present_bit; sumO += r[key]; }
  const pPresent = sumP / n, pOther = sumO / n;
  const baseline = pPresent * pOther + (1 - pPresent) * (1 - pOther); // match attendu sous indépendance
  const rate = matches / n;
  const se = Math.sqrt(baseline * (1 - baseline) / n) || 0;
  const z = se > 0 ? (rate - baseline) / se : 0;
  const p = twoSidedP(z);
  return { n, matches, rate, baseline, deviation: rate - baseline, z, p, significant: p < 0.05 };
}

// Segmentation exploratoire "concurrence de tirages" : pour chaque session, compte
// combien d'AUTRES sessions ont une intention_at à moins de `windowMinutes` minutes
// (dans les deux sens). 'solo' = aucune autre session dans la fenêtre, 'accompagne'
// = au moins une. Alternative à un "groupe B" à nombre partagé (contesté, et
// incompatible avec la garantie "un nombre scellé = une seule consommation") :
// ici on regarde si la présence d'autres intentions simultanées change le taux de
// correspondance, sans jamais réutiliser un nombre scellé.
//
// rows : [{..., intention_at: ISOString}], retourne une Map id -> 'solo'|'accompagne'.
function concurrencyLabels(rows, windowMinutes = 10) {
  const windowMs = windowMinutes * 60 * 1000;
  const withTime = (rows || [])
    .map(r => ({ id: r.id, t: new Date(r.intention_at).getTime() }))
    .filter(r => Number.isFinite(r.t))
    .sort((a, b) => a.t - b.t);

  const labels = new Map();
  let lo = 0;
  for (let i = 0; i < withTime.length; i++) {
    const t = withTime[i].t;
    while (withTime[lo].t < t - windowMs) lo++;
    let hi = i;
    while (hi + 1 < withTime.length && withTime[hi + 1].t <= t + windowMs) hi++;
    // [lo, hi] inclut la session elle-même : "accompagné" dès que la plage contient
    // au moins un autre id qu'elle-même.
    const others = (hi - lo + 1) - 1;
    labels.set(withTime[i].id, others > 0 ? 'accompagne' : 'solo');
  }
  return labels;
}

const RESONANCE_GROUP = { fort: 'forte', plutot_oui: 'forte', peu: 'faible', non: 'faible' };

// Segmentation exploratoire "résonance subjective" : relie chaque retro_session (via
// son session_id) à la fenêtre d'observation qui porte le même session_id, puis à la
// réponse du questionnaire de clôture (resonance_tirage) pour cette fenêtre. Un
// retro_session sans fenêtre correspondante, ou dont le questionnaire n'a pas encore
// de réponse, reste simplement hors segmentation (ni "forte" ni "faible").
//
// rows : retro_sessions [{id, session_id}], observationWindows : [{id, session_id}],
// responses : [{observation_window_id, resonance_tirage}]. Retourne Map id -> 'forte'|'faible'.
function resonanceLabels(rows, observationWindows, responses) {
  const sessionIdToWindowId = new Map();
  for (const w of (observationWindows || [])) { if (w.session_id) sessionIdToWindowId.set(w.session_id, w.id); }

  const windowIdToResonance = new Map();
  for (const r of (responses || [])) { if (r.observation_window_id) windowIdToResonance.set(r.observation_window_id, r.resonance_tirage); }

  const labels = new Map();
  for (const row of (rows || [])) {
    if (!row.session_id) continue;
    const winId = sessionIdToWindowId.get(row.session_id);
    if (winId == null) continue;
    const label = RESONANCE_GROUP[windowIdToResonance.get(winId)];
    if (label) labels.set(row.id, label);
  }
  return labels;
}

// Regroupe des lignes {id,...} selon une Map id -> label, puis calcule arm(past|future)
// pour chaque groupe. groupLabels : liste des valeurs de label à produire (groupes vides
// omis du calcul mais présents avec n:0 pour rester affichables côté dashboard).
function statsByLabel(rows, labelById, groupLabels) {
  const byLabel = {};
  for (const label of groupLabels) byLabel[label] = [];
  for (const r of rows) {
    const label = labelById.get(r.id);
    if (label && byLabel[label]) byLabel[label].push(r);
  }
  const out = {};
  for (const label of groupLabels) {
    out[label] = { n: byLabel[label].length, past: arm(byLabel[label], 'past_bit'), future: arm(byLabel[label], 'future_bit') };
  }
  return out;
}

// Modèle conjoint "passé ET futur" : régression logistique du bit du présent sur les
// bits du passé et du futur À LA FOIS (codés -1/+1, donc coefficient > 0 = le présent
// tend à égaler ce bit). Contrairement aux deux "bras" séparés (chacun testé seul
// contre le hasard), chaque coefficient est l'effet de l'un en tenant l'autre constant :
// c'est ce qui permet de dire si passé et futur pèsent ENSEMBLE, sans qu'un effet soit
// pris pour l'autre. Seuil corrigé de Bonferroni (alpha / 2) : deux tests simultanés.
// Test global (rapport de vraisemblance, 2 degrés de liberté) : "au moins un des deux".
function solve3(A, b) {
  const M = A.map((r, i) => [...r, b[i]]);
  for (let i = 0; i < 3; i++) {
    let p = i;
    for (let k = i + 1; k < 3; k++) if (Math.abs(M[k][i]) > Math.abs(M[p][i])) p = k;
    if (Math.abs(M[p][i]) < 1e-12) return null;
    [M[i], M[p]] = [M[p], M[i]];
    for (let k = i + 1; k < 3; k++) { const f = M[k][i] / M[i][i]; for (let j = i; j < 4; j++) M[k][j] -= f * M[i][j]; }
  }
  const x = [0, 0, 0];
  for (let i = 2; i >= 0; i--) { let s = M[i][3]; for (let j = i + 1; j < 3; j++) s -= M[i][j] * x[j]; x[i] = s / M[i][i]; }
  return x;
}
function inv3(A) {
  const cols = [];
  for (let c = 0; c < 3; c++) { const e = [0, 0, 0]; e[c] = 1; const s = solve3(A, e); if (!s) return null; cols.push(s); }
  return [0, 1, 2].map(i => [0, 1, 2].map(j => cols[j][i]));
}
function joint(rows, alpha = 0.05) {
  const valid = (rows || []).filter(r => r.present_bit != null && r.past_bit != null && r.future_bit != null);
  const n = valid.length;
  const out = { n, alpha, alpha_corrected: alpha / 2, verdict: 'insufficient' };
  if (n < 10) return out;
  const X = valid.map(r => [1, 2 * r.past_bit - 1, 2 * r.future_bit - 1]);
  const y = valid.map(r => r.present_bit);
  const logl = (b) => X.reduce((s, x, i) => { const eta = x[0] * b[0] + x[1] * b[1] + x[2] * b[2]; return s + y[i] * eta - Math.log(1 + Math.exp(eta)); }, 0);
  let b = [0, 0, 0], info = null;
  for (let it = 0; it < 30; it++) {
    const g = [0, 0, 0], H = [[0, 0, 0], [0, 0, 0], [0, 0, 0]];
    X.forEach((x, i) => {
      const eta = x[0] * b[0] + x[1] * b[1] + x[2] * b[2];
      const p = 1 / (1 + Math.exp(-eta)), w = Math.max(p * (1 - p), 1e-9);
      for (let a = 0; a < 3; a++) { g[a] += x[a] * (y[i] - p); for (let c = 0; c < 3; c++) H[a][c] += w * x[a] * x[c]; }
    });
    for (let a = 0; a < 3; a++) H[a][a] += 1e-6;
    info = H;
    const step = solve3(H, g);
    if (!step) return out;
    b = b.map((v, i) => v + step[i]);
    if (Math.max(...step.map(Math.abs)) < 1e-8) break;
  }
  const cov = inv3(info);
  if (!cov || b.some(v => !Number.isFinite(v))) return out;
  const coefOut = (idx) => {
    const se = Math.sqrt(Math.max(cov[idx][idx], 0));
    const z = se > 0 ? b[idx] / se : 0;
    return { coef: b[idx], se, z, p: twoSidedP(z) };
  };
  const past = coefOut(1), future = coefOut(2);
  // modèle nul (intercept seul) pour le test global
  const pbar = y.reduce((s, v) => s + v, 0) / n;
  const ll0 = (pbar > 0 && pbar < 1) ? n * (pbar * Math.log(pbar) + (1 - pbar) * Math.log(1 - pbar)) : 0;
  const chi2 = Math.max(0, 2 * (logl(b) - ll0));
  const lrP = Math.exp(-chi2 / 2); // chi² à 2 ddl
  const ac = alpha / 2;
  const sigPast = past.p < ac, sigFuture = future.p < ac;
  // corrélation passé/futur : doit rester ~0 par construction (nombres tirés indépendamment)
  const mp = valid.reduce((s, r) => s + r.past_bit, 0) / n, mf = valid.reduce((s, r) => s + r.future_bit, 0) / n;
  let sxy = 0, sxx = 0, syy = 0;
  valid.forEach(r => { sxy += (r.past_bit - mp) * (r.future_bit - mf); sxx += (r.past_bit - mp) ** 2; syy += (r.future_bit - mf) ** 2; });
  const corr = (sxx > 0 && syy > 0) ? sxy / Math.sqrt(sxx * syy) : null;
  Object.assign(out, {
    past, future,
    lr: { chi2, p: lrP },
    past_significant: sigPast, future_significant: sigFuture,
    both_significant: sigPast && sigFuture,
    corr_past_future: corr,
    // écart de taux de correspondance détectable à 80 % de puissance, avec ce n
    min_detectable_pct_points: Math.round(1.4 / Math.sqrt(n) * 1000) / 10,
    verdict: sigPast && sigFuture ? 'both' : sigPast ? 'past_only' : sigFuture ? 'future_only' : (lrP < alpha ? 'global_only' : 'none')
  });
  return out;
}

module.exports = { twoSidedP, arm, joint, concurrencyLabels, resonanceLabels, statsByLabel };
