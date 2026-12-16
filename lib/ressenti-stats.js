// lib/ressenti-stats.js
// Étude « ressenti de l'utilisateur / tonalité de l'analyse » : vocabulaire commun, extraction
// des blocs ajoutés au prompt, et statistiques du dashboard. Fonctions pures, sans réseau.
//
// Principe d'indépendance : le modèle ne reçoit JAMAIS le ressenti de la personne. Il décrit
// seulement la tonalité de sa propre lecture avec les mêmes 12 codes. L'alignement est ensuite
// calculé ici, de façon déterministe (recouvrement des deux listes de mots).
'use strict';

// Codes stockés en base : ASCII, jamais traduits (même règle que les codes du questionnaire).
const TONALITES = ['elan', 'doute', 'apaisement', 'tension', 'curiosite', 'lourdeur',
  'joie', 'peur', 'clarte', 'attente', 'tristesse', 'colere'];

const LIBELLES_FR = {
  elan: 'Élan', doute: 'Doute', apaisement: 'Apaisement', tension: 'Tension',
  curiosite: 'Curiosité', lourdeur: 'Lourdeur', joie: 'Joie', peur: 'Peur',
  clarte: 'Clarté', attente: 'Attente', tristesse: 'Tristesse', colere: 'Colère'
};

// Tonalité de chaque mot : +1 lumineux, -1 difficile, 0 neutre. Sert à situer une lecture sur une
// échelle de -1 (que des mots difficiles) à +1 (que des mots lumineux).
const VALENCE = {
  elan: 1, apaisement: 1, joie: 1, clarte: 1, curiosite: 1,
  doute: -1, tension: -1, lourdeur: -1, peur: -1, tristesse: -1, colere: -1,
  attente: 0
};
const ESPOIRS = ['rassurant', 'stimulant', 'bousculant', 'aucun'];
const SEUIL_ECART = 0.25; // en dessous, deux lectures sont considérées comme de même tonalité

function valence(tags) {
  const t = (tags || []).filter(x => VALENCE[x] !== undefined);
  return t.length ? t.reduce((s, x) => s + VALENCE[x], 0) / t.length : null;
}

function normaliserTags(liste, max = 3) {
  const vus = new Set();
  const out = [];
  for (const t of Array.isArray(liste) ? liste : []) {
    const code = String(t || '').trim().toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '');
    if (TONALITES.includes(code) && !vus.has(code)) {
      vus.add(code);
      out.push(code);
      if (out.length >= max) break;
    }
  }
  return out;
}

// Retire la section finale « ## Tonalités » du texte de l'analyse et renvoie ses codes.
// Le texte rendu au client ne contient donc jamais ce bloc technique.
function extraireTonalites(texte) {
  const s = String(texte || '');
  const m = /(?:^|\n)#{1,3}\s*(?:Tonalit[ée]s?|Tones)[ \t]*:?[ \t]*([\s\S]*)$/i.exec(s);
  if (!m) return { texte: s, tags: [] };
  const tags = normaliserTags(m[1].split(/[^a-zA-ZÀ-ÿ]+/), 3);
  return { texte: s.slice(0, m.index).trimEnd(), tags };
}

// « ## Autres lectures possibles » : lignes « Lecture B : ... » et « Lecture C : ... ».
function extraireLectures(texte) {
  const s = String(texte || '');
  const m = /(?:^|\n)##\s*(?:Autres lectures possibles|Other possible readings)[^\n]*\n([\s\S]*?)(?=\n##\s|$)/i.exec(s);
  if (!m) return [];
  const out = [];
  const re = /(?:^|\n)\s*(?:\*\*)?(?:Lecture|Reading)\s+([BC])\s*(?:\*\*)?\s*:\s*([\s\S]*?)(?=\n\s*(?:\*\*)?(?:Lecture|Reading)\s+[BC]\b|$)/gi;
  let x;
  while ((x = re.exec(m[1]))) {
    const t = x[2].trim();
    if (t) out.push({ cle: x[1].toUpperCase(), texte: t });
  }
  return out;
}

// Indice de Jaccard : mots communs / mots distincts au total. null si les deux listes sont vides.
function jaccard(a, b) {
  const A = new Set(a || []);
  const B = new Set(b || []);
  if (!A.size && !B.size) return null;
  let commun = 0;
  A.forEach(x => { if (B.has(x)) commun++; });
  return commun / (A.size + B.size - commun);
}

