// Onglet « Logistique & import » du dashboard admin.
// Ce fichier est lisible publiquement (dossier __tests__ servi comme statique) : il n'utilise donc
// que des chiffres fictifs. Les vraies données vivent dans api/admin/index.js (fonction, non servie)
// puis dans Supabase (app_settings, clé logistics_import).
//  - sanitizeLogistics : bloc <logistics-import> de api/admin/index.js
//  - logiCompute       : bloc <logistics-calc> de admin/dashboard-admin.html
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

function loadBlock(file, name, exportsList) {
  const src = fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
  const m = src.match(new RegExp(`// <${name}>([\\s\\S]*?)// </${name}>`));
  if (!m) throw new Error(`bloc ${name} introuvable dans ${file}`);
  const ctx = {};
  vm.runInNewContext(m[1] + '\n' + exportsList.map(n => `this.${n} = ${n};`).join('\n'), ctx);
  return ctx;
}
const blk = loadBlock('api/admin/index.js', 'logistics-import', ['sanitizeLogistics', 'defaultLogistics', 'LOGI_KEY']);
// Les objets créés dans le contexte vm ont d'autres prototypes : on les ramène via JSON pour deepStrictEqual.
const plain = x => JSON.parse(JSON.stringify(x));
const sanitizeLogistics = v => plain(blk.sanitizeLogistics(v));
const defaultLogistics = () => plain(blk.defaultLogistics());
const LOGI_KEY = blk.LOGI_KEY;
const { logiCompute } = loadBlock('admin/dashboard-admin.html', 'logistics-calc', ['logiCompute']);
const close = (a, b) => assert.ok(Math.abs(a - b) < 1e-6, `${a} ≠ ${b}`);

// Jeu de données fictif : 10 USD x 2 = 20 EUR par coffret ; postes de 100 (douane), 50 et 30.
const fake = () => sanitizeLogistics({
  rate: 2,
  fobUsd: { '1000': 10 },
  transport: { lines: [
    { id: 'a', label: 'A', amount: 100, status: 'confirme', customsValue: true },
    { id: 'b', label: 'B', amount: 50, status: 'confirme', customsValue: false },
    { id: 'c', label: 'C', amount: 30, status: 'confirme', customsValue: false }
  ] },
  douane: { dutyRate: null, vatRate: 20 }
});

test('sanitize : sans donnée, structure complète', () => {
  const d = sanitizeLogistics({});
  assert.strictEqual(LOGI_KEY, 'logistics_import');
  assert.deepStrictEqual(d.timeline.map(s => s.id), ['echantillon', 'production', 'depart', 'arrivee', 'douane', 'livraison']);
  assert.ok(d.transport.lines.length > 0 && d.contacts.length > 0 && d.actions.length > 0);
  assert.strictEqual(d.douane.dutyRate, null);
  assert.deepStrictEqual(Object.keys(d.fobUsd), ['1000', '2000', '3000', '5000']);
});

test('sanitize : borne et nettoie les valeurs reçues', () => {
  const d = sanitizeLogistics({
    rate: 99999,
    fobUsd: { '1000': -5, '2000': 'abc' },
    transport: { priceMode: 'nimporte', lines: [{ label: 'x'.repeat(900), amount: '12.5', status: 'bizarre', customsValue: 1 }] },
    douane: { dutyRate: 250, vatRate: 'x' },
    timeline: [{ id: 'a b!', date: '2027-02-30x', status: 'fait', dateType: 'reelle' }],
    actions: [{ label: 'ok', done: 'oui', due: '2027-01-15' }]
  });
  assert.strictEqual(d.rate, 10);
  assert.strictEqual(d.fobUsd['1000'], 0);
  assert.strictEqual(d.transport.priceMode, 'ttc');
  assert.strictEqual(d.transport.vatRate, 20);
  assert.strictEqual(d.transport.lines[0].vat, false);
  assert.strictEqual(d.transport.lines[0].label.length, 200);
  assert.strictEqual(d.transport.lines[0].amount, 12.5);
  assert.strictEqual(d.transport.lines[0].status, 'estime');
  assert.strictEqual(d.transport.lines[0].customsValue, true);
  assert.strictEqual(d.douane.dutyRate, 100);
  assert.strictEqual(d.douane.vatRate, 20);
  assert.strictEqual(d.timeline[0].id, 'ab');
  assert.strictEqual(d.timeline[0].date, '');
  assert.strictEqual(d.timeline[0].status, 'fait');
  assert.strictEqual(d.actions[0].done, true);
  assert.strictEqual(d.actions[0].due, '2027-01-15');
});

