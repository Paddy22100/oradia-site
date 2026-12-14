// Règle des passerelles : deux pièces par famille, passerelle seulement si les
// deux contredisent la polarité de la carte.
const test = require('node:test');
const assert = require('node:assert');

const qrng = require('../lib/qrng.js');
let next = () => 0;
qrng.fetchQuantumNumbers = async count => ({ numbers: Array.from({ length: count }, () => next()), outcome: 'anu' });
const { drawSevenCards } = require('../lib/tore-deck.js');

test('environ une passerelle sur quatre lignes à polarité', async () => {
  next = () => Math.floor(Math.random() * 256);
  let lines = 0;
  let bridges = 0;
  for (let i = 0; i < 4000; i++) {
    const { cards } = await drawSevenCards();
    for (const card of cards) {
      if (card.family === 'memoire_cosmos' || !card.polarity) continue;
      lines++;
      if (card.bridgeCard) bridges++;
    }
  }
  assert.ok(Math.abs(bridges / lines - 0.25) < 0.02, `fréquence observée : ${bridges / lines}`);
});

test('des pièces toujours yin : passerelle sur les cartes yang uniquement', async () => {
  next = () => 0;
  const { cards } = await drawSevenCards();
  for (const card of cards) {
    if (card.family === 'memoire_cosmos') continue;
    assert.strictEqual(!!card.bridgeCard, card.polarity === 'yang', card.name);
  }
});
