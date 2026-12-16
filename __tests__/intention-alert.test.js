'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { signalerIncident, TYPES } = require('../lib/intention-alert.js');

// Faux client Supabase en mémoire : api_rate_limits (compteurs) et system_logs.
function fauxSupabase() {
  const tables = { api_rate_limits: [], system_logs: [] };
  return {
    tables,
    from(nom) {
      const lignes = tables[nom];
      return {
        insert: async (row) => { lignes.push({ ...row, created_at: new Date().toISOString() }); return { error: null }; },
        select: () => {
          const filtres = [];
          const q = {
            eq: (c, v) => { filtres.push(r => r[c] === v); return q; },
            gte: (c, v) => { filtres.push(r => r[c] >= v); return q; },
            then: (ok) => ok({ count: lignes.filter(r => filtres.every(f => f(r))).length, error: null })
          };
          return q;
        },
        delete: () => ({ lt: async () => ({ error: null }) })
      };
    }
  };
}

function fauxBrevo(reponse) {
  const orig = global.fetch;
  const appels = [];
  global.fetch = async (url, opts) => {
    appels.push({ url, body: JSON.parse(opts.body) });
    if (reponse === 'reseau') throw new Error('Brevo down');
    return { ok: reponse !== 500, status: reponse === 500 ? 500 : 201 };
  };
  return { appels, restaurer: () => { global.fetch = orig; } };
}

test('panne : une ligne en erreur dans system_logs et un mail à contact@oradia.fr', async () => {
  process.env.BREVO_API_KEY = 'test';
  const sb = fauxSupabase(); const brevo = fauxBrevo(201);
  try {
    await signalerIncident({ supabase: sb, type: 'panne', raison: 'Anthropic a répondu 529' });
    assert.strictEqual(sb.tables.system_logs.length, 1);
    assert.strictEqual(sb.tables.system_logs[0].level, 'error');
    assert.strictEqual(sb.tables.system_logs[0].source, 'intention-check');
    assert.match(sb.tables.system_logs[0].message, /529/);
    assert.strictEqual(brevo.appels.length, 1);
    assert.deepStrictEqual(brevo.appels[0].body.to, [{ email: 'contact@oradia.fr' }]);
    assert.match(brevo.appels[0].body.subject, /en panne/);
    assert.match(brevo.appels[0].body.htmlContent, /INTENTION_CHECK_ENABLED/);
  } finally { brevo.restaurer(); }
});

test('anti-rafale : 20 pannes de suite => 1 log et 1 mail', async () => {
  process.env.BREVO_API_KEY = 'test';
  const sb = fauxSupabase(); const brevo = fauxBrevo(201);
  try {
    for (let i = 0; i < 20; i++) await signalerIncident({ supabase: sb, type: 'panne', raison: 'x' });
    assert.strictEqual(sb.tables.system_logs.length, 1);
    assert.strictEqual(brevo.appels.length, 1);
  } finally { brevo.restaurer(); }
});

test('les types sont indépendants : panne, injoignable et plafonds envoient chacun leur mail', async () => {
  process.env.BREVO_API_KEY = 'test';
  const sb = fauxSupabase(); const brevo = fauxBrevo(201);
  try {
    for (const t of Object.keys(TYPES)) await signalerIncident({ supabase: sb, type: t, raison: 'r' });
    assert.strictEqual(brevo.appels.length, 4);
    const niveaux = Object.fromEntries(sb.tables.system_logs.map(l => [l.details.type, l.level]));
    assert.strictEqual(niveaux.plafond_global, 'warning');
    assert.strictEqual(niveaux.plafond_ip, 'warning');
    assert.strictEqual(niveaux.injoignable, 'error');
  } finally { brevo.restaurer(); }
});