function moyenne(valeurs) {
  const v = valeurs.filter(x => typeof x === 'number' && Number.isFinite(x));
  return v.length ? v.reduce((s, x) => s + x, 0) / v.length : null;
}

// Générateur pseudo-aléatoire à graine (tests reproductibles).
function mulberry32(seed) {
  let a = seed >>> 0;
  return function () {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// Test de permutation, même logique que « vraies paires contre paires mélangées » de
// l'étude rétrocausalité : on compare l'alignement réel à celui obtenu quand les analyses
// sont redistribuées au hasard entre les personnes. Sans ce contrôle, un recouvrement
// ne prouve rien (certains mots sont simplement plus fréquents que d'autres).
function testPermutation(paires, { n = 2000, rng = Math.random } = {}) {
  const liste = (paires || []).filter(p => p && p.user && p.user.length && p.ai && p.ai.length);
  if (liste.length < 2) return { n: liste.length, reel: null, hasard: null, ecart: null, p: null };
  const reel = moyenne(liste.map(p => jaccard(p.user, p.ai)));
  const idx = liste.map((_, i) => i);
  let plusGrandOuEgal = 0;
  let somme = 0;
  for (let k = 0; k < n; k++) {
    for (let i = idx.length - 1; i > 0; i--) {
      const j = Math.floor(rng() * (i + 1));
      [idx[i], idx[j]] = [idx[j], idx[i]];
    }
    const m = moyenne(liste.map((p, i) => jaccard(p.user, liste[idx[i]].ai)));
    somme += m;
    if (m >= reel - 1e-12) plusGrandOuEgal++;
  }
  return { n: liste.length, reel, hasard: somme / n, ecart: reel - somme / n, p: (plusGrandOuEgal + 1) / (n + 1) };
}

// Test apparié avec analyse témoin (lib/temoin.js). Pour chaque personne : accord avec l'analyse de ses
// vraies cartes moins accord avec l'analyse témoin (même intention, autres cartes). Si les cartes
// n'apportent rien, les étiquettes « réelle » et « témoin » sont interchangeables : on les échange au
// hasard (changement de signe de chaque différence) et on regarde si l'écart observé dépasse ceux
// obtenus ainsi. Tout ce qui vient de l'intention est présent des deux côtés et s'annule.
function testTemoin(triplets, { n = 2000, rng = Math.random } = {}) {
  const liste = (triplets || []).filter(t => t && t.user && t.user.length && t.reel && t.reel.length && t.temoin && t.temoin.length);
  if (liste.length < 2) return { n: liste.length, reel: null, temoin: null, ecart: null, p: null };
  const reels = liste.map(t => jaccard(t.user, t.reel));
  const temoins = liste.map(t => jaccard(t.user, t.temoin));
  const diffs = reels.map((r, i) => r - temoins[i]);
  const observe = moyenne(diffs);
  let plusGrandOuEgal = 0;
  for (let k = 0; k < n; k++) {
    let somme = 0;
    for (let i = 0; i < diffs.length; i++) somme += rng() < 0.5 ? diffs[i] : -diffs[i];
    if (somme / diffs.length >= observe - 1e-12) plusGrandOuEgal++;
  }
  return { n: liste.length, reel: moyenne(reels), temoin: moyenne(temoins), ecart: observe, p: (plusGrandOuEgal + 1) / (n + 1) };
}

// Statistiques du dashboard. rows : lignes de ressenti_alignement ; windows : observation_windows
// (id, session_id) ; responses : synchronicity_responses (observation_window_id, scores).
function computeRessentiStats(rows, windows, responses, quantum = ['anu', 'outshift'], opts = {}) {
  const tous = Array.isArray(rows) ? rows : [];
  const valides = tous.filter(r => quantum.includes(r.qrng_source));
  const deuxCotes = valides.filter(r => (r.ressenti_tags || []).length && (r.analyse_tags || []).length);
  const avant = deuxCotes.filter(r => r.ressenti_avant_lecture === true);
  const permut = liste => testPermutation(
    liste.map(r => ({ user: r.ressenti_tags, ai: r.analyse_tags })),
    { n: opts.permutations || 2000, rng: opts.rng || Math.random }
  );

  const declare = { oui: 0, en_partie: 0, non: 0 };
  const jaccardParDeclare = { oui: [], en_partie: [], non: [] };
  deuxCotes.forEach(r => {
    if (declare[r.alignement_declare] !== undefined) {
      declare[r.alignement_declare]++;
      jaccardParDeclare[r.alignement_declare].push(jaccard(r.ressenti_tags, r.analyse_tags));
    }
  });
  // Écart de tonalité : la personne lit-elle le tirage plus lumineux, plus sombre, ou pareil que l'analyse ?
  // Un écart « plus lumineux » chez ceux qui espéraient être rassurés évoque une lecture qui arrange.
  const ecart = { plusLumineuse: 0, plusSombre: 0, proche: 0, moyen: null };
  const ecarts = [];
  const parEspoir = {};
  ESPOIRS.forEach(e => { parEspoir[e] = { n: 0, plusLumineuse: 0, plusSombre: 0, proche: 0 }; });
  deuxCotes.forEach(r => {
    const d = valence(r.ressenti_tags) - valence(r.analyse_tags);
    ecarts.push(d);
    const cle = d > SEUIL_ECART ? 'plusLumineuse' : (d < -SEUIL_ECART ? 'plusSombre' : 'proche');
    ecart[cle]++;
    if (parEspoir[r.espoir]) { parEspoir[r.espoir].n++; parEspoir[r.espoir][cle]++; }
  });
  ecart.moyen = moyenne(ecarts);
  const lecture = { A: 0, B: 0, C: 0 };
  valides.forEach(r => { if (lecture[r.lecture_choisie] !== undefined) lecture[r.lecture_choisie]++; });

  // Lien avec l'étude des synchronicités : au moins un mot en commun, ou aucun.
  const fenetreParSession = new Map();
  (windows || []).forEach(w => { if (w.session_id) fenetreParSession.set(w.session_id, w.id); });
  const reponseParFenetre = new Map();
  (responses || []).forEach(r => { if (r.observation_window_id) reponseParFenetre.set(r.observation_window_id, r); });
  const communs = [];
  const sansCommun = [];
  deuxCotes.forEach(r => {
    const rep = reponseParFenetre.get(fenetreParSession.get(r.session_id));
    if (!rep || typeof rep.score_synchronicites !== 'number') return;
    (jaccard(r.ressenti_tags, r.analyse_tags) > 0 ? communs : sansCommun).push(rep.score_synchronicites);
  });

  return {
    totalRecus: tous.length,
    totalValides: valides.length,
    avecRessenti: valides.filter(r => (r.ressenti_tags || []).length).length,
    exclusNonQuantiques: tous.length - valides.length,
    avecDeuxCotes: deuxCotes.length,
    avantLecture: avant.length,
    aucunNeConvient: valides.filter(r => r.ressenti_aucun === true).length,
    temoinsGeneres: valides.filter(r => (r.temoin_tags || []).length).length,
    // Contrôle le plus net : même intention, vraies cartes contre cartes tirées au hasard (jamais montrées).
    temoin: testTemoin(
      valides
        .filter(r => r.temoin_cards && quantum.includes(r.temoin_cards.source))
        .map(r => ({ user: r.ressenti_tags, reel: r.analyse_tags, temoin: r.temoin_tags })),
      { n: opts.permutations || 2000, rng: opts.rng || Math.random }
    ),
    alignementTous: permut(deuxCotes),
    alignementAvantLecture: permut(avant),
    declare,
    ecartTonalite: ecart,
    ecartParEspoir: parEspoir,
    jaccardMoyenParDeclare: {
      oui: moyenne(jaccardParDeclare.oui),
      en_partie: moyenne(jaccardParDeclare.en_partie),
      non: moyenne(jaccardParDeclare.non)
    },
    lecture,
    // Personnes ayant répondu à « Laquelle vous parle le plus ? » (l'affichage seul n'est pas envoyé).
    lecturesAlternativesVues: valides.filter(r => r.alt_readings_shown === true).length,
    synchro: {
      avecMotCommun: { n: communs.length, scoreMoyen: moyenne(communs) },
      sansMotCommun: { n: sansCommun.length, scoreMoyen: moyenne(sansCommun) }
    }
  };
}

module.exports = {
  TONALITES, LIBELLES_FR, VALENCE, ESPOIRS, valence, normaliserTags, extraireTonalites, extraireLectures,
  jaccard, mulberry32, testPermutation, testTemoin, computeRessentiStats
};