test('sanitize : une liste vidée par l\'utilisateur reste vide', () => {
  const d = sanitizeLogistics({ actions: [], contacts: [] });
  assert.deepStrictEqual(d.actions, []);
  assert.deepStrictEqual(d.contacts, []);
});

test('sanitize : idempotent', () => {
  const once = sanitizeLogistics(defaultLogistics());
  assert.deepStrictEqual(sanitizeLogistics(once), once);
});

test('calcul : droits en attente, TVA sur FOB + postes cochés « valeur en douane »', () => {
  const c = logiCompute(fake());
  close(c.fob, 20000);
  assert.strictEqual(c.transport, 180);
  close(c.customsValue, 20100);
  assert.strictEqual(c.duties, null);
  assert.strictEqual(c.incomplete, true);
  close(c.vat, 4020);
  close(c.total, 24200);
  close(c.perUnit.transport, 0.18);
  close(c.perUnit.total, 24.2);
});

test('calcul : avec un taux de droits, la TVA porte sur valeur en douane + droits', () => {
  const d = fake();
  d.douane.dutyRate = 5;
  const c = logiCompute(d);
  assert.strictEqual(c.incomplete, false);
  close(c.duties, 1005);
  close(c.vat, (20100 + 1005) * 0.2);
});

test('calcul : un taux de droits à 0 est un taux connu', () => {
  const d = fake();
  d.douane.dutyRate = 0;
  const c = logiCompute(d);
  assert.strictEqual(c.incomplete, false);
  assert.strictEqual(c.duties, 0);
});

test('calcul : cocher un poste l\'ajoute à la base, le taux de change et les statuts sont suivis', () => {
  const d = fake();
  d.transport.lines[1].customsValue = true;
  assert.strictEqual(logiCompute(d).customsValue, 20150);
  d.rate = 1;
  d.transport.lines[2].status = 'estime';
  const c = logiCompute(d);
  close(c.fob, 10000);
  assert.strictEqual(c.transportEstimated, true);
});

test('calcul : transport TTC, la TVA du transitaire s\'ajoute aux lignes cochées « TVA en sus »', () => {
  const d = fake();
  d.transport.vatRate = 20;
  d.transport.lines[1].vat = true; // poste B (50) : +10
  d.transport.lines[2].vat = true; // poste C (30) : +6
  const c = logiCompute(d);
  assert.strictEqual(c.transportHt, 180);
  close(c.transportVat, 16);
  close(c.transport, 196);
  close(c.customsValue, 20100); // la TVA du transitaire n'entre pas dans la valeur en douane
  close(c.total, 20000 + 196 + 0 + (20100 * 0.2));
  d.transport.vatRate = 0;
  close(logiCompute(d).transport, 180);
});

test('défauts : le devis du transitaire est cohérent (HT, TVA sur 4 postes, total TTC)', () => {
  const d = defaultLogistics();
  const c = logiCompute(d);
  assert.strictEqual(d.transport.lines.filter(l => l.vat).length, 4);
  assert.ok(d.transport.lines.every(l => l.status === 'estime'));
  assert.ok(Math.abs(c.transport - (c.transportHt + c.transportVat)) < 1e-9);
  assert.ok(c.transportVat > 0 && c.transport > c.transportHt);
  assert.strictEqual(d.actions.filter(a => !a.done).length >= 1, true);
});