test('Brevo en panne : l\'échec du mail est inscrit dans Surveillance, aucun mail compté comme envoyé', async () => {
  process.env.BREVO_API_KEY = 'test';
  for (const mode of [500, 'reseau']) {
    const sb = fauxSupabase(); const brevo = fauxBrevo(mode);
    try {
      await signalerIncident({ supabase: sb, type: 'injoignable', raison: 'visiteur' });
      const echec = sb.tables.system_logs.find(l => /NON envoyé/.test(l.message));
      assert.ok(echec, 'ligne « mail non envoyé » attendue');
      assert.strictEqual(echec.level, 'error');
      assert.strictEqual(sb.tables.api_rate_limits.filter(r => r.bucket === 'alerte-mail-injoignable').length, 0);
    } finally { brevo.restaurer(); }
  }
});

test('Brevo revenu : le mail est retenté après 5 minutes (simulé) et part', async () => {
  process.env.BREVO_API_KEY = 'test';
  const sb = fauxSupabase();
  let brevo = fauxBrevo(500);
  try {
    await signalerIncident({ supabase: sb, type: 'panne', raison: 'a' });
    await signalerIncident({ supabase: sb, type: 'panne', raison: 'b' }); // trop tôt : pas de nouvel essai
    assert.strictEqual(brevo.appels.length, 1);
  } finally { brevo.restaurer(); }
  // on recule l'horloge de la limite d'essais de 6 minutes
  for (const r of sb.tables.api_rate_limits) if (r.bucket === 'alerte-essai-panne') r.created_at = new Date(Date.now() - 360000).toISOString();
  brevo = fauxBrevo(201);
  try {
    await signalerIncident({ supabase: sb, type: 'panne', raison: 'c' });
    assert.strictEqual(brevo.appels.length, 1);
    assert.strictEqual(sb.tables.api_rate_limits.filter(r => r.bucket === 'alerte-mail-panne').length, 1);
  } finally { brevo.restaurer(); }
});

test('type inconnu ou supabase absent : aucune exception', async () => {
  await signalerIncident({ supabase: fauxSupabase(), type: 'nimporte', raison: 'x' });
  await signalerIncident({ supabase: null, type: 'panne', raison: 'x' });
});

test('Brevo en panne + Resend configuré : le mail part par Resend et Surveillance le note', async () => {
  process.env.BREVO_API_KEY = 'test';
  process.env.RESEND_API_KEY = 'test-resend';
  const sb = fauxSupabase();
  const orig = global.fetch; const appels = [];
  global.fetch = async (url, opts) => {
    appels.push({ url, body: JSON.parse(opts.body), headers: opts.headers });
    if (String(url).includes('brevo')) return { ok: false, status: 503, text: async () => '' };
    return { ok: true, status: 200, text: async () => '' };
  };
  try {
    await signalerIncident({ supabase: sb, type: 'panne', raison: 'x' });
    assert.strictEqual(appels.length, 2);
    assert.match(appels[1].url, /api\.resend\.com/);
    assert.deepStrictEqual(appels[1].body.to, ['contact@oradia.fr']);
    assert.match(appels[1].body.html, /fournisseur de secours/);
    assert.strictEqual(sb.tables.api_rate_limits.filter(r => r.bucket === 'alerte-mail-panne').length, 1);
    assert.ok(sb.tables.system_logs.some(l => l.level === 'warning' && /Resend/.test(l.message)));
    assert.ok(!sb.tables.system_logs.some(l => /NON envoyé/.test(l.message)));
  } finally { global.fetch = orig; delete process.env.RESEND_API_KEY; }
});

test('Brevo ET Resend en panne : échec inscrit avec les deux raisons', async () => {
  process.env.BREVO_API_KEY = 'test';
  process.env.RESEND_API_KEY = 'test-resend';
  const sb = fauxSupabase();
  const orig = global.fetch;
  global.fetch = async () => ({ ok: false, status: 500, text: async () => '' });
  try {
    await signalerIncident({ supabase: sb, type: 'panne', raison: 'x' });
    const echec = sb.tables.system_logs.find(l => /NON envoyé/.test(l.message));
    assert.ok(echec);
    assert.match(echec.message, /Brevo/);
    assert.match(echec.message, /Resend/);
  } finally { global.fetch = orig; delete process.env.RESEND_API_KEY; }
});
