const test = require('node:test');
const assert = require('node:assert/strict');
const {
  TONALITES, normaliserTags, extraireTonalites, extraireLectures,
  jaccard, mulberry32, testPermutation, computeRessentiStats, valence
} = require('../lib/ressenti-stats.js');

test('normaliserTags garde les codes valides, sans doublon, 3 au maximum', () => {
  assert.deepEqual(normaliserTags(['Élan', 'doute', 'DOUTE', 'inconnu', 'joie', 'peur']), ['elan', 'doute', 'joie']);
  assert.deepEqual(normaliserTags('pas un tableau'), []);
  assert.deepEqual(normaliserTags(['colère', 'curiosité']), ['colere', 'curiosite']);
});

test('extraireTonalites retire la section finale et renvoie les codes', () => {
  const brut = '## Synthèse\nTexte.\n\n## Tonalités\nelan, doute, clarte\n';
  const r = extraireTonalites(brut);
  assert.equal(r.texte, '## Synthèse\nTexte.');
  assert.deepEqual(r.tags, ['elan', 'doute', 'clarte']);
});

test('extraireTonalites accepte la forme en une ligne et ignore les mots hors vocabulaire', () => {
  const r = extraireTonalites('Texte\n## Tonalites : Joie ; mystère ; peur');
  assert.deepEqual(r.tags, ['joie', 'peur']);
  assert.equal(r.texte, 'Texte');
});

test('extraireTonalites ne touche pas un texte sans section', () => {
  const r = extraireTonalites('## Synthèse\nRien');
  assert.equal(r.texte, '## Synthèse\nRien');
  assert.deepEqual(r.tags, []);
});

test('extraireLectures lit les lectures B et C, même sur plusieurs lignes', () => {
  const t = '## Synthèse\nX\n\n## Autres lectures possibles\nLecture B : Une autre voie,\nplus lente.\nLecture C : Un angle relationnel.\n\n## Fenêtre d\'observation\nSept jours.';
  const l = extraireLectures(t);
  assert.equal(l.length, 2);
  assert.equal(l[0].cle, 'B');
  assert.match(l[0].texte, /plus lente\.$/);
  assert.equal(l[1].cle, 'C');
  assert.equal(l[1].texte, 'Un angle relationnel.');
});

test('extraireLectures renvoie une liste vide sans section', () => {
  assert.deepEqual(extraireLectures('## Synthèse\nX'), []);
});

test('jaccard : recouvrement exact', () => {
  assert.equal(jaccard(['a', 'b'], ['a', 'b']), 1);
  assert.equal(jaccard(['a', 'b'], ['c']), 0);
  assert.equal(jaccard(['a', 'b', 'c'], ['b', 'c', 'd']), 0.5);
  assert.equal(jaccard([], []), null);
});

test('testPermutation : un alignement parfait bat nettement le hasard', () => {
  const rng = mulberry32(42);
  const paires = [];
  for (let i = 0; i < 60; i++) {
    const t = [TONALITES[i % 12], TONALITES[(i * 5 + 1) % 12]];
    paires.push({ user: t, ai: t });
  }
  const r = testPermutation(paires, { n: 500, rng });
  assert.equal(r.reel, 1);
  assert.ok(r.hasard < 0.4);
  assert.ok(r.p < 0.01);
});

test('testPermutation : des paires indépendantes ne sortent pas du hasard', () => {
  const rng = mulberry32(7);
  const tirer = () => normaliserTags(TONALITES.slice().sort(() => rng() - 0.5).slice(0, 3));
  const paires = Array.from({ length: 80 }, () => ({ user: tirer(), ai: tirer() }));
  const r = testPermutation(paires, { n: 500, rng });
  assert.ok(r.p > 0.05, 'p = ' + r.p);
});

test('testPermutation : moins de 2 paires utilisables, pas de verdict', () => {
  const r = testPermutation([{ user: ['joie'], ai: ['joie'] }], { n: 10 });
  assert.equal(r.p, null);
});

test('computeRessentiStats exclut les tirages non quantiques et relie les synchronicités', () => {
  const rows = [
    { qrng_source: 'anu', session_id: 's1', ressenti_tags: ['joie'], analyse_tags: ['joie', 'elan'], ressenti_avant_lecture: true, alignement_declare: 'oui', lecture_choisie: 'A' },
    { qrng_source: 'outshift', session_id: 's2', ressenti_tags: ['peur'], analyse_tags: ['joie'], ressenti_avant_lecture: false, alignement_declare: 'non', lecture_choisie: 'B', alt_readings_shown: true },
    { qrng_source: 'fallback', session_id: 's3', ressenti_tags: ['peur'], analyse_tags: ['peur'] }
  ];
  const windows = [{ id: 'w1', session_id: 's1' }, { id: 'w2', session_id: 's2' }];
  const responses = [
    { observation_window_id: 'w1', score_synchronicites: 8 },
    { observation_window_id: 'w2', score_synchronicites: 3 }
  ];
  const s = computeRessentiStats(rows, windows, responses, ['anu', 'outshift'], { rng: mulberry32(1), permutations: 50 });
  assert.equal(s.totalRecus, 3);
  assert.equal(s.totalValides, 2);
  assert.equal(s.exclusNonQuantiques, 1);
  assert.equal(s.avantLecture, 1);
  assert.deepEqual(s.declare, { oui: 1, en_partie: 0, non: 1 });
  assert.deepEqual(s.lecture, { A: 1, B: 1, C: 0 });
  assert.equal(s.lecturesAlternativesVues, 1);
  assert.equal(s.synchro.avecMotCommun.scoreMoyen, 8);
  assert.equal(s.synchro.sansMotCommun.scoreMoyen, 3);
});

test('computeRessentiStats supporte des listes vides', () => {
  const s = computeRessentiStats([], [], [], ['anu'], { permutations: 10 });
  assert.equal(s.totalRecus, 0);
  assert.equal(s.alignementTous.p, null);
});

test('valence : échelle de -1 (difficile) à +1 (lumineux)', () => {
  assert.equal(valence(['joie', 'elan']), 1);
  assert.equal(valence(['peur', 'doute']), -1);
  assert.equal(valence(['joie', 'peur']), 0);
  assert.equal(valence(['attente']), 0);
  assert.equal(valence([]), null);
});

test('écart de tonalité et lecture qui arrange selon l\'espoir', () => {
  const rows = [
    { qrng_source: 'anu', ressenti_tags: ['joie', 'elan'], analyse_tags: ['doute', 'tension'], espoir: 'rassurant' },
    { qrng_source: 'anu', ressenti_tags: ['peur'], analyse_tags: ['joie'], espoir: 'rassurant' },
    { qrng_source: 'anu', ressenti_tags: ['doute'], analyse_tags: ['doute'], espoir: 'aucun' }
  ];
  const s = computeRessentiStats(rows, [], [], ['anu'], { permutations: 10, rng: mulberry32(3) });
  assert.equal(s.ecartTonalite.plusLumineuse, 1);
  assert.equal(s.ecartTonalite.plusSombre, 1);
  assert.equal(s.ecartTonalite.proche, 1);
  assert.deepEqual(s.ecartParEspoir.rassurant, { n: 2, plusLumineuse: 1, plusSombre: 1, proche: 0 });
  assert.equal(s.ecartParEspoir.aucun.proche, 1);
});

test('versions anglaises : titres « Tones » et « Other possible readings », lignes « Reading B : »', () => {
  const t = '## Synthesis\nX\n\n## Other possible readings\nReading B : Perhaps the body speaks first.\nReading C : It might be that the other is waiting.\n\n## Observation Window\nSeven days.\n\n## Tones\ndoute, clarte, attente';
  const r = extraireTonalites(t);
  assert.deepEqual(r.tags, ['doute', 'clarte', 'attente']);
  assert.ok(!/Tones/.test(r.texte));
  const l = extraireLectures(r.texte);
  assert.equal(l.length, 2);
  assert.equal(l[0].cle, 'B');
  assert.match(l[1].texte, /waiting\.$/);
});
