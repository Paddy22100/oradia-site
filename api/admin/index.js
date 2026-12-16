// api/admin/index.js
// Routeur unifié pour toutes les fonctions admin
// Gère: auth, data, contacts-export, newsletter, newsletter-images, sync-brevo

const { createClient } = require('@supabase/supabase-js');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const { parse: parseCookie, serialize: serializeCookie } = require('cookie');
const xml2js = require('xml2js');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { sendBrevoEmail, sendShippingEmail, sendExportEmail, sendReadyEmail, sendRefundEmail, sendAbandonedCartEmail, shippingFromOrder } = require('../../lib/brevo-order-email.js');
const { sendToreSubscriptionEmail, sendSubscriptionEmail, sendToreCheckinReminderEmail, sendOracleGiftInviteEmail, sendRenewalReminderEmail } = require('../../lib/tore-subscription-email.js');
const { sendWaitlistConfirmationEmail } = require('../waitlist.js');
const { sendGuidanceConfirmationEmail, formatGuidanceDate } = require('../../lib/guidance-email.js');
const { sendAppBetaAccessEmail } = require('../../lib/app-beta-access-email.js');
const { sendParcoursStockAlert } = require('../../lib/parcours-stock-alert.js');
const { estimateStripeFees, getStripeFeesForPeriod, getMonthlyStripeFees, getStripeFeesDetail, ESTIMATE_RATE, ESTIMATE_FIXED_EUR } = require('../../lib/stripe-fees.js');
const { parisDate, computeUrssaf, categoryOf, EXCLUDED_CATEGORY, CATEGORY_BY_SOURCE } = require('../../lib/urssaf.js');
const { sendFactureEmail, sendDevisEmail, sendRelanceEmail, exempleFacture } = require('../../lib/facture-email.js');
const { drawSevenCards, FAMILY_LABELS } = require('../../lib/tore-deck.js');
const { resolveCardImageUrl } = require('../../lib/tore-card-images.js');
const { generateAnalysisViaClaude } = require('../../lib/tore-analysis-prompt.js');
const { generateDialogueSynthesis } = require('../../lib/dialogue-interieur-prompt.js');
const { getWeeklyAstroTheme } = require('../../lib/astro-calendar.js');
const sharp = require('sharp');

// Instagram/Facebook rejettent les images dont le ratio largeur/hauteur sort de [0.8, 1.91]
// (erreur Graph API 36003). Plutôt que de bloquer la publication, on recadre en douceur :
// fond flou (extrait de l'image elle-même) qui comble les bords, sujet original intact au
// centre, sans déformation ni recadrage du sujet. Retourne null si le ratio est déjà correct
// (aucun traitement nécessaire) ou en cas d'erreur (on republie alors l'image d'origine).
async function normalizeImageForSocial(imageUrl) {
  try {
    const resp = await fetch(imageUrl);
    if (!resp.ok) return null;
    const buf = Buffer.from(await resp.arrayBuffer());
    const meta = await sharp(buf).metadata();
    if (!meta.width || !meta.height) return null;
    const ratio = meta.width / meta.height;
    if (ratio >= 0.8 && ratio <= 1.91) {
      // Proportions déjà acceptées : seul le format compte. Instagram n'accepte que le
      // JPEG — une image WebP faisait échouer la publication (« L'ID multimédia n'est pas
      // disponible », 9007) et Make désactivait alors tout le scénario (post du 02/12/2026).
      if (meta.format === 'jpeg' && meta.width <= 1440) return null;
      return await sharp(buf)
        .resize({ width: 1440, withoutEnlargement: true })
        .flatten({ background: { r: 5, g: 15, b: 31 } })
        .jpeg({ quality: 88 })
        .toBuffer();
    }

    let targetW, targetH;
    if (ratio < 0.8) {
      targetH = meta.height;
      targetW = Math.round(targetH * 0.82);
    } else {
      targetW = meta.width;
      targetH = Math.round(targetW / 1.88);
    }

    const background = await sharp(buf)
      .resize(targetW, targetH, { fit: 'cover' })
      .blur(45)
      .modulate({ brightness: 0.55 })
      .toBuffer();

    const foreground = await sharp(buf)
      .resize(targetW, targetH, { fit: 'contain', background: { r: 0, g: 0, b: 0, alpha: 0 } })
      .toBuffer();

    return await sharp(background)
      .composite([{ input: foreground, gravity: 'center' }])
      .jpeg({ quality: 88 })
      .toBuffer();
  } catch (e) {
    console.error('[normalizeImageForSocial] erreur:', e.message);
    return null;
  }
}

// Normalise l'image si besoin et la republie dans Supabase Storage (bucket newsletter-uploads,
// déjà utilisé pour les autres images de newsletter) ; renvoie l'URL à utiliser pour la
// publication (URL republiée si recadrage effectué, sinon l'URL d'origine inchangée).
async function ensureSafeSocialImageUrl(imageUrl) {
  if (!imageUrl) return imageUrl;
  const normalized = await normalizeImageForSocial(imageUrl);
  if (!normalized) return imageUrl;
  try {
    const sb = createClient(
      process.env.SUPABASE_URL || 'https://nxzetkdozynyutlbhxdx.supabase.co',
      process.env.SUPABASE_SERVICE_ROLE_KEY
    );
    const filename = `social_${Date.now()}.jpg`;
    const { error: upErr } = await sb.storage.from('newsletter-uploads').upload(filename, normalized, { contentType: 'image/jpeg', upsert: false });
    if (upErr) throw new Error(upErr.message);
    const { data: { publicUrl } } = sb.storage.from('newsletter-uploads').getPublicUrl(filename);
    return publicUrl;
  } catch (e) {
    console.error('[ensureSafeSocialImageUrl] upload échoué, image d\'origine conservée:', e.message);
    return imageUrl;
  }
}

// Génère automatiquement une image de publication via l'API Images d'OpenAI (gpt-image-1),
// à partir du sujet/texte de la newsletter — remplace l'étape manuelle (génération via
// ChatGPT puis copier-coller de l'URL dans le champ image). Style fixe (palette bleu nuit/or,
// esthétique Oracle Oradia, jamais de texte incrusté — Facebook/Instagram le recadrent mal)
// pour rester visuellement cohérent d'une publication à l'autre. Retourne null en cas d'échec
// ou si OPENAI_API_KEY n'est pas configurée : le caller garde alors son image de repli
// habituelle plutôt que de bloquer l'envoi.
// Coût par image gpt-image-1, 1024x1024, quality "medium" — estimation, ajustable si le
// tarif OpenAI change (voir env var), pas de coût réel exposé par l'API par appel.
const OPENAI_IMAGE_COST_USD = parseFloat(process.env.OPENAI_IMAGE_COST_USD || '0.04');

async function generateSocialImage({ subject, textContent }) {
  const OPENAI_API_KEY = process.env.OPENAI_API_KEY;
  if (!OPENAI_API_KEY) return null;
  const startedAt = Date.now();
  try {
    const excerpt = String(textContent || '').replace(/\s+/g, ' ').trim().slice(0, 400);
    const prompt = [
      `Illustration symbolique et onirique pour une publication de réseau social sur l'oracle divinatoire "Oradia".`,
      `Thème du message : "${subject || ''}". Contenu : ${excerpt}`,
      `Style : peinture numérique douce et mystique, palette dominante bleu nuit profond et or,`,
      `ambiance céleste et intemporelle (étoiles, constellations, lumière dorée, cartes d'oracle, éléments ésotériques discrets).`,
      `Aucun texte, aucune lettre, aucun logo dans l'image. Composition centrée, format carré.`
    ].join(' ');

    const r = await fetch('https://api.openai.com/v1/images/generations', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${OPENAI_API_KEY}` },
      body: JSON.stringify({ model: 'gpt-image-1', prompt, size: '1024x1024', quality: 'medium', n: 1 })
    });
    if (!r.ok) {
      console.error('[generateSocialImage] OpenAI error', r.status, await r.text().catch(() => ''));
      return null;
    }
    const data = await r.json();
    const b64 = data?.data?.[0]?.b64_json;
    if (!b64) return null;

    const buf = Buffer.from(b64, 'base64');
    const sb = createClient(
      process.env.SUPABASE_URL || 'https://nxzetkdozynyutlbhxdx.supabase.co',
      process.env.SUPABASE_SERVICE_ROLE_KEY
    );
    const filename = `social_ai_${Date.now()}.png`;
    const { error: upErr } = await sb.storage.from('newsletter-uploads').upload(filename, buf, { contentType: 'image/png', upsert: false });
    if (upErr) throw new Error(upErr.message);
    const { data: { publicUrl } } = sb.storage.from('newsletter-uploads').getPublicUrl(filename);

    try {
      const { logApiUsage } = require('../../lib/api-usage-tracker.js');
      await logApiUsage({
        apiName: 'openai-images',
        modelName: 'gpt-image-1',
        costUsd: OPENAI_IMAGE_COST_USD,
        status: 'success',
        requestDurationMs: Date.now() - startedAt
      });
    } catch (_) {}

    return publicUrl;
  } catch (e) {
    console.error('[generateSocialImage] échec, image de repli conservée:', e.message);
    return null;
  }
}

// ── Illustrations des newsletters du parcours (bouton « Illustrer la newsletter ») ──
// Même moteur que les images validées (OpenAI gpt-image-1, celui de ChatGPT), au format
// panoramique et dans le style des étapes déjà validées : on transmet 2 images validées
// comme références de style (endpoint /images/edits), avec repli sur /images/generations.
const NL_ILLUS_STYLE = [
  'Cinematic painterly fantasy illustration, highly detailed, soft volumetric light.',
  'Golden hour or twilight: warm glowing gold light against a deep blue starry sky,',
  'a thin crescent moon, faint sacred-geometry circles and a vertical line of small stars or moons in the sky,',
  'luminous golden filaments, roots or threads of light, misty valleys, mountains, a winding river reflecting the light,',
  'white wildflowers and ivy in the foreground. When a person appears: a woman with dark hair in a bun,',
  'wearing a flowing cream draped dress, seen from behind or in profile, serene and introspective.',
  'Mystical, calm, hopeful mood. Wide 16:9 composition. Absolutely no text, letters, logo or watermark.'
].join(' ');
const NL_ILLUS_COST_USD = parseFloat(process.env.OPENAI_ILLUS_COST_USD || '0.08');

async function nlIllusSupabase() {
  return createClient(
    process.env.SUPABASE_URL || 'https://nxzetkdozynyutlbhxdx.supabase.co',
    process.env.SUPABASE_SERVICE_ROLE_KEY
  );
}

// Deux images d'étapes validées du parcours, au hasard, comme références de style.
async function nlIllusStyleRefs(sb, count = 2) {
  try {
    const { data } = await sb.from('newsletter_drafts').select('images, extra')
      .eq('archived', false).limit(200);
    const urls = (data || [])
      .filter(d => d.extra?.canal === 'parcours' && d.extra?.parcours_valide === true)
      .flatMap(d => (Array.isArray(d.images) ? d.images : []).map(i => i.path))
      .filter(u => typeof u === 'string' && /^https:\/\//.test(u));
    for (let i = urls.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [urls[i], urls[j]] = [urls[j], urls[i]]; }
    return urls.slice(0, count);
  } catch (_) { return []; }
}

// Scène concrète (en anglais) adaptée au texte, via Claude : ouverture = grand paysage,
// suite = détail symbolique plus intime, pour que les 2 images ne se ressemblent pas.
async function nlIllusScene({ subject, content, slot }) {
  const fallback = slot === 'suite'
    ? 'a close-up symbolic detail glowing with golden light, echoing the theme'
    : 'a wide serene landscape at golden hour echoing the theme';
  if (!process.env.ANTHROPIC_API_KEY) return fallback;
  const text = String(content || '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').slice(0, 1500);
  const kind = slot === 'suite'
    ? 'a more intimate, symbolic close or medium shot (an object, hands, a gesture, a natural element) that captures the heart of the message'
    : 'a wide establishing scene (a landscape, possibly with one figure seen from behind) that opens the theme';
  const prompt = `Newsletter Oradia (oracle de développement personnel). Sujet : ${subject}\nTexte : ${text}\n\nDescribe in ONE English sentence (max 35 words) ${kind}. Concrete visual elements only, no style words, no text in the image. Reply with the sentence only.`;
  try {
    const r = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-api-key': process.env.ANTHROPIC_API_KEY, 'anthropic-version': '2023-06-01' },
      body: JSON.stringify({ model: 'claude-haiku-4-5', max_tokens: 120, messages: [{ role: 'user', content: prompt }] }),
      signal: AbortSignal.timeout(12000)
    });
    if (!r.ok) return fallback;
    const data = await r.json();
    const out = (data.content || []).map(b => b.text || '').join('').trim().replace(/^["']|["']$/g, '');
    return out || fallback;
  } catch (_) { return fallback; }
}

async function nlIllusDownload(url) {
  const r = await fetch(url, { signal: AbortSignal.timeout(15000) });
  if (!r.ok) throw new Error(`téléchargement ${r.status}`);
  // gpt-image-1 accepte png/jpeg/webp : on normalise en PNG pour éviter toute surprise
  return await sharp(Buffer.from(await r.arrayBuffer())).png().toBuffer();
}

// Appel OpenAI : avec images de référence (edits) si fournies, sinon génération simple.
async function nlIllusOpenAI({ prompt, refBuffers }) {
  const key = process.env.OPENAI_API_KEY;
  if (!key) throw new Error('OPENAI_API_KEY non configurée');
  const common = { model: 'gpt-image-1', size: '1536x1024', quality: 'medium' };
  if (refBuffers && refBuffers.length) {
    const form = new FormData();
    form.append('model', common.model);
    form.append('prompt', prompt);
    form.append('size', common.size);
    form.append('quality', common.quality);
    refBuffers.forEach((buf, i) => form.append('image[]', new Blob([buf], { type: 'image/png' }), `ref${i}.png`));
    const r = await fetch('https://api.openai.com/v1/images/edits', {
      method: 'POST', headers: { Authorization: `Bearer ${key}` }, body: form, signal: AbortSignal.timeout(52000)
    });
    if (r.ok) {
      const b64 = (await r.json())?.data?.[0]?.b64_json;
      if (b64) return Buffer.from(b64, 'base64');
    } else {
      console.error('[nlIllus] edits', r.status, (await r.text().catch(() => '')).slice(0, 300));
    }
  }
  const r = await fetch('https://api.openai.com/v1/images/generations', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
    body: JSON.stringify({ ...common, prompt, n: 1 }),
    signal: AbortSignal.timeout(52000)
  });
  if (!r.ok) throw new Error(`OpenAI ${r.status} : ${(await r.text().catch(() => '')).slice(0, 200)}`);
  const b64 = (await r.json())?.data?.[0]?.b64_json;
  if (!b64) throw new Error('Réponse OpenAI vide');
  return Buffer.from(b64, 'base64');
}

// Enregistre l'image (WebP 1400 px, comme les images validées) dans newsletter-uploads.
async function nlIllusStore(sb, buf, label) {
  const webp = await sharp(buf).resize({ width: 1400, withoutEnlargement: true }).webp({ quality: 85 }).toBuffer();
  const filename = `${Date.now()}_ia_${String(label || 'illustration').normalize('NFD').replace(/[^a-zA-Z0-9]+/g, '_').slice(0, 40)}.webp`;
  const { error } = await sb.storage.from('newsletter-uploads').upload(filename, webp, { contentType: 'image/webp', upsert: false });
  if (error) throw new Error(error.message);
  return sb.storage.from('newsletter-uploads').getPublicUrl(filename).data.publicUrl;
}

async function nlIllusLog(startedAt, status) {
  try {
    const { logApiUsage } = require('../../lib/api-usage-tracker.js');
    await logApiUsage({ apiName: 'openai-images', modelName: 'gpt-image-1', costUsd: status === 'success' ? NL_ILLUS_COST_USD : 0,
      status, requestDurationMs: Date.now() - startedAt });
  } catch (_) {}
}

// Une illustration pour une newsletter (slot 'ouverture' ou 'suite'). Retourne l'URL publique.
async function nlIllustrate({ subject, content, slot }) {
  const startedAt = Date.now();
  const sb = await nlIllusSupabase();
  try {
    const [scene, refUrls] = await Promise.all([nlIllusScene({ subject, content, slot }), nlIllusStyleRefs(sb, 2)]);
    const refBuffers = (await Promise.all(refUrls.map(u => nlIllusDownload(u).catch(() => null)))).filter(Boolean);
    const prompt = `${refBuffers.length ? 'Create a NEW original illustration in exactly the same art style, palette and lighting as the reference images (do not copy their content). ' : ''}Scene: ${scene}. Style: ${NL_ILLUS_STYLE}`;
    const buf = await nlIllusOpenAI({ prompt, refBuffers });
    const url = await nlIllusStore(sb, buf, `${subject}_${slot}`);
    await nlIllusLog(startedAt, 'success');
    return { url, scene };
  } catch (e) {
    await nlIllusLog(startedAt, 'error');
    throw e;
  }
}

// Retouche une illustration existante selon la demande de Rudy (« plus de lune », etc.).
async function nlIllustrationEdit({ url, instruction }) {
  const startedAt = Date.now();
  const sb = await nlIllusSupabase();
  try {
    const base = await nlIllusDownload(url);
    const prompt = `Edit this illustration: ${instruction}. Keep everything else the same: same art style, palette, golden lighting and overall composition. ${NL_ILLUS_STYLE}`;
    const buf = await nlIllusOpenAI({ prompt, refBuffers: [base] });
    const out = await nlIllusStore(sb, buf, 'retouche');
    await nlIllusLog(startedAt, 'success');
    return { url: out };
  } catch (e) {
    await nlIllusLog(startedAt, 'error');
    throw e;
  }
}

// Manifest statique des illustrations du Tore (généré une fois, fichier unique et léger —
// ne pas remplacer par un fs.readdir sur /images, ça ferait bundler tout le dossier (350+ Mo)
// et dépasserait la limite de taille des fonctions Vercel.
let NL_LIBRARY_IMAGES = [];
try {
  NL_LIBRARY_IMAGES = JSON.parse(fs.readFileSync(path.join(__dirname, 'newsletter-images-manifest.json'), 'utf8'));
} catch (e) {
  console.error('Impossible de charger newsletter-images-manifest.json:', e.message);
}

// Tables exportables (récap mensuel preorders/donors/tirages)
const EXPORTABLE_TABLES = ['preorders', 'donors', 'tirages'];

// Sources de hasard considérées comme quantique vérifié (valides pour l'étude scientifique).
// Toute autre valeur (fallback crypto, unknown) est exclue des statistiques de synchronicité.
const QUANTUM_SOURCES = ['anu', 'outshift'];

// Comptes à ne jamais compter dans la comptabilité (audit/test + compte personnel du fondateur)
const ACCOUNTING_EXCLUDED_EMAILS = ['boucheron.r89@gmail.com', 'audit@oradia.fr', 'contact@oradia.fr'];

function normalizeCsvHeader(h) {
  return String(h || '').trim().toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '');
}

// Rattache une liste de {id: paymentIntentId, directRef, fee, amount} (venue d'un CSV
// Stripe ou de l'API Stripe en direct — même forme dans les deux cas) à la bonne ligne
// transactions, puis met à jour fee_amount/net_amount. Trois chemins de rattachement,
// essayés dans l'ordre :
// 1. directRef (ex: l'Invoice Stripe d'un renouvellement d'abonnement) contre
//    transactions.source_ref directement — c'est déjà la même valeur, pas de table
//    intermédiaire à consulter.
// 2. id (PaymentIntent) → preorders/donors.payment_intent_id → leur stripe_session_id,
//    qui EST transactions.source_ref pour précommande/don.
// 3. à défaut, id contre transactions.payment_intent_id directement — cas du tout
//    premier paiement d'un abonnement (Checkout Session, sans Invoice ni ligne
//    preorders/donors) : aucune table ne garde le lien session↔PaymentIntent pour
//    les abonnements, donc api/stripe-webhook.js (activateToreSubscription) enregistre
//    ce PaymentIntent directement sur la ligne transactions au moment de l'inscription.
// Partagé entre l'import CSV (stripe-payments-import) et la synchronisation live
// (stripe-fees-sync) pour ne jamais avoir deux implémentations du même rattachement.
async function matchAndApplyStripeFees(supabase, rows, ignoreFn) {
  const ids = [...new Set(rows.map(r => r.id).filter(Boolean))];
  if (rows.length === 0) return { matched: 0, updated: 0, unmatched: 0, unmatchedDetails: [], noTransactionRow: 0, noTransactionRowDetails: [], ignored: {} };
  // ignoreFn (facultatif) : pour un paiement SANS ligne de transactions, renvoie un motif (« rembourse »,
  // « exclu ») quand l'absence est normale ; il est alors compté à part au lieu d'être signalé.
  const ignored = {};

  const [{ data: preRows }, { data: donRows }] = await Promise.all([
    ids.length ? supabase.from('preorders').select('payment_intent_id, stripe_session_id').in('payment_intent_id', ids) : { data: [] },
    ids.length ? supabase.from('donors').select('payment_intent_id, stripe_session_id').in('payment_intent_id', ids) : { data: [] }
  ]);
  const sessionIdByPI = new Map();
  for (const r of preRows || []) if (r.payment_intent_id) sessionIdByPI.set(r.payment_intent_id, r.stripe_session_id);
  for (const r of donRows || []) if (r.payment_intent_id) sessionIdByPI.set(r.payment_intent_id, r.stripe_session_id);

  let updated = 0;
  // Deux façons différentes de ne rien mettre à jour, à ne pas confondre pour pouvoir
  // diagnostiquer : aucune référence exploitable trouvée du tout (ni directRef, ni
  // payment_intent_id) — le paiement Stripe n'est tout simplement pas chez nous —,
  // vs référence(s) trouvée(s) mais sans ligne transactions correspondante, auquel cas
  // il faut d'abord "Resynchroniser l'historique" pour créer la ligne.
  let unmatched = 0;
  const unmatchedDetails = [];
  let noTransactionRow = 0;
  const noTransactionRowDetails = [];
  await Promise.all(rows.map(async (r) => {
    const candidateRefs = [r.directRef, sessionIdByPI.get(r.id)].filter(Boolean);
    if (candidateRefs.length === 0 && !r.id) {
      unmatched += 1;
      if (unmatchedDetails.length < 20) unmatchedDetails.push({ paymentIntentId: r.id, amount: Number(r.amount) || 0 });
      return;
    }
    const fee = Number(r.fee) || 0;
    const amount = Number(r.amount) || 0;
    const payload = { fee_amount: fee, net_amount: amount - fee, fee_imported_at: new Date().toISOString() };
    let count = 0;
    for (const ref of candidateRefs) {
      const { error, count: c } = await supabase
        .from('transactions')
        .update(payload, { count: 'exact' })
        .eq('source_ref', ref);
      if (!error && c) { count += c; break; }
    }
    if (!count && r.id) {
      const { error, count: c } = await supabase
        .from('transactions')
        .update(payload, { count: 'exact' })
        .eq('payment_intent_id', r.id);
      if (!error && c) count += c;
    }
    const ignoreReason = !count && typeof ignoreFn === 'function' ? ignoreFn(r) : null;
    if (count) {
      updated += count;
    } else if (ignoreReason) {
      ignored[ignoreReason] = (ignored[ignoreReason] || 0) + 1;
    } else {
      noTransactionRow += 1;
      if (noTransactionRowDetails.length < 20) noTransactionRowDetails.push({ paymentIntentId: r.id, ref: candidateRefs[0] || null, amount });
    }
  }));

  return {
    matched: rows.length - unmatched,
    updated,
    unmatched, unmatchedDetails,
    noTransactionRow, noTransactionRowDetails,
    ignored
  };
}

// Mapping tolérant des en-têtes de l'export Stripe « Paiements » (Dashboard Stripe →
// Paiements → Exporter). Objectif : le frais réel par transaction (le total mensuel,
// lui, est déjà réel via l'API Stripe — voir lib/stripe-fees.js). "id" doit être le
// PaymentIntent (pi_...) : c'est la seule référence Stripe que preorders/donors
// stockent (payment_intent_id) — un Charge ID (ch_...) ne peut pas être rattaché
// sans appel API supplémentaire, volontairement hors scope de cet import CSV.
const STRIPE_PAYMENTS_CSV_HEADER_MAP = {
  'id': 'id', 'payment intent id': 'id', 'paymentintent id': 'id', 'charge id': 'id',
  'fee': 'fee', 'fees': 'fee',
  'amount': 'amount', 'converted amount': 'amount', 'montant': 'amount',
  'currency': 'currency', 'converted amount currency': 'currency', 'devise': 'currency',
  'customer email': 'email', 'email': 'email',
  'description': 'description', 'statement descriptor': 'description',
  'created (utc)': 'created', 'created date (utc)': 'created', 'created': 'created', 'date': 'created',
};

// Newsletters "Newsletter" par étiquette (type !== 'promo') mais promotionnelles par
// contenu (annonce d'abonnement, lancement d'un oracle) : le champ `type` seul ne les
// distingue donc pas d'une vraie étape du parcours. Utilisé à la fois par
// drafts-parcours (pour ne jamais les afficher dans la vue Parcours) et
// backfill-parcours-history (pour ne jamais leur attribuer un numéro d'étape) — une
// seule liste, jamais deux à tenir synchronisées.
const PARCOURS_EXCLUDED_SUBJECTS = [
  "Rudy d'ORADIA - Abonnement à l'oracle, une expérience inédite",
  "Rudy d'ORADIA - L’Oracle des Passerelles — Un Oracle Pas Comme Les Autres"
];

// Catégories de contacts newsletter (utilisées pour cibler les envois depuis le dashboard,
// sans passer par les listes Brevo). Liste indicative — des tags libres restent possibles.
const CONTACT_TAGS = [
  { value: 'general',    label: 'Liste générale',  system: true },
  { value: 'therapeute', label: 'Thérapeutes',      system: true },
  { value: 'prospect',   label: 'Prospects Oracle', system: true },
  { value: 'presse',     label: 'Presse / médias',  system: true },
  { value: 'communaute', label: 'Communauté',        system: true }
];

async function logSystemEvent(sb, { level='info', source, method, path, status_code, message, details }) {
    try {
        const supabaseLog = sb || require('@supabase/supabase-js').createClient(
            process.env.SUPABASE_URL || 'https://nxzetkdozynyutlbhxdx.supabase.co',
            process.env.SUPABASE_SERVICE_ROLE_KEY
        );
        await supabaseLog.from('system_logs').insert({ level, source, method, path, status_code, message, details: details || null });
    } catch (_) {}
}

// Synchronise un contact avec Brevo : seuls les contacts de la catégorie "general"
// sont ajoutés à la liste 5 (newsletter principale). Les autres catégories sont
// gérées uniquement depuis le dashboard (envois ciblés directs, sans liste Brevo).
// Si un contact perd la catégorie "general", il est retiré de la liste 5.
async function syncContactToBrevo(supabase, BREVO_API_KEY, contact) {
  if (!BREVO_API_KEY || !contact?.email) return;
  // Un contact désinscrit ne doit JAMAIS être (ré)ajouté à la liste 5. On le blackliste
  // et on le retire de la liste, quelle que soit sa catégorie. La désinscription locale
  // est toujours prioritaire sur la synchronisation.
  if (contact.status === 'unsubscribed') {
    try {
      await fetch(`https://api.brevo.com/v3/contacts/${encodeURIComponent(contact.email)}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', 'api-key': BREVO_API_KEY },
        body: JSON.stringify({ emailBlacklisted: true })
      });
      await fetch('https://api.brevo.com/v3/contacts/lists/5/contacts/remove', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'api-key': BREVO_API_KEY },
        body: JSON.stringify({ emails: [contact.email] })
      });
    } catch (e) { console.error('Brevo unsub-sync error for', contact.email, e.message); }
    return;
  }
  const isGeneral = (contact.tags || []).includes('general');
  try {
    if (isGeneral) {
      const r = await fetch('https://api.brevo.com/v3/contacts', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'api-key': BREVO_API_KEY },
        body: JSON.stringify({
          email: contact.email,
          listIds: [5],
          updateEnabled: true,
          attributes: { ORADIA_INSCRIPTION: contact.created_at || new Date().toISOString() }
        })
      });
      if (!r.ok && r.status !== 409) {
        console.warn('Brevo sync (add) échoué pour', contact.email, r.status);
        return;
      }
    } else {
      await fetch('https://api.brevo.com/v3/contacts/lists/5/contacts/remove', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'api-key': BREVO_API_KEY },
        body: JSON.stringify({ emails: [contact.email] })
      }).catch(() => {});
    }
    await supabase
      .from('newsletter_contacts')
      .update({ brevo_synced: true, brevo_synced_at: new Date().toISOString() })
      .eq('id', contact.id);
  } catch (e) {
    console.error('Brevo sync error for', contact.email, e.message);
  }
}

// Génère un token HMAC pour les liens de désinscription — stateless, pas de BDD nécessaire
function generateUnsubToken(email) {
  const secret = process.env.ADMIN_SESSION_SECRET || 'oradia-fallback-secret';
  return crypto.createHmac('sha256', secret).update(email.toLowerCase().trim()).digest('hex').slice(0, 32);
}

function buildUnsubUrl(email) {
  const token = generateUnsubToken(email);
  return `https://oradia.fr/unsubscribe.html?email=${encodeURIComponent(email)}&token=${token}`;
}

// Publie les posts sociaux programmés arrivés à échéance (Facebook + Instagram
// ensemble via Make.com). Utilisé par le cron quotidien ET le cron horaire.
async function sendDueSocialPosts(supabase) {
  const out = { sent: 0, failed: 0, results: [] };
  if (!(await isFeatureEnabled(supabase, 'social_scheduled_send'))) { out.skipped = 'feature_off'; return out; }
  const { data: dueSocial } = await supabase
    .from('social_posts').select('*')
    .eq('statut', 'programmé')
    .lte('scheduled_at', new Date().toISOString())
    .limit(10);
  const MAKE_WEBHOOK_URL = process.env.MAKE_SOCIAL_WEBHOOK_URL;
  for (const post of dueSocial || []) {
    // Réservation atomique avant l'envoi : cron-send-scheduled (toutes les 15 min) et
    // cron-social-due (horaire) tombent ensemble à chaque heure pile. Sans ce verrou, les
    // deux lisaient le même post « programmé » et l'envoyaient chacun à Make : double
    // publication sur les réseaux (newsletter du 04/11/2026). Seul l'appel qui fait passer
    // la ligne de « programmé » à « en_cours » la publie ; l'autre la saute.
    const { data: claimed, error: claimError } = await supabase
      .from('social_posts')
      .update({ statut: 'en_cours' })
      .eq('id', post.id)
      .eq('statut', 'programmé')
      .select('id');
    if (claimError) { console.error('[social] réservation impossible', post.id, claimError.message); continue; }
    if (!claimed || claimed.length === 0) continue; // déjà pris par l'autre cron
    try {
      if (!MAKE_WEBHOOK_URL) throw new Error('MAKE_SOCIAL_WEBHOOK_URL manquant');
      // post.networks : absent tant que la migration social-posts-networks n'est pas
      // passée, ou sur une ligne créée avant elle — les 3 réseaux restent alors activés,
      // comportement historique inchangé.
      const netw = { facebook: true, instagram: true, linkedin: true, ...(post.networks || {}) };
      // Filet : un post programmé avant la conversion systématique peut encore porter une
      // image WebP, refusée par Instagram → conversion JPEG au moment de l'envoi.
      if (post.image_url && !/\.jpe?g(\?|$)/i.test(post.image_url)) {
        post.image_url = await ensureSafeSocialImageUrl(post.image_url);
        await supabase.from('social_posts').update({ image_url: post.image_url }).eq('id', post.id);
      }
      const makeRes = await fetch(MAKE_WEBHOOK_URL, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          subject: post.subject, facebook_text: post.facebook_text, instagram_text: post.instagram_text, linkedin_text: post.linkedin_text, image_url: post.image_url, schedule_at: null, sent_at: new Date().toISOString(),
          networks: netw, send_facebook: netw.facebook, send_instagram: netw.instagram, send_linkedin: netw.linkedin
        })
      });
      if (!makeRes.ok) throw new Error(`Make.com ${makeRes.status}`);
      await supabase.from('social_posts').update({ statut: 'envoyé', sent_at: new Date().toISOString() }).eq('id', post.id);
      out.sent++; out.results.push({ id: post.id, ok: true });
    } catch (e) {
      await supabase.from('social_posts').update({ statut: 'échec', error_message: e.message }).eq('id', post.id);
      out.failed++; out.results.push({ id: post.id, ok: false, error: e.message });
    }
  }
  return out;
}

// Réconciliation Stripe → Supabase + rappel de renouvellement.
// Filet de sécurité : lit la vérité côté Stripe (fin de période + statut) et l'aligne
// dans tore_subscriptions, même si un événement webhook a été manqué. Envoie un rappel
// doux quelques jours avant l'échéance (une seule fois par cycle de facturation).
async function reconcileStripeSubscriptions(supabase) {
  const out = { checked: 0, updated: 0, reminders: 0, errors: [] };
  if (!process.env.STRIPE_SECRET_KEY) { out.errors.push('STRIPE_SECRET_KEY manquante'); return out; }
  let stripe;
  try { stripe = require('stripe')(process.env.STRIPE_SECRET_KEY); }
  catch (e) { out.errors.push('stripe init: ' + e.message); return out; }

  const REMINDER_DAYS = 3;
  // Essai gratuit : rappel au moins 7 jours avant la fin (engagement des CGV, section Abonnement au Tore).
  // Fenêtre de 8 jours : le contrôle étant quotidien, le mail part entre J-8 et J-7.
  const TRIAL_REMINDER_DAYS = 8;
  const now = Date.now();

  // Parcours de tous les abonnements Stripe (client étendu pour récupérer l'email)
  const subs = [];
  try {
    let startingAfter;
    while (true) {
      const page = await stripe.subscriptions.list({
        status: 'all', limit: 100, expand: ['data.customer'],
        ...(startingAfter ? { starting_after: startingAfter } : {})
      });
      subs.push(...page.data);
      if (!page.has_more || page.data.length === 0) break;
      startingAfter = page.data[page.data.length - 1].id;
    }
  } catch (e) { out.errors.push('list subs: ' + e.message); return out; }

  for (const sub of subs) {
    out.checked++;
    try {
      const customerId = (typeof sub.customer === 'object' ? sub.customer?.id : sub.customer) || null;
      const email = (typeof sub.customer === 'object' ? sub.customer?.email : null) || null;
      // Fin de période : racine (ancien format) ou items (API Stripe récente)
      const periodEndUnix = sub.current_period_end || sub.items?.data?.[0]?.current_period_end || null;
      const expiresAt = periodEndUnix ? new Date(periodEndUnix * 1000) : null;
      const st = sub.status;
      const mappedStatus = (st === 'active' || st === 'trialing') ? 'active'
        : (st === 'past_due' || st === 'unpaid') ? 'payment_failed'
        : (st === 'canceled') ? 'cancelled'
        : null; // incomplete / paused : on ne touche pas
      if (!mappedStatus) continue;

      // Retrouver la ligne : sub id, puis customer id, puis email
      const trySelect = async (col, val) => {
        if (!val) return null;
        const { data } = await supabase.from('tore_subscriptions')
          .select('id, email, is_free, expires_at, lang').eq(col, val).limit(1);
        return Array.isArray(data) && data[0] ? data[0] : null;
      };
      const row = await trySelect('stripe_subscription_id', sub.id)
        || await trySelect('stripe_customer_id', customerId)
        || await trySelect('email', email);
      if (!row) continue;

      const currentExp = row.expires_at ? new Date(row.expires_at).getTime() : null;
      // Résiliation programmée (portail Stripe ou espace membre) : reflétée pour l'affichage
      // de l'interrupteur « renouvellement automatique » de l'espace membre.
      await supabase.from('tore_subscriptions')
        .update({ cancel_at_period_end: !!sub.cancel_at_period_end }).eq('id', row.id)
        .then(({ error }) => { if (error) console.warn('[reconcile] cancel_at_period_end:', error.message); });

      if (expiresAt && currentExp !== expiresAt.getTime()) {
        await supabase.from('tore_subscriptions').update({
          status: mappedStatus,
          expires_at: expiresAt.toISOString(),
          stripe_subscription_id: sub.id,
          stripe_customer_id: customerId,
          updated_at: new Date().toISOString()
        }).eq('id', row.id);
        out.updated++;
      }

      // Rappel de renouvellement (une fois par cycle). Isolé dans un try : si la colonne
      // renewal_reminder_for n'existe pas encore (migration non lancée), on saute sans casser.
      if (mappedStatus === 'active' && !row.is_free && expiresAt && email && !sub.cancel_at_period_end) {
        const daysLeft = (expiresAt.getTime() - now) / 86400000;
        if (daysLeft > 0 && daysLeft <= (st === 'trialing' ? TRIAL_REMINDER_DAYS : REMINDER_DAYS)) {
          try {
            const { data: rr } = await supabase.from('tore_subscriptions')
              .select('renewal_reminder_for').eq('id', row.id).single();
            const already = rr?.renewal_reminder_for
              && Math.abs(new Date(rr.renewal_reminder_for).getTime() - expiresAt.getTime()) < 86400000;
            if (!already) {
              const ok = await sendRenewalReminderEmail(email, expiresAt, { trial: st === 'trialing', lang: row.lang });
              if (ok) {
                await supabase.from('tore_subscriptions')
                  .update({ renewal_reminder_for: expiresAt.toISOString() }).eq('id', row.id);
                out.reminders++;
              }
            }
          } catch (colErr) { /* colonne absente : rappels inactifs jusqu'à migration */ }
        }
      }
    } catch (e) { out.errors.push((sub.id || '?') + ': ' + e.message); }
  }
  return out;
}

// Cherche un utilisateur Supabase Auth par email (l'API Admin n'a pas de lookup direct
// par email, seulement par id — on parcourt donc les pages de listUsers). Même approche
// que la branche "email non confirmé" de handleLogin (api/auth/index.js).
async function findAuthUserByEmail(supabase, email) {
  for (let page = 1; page <= 20; page++) {
    const { data, error } = await supabase.auth.admin.listUsers({ page, perPage: 200 });
    if (error || !data?.users?.length) return null;
    const found = data.users.find(u => u.email === email);
    if (found) return found;
    if (data.users.length < 200) return null; // dernière page
  }
  return null;
}

// Envoie le mail de check-in "vous n'avez pas fait de tirage" pour UN abonné Tore.
// Réutilisé par le cron quotidien (nouveaux abonnés à J+7), par le renvoi manuel
// depuis l'onglet Abonnements et par le bouton de test de l'onglet Mails.
// force=true : ignore les gardes-fous "déjà envoyé" / "a bien fait un tirage" — utilisé
// pour un renvoi manuel volontaire (ex: Rudy soupçonne un problème malgré tout).
async function sendToreCheckinForSubscription(supabase, subscriptionId, { force = false } = {}) {
  const { data: sub, error: fetchErr } = await supabase
    .from('tore_subscriptions')
    .select('id, email, full_name, plan, created_at, must_change_password, checkin_email_sent_at, status, lang')
    .eq('id', subscriptionId)
    .single();
  if (fetchErr || !sub?.email) return { sent: false, reason: 'not_found' };

  if (!force && sub.checkin_email_sent_at) return { sent: false, reason: 'already_sent' };

  let hasDraw = false;
  try {
    const { data: tirages } = await supabase.rpc('admin_get_tirages_by_email', { p_email: sub.email });
    if (Array.isArray(tirages) && sub.created_at) {
      hasDraw = tirages.some(t => t.created_at && new Date(t.created_at) > new Date(sub.created_at));
    }
  } catch (e) { console.error('[checkin] tirages lookup error:', e.message); }

  if (hasDraw && !force) {
    // Pas de souci détecté : on marque quand même comme "traité" pour ne pas
    // réévaluer cet abonné chaque jour indéfiniment.
    await supabase.from('tore_subscriptions').update({ checkin_email_sent_at: new Date().toISOString() }).eq('id', sub.id)
      .then(({ error }) => { if (error) console.error('[checkin] marquage has_draw échoué (migration appliquée ?):', error.message); });
    return { sent: false, reason: 'has_draw' };
  }

  // Mot de passe provisoire toujours pas changé : on en régénère un nouveau (l'ancien
  // n'a jamais été stocké en clair côté serveur) pour pouvoir le rappeler dans l'email.
  // must_change_password === false est le SEUL cas où on sait avec certitude que l'abonné
  // a déjà défini son propre mot de passe — true ou NULL (compte créé avant ce suivi,
  // typiquement les abonnés les plus à risque) sont traités de la même façon : mieux vaut
  // fournir un accès qui marche à quelqu'un qui n'en avait pas besoin que l'inverse.
  let tempPassword = null;
  if (sub.must_change_password !== false) {
    const authUser = await findAuthUserByEmail(supabase, sub.email);
    if (authUser) {
      tempPassword = crypto.randomBytes(8).toString('hex');
      const { error: updErr } = await supabase.auth.admin.updateUserById(authUser.id, {
        password: tempPassword,
        user_metadata: { ...authUser.user_metadata, must_change_password: true }
      });
      if (updErr) {
        console.error('[checkin] régénération mot de passe échouée:', updErr.message);
        tempPassword = null;
      }
    }
  }

  const emailSent = await sendToreCheckinReminderEmail({
    toEmail: sub.email,
    toName: sub.full_name || '',
    tempPassword,
    lang: sub.lang
  });

  // Si un nouveau mot de passe provisoire a été émis, synchroniser l'indicateur
  // dashboard (sinon il restait bloqué à son ancienne valeur — true ou NULL — alors
  // que le compte Auth, lui, était bien à jour : le badge/l'alerte mentaient).
  const updatePayload = { checkin_email_sent_at: new Date().toISOString() };
  if (tempPassword) updatePayload.must_change_password = true;

  const { error: markErr } = await supabase
    .from('tore_subscriptions')
    .update(updatePayload)
    .eq('id', sub.id);
  if (markErr) console.error('[checkin] marquage checkin_email_sent_at échoué (migration appliquée ?):', markErr.message);

  return { sent: emailSent, reason: emailSent ? 'ok' : 'brevo_error', hadTempPassword: !!tempPassword };
}

// Cron quotidien : trouve les abonnés Tore payants actifs depuis 7 jours ou plus, jamais
// notifiés (checkin_email_sent_at IS NULL), et déclenche sendToreCheckinForSubscription
// pour chacun. Dégrade proprement si la migration must_change_password/checkin_email_sent_at
// n'a pas encore été appliquée (colonne absente → erreur récupérée, cron marqué en échec
// mais sans planter le reste des tâches quotidiennes).
async function sendToreCheckinReminders(supabase) {
  const out = { checked: 0, sent: 0, skipped_has_draw: 0, already_sent: 0, errors: [] };
  const sevenDaysAgo = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString();

  const { data: rows, error } = await supabase
    .from('tore_subscriptions')
    .select('id')
    .eq('status', 'active')
    .not('stripe_subscription_id', 'is', null)
    .is('checkin_email_sent_at', null)
    .lte('created_at', sevenDaysAgo)
    .limit(200);

  if (error) {
    out.errors.push('select: ' + error.message + ' (migration supabase-migration-tore-checkin.sql appliquée ?)');
    return out;
  }

  for (const row of rows || []) {
    out.checked++;
    try {
      const r = await sendToreCheckinForSubscription(supabase, row.id);
      if (r.sent) out.sent++;
      else if (r.reason === 'has_draw') out.skipped_has_draw++;
      else if (r.reason === 'already_sent') out.already_sent++;
      else if (r.reason !== 'ok') out.errors.push(`${row.id}: ${r.reason}`);
    } catch (e) { out.errors.push(`${row.id}: ${e.message}`); }
  }
  return out;
}

// Scoring d'engagement des contacts newsletter, à partir des statistiques Brevo
// (ouvertures/clics) déjà suivies par Brevo lui-même — pas besoin de tracker nos
// propres pixels d'ouverture. Un contact franchissant le seuil est tagué "chaud"
// (colonne newsletter_contacts.tags, voir supabase-migration-contact-tags.sql) :
// visible et filtrable depuis l'onglet Contacts > Inscrits Newsletter du dashboard.
// Décision explicite : ne déclenche AUCUN envoi automatique de l'offre de guidance,
// seulement un récapitulatif hebdomadaire envoyé à ADMIN_EMAIL pour une approche
// manuelle, contact par contact — le scoring commercial reste piloté par un humain.
async function scoreNewsletterEngagement(supabase) {
  const out = { checked: 0, newlyHot: [], noLongerHot: [], errors: [] };
  const BREVO_API_KEY = process.env.BREVO_API_KEY;
  if (!BREVO_API_KEY) { out.errors.push('BREVO_API_KEY manquant'); return out; }

  const { data: contacts, error } = await supabase
    .from('newsletter_contacts')
    .select('id, email, tags')
    .eq('status', 'active')
    .limit(500);
  if (error) { out.errors.push('select: ' + error.message); return out; }

  const batchSize = 10;
  const list = contacts || [];
  for (let i = 0; i < list.length; i += batchSize) {
    const batch = list.slice(i, i + batchSize);
    await Promise.all(batch.map(async (contact) => {
      out.checked++;
      try {
        const r = await fetch(`https://api.brevo.com/v3/contacts/${encodeURIComponent(contact.email)}`, {
          headers: { 'api-key': BREVO_API_KEY }
        });
        if (!r.ok) return;
        const data = await r.json();
        const stats = data.statistics || {};
        // La forme exacte (tableau détaillé par campagne vs simple compteur) a varié
        // selon les versions de l'API Brevo : on gère les deux plutôt que de supposer.
        const opensCount  = Array.isArray(stats.opened)  ? stats.opened.length  : (typeof stats.opened  === 'number' ? stats.opened  : 0);
        const clicksCount = Array.isArray(stats.clicked) ? stats.clicked.length : (typeof stats.clicked === 'number' ? stats.clicked : 0);

        const alreadyHot = (contact.tags || []).includes('chaud');
        // Seuil resserré après un premier essai en prod : >=3 ouvertures OU >=1 clic
        // taguait 39 des 74 contacts actifs (53%) — beaucoup trop large pour prioriser
        // qui approcher. Exige maintenant un engagement plus soutenu ET pas juste
        // sporadique.
        const isHot = opensCount >= 6 && clicksCount >= 1;

        if (isHot && !alreadyHot) {
          const newTags = [...new Set([...(contact.tags || []), 'chaud'])];
          await supabase.from('newsletter_contacts').update({ tags: newTags }).eq('id', contact.id);
          out.newlyHot.push({ email: contact.email, opens: opensCount, clicks: clicksCount });
        } else if (!isHot && alreadyHot) {
          // Le tag reflète l'engagement courant, pas un cumul historique : un contact
          // qui ne correspond plus au seuil (ancien seuil trop large, ou engagement
          // retombé) est retiré plutôt que de rester "chaud" indéfiniment.
          const newTags = (contact.tags || []).filter(t => t !== 'chaud');
          await supabase.from('newsletter_contacts').update({ tags: newTags }).eq('id', contact.id);
          out.noLongerHot.push({ email: contact.email, opens: opensCount, clicks: clicksCount });
        }
      } catch (e) {
        out.errors.push(`${contact.email}: ${e.message}`);
      }
    }));
  }
  return out;
}

function buildNewsletterScoringRecapHtml(newlyHot) {
  const rows = newlyHot.map(c => `
    <tr>
      <td style="padding:8px 14px;border-bottom:1px solid #eee;">${c.email}</td>
      <td style="padding:8px 14px;border-bottom:1px solid #eee;text-align:center;">${c.opens}</td>
      <td style="padding:8px 14px;border-bottom:1px solid #eee;text-align:center;">${c.clicks}</td>
    </tr>`).join('');

  return `<div style="font-family:Arial,sans-serif;max-width:600px;margin:0 auto;">
    <h2 style="color:#0a192f;">🔥 ${newlyHot.length} nouveau${newlyHot.length > 1 ? 'x' : ''} contact${newlyHot.length > 1 ? 's' : ''} "chaud${newlyHot.length > 1 ? 's' : ''}" cette semaine</h2>
    <p style="color:#555;">Engagement newsletter au-dessus du seuil (≥3 ouvertures ou ≥1 clic). Aucun email n'a été envoyé automatiquement, c'est un signal pour toi.</p>
    <table style="width:100%;border-collapse:collapse;">
      <tr style="background:#f5f5f5;"><th style="padding:8px 14px;text-align:left;">Email</th><th style="padding:8px 14px;">Ouvertures</th><th style="padding:8px 14px;">Clics</th></tr>
      ${rows}
    </table>
    <p style="color:#999;font-size:12px;margin-top:20px;">Tag "chaud" posé automatiquement — visible dans Contacts &gt; Inscrits Newsletter.</p>
  </div>`;
}

// Convertit un tableau d'objets en CSV (échappement basique des guillemets/virgules)
function rowsToCsv(rows) {
  if (!rows || rows.length === 0) return '';
  // "sep=," indique le séparateur à Excel (sinon, en français, il attend
  // des points-virgules et affiche tout dans une seule colonne)
  const columns = Object.keys(rows[0]);
  const escape = (v) => {
    if (v === null || v === undefined) return '';
    const s = typeof v === 'object' ? JSON.stringify(v) : String(v);
    if (/[",\n]/.test(s)) return '"' + s.replace(/"/g, '""') + '"';
    return s;
  };
  const lines = ['sep=,', columns.join(',')];
  for (const row of rows) {
    lines.push(columns.map(c => escape(row[c])).join(','));
  }
  // BOM UTF-8 pour qu'Excel affiche correctement les accents
  return '﻿' + lines.join('\r\n');
}

// Récupère toutes les lignes d'une table (pagination Supabase par lots de 1000)
async function fetchAllRows(supabase, table) {
  const rows = [];
  let from = 0;
  const pageSize = 1000;
  while (true) {
    const { data, error } = await supabase
      .from(table)
      .select('*')
      .range(from, from + pageSize - 1);
    if (error) throw error;
    if (!data || data.length === 0) break;
    rows.push(...data);
    if (data.length < pageSize) break;
    from += pageSize;
  }
  return rows;
}

// Configuration Mondial Relay
const MONDIAL_RELAY_API1_URL =
  process.env.MONDIAL_RELAY_API1_URL || 'https://api.mondialrelay.com/Web_Services.asmx';
const MONDIAL_RELAY_ENSEIGNE = process.env.MONDIAL_RELAY_ENSEIGNE;
const MONDIAL_RELAY_PRIVATE_KEY = process.env.MONDIAL_RELAY_PRIVATE_KEY;

// ============ CORS ============
// Origines autorisées (dev + prod)
const allowedOrigins = [
  'https://oradia.fr',
  'https://oradia-site.vercel.app',
  'https://www.oradia.fr',
  process.env.FRONTEND_URL,
].filter(Boolean);

function setCORS(res, req) {
  const origin = req?.headers?.origin;
  if (origin && allowedOrigins.includes(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
  } else {
    res.setHeader('Access-Control-Allow-Origin', 'https://oradia.fr');
  }
  res.setHeader('Access-Control-Allow-Credentials', 'true');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
  res.setHeader('Pragma', 'no-cache');
}

function parseBody(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', chunk => data += chunk);
    req.on('end', () => {
      try {
        resolve(data ? JSON.parse(data) : {});
      } catch {
        resolve({});
      }
    });
    req.on('error', reject);
  });
}

function verifyAdminAuth(req) {
  // Essayer d'abord le cookie httpOnly, puis le header Authorization
  const cookies = parseCookie(req.headers.cookie || '');
  let token = cookies.oradia_admin_session;

  if (!token) {
    const authHeader = req.headers.authorization || '';
    if (authHeader.startsWith('Bearer ')) {
      token = authHeader.slice(7);
    }
  }

  if (!token) { const e = new Error('Session non trouvée'); e.statusCode = 401; throw e; }

  let decoded;
  try {
    decoded = jwt.verify(token, process.env.ADMIN_SESSION_SECRET);
  } catch (err) {
    const e = new Error('Session expirée, merci de vous reconnecter');
    e.statusCode = 401;
    throw e;
  }

  if (decoded.type !== 'admin') { const e = new Error('Type de session invalide'); e.statusCode = 401; throw e; }
  const sessionAge = Math.floor((Date.now() - decoded.loginTime) / 1000 / 60);
  if (sessionAge > 120) { const e = new Error('Session expirée'); e.statusCode = 401; throw e; }
  return decoded;
}

// ── Logistique & import : valeurs par défaut et validation ──
// Volontairement ICI (code d'une fonction serverless, jamais servi au public) et non dans lib/ ou
// __tests__/, qui sont des fichiers statiques lisibles par tous : ces données sont confidentielles.
// Le test __tests__/logistics-import.test.js charge ce bloc entre les marqueurs ci-dessous.
// <logistics-import>
const LOGI_KEY = 'logistics_import';

const LOGI_STATUS_AMOUNT = ['confirme', 'estime'];
const LOGI_STATUS_STEP = ['a_venir', 'en_cours', 'fait'];
const LOGI_DATE_TYPES = ['prevue', 'reelle'];
const LOGI_PRICE_MODES = ['a_confirmer', 'ht', 'ttc'];
const LOGI_QTYS = ['1000', '2000', '3000', '5000'];

function defaultLogistics() {
  return {
    rate: 0.8627,
    rateNote: 'Taux USD → EUR du dashboard (fin août 2026) : à actualiser avant de se fier aux totaux en euros.',
    fobUsd: { '1000': 8.65, '2000': 7.00, '3000': 6.44, '5000': 6.04 },
    fobStatus: 'confirme',
    fabricant: [
      { k: 'Société', v: 'Jiaxing Whatz Games Co., Ltd' },
      { k: 'Adresse', v: 'No 1010 Kanghe Road, Jiaxing City, Zhejiang Province, 314000, Chine' },
      { k: 'Contact', v: 'Yolanda' },
      { k: 'Devis', v: 'Du 30/11/2026, réf. « Oradia 11-30-26 DN 04 », valable 6 mois' },
      { k: 'Incoterm', v: 'FOB Shanghai (prix par coffret dans la carte Coûts)' },
      { k: 'Outillage du jeton', v: '150 USD, payé à 100 % avant le lancement' },
      { k: 'Paiement production', v: '30 % d\'acompte à la commande, 70 % avant libération des documents (telex release)' },
      { k: 'Délai de production', v: '45 à 55 jours après validation du BAT couleur physique et de l\'échantillon blanc' },
      { k: 'Mention d\'âge', v: 'Le jeu doit porter la mention d\'âge adaptée (14+ en UE), sinon la douane peut demander un rapport de test en laboratoire (non inclus dans le devis)' }
    ],
    colisage: [
      { k: 'Coffret', v: '223 × 161,5 × 61 mm (64 cartes 80 × 120 mm, livret A5 de 200 p., jeton zamak Ø 30 mm, cale EVA bleu + velours bleu foncé n°24, pochette coton)' },
      { k: 'Conditionnement', v: '1 000 coffrets filmés, 6 par carton : 167 cartons (166 × 6 + 1 × 4)' },
      { k: 'Carton', v: '38,4 × 24 × 19 cm, 6,09 kg brut' },
      { k: 'Total en cartons', v: '1 015 kg brut, 960 kg net, 2,92 m³' },
      { k: 'Palettisé', v: '2 palettes bois 120 × 100 cm' },
      { k: 'Palette 1', v: '96 cartons, hauteur 167 cm, 605 kg' },
      { k: 'Palette 2', v: '70 cartons (+ 1 carton de 4), hauteur 129 cm, environ 450 kg' },
      { k: 'Total palettisé', v: '1 055 kg brut, 3,55 m³' },
      { k: 'Pays d\'origine', v: 'Chine' },
      { k: 'Référence', v: 'Packing list Whatz du 03/12/2026, facture W1-BP202600918' }
    ],
    transport: {
      priceMode: 'ttc',
      vatRate: 20,
      kv: [
        { k: 'Transitaire', v: 'Cargo Logistic (CLL), Dinan' },
        { k: 'Devis reçu le', v: '14/12/2026 : groupage maritime (LCL) FOB Shanghai → Le Havre → livraison à Trévron (22100)' },
        { k: 'Validité du devis', v: 'Jusqu\'au 31/12/2026, actualisé à l\'expédition (montants estimés). Réponse de Gaël du 16/12/2026.' },
        { k: 'Livraison', v: 'Camion avec hayon, confirmé le 16/12/2026' },
        { k: 'TVA du transitaire', v: '20 % en sus sur handling, dédouanement, taxe TID et livraison (126 €). Fret et frais au Havre : net/net, sans TVA.' },
        { k: 'Avance des droits et TVA', v: 'CLL avancera les droits de douane et la TVA à l\'import, puis les refacturera (crédit d\'enlèvement : 20 €).' },
        { k: 'Temps de transit', v: '34 à 35 jours. Départs indicatifs : 19/12/2026, 26/12/2026, 02/01/2027, 09/01/2027. Départ réel prévu au printemps 2027.' }
      ],
      lines: [
        { id: 'fret', label: 'Fret maritime LCL Shanghai → Le Havre (net/net)', amount: 378, status: 'estime', customsValue: true, vat: false },
        { id: 'handling', label: 'Handling', amount: 90, status: 'estime', customsValue: false, vat: true },
        { id: 'arrivee', label: 'Frais à l\'arrivée au Havre (THC, ISPS, documentation, handling) (net/net)', amount: 221, status: 'estime', customsValue: false, vat: false },
        { id: 'dedouanement', label: 'Dédouanement import au Havre', amount: 150, status: 'estime', customsValue: false, vat: true },
        { id: 'tid', label: 'Taxe TID', amount: 25, status: 'estime', customsValue: false, vat: true },
        { id: 'livraison', label: 'Livraison Le Havre → Trévron (22100), camion avec hayon', amount: 365, status: 'estime', customsValue: false, vat: true },
        { id: 'credit', label: 'Crédit d\'enlèvement (avance des droits et taxes par CLL)', amount: 20, status: 'estime', customsValue: false, vat: false }
      ]
    },
    douane: {
      dutyRate: null,
      nomenclature: '',
      vatRate: 20,
      eori: '',
      note: 'Taux et code de nomenclature en attente : courriel envoyé à Infos Douane Service le 16/12/2026. TVA à l\'import non récupérable (franchise de TVA).',
      eoriNote: 'À demander (tâche prévue le 15/01/2027) : douane.gouv.fr > SOPRANO > Import & Export > EORI SIREN.'
    },
    timeline: [
      { id: 'echantillon', label: 'Échantillon', date: '', dateType: 'prevue', status: 'a_venir', note: '' },
      { id: 'production', label: 'Production', date: '', dateType: 'prevue', status: 'a_venir', note: '45 à 55 jours après validation du BAT couleur physique et de l\'échantillon blanc' },
      { id: 'depart', label: 'Départ Shanghai', date: '', dateType: 'prevue', status: 'a_venir', note: 'Départ réel prévu au printemps 2027' },
      { id: 'arrivee', label: 'Arrivée Le Havre', date: '', dateType: 'prevue', status: 'a_venir', note: 'Transit de 34 à 35 jours' },
      { id: 'douane', label: 'Dédouanement', date: '', dateType: 'prevue', status: 'a_venir', note: '' },
      { id: 'livraison', label: 'Livraison Trévron', date: '', dateType: 'prevue', status: 'a_venir', note: 'Décharger 2 palettes (605 kg et environ 450 kg)' }
    ],
    contacts: [
      { id: 'whatz', name: 'Yolanda', org: 'Jiaxing Whatz Games Co., Ltd', role: 'Fabricant', email: '', tel: '', url: '', note: 'No 1010 Kanghe Road, Jiaxing City, Zhejiang, 314000, Chine' },
      { id: 'cll', name: 'Gaël Devin', org: 'Cargo Logistic (CLL), Dinan', role: 'Inside & Outside Sales, Pricing, Agent Network Coordinator', email: 'gdevin@cll.fr', tel: '07 64 88 51 77', url: 'https://www.cargologistic.fr/', note: '' },
      { id: 'douane', name: 'Infos Douane Service', org: 'Douane', role: 'Code de nomenclature, droits, TVA', email: 'ids@douane.finances.gouv.fr', tel: '0 800 94 40 40', url: '', note: '' }
    ],
    actions: [
      { id: 'a-gael', label: 'Réponse de Gaël (Cargo Logistic)', note: 'Questions du 16/12/2026 résolues le même jour : hayon confirmé, devis valable jusqu\'au 31/12/2026 puis actualisé à l\'expédition, TVA 20 % en sus sur handling, dédouanement, TID et livraison, fret et frais au Havre net/net.', due: '', done: true },
      { id: 'a-gael-tva', label: 'TVA sur le crédit d\'enlèvement (20 €) : question à Gaël', note: 'Pas encore tranché : compté sans TVA pour l\'instant (total transport 1 375 € TTC).', due: '', done: false },
      { id: 'a-douane', label: 'Réponse d\'Infos Douane Service', note: 'Envoyé le 16/12/2026 : code de nomenclature, taux de droits, base de la TVA, normes éventuelles.', due: '', done: false },
      { id: 'a-whatz', label: 'Confirmation finale du colisage et des dimensions du coffret par Whatz (Yolanda)', note: '', due: '', done: false },
      { id: 'a-age', label: 'Vérifier la mention d\'âge (14+ en UE) sur le jeu', note: 'Sinon la douane peut demander un rapport de test en laboratoire.', due: '', done: false },
      { id: 'a-eori', label: 'Demander le numéro EORI', note: 'douane.gouv.fr > SOPRANO > Import & Export > EORI SIREN', due: '2027-01-15', done: false },
      { id: 'a-decharge', label: 'Prévoir le déchargement de 2 palettes à Trévron', note: '605 kg et environ 450 kg : transpalette ou déchargement à la main.', due: '', done: false }
    ]
  };
}

const logiStr = (v, max = 500) => String(v == null ? '' : v).slice(0, max);

function logiNum(v, fallback = null) {
  if (v === '' || v == null) return fallback;
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

const logiOneOf = (v, list, fallback) => (list.includes(v) ? v : fallback);
const logiYmd = (v) => (/^\d{4}-\d{2}-\d{2}$/.test(String(v || '')) ? String(v) : '');

function logiCleanId(v, i, prefix) {
  const s = String(v || '').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 40);
  return s || `${prefix}${Date.now().toString(36)}${i}`;
}

function logiCleanKv(arr, fallback) {
  if (!Array.isArray(arr)) return fallback;
  return arr.slice(0, 40).map(r => ({ k: logiStr(r && r.k, 120), v: logiStr(r && r.v, 800) }));
}

// Valide et normalise un document reçu du dashboard : chaque champ est borné et typé,
// tout ce qui manque reprend la valeur par défaut. Jamais de contenu arbitraire stocké.
function sanitizeLogistics(input) {
  const d = defaultLogistics();
  const x = input && typeof input === 'object' ? input : {};

  const fobIn = x.fobUsd && typeof x.fobUsd === 'object' ? x.fobUsd : {};
  const fobUsd = {};
  for (const q of LOGI_QTYS) {
    const n = logiNum(fobIn[q], d.fobUsd[q]);
    fobUsd[q] = Math.min(Math.max(n, 0), 1000);
  }

  const t = x.transport && typeof x.transport === 'object' ? x.transport : {};
  const lines = Array.isArray(t.lines)
    ? t.lines.slice(0, 30).map((l, i) => ({
        id: logiCleanId(l && l.id, i, 'l'),
        label: logiStr(l && l.label, 200),
        amount: Math.min(Math.max(logiNum(l && l.amount, 0), 0), 1000000),
        status: logiOneOf(l && l.status, LOGI_STATUS_AMOUNT, 'estime'),
        customsValue: !!(l && l.customsValue),
        vat: !!(l && l.vat)
      }))
    : d.transport.lines;

  const dg = x.douane && typeof x.douane === 'object' ? x.douane : {};
  const dutyRaw = logiNum(dg.dutyRate, null);

  return {
    rate: Math.min(Math.max(logiNum(x.rate, d.rate), 0), 10),
    rateNote: x.rateNote === undefined ? d.rateNote : logiStr(x.rateNote, 300),
    fobUsd,
    fobStatus: logiOneOf(x.fobStatus, LOGI_STATUS_AMOUNT, d.fobStatus),
    fabricant: logiCleanKv(x.fabricant, d.fabricant),
    colisage: logiCleanKv(x.colisage, d.colisage),
    transport: {
      priceMode: logiOneOf(t.priceMode, LOGI_PRICE_MODES, d.transport.priceMode),
      vatRate: Math.min(Math.max(logiNum(t.vatRate, d.transport.vatRate), 0), 100),
      kv: logiCleanKv(t.kv, d.transport.kv),
      lines
    },
    douane: {
      dutyRate: dutyRaw === null ? null : Math.min(Math.max(dutyRaw, 0), 100),
      nomenclature: logiStr(dg.nomenclature, 60),
      vatRate: Math.min(Math.max(logiNum(dg.vatRate, d.douane.vatRate), 0), 100),
      eori: logiStr(dg.eori, 40),
      note: dg.note === undefined ? d.douane.note : logiStr(dg.note, 600),
      eoriNote: dg.eoriNote === undefined ? d.douane.eoriNote : logiStr(dg.eoriNote, 600)
    },
    timeline: Array.isArray(x.timeline)
      ? x.timeline.slice(0, 20).map((s, i) => ({
          id: logiCleanId(s && s.id, i, 's'),
          label: logiStr(s && s.label, 120),
          date: logiYmd(s && s.date),
          dateType: logiOneOf(s && s.dateType, LOGI_DATE_TYPES, 'prevue'),
          status: logiOneOf(s && s.status, LOGI_STATUS_STEP, 'a_venir'),
          note: logiStr(s && s.note, 300)
        }))
      : d.timeline,
    contacts: Array.isArray(x.contacts)
      ? x.contacts.slice(0, 30).map((c, i) => ({
          id: logiCleanId(c && c.id, i, 'c'),
          name: logiStr(c && c.name, 120),
          org: logiStr(c && c.org, 160),
          role: logiStr(c && c.role, 200),
          email: logiStr(c && c.email, 160),
          tel: logiStr(c && c.tel, 60),
          url: logiStr(c && c.url, 300),
          note: logiStr(c && c.note, 300)
        }))
      : d.contacts,
    actions: Array.isArray(x.actions)
      ? x.actions.slice(0, 60).map((a, i) => ({
          id: logiCleanId(a && a.id, i, 'a'),
          label: logiStr(a && a.label, 250),
          note: logiStr(a && a.note, 600),
          due: logiYmd(a && a.due),
          done: !!(a && a.done)
        }))
      : d.actions
  };
}
// </logistics-import>

// ============ HANDLERS ============

// ── PROTECTION ANTI-BRUTE-FORCE (login admin) ───────────────────────────
// Stockage en mémoire (best-effort, par instance serverless). Les instances
// Vercel restent "chaudes" plusieurs minutes en cas d'appels rapprochés, ce qui
// suffit à freiner un script de brute-force classique. Clé = IP + email ciblé.
const LOGIN_ATTEMPT_MAX = 5;
const LOGIN_ATTEMPT_WINDOW_MS = 15 * 60 * 1000;   // fenêtre de comptage : 15 min
const LOGIN_LOCKOUT_MS = 15 * 60 * 1000;          // blocage : 15 min après 5 échecs
const loginAttempts = new Map();

function getClientIp(req) {
  const fwd = req.headers['x-forwarded-for'];
  if (fwd) return String(fwd).split(',')[0].trim();
  return req.socket?.remoteAddress || 'unknown';
}

function getLoginAttemptState(key) {
  const now = Date.now();
  const entry = loginAttempts.get(key);
  if (!entry) return { count: 0, lockedUntil: 0 };
  // Réinitialiser si la fenêtre de comptage est dépassée et qu'on n'est plus bloqué
  if (entry.lockedUntil && now > entry.lockedUntil) {
    loginAttempts.delete(key);
    return { count: 0, lockedUntil: 0 };
  }
  if (!entry.lockedUntil && now - entry.firstAttempt > LOGIN_ATTEMPT_WINDOW_MS) {
    loginAttempts.delete(key);
    return { count: 0, lockedUntil: 0 };
  }
  return entry;
}

function registerFailedLogin(key) {
  const now = Date.now();
  const entry = loginAttempts.get(key) || { count: 0, firstAttempt: now, lockedUntil: 0 };
  entry.count += 1;
  if (!entry.firstAttempt) entry.firstAttempt = now;
  if (entry.count >= LOGIN_ATTEMPT_MAX) {
    entry.lockedUntil = now + LOGIN_LOCKOUT_MS;
  }
  loginAttempts.set(key, entry);
  return entry;
}

function clearLoginAttempts(key) {
  loginAttempts.delete(key);
}

// ── AUTH ────────────────────────────────────────────────────────────────
async function handleAuth(req, res) {
  const action = req.query.action;

  if (action === 'login') {
    if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });
    try {
      const body = await parseBody(req);
      const { email, password } = body;
      if (!email || !password) return res.status(400).json({ error: 'Email et mot de passe requis' });

      // Vérification anti-brute-force AVANT toute comparaison de mot de passe
      const ip = getClientIp(req);
      const attemptKey = `${ip}|${String(email).toLowerCase()}`;
      const state = getLoginAttemptState(attemptKey);
      if (state.lockedUntil && Date.now() < state.lockedUntil) {
        const retryAfterSec = Math.ceil((state.lockedUntil - Date.now()) / 1000);
        res.setHeader('Retry-After', String(retryAfterSec));
        return res.status(429).json({
          error: `Trop de tentatives. Réessayez dans ${Math.ceil(retryAfterSec / 60)} minute(s).`
        });
      }

      const { ADMIN_EMAIL, ADMIN_PASSWORD_HASH, ADMIN_SESSION_SECRET } = process.env;
      if (!ADMIN_EMAIL || !ADMIN_PASSWORD_HASH || !ADMIN_SESSION_SECRET) {
        return res.status(500).json({ error: 'Configuration admin manquante' });
      }

      const isMatch = await bcrypt.compare(password, ADMIN_PASSWORD_HASH);
      if (email !== ADMIN_EMAIL || !isMatch) {
        registerFailedLogin(attemptKey);
        return res.status(401).json({ error: 'Email ou mot de passe incorrect' });
      }

      // Connexion réussie : on remet le compteur à zéro pour cette clé IP+email
      clearLoginAttempts(attemptKey);

      const token = jwt.sign({ 
        email, 
        type: 'admin', 
        loginTime: Date.now() 
      }, ADMIN_SESSION_SECRET, { expiresIn: '2h' });

      res.setHeader('Set-Cookie', serializeCookie('oradia_admin_session', token, {
        httpOnly: true,
        secure: true,
        sameSite: 'lax',
        maxAge: 7200,
        path: '/'
      }));

      return res.status(200).json({ success: true, message: 'Connexion réussie', token });
    } catch (error) {
      console.error('Login error:', error);
      return res.status(500).json({ error: 'Erreur serveur' });
    }
  }

  if (action === 'logout') {
    res.setHeader('Set-Cookie', serializeCookie('oradia_admin_session', '', {
      httpOnly: true,
      secure: true,
      sameSite: 'lax',
      maxAge: 0,
      path: '/'
    }));
    return res.status(200).json({ success: true, message: 'Déconnexion réussie' });
  }

  if (action === 'me') {
    try {
      const session = verifyAdminAuth(req);
      return res.status(200).json({ 
        success: true, 
        user: { email: session.email, type: session.type } 
      });
    } catch (error) {
      return res.status(401).json({ error: error.message });
    }
  }

  return res.status(400).json({ error: 'Action non reconnue' });
}

// ── DATA ─────────────────────────────────────────────────────────────────
// Purge automatique des vieux déploiements Vercel : ne garde que les `keep` plus
// récents (par createdAt), supprime le reste via l'API REST Vercel. Nécessaire
// car le plan Hobby ne permet pas de configurer sa politique de rétention dans le
// dashboard — sans ça, le "Stockage de déploiement" finit par dépasser le quota
// gratuit (vécu en 2026-09 : 119 Go / 10 Go, causé par ~164 déploiements accumulés
// en quelques jours). Un déploiement avec un alias actif (production ou preview
// d'une branche encore ouverte) est refusé à la suppression par l'API elle-même :
// on traite ça comme "ignoré", jamais comme une erreur bloquante.
async function cleanupOldDeployments(supabase, { keep = 8, dryRun = false } = {}) {
  const token = process.env.VERCEL_TOKEN;
  const projectId = process.env.VERCEL_PROJECT_ID || 'prj_0DJh0iGvBHlRVp6MfrTCUa53Yhkd';
  const teamId = process.env.VERCEL_TEAM_ID || 'team_OH3FH8jY7Lx9tjNcayHH42xg';
  if (!token) {
    return { success: false, error: 'VERCEL_TOKEN manquant' };
  }

  const all = [];
  let until;
  for (let page = 0; page < 20; page++) {
    const url = new URL('https://api.vercel.com/v6/deployments');
    url.searchParams.set('projectId', projectId);
    url.searchParams.set('teamId', teamId);
    url.searchParams.set('limit', '100');
    if (until) url.searchParams.set('until', String(until));
    const r = await fetch(url, { headers: { Authorization: `Bearer ${token}` } });
    if (!r.ok) {
      const body = await r.json().catch(() => ({}));
      throw new Error(`Vercel API ${r.status}: ${body?.error?.message || r.statusText}`);
    }
    const data = await r.json();
    const batch = data.deployments || [];
    all.push(...batch);
    until = data.pagination?.next;
    if (!until || batch.length === 0) break;
  }

  all.sort((a, b) => b.createdAt - a.createdAt);
  const toDelete = all.slice(keep);

  let deleted = 0, skipped = 0;
  const errors = [];
  if (!dryRun) {
    for (const dep of toDelete) {
      try {
        const delRes = await fetch(`https://api.vercel.com/v13/deployments/${dep.uid}?teamId=${teamId}`, {
          method: 'DELETE',
          headers: { Authorization: `Bearer ${token}` }
        });
        if (delRes.ok) {
          deleted++;
        } else {
          skipped++;
          const body = await delRes.json().catch(() => ({}));
          errors.push({ uid: dep.uid, url: dep.url, status: delRes.status, error: body?.error?.message });
        }
      } catch (e) {
        skipped++;
        errors.push({ uid: dep.uid, url: dep.url, error: e.message });
      }
      await new Promise(r => setTimeout(r, 150));
    }
  }

  const summary = {
    success: true,
    total: all.length,
    kept: Math.min(keep, all.length),
    to_delete: toDelete.length,
    deleted,
    skipped,
    dry_run: dryRun,
    errors: errors.slice(0, 10)
  };

  await logSystemEvent(supabase, {
    level: errors.length > 0 ? 'warn' : 'info',
    source: 'cron-cleanup-deployments',
    method: 'GET',
    path: '/api/admin/data',
    status_code: 200,
    message: dryRun
      ? `[dry-run] ${toDelete.length} déploiement(s) seraient supprimés sur ${all.length} (garde les ${keep} plus récents)`
      : `${deleted} déploiement(s) supprimé(s), ${skipped} ignoré(s) (alias actif ou erreur) sur ${toDelete.length} candidats — ${all.length} au total, garde les ${keep} plus récents`,
    details: summary
  });

  return summary;
}

async function handleData(req, res) {
  if (req.method !== 'GET' && req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });
  try {
    // Les tâches automatiques (Vercel Cron, GitHub Actions, et les services externes
    // comme cron-job.org pour les fréquences que le plan Vercel Hobby ne permet pas)
    // s'authentifient via un secret partagé plutôt qu'une session admin. Le secret peut
    // arriver par header (x-cron-secret, Authorization Bearer) ou en paramètre d'URL
    // (?cron_secret=) — ce dernier reste nécessaire pour cron-job.org, qui ne permet
    // pas d'envoyer un header personnalisé sur ses jobs existants.
    const cronSecret    = req.headers['x-cron-secret'];
    const authHeader    = req.headers['authorization'] || '';
    const bearerToken   = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : '';
    const cronQs        = req.query?.cron_secret;
    const vercelCronSig = req.headers['x-vercel-cron-signature'];
    const vercelCron    = req.headers['x-vercel-cron'];
    const isCronRequest =
      (!!process.env.CRON_SECRET && cronSecret  === process.env.CRON_SECRET) ||
      (!!process.env.CRON_SECRET && bearerToken === process.env.CRON_SECRET) ||
      (!!process.env.CRON_SECRET && cronQs      === process.env.CRON_SECRET) ||
      !!vercelCronSig ||
      vercelCron === '1';

    if (!isCronRequest) {
      verifyAdminAuth(req);
    }

    const supabase = createClient(
      process.env.SUPABASE_URL || 'https://nxzetkdozynyutlbhxdx.supabase.co',
      process.env.SUPABASE_SERVICE_ROLE_KEY
    );

    // ── Cron via GET (Vercel Cron Jobs) ──
    if (isCronRequest && req.method === 'GET') {
      const getAction = req.query?.action;
      if (getAction === 'cron-send-scheduled') {
        try {
          if (!(await isFeatureEnabled(supabase, 'newsletter_scheduled_send'))) {
            return res.status(200).json({ success: true, sent: 0, skipped_reason: 'feature_disabled' });
          }
          const { data: due } = await supabase
            .from('newsletter_drafts')
            .select('*')
            .neq('statut', 'envoyé')
            .not('scheduled_at', 'is', null)
            .lte('scheduled_at', new Date().toISOString())
            .limit(5);
          if (!due || due.length === 0) return res.status(200).json({ success: true, sent: 0 });
          const BREVO_API_KEY = process.env.BREVO_API_KEY;
          if (!BREVO_API_KEY) return res.status(200).json({ success: false, error: 'BREVO_API_KEY manquante' });
          const results = [];
          for (const draft of due) {
            try {
              const finalSubject = draft.subject || 'Oradia';
              const html = buildCommunicationEmailHtml({ ...draft, subject: finalSubject });
              // Catégorie de préférence newsletter (member/parametres.html) concernée par ce
              // brouillon : le tirage du dimanche a sa propre case, tout le reste (newsletters
              // manuelles du Carnet + promos) partage "Actualités, nouveautés, promotions et
              // offres ponctuelles".
              const prefColumn = draft.extra?.canal === 'tirage_hebdo' ? 'pref_tirage_dimanche' : 'pref_actualites_offres';

              let sentVia = null;
              let sentCount = 0;
              let notifiedEmails = [];
              let hardFailure = null;

              if (await isFeatureEnabled(supabase, 'newsletter_campagne_ciblee')) {
                const { data: targetContacts } = await supabase
                  .from('newsletter_contacts')
                  .select('email')
                  .eq('status', 'active')
                  .eq('brevo_synced', true)
                  .eq(prefColumn, true);
                const targets = [...new Set((targetContacts || []).map(c => c.email).filter(Boolean))];

                if (targets.length === 0) {
                  // Personne n'a cette catégorie active pour l'instant : rien à envoyer, mais le
                  // brouillon est bien marqué envoyé (sinon il resterait "dû" indéfiniment, relu à
                  // chaque passage du cron toutes les 15 min).
                  sentVia = 'aucun destinataire (préférence désactivée par tous)';
                } else {
                  const campaign = await nlSendTargetedCampaign({
                    BREVO_API_KEY, emails: targets, subject: finalSubject, html,
                    type: draft.type, deadline: Date.now() + 15000
                  });
                  if (campaign.ok) {
                    sentVia = 'campagne';
                    sentCount = campaign.subscribers;
                    notifiedEmails = targets;
                  } else if (campaign.sentNothing) {
                    // Repli transactionnel — mêmes contacts ciblés, envoi individuel (comme le
                    // canal de secours déjà utilisé par resend-last / send par tags).
                    const text = nlEmailPlainText(html);
                    const BATCH = 10;
                    const sentEmails = [];
                    for (let i = 0; i < targets.length; i += BATCH) {
                      const batch = targets.slice(i, i + BATCH);
                      const batchResults = await Promise.all(batch.map(email => fetch('https://api.brevo.com/v3/smtp/email', {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json', 'api-key': BREVO_API_KEY },
                        body: JSON.stringify({
                          sender: { name: 'Oradia', email: 'contact@oradia.fr' },
                          to: [{ email }],
                          replyTo: { name: "Rudy d'Oradia", email: 'contact@oradia.fr' },
                          subject: finalSubject,
                          htmlContent: html.replace('{unsubscribe}', buildUnsubUrl(email)),
                          textContent: text.replace('{unsubscribe}', buildUnsubUrl(email)),
                          headers: nlBulkHeaders(email)
                        })
                      })));
                      batchResults.forEach((r, idx) => { if (r.ok) sentEmails.push(batch[idx]); });
                    }
                    sentVia = 'transactionnel';
                    sentCount = sentEmails.length;
                    notifiedEmails = sentEmails;
                  } else {
                    // Campagne créée dans Brevo mais envoi non démarré : ambigu, pas de repli
                    // automatique pour ne pas risquer un double envoi (même logique que
                    // resend-last / send par tags) — le brouillon reste dû, à vérifier à la main.
                    hardFailure = `Campagne créée mais envoi non démarré : ${campaign.error}`;
                  }
                }
              } else {
                // Ancien canal (flag newsletter_campagne_ciblee désactivé) : une seule campagne
                // non filtrée à toute la liste 5, sans distinction de préférence.
                const campRes = await fetch('https://api.brevo.com/v3/emailCampaigns', {
                  method: 'POST',
                  headers: { 'Content-Type': 'application/json', 'api-key': BREVO_API_KEY },
                  body: JSON.stringify({
                    name: `${draft.type === 'promo' ? 'Promo' : 'Newsletter'} — ${finalSubject} — ${new Date().toISOString()}`,
                    subject: finalSubject,
                    sender: { name: 'Oradia', email: 'contact@oradia.fr' },
                    htmlContent: html.replace('{unsubscribe}', '{{ unsubscribe }}'),
                    recipients: { listIds: [5] }
                  })
                });
                if (!campRes.ok) {
                  hardFailure = `Création de la campagne échouée (${campRes.status})`;
                } else {
                  const camp = await campRes.json();
                  await fetch(`https://api.brevo.com/v3/emailCampaigns/${camp.id}/sendNow`, {
                    method: 'POST', headers: { 'api-key': BREVO_API_KEY }
                  });
                  sentVia = 'campagne (liste complète, non filtrée)';
                  const { data: notified } = await supabase.from('newsletter_contacts')
                    .select('email')
                    .eq('status', 'active')
                    .eq('brevo_synced', true);
                  notifiedEmails = (notified || []).map(c => c.email);
                  sentCount = notifiedEmails.length;
                }
              }

              if (hardFailure) { results.push({ id: draft.id, ok: false, error: hardFailure }); continue; }

              await supabase.from('newsletter_drafts')
                .update({ statut: 'envoyé', sent_at: new Date().toISOString(), scheduled_at: null })
                .eq('id', draft.id);
              // Tracer la dernière newsletter par contact (colonne optionnelle).
              if (notifiedEmails.length > 0) {
                await supabase.from('newsletter_contacts')
                  .update({ last_newsletter_sent_at: new Date().toISOString(), last_newsletter_subject: finalSubject })
                  .in('email', notifiedEmails);
              }
              await logNewsletterSends(supabase, {
                emails: notifiedEmails,
                subject: finalSubject,
                draftId: draft.id,
                ordre: Number(draft.extra?.ordre) || null,
                canal: draft.extra?.canal || null
              });
              results.push({ id: draft.id, ok: true, sent: sentCount, channel: sentVia });
            } catch(e) { results.push({ id: draft.id, ok: false, error: e.message }); }
          }
          // ── Publications sociales programmées (Facebook + Instagram, envoyées
          // ensemble pour rester synchronisées — voir handlePublishSocial) ──
          const socialOut = await sendDueSocialPosts(supabase);
          const socialResults = socialOut.results;

          return res.status(200).json({ success: true, sent: results.filter(r=>r.ok).length, results, social_sent: socialResults.filter(r=>r.ok).length, socialResults });
        } catch(e) {
          return res.status(200).json({ success: false, error: e.message });
        }
      }
      // ── Parcours individualisé : chaque contact avance à son propre rythme depuis
      // sa date d'inscription (ou son dernier envoi), plutôt qu'une diffusion groupée
      // qui fait recevoir "le dernier envoi du jour" à un nouvel inscrit au lieu de la
      // toute première étape. Ne concerne que les étapes 7+ (au delà de l'historique
      // ordre 1-6, envoyé en diffusion groupée avant la mise en place du parcours et
      // jamais rejoué individuellement). Cadence hebdomadaire, calculée à partir du
      // dernier envoi RÉEL de ce contact (newsletter_sends), ou de sa date
      // d'inscription pour un tout nouveau contact n'ayant jamais rien reçu du
      // parcours. Les étapes utilisées ici restent des gabarits réutilisables : jamais
      // marquées statut='envoyé' (ce champ resterait un non-sens pour un envoi étalé
      // dans le temps, contact par contact) — seule newsletter_sends trace qui a reçu
      // quoi et quand.
      if (getAction === 'cron-send-parcours-individual') {
        const result = await runParcoursIndividualCron(supabase);
        return res.status(200).json(result);
      }

      // Contrôle d'avance (lundi/mardi) : alerte Rudy s'il manque une étape validée avant
      // l'envoi du mercredi 19h.
      if (getAction === 'cron-parcours-stock-check') {
        const result = await runParcoursStockCheck(supabase);
        return res.status(200).json(result);
      }

      if (getAction === 'cron-relance') {
        try {
          // Relance panier abandonné : email construit par lib/brevo-order-email.js
          // (sendAbandonedCartEmail) — plus de dépendance au modèle Brevo n°15 ni à
          // BREVO_TEMPLATE_ABANDON_CART, dont l'absence faisait sortir ce cron avant la
          // séquence post-tirage (check-in J+3, promo J+7) déclenchée plus bas.
          if (!process.env.BREVO_API_KEY) {
            return res.status(200).json({ success: false, error: 'BREVO_API_KEY manquant' });
          }
          // Commandes pending créées entre 24h et 48h (fenêtre unique, évite les doublons)
          const now = new Date();
          const h24ago = new Date(now.getTime() - 24 * 60 * 60 * 1000).toISOString();
          const h48ago = new Date(now.getTime() - 48 * 60 * 60 * 1000).toISOString();
          const { data: pending, error } = await supabase
            .from('preorders')
            .select('id, email, full_name, offer, items, order_type, created_at')
            .eq('paid_status', 'pending')
            .not('email', 'is', null)
            .gte('created_at', h48ago)
            .lte('created_at', h24ago);
          if (error) return res.status(200).json({ success: false, error: error.message });
          if (!pending || pending.length === 0) return res.status(200).json({ success: true, sent: 0, message: 'Aucune commande à relancer' });

          // Exclut les commandes dont le client a déjà une AUTRE commande payée (cas d'un
          // paiement retenté après un premier essai resté en attente) : relancer quelqu'un
          // qui a déjà payé est à la fois inutile et déroutant pour le client.
          const emails = [...new Set(pending.map(o => o.email))];
          const { data: alreadyPaid } = await supabase
            .from('preorders')
            .select('email')
            .eq('paid_status', 'completed')
            .in('email', emails);
          const paidEmails = new Set((alreadyPaid || []).map(r => r.email));
          const skipped = pending.filter(o => paidEmails.has(o.email));
          const toRelance = pending.filter(o => !paidEmails.has(o.email));

          const results = [];
          for (const order of toRelance) {
            try {
              const sent = await sendAbandonedCartEmail({
                toEmail: order.email,
                toName: order.full_name || '',
                offer: order.offer,
                items: order.items,
                orderType: order.order_type
              });
              if (sent) {
                await supabase.from('preorders').update({ relance_sent_at: new Date().toISOString() }).eq('id', order.id);
              }
              results.push({ email: order.email, ok: sent });
            } catch(e) {
              results.push({ email: order.email, ok: false, error: e.message });
            }
          }
          if (skipped.length) {
            // Marque relance_sent_at (sans envoyer d'email) pour que ces commandes en
            // double ne repassent pas sans fin dans la fenêtre 24h-48h à chaque exécution.
            await supabase.from('preorders').update({ relance_sent_at: new Date().toISOString() }).in('id', skipped.map(o => o.id));
          }
          await logSystemEvent(supabase, { level: 'info', source: 'cron-relance', method: 'GET', path: '/api/admin/data', status_code: 200, message: `Relances envoyées : ${results.filter(r=>r.ok).length}/${results.length} (${skipped.length} ignorée(s), client déjà payé)`, details: { results, skipped: skipped.map(o => ({ id: o.id, email: o.email })) } });

          // Séquence post-tirage : check-in J+3 puis promo abonnement J+7 (fire-and-forget)
          try {
            const checkinUrl = `${req.headers['x-forwarded-proto'] || 'https'}://${req.headers.host}/api/tirages/send-email?action=cron-checkin&cron_secret=${process.env.CRON_SECRET}`;
            fetch(checkinUrl, { method: 'GET' }).catch(e => console.error('[cron-relance] checkin fire error:', e.message));
          } catch(e) { console.error('[cron-relance] checkin launch error:', e.message); }
          try {
            const promoUrl = `${req.headers['x-forwarded-proto'] || 'https'}://${req.headers.host}/api/tirages/send-email?action=cron-promo-tirage&cron_secret=${process.env.CRON_SECRET}`;
            fetch(promoUrl, { method: 'GET' }).catch(e => console.error('[cron-relance] promo-tirage fire error:', e.message));
          } catch(e) { console.error('[cron-relance] promo-tirage launch error:', e.message); }

          // Déclencher l'email de clôture des fenêtres d'observation arrivées à terme.
          // AWAIT volontaire (et non fire-and-forget) : sur Vercel, un appel non attendu
          // peut être coupé avant de partir une fois la réponse envoyée. On attend donc
          // la fin de l'envoi pour garantir que les mails de clôture partent réellement.
          // Bénéfice secondaire : maintenir la fonction en vie fiabilise aussi les deux
          // appels fire-and-forget ci-dessus (checkin J+3, promo J+7).
          let fenetreCloseResult = null;
          try {
            const fenetreUrl = `${req.headers['x-forwarded-proto'] || 'https'}://${req.headers.host}/api/fenetre/close`;
            const fr = await fetch(fenetreUrl, {
              method: 'POST',
              headers: { 'Authorization': `Bearer ${process.env.CRON_SECRET}` }
            });
            // Lu comme texte d'abord (un body ne se consomme qu'une fois) : si le JSON est
            // invalide, on garde le texte brut au lieu de le perdre silencieusement derrière un
            // simple "?" dans le log — c'est justement ce texte qui dirait pourquoi ça a échoué
            // (incident du 08/12 : log "? mail(s)" sans aucune piste pour comprendre pourquoi).
            const fenetreRawText = await fr.text().catch(() => '');
            try { fenetreCloseResult = JSON.parse(fenetreRawText); }
            catch (e) { fenetreCloseResult = { status: fr.status, rawBody: fenetreRawText.slice(0, 500) }; }
            await logSystemEvent(supabase, { level: 'info', source: 'cron-relance', method: 'POST', path: '/api/fenetre/close', status_code: fr.status, message: `Fenêtres clôturées : ${fenetreCloseResult?.processed ?? '?'} mail(s) questionnaire envoyé(s)`, details: fenetreCloseResult });
          } catch(e) {
            console.error('[cron-relance] fenetre-close error:', e.message);
            fenetreCloseResult = { error: e.message };
            await logSystemEvent(supabase, { level: 'error', source: 'cron-relance', method: 'POST', path: '/api/fenetre/close', status_code: 500, message: `Échec clôture fenêtres : ${e.message}`, details: null });
          }

          // Réconciliation des abonnements Stripe (filet de sécurité renouvellements) + rappels.
          let reconcileResult = null;
          try {
            reconcileResult = await reconcileStripeSubscriptions(supabase);
            await logSystemEvent(supabase, { level: reconcileResult.errors.length ? 'warn' : 'info', source: 'cron-relance', method: 'GET', path: '/api/admin/data', status_code: 200, message: `Réconciliation Stripe : ${reconcileResult.checked} vérifié(s), ${reconcileResult.updated} mis à jour, ${reconcileResult.reminders} rappel(s)`, details: reconcileResult });
          } catch(e) {
            reconcileResult = { error: e.message };
            await logSystemEvent(supabase, { level: 'error', source: 'cron-relance', method: 'GET', path: '/api/admin/data', status_code: 500, message: `Échec réconciliation Stripe : ${e.message}`, details: null });
          }

          // Check-in J+7 : abonnés Tore payants sans tirage depuis leur paiement.
          let checkinResult = null;
          try {
            checkinResult = await sendToreCheckinReminders(supabase);
            await logSystemEvent(supabase, { level: checkinResult.errors.length ? 'warn' : 'info', source: 'cron-relance', method: 'GET', path: '/api/admin/data', status_code: 200, message: `Check-in Tore J+7 : ${checkinResult.checked} vérifié(s), ${checkinResult.sent} mail(s) envoyé(s)`, details: checkinResult });
          } catch(e) {
            checkinResult = { error: e.message };
            await logSystemEvent(supabase, { level: 'error', source: 'cron-relance', method: 'GET', path: '/api/admin/data', status_code: 500, message: `Échec check-in Tore J+7 : ${e.message}`, details: null });
          }

          return res.status(200).json({ success: true, sent: results.filter(r=>r.ok).length, total: results.length, results, fenetre_close: fenetreCloseResult, reconcile: reconcileResult, tore_checkin: checkinResult });
        } catch(e) {
          return res.status(200).json({ success: false, error: e.message });
        }
      }
      // Check-in Tore J+7 déclenchable seul (cron externe quotidien ou test manuel).
      if (getAction === 'cron-tore-checkin') {
        if ((req.query?.cron_secret || '') !== process.env.CRON_SECRET) {
          return res.status(401).json({ error: 'Unauthorized' });
        }
        try {
          const r = await sendToreCheckinReminders(supabase);
          await logSystemEvent(supabase, { level: r.errors.length ? 'warn' : 'info', source: 'cron-tore-checkin', method: 'GET', path: '/api/admin/data', status_code: 200, message: `Check-in Tore J+7 : ${r.checked} vérifié(s), ${r.sent} mail(s) envoyé(s)`, details: r });
          return res.status(200).json({ success: true, ...r });
        } catch(e) {
          return res.status(200).json({ success: false, error: e.message });
        }
      }
      // Scoring d'engagement newsletter, déclenchable seul (cron externe hebdomadaire).
      // Réponse immédiate + traitement en arrière-plan (voir handleCronCheckin dans
      // api/tirages/send-email.js) : jusqu'à 500 contacts, un appel Brevo chacun,
      // risque réel de dépasser les 30s configurés pour cette fonction (vercel.json).
      if (getAction === 'cron-newsletter-scoring') {
        if ((req.query?.cron_secret || '') !== process.env.CRON_SECRET) {
          return res.status(401).json({ error: 'Unauthorized' });
        }
        res.status(200).json({ success: true, queued: true });
        const { waitUntil } = require('@vercel/functions');
        waitUntil((async () => {
          try {
            const r = await scoreNewsletterEngagement(supabase);
            if (r.newlyHot.length && process.env.ADMIN_EMAIL && process.env.BREVO_API_KEY) {
              await fetch('https://api.brevo.com/v3/smtp/email', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', 'api-key': process.env.BREVO_API_KEY },
                body: JSON.stringify({
                  sender: { name: 'ORADIA Dashboard', email: 'contact@oradia.fr' },
                  to: [{ email: process.env.ADMIN_EMAIL }],
                  subject: `🔥 ${r.newlyHot.length} contact(s) newsletter "chaud(s)" cette semaine`,
                  htmlContent: buildNewsletterScoringRecapHtml(r.newlyHot)
                })
              }).catch(() => {});
            }
            await logSystemEvent(supabase, { level: r.errors.length ? 'warn' : 'info', source: 'cron-newsletter-scoring', method: 'GET', path: '/api/admin/data', status_code: 200, message: `Scoring newsletter : ${r.checked} vérifié(s), ${r.newlyHot.length} nouveau(x) "chaud", ${r.noLongerHot.length} retiré(s)`, details: r });
          } catch (e) {
            console.error('[cron-newsletter-scoring] Background error:', e.message);
          }
        })());
        return;
      }
      // Publication des posts sociaux dus, déclenchable seule (cron externe horaire).
      if (getAction === 'cron-social-due') {
        if ((req.query?.cron_secret || '') !== process.env.CRON_SECRET) {
          return res.status(401).json({ error: 'Unauthorized' });
        }
        try {
          const r = await sendDueSocialPosts(supabase);
          if (r.sent || r.failed) {
            await logSystemEvent(supabase, { level: r.failed ? 'warn' : 'info', source: 'cron-social-due', method: 'GET', path: '/api/admin/data', status_code: 200, message: `Posts sociaux : ${r.sent} publié(s), ${r.failed} échec(s)`, details: r });
          }
          return res.status(200).json({ success: true, ...r });
        } catch(e) {
          return res.status(200).json({ success: false, error: e.message });
        }
      }
      // Réconciliation Stripe déclenchable seule (cron externe horaire ou test manuel).
      if (getAction === 'cron-reconcile-subs') {
        if ((req.query?.cron_secret || '') !== process.env.CRON_SECRET) {
          return res.status(401).json({ error: 'Unauthorized' });
        }
        try {
          const r = await reconcileStripeSubscriptions(supabase);
          await logSystemEvent(supabase, { level: r.errors.length ? 'warn' : 'info', source: 'cron-reconcile-subs', method: 'GET', path: '/api/admin/data', status_code: 200, message: `Réconciliation Stripe : ${r.checked} vérifié(s), ${r.updated} mis à jour, ${r.reminders} rappel(s)`, details: r });
          return res.status(200).json({ success: true, ...r });
        } catch(e) {
          return res.status(200).json({ success: false, error: e.message });
        }
      }
      if (getAction === 'cron-retro-pool') {
        // Étude rétrocausalité : (1) remplit le pool quantique pré-scellé si bas,
        // (2) résout les "futurs" en attente (octet scellé APRÈS l'intention).
        const sb = supabase;
        try {
          const crypto = require('crypto');
          const out = { filled: 0, resolved: 0, purged: 0, source: null };

          // (0) Purge fraîcheur — un nombre non consommé ne doit jamais rester en stock
          // plus de 7 jours (au-delà, il vieillit sans raison : sa validité comme "passé"
          // ne dépend que de committed_at < intention_at, pas de son ancienneté absolue).
          // Constaté en 2026-09 : un lot de départ (~4500) traînait depuis 55 jours, la
          // consommation réelle (~5/jour, ~31/semaine, mesuré en base) étant bien trop
          // lente pour jamais l'épuiser naturellement.
          const MAX_AGE_DAYS = 7;
          const staleCutoff = new Date(Date.now() - MAX_AGE_DAYS * 24 * 3600 * 1000).toISOString();
          const { data: purgedRows } = await sb.from('retro_pool')
            .delete().is('consumed_at', null).lt('committed_at', staleCutoff).select('id');
          out.purged = (purgedRows || []).length;

          // (1) Remplissage — uniquement du vrai quantique (ANU ou Outshift/Cisco),
          //     jamais de pseudo-hasard local (sinon l'étude serait polluée).
          //
          // IMPORTANT : un nombre "futur" (scellé APRÈS l'intention) doit être commité
          // au moins une fois par jour — sinon la résolution des futurs (qui exige
          // committed_at > intention_at) ne trouve plus jamais de candidat dès que le
          // stock reste au-dessus du seuil bas. C'était la cause du bras "futur" quasi
          // vide malgré de nombreux tirages. Mais ajouter un lot chaque jour SANS
          // condition ferait grossir le stock indéfiniment (la consommation est bien
          // plus lente que l'apport) — inutile et pas souhaitable. On n'ajoute donc un
          // petit lot "fraîcheur" que si le nombre le plus récent en stock date de plus
          // de 20h (~pas de commit aujourd'hui) ET que le stock reste sous un plafond.
          //
          // Seuils recalibrés sur la consommation réelle (~5/jour) plutôt que sur un
          // stock-tampon de plusieurs milliers : avec la purge à 7 jours ci-dessus, un
          // stock aussi large n'aurait de toute façon jamais pu s'écouler avant d'être
          // périmé — marge ~8-10x conservée sur la conso mesurée.
          const { count: available } = await sb.from('retro_pool').select('*', { count: 'exact', head: true }).is('consumed_at', null);
          const { data: newestRows } = await sb.from('retro_pool').select('committed_at').is('consumed_at', null).order('committed_at', { ascending: false }).limit(1);
          const newestAgeHours = (newestRows && newestRows[0]) ? (Date.now() - new Date(newestRows[0].committed_at).getTime()) / 3600000 : Infinity;
          const LOW = 60, BATCH = 150, TOPUP = 40, HARD_CAP = 300;
          const isLow = (available || 0) < LOW;
          const needsFreshBatch = newestAgeHours > 20;
          const overCap = (available || 0) >= HARD_CAP;
          const shouldFill = isLow || (needsFreshBatch && !overCap);
          const targetCount = isLow ? BATCH : TOPUP;
          const OUTSHIFT_BATCH = Math.min(targetCount, 1000); // limite documentée par Outshift : 1000 blocs max par appel
          if (shouldFill) {
            let numbers = null;
            let poolSource = null;

            // Source 1 : Outshift QRNG (Cisco) — priorité (quota bien plus généreux que le plan gratuit ANU)
            let outshiftOutcome = process.env.OUTSHIFT_QRNG_API_KEY ? null : 'outshift_missing_api_key';
            if (process.env.OUTSHIFT_QRNG_API_KEY) {
              try {
                const r = await fetch('https://api.qrng.outshift.com/api/v1/random_numbers', {
                  method: 'POST',
                  headers: { 'x-id-api-key': process.env.OUTSHIFT_QRNG_API_KEY, 'Content-Type': 'application/json' },
                  body: JSON.stringify({ encoding: 'raw', format: 'decimal', bits_per_block: 8, number_of_blocks: OUTSHIFT_BATCH }),
                  signal: AbortSignal.timeout(8000)
                });
                outshiftOutcome = `outshift_${r.status}`;
                if (r.ok) {
                  const d = await r.json();
                  const raw = d?.random_numbers ?? d?.data ?? d?.numbers ?? d?.blocks;
                  const parsed = Array.isArray(raw)
                    ? raw.map(v => (typeof v === 'object' && v !== null ? Number(v.decimal ?? v.value) : Number(v)))
                    : null;
                  if (parsed && parsed.length && !parsed.some(Number.isNaN)) { numbers = parsed; poolSource = 'outshift'; }
                  else outshiftOutcome = 'outshift_invalid_payload';
                }
              } catch (e) { outshiftOutcome = 'outshift_' + (e.name === 'TimeoutError' ? 'timeout' : e.message); }
            }

            // Source 2 : ANU, tentée si Outshift a échoué (ou n'est pas configuré). Le résultat
            // d'Outshift (outshiftOutcome) est conservé même si ANU est tenté ensuite : avant,
            // `out.source` était écrasé par le résultat d'ANU, rendant impossible de savoir
            // lequel des deux fournisseurs avait réellement échoué (vu en prod les 25-28/11/2026,
            // où system_logs ne montrait qu'un "429" nu sans dire si c'était Outshift ou ANU).
            let anuOutcome = null;
            if (!numbers) {
              if (process.env.ANU_QRNG_API_KEY) {
                try {
                  const r = await fetch(`https://api.quantumnumbers.anu.edu.au?length=${targetCount}&type=uint8`, {
                    headers: { 'x-api-key': process.env.ANU_QRNG_API_KEY, 'Content-Type': 'application/json' },
                    signal: AbortSignal.timeout(8000)
                  });
                  anuOutcome = `anu_${r.status}`;
                  if (r.ok) {
                    const d = await r.json();
                    if (Array.isArray(d.data)) { numbers = d.data; poolSource = 'anu'; }
                    else anuOutcome = 'anu_invalid_payload';
                  }
                } catch (e) { anuOutcome = 'anu_' + (e.name === 'TimeoutError' ? 'timeout' : e.message); }
              } else {
                anuOutcome = 'anu_missing_api_key';
              }
            }
            out.source = poolSource || [outshiftOutcome, anuOutcome].filter(Boolean).join(', ');

            if (numbers && numbers.length) {
              const batchId = 'batch_' + Date.now().toString(36);
              const batchHash = crypto.createHash('sha256').update(Buffer.from(numbers)).digest('hex');
              const committedAt = new Date().toISOString();
              const rows = numbers.map(v => ({ batch_id: batchId, batch_hash: batchHash, committed_at: committedAt, byte_value: v, bit_value: v >= 128 ? 1 : 0, qrng_source: poolSource }));
              for (let i = 0; i < rows.length; i += 500) { await sb.from('retro_pool').insert(rows.slice(i, i + 500)); }
              out.filled = rows.length;
            }
          }

          const fillFailed = shouldFill && out.filled === 0;

          // (2) Résolution des "futurs" : chaque session sans future_bit reçoit le plus
          //     ancien octet du pool scellé APRÈS son intention (donc un vrai "futur").
          const { data: pend } = await sb.from('retro_sessions')
            .select('id, intention_at').is('future_bit', null).neq('status', 'excluded')
            .order('intention_at', { ascending: true }).limit(500);
          for (const s of (pend || [])) {
            const { data: fb } = await sb.from('retro_pool')
              .select('id, bit_value, committed_at, batch_hash')
              .is('consumed_at', null).gt('committed_at', s.intention_at)
              .order('committed_at', { ascending: true }).limit(1);
            if (fb && fb[0]) {
              const b = fb[0];
              await sb.from('retro_pool').update({ consumed_at: new Date().toISOString(), consumed_role: 'future', consumed_session: String(s.id) }).eq('id', b.id);
              await sb.from('retro_sessions').update({ future_bit: b.bit_value, future_committed_at: b.committed_at, future_commit_hash: b.batch_hash, future_resolved_at: new Date().toISOString() }).eq('id', s.id);
              out.resolved++;
            }
          }
          // Traçabilité : chaque exécution du cron est journalisée (succès ou échec de
          // remplissage), pour pouvoir vérifier après coup que le pool a bien été
          // réalimenté chaque jour et détecter un décrochage silencieux.
          await logSystemEvent(sb, {
            level: fillFailed ? 'error' : 'info',
            source: 'cron-retro-pool',
            method: 'GET',
            path: '/api/admin/data',
            status_code: fillFailed ? 500 : 200,
            message: fillFailed
              ? `Échec remplissage pool rétrocausalité (stock avant : ${available || 0}, raison : ${out.source})`
              : `Pool rétrocausalité : ${out.filled} ajouté(s) (${out.source || 'stock suffisant, pas de remplissage'}), ${out.purged} périmé(s) (>7j) supprimé(s), ${out.resolved} futur(s) résolu(s)`,
            details: { available_before: available || 0, ...out }
          });

          return res.status(200).json({ success: true, ...out });
        } catch (e) {
          await logSystemEvent(sb, { level: 'error', source: 'cron-retro-pool', method: 'GET', path: '/api/admin/data', status_code: 500, message: `Exception cron-retro-pool : ${e.message}` });
          return res.status(200).json({ success: false, error: e.message });
        }
      }
      if (getAction === 'cron-fetch-logs') {
        const sb = supabase;
        try {
            const token = process.env.VERCEL_TOKEN;
            const projectId = process.env.VERCEL_PROJECT_ID || 'prj_0DJh0iGvBHlRVp6MfrTCUa53Yhkd';
            const teamId = process.env.VERCEL_TEAM_ID || 'team_OH3FH8jY7Lx9tjNcayHH42xg';
            if (!token) return res.status(200).json({ success: true, message: 'VERCEL_TOKEN manquant' });
            // Récupérer le dernier déploiement
            const depRes = await fetch(`https://api.vercel.com/v6/deployments?projectId=${projectId}&teamId=${teamId}&limit=1&state=READY`, {
                headers: { Authorization: `Bearer ${token}` }
            });
            const depData = await depRes.json();
            const deployment = (depData.deployments || [])[0];
            if (!deployment) return res.status(200).json({ success: true, message: 'Aucun déploiement trouvé' });
            // Récupérer les events du déploiement (dernière heure)
            const since = Date.now() - 3600000;
            const evRes = await fetch(`https://api.vercel.com/v2/deployments/${deployment.uid}/events?teamId=${teamId}&since=${since}&limit=100`, {
                headers: { Authorization: `Bearer ${token}` }
            });
            const events = await evRes.json();
            const crypto = require('crypto');
            // Vercel écrit aussi des messages parfaitement normaux sur stderr (bannière CLI,
            // confirmation "Build Completed", avertissement ESM/CommonJS systématique) — les
            // traiter tous comme des erreurs noyait le dashboard Surveillance sous du bruit
            // plusieurs fois par heure sans qu'aucun vrai problème ne se soit produit.
            const BENIGN_STDERR_PATTERNS = [
                /^Vercel CLI \d/,
                /^Build Completed in /,
                /^Warning: Node\.js functions are compiled from ESM to CommonJS/,
                // Avertissements npm de l'installation des dépendances (paquets dépréciés) :
                // écrits sur stderr à chaque build, sans effet sur le site. L'audit du
                // 02/11/2026 les comptait comme 11 erreurs serveur.
                /^npm (warn|notice)\b/i
            ];
            const candidateLogs = (Array.isArray(events) ? events : [])
                .filter(e => {
                    if (e.type === 'error') return true;
                    if (e.type !== 'stderr') return false;
                    const text = typeof e.payload === 'string' ? e.payload : (e.payload?.text || '');
                    return !BENIGN_STDERR_PATTERNS.some(re => re.test(text));
                })
                .map(e => {
                    const msg = typeof e.payload === 'string' ? e.payload.slice(0,500) : JSON.stringify(e.payload).slice(0,500);
                    const eventKey = crypto.createHash('md5').update(`${deployment.uid}:${e.created || ''}:${msg}`).digest('hex');
                    return {
                        level: 'error',
                        source: 'vercel-cron',
                        path: deployment.url,
                        message: msg,
                        details: { deployment_id: deployment.uid, event_type: e.type, event_key: eventKey }
                    };
                });

            // Déduplication : ignorer les events déjà enregistrés (clé hash sur deployment+timestamp+message)
            let logsToInsert = candidateLogs;
            if (candidateLogs.length > 0) {
                const { data: existing } = await sb
                    .from('system_logs')
                    .select('details')
                    .eq('source', 'vercel-cron')
                    .gte('created_at', new Date(since).toISOString())
                    .limit(500);
                const existingKeys = new Set((existing || []).map(r => r.details?.event_key).filter(Boolean));
                logsToInsert = candidateLogs.filter(l => !existingKeys.has(l.details.event_key));
            }

            if (logsToInsert.length > 0) {
                await sb.from('system_logs').insert(logsToInsert);
            }
            // Ne journaliser un résumé que si quelque chose a réellement été détecté —
            // sinon "0 nouvelles erreurs" toutes les 15 min noie les vraies erreurs dans le bruit.
            if (logsToInsert.length > 0) {
                await logSystemEvent(sb, { level:'info', source:'cron-fetch-logs', message:`Cron logs: ${logsToInsert.length} nouvelle(s) erreur(s) détectée(s) (${candidateLogs.length - logsToInsert.length} doublon(s) ignoré(s))`, details: { deployment: deployment.uid } });
            }
            return res.status(200).json({ success: true, fetched: logsToInsert.length, total_detected: candidateLogs.length });
        } catch(e) {
            await logSystemEvent(supabase, { level:'error', source:'cron-fetch-logs', message: e.message });
            return res.status(200).json({ success: false, error: e.message });
        }
      }
      if (getAction === 'cron-monthly-report') {
        try {
          const adminEmail = process.env.ADMIN_EMAIL;
          const BREVO_API_KEY = process.env.BREVO_API_KEY;
          if (!adminEmail || !BREVO_API_KEY) return res.status(200).json({ success: false, message: 'ADMIN_EMAIL ou BREVO_API_KEY manquant' });
          const now = new Date();
          const testCurrentMonth = req.query?.test_current_month === '1';
          const offset = testCurrentMonth ? 0 : -1;
          const monthStart = new Date(now.getFullYear(), now.getMonth() + offset, 1).toISOString();
          const monthEnd = new Date(now.getFullYear(), now.getMonth() + offset + 1, 1).toISOString();
          const monthLabel = new Date(now.getFullYear(), now.getMonth() + offset, 1).toLocaleDateString('fr-FR', { month: 'long', year: 'numeric' }) + (testCurrentMonth ? ' (en cours — test)' : '');
          const { data: txs } = await supabase.from('transactions').select('type,category,amount,source').gte('date', monthStart.slice(0,10)).lt('date', monthEnd.slice(0,10));
          const recetteRows = (txs||[]).filter(t => t.type === 'recette');
          const depenseRows = (txs||[]).filter(t => t.type === 'depense');
          const totalRecettes = recetteRows.reduce((s,t) => s + parseFloat(t.amount), 0);
          const totalDepenses = depenseRows.reduce((s,t) => s + parseFloat(t.amount), 0);
          // Base URSSAF : tout l'encaissé du mois, ventilé par lib/urssaf.js — y compris les
          // dons en espèces, qui sont encaissés même s'ils ne transitent pas par le compte pro.
          // Même calcul que le bloc "Déclaration URSSAF" du dashboard (GET /transactions).
          const urssafCalc = computeUrssaf(recetteRows, monthStart.slice(0,7));
          const recDeclarables = urssafCalc.base;
          const recVentes = urssafCalc.categories.bic_ventes;
          const recPresta = urssafCalc.categories.bic_prestations;
          const recBNC = urssafCalc.categories.bnc;
          const urssaf = urssafCalc.total;
          // Frais Stripe réels du mois (balance transactions), pas une estimation par taux :
          // le taux dépend de la carte du client et Stripe prélève aussi des frais hors
          // encaissement. Repli sur l'estimation seulement si l'API est injoignable.
          // Construit à partir des composantes date, pas d'un toISOString() : sur un serveur
          // décalé par rapport à UTC, new Date(y, m, 1).toISOString() bascule sur le mois
          // précédent et on irait chercher le mauvais relevé Stripe.
          const monthRef = new Date(now.getFullYear(), now.getMonth() + offset, 1);
          const monthKey = `${monthRef.getFullYear()}-${String(monthRef.getMonth() + 1).padStart(2, '0')}`;
          const feesResult = await getMonthlyStripeFees(supabase, monthKey, { forceRefresh: testCurrentMonth });
          const STRIPE_SOURCES = ['precommande', 'abonnement', 'don', 'guidance'];
          const stripeRows = recetteRows.filter(t => STRIPE_SOURCES.includes(t.source));
          const feesAreReal = feesResult.ok;
          const stripeFees = feesAreReal
            ? feesResult.feesEur
            : estimateStripeFees(stripeRows.reduce((s,t) => s + parseFloat(t.amount), 0), stripeRows.length);
          const feesLabel = feesAreReal
            ? `Frais Stripe réels (relevé Stripe${feesResult.chargeCount ? `, ${feesResult.chargeCount} paiement${feesResult.chargeCount > 1 ? 's' : ''}` : ''})`
            : `Frais Stripe estimés (${(ESTIMATE_RATE*100).toLocaleString('fr-FR')}% + ${ESTIMATE_FIXED_EUR.toFixed(2).replace('.',',')}€/transaction)`;
          const feesNote = feesAreReal
            ? ''
            : `<p style="margin:6px 0 0;color:#f87171;font-size:11.5px;font-style:italic;">⚠️ Relevé Stripe indisponible (${feesResult.error}) — chiffre estimé, à revérifier.</p>`;
          // Ce qui reste vraiment en caisse : les cotisations URSSAF sont un décaissement
          // au même titre que les frais Stripe, les ignorer donnait un « net » trop flatteur.
          const tresorerieReelle = totalRecettes - stripeFees - totalDepenses - urssaf;
          const fmt = v => new Intl.NumberFormat('fr-FR', { style:'currency', currency:'EUR' }).format(v);
          const byCategory = {};
          recetteRows.forEach(t => { byCategory[t.category||t.source] = (byCategory[t.category||t.source]||0) + parseFloat(t.amount); });
          const { count: activeSubs } = await supabase.from('tore_subscriptions').select('*',{count:'exact',head:true}).eq('status','active');
          const { count: newContacts } = await supabase.from('newsletter_contacts').select('*',{count:'exact',head:true}).gte('created_at', monthStart).lt('created_at', monthEnd);
          const { data: views } = await supabase.from('page_views').select('session_id').gte('created_at', monthStart).lt('created_at', monthEnd);
          const totalViews = (views||[]).length;
          const uniqueVisitors = new Set((views||[]).map(v=>v.session_id)).size;
          const { count: errors } = await supabase.from('system_logs').select('*',{count:'exact',head:true}).eq('level','error').gte('created_at', monthStart).lt('created_at', monthEnd);
          const catRows = Object.entries(byCategory).sort((a,b)=>b[1]-a[1]).map(([cat,amt]) => `<tr><td style="padding:6px 12px;color:#d1c9b0;">${cat}</td><td style="padding:6px 12px;text-align:right;color:#f0c75e;font-weight:600;">${fmt(amt)}</td></tr>`).join('');
          const cap = s => s.charAt(0).toUpperCase()+s.slice(1);
          const feeLine = (label, value) => `<tr><td style="padding:4px 0;color:#d1c9b0;font-size:13px;">${label}</td><td style="text-align:right;color:#f87171;">− ${fmt(value)}</td></tr>`;
          const stripeDetailRows = feesAreReal
            ? feeLine('Commissions sur encaissements', feesResult.processingFeesEur)
              + (feesResult.otherFeesEur > 0 ? feeLine('Autres frais Stripe (Billing, litiges, change)', feesResult.otherFeesEur) : '')
              + (feesResult.refundCount > 0 ? `<tr><td style="padding:4px 0;color:rgba(209,201,176,0.6);font-size:12px;font-style:italic;" colspan="2">${feesResult.refundCount} remboursement${feesResult.refundCount>1?'s':''} sur la période (les commissions Stripe ne sont pas restituées)</td></tr>` : '')
            : feeLine(`Estimation sur ${stripeRows.length} encaissement${stripeRows.length > 1 ? 's' : ''}`, stripeFees);
          const html = `<!DOCTYPE html><html lang="fr"><head><meta charset="UTF-8"></head><body style="margin:0;padding:0;background:#050a14;font-family:Georgia,serif;"><table width="100%" cellpadding="0" cellspacing="0" style="background:#050a14;padding:40px 20px;"><tr><td align="center"><table width="100%" cellpadding="0" cellspacing="0" style="max-width:600px;background:#0a1628;border:1px solid rgba(212,175,55,0.25);border-radius:6px;"><tr><td style="padding:40px 40px 24px;border-bottom:1px solid rgba(212,175,55,0.1);"><p style="margin:0 0 4px;color:rgba(212,175,55,0.5);font-size:11px;letter-spacing:0.4em;text-transform:uppercase;">Rapport mensuel</p><h1 style="margin:0;color:#f0c75e;font-size:26px;font-weight:300;">ORADIA — ${cap(monthLabel)}</h1></td></tr><tr><td style="padding:32px 40px;"><p style="margin:0 0 12px;color:rgba(212,175,55,0.5);font-size:11px;letter-spacing:0.35em;text-transform:uppercase;">Comptabilité</p><table width="100%" cellpadding="0" cellspacing="0" style="background:rgba(212,175,55,0.05);border-radius:4px;margin-bottom:28px;"><tr><td style="padding:12px;"><table width="100%">${catRows||'<tr><td style="padding:6px;color:#d1c9b0;">Aucune transaction ce mois</td></tr>'}</table></td></tr><tr><td style="padding:4px 12px;border-top:1px solid rgba(212,175,55,0.1);"><table width="100%"><tr><td style="padding:8px 0;color:#d1c9b0;font-size:13px;">Recettes encaissées (brut)</td><td style="text-align:right;color:#4ade80;font-weight:700;">${fmt(totalRecettes)}</td></tr><tr><td style="padding:4px 0;color:#d1c9b0;font-size:13px;">${feesLabel}</td><td style="text-align:right;color:#f87171;">− ${fmt(stripeFees)}</td></tr><tr><td style="padding:4px 0;color:#d1c9b0;font-size:13px;">Dépenses</td><td style="text-align:right;color:#f87171;">− ${fmt(totalDepenses)}</td></tr><tr><td style="padding:4px 0;color:#d1c9b0;font-size:13px;">Cotisations URSSAF estimées</td><td style="text-align:right;color:#f87171;">− ${fmt(urssaf)}</td></tr><tr><td style="padding:10px 0 4px;color:#f0c75e;font-size:14px;font-weight:600;border-top:1px solid rgba(212,175,55,0.15);">Résultat net — ce qu'il vous reste</td><td style="text-align:right;color:${tresorerieReelle>=0?'#2dd4bf':'#f87171'};font-weight:700;font-size:16px;border-top:1px solid rgba(212,175,55,0.15);">${fmt(tresorerieReelle)}</td></tr></table></td></tr></table><p style="margin:0 0 12px;color:rgba(212,175,55,0.5);font-size:11px;letter-spacing:0.35em;text-transform:uppercase;">URSSAF (micro-entrepreneur)</p><table width="100%" cellpadding="0" cellspacing="0" style="background:rgba(212,175,55,0.05);border-radius:4px;margin-bottom:28px;"><tr><td style="padding:16px 12px;"><table width="100%"><tr><td style="padding:4px 0;color:#d1c9b0;font-size:13px;">BIC ventes ${(recVentes.taux*100).toFixed(2)}% sur ${fmt(recVentes.base)}</td><td style="text-align:right;color:#e8c96a;">${fmt(recVentes.cotisation)}</td></tr><tr><td style="padding:4px 0;color:#d1c9b0;font-size:13px;">BIC prestations ${(recPresta.taux*100).toFixed(2)}% sur ${fmt(recPresta.base)}</td><td style="text-align:right;color:#e8c96a;">${fmt(recPresta.cotisation)}</td></tr><tr><td style="padding:4px 0;color:#d1c9b0;font-size:13px;">Recettes BNC ${(recBNC.taux*100).toFixed(2)}% sur ${fmt(recBNC.base)}</td><td style="text-align:right;color:#e8c96a;">${fmt(recBNC.cotisation)}</td></tr><tr><td style="padding:4px 0;color:#d1c9b0;font-size:13px;">CFP</td><td style="text-align:right;color:#e8c96a;">${fmt(urssafCalc.cfp)}</td></tr><tr><td style="padding:8px 0 4px;color:#f0c75e;font-size:14px;font-weight:600;border-top:1px solid rgba(212,175,55,0.15);">Total cotisations estimées</td><td style="text-align:right;color:#f0c75e;font-weight:700;font-size:16px;border-top:1px solid rgba(212,175,55,0.15);">${fmt(urssaf)}</td></tr></table></td></tr></table><div style="background:rgba(248,113,113,0.07);border:1px solid rgba(248,113,113,0.25);border-radius:4px;padding:14px 16px;margin-bottom:28px;"><p style="margin:0 0 6px;color:#f87171;font-size:12px;font-weight:700;text-transform:uppercase;letter-spacing:0.05em;">⚠️ Ce que vous devez déclarer à l'URSSAF</p><p style="margin:0 0 8px;color:#d1c9b0;font-size:12.5px;line-height:1.6;">Le montant brut encaissé par le client — <strong>pas</strong> le net après commission Stripe. Les frais Stripe ne sont pas déductibles en micro-entreprise (l'abattement forfaitaire joue déjà ce rôle au moment de l'impôt sur le revenu).</p><p style="margin:0;color:#e8c96a;font-size:13px;font-weight:600;">Montant à déclarer ce mois-ci : ${fmt(recDeclarables)} — et non ${fmt(totalRecettes - stripeFees)}, qui est le net une fois Stripe passé.</p></div><p style="margin:0 0 12px;color:rgba(212,175,55,0.5);font-size:11px;letter-spacing:0.35em;text-transform:uppercase;">Détail des frais Stripe</p><table width="100%" cellpadding="0" cellspacing="0" style="background:rgba(212,175,55,0.05);border-radius:4px;margin-bottom:28px;"><tr><td style="padding:16px 12px;"><table width="100%">${stripeDetailRows}<tr><td style="padding:8px 0 4px;color:#f0c75e;font-size:14px;font-weight:600;border-top:1px solid rgba(212,175,55,0.15);">Total prélevé par Stripe</td><td style="text-align:right;color:#f87171;font-weight:700;font-size:16px;border-top:1px solid rgba(212,175,55,0.15);">− ${fmt(stripeFees)}</td></tr></table>${feesNote}</td></tr></table><p style="margin:0 0 12px;color:rgba(212,175,55,0.5);font-size:11px;letter-spacing:0.35em;text-transform:uppercase;">Activité du site</p><table width="100%" cellpadding="0" cellspacing="0" style="background:rgba(212,175,55,0.05);border-radius:4px;margin-bottom:28px;"><tr><td style="padding:16px 12px;"><table width="100%"><tr><td style="padding:3px 0;color:#d1c9b0;font-size:13px;">Pages vues</td><td style="text-align:right;color:#2dd4bf;font-weight:600;">${totalViews}</td></tr><tr><td style="padding:3px 0;color:#d1c9b0;font-size:13px;">Visiteurs uniques</td><td style="text-align:right;color:#2dd4bf;font-weight:600;">${uniqueVisitors}</td></tr><tr><td style="padding:3px 0;color:#d1c9b0;font-size:13px;">Abonnés Tore actifs</td><td style="text-align:right;color:#f0c75e;font-weight:600;">${activeSubs||0}</td></tr><tr><td style="padding:3px 0;color:#d1c9b0;font-size:13px;">Nouveaux contacts</td><td style="text-align:right;color:#f0c75e;font-weight:600;">+${newContacts||0}</td></tr><tr><td style="padding:3px 0;color:#d1c9b0;font-size:13px;">Erreurs techniques</td><td style="text-align:right;color:${(errors||0)>0?'#f87171':'#4ade80'};font-weight:600;">${errors||0}</td></tr></table></td></tr></table><p style="margin:0;color:rgba(212,175,55,0.3);font-size:11px;text-align:center;font-style:italic;">Rapport automatique · oradia.fr/admin</p></td></tr></table></td></tr></table></body></html>`;
          const r = await fetch('https://api.brevo.com/v3/smtp/email', { method:'POST', headers:{'Content-Type':'application/json','api-key':BREVO_API_KEY}, body: JSON.stringify({ sender:{email:'contact@oradia.fr',name:'ORADIA Dashboard'}, to:[{email:adminEmail}], subject:`📊 Rapport mensuel ORADIA — ${cap(monthLabel)}`, htmlContent: html }) });
          return res.status(200).json({ success: r.ok, status: r.status });
        } catch(e) { return res.status(200).json({ success: false, error: e.message }); }
      }
      // ── Tirage de la semaine (dimanche) : génère le brouillon newsletter ET
      // programme un post Facebook/Instagram assorti, tous deux pour un envoi
      // automatique le jour même à 19h heure de Paris (scheduled_at, voir
      // runWeeklyTirageCron) — les crons génériques cron-send-scheduled
      // (newsletter, ~15 min) et cron-social-due (réseaux sociaux, horaire)
      // déclenchent l'envoi réel une fois l'heure atteinte. Le brouillon reste
      // visible et modifiable dans le dashboard entre 7h et 19h pour une
      // relecture avant l'envoi. Thématisé par le calendrier astro (pleine
      // lune, éclipse — lib/astro-calendar.js) quand la semaine tombe près
      // d'un de ces événements, sinon thème générique.
      if (getAction === 'cron-tirage-hebdo') {
        return await runWeeklyTirageCron(supabase, res);
      }

      if (getAction === 'cron-cleanup-deployments') {
        try {
          const result = await cleanupOldDeployments(supabase, { keep: 8, dryRun: req.query?.dry_run === '1' });
          return res.status(200).json(result);
        } catch (e) {
          await logSystemEvent(supabase, { level: 'error', source: 'cron-cleanup-deployments', message: e.message });
          return res.status(200).json({ success: false, error: e.message });
        }
      }
      return res.status(403).json({ error: 'Action non autorisée' });
    }

    // Test manuel du tirage hebdomadaire depuis le dashboard (session admin, sans
    // secret cron) : sert à vérifier tout de suite le format généré (brouillon +
    // aperçu) sans attendre le dimanche suivant. Distinct du bloc cron ci-dessus,
    // qui exige isCronRequest — une requête de session admin normale (verifyAdminAuth
    // déjà passé plus haut si on arrive jusqu'ici) ne peut jamais le satisfaire.
    if (!isCronRequest && req.method === 'GET' && req.query?.action === 'cron-tirage-hebdo') {
      return await runWeeklyTirageCron(supabase, res, { force: true });
    }

    // Test manuel de la purge des déploiements Vercel (session admin, sans secret
    // cron) : permet de vérifier le comportement (idéalement d'abord avec
    // ?dry_run=1) avant de faire confiance au cron quotidien non surveillé.
    if (!isCronRequest && req.method === 'GET' && req.query?.action === 'cron-cleanup-deployments') {
      try {
        const result = await cleanupOldDeployments(supabase, { keep: 8, dryRun: req.query?.dry_run === '1' });
        return res.status(200).json(result);
      } catch (e) {
        await logSystemEvent(supabase, { level: 'error', source: 'cron-cleanup-deployments', message: e.message });
        return res.status(200).json({ success: false, error: e.message });
      }
    }

    // Les actions "support-*" (utilisées par le dashboard Support technique) sont
    // gérées plus bas via le dispatch par ?section=. Sans cette exclusion, toute
    // requête POST tombait d'abord dans le gros bloc "actions sur abonnements"
    // ci-dessous, qui ne connaît que body.action — comme support-update/delete/
    // publish/reply n'envoient jamais ce champ, elles finissaient systématiquement
    // sur son "Action invalide" et n'atteignaient jamais leur vrai handler.
    const SUPPORT_POST_SECTIONS = ['support-update', 'support-publish', 'support-reply', 'support-delete', 'support-add-manual', 'compose-email', 'retours-classify', 'retours-publish'];
    const isSupportSectionPost = req.method === 'POST' && SUPPORT_POST_SECTIONS.includes(req.query?.section);

    // ── POST : actions sur abonnements ──
    if (req.method === 'POST' && !isSupportSectionPost) {
      const body = await new Promise((resolve, reject) => {
        let d = '';
        req.on('data', c => d += c);
        req.on('end', () => { try { resolve(d ? JSON.parse(d) : {}); } catch { resolve({}); } });
        req.on('error', reject);
      });

      // Action appelée par un service tiers (scénario Make) plutôt qu'une tâche interne :
      // authentifiée par son propre secret (MAKE_ASTRO_INGEST_SECRET), jamais par
      // CRON_SECRET — ce dernier protège aussi des actions bien plus sensibles (export de
      // données, réconciliation Stripe) qu'on ne veut pas exposer à un tiers externe.
      if (body.action === 'ingest-astro-reference-post') {
        const providedSecret = req.headers['x-astro-ingest-secret'] || '';
        if (!process.env.MAKE_ASTRO_INGEST_SECRET || providedSecret !== process.env.MAKE_ASTRO_INGEST_SECRET) {
          return res.status(403).json({ error: 'Action non autorisée' });
        }
        const postText = String(body.postText || '').trim();
        if (!postText) {
          return res.status(200).json({ success: false, error: 'postText manquant ou vide' });
        }
        const { error } = await supabase.from('astro_reference_posts').insert({
          source: body.source || 'allo_allo_mercure',
          post_text: postText.slice(0, 5000),
          post_url: body.postUrl || null,
          posted_at: body.postedAt || null
        });
        if (error) {
          await logSystemEvent(supabase, { level: 'error', source: 'make-astro-ingest', message: `Échec ingestion post de référence astro : ${error.message}` }).catch(() => {});
          return res.status(200).json({ success: false, error: error.message });
        }
        await logSystemEvent(supabase, { level: 'info', source: 'make-astro-ingest', message: `Post de référence astro ingéré (${body.source || 'allo_allo_mercure'})` }).catch(() => {});
        return res.status(200).json({ success: true });
      }

      // ── Action : (re)calculer la concordance Oracle ↔ Yi King d'un tirage (dashboard,
      // section tab-etude) — voir lib/structure/concordance-tirage.js. Normalement calculée
      // automatiquement après chaque tirage (api/tirages/send-email.js) ; ce bouton sert au
      // calcul initial sur les tirages antérieurs à cette fonctionnalité, et au recalcul.
      if ((body.action || req.query?.action) === 'compute-concordance') {
        const concordanceId = body.id || req.query?.id;
        if (!concordanceId) return res.status(400).json({ error: 'id requis' });

        const { data: tirageRow, error: tirageErr } = await supabase
          .from('tirages')
          .select('id, cartes, passerelles, intention, synthese, analyse_ia')
          .eq('id', concordanceId)
          .single();
        if (tirageErr) return res.status(404).json({ success: false, error: 'Tirage introuvable.' });

        const { calculerConcordanceTirage } = require('../../lib/structure/concordance-tirage.js');
        const result = await calculerConcordanceTirage({
          cartes: tirageRow.cartes,
          passerelles: tirageRow.passerelles,
          intention: tirageRow.intention,
          synthese: tirageRow.synthese,
          analyseIA: tirageRow.analyse_ia
        });
        if (!result) {
          return res.status(200).json({ success: false, message: "Calcul impossible (tirage incomplet, carte introuvable dans le deck actuel, ou modèle indisponible — réessayer dans un instant)." });
        }

        const { error: updErr } = await supabase
          .from('tirages')
          .update({ concordance_yiking: result, concordance_computed_at: new Date().toISOString() })
          .eq('id', concordanceId);
        if (updErr) return res.status(500).json({ success: false, error: updErr.message });

        return res.status(200).json({ success: true, data: result });
      }

      const { email, fullName, accessCode, expiresAt, subscriptionId, isFree } = body;
      // L'action peut arriver dans le corps OU dans l'URL (?action=...). Les boutons
      // "Envoyer test" du dashboard la passent en query — sans ce fallback, body.action
      // restait undefined et aucun de ces envois de mail n'aboutissait.
      const action = body.action || req.query?.action;

      // ── Action réservée aux tâches automatiques (cron quotidien) ──
      if (isCronRequest) {
        if (action === 'mr-check-deliveries') {
          return await checkMondialRelayDeliveries(supabase, res);
        }
        if (action === 'monthly-export-email') {
          if (!process.env.ADMIN_EMAIL) {
            return res.status(200).json({ success: false, message: 'ADMIN_EMAIL non configuré' });
          }
          const files = [];
          for (const table of EXPORTABLE_TABLES) {
            const rows = await fetchAllRows(supabase, table);
            files.push({ name: `${table}.csv`, content: rowsToCsv(rows) });
          }
          const sent = await sendExportEmail({ toEmail: process.env.ADMIN_EMAIL, files });
          return res.status(200).json({ success: sent });
        }
        return res.status(403).json({ error: 'Action non autorisée' });
      }

      if (action === 'create' && email) {
        const finalAccessCode = accessCode || ('ADMIN-' + Date.now().toString(36).toUpperCase());
        const cleanEmail = email.toLowerCase().trim();

        // Abonnement gratuit créé manuellement (offrir un mois à quelqu'un en direct, en
        // dehors du QR code du livret) : AUCUNE carte bancaire, jamais. La ligne
        // tore_subscriptions est activée tout de suite (is_free, expires_at = aujourd'hui +
        // N mois) ; contrairement au flux "Réparer l'accès", on ne crée PAS le compte
        // Supabase Auth ici — un email d'invitation (QR code + bouton) renvoie vers
        // /inscription, où le destinataire choisit lui-même son mot de passe. Comme la
        // ligne tore_subscriptions existe déjà à ce moment-là, api/waitlist.js (action
        // signup) ne fait alors que créer le compte, sans écraser expires_at.
        const months = isFree ? Math.max(1, parseInt(body.months, 10) || 1) : null;
        // Langue des emails de cet abonné (invitation puis rappels) : choisie dans le formulaire.
        const subLang = body.lang === 'en' ? 'en' : 'fr';
        let finalExpiresAt = expiresAt || null;
        if (isFree) {
          const d = new Date();
          d.setMonth(d.getMonth() + months);
          finalExpiresAt = d.toISOString();
        }

        const { error } = await supabase
          .from('tore_subscriptions')
          .upsert({
            email: cleanEmail,
            full_name: fullName || '',
            access_code: finalAccessCode,
            expires_at: finalExpiresAt,
            status: 'active',
            is_free: !!isFree,
            trial_source: isFree ? 'admin-gift' : undefined,
            lang: subLang,
            created_at: new Date().toISOString(),
            updated_at: new Date().toISOString()
          }, { onConflict: 'email' });
        if (error) throw error;

        let inviteEmailSent = false;
        if (isFree) {
          const claimUrl = `https://oradia.fr/inscription?email=${encodeURIComponent(cleanEmail)}&gift=1&months=${months}`;
          inviteEmailSent = await sendOracleGiftInviteEmail({
            toEmail: cleanEmail, toName: fullName || '', months, claimUrl, lang: subLang
          });
        }
        return res.status(200).json({ success: true, emailSent: inviteEmailSent });
      }

      // ── Saisie manuelle d'un don reçu en espèces (hors circuit Stripe) ──
      // La table donors exige stripe_session_id (UNIQUE NOT NULL) et un email valide
      // (contrainte CHECK) : on génère donc des valeurs synthétiques identifiables
      // plutôt que de modifier le schéma pour un cas d'usage marginal.
      if (action === 'add-cash-donation') {
        const { donorName, amount, donationDate, note } = body;
        const cleanName = (donorName || '').trim();
        if (!cleanName) return res.status(400).json({ error: 'Nom du donateur requis' });
        const amountNum = parseFloat(amount);
        if (!amountNum || amountNum <= 0) return res.status(400).json({ error: 'Montant invalide' });
        const dateIso = donationDate ? new Date(donationDate).toISOString() : new Date().toISOString();
        if (isNaN(new Date(dateIso).getTime())) return res.status(400).json({ error: 'Date invalide' });

        const uid = crypto.randomUUID();
        const sessionRef = `manual-cash-${uid}`;
        const { error } = await supabase.from('donors').insert({
          stripe_session_id: sessionRef,
          email: `dons-especes+${uid}@oradia.fr`,
          full_name: cleanName,
          // amount_total est stocké en EUROS (pas en centimes) depuis la migration
          // donors-amount-correction.sql — cf. formatCurrency() côté dashboard qui
          // affiche amount_total tel quel sans le diviser par 100.
          amount_total: amountNum,
          currency: 'eur',
          paid_status: 'completed',
          source: 'don-especes',
          metadata: { payment_method: 'especes', note: note || null, entered_manually: true },
          created_at: dateIso
        });
        if (error) throw error;
        // Visible dans la comptabilité comme les autres recettes — source distincte
        // 'don-especes' (et non 'don') pour que le calcul URSSAF sache l'exclure de
        // sa base (cet argent n'est pas déclaré, cf. décision explicite du fondateur).
        await supabase.from('transactions').insert({
          date: dateIso.split('T')[0],
          type: 'recette',
          category: 'don',
          description: `Don (espèces) — ${cleanName}`,
          amount: amountNum,
          source: 'don-especes',
          source_ref: sessionRef
        }).then(({ error: txError }) => { if (txError) console.error('[add-cash-donation] transactions insert:', txError.message); });
        return res.status(200).json({ success: true });
      }

      // ── Devis de fabrication en gros (onglet Devis & Coûts) ──
      if (action === 'create-quote' || action === 'update-quote') {
        const { id, supplierName, supplierId, contactInfo, quantity, unitCostEur, shippingCostEur, totalCostEur, quoteDate, validUntil, status, category, fileUrl, notes } = body;
        const cleanSupplier = (supplierName || '').trim();
        if (action === 'create-quote' && !cleanSupplier) return res.status(400).json({ error: 'Nom du fournisseur requis' });
        const validCategory = ['fabrication', 'expedition', 'piece_tirage'].includes(category) ? category : 'fabrication';
        const payload = {
          supplier_name: cleanSupplier || undefined,
          supplier_id: supplierId || null,
          contact_info: contactInfo ?? null,
          quantity: quantity !== undefined && quantity !== '' ? parseInt(quantity, 10) : null,
          unit_cost_eur: unitCostEur !== undefined && unitCostEur !== '' ? parseFloat(unitCostEur) : null,
          shipping_cost_eur: shippingCostEur !== undefined && shippingCostEur !== '' ? parseFloat(shippingCostEur) : null,
          total_cost_eur: totalCostEur !== undefined && totalCostEur !== '' ? parseFloat(totalCostEur) : null,
          quote_date: quoteDate || null,
          valid_until: validUntil || null,
          status: status || 'a_etudier',
          category: validCategory,
          file_url: fileUrl || null,
          notes: notes || null,
          updated_at: new Date().toISOString()
        };
        if (action === 'update-quote') {
          if (!id) return res.status(400).json({ error: 'id requis' });
          delete payload.supplier_name; // ne remplace le nom que s'il est explicitement fourni non-vide
          if (cleanSupplier) payload.supplier_name = cleanSupplier;
          const { error } = await supabase.from('manufacturing_quotes').update(payload).eq('id', id);
          if (error) throw error;
          return res.status(200).json({ success: true });
        }
        const { error } = await supabase.from('manufacturing_quotes').insert(payload);
        if (error) throw error;
        return res.status(200).json({ success: true });
      }

      if (action === 'delete-quote') {
        const { id } = body;
        if (!id) return res.status(400).json({ error: 'id requis' });
        const { error } = await supabase.from('manufacturing_quotes').delete().eq('id', id);
        if (error) throw error;
        return res.status(200).json({ success: true });
      }

      // ── Fournisseurs / imprimeurs (onglet Contacts > Fournisseurs) ──
      if (action === 'create-supplier' || action === 'update-supplier') {
        const { id, name, type, specialty, contactName, email, phone, address, city, notes } = body;
        const cleanName = (name || '').trim();
        if (action === 'create-supplier' && !cleanName) return res.status(400).json({ error: 'Nom du fournisseur requis' });
        const payload = {
          type: type === 'transporteur' ? 'transporteur' : 'fabricant',
          specialty: specialty || null,
          contact_name: contactName ?? null,
          email: email || null,
          phone: phone || null,
          address: address ?? null,
          city: city || null,
          notes: notes || null,
          updated_at: new Date().toISOString()
        };
        if (action === 'update-supplier') {
          if (!id) return res.status(400).json({ error: 'id requis' });
          if (cleanName) payload.name = cleanName;
          const { error } = await supabase.from('suppliers').update(payload).eq('id', id);
          if (error) throw error;
          return res.status(200).json({ success: true });
        }
        payload.name = cleanName;
        const { error } = await supabase.from('suppliers').insert(payload);
        if (error) throw error;
        return res.status(200).json({ success: true });
      }

      if (action === 'delete-supplier') {
        const { id } = body;
        if (!id) return res.status(400).json({ error: 'id requis' });
        const { error } = await supabase.from('suppliers').delete().eq('id', id);
        if (error) throw error;
        return res.status(200).json({ success: true });
      }

      // ── Devis/fichiers joints à une fiche fournisseur (historique horodaté) ──
      if (action === 'upload-supplier-file') {
        const { supplierId, fileName, fileData } = body;
        if (!supplierId) return res.status(400).json({ error: 'supplierId requis' });
        const m = String(fileData || '').match(/^data:([\w/.+-]+);base64,(.+)$/i);
        if (!m) return res.status(400).json({ error: 'Fichier invalide (attendu data URL base64)' });
        const mimeType = m[1];
        const buffer = Buffer.from(m[2], 'base64');
        if (buffer.length > 15 * 1024 * 1024) return res.status(400).json({ error: 'Fichier trop lourd (max 15 Mo)' });
        const ext = (mimeType.split('/')[1] || 'pdf').replace('jpeg', 'jpg');
        const safeName = (fileName || `devis.${ext}`).replace(/[^\w.\- ]/g, '_').slice(0, 120);
        const storagePath = `${supplierId}/${Date.now()}_${safeName}`;
        const { error: upErr } = await supabase.storage.from('supplier-files').upload(storagePath, buffer, { contentType: mimeType, upsert: false });
        if (upErr) return res.status(500).json({ error: 'Échec upload : ' + upErr.message });
        const { data: { publicUrl } } = supabase.storage.from('supplier-files').getPublicUrl(storagePath);
        const { error: insErr } = await supabase.from('supplier_files').insert({
          supplier_id: supplierId,
          file_name: safeName,
          storage_path: storagePath,
          file_url: publicUrl,
          file_size: buffer.length
        });
        if (insErr) throw insErr;
        return res.status(200).json({ success: true, url: publicUrl });
      }

      if (action === 'delete-supplier-file') {
        const { id } = body;
        if (!id) return res.status(400).json({ error: 'id requis' });
        const { data: fileRow, error: fetchErr } = await supabase.from('supplier_files').select('storage_path').eq('id', id).maybeSingle();
        if (fetchErr) throw fetchErr;
        if (fileRow?.storage_path) await supabase.storage.from('supplier-files').remove([fileRow.storage_path]);
        const { error } = await supabase.from('supplier_files').delete().eq('id', id);
        if (error) throw error;
        return res.status(200).json({ success: true });
      }

      // ── Factures jointes à une transaction (Comptabilité > Recettes & dépenses) ──
      // Bucket privé (contrairement à supplier-files) : une facture peut porter des
      // informations sensibles (SIRET, IBAN, adresse) — pas de publicUrl stockée,
      // l'accès passe uniquement par une URL signée à courte durée (action ci-dessous).
      if (action === 'upload-transaction-invoice') {
        const { transactionId, fileName, fileData } = body;
        if (!transactionId) return res.status(400).json({ error: 'transactionId requis' });
        const m = String(fileData || '').match(/^data:([\w/.+-]+);base64,(.+)$/i);
        if (!m) return res.status(400).json({ error: 'Fichier invalide (attendu data URL base64)' });
        const mimeType = m[1];
        const buffer = Buffer.from(m[2], 'base64');
        if (buffer.length > 15 * 1024 * 1024) return res.status(400).json({ error: 'Fichier trop lourd (max 15 Mo)' });
        const ext = (mimeType.split('/')[1] || 'pdf').replace('jpeg', 'jpg');
        const safeName = (fileName || `facture.${ext}`).replace(/[^\w.\- ]/g, '_').slice(0, 120);
        const storagePath = `${transactionId}/${Date.now()}_${safeName}`;
        const { error: upErr } = await supabase.storage.from('transaction-invoices').upload(storagePath, buffer, { contentType: mimeType, upsert: false });
        if (upErr) return res.status(500).json({ error: 'Échec upload : ' + upErr.message });
        const { error: insErr } = await supabase.from('transaction_invoices').insert({
          transaction_id: transactionId,
          file_name: safeName,
          storage_path: storagePath,
          file_size: buffer.length
        });
        if (insErr) throw insErr;
        return res.status(200).json({ success: true });
      }

      if (action === 'delete-transaction-invoice') {
        const { id } = body;
        if (!id) return res.status(400).json({ error: 'id requis' });
        const { data: fileRow, error: fetchErr } = await supabase.from('transaction_invoices').select('storage_path').eq('id', id).maybeSingle();
        if (fetchErr) throw fetchErr;
        if (fileRow?.storage_path) await supabase.storage.from('transaction-invoices').remove([fileRow.storage_path]);
        const { error } = await supabase.from('transaction_invoices').delete().eq('id', id);
        if (error) throw error;
        return res.status(200).json({ success: true });
      }

      if (action === 'get-transaction-invoice-url') {
        const { id } = body;
        if (!id) return res.status(400).json({ error: 'id requis' });
        const { data: fileRow, error: fetchErr } = await supabase.from('transaction_invoices').select('storage_path').eq('id', id).maybeSingle();
        if (fetchErr) throw fetchErr;
        if (!fileRow?.storage_path) return res.status(404).json({ error: 'Fichier introuvable' });
        const { data: signed, error: signErr } = await supabase.storage.from('transaction-invoices').createSignedUrl(fileRow.storage_path, 300);
        if (signErr) return res.status(500).json({ error: 'Échec génération du lien : ' + signErr.message });
        return res.status(200).json({ success: true, url: signed.signedUrl });
      }

      // ── Partenaires / magasins potentiels (onglet Partenaires) ──
      if (action === 'create-partner' || action === 'update-partner') {
        const { id, storeName, contactName, email, phone, address, city, status, lastContactDate, nextContactDate, notes, pricingTier, customPrice } = body;
        const cleanStore = (storeName || '').trim();
        if (action === 'create-partner' && !cleanStore) return res.status(400).json({ error: 'Nom du magasin requis' });
        const payload = {
          contact_name: contactName ?? null,
          email: email || null,
          phone: phone || null,
          address: address ?? null,
          city: city || null,
          status: status || 'a_contacter',
          last_contact_date: lastContactDate || null,
          next_contact_date: nextContactDate || null,
          notes: notes || null,
          pricing_tier: pricingTier || 'a_definir',
          custom_price: (customPrice !== undefined && customPrice !== null && customPrice !== '') ? Number(customPrice) : null,
          updated_at: new Date().toISOString()
        };
        if (action === 'update-partner') {
          if (!id) return res.status(400).json({ error: 'id requis' });
          if (cleanStore) payload.store_name = cleanStore;
          const { error } = await supabase.from('retail_partners').update(payload).eq('id', id);
          if (error) throw error;
          return res.status(200).json({ success: true });
        }
        payload.store_name = cleanStore;
        const { error } = await supabase.from('retail_partners').insert(payload);
        if (error) throw error;
        return res.status(200).json({ success: true });
      }

      if (action === 'delete-partner') {
        const { id } = body;
        if (!id) return res.status(400).json({ error: 'id requis' });
        const { error } = await supabase.from('retail_partners').delete().eq('id', id);
        if (error) throw error;
        return res.status(200).json({ success: true });
      }

      // ── Logistique & import (onglet du même nom), app_settings clé logistics_import ──
      // Session admin exigée explicitement : jamais accessible via le chemin « cron ».
      if (action === 'save-logistics-import') {
        verifyAdminAuth(req);
        const raw = body.data;
        if (!raw || typeof raw !== 'object' || JSON.stringify(raw).length > 120000) {
          return res.status(400).json({ error: 'Données invalides ou trop volumineuses' });
        }
        const value = sanitizeLogistics(raw);
        const { error } = await supabase.from('app_settings')
          .upsert({ key: LOGI_KEY, value, updated_at: new Date().toISOString() }, { onConflict: 'key' });
        if (error) throw error;
        return res.status(200).json({ success: true, data: value });
      }

      // ── Informations entreprise + RIB (Paramètres > Entreprise), app_settings clé company_info ──
      if (action === 'save-company-info') {
        const fields = ['nom', 'marque', 'statutJuridique', 'siret', 'codeApe', 'adresse', 'email', 'telephone', 'banque', 'iban', 'bic'];
        const value = {};
        for (const f of fields) value[f] = String(body[f] || '').trim().slice(0, 200);
        const { error } = await supabase.from('app_settings')
          .upsert({ key: 'company_info', value, updated_at: new Date().toISOString() }, { onConflict: 'key' });
        if (error) throw error;
        return res.status(200).json({ success: true });
      }

      // ── Solde bancaire (onglet Comptabilité), app_settings clé bank_balance ──
      // Saisi à la main depuis le relevé en ligne : montant en euros, date du relevé, note facultative.
      if (action === 'save-bank-balance') {
        verifyAdminAuth(req);
        const montant = Number(String(body.montant ?? '').replace(',', '.').replace(/\s/g, ''));
        const date = String(body.date || '').slice(0, 10);
        if (!Number.isFinite(montant) || Math.abs(montant) > 1e9) return res.status(400).json({ error: 'Montant invalide' });
        if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || Number.isNaN(Date.parse(date))) return res.status(400).json({ error: 'Date invalide' });
        const value = { montant: Math.round(montant * 100) / 100, date, note: String(body.note || '').trim().slice(0, 200) };
        const { error } = await supabase.from('app_settings')
          .upsert({ key: 'bank_balance', value, updated_at: new Date().toISOString() }, { onConflict: 'key' });
        if (error) throw error;
        return res.status(200).json({ success: true, data: value });
      }

      // ── Grille tarifaire revendeurs (ligne unique, id=1) ──
      if (action === 'save-reseller-pricing') {
        const { prixPublic, remise3exPct, remise10exPct, commissionDepotPct } = body;
        const { error } = await supabase
          .from('reseller_pricing_settings')
          .update({
            prix_public: Number(prixPublic),
            remise_3ex_pct: Number(remise3exPct),
            remise_10ex_pct: Number(remise10exPct),
            commission_depot_pct: Number(commissionDepotPct),
            updated_at: new Date().toISOString()
          })
          .eq('id', 1);
        if (error) throw error;
        return res.status(200).json({ success: true });
      }

      // ── Historique de notes horodatées pour un partenaire (RDV, relances) ──
      if (action === 'add-partner-note') {
        const { partnerId, noteDate, content } = body;
        const cleanContent = (content || '').trim();
        if (!partnerId) return res.status(400).json({ error: 'partnerId requis' });
        if (!cleanContent) return res.status(400).json({ error: 'Contenu requis' });
        const { error } = await supabase.from('partner_notes').insert({
          partner_id: partnerId,
          note_date: noteDate || new Date().toISOString().slice(0, 10),
          content: cleanContent
        });
        if (error) throw error;
        return res.status(200).json({ success: true });
      }

      if (action === 'delete-partner-note') {
        const { id } = body;
        if (!id) return res.status(400).json({ error: 'id requis' });
        const { error } = await supabase.from('partner_notes').delete().eq('id', id);
        if (error) throw error;
        return res.status(200).json({ success: true });
      }

      if (action === 'revoke' && subscriptionId) {
        const { error } = await supabase
          .from('tore_subscriptions')
          .update({ status: 'revoked', updated_at: new Date().toISOString() })
          .eq('id', subscriptionId);
        if (error) throw error;
        return res.status(200).json({ success: true });
      }

      // Suppression définitive de la ligne tore_subscriptions (accès membre retiré, ligne
      // disparue du dashboard). Le compte Supabase Auth et l'historique des tirages ne
      // sont pas touchés. Refusée tant que l'abonnement Stripe est encore vivant, sinon
      // l'abonné continuerait d'être prélevé sans plus aucun accès : annuler d'abord
      // dans Stripe (ou attendre la fin de la période).
      if (action === 'delete-subscription' && subscriptionId) {
        const { data: subRow, error: fetchErr } = await supabase
          .from('tore_subscriptions')
          .select('id, email, status, stripe_subscription_id')
          .eq('id', subscriptionId)
          .maybeSingle();
        if (fetchErr) throw fetchErr;
        if (!subRow) return res.status(404).json({ error: 'Abonnement introuvable (déjà supprimé ?)' });

        if (subRow.stripe_subscription_id) {
          if (!process.env.STRIPE_SECRET_KEY) return res.status(500).json({ error: "STRIPE_SECRET_KEY manquante : impossible de vérifier l'abonnement Stripe" });
          try {
            const stripe = require('stripe')(process.env.STRIPE_SECRET_KEY);
            const sub = await stripe.subscriptions.retrieve(subRow.stripe_subscription_id);
            if (['active', 'trialing', 'past_due', 'unpaid', 'incomplete'].includes(sub.status)) {
              return res.status(409).json({ error: `L'abonnement Stripe de ${subRow.email} est encore ${sub.status === 'active' ? 'actif' : sub.status} : il serait prélevé sans accès. Annule-le d'abord dans Stripe (Abonnements), puis supprime-le ici.` });
            }
          } catch (e) {
            if (e.code !== 'resource_missing') {
              console.error('[delete-subscription] stripe:', e.message);
              return res.status(502).json({ error: 'Vérification Stripe impossible : ' + e.message });
            }
          }
        }

        const { error: delErr } = await supabase.from('tore_subscriptions').delete().eq('id', subscriptionId);
        if (delErr) throw delErr;
        await logSystemEvent(supabase, {
          level: 'warn', source: 'admin-delete-subscription',
          message: `Abonnement supprimé depuis le dashboard : ${subRow.email} (statut ${subRow.status})`,
          details: { subscription_id: subRow.id, stripe_subscription_id: subRow.stripe_subscription_id || null }
        }).catch(() => {});
        return res.status(200).json({ success: true });
      }

      if (action === 'set-expiry' && subscriptionId) {
        const newExpiresAt = body.expiresAt || null;
        const { data: subRow, error: fetchErr } = await supabase
          .from('tore_subscriptions')
          .select('stripe_subscription_id')
          .eq('id', subscriptionId)
          .single();
        if (fetchErr) throw fetchErr;

        const { error } = await supabase
          .from('tore_subscriptions')
          .update({ expires_at: newExpiresAt, updated_at: new Date().toISOString() })
          .eq('id', subscriptionId);
        if (error) throw error;

        // Repousse aussi la prochaine facturation Stripe pour que le prélèvement
        // ne tombe pas avant la nouvelle échéance accordée (ex : mois offert en
        // dédommagement). Sans ça, seule la date affichée dans Supabase change et
        // Stripe continue de prélever sur son propre cycle.
        let stripeSynced = false;
        let stripeError = null;
        if (newExpiresAt && subRow?.stripe_subscription_id && process.env.STRIPE_SECRET_KEY) {
          const trialEndUnix = Math.floor(new Date(newExpiresAt).getTime() / 1000);
          const nowUnix = Math.floor(Date.now() / 1000);
          if (trialEndUnix > nowUnix) {
            try {
              const stripe = require('stripe')(process.env.STRIPE_SECRET_KEY);
              await stripe.subscriptions.update(subRow.stripe_subscription_id, {
                trial_end: trialEndUnix,
                proration_behavior: 'none'
              });
              stripeSynced = true;
            } catch (e) {
              stripeError = e.message;
              console.error('[set-expiry] stripe sync error:', e.message);
            }
          }
        }
        return res.status(200).json({ success: true, stripeSynced, stripeError });
      }

      if (action === 'upgrade_plan' && subscriptionId) {
        const newPlan = body.plan || 'complet';
        const { error } = await supabase
          .from('tore_subscriptions')
          .update({ plan: newPlan, updated_at: new Date().toISOString() })
          .eq('id', subscriptionId);
        if (error) throw error;
        return res.status(200).json({ success: true, plan: newPlan });
      }

      if (action === 'resend_code' && subscriptionId) {
        return res.status(200).json({ success: true, emailSent: false, message: 'Fonction email non configurée' });
      }

      // ── Réparer l'accès d'un abonné (compte Supabase Auth manquant ou cassé) ──
      // Cas typique : un paiement Stripe a bien abouti mais le webhook n'a jamais
      // créé le compte membre (ou l'a créé avec un mot de passe qui n'a pas pu être
      // communiqué au client). On ne touche pas à l'abonnement lui-même (déjà actif
      // dans tore_subscriptions, sinon il ne serait pas listé ici) — on répare
      // uniquement l'accès au compte :
      //   - le compte Supabase Auth n'existe pas encore → on le crée avec un mot de
      //     passe provisoire (comme au premier abonnement) et on l'envoie par email
      //   - le compte existe déjà → on génère un lien de réinitialisation à usage
      //     unique (jamais de mot de passe en clair pour un compte qui existe déjà,
      //     on ne peut pas savoir si le mot de passe qu'on enverrait serait le bon)
      if (action === 'repair-access' && subscriptionId) {
        const { data: sub, error: subFetchError } = await supabase
          .from('tore_subscriptions')
          .select('email, full_name, plan, lang')
          .eq('id', subscriptionId)
          .single();
        if (subFetchError || !sub?.email) {
          return res.status(404).json({ error: 'Abonnement introuvable' });
        }

        const cleanEmail = sub.email.toLowerCase().trim();
        let tempPassword = null;
        let resetLink = null;
        let mode = null;

        // On tente d'abord un lien de récupération : s'il réussit, le compte existe déjà.
        const { data: linkData, error: linkErr } = await supabase.auth.admin.generateLink({
          type: 'recovery',
          email: cleanEmail,
          options: { redirectTo: 'https://oradia.fr/member/reset-password.html' }
        });

        if (!linkErr && linkData?.properties?.action_link) {
          resetLink = linkData.properties.action_link;
          mode = 'reset-link';
        } else {
          // Le compte n'existe probablement pas encore : on le crée avec un mot de
          // passe provisoire, à changer obligatoirement à la 1ère connexion.
          tempPassword = crypto.randomBytes(8).toString('hex');
          const { error: createErr } = await supabase.auth.admin.createUser({
            email: cleanEmail,
            password: tempPassword,
            email_confirm: true,
            user_metadata: {
              full_name: sub.full_name || '',
              subscription_type: 'tore',
              subscription_active: true,
              must_change_password: true,
              lang: sub.lang === 'en' ? 'en' : 'fr' // langue de l'email Supabase de réinitialisation
            }
          });
          if (createErr) {
            console.error('[repair-access] createUser error:', createErr.message);
            return res.status(500).json({ error: `Impossible de créer ou récupérer le compte : ${createErr.message}` });
          }
          mode = 'temp-password';
        }

        // Séparé (colonne ajoutée par une migration facultative) : si absente, ne bloque
        // pas la réparation d'accès, juste l'indicateur dashboard reste inactif.
        if (mode === 'temp-password') {
          const { error: mcpErr } = await supabase
            .from('tore_subscriptions')
            .update({ must_change_password: true })
            .eq('id', subscriptionId);
          if (mcpErr) console.error('[repair-access] must_change_password update (migration appliquée ?):', mcpErr.message);
        }

        const emailSent = await sendToreSubscriptionEmail({
          toEmail: cleanEmail,
          toName: sub.full_name || '',
          tempPassword,
          resetLink,
          plan: sub.plan || 'complet',
          lang: sub.lang // email de réparation dans la langue de l'abonné
        });

        return res.status(200).json({ success: true, emailSent, mode });
      }

      // Renvoi manuel du mail de check-in "vous n'avez pas fait de tirage" pour UN abonné
      // (bouton dédié dans l'onglet Abonnements). force=true : envoie même si déjà notifié
      // ou même si un tirage a depuis été détecté — décision volontaire de l'admin.
      if (action === 'send-checkin-email' && subscriptionId) {
        try {
          const r = await sendToreCheckinForSubscription(supabase, subscriptionId, { force: true });
          if (!r.sent) return res.status(502).json({ error: `Envoi échoué (${r.reason})` });
          return res.status(200).json({ success: true, ...r });
        } catch (e) {
          return res.status(500).json({ error: e.message });
        }
      }

      // "Se connecter en tant que" un abonné, pour tester son espace membre sans jamais
      // manipuler ni afficher de mot de passe. Génère un lien de connexion à usage unique
      // (magiclink) — le lien lui-même est sensible (il connecte quiconque le possède),
      // donc il n'est renvoyé qu'une fois au dashboard et jamais stocké côté serveur.
      if (action === 'login-as' && subscriptionId) {
        const { data: sub, error: subFetchError } = await supabase
          .from('tore_subscriptions')
          .select('email')
          .eq('id', subscriptionId)
          .single();
        if (subFetchError || !sub?.email) {
          return res.status(404).json({ error: 'Abonnement introuvable' });
        }
        const { data: linkData, error: linkErr } = await supabase.auth.admin.generateLink({
          type: 'magiclink',
          email: sub.email,
          // Passe par login.html, qui sait convertir la session Supabase native du lien en
          // session maison (oradia_member_session) — sans ça, les pages membre ne
          // reconnaissent pas l'utilisateur comme connecté et le renvoient se connecter.
          options: { redirectTo: 'https://oradia.fr/member/login.html?returnTo=dashboard.html' }
        });
        if (linkErr || !linkData?.properties?.action_link) {
          return res.status(500).json({ error: linkErr?.message || 'Lien introuvable — le compte existe-t-il ?' });
        }
        return res.status(200).json({ success: true, link: linkData.properties.action_link });
      }

      // Marquer une précommande comme expédiée — envoie automatiquement
      // l'email "commande en chemin" au client (remplace l'ancien envoi manuel).
      if (action === 'mark-shipped' && body.orderId && body.trackingNumber) {
        const { data: order, error: fetchError } = await supabase
          .from('preorders')
          .select('*')
          .eq('id', body.orderId)
          .maybeSingle();

        if (fetchError) throw fetchError;
        if (!order) return res.status(404).json({ error: 'Commande introuvable' });

        const { error: updateError } = await supabase
          .from('preorders')
          .update({
            shipping_status: 'shipped',
            tracking_number: body.trackingNumber,
            shipment_number: body.shipmentNumber || null,
            shipped_at: new Date().toISOString()
          })
          .eq('id', body.orderId);
        if (updateError) throw updateError;

        let emailSent = false;
        if (order.email) {
          emailSent = await sendShippingEmail({
            toEmail: order.email,
            toName: order.full_name || 'Client ORADIA',
            trackingNumber: body.trackingNumber
          });
        }

        return res.status(200).json({ success: true, emailSent });
      }

      // Supprime une précommande — utilisé notamment pour les doublons restés "en attente"
      // quand un client a retenté son paiement et qu'une seconde commande, elle, a bien
      // abouti (auquel cas la commande en attente n'a plus lieu d'être et ne doit jamais
      // déclencher de relance).
      if (action === 'delete-preorder' && body.orderId) {
        const { error: delError } = await supabase.from('preorders').delete().eq('id', body.orderId);
        if (delError) throw delError;
        return res.status(200).json({ success: true });
      }

      // Marquer une précommande comme payée manuellement + renvoyer l'email de confirmation.
      // Utilisé quand le webhook Stripe a échoué (paid_status reste 'pending' malgré le paiement réel).
      if (action === 'mark-paid' && body.orderId) {
        const { data: order, error: fetchError } = await supabase
          .from('preorders')
          .select('*')
          .eq('id', body.orderId)
          .maybeSingle();
        if (fetchError) throw fetchError;
        if (!order) return res.status(404).json({ error: 'Commande introuvable' });

        const { error: updateError } = await supabase
          .from('preorders')
          .update({ paid_status: 'completed', updated_at: new Date().toISOString() })
          .eq('id', body.orderId);
        if (updateError) throw updateError;

        let emailSent = false;
        if (order.email) {
          emailSent = await sendBrevoEmail({
            toEmail: order.email,
            toName: order.full_name || 'Ami(e) d\'ORADIA',
            offer: order.offer,
            amountTotal: Number(order.amount_total || 0).toFixed(2),
            items: order.items,
            shipping: shippingFromOrder(order)
          });
          if (emailSent) {
            await supabase.from('preorders')
              .update({ email_sent_at: new Date().toISOString() })
              .eq('id', body.orderId);
          }
        }

        return res.status(200).json({ success: true, emailSent });
      }

      // Notifier le client que sa commande en main propre est prête.
      if (action === 'mark-ready' && body.orderId) {
        const { data: order, error: fetchError } = await supabase
          .from('preorders')
          .select('email, full_name')
          .eq('id', body.orderId)
          .maybeSingle();
        if (fetchError) throw fetchError;
        if (!order) return res.status(404).json({ error: 'Commande introuvable' });

        const { error: updateError } = await supabase
          .from('preorders')
          .update({ ready_at: new Date().toISOString() })
          .eq('id', body.orderId);
        if (updateError) throw updateError;

        const emailSent = await sendReadyEmail({
          toEmail: order.email,
          toName: order.full_name || ''
        });

        return res.status(200).json({ success: true, emailSent });
      }

      // Marquer une précommande comme livrée — clôture la commande.
      if (action === 'mark-delivered' && body.orderId) {
        const { error: updateError } = await supabase
          .from('preorders')
          .update({
            shipping_status: 'delivered',
            delivered_at: new Date().toISOString()
          })
          .eq('id', body.orderId);
        if (updateError) throw updateError;

        return res.status(200).json({ success: true });
      }

      // Remboursement en masse via Stripe — utilisé le jour de l'échéance de précommande
      // si l'objectif n'est pas atteint (garantie affichée sur la page précommande).
      // Ne se déclenche jamais tout seul : c'est un outil que l'admin actionne à la main,
      // sur une sélection explicite de commandes, avec confirmation obligatoire.
      // Idempotent : une commande déjà remboursée (chez nous ou côté Stripe) est resignalée
      // sans générer une seconde demande de remboursement.
      if (action === 'bulk-refund-preorders') {
        const orderIds = Array.isArray(body.orderIds) ? body.orderIds : [];
        if (!body.confirm) {
          return res.status(400).json({ error: 'Confirmation requise (confirm: true).' });
        }
        if (orderIds.length === 0) {
          return res.status(400).json({ error: 'Aucune commande sélectionnée.' });
        }
        if (orderIds.length > 100) {
          return res.status(400).json({ error: 'Maximum 100 commandes par lot — relance l\'opération en plusieurs fois.' });
        }
        if (!process.env.STRIPE_SECRET_KEY) {
          return res.status(500).json({ error: 'STRIPE_SECRET_KEY manquant.' });
        }
        const stripe = require('stripe')(process.env.STRIPE_SECRET_KEY);

        const { data: orders, error: fetchError } = await supabase
          .from('preorders')
          .select('*')
          .in('id', orderIds);
        if (fetchError) throw fetchError;

        const results = [];
        for (const orderId of orderIds) {
          const order = (orders || []).find(o => o.id === orderId);
          if (!order) {
            results.push({ orderId, ok: false, skipped: true, reason: 'Commande introuvable' });
            continue;
          }
          if (order.refunded_at) {
            results.push({ orderId, email: order.email, ok: true, skipped: true, reason: 'Déjà remboursée' });
            continue;
          }
          if (order.paid_status !== 'completed') {
            results.push({ orderId, email: order.email, ok: false, skipped: true, reason: 'Commande non payée' });
            continue;
          }
          if (!order.payment_intent_id) {
            results.push({ orderId, email: order.email, ok: false, skipped: true, reason: 'Aucun paiement Stripe associé (commande marquée payée manuellement ?)' });
            continue;
          }

          try {
            let refund;
            try {
              refund = await stripe.refunds.create({ payment_intent: order.payment_intent_id });
            } catch (stripeError) {
              // Déjà remboursé côté Stripe (ex: fait manuellement dans le dashboard Stripe) :
              // on aligne quand même notre base plutôt que de le compter en échec.
              if (stripeError.code === 'charge_already_refunded') {
                // order.amount_total est stocké en euros (voir api/stripe-webhook.js) —
                // reconverti en centimes pour rester cohérent avec refund.amount (Stripe = centimes).
                refund = { id: null, amount: Math.round((order.amount_total || 0) * 100) };
              } else {
                throw stripeError;
              }
            }

            const { error: updateError } = await supabase
              .from('preorders')
              .update({
                paid_status: 'refunded',
                refunded_at: new Date().toISOString(),
                refund_id: refund.id,
                refund_amount_cents: refund.amount,
                updated_at: new Date().toISOString()
              })
              .eq('id', orderId);
            if (updateError) throw updateError;

            let emailSent = false;
            if (order.email) {
              emailSent = await sendRefundEmail({
                toEmail: order.email,
                toName: order.full_name || '',
                offer: order.offer,
                amountEur: Number((refund.amount ?? order.amount_total ?? 0) / 100).toFixed(2)
              });
              if (emailSent) {
                await supabase.from('preorders')
                  .update({ refund_email_sent_at: new Date().toISOString() })
                  .eq('id', orderId);
              }
            }

            results.push({ orderId, email: order.email, ok: true, refundId: refund.id, emailSent });
          } catch (err) {
            results.push({ orderId, email: order.email, ok: false, reason: err.message });
          }
        }

        return res.status(200).json({
          success: true,
          refundedCount: results.filter(r => r.ok && !r.skipped).length,
          alreadyRefundedCount: results.filter(r => r.ok && r.skipped).length,
          failedCount: results.filter(r => !r.ok).length,
          results
        });
      }

      // ── Contacts newsletter : ajout manuel depuis le dashboard ──
      if (action === 'add-contact') {
        const contactEmail = (body.email || '').toLowerCase().trim();
        if (!contactEmail) return res.status(400).json({ error: 'Email requis' });

        const tags = Array.isArray(body.tags) && body.tags.length ? body.tags : ['general'];
        const { data, error } = await supabase
          .from('newsletter_contacts')
          .upsert({
            email: contactEmail,
            full_name: (body.full_name || '').trim() || null,
            notes: (body.notes || '').trim() || null,
            phone: (body.phone || '').trim() || null,
            company: (body.company || '').trim() || null,
            address: (body.address || '').trim() || null,
            tags,
            source: 'manuel',
            status: 'active'
          }, { onConflict: 'email' })
          .select()
          .single();
        if (error) throw error;
        await syncContactToBrevo(supabase, process.env.BREVO_API_KEY, data);
        return res.status(200).json({ success: true, data });
      }

      // ── Contacts newsletter : mise à jour (tags, nom, notes, statut) ──
      if (action === 'update-contact') {
        const { id } = body;
        if (!id) return res.status(400).json({ error: 'id requis' });

        const updates = {};
        if (body.tags !== undefined) updates.tags = Array.isArray(body.tags) ? body.tags : [];
        if (body.full_name !== undefined) updates.full_name = (body.full_name || '').trim() || null;
        if (body.notes !== undefined) updates.notes = (body.notes || '').trim() || null;
        if (body.status !== undefined) updates.status = body.status;
        if (body.phone !== undefined) updates.phone = (body.phone || '').trim() || null;
        if (body.company !== undefined) updates.company = (body.company || '').trim() || null;
        if (body.address !== undefined) updates.address = (body.address || '').trim() || null;

        // Changement d'adresse email : validation + déplacement dans Brevo (liste 5)
        let oldEmail = null;
        if (body.email !== undefined) {
          const newEmail = (body.email || '').trim().toLowerCase();
          if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(newEmail)) {
            return res.status(400).json({ error: 'Adresse email invalide' });
          }
          const { data: cur } = await supabase
            .from('newsletter_contacts').select('email').eq('id', id).maybeSingle();
          if (cur && cur.email && newEmail !== cur.email.toLowerCase()) {
            // Refuser si l'email est déjà utilisé par un autre contact
            const { data: dup } = await supabase
              .from('newsletter_contacts').select('id').ilike('email', newEmail).neq('id', id).limit(1);
            if (Array.isArray(dup) && dup.length > 0) {
              return res.status(409).json({ error: 'Cet email est déjà utilisé par un autre contact' });
            }
            updates.email = newEmail;
            oldEmail = cur.email;
          }
        }

        const { data, error } = await supabase
          .from('newsletter_contacts')
          .update(updates)
          .eq('id', id)
          .select()
          .single();
        if (error) {
          if (error.code === '23505') return res.status(409).json({ error: 'Cet email est déjà utilisé par un autre contact' });
          throw error;
        }

        // Déplacement Brevo si l'email a changé : on retire l'ancien de la liste 5,
        // puis on (re)synchronise le nouveau selon son statut/catégorie.
        const BREVO_API_KEY = process.env.BREVO_API_KEY;
        if (oldEmail && BREVO_API_KEY) {
          try {
            await fetch('https://api.brevo.com/v3/contacts/lists/5/contacts/remove', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json', 'api-key': BREVO_API_KEY },
              body: JSON.stringify({ emails: [oldEmail] })
            });
          } catch (_) {}
        }
        if (oldEmail || updates.tags !== undefined) {
          await syncContactToBrevo(supabase, BREVO_API_KEY, data);
        }
        return res.status(200).json({ success: true, emailChanged: !!oldEmail });
      }

      // ── Bêta app mobile : envoie le vrai lien Play Store et retire le tag "en attente" ──
      // À utiliser SEULEMENT après avoir ajouté la personne à la main au groupe Google
      // utilisé par la piste "Tests fermés" (voir lib/app-beta-access-email.js) — sinon
      // elle atterrit sur "Élément introuvable" malgré l'email.
      if (action === 'send-beta-access') {
        const { id } = body;
        if (!id) return res.status(400).json({ error: 'id requis' });

        const { data: contact, error: fetchErr } = await supabase
          .from('newsletter_contacts')
          .select('id, email, full_name, tags')
          .eq('id', id)
          .maybeSingle();
        if (fetchErr) throw fetchErr;
        if (!contact) return res.status(404).json({ error: 'Contact introuvable' });

        const sent = await sendAppBetaAccessEmail({ email: contact.email, name: contact.full_name });
        if (!sent) return res.status(502).json({ error: "Échec de l'envoi de l'email (config Brevo ou erreur API)" });

        const newTags = (contact.tags || [])
          .filter(t => t !== 'beta-app-en-attente')
          .concat('beta-app-envoye');
        const { error: updErr } = await supabase
          .from('newsletter_contacts')
          .update({ tags: Array.from(new Set(newTags)) })
          .eq('id', contact.id);
        if (updErr) console.warn('[send-beta-access] tag update failed:', updErr.message);

        return res.status(200).json({ success: true });
      }

      // ── Contacts newsletter : désinscription manuelle (garde le contact, le retire de la liste 5) ──
      if (action === 'unsubscribe-contact') {
        const { id, email } = body;
        if (!id && !email) return res.status(400).json({ error: 'id ou email requis' });

        let q = supabase.from('newsletter_contacts').select('id, email, tags');
        q = id ? q.eq('id', id) : q.ilike('email', (email || '').toLowerCase().trim());
        const { data: contact, error: fetchErr } = await q.maybeSingle();
        if (fetchErr) throw fetchErr;
        if (!contact) return res.status(404).json({ error: 'Contact introuvable' });

        // Retire la catégorie "general" (elle est ce qui déclenche l'appartenance à la liste 5)
        const newTags = (contact.tags || []).filter(t => t !== 'general');

        const { error: updErr } = await supabase
          .from('newsletter_contacts')
          .update({
            status: 'unsubscribed',
            brevo_synced: false,
            unsubscribed_at: new Date().toISOString(),
            tags: newTags
          })
          .eq('id', contact.id);
        if (updErr) throw updErr;

        // Désinscription réelle dans Brevo : blacklist (emailBlacklisted:true) ET retrait
        // de la liste 5. Ce qui compte à l'envoi, c'est l'appartenance à la liste 5 (les
        // campagnes ciblent listIds:[5]). On vérifie donc EXPLICITEMENT les deux appels.
        let brevoRemoved = false;
        let blacklistStatus = null, blacklistBody = '';
        let listStatus = null, listBody = '';
        const BREVO_API_KEY = process.env.BREVO_API_KEY;
        if (contact.email && BREVO_API_KEY) {
          // 1) Blacklist
          try {
            const rb = await fetch(`https://api.brevo.com/v3/contacts/${encodeURIComponent(contact.email)}`, {
              method: 'PUT',
              headers: { 'Content-Type': 'application/json', 'api-key': BREVO_API_KEY },
              body: JSON.stringify({ emailBlacklisted: true })
            });
            blacklistStatus = rb.status;
            if (!(rb.ok || rb.status === 204)) blacklistBody = (await rb.text().catch(() => '')).slice(0, 300);
          } catch (e) { blacklistStatus = 'exception'; blacklistBody = e.message; }
          // 2) Retrait de la liste 5
          try {
            const rl = await fetch('https://api.brevo.com/v3/contacts/lists/5/contacts/remove', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json', 'api-key': BREVO_API_KEY },
              body: JSON.stringify({ emails: [contact.email] })
            });
            listStatus = rl.status;
            listBody = (await rl.text().catch(() => '')).slice(0, 300);
          } catch (e) { listStatus = 'exception'; listBody = e.message; }

          // Succès si le blacklist a pris (204/OK ou 404 = déjà absent) OU si le retrait a réussi.
          const blOk = blacklistStatus === 204 || blacklistStatus === 200 || blacklistStatus === 404;
          const listOk = listStatus === 201 || listStatus === 204 || listStatus === 200;
          brevoRemoved = blOk || listOk;
        }
        const brevoDetail = BREVO_API_KEY
          ? `blacklist=${blacklistStatus}${blacklistBody ? '('+blacklistBody+')' : ''} · liste5-remove=${listStatus}${listBody ? '('+listBody+')' : ''}`
          : 'BREVO_API_KEY absente côté serveur';
        await logSystemEvent(supabase, { level: brevoRemoved ? 'info' : 'error', source: 'unsubscribe-contact', method: 'POST', path: '/api/admin/data', status_code: 200, message: `Désinscription ${contact.email} — ${brevoRemoved ? 'OK' : 'ÉCHEC Brevo'}`, details: { brevoDetail } });

        return res.status(200).json({ success: true, brevoRemoved, brevoDetail });
      }

      // ── Contacts newsletter : réinscription (annule un blacklist Brevo / statut unsubscribed) ──
      if (action === 'resubscribe-contact') {
        const { id, email } = body;
        if (!id && !email) return res.status(400).json({ error: 'id ou email requis' });

        let q = supabase.from('newsletter_contacts').select('id, email, tags');
        q = id ? q.eq('id', id) : q.ilike('email', (email || '').toLowerCase().trim());
        const { data: contact, error: fetchErr } = await q.maybeSingle();
        if (fetchErr) throw fetchErr;
        if (!contact) return res.status(404).json({ error: 'Contact introuvable' });

        // Remet la catégorie "general" si absente (c'est elle qui déclenche l'appartenance à la liste 5)
        const newTags = (contact.tags || []).includes('general') ? contact.tags : [...(contact.tags || []), 'general'];

        // Réinscription réelle dans Brevo : retire le blacklist ET rajoute à la liste 5.
        let brevoRestored = false;
        let unblacklistStatus = null, unblacklistBody = '';
        let listStatus = null, listBody = '';
        const BREVO_API_KEY = process.env.BREVO_API_KEY;
        if (contact.email && BREVO_API_KEY) {
          // 1) Retrait du blacklist
          try {
            const rb = await fetch(`https://api.brevo.com/v3/contacts/${encodeURIComponent(contact.email)}`, {
              method: 'PUT',
              headers: { 'Content-Type': 'application/json', 'api-key': BREVO_API_KEY },
              body: JSON.stringify({ emailBlacklisted: false })
            });
            unblacklistStatus = rb.status;
            if (!(rb.ok || rb.status === 204)) unblacklistBody = (await rb.text().catch(() => '')).slice(0, 300);
          } catch (e) { unblacklistStatus = 'exception'; unblacklistBody = e.message; }
          // 2) Ajout à la liste 5 (crée le contact dans Brevo si besoin)
          try {
            const rl = await fetch('https://api.brevo.com/v3/contacts', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json', 'api-key': BREVO_API_KEY },
              body: JSON.stringify({ email: contact.email, listIds: [5], updateEnabled: true })
            });
            listStatus = rl.status;
            if (!(rl.ok || rl.status === 204)) listBody = (await rl.text().catch(() => '')).slice(0, 300);
          } catch (e) { listStatus = 'exception'; listBody = e.message; }

          // 404 = le contact n'existe plus chez Brevo (ex. supprimé avec un doublon) : rien
          // à débloquer, et l'étape 2 ci-dessous le recrée. Le traiter en échec faisait
          // afficher « ÉCHEC Brevo » alors que la réinscription avait réussi.
          const unblOk = unblacklistStatus === 204 || unblacklistStatus === 200 || unblacklistStatus === 404;
          const listOk = listStatus === 201 || listStatus === 204 || listStatus === 200;
          brevoRestored = unblOk && listOk;
        }
        const brevoDetail = BREVO_API_KEY
          ? `unblacklist=${unblacklistStatus}${unblacklistBody ? '('+unblacklistBody+')' : ''} · liste5-add=${listStatus}${listBody ? '('+listBody+')' : ''}`
          : 'BREVO_API_KEY absente côté serveur';

        // Ne marque "active"/"brevo_synced" côté Supabase que si Brevo a bien confirmé,
        // pour ne jamais afficher un statut local qui ne reflète pas la réalité Brevo.
        if (brevoRestored || !BREVO_API_KEY) {
          const { error: updErr } = await supabase
            .from('newsletter_contacts')
            .update({ status: 'active', brevo_synced: true, unsubscribed_at: null, tags: newTags })
            .eq('id', contact.id);
          if (updErr) throw updErr;
        }

        await logSystemEvent(supabase, { level: brevoRestored ? 'info' : 'error', source: 'resubscribe-contact', method: 'POST', path: '/api/admin/data', status_code: 200, message: `Réinscription ${contact.email} — ${brevoRestored ? 'OK' : 'ÉCHEC Brevo'}`, details: { brevoDetail } });

        return res.status(200).json({ success: true, brevoRestored, brevoDetail });
      }

      // ── Contacts newsletter : suppression ──
      if (action === 'delete-contact') {
        const { id } = body;
        if (!id) return res.status(400).json({ error: 'id requis' });

        const { data: contact, error: fetchErr } = await supabase
          .from('newsletter_contacts')
          .select('id, email')
          .eq('id', id)
          .maybeSingle();
        if (fetchErr) throw fetchErr;

        const { error } = await supabase.from('newsletter_contacts').delete().eq('id', id);
        if (error) throw error;

        // Supprime également le contact de Brevo (toutes listes) pour rester synchronisé.
        let brevoDeleted = false;
        const BREVO_API_KEY = process.env.BREVO_API_KEY;
        if (contact?.email && BREVO_API_KEY) {
          try {
            const r = await fetch(`https://api.brevo.com/v3/contacts/${encodeURIComponent(contact.email)}`, {
              method: 'DELETE',
              headers: { 'api-key': BREVO_API_KEY }
            });
            brevoDeleted = r.ok || r.status === 404;
          } catch (e) {
            console.error('Brevo delete error for', contact.email, e.message);
          }
        }

        return res.status(200).json({ success: true, brevoDeleted });
      }

      // ── Contacts : supprimer un tag de tous les contacts ──
      if (action === 'delete-tag') {
        const { tagValue } = body;
        if (!tagValue) return res.status(400).json({ error: 'tagValue requis' });
        if (CONTACT_TAGS.find(t => t.value === tagValue)) {
          return res.status(400).json({ error: 'Impossible de supprimer un tag système' });
        }
        const { data: affected, error: fetchErr } = await supabase
          .from('newsletter_contacts').select('id, tags').contains('tags', [tagValue]);
        if (fetchErr) throw fetchErr;
        let updatedCount = 0;
        for (const contact of (affected || [])) {
          const newTags = (contact.tags || []).filter(t => t !== tagValue);
          const { error: updateErr } = await supabase
            .from('newsletter_contacts').update({ tags: newTags }).eq('id', contact.id);
          if (!updateErr) updatedCount++;
        }
        return res.status(200).json({ success: true, updatedCount });
      }

      // ── Contacts : renommer un tag sur tous les contacts ──
      if (action === 'rename-tag') {
        const { oldValue, newValue: rawNew } = body;
        if (!oldValue || !rawNew) return res.status(400).json({ error: 'oldValue et newValue requis' });
        if (CONTACT_TAGS.find(t => t.value === oldValue)) {
          return res.status(400).json({ error: 'Impossible de renommer un tag système' });
        }
        const newValue = rawNew.trim().toLowerCase().replace(/\s+/g, '_');
        if (!newValue) return res.status(400).json({ error: 'newValue invalide' });
        const { data: affected, error: fetchErr } = await supabase
          .from('newsletter_contacts').select('id, tags').contains('tags', [oldValue]);
        if (fetchErr) throw fetchErr;
        let updatedCount = 0;
        for (const contact of (affected || [])) {
          const newTags = (contact.tags || []).map(t => t === oldValue ? newValue : t);
          const { error: updateErr } = await supabase
            .from('newsletter_contacts').update({ tags: newTags }).eq('id', contact.id);
          if (!updateErr) updatedCount++;
        }
        return res.status(200).json({ success: true, updatedCount });
      }

      if (action === 'import-transactions') {
        const sb = supabase;
        const isExcluded = (email) => email && ACCOUNTING_EXCLUDED_EMAILS.includes(String(email).toLowerCase().trim());
        // Import depuis preorders
        const { data: preorders } = await sb.from('preorders').select('created_at,amount_total,email,full_name,offer,order_type,stripe_session_id').eq('paid_status','completed');
        const { data: donors } = await sb.from('donors').select('created_at,amount_total,email,full_name,stripe_session_id,source');
        const { data: guidances } = await sb.from('guidances').select('created_at,amount,client_email,client_name,cal_booking_uid').in('status',['confirmed','completed']);
        const { data: subs } = await sb.from('tore_subscriptions').select('created_at,email,full_name,plan,status,is_free').neq('status','payment_failed');
        const planPriceEur = () => 8; // abonnement Tore unique (l'ancien plan Découverte à 5€ n'existe plus)

        // Le webhook Stripe (api/stripe-webhook.js) crée déjà une ligne "abonnement" réelle
        // au moment du paiement, avec le vrai montant facturé (source_ref = session Stripe
        // ou invoice.id). Cet import ne doit "rattraper" QUE les abonnés qui n'ont jamais eu
        // cette ligne réelle (ex: abonnement créé avant l'ajout de ce code) — sinon on
        // duplique avec un montant deviné depuis le plan ACTUEL (faux si le plan a changé
        // depuis), sous une clé différente (sub_email_date) que le upsert onConflict ne peut
        // pas rapprocher de la vraie ligne. Repéré en prod : un abonné avec deux lignes
        // "abonnement" au même jour, montants différents (2026-09).
        //
        // La description est construite comme `... — ${full_name || email}` : on ne peut
        // donc pas fiablement en extraire l'email si full_name est renseigné (il y a le nom,
        // pas l'email). On compare plutôt chaque abonné de tore_subscriptions (email connu,
        // authoritatif) au même suffixe `full_name || email` que celui utilisé à l'écriture,
        // pour retomber sur son email réel plutôt que de parser un texte ambigu.
        const { data: existingAbonnementTx } = await sb.from('transactions').select('source_ref, description').eq('source', 'abonnement');
        const isSyntheticRef = (ref) => typeof ref === 'string' && /^sub_.+_\d{4}-\d{2}-\d{2}$/.test(ref);
        const realAbonnementLabels = new Set(
          (existingAbonnementTx || [])
            .filter(t => !isSyntheticRef(t.source_ref))
            .map(t => t.description?.split('—').pop()?.trim().toLowerCase())
            .filter(Boolean)
        );
        const syntheticAbonnementLabels = new Set(
          (existingAbonnementTx || [])
            .filter(t => isSyntheticRef(t.source_ref))
            .map(t => t.description?.split('—').pop()?.trim().toLowerCase())
            .filter(Boolean)
        );
        const emailsAlreadyTracked = new Set();
        for (const s of (subs || [])) {
          const label = String(s.full_name || s.email || '').trim().toLowerCase();
          if (!label || !s.email) continue;
          if (realAbonnementLabels.has(label)) {
            // Vraie ligne trouvée pour cet abonné : purge la synthétique si elle existe
            // (montant deviné, forcément la moins fiable des deux), n'en recrée pas une.
            await sb.from('transactions').delete().eq('source', 'abonnement').ilike('source_ref', `sub_${s.email}_%`);
            emailsAlreadyTracked.add(s.email.toLowerCase());
          } else if (syntheticAbonnementLabels.has(label)) {
            // Seulement une synthétique existe (aucune vraie ligne jamais enregistrée pour
            // cet abonné) : rien de plus fiable à mettre à sa place, mais pas de raison d'en
            // recréer une (upsert idempotent de toute façon sur la même clé).
            emailsAlreadyTracked.add(s.email.toLowerCase());
          }
        }

        const toInsert = [
            ...(preorders||[]).filter(p=>!isExcluded(p.email)).map(p => ({ date: parisDate(p.created_at), type:'recette', category: p.order_type === 'order' ? 'commande' : 'précommande', description:`${p.order_type === 'order' ? 'Commande' : 'Précommande'} ${p.offer||''} — ${p.full_name||p.email||''}`, amount: parseFloat(p.amount_total)||0, source:'precommande', source_ref: p.stripe_session_id })).filter(t=>t.amount>0),
            // Dons en espèces visibles en comptabilité (source distincte 'don-especes') mais
            // exclus de la base de calcul URSSAF plus bas (voir GET /transactions) — reçus
            // hors Stripe/compte pro, cet argent n'est pas déclaré.
            ...(donors||[]).filter(d=>!isExcluded(d.email)).map(d => ({ date: parisDate(d.created_at), type:'recette', category:'don', description: d.source === 'don-especes' ? `Don (espèces) — ${d.full_name||d.email||''}` : `Don — ${d.full_name||d.email||''}`, amount: parseFloat(d.amount_total)||0, source: d.source === 'don-especes' ? 'don-especes' : 'don', source_ref: d.stripe_session_id })).filter(t=>t.amount>0),
            ...(guidances||[]).filter(g=>!isExcluded(g.client_email)).map(g => ({ date: parisDate(g.created_at), type:'recette', category:'guidance', description:`Guidance — ${g.client_name||g.client_email||''}`, amount: (g.amount||0)/100, source:'guidance', source_ref: g.cal_booking_uid })).filter(t=>t.amount>0),
            // Seulement les abonnés sans AUCUNE ligne "abonnement" existante (vraie rattrapage,
            // pas un doublon de ce que le webhook a déjà enregistré).
            ...(subs||[]).filter(s=>!isExcluded(s.email) && !s.is_free && !emailsAlreadyTracked.has(String(s.email||'').toLowerCase())).map(s => ({ date: parisDate(s.created_at), type:'recette', category:'abonnement', description:`Abonnement Tore ${s.plan||'complet'} — ${s.full_name||s.email||''}`, amount: planPriceEur(s.plan), source:'abonnement', source_ref: `sub_${s.email}_${parisDate(s.created_at)}` })),
        ];
        // Purger les transactions des abonnements gratuits déjà importées avant que is_free soit posé
        const freeSubEmails = (subs||[]).filter(s=>s.is_free).map(s=>s.email);
        for (const email of freeSubEmails) {
          await sb.from('transactions').delete().eq('source','abonnement').ilike('source_ref', `sub_${email}_%`);
        }
        // Purger les transactions déjà importées pour les comptes exclus (audit/test, fondateur)
        for (const email of ACCOUNTING_EXCLUDED_EMAILS) {
          await sb.from('transactions').delete().ilike('description', `%${email}%`);
        }
        await sb.from('transactions').delete().ilike('description', '%compte audit test%');
        await sb.from('transactions').delete().ilike('description', '%Rudy BOUCHERON%');
        if (toInsert.length === 0) return res.status(200).json({ success: true, imported: 0 });
        const { error } = await sb.from('transactions').upsert(toInsert, { onConflict: 'source_ref', ignoreDuplicates: true });
        if (error) throw error;
        return res.status(200).json({ success: true, imported: toInsert.length });
      }

      // ── Import CSV Stripe « Paiements » : frais réel par transaction (le total
      // mensuel est déjà réel via l'API Stripe, ceci ajoute le détail ligne par ligne).
      // Rattache chaque paiement à une précommande/don existant via payment_intent_id,
      // puis met à jour fee_amount/net_amount sur la ligne transactions correspondante
      // (source_ref = stripe_session_id). N'insère jamais de nouvelle transaction —
      // ça reste le rôle de import-transactions/du webhook, pas de cet import.
      if (action === 'stripe-payments-import') {
        const rows = Array.isArray(body.rows) ? body.rows : [];
        if (rows.length === 0) return res.status(400).json({ error: 'Aucune ligne à importer' });
        if (rows.length > 5000) return res.status(400).json({ error: 'Fichier trop volumineux (5000 lignes max)' });

        const mapped = rows.map(rawRow => {
          const out = {};
          for (const [rawHeader, value] of Object.entries(rawRow)) {
            const key = STRIPE_PAYMENTS_CSV_HEADER_MAP[normalizeCsvHeader(rawHeader)];
            if (!key || value === undefined || value === null || value === '') continue;
            if (key === 'fee' || key === 'amount') {
              const num = parseFloat(String(value).replace(/[^\d.,-]/g, '').replace(',', '.'));
              out[key] = Number.isFinite(num) ? num : null;
            } else if (key === 'currency') {
              out[key] = String(value).trim().toUpperCase().slice(0, 3);
            } else {
              out[key] = String(value).trim();
            }
          }
          return out;
        }).filter(r => r.id);

        if (mapped.length === 0) {
          return res.status(400).json({ error: "Impossible de reconnaître les colonnes de ce fichier (en-têtes non standard). Vérifiez qu'il s'agit bien d'un export Stripe « Paiements »." });
        }

        const eurRows = mapped.filter(r => !r.currency || r.currency === 'EUR');
        const notEur = mapped.length - eurRows.length;
        const paymentIntentRows = eurRows.filter(r => r.id.startsWith('pi_'));
        const notPaymentIntent = eurRows.length - paymentIntentRows.length;

        if (paymentIntentRows.length === 0) {
          return res.status(200).json({
            success: true, totalRows: rows.length, recognized: mapped.length,
            matched: 0, updated: 0, unmatched: 0, notEur, notPaymentIntent,
            message: notPaymentIntent > 0
              ? "Aucune ligne ne porte un identifiant PaymentIntent (pi_...) reconnu — vérifiez que la colonne « id » de l'export Stripe correspond au PaymentIntent, pas au Charge."
              : undefined
          });
        }

        const { matched, updated, unmatched, unmatchedDetails, noTransactionRow, noTransactionRowDetails } = await matchAndApplyStripeFees(supabase, paymentIntentRows);

        return res.status(200).json({
          success: true,
          totalRows: rows.length,
          recognized: mapped.length,
          matched,
          updated,
          unmatched, unmatchedDetails,
          noTransactionRow, noTransactionRowDetails,
          notEur,
          notPaymentIntent
        });
      }

      // ── Synchronisation live des frais réels depuis l'API Stripe — même source que
      // le total mensuel déjà réel (getMonthlyStripeFees), mais ligne par ligne. Pas de
      // fichier à exporter/réimporter : toujours à jour au moment où on clique, contrairement
      // au CSV (stripe-payments-import, conservé en secours si l'API Stripe est injoignable).
      if (action === 'stripe-fees-sync') {
        const year = parseInt(body.year, 10) || new Date().getFullYear();
        const month = body.month ? parseInt(body.month, 10) : null;
        const dateFrom = month ? `${year}-${String(month).padStart(2, '0')}-01` : `${year}-01-01`;
        const dateTo = month
          ? new Date(year, month, 1).toISOString()
          : `${year + 1}-01-01T00:00:00.000Z`;

        const result = await getStripeFeesDetail(`${dateFrom}T00:00:00.000Z`, dateTo);
        if (!result.ok) {
          return res.status(502).json({ error: `API Stripe injoignable : ${result.error}` });
        }

        const rows = result.details.map(d => ({ id: d.paymentIntentId, directRef: d.invoiceId, fee: d.feeEur, amount: d.amountEur, emails: d.emails || [], refunded: !!d.refunded }));
        // Un paiement remboursé, ou fait avec une adresse exclue de la comptabilité (tests du fondateur,
        // compte d'audit), n'a volontairement pas de ligne : il n'est plus signalé comme un oubli. Sans
        // adresse identifiable, il reste signalé par prudence.
        const ignoreFn = (r) => r.refunded ? 'rembourse'
          : (r.emails || []).some(e => ACCOUNTING_EXCLUDED_EMAILS.includes(e)) ? 'exclu' : null;
        const { matched, updated, unmatched, unmatchedDetails, noTransactionRow, noTransactionRowDetails, ignored } = await matchAndApplyStripeFees(supabase, rows, ignoreFn);

        return res.status(200).json({
          success: true,
          fetched: result.details.length,
          matched,
          updated,
          unmatched, unmatchedDetails,
          noTransactionRow, noTransactionRowDetails,
          ignored
        });
      }

      if (action === 'test-subscription-email') {
        const BREVO_API_KEY = process.env.BREVO_API_KEY;
        if (!BREVO_API_KEY) return res.status(500).json({ error: 'BREVO_API_KEY non configuré' });
        const type = body.type || 'payment_failed';
        const toEmail = body.email || 'contact@oradia.fr';
        // Rappel de renouvellement (~3 jours avant échéance) : template dédié
        if (type === 'renewal-reminder' || type === 'trial-reminder') {
          const sample = new Date(Date.now() + 3 * 24 * 60 * 60 * 1000);
          const ok = await sendRenewalReminderEmail(toEmail, sample, { trial: type === 'trial-reminder', lang: body.lang === 'en' ? 'en' : 'fr' });
          if (!ok) return res.status(502).json({ error: 'Envoi Brevo échoué' });
          return res.status(200).json({ success: true, email: toEmail, type });
        }
        // Réutilise le VRAI template (lib/tore-subscription-email.js), partagé avec le
        // webhook Stripe — avant ce correctif, ce test envoyait une copie figée du
        // template, qui divergeait au fil des évolutions du vrai email envoyé aux abonnés.
        // type attendu ici : 'payment_failed' ou 'expired' (mappé sur 'cancelled').
        const emailSentSub = await sendSubscriptionEmail(toEmail, body.name || '', type === 'payment_failed' ? 'payment_failed' : 'cancelled', body.lang === 'en' ? 'en' : 'fr');
        if (!emailSentSub) return res.status(502).json({ error: 'Envoi Brevo échoué' });
        return res.status(200).json({ success: true, email: toEmail, type });
      }

      if (action === 'test-email') {
        const BREVO_API_KEY = process.env.BREVO_API_KEY;
        if (!BREVO_API_KEY) return res.status(500).json({ error: 'BREVO_API_KEY non configuré' });
        const type = body.type || '';
        const dest = 'contact@oradia.fr';
        const senderEmail = process.env.BREVO_SENDER_EMAIL || 'contact@oradia.fr';

        // "Confirmation abonnement Tore" : réutilise le VRAI template envoyé aux abonnés
        // (lib/tore-subscription-email.js), avec des données d'exemple. Avant ce correctif,
        // ce bouton envoyait une copie figée et obsolète du template, sans rapport avec ce
        // que les abonnés reçoivent réellement — corrigé pour que le test reflète la réalité.
        if (type === 'tore-payment') {
          const emailSent = await sendToreSubscriptionEmail({
            toEmail: dest,
            toName: 'Prénom Nom (exemple)',
            tempPassword: body.mode === 'existing' ? null : 'ExempleMdp123',
            plan: 'complet',
            lang: body.lang === 'en' ? 'en' : 'fr'
          });
          if (!emailSent) return res.status(502).json({ error: 'Envoi Brevo échoué' });
          return res.status(200).json({ success: true, sentTo: dest, type });
        }

        // Invitation "mois offert" (création manuelle d'un abonnement gratuit, onglet
        // Abonnements > Offrir un mois) — QR code + bouton, sans carte bancaire.
        if (type === 'oracle-gift-invite') {
          const emailSent = await sendOracleGiftInviteEmail({
            toEmail: dest,
            toName: 'Prénom Nom (exemple)',
            months: 2,
            claimUrl: `https://oradia.fr/inscription?email=${encodeURIComponent(dest)}&gift=1&months=2`,
            lang: body.lang === 'en' ? 'en' : 'fr'
          });
          if (!emailSent) return res.status(502).json({ error: 'Envoi Brevo échoué' });
          return res.status(200).json({ success: true, sentTo: dest, type });
        }

        let subject, html;

        if (type === 'newsletter-confirm') {
          // Réutilise le VRAI template (api/waitlist.js), au lieu d'une copie générique
          // qui ne reflétait plus l'email réellement envoyé (bandeau, encart précommande, etc.)
          const emailSentNl = await sendWaitlistConfirmationEmail(dest, body.lang === 'en' ? 'en' : 'fr');
          if (!emailSentNl) return res.status(502).json({ error: 'Envoi Brevo échoué' });
          return res.status(200).json({ success: true, sentTo: dest, type });
        } else if (type === 'preorder-confirm') {
          // Réutilise le VRAI template (lib/brevo-order-email.js), partagé avec le webhook
          // Stripe — avant ce correctif, ce test envoyait une copie générique sans rapport
          // avec l'email réellement reçu après une précommande.
          const emailSentPre = await sendBrevoEmail({
            toEmail: dest,
            toName: 'Prénom Nom (exemple)',
            offer: 'standard',
            orderType: 'preorder',
            // Panier d'exemple à 2 offres + point relais : montre le récapitulatif
            // détaillé tel que le client le reçoit (même fonction que le webhook).
            items: [{ offer: 'standard', quantity: 2 }, { offer: 'guidance-incluse', quantity: 1 }],
            shipping: {
              method: 'relay', priceCents: 799,
              relayName: 'Relais exemple — Tabac Presse',
              relayAddress: '12 rue de la Paix', relayPostalCode: '22100', relayCity: 'Dinan'
            },
            amountTotal: '131.99'
          });
          if (!emailSentPre) return res.status(502).json({ error: 'Envoi Brevo échoué' });
          return res.status(200).json({ success: true, sentTo: dest, type });
        } else if (type === 'order-confirm') {
          // Même fonction que la précommande (lib/brevo-order-email.js), variante vente
          // ferme : c'est exactement l'email envoyé par le webhook pour order_type = 'order'.
          const emailSentOrder = await sendBrevoEmail({
            toEmail: dest,
            toName: 'Prénom Nom (exemple)',
            offer: 'standard',
            orderType: 'order',
            items: [{ offer: 'standard', quantity: 1 }, { offer: 'edition-signature', quantity: 1 }],
            shipping: {
              method: 'home', priceCents: 1099
            },
            // Aperçu du bloc facultatif « option cadeau ».
            gift: { message: 'Joyeux anniversaire, que cet oracle t\'accompagne !' },
            amountTotal: '98.99'
          });
          if (!emailSentOrder) return res.status(502).json({ error: 'Envoi Brevo échoué' });
          return res.status(200).json({ success: true, sentTo: dest, type });
        } else if (type === 'abandon-cart') {
          // Relance panier abandonné : même fonction que le cron et la relance manuelle.
          const emailSentAb = await sendAbandonedCartEmail({
            toEmail: dest,
            toName: 'Prénom Nom (exemple)',
            offer: 'guidance-incluse',
            items: [{ offer: 'guidance-incluse', quantity: 1 }],
            orderType: 'preorder'
          });
          if (!emailSentAb) return res.status(502).json({ error: 'Envoi Brevo échoué' });
          return res.status(200).json({ success: true, sentTo: dest, type });
        } else if (type === 'guidance-confirm') {
          // Réutilise le VRAI template (lib/guidance-email.js), partagé avec le webhook
          // Cal.com — avant ce correctif, ce test envoyait une copie générique sans le
          // lien Jitsi, la date, ni la mise en page réelle.
          const sampleDate = new Date(Date.now() + 3 * 24 * 60 * 60 * 1000);
          const emailSentGuidance = await sendGuidanceConfirmationEmail({
            clientEmail: dest,
            clientName: body.lang === 'en' ? 'First Last (sample)' : 'Prénom Nom (exemple)',
            duration: 60,
            dateStr: formatGuidanceDate(sampleDate, body.lang === 'en' ? 'en' : 'fr'),
            jitsiUrl: 'https://meet.jit.si/oradia-exemple',
            lang: body.lang === 'en' ? 'en' : 'fr'
          });
          if (!emailSentGuidance) return res.status(502).json({ error: 'Envoi Brevo échoué' });
          return res.status(200).json({ success: true, sentTo: dest, type });
        } else if (type === 'tore-checkin') {
          // body.mode === 'changed' → mot de passe déjà changé (pas de rappel de connexion).
          // Par défaut → mot de passe encore provisoire (avec rappel de connexion + mdp).
          const emailSentCheckin = await sendToreCheckinReminderEmail({
            toEmail: dest,
            toName: 'Prénom Nom (exemple)',
            tempPassword: body.mode === 'changed' ? null : 'ExempleMdp123',
            lang: body.lang === 'en' ? 'en' : 'fr'
          });
          if (!emailSentCheckin) return res.status(502).json({ error: 'Envoi Brevo échoué' });
          return res.status(200).json({ success: true, sentTo: dest, type });
        } else {
          return res.status(400).json({ error: `Type de mail inconnu : ${type}` });
        }

        const r = await fetch('https://api.brevo.com/v3/smtp/email', {
          method: 'POST',
          headers: { 'api-key': BREVO_API_KEY, 'Content-Type': 'application/json' },
          body: JSON.stringify({ sender: { email: senderEmail, name: "Rudy d'Oradia" }, to: [{ email: dest }], subject, htmlContent: html })
        });
        if (!r.ok) { const t = await r.text(); throw new Error(`Brevo ${r.status}: ${t}`); }
        return res.status(200).json({ success: true, sentTo: dest, type });
      }

      if (action === 'abandon-relance' && body.orderId && body.email) {
        // Même fonction que le cron quotidien (lib/brevo-order-email.js).
        const { data: order } = await supabase
          .from('preorders')
          .select('email, full_name, offer, items, order_type')
          .eq('id', body.orderId)
          .maybeSingle();
        const sent = await sendAbandonedCartEmail({
          toEmail: body.email,
          toName: body.name || order?.full_name || '',
          offer: order?.offer || body.offer,
          items: order?.items,
          orderType: order?.order_type
        });
        if (!sent) return res.status(502).json({ error: 'Envoi Brevo échoué' });
        await supabase.from('preorders').update({ relance_sent_at: new Date().toISOString() }).eq('id', body.orderId);
        return res.status(200).json({ success: true, email: body.email });
      }

      return res.status(400).json({ error: 'Action invalide' });
    }

    const section = req.query?.section || 'all';

    // ── Export CSV à la demande (bouton "Télécharger" dans l'onglet Surveillance) ──
    if (section === 'export') {
      const table = req.query?.table;
      if (!EXPORTABLE_TABLES.includes(table)) {
        return res.status(400).json({ error: 'Table invalide' });
      }
      const rows = await fetchAllRows(supabase, table);
      const csv = rowsToCsv(rows);
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="${table}-${new Date().toISOString().slice(0, 10)}.csv"`);
      return res.status(200).send(csv);
    }

    // ── Déploiements Vercel (rollback de code) ──
    if (section === 'deployments') {
      const token = process.env.VERCEL_TOKEN;
      const projectId = process.env.VERCEL_PROJECT_ID || 'prj_0DJh0iGvBHlRVp6MfrTCUa53Yhkd';
      const teamId = process.env.VERCEL_TEAM_ID || 'team_OH3FH8jY7Lx9tjNcayHH42xg';
      if (!token) return res.status(200).json({ success: false, error: 'VERCEL_TOKEN non configurée' });
      try {
        const r = await fetch(`https://api.vercel.com/v6/deployments?projectId=${projectId}&teamId=${teamId}&limit=15&state=READY&target=production`, {
          headers: { Authorization: `Bearer ${token}` }
        });
        const data = await r.json();
        if (!r.ok) return res.status(200).json({ success: false, error: data.error?.message || 'Erreur Vercel' });
        const deployments = (data.deployments || []).map(d => ({
          uid: d.uid,
          url: d.url,
          created: d.created || d.createdAt,
          commit_message: d.meta?.githubCommitMessage || null,
          commit_sha: d.meta?.githubCommitSha ? d.meta.githubCommitSha.slice(0, 7) : null,
          is_current: d.uid === (data.deployments?.[0]?.uid)
        }));
        return res.status(200).json({ success: true, deployments, project_slug_url: `https://vercel.com/${teamId}/${projectId}` });
      } catch (e) {
        return res.status(200).json({ success: false, error: e.message });
      }
    }

    // ── Sauvegardes de données Supabase (runs du workflow GitHub Actions) ──
    if (section === 'backup-runs') {
      const ghToken = process.env.GITHUB_TOKEN;
      const repo = process.env.GITHUB_REPO || 'Paddy22100/oradia-site';
      if (!ghToken) return res.status(200).json({ success: false, error: 'GITHUB_TOKEN non configurée' });
      try {
        const r = await fetch(`https://api.github.com/repos/${repo}/actions/workflows/backup-supabase.yml/runs?per_page=12`, {
          headers: { Authorization: `Bearer ${ghToken}`, Accept: 'application/vnd.github+json' }
        });
        const data = await r.json();
        if (!r.ok) return res.status(200).json({ success: false, error: data.message || 'Erreur GitHub' });
        const runs = (data.workflow_runs || []).filter(w => w.conclusion === 'success').map(w => ({
          id: w.id,
          created_at: w.created_at,
          run_number: w.run_number,
          html_url: w.html_url
        }));
        return res.status(200).json({ success: true, runs });
      } catch (e) {
        return res.status(200).json({ success: false, error: e.message });
      }
    }

    // ── Téléchargement d'une sauvegarde (proxy authentifié vers l'artefact GitHub) ──
    if (section === 'backup-download') {
      const ghToken = process.env.GITHUB_TOKEN;
      const repo = process.env.GITHUB_REPO || 'Paddy22100/oradia-site';
      const runId = req.query?.run_id;
      if (!ghToken) return res.status(400).json({ error: 'GITHUB_TOKEN non configurée' });
      if (!runId) return res.status(400).json({ error: 'run_id requis' });
      try {
        const listRes = await fetch(`https://api.github.com/repos/${repo}/actions/runs/${runId}/artifacts`, {
          headers: { Authorization: `Bearer ${ghToken}`, Accept: 'application/vnd.github+json' }
        });
        const listData = await listRes.json();
        const artifact = (listData.artifacts || [])[0];
        if (!artifact) return res.status(404).json({ error: 'Aucune sauvegarde trouvée pour ce run' });
        const dlRes = await fetch(`https://api.github.com/repos/${repo}/actions/artifacts/${artifact.id}/zip`, {
          headers: { Authorization: `Bearer ${ghToken}`, Accept: 'application/vnd.github+json' },
          redirect: 'follow'
        });
        if (!dlRes.ok) return res.status(502).json({ error: 'Téléchargement échoué' });
        const buf = Buffer.from(await dlRes.arrayBuffer());
        res.setHeader('Content-Type', 'application/zip');
        res.setHeader('Content-Disposition', `attachment; filename="oradia-backup-${runId}.zip"`);
        return res.status(200).send(buf);
      } catch (e) {
        return res.status(500).json({ error: e.message });
      }
    }

    // ── Section abonnements Tore ──
    if (section === 'subscriptions') {
      const page   = parseInt(req.query?.page  || '1', 10);
      const limit  = parseInt(req.query?.limit || '15', 10);
      const status = req.query?.status || 'all';
      const plan   = req.query?.plan   || 'all';
      const q      = (req.query?.q || '').trim().toLowerCase();
      const offset = (page - 1) * limit;

      let query = supabase
        .from('tore_subscriptions')
        .select('*', { count: 'exact' })
        .order('created_at', { ascending: false })
        .range(offset, offset + limit - 1);

      if (status !== 'all') query = query.eq('status', status);
      if (plan !== 'all') query = query.eq('plan', plan);
      if (q) {
        // Échapper les caractères spéciaux du mini-langage de filtre PostgREST
        // (`,` sépare les conditions du `.or()`, `)` peut clore une condition
        // prématurément, `%`/`_` sont des jokers ILIKE) pour éviter qu'une
        // recherche ne modifie la logique du filtre construit côté serveur.
        const safeQ = q.replace(/[,()%_\\]/g, '\\$&');
        query = query.or(`email.ilike.%${safeQ}%,full_name.ilike.%${safeQ}%`);
      }

      const { data, count, error } = await query;
      if (error) throw error;

      const fmt = (iso) => iso ? new Date(iso).toLocaleDateString('fr-FR', { day:'2-digit', month:'2-digit', year:'numeric' }) : null;
      const rows = (data || []).map(s => ({
        ...s,
        created_at_fr: fmt(s.created_at),
        expires_at_fr: s.expires_at ? fmt(s.expires_at) : 'Illimité'
      }));

      // Détecte si le code promo (5€ le 1er mois) a été appliqué, combien a été
      // payé au 1er prélèvement, et le total encaissé sur cet abonnement — le tout
      // à partir des mêmes factures Stripe (un seul appel par abonné). La remise
      // "once" disparaît de subscription.discount après le 1er mois : on regarde
      // donc la facture elle-même, qui garde la preuve pour toujours. Plafonné et
      // parallélisé pour ne jamais ralentir la page ; dégrade en "inconnu" (null)
      // si Stripe ne répond pas.
      const PROMO_CHECK_CAP = 100;
      if (process.env.STRIPE_SECRET_KEY) {
        try {
          const stripe = require('stripe')(process.env.STRIPE_SECRET_KEY);
          const toCheck = rows.filter(r => r.stripe_subscription_id).slice(0, PROMO_CHECK_CAP);
          await Promise.all(toCheck.map(async (r) => {
            try {
              const invoices = await stripe.invoices.list({ subscription: r.stripe_subscription_id, limit: 100 });
              if (!invoices.data.length) { r.promo_applied = null; return; }
              const first = invoices.data.reduce((a, b) => (a.created < b.created ? a : b));
              r.promo_applied = !!(first.discount) || !!(first.total_discount_amounts && first.total_discount_amounts.length);
              r.first_payment_eur = Math.round((first.amount_paid || 0)) / 100;
              r.total_paid_eur = Math.round(invoices.data.reduce((sum, inv) => sum + (inv.amount_paid || 0), 0)) / 100;
            } catch (_) { r.promo_applied = null; }
          }));
        } catch (_) { /* Stripe indisponible : les colonnes Promo/Payé afficheront juste "?" */ }
      }

      // "Dernier tirage" réel, calculé depuis la table tirages (via la même RPC que
      // "Voir les tirages"), pour TOUS les abonnés — payants ET gratuits. Le champ
      // last_draw_date de tore_subscriptions n'était renseigné que pour l'ancien plan
      // "découverte" (supprimé) et reste vide pour tous les abonnés, donnant
      // l'impression à tort qu'ils n'ont jamais tiré. Plafonné et parallélisé.
      const DRAW_CHECK_CAP = 100;
      const drawTargets = rows.filter(r => r.email).slice(0, DRAW_CHECK_CAP);
      await Promise.all(drawTargets.map(async (r) => {
        try {
          const { data: tirages, error: tErr } = await supabase.rpc('admin_get_tirages_by_email', { p_email: r.email });
          if (tErr) { r.real_last_draw_debug = `rpc_error: ${tErr.message}`; return; }
          if (Array.isArray(tirages) && tirages.length) {
            const latest = tirages.reduce((a, b) => (new Date(a.created_at) > new Date(b.created_at) ? a : b));
            r.real_last_draw = latest.created_at;
          } else {
            r.real_last_draw_debug = 'rpc_ok_mais_zero_tirage';
          }
        } catch (e) { r.real_last_draw_debug = `exception: ${e.message}`; }
      }));

      const totalPages = Math.ceil((count || 0) / limit);
      return res.status(200).json({
        success: true,
        data: rows,
        pagination: { page, limit, total: count || 0, pages: totalPages }
      });
    }

    // ── Section user-tirages (tirages d'un abonné, pour modal admin) ──
    if (section === 'user-tirages') {
      const email = (req.query?.email || '').trim().toLowerCase();
      if (!email) return res.status(400).json({ error: 'email requis' });
      // Jointure auth.users ↔ tirages côté SQL (SECURITY DEFINER — bypasse RLS et GoTrue)
      const { data: tirages, error: tErr } = await supabase
        .rpc('admin_get_tirages_by_email', { p_email: email });
      if (tErr) {
        console.error('[user-tirages] RPC error:', tErr);
        throw tErr;
      }
      return res.status(200).json({ success: true, data: tirages || [] });
    }

    // ── Retours des participants (questionnaire de fin de fenêtre d'observation) ──
    // Liste complète des textes libres, avec classement IA (passé / futur / les deux), lien
    // vers la session de l'étude rétrocausalité (bits passé, présent, futur) et consentement.
    if (section === 'retours-temoignages') {
      const QUANT = ['anu', 'outshift'];
      const limit = Math.min(parseInt(req.query?.limit, 10) || 20, 100);
      const offset = Math.max(parseInt(req.query?.offset, 10) || 0, 0);
      const fSource = req.query?.source === 'all' ? 'all' : 'quantique';
      const fOrient = req.query?.orientation || '';
      const { data: resp, error: rErr } = await supabase
        .from('synchronicity_responses')
        .select('id, created_at, observation_window_id, score_synchronicites, types_synchronicites, resonance_tirage, etat_interieur, temoignage, orientation_temporelle, tags, classified_at, consent_publication, published_support_id')
        .not('temoignage', 'is', null)
        .order('created_at', { ascending: false })
        .limit(2000);
      if (rErr) throw rErr;
      const withText = (resp || []).filter(r => r.temoignage && r.temoignage.trim());

      const winIds = [...new Set(withText.map(r => r.observation_window_id).filter(Boolean))];
      const winMap = {};
      if (winIds.length) {
        const { data: wins } = await supabase.from('observation_windows')
          .select('id, created_at, qrng_source, duration_days, session_id').in('id', winIds);
        (wins || []).forEach(w => { winMap[w.id] = w; });
      }

      // Sessions de l'étude : lien exact (session_id) sinon estimé (même source, dans les 30 min avant la fenêtre).
      const retroBySession = {};
      let retroTimed = [];
      const sessIds = [...new Set(Object.values(winMap).map(w => w.session_id).filter(Boolean))];
      if (sessIds.length) {
        const { data: rs } = await supabase.from('retro_sessions')
          .select('session_id, created_at, present_bit, past_bit, future_bit, qrng_source').eq('status', 'complete').in('session_id', sessIds);
        (rs || []).forEach(s => { (retroBySession[s.session_id] = retroBySession[s.session_id] || []).push(s); });
      }
      const winTimes = Object.values(winMap).map(w => new Date(w.created_at).getTime()).filter(Number.isFinite);
      if (winTimes.length) {
        const from = new Date(Math.min(...winTimes) - 30 * 60000).toISOString();
        const { data: rt } = await supabase.from('retro_sessions')
          .select('session_id, created_at, present_bit, past_bit, future_bit, qrng_source').eq('status', 'complete').gte('created_at', from).limit(5000);
        retroTimed = rt || [];
      }
      const bitsFor = (w) => {
        if (!w) return null;
        const wt = new Date(w.created_at).getTime();
        const exact = (retroBySession[w.session_id] || []).filter(s => new Date(s.created_at).getTime() <= wt + 60000)
          .sort((a, b) => new Date(b.created_at) - new Date(a.created_at))[0];
        let s = exact, link = exact ? 'session' : null;
        if (!s) {
          s = retroTimed.filter(x => x.qrng_source === w.qrng_source && new Date(x.created_at).getTime() <= wt + 60000 && wt - new Date(x.created_at).getTime() <= 30 * 60000)
            .sort((a, b) => new Date(b.created_at) - new Date(a.created_at))[0];
          if (s) link = 'estime';
        }
        if (!s) return null;
        return { link, past: s.past_bit, present: s.present_bit, future: s.future_bit };
      };

      const rows = withText.map(r => {
        const w = winMap[r.observation_window_id] || null;
        return { ...r, qrng_source: w ? w.qrng_source : null, duration_days: w ? w.duration_days : null, bits: bitsFor(w) };
      });

      // Agrégats (sur tous les retours de la source choisie, avant filtre d'orientation)
      const inSource = rows.filter(r => fSource === 'all' || QUANT.includes(r.qrng_source));
      const orient = { passe: 0, futur: 0, les_deux: 0, aucune: 0, incertain: 0, non_classe: 0 };
      const tagCounts = {};
      const cross = { passe: { n: 0, pastMatch: 0, futureMatch: 0 }, futur: { n: 0, pastMatch: 0, futureMatch: 0 }, les_deux: { n: 0, pastMatch: 0, futureMatch: 0 } };
      inSource.forEach(r => {
        orient[r.orientation_temporelle || 'non_classe']++;
        (r.tags || []).forEach(t => { tagCounts[t] = (tagCounts[t] || 0) + 1; });
        const c = cross[r.orientation_temporelle];
        if (c && r.bits && r.bits.present != null && r.bits.past != null && r.bits.future != null) {
          c.n++;
          if (r.bits.past === r.bits.present) c.pastMatch++;
          if (r.bits.future === r.bits.present) c.futureMatch++;
        }
      });

      let filtered = inSource;
      if (fOrient === 'non_classe') filtered = filtered.filter(r => !r.orientation_temporelle);
      else if (fOrient) filtered = filtered.filter(r => r.orientation_temporelle === fOrient);

      return res.status(200).json({
        success: true,
        total: filtered.length,
        offset, limit,
        data: filtered.slice(offset, offset + limit),
        stats: { total_source: inSource.length, orientation: orient, tags: tagCounts, cross, consenting: inSource.filter(r => r.consent_publication).length }
      });
    }

    // Classer (ou reclasser) par IA un retour, ou tous les retours non classés (20 max par appel).
    if (section === 'retours-classify') {
      if (req.method !== 'POST') return res.status(405).json({ error: 'POST required' });
      const body = await parseBody(req);
      const { classerRetour } = require('../../lib/retours-classification.js');
      let targets;
      if (body.id) {
        const { data } = await supabase.from('synchronicity_responses').select('id, temoignage').eq('id', body.id).maybeSingle();
        targets = data ? [data] : [];
      } else {
        const { data } = await supabase.from('synchronicity_responses').select('id, temoignage')
          .not('temoignage', 'is', null).is('classified_at', null).order('created_at', { ascending: false }).limit(20);
        targets = (data || []).filter(t => t.temoignage && t.temoignage.trim());
      }
      let done = 0, failed = 0;
      for (const t of targets) {
        const c = await classerRetour(t.temoignage);
        if (!c) { failed++; continue; }
        const { error: uErr } = await supabase.from('synchronicity_responses')
          .update({ orientation_temporelle: c.orientation, tags: c.tags, classified_at: new Date().toISOString() }).eq('id', t.id);
        if (uErr) failed++; else done++;
      }
      return res.status(200).json({ success: true, done, failed, remaining_hint: !body.id && targets.length === 20 });
    }

    // Crée un témoignage (non publié, circuit de modération Support) à partir d'un retour
    // dont l'auteur a coché le consentement de publication anonyme.
    if (section === 'retours-publish') {
      if (req.method !== 'POST') return res.status(405).json({ error: 'POST required' });
      const body = await parseBody(req);
      if (!body.id) return res.status(400).json({ error: 'id requis' });
      const { data: r } = await supabase.from('synchronicity_responses')
        .select('id, temoignage, consent_publication, published_support_id').eq('id', body.id).maybeSingle();
      if (!r || !r.temoignage) return res.status(404).json({ error: 'Retour introuvable' });
      if (!r.consent_publication) return res.status(403).json({ error: "L'auteur n'a pas accepté la publication." });
      if (r.published_support_id) return res.status(409).json({ error: 'Déjà transmis au circuit de modération.' });
      const { data: ins, error: iErr } = await supabase.from('support_messages').insert({
        type: 'temoignage', email: null, name: null, publication: 'anonyme',
        message: r.temoignage.trim(), status: 'read',
        admin_note: "Issu du questionnaire de la fenêtre d'observation (consentement de publication anonyme donné)"
      }).select('id').single();
      if (iErr) throw iErr;
      await supabase.from('synchronicity_responses').update({ published_support_id: ins.id }).eq('id', r.id);
      return res.status(200).json({ success: true });
    }

    // ── Section concordance-tirages (dashboard, tab-etude : concordance Oracle ↔ Yi King) ──
    if (section === 'concordance-tirages') {
      const limit = Math.min(parseInt(req.query?.limit, 10) || 20, 100);
      const { data: rows, error: cErr } = await supabase
        .from('tirages')
        .select('id, user_id, created_at, intention, cartes, concordance_yiking, concordance_computed_at')
        .order('created_at', { ascending: false })
        .limit(limit);
      if (cErr) throw cErr;

      let userEmails = {};
      const userIds = [...new Set((rows || []).map(r => r.user_id).filter(Boolean))];
      if (userIds.length) {
        const { data: { users } = {} } = await supabase.auth.admin.listUsers({ perPage: 1000 });
        if (users) users.forEach(u => { userEmails[u.id] = u.email; });
      }

      const data = (rows || []).map(r => ({
        id: r.id,
        email: userEmails[r.user_id] || null,
        created_at: r.created_at,
        intention: r.intention,
        cartes: r.cartes || [],
        concordance: r.concordance_yiking || null,
        computed_at: r.concordance_computed_at
      }));

      // Statistiques globales sur TOUS les tirages dont la concordance est calculée (pas
      // seulement les 20 affichés) : médiane (robuste aux calculs aberrants) et moyenne.
      let stats = null;
      try {
        const { data: allRows } = await supabase
          .from('tirages')
          .select('created_at, concordance_yiking')
          .not('concordance_yiking', 'is', null)
          .order('created_at', { ascending: false })
          .limit(5000);
        const median = (a) => { if (!a.length) return null; const s = [...a].sort((x, y) => x - y); const m = Math.floor(s.length / 2); return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
        const mean = (a) => a.length ? a.reduce((x, y) => x + y, 0) / a.length : null;
        const r1 = (v) => v == null ? null : Math.round(v * 10) / 10;
        const AXES = ['principale', 'nucleaire', 'opposee', 'retournee', 'devenir'];
        const globals = [];
        const perAxis = Object.fromEntries(AXES.map(a => [a, []]));
        const now = Date.now();
        const last30 = [];
        for (const r of (allRows || [])) {
          const sc = r.concordance_yiking?.concordance?.scores;
          if (!sc || typeof sc.global !== 'number') continue;
          globals.push(sc.global);
          if (r.created_at && now - new Date(r.created_at).getTime() <= 30 * 86400000) last30.push(sc.global);
          AXES.forEach(a => { if (typeof sc[a] === 'number') perAxis[a].push(sc[a]); });
        }
        if (globals.length) {
          stats = {
            count: globals.length,
            median: r1(median(globals)),
            mean: r1(mean(globals)),
            min: Math.min(...globals),
            max: Math.max(...globals),
            low: globals.filter(v => v < 40).length,
            mid: globals.filter(v => v >= 40 && v < 70).length,
            high: globals.filter(v => v >= 70).length,
            last30: { count: last30.length, median: r1(median(last30)), mean: r1(mean(last30)) },
            axes: Object.fromEntries(AXES.map(a => [a, { mean: r1(mean(perAxis[a])), count: perAxis[a].length }]))
          };
        }
      } catch (e) { console.warn('[concordance-stats]', e.message); }

      return res.status(200).json({ success: true, data, stats });
    }

    // ── Section subscription-payments (historique des paiements Stripe d'un abonné, pour modal admin) ──
    if (section === 'subscription-payments') {
      const subscriptionId = req.query?.subscriptionId;
      if (!subscriptionId) return res.status(400).json({ error: 'subscriptionId requis' });

      const { data: row, error: rowErr } = await supabase
        .from('tore_subscriptions')
        .select('stripe_subscription_id, stripe_customer_id')
        .eq('id', subscriptionId)
        .single();
      if (rowErr) throw rowErr;

      if (!row?.stripe_subscription_id && !row?.stripe_customer_id) {
        return res.status(200).json({ success: true, payments: [], message: 'Aucun client Stripe associé (abonnement gratuit/manuel).' });
      }
      if (!process.env.STRIPE_SECRET_KEY) {
        return res.status(200).json({ success: false, error: 'STRIPE_SECRET_KEY manquant.' });
      }

      try {
        const stripe = require('stripe')(process.env.STRIPE_SECRET_KEY);
        const listParams = row.stripe_subscription_id
          ? { subscription: row.stripe_subscription_id, limit: 48, expand: ['data.charge'] }
          : { customer: row.stripe_customer_id, limit: 48, expand: ['data.charge'] };
        const invoices = await stripe.invoices.list(listParams);

        const payments = invoices.data.map(inv => {
          const charge = inv.charge && typeof inv.charge === 'object' ? inv.charge : null;
          return {
            id: inv.id,
            date: new Date(inv.created * 1000).toISOString(),
            amount: (inv.amount_paid || 0) / 100,
            currency: inv.currency,
            status: inv.status,
            refunded: charge ? !!charge.refunded : false,
            amountRefunded: charge ? (charge.amount_refunded || 0) / 100 : 0,
            number: inv.number || null,
            hostedUrl: inv.hosted_invoice_url || null,
            pdfUrl: inv.invoice_pdf || null
          };
        });
        return res.status(200).json({ success: true, payments });
      } catch (e) {
        console.error('[subscription-payments] Stripe error:', e.message);
        return res.status(200).json({ success: false, error: e.message });
      }
    }

    // ── Section preorders ──
    if (section === 'preorders') {
      // Paramètre export=1 : retourne tous les enregistrements sans pagination (utilisé par le PDF)
      if (req.query?.export === '1') {
        const { data: allData, error: allError } = await supabase
          .from('preorders')
          .select('*')
          .order('created_at', { ascending: false })
          .limit(500);
        if (allError) throw allError;
        return res.status(200).json({
          success: true,
          data: allData || [],
          pagination: { page: 1, limit: 500, total: allData?.length || 0, pages: 1 }
        });
      }

      const page   = parseInt(req.query?.page  || '1', 10);
      const limit  = parseInt(req.query?.limit || '10', 10);
      const offset = (page - 1) * limit;
      const status = req.query?.status || 'all';
      const period = req.query?.period || 'all';
      const offer  = req.query?.offer  || 'all';
      const type   = req.query?.type   || 'all'; // 'preorder' | 'order' | 'all'
      const q      = (req.query?.q || '').trim();

      let query = supabase
        .from('preorders')
        .select('*', { count: 'exact' })
        .order('created_at', { ascending: false });

      if (status !== 'all') query = query.eq('paid_status', status);
      if (offer  !== 'all') query = query.eq('offer', offer);
      if (type === 'preorder' || type === 'order') query = query.eq('order_type', type);
      if (q) query = query.or(`email.ilike.%${q}%,full_name.ilike.%${q}%`);

      if (period !== 'all') {
        const now = new Date();
        const since = new Date(now);
        if (period === 'today') since.setHours(0, 0, 0, 0);
        else if (period === '7d') since.setDate(now.getDate() - 7);
        else if (period === '30d') since.setDate(now.getDate() - 30);
        query = query.gte('created_at', since.toISOString());
      }

      const { data, count, error } = await query.range(offset, offset + limit - 1);
      if (error) throw error;
      return res.status(200).json({
        success: true,
        data: data || [],
        pagination: { page, limit, total: count || 0, pages: Math.ceil((count || 0) / limit) }
      });
    }

    // ── Section donors ──
    if (section === 'donors') {
      const page   = parseInt(req.query?.page  || '1', 10);
      const limit  = parseInt(req.query?.limit || '10', 10);
      const offset = (page - 1) * limit;
      const { data, count, error } = await supabase
        .from('donors')
        .select('*', { count: 'exact' })
        .order('created_at', { ascending: false })
        .range(offset, offset + limit - 1);
      if (error) throw error;
      return res.status(200).json({
        success: true,
        data: data || [],
        pagination: { page, limit, total: count || 0, pages: Math.ceil((count || 0) / limit) }
      });
    }

    // ── Section quotes : devis de fabrication en gros ──
    if (section === 'quotes') {
      const { data, error } = await supabase
        .from('manufacturing_quotes')
        .select('*')
        .order('quote_date', { ascending: false, nullsFirst: false });
      if (error) throw error;
      return res.status(200).json({ success: true, data: data || [] });
    }

    // ── Section suppliers : fournisseurs/imprimeurs (fiches contact) ──
    if (section === 'suppliers') {
      const { data, error } = await supabase
        .from('suppliers')
        .select('*')
        .order('name', { ascending: true });
      if (error) throw error;
      return res.status(200).json({ success: true, data: data || [] });
    }

    // ── Section supplier-files : devis/fichiers joints à un fournisseur ──
    // Sans ?supplierId, renvoie tous les fichiers de tous les fournisseurs (vue consolidée).
    if (section === 'supplier-files') {
      const supplierId = req.query?.supplierId;
      let query = supabase
        .from('supplier_files')
        .select('*, suppliers(name)')
        .order('uploaded_at', { ascending: false });
      if (supplierId) query = query.eq('supplier_id', supplierId);
      const { data, error } = await query;
      if (error) throw error;
      const rows = (data || []).map(f => ({ ...f, supplier_name: f.suppliers?.name || null, suppliers: undefined }));
      return res.status(200).json({ success: true, data: rows });
    }

    // ── Factures jointes à une transaction (Comptabilité > Recettes & dépenses) ──
    if (section === 'transaction-invoices') {
      const transactionId = req.query?.transactionId;
      if (!transactionId) return res.status(400).json({ error: 'transactionId requis' });
      const { data, error } = await supabase
        .from('transaction_invoices')
        .select('*')
        .eq('transaction_id', transactionId)
        .order('uploaded_at', { ascending: false });
      if (error) throw error;
      return res.status(200).json({ success: true, data: data || [] });
    }

    // ── Section partners : magasins partenaires potentiels ──
    if (section === 'partners') {
      const { data, error } = await supabase
        .from('retail_partners')
        .select('*')
        .order('created_at', { ascending: false });
      if (error) throw error;
      return res.status(200).json({ success: true, data: data || [] });
    }

    // ── Section logistics-import : transport, coûts d'import et suivi (app_settings clé logistics_import) ──
    if (section === 'logistics-import') {
      verifyAdminAuth(req);
      const { data, error } = await supabase.from('app_settings').select('value').eq('key', LOGI_KEY).maybeSingle();
      if (error) throw error;
      return res.status(200).json({ success: true, data: sanitizeLogistics(data?.value || {}), saved: !!data });
    }

    // ── Section company-info : infos entreprise + RIB (app_settings clé company_info) ──
    // Même source que l'émetteur des factures (lib/facture-email.js, getEmetteur) : ce
    // sous-onglet EST l'endroit où éditer ces informations, plutôt qu'un fichier de code.
    // Préremplie tant que rien n'a encore été enregistré depuis le dashboard — avec les
    // seules infos déjà publiques (mentions légales) ; jamais de RIB en dur ici.
    if (section === 'company-info') {
      const DEFAULTS = {
        nom: 'Rudy BOUCHERON — EI', marque: 'ORADIA', statutJuridique: 'Micro-entreprise',
        siret: '821 308 004 00034', codeApe: '9609Z', adresse: '17 Cardevily — 22100 Trévron',
        email: 'contact@oradia.fr', telephone: '06 45 51 19 90',
        banque: '', iban: '', bic: ''
      };
      const { data, error } = await supabase.from('app_settings').select('value').eq('key', 'company_info').maybeSingle();
      if (error) throw error;
      return res.status(200).json({ success: true, data: { ...DEFAULTS, ...(data?.value || {}) } });
    }

    // ── Section bank-balance : dernier solde bancaire saisi (app_settings clé bank_balance) ──
    if (section === 'bank-balance') {
      verifyAdminAuth(req);
      const { data, error } = await supabase.from('app_settings').select('value, updated_at').eq('key', 'bank_balance').maybeSingle();
      if (error) throw error;
      return res.status(200).json({ success: true, data: data?.value || null, updated_at: data?.updated_at || null });
    }

    // ── Section reseller-pricing : grille tarifaire revendeurs (ligne unique) ──
    if (section === 'reseller-pricing') {
      const { data, error } = await supabase
        .from('reseller_pricing_settings')
        .select('*')
        .eq('id', 1)
        .maybeSingle();
      if (error) throw error;
      return res.status(200).json({ success: true, data: data || null });
    }

    // ── Section partner-notes : historique des RDV/échanges pour un partenaire ──
    if (section === 'partner-notes') {
      const partnerId = req.query?.partnerId;
      if (!partnerId) return res.status(400).json({ error: 'partnerId requis' });
      const { data, error } = await supabase
        .from('partner_notes')
        .select('*')
        .eq('partner_id', partnerId)
        .order('note_date', { ascending: false })
        .order('created_at', { ascending: false });
      if (error) throw error;
      return res.status(200).json({ success: true, data: data || [] });
    }

    // ── Section support / témoignages / suggestions ──
    if (section === 'support') {
      const page   = parseInt(req.query?.page   || '1',  10);
      const limit  = parseInt(req.query?.limit  || '20', 10);
      const type   = req.query?.type   || 'all';
      const status = req.query?.status || 'all';
      const offset = (page - 1) * limit;

      let query = supabase
        .from('support_messages')
        .select('*', { count: 'exact' })
        .order('created_at', { ascending: false })
        .range(offset, offset + limit - 1);

      if (type   !== 'all') query = query.eq('type',   type);
      // « Tous statuts » n'affiche pas le spam : il a sa propre catégorie.
      if (status === 'all') query = query.neq('status', 'spam');
      else query = query.eq('status', status);

      const { data, count, error } = await query;
      if (error) {
        // La table peut ne pas encore exister — renvoyer vide plutôt qu'une 500
        console.warn('support_messages query error (table may not exist):', error.message);
        return res.status(200).json({
          success: true, data: [],
          pagination: { page, limit, total: 0, pages: 0 }
        });
      }

      const { count: spamCount } = await supabase.from('support_messages')
        .select('id', { count: 'exact', head: true }).eq('status', 'spam');

      const fmt = (iso) => iso ? new Date(iso).toLocaleDateString('fr-FR', { day:'2-digit', month:'2-digit', year:'numeric', hour:'2-digit', minute:'2-digit' }) : '—';
      return res.status(200).json({
        success: true,
        data: (data || []).map(r => ({ ...r, created_at_fr: fmt(r.created_at) })),
        spam_count: spamCount || 0,
        pagination: { page, limit, total: count || 0, pages: Math.ceil((count || 0) / limit) }
      });
    }

    // ── PATCH : marquer un message support comme lu / archivé ──
    if (section === 'support-update') {
      if (req.method !== 'POST') return res.status(405).json({ error: 'POST required' });
      const body = await parseBody(req);
      const { id, status: newStatus, admin_note } = body;
      if (!id) return res.status(400).json({ error: 'id requis' });

      if (newStatus && !['new', 'read', 'replied', 'archived', 'spam'].includes(newStatus)) {
        return res.status(400).json({ error: 'statut invalide' });
      }
      const updates = { status: newStatus || 'read' };
      if (newStatus === 'read' || newStatus === 'replied') updates.read_at = new Date().toISOString();
      if (admin_note !== undefined) updates.admin_note = admin_note;

      const { error } = await supabase.from('support_messages').update(updates).eq('id', id);
      if (error) throw error;
      return res.status(200).json({ success: true });
    }

    // ── Publier / dépublier un témoignage sur oracle.html (modération manuelle) ──
    if (section === 'support-publish') {
      if (req.method !== 'POST') return res.status(405).json({ error: 'POST required' });
      const body = await parseBody(req);
      const { id, published } = body;
      if (!id) return res.status(400).json({ error: 'id requis' });
      if (published) {
        // Refuse de publier si l'auteur a explicitement refusé (publication='non') —
        // même côté admin, on ne contourne pas ce choix.
        const { data: msg } = await supabase.from('support_messages').select('publication').eq('id', id).maybeSingle();
        if (msg?.publication === 'non') {
          return res.status(403).json({ error: "L'auteur a refusé toute publication publique de ce témoignage." });
        }
      }
      const { error } = await supabase.from('support_messages')
        .update({ published: !!published, published_at: published ? new Date().toISOString() : null })
        .eq('id', id)
        .eq('type', 'temoignage');
      if (error) throw error;
      return res.status(200).json({ success: true });
    }

    // ── Saisie manuelle d'un témoignage reçu hors formulaire de contact (Telegram,
    // Facebook, oral...) — passe par le même circuit de modération que les
    // témoignages soumis via le site : non publié par défaut, l'admin doit
    // explicitement cliquer "Publier" (section support-publish) ensuite.
    if (section === 'support-add-manual') {
      if (req.method !== 'POST') return res.status(405).json({ error: 'POST required' });
      const body = await parseBody(req);
      const { name, message, publication, source } = body;
      if (!message || !message.trim()) return res.status(400).json({ error: 'message requis' });
      if (!['anonyme', 'prenom', 'non'].includes(publication)) {
        return res.status(400).json({ error: 'publication doit être anonyme, prenom ou non' });
      }

      const { error } = await supabase.from('support_messages').insert({
        type: 'temoignage',
        email: null,
        name: name || null,
        publication,
        message: message.trim(),
        status: 'read',
        admin_note: source ? `Recueilli manuellement — source : ${source}` : 'Recueilli manuellement'
      });
      if (error) throw error;
      return res.status(200).json({ success: true });
    }

    // ── Réponse à un message support, envoyée via Brevo depuis le dashboard ──
    if (section === 'support-reply') {
      if (req.method !== 'POST') return res.status(405).json({ error: 'POST required' });
      const body = await parseBody(req);
      const { id, email, subject, message } = body;
      if (!id || !email || !message) return res.status(400).json({ error: 'id, email et message requis' });

      const html = buildSupportReplyEmailHtml({ message });

      const brevoResp = await fetch('https://api.brevo.com/v3/smtp/email', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'api-key': process.env.BREVO_API_KEY },
        body: JSON.stringify({
          sender: { name: "Rudy d'Oradia", email: process.env.BREVO_SENDER_EMAIL || 'contact@oradia.fr' },
          to: [{ email }],
          subject: subject || 'Réponse à votre message — Oradia',
          htmlContent: html
        })
      });
      if (!brevoResp.ok) {
        const err = await brevoResp.json().catch(() => ({}));
        console.error('Brevo support-reply error:', err);
        return res.status(502).json({ error: 'Envoi Brevo échoué' });
      }

      const { error } = await supabase.from('support_messages')
        .update({ status: 'replied', read_at: new Date().toISOString() })
        .eq('id', id);
      if (error) throw error;
      return res.status(200).json({ success: true });
    }

    // ── Email libre rédigé depuis le dashboard, envoyé via Brevo (expéditeur
    // contact@oradia.fr) avec la même mise en page que les réponses support —
    // réutilise buildSupportReplyEmailHtml pour ne jamais avoir de second
    // template qui diverge (voir règle CLAUDE.md sur les templates email).
    if (section === 'compose-email') {
      if (req.method !== 'POST') return res.status(405).json({ error: 'POST required' });
      const body = await parseBody(req);
      const { to, subject, message, attachments } = body;
      if (!to || !subject || !message) return res.status(400).json({ error: 'destinataire, sujet et message requis' });
      const emailRe = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
      if (!emailRe.test(to)) return res.status(400).json({ error: 'Adresse email invalide' });

      // Pièces jointes optionnelles : le filtre 3 Mo côté dashboard reste la vraie protection
      // (au-delà, Vercel rejette la requête avant même d'exécuter ce code — limite fixe de la
      // plateforme, hors de notre contrôle) ; ce contrôle n'est qu'un filet pour un appel
      // direct de l'API sans passer par le formulaire.
      let brevoAttachments;
      if (Array.isArray(attachments) && attachments.length > 0) {
        const totalBytes = attachments.reduce((sum, a) => sum + Buffer.byteLength(String(a.content || ''), 'base64'), 0);
        if (totalBytes > 4 * 1024 * 1024) return res.status(400).json({ error: 'Pièces jointes trop lourdes (4 Mo max au total)' });
        brevoAttachments = attachments
          .filter(a => a && a.name && a.content)
          .map(a => ({ name: String(a.name).slice(0, 200), content: a.content }));
      }

      const html = buildSupportReplyEmailHtml({ message });
      const brevoPayload = {
        sender: { name: "Rudy d'Oradia", email: process.env.BREVO_SENDER_EMAIL || 'contact@oradia.fr' },
        to: [{ email: to }],
        subject,
        htmlContent: html
      };
      if (brevoAttachments && brevoAttachments.length > 0) brevoPayload.attachment = brevoAttachments;
      const brevoResp = await fetch('https://api.brevo.com/v3/smtp/email', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'api-key': process.env.BREVO_API_KEY },
        body: JSON.stringify(brevoPayload)
      });
      if (!brevoResp.ok) {
        const err = await brevoResp.json().catch(() => ({}));
        console.error('Brevo compose-email error:', err);
        return res.status(502).json({ error: 'Envoi Brevo échoué' });
      }
      return res.status(200).json({ success: true });
    }

    // ── Suppression définitive d'un message support/témoignage/suggestion ──
    if (section === 'support-delete') {
      if (req.method !== 'POST') return res.status(405).json({ error: 'POST required' });
      const body = await parseBody(req);
      const { id } = body;
      if (!id) return res.status(400).json({ error: 'id requis' });
      const { error } = await supabase.from('support_messages').delete().eq('id', id);
      if (error) throw error;
      return res.status(200).json({ success: true });
    }

    // ── Section parrainage — visibilité admin sur les liens utilisés ──
    // Le parrainage fonctionne entièrement en localStorage côté visiteur (pas de compte
    // requis) : referral_conversions est la SEULE trace côté serveur, une ligne par
    // filleul ayant complété son premier tirage via un lien. Si la table n'existe pas
    // (migration supabase-migration-referrals.sql non exécutée), le champ migrationOk
    // le signale explicitement plutôt que d'afficher silencieusement "0".
    if (section === 'referral-stats') {
      const { data: rows, error } = await supabase
        .from('referral_conversions')
        .select('code, converted_at, claimed_at')
        .order('converted_at', { ascending: false })
        .limit(200);

      if (error) {
        return res.status(200).json({
          success: true,
          data: { migrationOk: false, error: error.message, total: 0, claimed: 0, pending: 0, recent: [] }
        });
      }

      const total = rows.length;
      const claimed = rows.filter(r => r.claimed_at).length;
      return res.status(200).json({
        success: true,
        data: {
          migrationOk: true,
          total,
          claimed,
          pending: total - claimed,
          recent: rows.slice(0, 20)
        }
      });
    }

    // ── Section contrôle d'intention : refus par motif et refus maintenus (30 derniers jours) ──
    // Les événements viennent de tore.html / en/tore.html (POST /track → funnel_events). « Maintenu » =
    // la personne a renvoyé le même texte refusé et est passée quand même.
    if (section === 'intention-stats') {
      const since = new Date(Date.now() - 30 * 86400000).toISOString();
      const count = async (name) => {
        const { count: n, error } = await supabase.from('funnel_events').select('*', { count: 'exact', head: true })
          .eq('event_name', name).gte('created_at', since);
        if (error) throw error;
        return n || 0;
      };
      try {
        const motifs = ['prediction', 'multiple', 'incomprehensible', 'fermee'];
        const par_motif = {};
        for (const m of motifs) {
          par_motif[m] = {
            refusees: await count('intention_ia_refusee_' + m),
            maintenues: m === 'fermee' ? 0 : await count('intention_ia_maintenue_' + m)
          };
        }
        return res.status(200).json({ success: true, data: {
          migrationOk: true,
          par_motif,
          indisponibles: await count('intention_ia_indisponible'),
          injoignables: await count('intention_ia_injoignable'),
          // Événements du tout premier format (sans motif), conservés pour ne rien perdre.
          anciens: { refusees: await count('intention_ia_refusee'), maintenues: await count('intention_ia_maintenue') }
        } });
      } catch (e) {
        return res.status(200).json({ success: true, data: { migrationOk: false, error: e.message } });
      }
    }

    // ── Section synchronicité — stats d'étude (#31) ──
    // ── Section coûts du site (temps réel + abonnements fixes) ──
    if (section === 'costs') {
      const now = new Date();
      const startOfMonth = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)).toISOString();

      // Importer le tracker d'utilisation API
      const { getUsageStats } = require('../../lib/api-usage-tracker.js');

      // Récupérer les statistiques d'utilisation API réelles
      let apiStats = {
        totalCalls: 0,
        successfulCalls: 0,
        totalTokens: 0,
        totalCostEur: 0,
        byModel: {}
      };

      try {
        const statsResult = await getUsageStats(startOfMonth);
        if (statsResult.success) {
          apiStats = statsResult.data;
        }
      } catch (e) {
        console.warn('[Admin Data] Erreur récupération stats API:', e.message);
      }

      // Coûts OpenAI (images de publication + Livret audio), à part de Claude — mêmes appels
      // que ceux loggés par generateSocialImage/generate-audio dans ce même fichier.
      const openaiImagesStats = apiStats.byApi?.['openai-images'] || { calls: 0, successCalls: 0, costEur: 0 };
      const openaiAudioStats  = apiStats.byApi?.['openai-audio']  || { calls: 0, successCalls: 0, costEur: 0 };
      const openaiCostEur = (openaiImagesStats.costEur || 0) + (openaiAudioStats.costEur || 0);

      // Compter les tirages (utiliser les appels Claude "tirage" réussis comme proxy, avec
      // fallback) — scopé à l'api_name 'anthropic-claude' pour ne pas mélanger avec les autres
      // usages de Claude (ex: analyze-intentions) ni avec les appels OpenAI ci-dessus.
      let tiragesCount = (apiStats.byApi?.['anthropic-claude']?.successCalls) || 0;
      if (tiragesCount === 0) {
        // Fallback: compter depuis la table tirages
        const { count: fallbackCount, error: tiragesErr } = await supabase
          .from('tirages')
          .select('id', { count: 'exact', head: true })
          .gte('created_at', startOfMonth);
        if (!tiragesErr && fallbackCount !== null) {
          tiragesCount = fallbackCount;
        }
      }

      // Fenêtres d'observation activées ce mois-ci → proxy du nombre d'appels QRNG
      // (sources quantiques vérifiées : ANU ou Outshift/Cisco).
      let qrngAnu = 0, qrngFallback = 0;
      {
        const { data: obsRows, error } = await supabase
          .from('observation_windows')
          .select('qrng_source')
          .gte('created_at', startOfMonth);
        if (!error) {
          qrngAnu = (obsRows || []).filter(r => QUANTUM_SOURCES.includes(r.qrng_source)).length;
          qrngFallback = (obsRows || []).filter(r => r.qrng_source && !QUANTUM_SOURCES.includes(r.qrng_source)).length;
        }
      }

      // Utiliser le coût réel calculé depuis les tokens, avec fallback sur l'estimation.
      // totalCostEur - openaiCostEur : la table api_usage_logs est partagée entre Claude et
      // OpenAI (images/audio), il faut retirer la part OpenAI pour ne pas la compter deux fois.
      let claudeApiCostEstimate = (apiStats.totalCostEur || 0) - openaiCostEur;
      if (claudeApiCostEstimate === 0) {
        // Fallback: estimation basée sur le nombre de tirages si pas de données réelles
        const COST_PER_AI_CALL_USD = 0.0053;
        const USD_TO_EUR = 0.92;
        claudeApiCostEstimate = tiragesCount * COST_PER_AI_CALL_USD * USD_TO_EUR;
      }

      // Abonnements fixes (saisis manuellement, à ajuster ici si les tarifs changent)
      const CLAUDE_PRO_MONTHLY_EUR = 21.59; // ~20 $/mois
      const GANDI_DOMAIN_ANNUAL_EUR = 28.78;
      const GANDI_LAST_PAID_AT = '2026-06-08';
      const gandiMonthlyEquivalent = GANDI_DOMAIN_ANNUAL_EUR / 12;

      const subscriptions = [
        {
          name: 'Claude Pro (abonnement)',
          amountEur: CLAUDE_PRO_MONTHLY_EUR,
          period: 'mensuel',
          note: 'Utilisé pour le développement / usage personnel'
        },
        {
          name: 'Nom de domaine (Gandi)',
          amountEur: GANDI_DOMAIN_ANNUAL_EUR,
          period: 'annuel',
          lastPaidAt: GANDI_LAST_PAID_AT,
          monthlyEquivalentEur: Math.round(gandiMonthlyEquivalent * 100) / 100
        }
      ];

      const totalMonthlyEstimate = claudeApiCostEstimate + openaiCostEur + CLAUDE_PRO_MONTHLY_EUR + gandiMonthlyEquivalent;

      return res.status(200).json({
        success: true,
        data: {
          period: {
            start: startOfMonth,
            label: now.toLocaleDateString('fr-FR', { month: 'long', year: 'numeric' })
          },
          usage: {
            tirages: tiragesCount || 0,
            claudeApiCalls: apiStats.totalCalls || 0,
            claudeApiCostEstimateEur: Math.round(claudeApiCostEstimate * 100) / 100,
            claudeApiTokens: apiStats.totalTokens || 0,
            claudeApiErrors: apiStats.errorCalls || 0,
            claudeApiFallbacks: apiStats.fallbackCalls || 0,
            claudeModels: apiStats.byModel || {},
            qrng: { anu: qrngAnu, fallback: qrngFallback, costEur: 0 }, // l'API ANU QRNG est gratuite
            openai: {
              imagesCalls: openaiImagesStats.calls || 0,
              imagesCostEur: Math.round((openaiImagesStats.costEur || 0) * 100) / 100,
              audioCalls: openaiAudioStats.calls || 0,
              audioCostEur: Math.round((openaiAudioStats.costEur || 0) * 100) / 100,
              totalCostEur: Math.round(openaiCostEur * 100) / 100
            }
          },
          subscriptions,
          totalMonthlyEstimateEur: Math.round(totalMonthlyEstimate * 100) / 100
        }
      });
    }

    // ── Section surveillance : dernier audit + état UptimeRobot ──
    if (section === 'monitoring') {
      // Historique des audits (le plus récent en premier)
      const { data: auditRows, error: auditErr } = await supabase
        .from('audit_reports')
        .select('*')
        .order('created_at', { ascending: false })
        .limit(7);
      if (auditErr) console.warn('[Admin Data] Erreur audit_reports:', auditErr.message);

      // État UptimeRobot (nécessite UPTIMEROBOT_API_KEY en variable d'environnement Vercel)
      let uptime = null;
      const UPTIMEROBOT_API_KEY = process.env.UPTIMEROBOT_API_KEY;
      if (UPTIMEROBOT_API_KEY) {
        try {
          const urResponse = await fetch('https://api.uptimerobot.com/v2/getMonitors', {
            method: 'POST',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'Cache-Control': 'no-cache' },
            body: new URLSearchParams({
              api_key: UPTIMEROBOT_API_KEY,
              format: 'json',
              logs: '0',
              custom_uptime_ratios: '7-30'
            })
          });
          const urData = await urResponse.json();
          if (urData.stat === 'ok') {
            uptime = {
              monitors: (urData.monitors || []).map(m => ({
                id: m.id,
                name: m.friendly_name,
                url: m.url,
                status: m.status, // 0=paused, 1=not checked, 2=up, 8=seems down, 9=down
                uptimeRatio7d: m.custom_uptime_ratio ? m.custom_uptime_ratio.split('-')[0] : null,
                uptimeRatio30d: m.custom_uptime_ratio ? m.custom_uptime_ratio.split('-')[1] : null
              }))
            };
          } else {
            uptime = { error: urData.error?.message || 'Erreur UptimeRobot' };
          }
        } catch (e) {
          uptime = { error: e.message };
        }
      }

      // État des sources quantiques (ANU + Outshift) : lecture des derniers appels loggés
      // par /api/qrng.js (table qrng_usage), sans jamais consommer de quota nous-mêmes
      // (aucun appel actif aux API quantiques depuis le dashboard).
      let anuHealth = null;
      try {
        const anuKeyConfigured = !!process.env.ANU_QRNG_API_KEY;
        const outshiftKeyConfigured = !!process.env.OUTSHIFT_QRNG_API_KEY;
        const keyConfigured = anuKeyConfigured || outshiftKeyConfigured;
        const now = Date.now();
        const since24h = new Date(now - 24 * 3600 * 1000).toISOString();
        const since7d = new Date(now - 7 * 24 * 3600 * 1000).toISOString();

        const { data: recentRows } = await supabase
          .from('qrng_usage')
          .select('outcome, status_code, reason, created_at')
          .gte('created_at', since7d)
          .order('created_at', { ascending: false })
          .limit(500);

        const rows7d = recentRows || [];
        const rows24h = rows7d.filter(r => r.created_at >= since24h);
        const count = (rows, outcome) => rows.filter(r => r.outcome === outcome).length;
        const countQuantum = (rows) => rows.filter(r => QUANTUM_SOURCES.includes(r.outcome)).length;
        const mostRecent = rows7d[0] || null;

        let status;
        if (!keyConfigured) status = 'no_key';
        else if (rows24h.length === 0 && rows7d.length === 0) status = 'unknown';
        else if (rows24h.length > 0 && countQuantum(rows24h) === 0 && count(rows24h, 'fallback') > 0) status = 'down';
        else if (rows24h.length > 0 && count(rows24h, 'fallback') > 0) status = 'degraded';
        else if (rows24h.length > 0 && countQuantum(rows24h) > 0) status = 'ok';
        else status = 'unknown'; // aucun tirage dans les 24h mais un historique 7j existe

        // Statut individuel par source : configurée + dernier succès observé dans qrng_usage.
        const sourceStatus = (key, envConfigured) => {
          const last24 = count(rows24h, key);
          const last7 = count(rows7d, key);
          const lastRow = rows7d.find(r => r.outcome === key) || null; // rows7d trié desc par created_at
          let st;
          if (!envConfigured) st = 'no_key';
          else if (last24 > 0) st = 'ok';
          else if (rows7d.length === 0) st = 'unknown';
          else st = 'down'; // clé configurée, appels récents existants, mais aucun succès sur cette source en 24h
          return { status: st, keyConfigured: envConfigured, last24h: last24, last7d: last7, lastSuccessAt: lastRow?.created_at || null };
        };

        anuHealth = {
          status,
          keyConfigured,
          anuKeyConfigured,
          outshiftKeyConfigured,
          sources: {
            anu: sourceStatus('anu', anuKeyConfigured),
            outshift: sourceStatus('outshift', outshiftKeyConfigured),
          },
          last24h: { anu: count(rows24h, 'anu'), outshift: count(rows24h, 'outshift'), fallback: count(rows24h, 'fallback'), total: rows24h.length },
          last7d:  { anu: count(rows7d, 'anu'),  outshift: count(rows7d, 'outshift'),  fallback: count(rows7d, 'fallback'),  total: rows7d.length },
          mostRecent
        };
      } catch (e) {
        anuHealth = { status: 'unknown', error: e.message };
      }

      return res.status(200).json({
        success: true,
        data: {
          audits: auditRows || [],
          uptime,
          anuHealth
        }
      });
    }

    if (section === 'observation-windows') {
      // Source 1 : table observation_windows (non-membres / freemium)
      const { data: freeWindows } = await supabase
        .from('observation_windows')
        .select('id, email, created_at, duration_days, closes_at, intention, qrng_source, closing_email_sent_at')
        .order('created_at', { ascending: false })
        .limit(500);

      // Source 2 : table tirages (membres connectés), filtrer ceux ayant une fenêtre activée
      const { data: tiragesWithWindow } = await supabase
        .from('tirages')
        .select('user_id, created_at, intention, observation_window')
        .not('observation_window', 'is', null)
        .order('created_at', { ascending: false })
        .limit(500);

      // Récupérer les emails des membres via auth.users (service role)
      let userEmails = {};
      if (tiragesWithWindow && tiragesWithWindow.length > 0) {
        const userIds = [...new Set(tiragesWithWindow.map(t => t.user_id).filter(Boolean))];
        const { data: { users } = {} } = await supabase.auth.admin.listUsers({ perPage: 1000 });
        if (users) users.forEach(u => { userEmails[u.id] = u.email; });
      }

      // Normaliser les tirages au même format que observation_windows
      const memberWindows = (tiragesWithWindow || [])
        .filter(t => t.observation_window && (t.observation_window.durationDays || t.observation_window.duration_days))
        .map(t => {
          const ow = t.observation_window;
          const durationDays = ow.durationDays || ow.duration_days || null;
          const closesAt = ow.closesAt || ow.closes_at || null;
          return {
            email: userEmails[t.user_id] || null,
            created_at: t.created_at,
            duration_days: durationDays,
            closes_at: closesAt,
            intention: t.intention || '',
            source: 'membre'
          };
        });

      // Fusionner et trier par date décroissante
      const allWindows = [
        ...(freeWindows || []).map(w => ({ ...w, source: 'freemium' })),
        ...memberWindows.map(w => ({ ...w, closing_email_sent_at: null }))
      ].sort((a, b) => new Date(b.created_at) - new Date(a.created_at));

      // Compter les retours questionnaire
      let questionnaire_count = 0;
      const { count: qCount } = await supabase
        .from('synchronicity_stats')
        .select('*', { count: 'exact', head: true });
      if (qCount !== null) questionnaire_count = qCount;

      return res.status(200).json({ success: true, windows: allWindows, questionnaire_count });
    }

    // ── Étude ressenti / alignement avec l'analyse (dashboard, onglet Synchronicités) ──
    // Statistiques calculées par lib/ressenti-stats.js (test de permutation « vraies paires
    // contre paires mélangées »). Aucune donnée personnelle : tags, codes et agrégats seulement.
    if (section === 'ressenti') {
      const { computeRessentiStats } = require('../../lib/ressenti-stats.js');
      const { data: ressRows, error: ressErr } = await supabase
        .from('ressenti_alignement')
        .select('session_id, qrng_source, ressenti_tags, ressenti_avant_lecture, analyse_tags, alignement_declare, lecture_choisie, alt_readings_shown, espoir, ressenti_aucun, temoin_tags, temoin_cards')
        .limit(20000);
      if (ressErr) {
        // Table absente (migration non exécutée) : jeu vide plutôt qu'une 500.
        return res.status(200).json({ success: true, data: { ...computeRessentiStats([], [], [], QUANTUM_SOURCES, { permutations: 10 }), migrationPending: true } });
      }
      const [{ data: ressWins }, { data: ressResp }] = await Promise.all([
        supabase.from('observation_windows').select('id, session_id').not('session_id', 'is', null).limit(20000),
        supabase.from('synchronicity_responses').select('observation_window_id, score_synchronicites').limit(20000)
      ]);
      return res.status(200).json({ success: true, data: computeRessentiStats(ressRows || [], ressWins || [], ressResp || [], QUANTUM_SOURCES) });
    }

    if (section === 'synchronicity') {
      // Tente d'abord avec qrng_source (après migration), sinon sans (fallback gracieux)
      let responses, syncErr;
      ({ data: responses, error: syncErr } = await supabase
        .from('synchronicity_stats')
        .select('score_synchronicites, types_synchronicites, resonance_tirage, etat_interieur, temoignage, created_at, qrng_source')
        .order('created_at', { ascending: false }));

      // Fallback 1 : colonne qrng_source manquante (migration non exécutée)
      const qrngMissing = syncErr && syncErr.message && syncErr.message.includes('qrng_source');
      if (qrngMissing) {
        ({ data: responses, error: syncErr } = await supabase
          .from('synchronicity_stats')
          .select('score_synchronicites, types_synchronicites, resonance_tirage, etat_interieur, temoignage, created_at')
          .order('created_at', { ascending: false }));
      }

      // Fallback 2 : vue ou table inexistante (migrations non exécutées) → retourner 0 réponse
      const tablesMissing = syncErr && syncErr.message && (
        syncErr.message.includes('does not exist') ||
        syncErr.message.includes('n\'existe pas') ||
        syncErr.message.includes('relation')
      );
      if (tablesMissing) {
        responses = [];
        syncErr = null;
      }

      if (syncErr) throw syncErr;
      const rows = (responses || []).map(r => ({
        ...r,
        qrng_source: r.qrng_source || (qrngMissing ? 'unknown' : 'unknown')
      }));

      // Répartition de la source du tirage (validité scientifique)
      // Seules les sources quantiques vérifiées (ANU, Outshift) sont valides pour l'étude.
      const qrngBreakdown = {
        anu:      rows.filter(r => r.qrng_source === 'anu').length,
        outshift: rows.filter(r => r.qrng_source === 'outshift').length,
        fallback: rows.filter(r => r.qrng_source === 'fallback').length,
        unknown:  rows.filter(r => !r.qrng_source || r.qrng_source === 'unknown').length,
        migrationPending: qrngMissing  // avertit le dashboard
      };
      // VALIDITÉ SCIENTIFIQUE : toutes les statistiques ci-dessous sont calculées
      // UNIQUEMENT sur les tirages 100% quantiques (ANU ou Outshift). Les réponses
      // 'fallback' et 'unknown' sont exclues car elles ne sont pas valides pour l'étude.
      // qrngBreakdown (ci-dessus) conserve le décompte complet pour la bannière.
      const anuRows = rows.filter(r => QUANTUM_SOURCES.includes(r.qrng_source));

      // Score moyen calculé UNIQUEMENT sur les tirages quantiques purs
      const avgScoreAnu = anuRows.length > 0
        ? (anuRows.reduce((s, r) => s + (r.score_synchronicites || 0), 0) / anuRows.length).toFixed(1)
        : null;

      // Moyenne des scores (quantiques purs uniquement)
      const avgScore = avgScoreAnu;

      // Distribution des scores (1-10) — quantiques purs uniquement
      const scoreDistrib = Array.from({ length: 10 }, (_, i) => ({
        score: i + 1,
        count: anuRows.filter(r => r.score_synchronicites === i + 1).length
      }));

      // Part des retours de questionnaire rapportant avoir vécu une synchronicité : le
      // questionnaire (synchronicite.html, Q1) définit explicitement le score 1 comme
      // "Aucune" sur l'échelle 1-10 — tout score > 1 compte donc comme une synchronicité
      // vécue. Calculé sur anuRows, comme le reste des stats de cette section.
      const experiencedCount = anuRows.filter(r => (r.score_synchronicites || 0) > 1).length;
      const experiencedPct = anuRows.length > 0 ? Math.round((experiencedCount / anuRows.length) * 100) : null;

      // Fréquence des types — quantiques purs uniquement
      const typeCounts = {};
      anuRows.forEach(r => (r.types_synchronicites || []).forEach(t => {
        typeCounts[t] = (typeCounts[t] || 0) + 1;
      }));

      // Répartition résonance — quantiques purs uniquement
      const resonanceCounts = { fort: 0, plutot_oui: 0, peu: 0, non: 0, null: 0 };
      anuRows.forEach(r => { resonanceCounts[r.resonance_tirage || 'null']++; });

      // Répartition état intérieur — quantiques purs uniquement
      const etatCounts = { calme: 0, alerte: 0, neutre: 0, perturbe: 0, null: 0 };
      anuRows.forEach(r => { etatCounts[r.etat_interieur || 'null']++; });

      // Témoignages récents (10 derniers, non nuls) — quantiques purs uniquement
      const temoignages = anuRows
        .filter(r => r.temoignage && r.temoignage.trim())
        .slice(0, 10)
        .map(r => ({ temoignage: r.temoignage, created_at: r.created_at, qrng_source: r.qrng_source }));

      return res.status(200).json({
        success: true,
        data: {
          total: anuRows.length,   // réponses valides (quantiques pures) uniquement
          totalAll: rows.length,   // total brut tous tirages confondus (info)
          avgScore,
          avgScoreAnu,
          experiencedCount,
          experiencedPct,
          qrngBreakdown,
          scoreDistrib,
          typeCounts,
          resonanceCounts,
          etatCounts,
          temoignages
        }
      });
    }

    // ── Section waitlist ──
    if (section === 'waitlist') {
      const page             = parseInt(req.query?.page  || '1', 10);
      const limit            = parseInt(req.query?.limit || '10', 10);
      const tag              = (req.query?.tag || '').trim();
      const newsletterFilter = (req.query?.newsletter || '').trim();
      const offset = (page - 1) * limit;
      let query = supabase
        .from('newsletter_contacts')
        .select('*', { count: 'exact' })
        .order('created_at', { ascending: false })
        .range(offset, offset + limit - 1);
      if (tag) query = query.contains('tags', [tag]);
      if (newsletterFilter === 'newsletter') query = query.eq('brevo_synced', true).neq('status', 'unsubscribed');
      if (newsletterFilter === 'no-newsletter') query = query.or('brevo_synced.eq.false,status.eq.unsubscribed');
      const nlStatus = (req.query?.nl_status || new URLSearchParams(req.url?.split('?')[1] || '').get('nl_status') || '').trim();
      if (nlStatus === 'unsubscribed') query = query.eq('status', 'unsubscribed');
      const { data, count, error } = await query;
      // Si la table n'existe pas (PGRST205), retourner une liste vide au lieu d'une 500
      if (error) {
        console.warn('Waitlist section error (non-fatal):', error.message);
        return res.status(200).json({
          success: true,
          data: [],
          pagination: { page, limit, total: 0, pages: 0 },
          availableTags: CONTACT_TAGS
        });
      }
      // Merger les tags hardcodés avec les tags personnalisés présents dans les données
      const knownTagValues = new Set(CONTACT_TAGS.map(t => t.value));
      const mergedTags = [...CONTACT_TAGS];
      (data || []).forEach(contact => {
        (contact.tags || []).forEach(tag => {
          if (!knownTagValues.has(tag)) {
            knownTagValues.add(tag);
            mergedTags.push({ value: tag, label: tag });
          }
        });
      });

      return res.status(200).json({
        success: true,
        data: data || [],
        pagination: { page, limit, total: count || 0, pages: Math.ceil((count || 0) / limit) },
        availableTags: mergedTags
      });
    }

    // ── Section overview / all : agrégats KPI ──
    const [waitlistRes, preordersRes, donorsRes, supportRes, syncRes, guidancesRes, subscriptionsRes, auditRes] = await Promise.all([
      supabase.from('newsletter_contacts').select('*'),
      supabase.from('preorders').select('*'),
      supabase.from('donors').select('*'),
      supabase.from('support_messages').select('id, type, status, created_at').order('created_at', { ascending: false }).limit(5),
      supabase.from('synchronicity_responses').select('score_synchronicites', { count: 'exact', head: false }),
      supabase.from('guidances').select('id, amount, status, created_at').in('status', ['confirmed', 'completed']),
      supabase.from('tore_subscriptions').select('email, plan, status, is_free, created_at').neq('status', 'payment_failed').then(r => r.error ? supabase.from('tore_subscriptions').select('email, status, created_at').neq('status', 'payment_failed') : r),
      supabase.from('audit_reports').select('summary').order('created_at', { ascending: false }).limit(1)
    ]);

    const waitlistRows    = waitlistRes.data    || [];
    const preorderRows    = preordersRes.data   || [];
    const donorRows       = donorsRes.data      || [];
    // Les dons en espèces comptent normalement dans les totaux "argent reçu" (Montant
    // dons, cagnotte...) — seule la comptabilité/URSSAF les exclut (voir import-transactions),
    // car cet argent ne transite pas par Stripe/le compte pro et n'est pas déclaré.
    const stripeDonorRows = donorRows.filter(r => r.source !== 'don-especes');
    const cashDonorRows   = donorRows.filter(r => r.source === 'don-especes');
    const recentMessages  = supportRes.data     || [];
    const syncRows        = syncRes.data        || [];
    const latestAudit     = (auditRes.data || [])[0];
    const monitoringCritical = latestAudit?.summary?.critical || 0;
    const syncAvg         = syncRows.length > 0
      ? (syncRows.reduce((s, r) => s + (r.score_synchronicites || 0), 0) / syncRows.length).toFixed(1)
      : null;

    // Calcul abonnements Tore (revenus totaux = chaque abonnement × son prix mensuel)
    const subscriptionRows = subscriptionsRes.data || [];
    const planPrice = () => 8; // abonnement Tore unique (l'ancien plan Découverte à 5€ n'existe plus)
    // is_free peut être absent si la migration n'a pas tourné — on l'exclut seulement si explicitement true
    const subscriptionsTotal = subscriptionRows.reduce((s, r) => r.is_free === true ? s : s + planPrice(r.plan), 0);
    const SYSTEM_EMAILS = ['audit@oradia.fr', 'contact@oradia.fr'];
    const subscriptionsActive = subscriptionRows.filter(r => r.status === 'active' && !SYSTEM_EMAILS.includes(r.email)).length;

    // Calcul guidances
    const guidanceRows       = guidancesRes.data || [];
    const guidancesTotal     = guidanceRows.reduce((s, r) => s + ((r.amount || 0) / 100), 0);
    const guidancesConfirmed = guidanceRows.filter(r => r.status === 'confirmed').length;
    const guidancesCompleted = guidanceRows.filter(r => r.status === 'completed').length;
    const sumGuidances       = rows => rows.reduce((s, r) => s + ((r.amount || 0) / 100), 0);

    const now   = Date.now();
    const day1  = 24 * 3600 * 1000;
    const day7  = 7  * day1;
    const day30 = 30 * day1;

    const sumPreorders = (rows) => rows.reduce((s, r) => s + (parseFloat(r.amount_total) || parseFloat(r.amount) || 0), 0);
    // amount_total est la vraie colonne de la table donors (en euros, cf. migration
    // donors-amount-correction.sql) — "amount" n'existe pas et faisait toujours
    // remonter 0, ce qui excluait silencieusement tous les dons de ces totaux.
    const sumDonors    = (rows) => rows.reduce((s, r) => s + (parseFloat(r.amount_total) || 0), 0);

    // Séparer commandes payées et abandons (en attente / échouées)
    const paidPreorderRows      = preorderRows.filter(r => r.paid_status === 'completed');
    const abandonedPreorderRows = preorderRows.filter(r => r.paid_status !== 'completed' && r.email);

    const preordersToday = paidPreorderRows.filter(r => now - new Date(r.created_at).getTime() < day1);
    const preorders7d    = paidPreorderRows.filter(r => now - new Date(r.created_at).getTime() < day7);
    const preorders30d   = paidPreorderRows.filter(r => now - new Date(r.created_at).getTime() < day30);
    const donors7d       = donorRows.filter(r => now - new Date(r.created_at).getTime() < day7);
    const donors30d      = donorRows.filter(r => now - new Date(r.created_at).getTime() < day30);
    const guidancesToday = guidanceRows.filter(r => now - new Date(r.created_at).getTime() < day1);
    const guidances7d    = guidanceRows.filter(r => now - new Date(r.created_at).getTime() < day7);
    const guidances30d   = guidanceRows.filter(r => now - new Date(r.created_at).getTime() < day30);

    const preordersTotal  = sumPreorders(paidPreorderRows);
    // Part "livraison" des précommandes payées : cette somme est fléchée vers l'affranchissement,
    // pas disponible pour financer la fabrication — on la retire pour obtenir la vraie cagnotte.
    const preordersShippingTotal = paidPreorderRows.reduce((s, r) => s + ((parseInt(r.shipping_price_cents, 10) || 0) / 100), 0);
    const donorsTotal     = sumDonors(donorRows);
    const stripeDonorsTotal = sumDonors(stripeDonorRows);
    const cashDonorsTotal   = sumDonors(cashDonorRows);
    const globalTotal     = preordersTotal + donorsTotal + guidancesTotal + subscriptionsTotal;
    const totalContacts   = paidPreorderRows.length + donorRows.length + waitlistRows.length;
    const averageBasket   = paidPreorderRows.length > 0 ? preordersTotal / paidPreorderRows.length : 0;

    // Estimation partagée (lib/stripe-fees.js) — ces compteurs portent sur des fenêtres
    // glissantes (jour / 7j / 30j) qui ne correspondent à aucun relevé Stripe mensuel.
    // Les chiffres comptables du rapport mensuel et de l'onglet Comptabilité, eux,
    // utilisent les frais réels lus dans les balance transactions.
    const stripeFee     = (total, count) => estimateStripeFees(total, count);
    const preordersNet  = preordersTotal  - stripeFee(preordersTotal,  paidPreorderRows.length);
    // Frais Stripe uniquement sur la part Stripe des dons — les dons en espèces n'ont
    // aucun frais de traitement, tout le montant reçu est net.
    const stripeDonorsNet = stripeDonorsTotal - stripeFee(stripeDonorsTotal, stripeDonorRows.length);
    const donorsNet       = stripeDonorsNet + cashDonorsTotal;
    // Cagnotte réellement disponible pour lancer la fabrication : précommandes nettes de
    // frais Stripe ET hors part livraison (qui doit repartir en frais de port), plus tous
    // les dons nets (Stripe ET espèces — cet argent est réellement disponible pour financer
    // la fabrication, même s'il n'entre pas dans la comptabilité/URSSAF, cf. import-transactions).
    // Cagnotte : précommandes uniquement — la vente ferme (order_type = 'order') finance le
    // stock suivant, pas la fabrication de la première édition (même règle que la barre
    // publique /api/preorders/progress).
    const cagnotteRows = paidPreorderRows.filter(r => (r.order_type || 'preorder') === 'preorder');
    const cagnotteTotal = sumPreorders(cagnotteRows);
    const cagnotteNet = cagnotteTotal - stripeFee(cagnotteTotal, cagnotteRows.length);
    const cagnotteShipping = cagnotteRows.reduce((s, r) => s + ((parseInt(r.shipping_price_cents, 10) || 0) / 100), 0);
    const preordersCagnotteFabrication = Math.max(0, cagnotteNet - cagnotteShipping + donorsNet);
    const guidancesNet       = guidancesTotal       - stripeFee(guidancesTotal,       guidanceRows.length);
    const subscriptionsNet   = subscriptionsTotal   - stripeFee(subscriptionsTotal,   subscriptionRows.length);
    const globalNet          = preordersNet + donorsNet + guidancesNet + subscriptionsNet;

    const donorsToday = donorRows.filter(r => now - new Date(r.created_at).getTime() < day1);
    const revToday    = sumPreorders(preordersToday) + sumDonors(donorsToday)  + sumGuidances(guidancesToday);
    const rev7d       = sumPreorders(preorders7d)    + sumDonors(donors7d)     + sumGuidances(guidances7d);
    const rev30d      = sumPreorders(preorders30d)   + sumDonors(donors30d)    + sumGuidances(guidances30d);
    const netRevToday = revToday - stripeFee(revToday, preordersToday.length + donorsToday.length + guidancesToday.length);
    const netRev7d    = rev7d    - stripeFee(rev7d,    preorders7d.length   + donors7d.length   + guidances7d.length);
    const netRev30d   = rev30d   - stripeFee(rev30d,   preorders30d.length  + donors30d.length  + guidances30d.length);

    // Nombre d'oracles commandés (somme des quantités dans items[], pas juste le nb de commandes)
    const countOracles = (rows) => rows.reduce((sum, r) => {
      if (Array.isArray(r.items) && r.items.length > 0) {
        const qty = r.items.reduce((s, item) => { const q = Number(item?.quantity); return s + (Number.isFinite(q) && q > 0 ? q : 0); }, 0);
        return sum + (qty > 0 ? qty : 1);
      }
      return sum + 1;
    }, 0);
    const oraclesCount = countOracles(paidPreorderRows);

    return res.status(200).json({
      success: true,
      data: {
        preorders: {
          count:        paidPreorderRows.length,
          oraclesCount,
          total:        preordersTotal,
          net:          preordersNet,
          shippingTotal:          preordersShippingTotal,
          cagnotteFabrication:    preordersCagnotteFabrication,
          noEmail:      paidPreorderRows.filter(r => !r.email).length,
          averageBasket,
          abandoned:    abandonedPreorderRows.length
        },
        donors: {
          count:   donorRows.length,
          // total/net = tous les dons reçus (Stripe + espèces) — seule la comptabilité/URSSAF
          // (onglet Comptabilité, import-transactions) exclut les dons en espèces.
          total:   donorsTotal,
          net:     donorsNet,
          noEmail: donorRows.filter(r => !r.email).length,
          cashCount: cashDonorRows.length,
          cashTotal: cashDonorsTotal
        },
        waitlist: {
          count:      waitlistRows.length,
          notSynced:  waitlistRows.filter(r => !r.brevo_synced).length,
          newThisWeek: waitlistRows.filter(r => now - new Date(r.created_at).getTime() < day7).length
        },
        guidances: {
          count:     guidanceRows.length,
          confirmed: guidancesConfirmed,
          completed: guidancesCompleted,
          total:     guidancesTotal,
          net:       guidancesNet
        },
        support: {
          recent:     recentMessages,
          newCount:   recentMessages.filter(m => m.status === 'new').length
        },
        synchronicity: {
          total:    syncRows.length,
          avgScore: syncAvg
        },
        subscriptions: {
          count:  subscriptionsActive,
          total:  subscriptionsTotal
        },
        monitoring: {
          critical: monitoringCritical
        },
        global: {
          total:         globalTotal,
          net:           globalNet,
          totalContacts,
          // Répartition pour camembert (#29)
          breakdown: {
            preorders:     preordersTotal,
            donors:        donorsTotal,
            guidances:     guidancesTotal,
            subscriptions: subscriptionsTotal
          }
        },
        performance: {
          revenueToday:    revToday,    netRevenueToday:    netRevToday,
          revenue7d:       rev7d,       netRevenue7d:       netRev7d,
          revenue30d:      rev30d,      netRevenue30d:      netRev30d,
          conversionRate:  totalContacts > 0 ? ((preorderRows.length + donorRows.length) / totalContacts * 100) : 0
        }
      }
    });
  } catch (error) {
    console.error('Data error:', error);
    return res.status(error.statusCode || 500).json({ error: error.message });
  }
}

// ── CONTACTS EXPORT ─────────────────────────────────────────────────────
async function handleContactsExport(req, res) {
  if (req.method !== 'GET') return res.status(405).json({ error: 'Method not allowed' });
  try {
    verifyAdminAuth(req);

    const supabase = createClient(
      process.env.SUPABASE_URL,
      process.env.SUPABASE_SERVICE_ROLE_KEY
    );

    // Format mondial-relay : export des commandes à livrer en point relais
    const urlParams = new URLSearchParams(req.url?.split('?')[1] || '');
    const format = urlParams.get('format') || req.query?.format || 'standard';

    // Format preorders : export complet des précommandes
    if (format === 'preorders') {
      const { data: orders, error } = await supabase
        .from('preorders')
        .select('created_at, email, full_name, offer, amount_total, paid_status, shipping_method, shipping_address, address_complement, postal_code, city, country, relay_name, relay_address1, relay_postal_code, relay_city, tracking_number, shipping_status')
        .order('created_at', { ascending: false });
      if (error) throw error;

      const esc = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
      const header = [
        'Date', 'Email', 'Nom', 'Offre', 'Montant (€)', 'Statut paiement',
        'Mode livraison', 'Adresse domicile', 'Point relais', 'Tracking', 'Statut expédition'
      ].map(esc).join(',');

      const rows = (orders || []).map(r => {
        const adresseDomicile = r.shipping_method === 'home'
          ? [r.shipping_address, r.address_complement, r.postal_code, r.city, r.country].filter(Boolean).join(', ')
          : '';
        const pointRelais = r.shipping_method === 'relay'
          ? [r.relay_name, r.relay_address1, r.relay_postal_code, r.relay_city].filter(Boolean).join(', ')
          : '';
        return [
          r.created_at ? new Date(r.created_at).toLocaleDateString('fr-FR') : '',
          r.email, r.full_name, r.offer,
          r.amount_total != null ? parseFloat(r.amount_total).toFixed(2).replace('.', ',') : '',
          r.paid_status, r.shipping_method,
          adresseDomicile, pointRelais,
          r.tracking_number || '', r.shipping_status || ''
        ].map(esc).join(',');
      });

      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', 'attachment; filename=precommandes-oradia.csv');
      return res.status(200).send('﻿' + header + '\n' + rows.join('\n'));
    }

    if (format === 'mondial-relay') {
      const { data: orders, error } = await supabase
        .from('preorders')
        .select('id, email, full_name, relay_id, relay_address1, relay_postal_code, relay_city, relay_country, shipping_status, created_at')
        .eq('shipping_method', 'relay')
        .order('created_at', { ascending: false });

      if (error) throw error;

      const esc = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;

      // Colonnes dans l'ordre d'import Mondial Relay
      const header = ['Nom', 'Prénom', 'Adresse1', 'CodePostal', 'Ville', 'Pays',
        'NumeroPointRelais', 'Téléphone', 'Email', 'Poids', 'Reference'].map(esc).join(',');

      const rows = (orders || []).map(r => {
        const [firstName = '', ...lastParts] = (r.full_name || '').trim().split(' ');
        const lastName = lastParts.join(' ') || firstName;
        const firstNameOnly = lastParts.length > 0 ? firstName : '';
        return [
          lastName, firstNameOnly,
          r.relay_address1 || '',
          r.relay_postal_code || '',
          r.relay_city || '',
          r.relay_country || 'FR',
          r.relay_id || '',
          '',
          r.email,
          '800',
          r.id || ''
        ].map(esc).join(',');
      });

      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', 'attachment; filename=mondial-relay-export.csv');
      return res.status(200).send('﻿' + header + '\n' + rows.join('\n'));
    }

    // Format standard : export de la liste newsletter
    const { data: waitlist, error } = await supabase
      .from('newsletter_contacts')
      .select('email, created_at, source, status')
      .order('created_at', { ascending: false });

    if (error) throw error;

    const esc = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
    const header = ['Email', 'Date inscription', 'Source', 'Statut'].map(esc).join(',');
    const rows = (waitlist || []).map(row => [
      row.email,
      row.created_at ? new Date(row.created_at).toLocaleDateString('fr-FR') : '',
      row.source || '',
      row.status || ''
    ].map(esc).join(','));

    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename=contacts-oradia.csv');
    return res.status(200).send('﻿' + header + '\n' + rows.join('\n'));
  } catch (error) {
    console.error('Export error:', error);
    return res.status(error.statusCode || 500).json({ error: error.message });
  }
}

// ── COMMUNICATION (newsletter + emails promotionnels) ───────────────────

const PROMO_TYPE_LABELS = {
  lancement_precommande: 'Lancement de précommande',
  evenement: "Annonce d'événement",
  reduction: 'Réduction / code promo',
  offre_speciale: 'Offre spéciale',
  soldes: 'Soldes'
};

const NL_TON_LABELS = {
  contemplatif: 'contemplatif et incarné',
  poetique: 'poétique et sensoriel',
  scientifique: 'ancré et scientifique',
  narratif: 'narratif, sous forme de récit court'
};

// Faits concrets sur le produit, à disposition du modèle pour ancrer le texte
// dans le réel plutôt que dans des généralités marketing.
const PRODUIT_FACTS = [
  `Le Tore — L’Oracle des Passerelles : un oracle de 64 cartes (80x120mm), illustrations originales.`,
  `Le coffret physique contient : 64 cartes, un livret A5 de 200 pages avec un conte initiatique, une pièce de tirage, une boîte rigide.`,
  `Chaque tirage traverse 6 niveaux de lecture : émotion, besoin, transmutation, archétype, révélation, action.`,
  `L'oracle tourne aussi en ligne sur oradia.fr : 2 tirages gratuits, puis accès complet à 8€/mois (espace personnel + historique des tirages).`,
  `Offres de lancement précommande : STANDARD à 38€ (coffret complet), ÉDITION SIGNATURE à 42€ — 100 exemplaires (coffret + dédicace personnalisée), GUIDANCE OFFERTE à 48€ (coffret + dédicace + séance de guidance en visio de 30 min).`
].join('\n');

function buildGeneratePrompt(body) {
  const { type, intention, source, ton, energie, idees_bonus, promo_type, promo_details, cta_text, cta_url } = body;

  const voiceRules = [
    `Tu écris au nom d'une personne réelle, la créatrice d'ORADIA (oracle de cartes "Le Tore"), pas au nom d'une marque ou d'une équipe.`,
    `Écris à la première personne du singulier ("je", "mon", "ma", "moi") — jamais "nous", "notre" ou "l'équipe Oradia".`,
    `Phrases courtes et directes. Vocabulaire simple, concret, parlé. Pas de tournures alambiquées, pas de jargon marketing, pas de superlatifs ("incroyable", "magique", "extraordinaire").`,
    `Évite absolument les formules génériques de newsletter de créateur·rice ("C'est le moment", "Après des mois de travail", "Je suis vraiment impatiente de te montrer", "ça me permet de financer l'impression", "n'hésite pas à m'écrire, je lis vraiment les messages"). Remplace les affirmations vagues ("c'est beau", "c'est pensé pour durer", "je suis contente du résultat") par des faits concrets et vérifiables sur le produit.`,
    `N'utilise jamais le tiret cadratin (—) dans le texte, y compris pour les listes. Pour une liste d'options ou de prix, utilise un retour à la ligne simple ou un tiret normal "-" suivi d'un espace.`,
    `Utilise les faits suivants sur le produit pour ancrer le texte (n'en cite que ceux qui sont pertinents pour ce message, ne les recopie pas tous mécaniquement) :\n${PRODUIT_FACTS}`,
    `Termine par une formule de signature simple à la première personne (ex : "À très vite,") sans nom de marque ni "L'équipe ORADIA" — laisse la place libre pour une signature personnelle.`
  ];

  if (type === 'promo') {
    return [
      ...voiceRules,
      `Rédige un email promotionnel pour : ${PROMO_TYPE_LABELS[promo_type] || promo_type || 'une communication spéciale'}.`,
      `Sujet / annonce : ${intention}`,
      promo_details ? `Détails à intégrer : ${promo_details}` : '',
      `Ton : sincère et incarné, mais surtout informatif et concret — explique ce qu'est le produit, ce qu'il contient, ce qui change, avant de chercher à créer de l'émotion.`,
      `Si l'annonce porte sur une offre ou un lancement avec plusieurs formules (ex : plusieurs prix ou options), présente-les de façon structurée et lisible (une ligne par option avec son prix et ce qu'elle inclut), pas fondues dans un paragraphe.`,
      `Le bouton d'action de l'email s'intitule : "${cta_text || 'Découvrir'}"${cta_url ? ` et pointe vers ${cta_url}` : ''}. Tu peux y faire référence dans le texte avec une phrase d'appel à l'action explicite juste avant.`,
      ``,
      `Réponds STRICTEMENT dans ce format, sans rien ajouter avant ou après :`,
      `OBJET: <objet de l'email, percutant et concret, sans emoji excessif>`,
      ``,
      `<corps de l'email en texte brut, sans markdown, sans tiret cadratin (—) ; autant de paragraphes et de lignes que nécessaire pour être clair, y compris des listes avec "-" si besoin>`
    ].filter(Boolean).join('\n');
  }

  return [
    ...voiceRules,
    `Rédige la newsletter hebdomadaire sur le thème : ${intention}.`,
    source && source.trim()
      ? `Inspire-toi de la ou des source(s) suivante(s) pour illustrer le propos : ${source}.`
      : `Pars d'une observation du vivant (nature, saison, geste quotidien) pour illustrer le propos.`,
    `Ton : ${NL_TON_LABELS[ton] || NL_TON_LABELS.contemplatif}.`,
    energie ? `Énergie du moment à intégrer si pertinent : ${energie}.` : '',
    idees_bonus ? `Fragments du carnet à utiliser si pertinent :\n${idees_bonus}` : '',
    ``,
    `Réponds STRICTEMENT dans ce format, sans rien ajouter avant ou après :`,
    `OBJET: <objet de l'email>`,
    ``,
    `<corps de la newsletter en texte brut, 3 à 5 paragraphes courts, sans markdown>`
  ].filter(Boolean).join('\n');
}

// Email de réponse aux messages support/témoignages/suggestions envoyé depuis le
// dashboard (onglet Support technique). Reprend l'habillage visuel des autres emails
// Oradia (bandeau image en tête, carte bleu nuit/doré) au lieu d'une carte nue sans
// image ni pied de page, et se termine par un encart de découverte de l'Oracle
// (précommande) comme un rappel discret, cohérent avec le reste des communications.
function buildSupportReplyEmailHtml({ message }) {
  const safeMsg = nlEscHtml(message).replace(/\n/g, '<br>');
  const cardInner = nlForceOpaqueCells(`
  <tr><td style="padding:0; line-height:0;">
    <a href="https://oradia.fr" target="_blank" style="display:block; line-height:0;">
      <img src="https://oradia.fr/images/medias/banniere-youtube-v2.webp" alt="Oradia" width="700" style="display:block; width:100%; height:auto; max-width:700px;">
    </a>
  </td></tr>
  <tr><td style="padding:30px 32px 4px;">
    <div style="color:#c8c0a8; font-size:15px; line-height:1.8; font-family:Georgia,serif;">${safeMsg}</div>
  </td></tr>
  <tr><td style="padding:24px 32px 0; text-align:center;">
    <span style="display:inline-block; width:48px; height:1px; background:linear-gradient(90deg,transparent,rgba(212,175,55,0.4)); vertical-align:middle;"></span>
    <span style="display:inline-block; width:6px; height:6px; background:#d4af37; border-radius:50%; opacity:0.55; vertical-align:middle; margin:0 10px;"></span>
    <span style="display:inline-block; width:48px; height:1px; background:linear-gradient(90deg,rgba(212,175,55,0.4),transparent); vertical-align:middle;"></span>
  </td></tr>
  <tr><td style="padding:20px 32px 4px; text-align:center;">
    <p style="margin:0 0 4px; color:#c8c0a8; font-size:13px; font-style:italic; opacity:0.7; font-family:Georgia,serif;">À très vite,</p>
    <p style="margin:0 0 2px; color:#d4af37; font-size:44px; font-family:'Dancing Script','Brush Script MT','Apple Chancery',cursive; font-weight:700; line-height:1.1;">Rudy</p>
    <p style="margin:0; color:#c8c0a8; font-size:11px; letter-spacing:0.2em; text-transform:uppercase; opacity:0.55; font-family:Georgia,serif;">Fondateur d'Oradia</p>
  </td></tr>
  <tr><td style="padding:28px 24px 0;">
    <table width="100%" cellpadding="0" cellspacing="0" style="border:1px solid rgba(212,175,55,0.3); border-radius:14px; overflow:hidden;">
      <tr><td style="padding:24px 28px; text-align:center; background:linear-gradient(135deg,#0c1e3a,#07152b);">
        <p style="margin:0 0 4px; color:#d4af37; font-size:11px; text-transform:uppercase; letter-spacing:0.15em; font-family:Georgia,serif;">Oracle ORADIA</p>
        <p style="margin:0 0 16px; color:#c8c0a8; font-size:13px; font-family:Georgia,serif;">L’Oracle des Passerelles — précommandez votre exemplaire</p>
        <a href="https://oradia.fr/precommande-oracle.html" style="display:inline-block; background:linear-gradient(135deg,#d4af37,#f5e7a1); color:#0a192f; text-decoration:none; padding:13px 36px; border-radius:50px; font-weight:700; font-size:14px; letter-spacing:0.05em;">Découvrir l'Oracle</a>
      </td></tr>
    </table>
  </td></tr>
  <tr><td style="padding:28px 32px 24px; text-align:center;">
    <p style="margin:0 0 14px;"><a href="https://oradia.fr" style="color:#d4af37; text-decoration:none; font-size:13px; letter-spacing:0.08em; font-family:Georgia,serif;">oradia.fr</a></p>
    <table role="presentation" cellpadding="0" cellspacing="0" border="0" align="center" style="margin:0 auto;"><tr><td style="padding:0 7px;"><a href="https://www.facebook.com/profile.php?id=61591590952794" target="_blank"><img src="https://oradia.fr/images/medias/icon-facebook.webp" alt="Facebook" width="32" height="32" style="display:block;width:32px;height:32px;border:0;"></a></td><td style="padding:0 7px;"><a href="https://instagram.com/oradia_oracle_officiel" target="_blank"><img src="https://oradia.fr/images/medias/icon-instagram.webp" alt="Instagram" width="32" height="32" style="display:block;width:32px;height:32px;border:0;"></a></td><td style="padding:0 7px;"><a href="https://www.youtube.com/@oradiafr" target="_blank"><img src="https://oradia.fr/images/medias/icon-youtube.webp" alt="YouTube" width="32" height="32" style="display:block;width:32px;height:32px;border:0;"></a></td></tr></table>
  </td></tr>`, '#0a192f');

  return `<!DOCTYPE html>
<html lang="fr"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"></head>
<body style="margin:0; padding:0; background-color:#040d1c;">
<table width="100%" cellpadding="0" cellspacing="0" bgcolor="#040d1c" background="https://oradia.fr/images/oradia-hero-4k.webp" style="background-color:#040d1c; background-image:url('https://oradia.fr/images/oradia-hero-4k.webp'); background-size:cover; background-position:center; background-repeat:no-repeat;">
<tr><td align="center" style="padding:32px 12px;">
<table width="100%" cellpadding="0" cellspacing="0" bgcolor="#0a192f" style="background-color:#0a192f; max-width:700px; margin:0 auto; border-radius:16px; overflow:hidden; border:1px solid rgba(212,175,55,0.18); box-shadow:0 10px 40px rgba(0,0,0,0.4);">
${cardInner}
</table>
</td></tr>
</table>
</body></html>`;
}

function nlEscHtml(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function nlAbsUrl(path) {
  if (!path) return '';
  return /^https?:\/\//.test(path) ? path : `https://oradia.fr${path.startsWith('/') ? '' : '/'}${path}`;
}

// Les liens insérés dans l'éditeur du dashboard doivent survivre jusqu'à l'email.
// Le filtre de balises ne garde que <a> sans ses attributs : on réinjecte ici le href
// (validé : http, https, mailto ou chemin absolu du site) et le style, car aucun client
// mail n'applique de feuille de style externe — un <a> nu s'afficherait en bleu souligné
// par défaut, illisible sur le fond sombre.
function nlStyleLinks(html) {
  return String(html).replace(/<a\b([^>]*)>/gi, (_tag, attrs) => {
    const m = String(attrs).match(/href\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i);
    const href = (m ? (m[1] ?? m[2] ?? m[3] ?? '') : '').replace(/&amp;/g, '&').trim();
    if (!/^(?:https?:\/\/|mailto:|\/)/i.test(href)) return ''; // javascript:, data:, ancre… : lien retiré, texte conservé
    const url = href.startsWith('/') ? nlAbsUrl(href) : href;
    return `<a href="${nlEscHtml(url)}" target="_blank" style="color:#d4af37; text-decoration:underline;">`;
  });
}

// Le webmail Hotmail / Outlook.com a un comportement différent du reste (y compris
// d'Outlook de bureau) : il ignore bgcolor et background-color posés sur une <table>
// et ne respecte que ce qui est déclaré directement sur chaque <td>. La carte de
// contenu n'avait son fond opaque que sur la <table> elle-même — invisible pour ce
// client précis, qui laissait alors transparaître l'image de fond de la table
// extérieure derrière le texte. On force donc bgcolor sur chaque cellule de la carte,
// sauf celles qui portent déjà un dégradé doré volontaire (boutons, séparateurs) —
// leur fond de secours doit rester doré, pas la couleur sombre de la carte.
function nlForceOpaqueCells(html, color) {
  return String(html).replace(/<td((?:\s+[a-zA-Z-]+\s*=\s*"[^"]*")*)\s*>/gi, (full, attrs) => {
    if (/\bbgcolor\s*=/i.test(attrs) || /linear-gradient/i.test(attrs)) return full;
    // bgcolor seul suffit pour Outlook desktop (moteur Word), mais l'app mobile
    // Outlook/Hotmail l'ignore et n'honore que le CSS inline : les deux sont donc
    // nécessaires, jamais l'un sans l'autre.
    const withBg = /\bstyle\s*=\s*"([^"]*)"/i.test(attrs)
      ? attrs.replace(/\bstyle\s*=\s*"([^"]*)"/i, (m, css) => `style="background-color:${color};${css}"`)
      : `${attrs} style="background-color:${color};"`;
    return `<td bgcolor="${color}"${withBg}>`;
  });
}

// ── Corrections typographiques du corps des communications ────────────────────
// Le texte vient du générateur IA puis d'une retouche à la main : il manque
// régulièrement le point final d'un paragraphe, et les espaces insécables que la
// typographie française impose devant ; : ! ? et à l'intérieur des guillemets.
// La correction se fait au rendu (et pas à la génération) pour que l'aperçu du
// dashboard, l'envoi de test et l'envoi réel affichent toujours la même chose,
// quelle que soit la façon dont le brouillon a été écrit ou modifié.
const NL_NBSP = '\u00a0'; // insécable classique — le fin (U+202F) passe mal dans certains clients mail

// Met de côté ce qui ne doit jamais être retouché : balises, entités HTML, URLs
// et adresses email. Sans ça, le « : » de « https:// » serait traité comme une
// ponctuation double et le « ; » de « &amp; » comme une fin de proposition.
function nlShieldMarkup(html) {
  const shielded = [];
  const text = String(html).replace(
    /(<[^>]+>)|(&(?:[a-zA-Z][a-zA-Z0-9]*|#\d+);)|((?:https?:\/\/|mailto:)[^\s<]+)|([\w.+-]+@[\w-]+\.[\w.-]+)/g,
    (match, tag, entity) => {
      shielded.push({ text: match, kind: tag ? 'tag' : entity ? 'entity' : 'link' });
      return `\u0000${shielded.length - 1}\u0000`;
    }
  );
  return { text, shielded };
}

function nlUnshieldMarkup(text, shielded) {
  return text.replace(/\u0000(\d+)\u0000/g, (_, i) => shielded[Number(i)].text);
}

// Ajoute le point final manquant. Opère sur le dernier fragment de texte réel :
// un paragraphe qui finit par « …</strong> » doit recevoir son point avant la
// balise fermante, pas après.
function nlAddFinalPeriod(text, shielded) {
  const parts = text.split(/(\u0000\d+\u0000)/);
  for (let i = parts.length - 1; i >= 0; i--) {
    const placeholder = parts[i].match(/^\u0000(\d+)\u0000$/);
    if (placeholder) {
      // Une balise fermante ne compte pas comme fin de paragraphe : on continue
      // à remonter. Une URL ou une entité, si — on ne colle pas un point derrière.
      if (shielded[Number(placeholder[1])].kind === 'tag') continue;
      return text;
    }
    const trimmed = parts[i].replace(/\s+$/, '');
    if (!trimmed) continue;
    // Déjà ponctué, ou terminé par un guillemet / une parenthèse / un tiret : rien à faire.
    if (/[.!?…:;»"')\]\-–—]$/.test(trimmed)) return text;
    // Se termine par autre chose qu'une lettre ou un chiffre (emoji, symbole) : on s'abstient.
    if (!/[\p{L}\p{N}]$/u.test(trimmed)) return text;
    // Signature ou libellé court (« Rudy », « Bonne lecture ») : pas un paragraphe à ponctuer.
    if (trimmed.trim().split(/\s+/).length < 3) return text;
    parts[i] = trimmed + '.';
    return parts.join('');
  }
  return text;
}

/**
 * Nettoyage typographique d'un fragment de HTML déjà rendu.
 * @param {string} html fragment produit par renderPara
 * @param {{addFinalPeriod?: boolean}} [options] le point final ne s'applique qu'aux
 *        paragraphes courants — les puces d'une liste sont souvent des fragments
 *        volontairement non ponctués.
 */
function nlFixTypography(html, { addFinalPeriod = false } = {}) {
  const { text, shielded } = nlShieldMarkup(html);
  let out = text
    // Un paragraphe d\u00e9j\u00e0 d\u00e9coup\u00e9 n'a plus de retour \u00e0 la ligne significatif : ceux qui
    // restent viennent d'un copier-coller (Google Docs, ChatGPT/Gemini...) et doivent \u00eatre
    // trait\u00e9s comme un simple espace. Sans cette normalisation, un saut de ligne coll\u00e9 juste
    // avant une ponctuation double (\u00ab ? \u00bb, \u00ab ! \u00bb...) n'\u00e9tait pas reconnu par la r\u00e8gle
    // d'espace ins\u00e9cable ci-dessous (qui ne savait reconna\u00eetre que l'espace normal et
    // l'ins\u00e9cable) : l'ins\u00e9cable n'\u00e9tait alors jamais ins\u00e9r\u00e9, et la ponctuation pouvait se
    // retrouver seule en d\u00e9but de ligne suivante \u00e0 l'affichage.
    .replace(/[ \t]{2,}/g, ' ')                                                  // espaces multiples
    .replace(/[\r\n]+/g, ' ')                                                    // saut de ligne interne \u2192 espace simple
    .replace(/[ \u00a0\u202f]+([,.])/g, '$1')                                    // pas d'espace avant , et .
    .replace(/([^\s\u00a0\u202f])[ \u00a0\u202f]*([;:!?]+)/g, `$1${NL_NBSP}$2`)  // insécable avant ponctuation double
    .replace(/«[ \u00a0\u202f]*/g, `«${NL_NBSP}`)                                // « ouvrant collé par une insécable
    .replace(/[ \u00a0\u202f]*»/g, `${NL_NBSP}»`)                                // » fermant idem
    .replace(/([,;:!?])([\p{L}«"'(])/gu, '$1 $2')                                // espace manquant après la ponctuation
    // Espace manquant après un point de fin de phrase (« ne disent pas.Les silences »).
    // Le point est le cas délicat : on n'insère l'espace que si le caractère qui précède
    // est une minuscule ou un chiffre ET que celui qui suit est une majuscule. Les sigles
    // (« S.N.C.F »), les décimales et les extensions de fichier restent donc intacts ;
    // les URLs et adresses email sont déjà mises à l'abri par nlShieldMarkup.
    .replace(/([\p{Ll}\p{N}][.…]+)(?=[\p{Lu}«])/gu, '$1 ');
  if (addFinalPeriod) out = nlAddFinalPeriod(out, shielded);
  return nlUnshieldMarkup(out, shielded);
}

// Consulte le registre de fonctionnalités. Si la table/migration n'existe pas
// encore, ou si le flag n'est pas défini, on considère la feature active par
// défaut (fail-open) pour ne jamais casser une fonctionnalité existante.
async function isFeatureEnabled(supabase, key) {
  try {
    const { data, error } = await supabase.from('feature_flags').select('enabled').eq('key', key).maybeSingle();
    if (error || !data) return true;
    return data.enabled !== false;
  } catch { return true; }
}

// Numéro de semaine ISO 8601 (ex: "2026-W39") — sert de clé d'idempotence pour
// le tirage hebdomadaire (cron-tirage-hebdo) : évite de générer deux brouillons
// pour la même semaine si le cron est relancé (retry Vercel, test manuel...).
function getIsoWeekKey(date) {
  const d = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
  const dayNum = d.getUTCDay() || 7;
  d.setUTCDate(d.getUTCDate() + 4 - dayNum);
  const yearStart = new Date(Date.UTC(d.getUTCFullYear(), 0, 1));
  const weekNum = Math.ceil((((d - yearStart) / 86400000) + 1) / 7);
  return `${d.getUTCFullYear()}-W${String(weekNum).padStart(2, '0')}`;
}

// Convertit "le même jour calendaire que `date`, à hour:minute heure de Paris"
// en instant UTC — nécessaire car le décalage Paris/UTC change avec l'heure
// d'été (+2 l'été, +1 l'hiver) : un cron Vercel fige un horaire UTC fixe à
// l'année, ce qui déplacerait l'envoi d'une heure pendant la moitié de
// l'année si on se contentait de coder l'un des deux décalages en dur.
// Intl.DateTimeFormat interroge la vraie base de données de fuseaux (ICU,
// incluse dans Node) : pas de dépendance supplémentaire nécessaire.
function frenchLocalTimeToUtc(date, hour, minute) {
  const y = date.getUTCFullYear(), m = date.getUTCMonth(), d = date.getUTCDate();
  const guess = new Date(Date.UTC(y, m, d, hour, minute, 0));
  const fmt = new Intl.DateTimeFormat('en-US', {
    timeZone: 'Europe/Paris', hour12: false,
    hour: '2-digit', minute: '2-digit'
  });
  const parts = fmt.formatToParts(guess).reduce((acc, p) => { acc[p.type] = p.value; return acc; }, {});
  const gotMinutes = (parseInt(parts.hour, 10) % 24) * 60 + parseInt(parts.minute, 10);
  const wantedMinutes = hour * 60 + minute;
  return new Date(guess.getTime() + (wantedMinutes - gotMinutes) * 60000);
}

// Largeur des vignettes dans la grille des cartes — un cinquième de la
// carte du dashboard pour rester lisible sur 3 colonnes.
const WEEKLY_TIRAGE_CARD_IMG_WIDTH = 90;

// Couleur d'accent par famille, reprise du plateau de tirage (tore.html) —
// juste un repère visuel discret sur chaque vignette de la grille, pas une
// reproduction exacte de la disposition en mandala (peu fiable en email,
// les clients mail ne gèrent pas le positionnement absolu/rotation).
const TIRAGE_FAMILY_COLORS = {
  emotions: '#c9605c', besoins: '#d98a3d', transmutation: '#d4af37',
  archetypes: '#8b6fc0', revelations: '#4caf7d', actions: '#c9a63d',
  memoire_cosmos: '#5b82d9'
};
// Découpe grossière en phrases (le texte vient d'une analyse narrative générée
// par l'IA, pas d'un document technique — pas besoin de gérer les abréviations).
// Le lookbehind garde le point final que ce soit ou non suivi d'un espace, et
// conserve la dernière phrase même si elle n'est pas ponctuée.
function splitSentences(text) {
  return String(text).split(/(?<=[.!?])\s+/).map(s => s.trim()).filter(Boolean);
}

// Bloc "carte" pour les textes d'analyse (explorer / synthèse). Le texte généré
// par l'IA arrive en un seul paragraphe assez long : rendu tel quel en pleine
// largeur et justifié comme le reste de l'email, il formait un pavé de texte
// dense et peu engageant à l'écran. On le scinde en paragraphes de 2 phrases,
// alignés à gauche (le justifié aggrave l'effet de bloc), et on l'encadre dans
// un bloc distinct avec son propre libellé — une carte de contenu plutôt qu'un
// paragraphe perdu au milieu de l'email.
function tirageCardBox(label, text, accentColor) {
  const sentences = splitSentences(text);
  const paragraphs = [];
  for (let i = 0; i < sentences.length; i += 2) paragraphs.push(sentences.slice(i, i + 2).join(' '));
  if (!paragraphs.length) paragraphs.push(text);

  const paragraphsHtml = paragraphs
    .map(p => nlFixTypography(nlEscHtml(p), { addFinalPeriod: true }))
    .map(p => `<p style="margin:0 0 10px; color:#c8c0a8; font-size:14px; line-height:1.75; font-family:Georgia,serif; text-align:left;">${p}</p>`)
    .join('');

  return `<tr><td style="padding:0 24px 18px;">
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:rgba(212,175,55,0.05); border-left:3px solid ${accentColor};">
      <tr><td style="padding:16px 20px 4px;">
        <p style="margin:0 0 8px; color:${accentColor}; font-size:11px; font-weight:700; text-transform:uppercase; letter-spacing:0.08em; font-family:Georgia,serif;">${nlEscHtml(label)}</p>
        ${paragraphsHtml}
      </td></tr>
    </table>
  </td></tr>`;
}

// Ligne de clôture, légère et centrée (pas une carte d'analyse) — signe qu'on
// quitte la partie "lecture dense" de l'email avant le bouton d'action.
function tirageClosingRow(text) {
  return `<tr><td style="padding:4px 32px 4px; text-align:center;">
    <p style="margin:0; color:#9a8a6a; font-size:14px; font-style:italic; line-height:1.7; font-family:Georgia,serif;">${nlFixTypography(nlEscHtml(text), { addFinalPeriod: true })}</p>
  </td></tr>`;
}

// Grille compacte des cartes (3 par ligne), en table HTML — nécessaire car le
// pipeline normal des paragraphes ne garde que des balises en ligne
// (b/strong/i/em/u/br/ul/ol/li/a) et filtre <table>/<tr>/<td>/<img> : une
// vraie disposition en grille ne peut pas passer par ce chemin-là, une seule
// image par paragraphe à la fois. Inséré tel quel via extra.raw_content_append
// (voir buildCommunicationEmailHtml).
function buildTirageCardsGridHtml(cards) {
  const cells = [];
  cards.forEach(card => {
    const familyLabel = FAMILY_LABELS[card.family] || card.family;
    const familyColor = TIRAGE_FAMILY_COLORS[card.family] || '#d4af37';
    cells.push({ name: card.name, label: familyLabel, color: familyColor });
    if (card.bridgeCard) {
      // Reprend la couleur ET le nom de la famille d'origine (plutôt qu'une
      // couleur neutre et le seul mot "Passerelle") : dans une grille de 3
      // colonnes, la carte passerelle ne se retrouve pas forcément juste à
      // côté de la carte dont elle découle — sans ce rattachement explicite,
      // rien à l'écran n'indiquait à quelle carte elle appartenait.
      cells.push({ name: card.bridgeCard.name, label: `Passerelle · ${familyLabel}`, color: familyColor });
    }
  });

  // Largeur fixe de la cellule (image + son padding horizontal), en pixels sur
  // le <td> — pas en pourcentage. Auparavant les lignes complètes (3 cartes)
  // utilisaient width="33%" pendant que la dernière ligne incomplète utilisait
  // une largeur fixe : deux structures différentes que certains moteurs de
  // rendu mail (table-layout automatique) ne dimensionnaient pas de la même
  // façon, d'où des cartes visiblement plus petites ou plus grandes selon leur
  // ligne, malgré un <img width="90"> strictement identique partout. Toutes
  // les lignes utilisent donc désormais exactement la même structure (voir
  // plus bas), sans distinction ligne complète / incomplète.
  const CARD_CELL_WIDTH = WEEKLY_TIRAGE_CARD_IMG_WIDTH + 32;

  const cardHtml = (c) => {
    const url = resolveCardImageUrl(c.name);
    const img = url
      ? `<a href="${url}" target="_blank" style="display:inline-block; line-height:0;">
      <img src="${url}" alt="${nlEscHtml(c.name)}" width="${WEEKLY_TIRAGE_CARD_IMG_WIDTH}" style="display:block; width:${WEEKLY_TIRAGE_CARD_IMG_WIDTH}px; max-width:100%; height:auto; margin:0 auto; border-radius:8px; border:2px solid ${c.color};">
    </a>`
      : '';
    return `${img}
      <p style="margin:6px 0 0; color:${c.color}; font-size:10px; text-transform:uppercase; letter-spacing:0.06em; font-family:Georgia,serif;">${nlEscHtml(c.label)}</p>
      <p style="margin:2px 0 0; color:#e8d9a8; font-size:12px; font-weight:700; font-family:Georgia,serif;">${nlEscHtml(c.name)}</p>`;
  };

  // Chaque ligne (3 cartes ou moins, pour la dernière) est une table interne
  // à largeur automatique, centrée, avec des cellules à largeur fixe — qu'elle
  // soit complète ou non. Une ligne incomplète (nombre de cartes+passerelles
  // pas toujours multiple de 3) se retrouve ainsi centrée plutôt que collée à
  // gauche avec des cellules vides à droite.
  let rows = '';
  for (let i = 0; i < cells.length; i += 3) {
    const rowCells = [cells[i], cells[i + 1], cells[i + 2]].filter(Boolean);
    rows += `<tr><td align="center" style="padding:8px;">
      <table role="presentation" cellpadding="0" cellspacing="0" align="center"><tr>
        ${rowCells.map(c => `<td width="${CARD_CELL_WIDTH}" valign="top" style="padding:0 16px; text-align:center;">${cardHtml(c)}</td>`).join('')}
      </tr></table>
    </td></tr>`;
  }

  return `<tr><td style="padding:8px 20px 12px;">
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tbody>${rows}</tbody></table>
  </td></tr>`;
}

// Construit le contenu (sujet, intro, grille des cartes + analyse) du
// brouillon de newsletter du tirage hebdomadaire — voir cron-tirage-hebdo.
// Seule l'intro passe par le pipeline normal de paragraphes (`content`) ;
// la grille des cartes et le texte qui suit sont un bloc HTML unique
// (extra.raw_content_append), pour permettre une vraie disposition en
// grille plutôt qu'un empilement d'un paragraphe + une image par carte,
// qui rendait l'email interminable même une fois les images réduites.
function buildWeeklyTirageContent({ theme, cards, analysis, date }) {
  const dateLabel = date.toLocaleDateString('fr-FR', { day: 'numeric', month: 'long', year: 'numeric' });
  const subject = theme.event
    ? `Le tirage de la semaine : ${theme.event.name}`
    : `Le tirage de la semaine du ${dateLabel}`;

  // theme.intention porte déjà le contexte astro complet (Soleil, Lune, planètes
  // notables — voir lib/astro-calendar.js) suivi d'une invitation à l'interpréter :
  // pas besoin de le reconstruire ici, ni de répéter theme.label qui redirait la
  // même chose en plus court.
  const content = `<p>${theme.intention} C'est cette énergie qui inspire le tirage collectif de ce dimanche. Voici ce que les cartes en disent.</p>`;

  let rawContentAppend = buildTirageCardsGridHtml(cards);
  if (analysis?.explore) rawContentAppend += tirageCardBox('Ce que cela invite à explorer', analysis.explore, '#8b6fc0');
  if (analysis?.synthesis) rawContentAppend += tirageCardBox('Synthèse de la semaine', analysis.synthesis, '#d4af37');
  rawContentAppend += tirageClosingRow('À vous de recevoir ce que ces cartes ont fait résonner, et de le vivre à votre façon cette semaine.');

  return { subject, content, rawContentAppend };
}

// Génère le brouillon du tirage hebdomadaire (dimanche) : tirage QRNG + analyse
// IA + thème astro (pleine lune, éclipse) -> brouillon newsletter_drafts, JAMAIS
// envoyé automatiquement. Appelée depuis le cron réel (action=cron-tirage-hebdo,
// secret cron) et depuis le bouton de test du dashboard (même action, session
// admin) — un seul endroit produit le brouillon, pour que le test corresponde
// exactement à ce que le vrai cron du dimanche produirait.
async function runWeeklyTirageCron(supabase, res, { force = false } = {}) {
  try {
    const now = new Date();
    const isoWeekKey = getIsoWeekKey(now);

    // Idempotence : le cron réel (Vercel, retry compris) ne doit jamais créer
    // un second brouillon pour la même semaine. Le bouton de test du dashboard
    // passe force=true : pendant qu'on ajuste le format, cliquer "tester" doit
    // vraiment régénérer (remplacer l'ancien brouillon) plutôt que de renvoyer
    // indéfiniment le même brouillon obsolète tant qu'on est dans la même
    // semaine ISO — sans ça, aucune correction n'était jamais visible sans
    // supprimer le brouillon à la main entre chaque essai.
    const { data: existing } = await supabase
      .from('newsletter_drafts')
      .select('id')
      .eq('extra->>canal', 'tirage_hebdo')
      .eq('extra->>semaine', isoWeekKey)
      .maybeSingle();
    if (existing) {
      if (!force) {
        return res.status(200).json({ success: true, skipped: true, reason: 'already_generated', draft_id: existing.id });
      }
      await supabase.from('newsletter_drafts').delete().eq('id', existing.id);
    }

    const theme = getWeeklyAstroTheme(now);
    const { cards, qrngSource } = await drawSevenCards();

    // Post le plus récent d'un compte d'astrologie suivi par Rudy (Allô Allô Mercure),
    // ingéré par un scénario Make qui surveille sa page Facebook publique et pousse
    // chaque nouveau post vers action=ingest-astro-reference-post (handleData, secret
    // dédié MAKE_ASTRO_INGEST_SECRET) — voir supabase-migration-astro-reference-posts.sql.
    // Fenêtre de 10 jours : au-delà, un post n'a plus de lien avec la semaine en cours
    // et ne doit pas se glisser dans une analyse qui n'a rien à voir.
    let referencePost = null;
    try {
      const since = new Date(now.getTime() - 10 * 86400000).toISOString();
      const { data: refRows } = await supabase
        .from('astro_reference_posts')
        .select('post_text')
        .gte('created_at', since)
        .order('created_at', { ascending: false })
        .limit(1);
      referencePost = refRows?.[0]?.post_text || null;
    } catch (e) {
      console.error('[cron-tirage-hebdo] lecture astro_reference_posts', e.message);
    }

    const analysis = await generateAnalysisViaClaude({
      intention: theme.intention,
      cards,
      userEmail: 'cron-tirage-hebdo@oradia.fr',
      astroContext: theme.contextSentence,
      referencePost
    });

    const { subject, content, rawContentAppend } = buildWeeklyTirageContent({ theme, cards, analysis, date: now });

    // Envoi automatique le dimanche 19h heure de Paris — le brouillon est généré
    // le matin même (cron à 7h UTC, voir vercel.json) pour laisser une fenêtre
    // de relecture avant l'envoi réel. C'est le cron générique cron-send-scheduled
    // (déclenché en externe toutes les 15 min, voir son propre commentaire) qui
    // enverra effectivement la campagne Brevo dès que scheduled_at est atteint —
    // aucune nouvelle logique d'envoi ici, on rejoint le mécanisme déjà utilisé
    // par les autres newsletters programmées.
    //
    // Uniquement sur le vrai cron (force=false) : le bouton de test du dashboard
    // (force=true) régénère le brouillon n'importe quel jour de la semaine pour
    // vérifier le rendu — s'il posait aussi scheduled_at à "aujourd'hui 19h",
    // un simple clic de test un mardi programmerait un envoi réel à tous les
    // abonnés le mardi soir, dès le prochain passage du cron externe.
    const scheduledAt = force ? null : frenchLocalTimeToUtc(now, 19, 0);

    const { data, error } = await supabase
      .from('newsletter_drafts')
      .insert({
        subject,
        content,
        intention: theme.intention,
        type: 'newsletter',
        images: [],
        extra: {
          canal: 'tirage_hebdo',
          semaine: isoWeekKey,
          astro_event: theme.event?.type || null,
          astro_label: theme.label,
          qrng_source: qrngSource,
          raw_content_append: rawContentAppend
        },
        statut: 'brouillon',
        scheduled_at: scheduledAt ? scheduledAt.toISOString() : null,
        created_at: now.toISOString(),
        updated_at: now.toISOString()
      })
      .select()
      .single();
    if (error) throw error;

    const scheduleNote = scheduledAt ? ` (envoi prévu ${scheduledAt.toISOString()})` : ' (test — envoi non programmé)';
    await logSystemEvent(supabase, {
      level: 'info', source: 'cron-tirage-hebdo',
      message: `Brouillon du tirage hebdomadaire généré : ${subject}${scheduleNote}`,
      details: { draft_id: data.id, theme: theme.label, qrng_source: qrngSource, scheduled_at: scheduledAt ? scheduledAt.toISOString() : null }
    }).catch(() => {});

    // Publication Facebook/Instagram en même temps que la newsletter, sur le
    // pipeline social_posts déjà en place (cron-social-due, actif toutes les
    // heures) — voir generateSocialTexts. Uniquement sur le vrai cron (même
    // garde que scheduledAt ci-dessus) : un clic de test ne doit jamais
    // programmer une vraie publication publique. Une erreur ici (IA, image,
    // Supabase) est journalisée mais ne fait pas échouer la génération du
    // brouillon newsletter, déjà réussie à ce stade.
    let socialScheduled = false;
    if (scheduledAt) {
      try {
        const socialTextContent = [
          theme.intention,
          `Les cartes tirées cette semaine : ${cards.map(c => c.name).join(', ')}.`,
          analysis?.explore,
          analysis?.synthesis
        ].filter(Boolean).join('\n\n');
        // Volontairement pas de linkedin_text ici : le tirage hebdomadaire ne
        // doit être publié que sur Facebook/Instagram, jamais sur LinkedIn (choix
        // explicite — LinkedIn reste réservé aux publications manuelles depuis le
        // dashboard). Le scénario Make.com doit filtrer son module LinkedIn sur
        // "linkedin_text n'est pas vide" pour respecter cette distinction.
        const { facebook_text, instagram_text } = await generateSocialTexts({ subject, textContent: socialTextContent });
        // Vignette de marque fixe ("Le Tirage de la Semaine", images/newsletter/
        // tirage_astro.webp) plutôt que l'image de la première carte tirée : un
        // visuel reconnaissable d'une semaine à l'autre, cohérent avec l'identité
        // de la newsletter plutôt qu'une carte isolée hors de son contexte.
        const image_url = await ensureSafeSocialImageUrl('https://oradia.fr/images/newsletter/tirage_astro.webp');

        const { error: socialError } = await supabase.from('social_posts').insert({
          subject, facebook_text, instagram_text, image_url,
          scheduled_at: scheduledAt.toISOString()
        });
        if (socialError) throw socialError;
        socialScheduled = true;

        await logSystemEvent(supabase, {
          level: 'info', source: 'cron-tirage-hebdo',
          message: `Publication Facebook/Instagram programmée pour le tirage de la semaine (${scheduledAt.toISOString()})`,
          details: { subject }
        }).catch(() => {});
      } catch (socialErr) {
        console.error('[cron-tirage-hebdo] social post', socialErr.message);
        await logSystemEvent(supabase, {
          level: 'warn', source: 'cron-tirage-hebdo',
          message: `Échec de la programmation du post social : ${socialErr.message}`
        }).catch(() => {});
      }
    }

    return res.status(200).json({ success: true, draft_id: data.id, subject, theme: theme.label, qrng_source: qrngSource, scheduled_at: scheduledAt ? scheduledAt.toISOString() : null, social_scheduled: socialScheduled });
  } catch(e) {
    console.error('[cron-tirage-hebdo]', e.message);
    await logSystemEvent(supabase, { level: 'error', source: 'cron-tirage-hebdo', message: e.message }).catch(() => {});
    return res.status(200).json({ success: false, error: e.message });
  }
}

// Construit le HTML complet de l'email (newsletter ou promo) à partir d'un brouillon
function buildCommunicationEmailHtml(draft) {
  const subject = draft.subject || '';
  const displayTitle = subject.replace(/^Rudy d['']ORADIA\s*[-–]\s*/i, '').trim();
  const content = draft.content || '';
  const intention = draft.intention || '';
  const images = draft.images || [];
  const extra = draft.extra || {};
  const isPromo = draft.type === 'promo';
  const ctaText = extra.cta_text || (isPromo ? "Découvrir l'offre" : "Découvrir l'Oracle Oradia");
  const ctaUrl = extra.cta_url || 'https://oradia.fr';

  const badgeHtml = isPromo && extra.badge
    ? `<p style="margin:0 0 14px;"><span style="display:inline-block; background:#d4af37; color:#0a192f; padding:6px 16px; border-radius:20px; font-size:12px; font-weight:700; letter-spacing:0.1em; text-transform:uppercase;">${nlEscHtml(extra.badge)}</span></p>`
    : '';

  // Répartit les images sélectionnées dans le corps du texte (entre les paragraphes)
  // au lieu de les empiler en haut de l'email, pour aérer la lecture.
  const isHtml = /<[a-z][\s\S]*>/i.test(content);
  // Normalise les frontières de paragraphes AVANT le découpage ci-dessous, qui ne sait
  // couper que sur « </p><p> ».
  //
  // L'éditeur du dashboard est un contenteditable : le texte généré arrive en <p>, mais
  // chaque ligne ajoutée ensuite à la main crée un <div> (comportement de Chrome et Edge
  // sur la touche Entrée), ou un double <br> si la ligne a été saisie avec Maj+Entrée.
  // Ces blocs-là ne correspondant pas au motif de découpage, ils étaient absorbés par le
  // paragraphe précédent et leurs balises retirées par le filtre : dans le même email,
  // les paragraphes venant du générateur restaient aérés pendant que ceux écrits à la
  // main se retrouvaient collés au précédent. D'où l'irrégularité de mise en page.
  //
  // On isole aussi les blocs <ul>/<ol> comme paragraphes à part entière, pour que les
  // listes à puces survivent jusqu'à l'email final au lieu d'être aplaties.
  //
  // Enfin, l'éditeur est en `white-space: pre-wrap` : une partie des retours à la ligne
  // y est stockée en simple caractère \n, visible à l'écran mais réduit à une espace par
  // le rendu HTML de l'email — d'où des lignes qui se collaient entre l'aperçu et le mail
  // reçu. On les convertit donc en balises avant tout découpage, après avoir écarté les
  // \n qui ne font que séparer deux balises de bloc dans le HTML source (mise en forme
  // du code, pas du texte).
  const BLOCK_TAG = '(?:p|div|ul|ol|li|h[1-6]|blockquote|table|tbody|tr|td)';
  const normalizedContent = isHtml
    ? content
        // U+2028 (line separator) et U+2029 (paragraph separator) : caractères invisibles
        // que Google Docs (et d'autres traitements de texte) insèrent au lieu d'un \n
        // classique lors d'un copier-coller. Les navigateurs les traitent comme un vrai
        // saut de ligne forcé à l'affichage, mais aucune des règles ci-dessous (qui ne
        // savent reconnaître que \r, \n ou <br>) ne les détectait : ils passaient intacts
        // jusqu'au HTML final, provoquant des sauts de ligne et des collages de mots
        // imprévisibles selon l'endroit exact du texte collé où ils se trouvaient.
        .replace(/\u2029/g, '\n\n')
        .replace(/\u2028/g, '\n')
        .replace(/\r\n?/g, '\n')
        .replace(new RegExp(`\\s*\\n\\s*(?=</?${BLOCK_TAG}\\b)`, 'gi'), '')
        .replace(new RegExp(`(</?${BLOCK_TAG}\\b[^>]*>)\\s*\\n\\s*`, 'gi'), '$1')
        .replace(/\n{2,}/g, '</p><p>')
        .replace(/\n/g, '<br>')
        .replace(/<div[^>]*>/gi, '<p>')
        .replace(/<\/div>/gi, '</p>')
        // Un <br> isolé (retour à la ligne "souple", Maj+Entrée) collé juste avant une
        // ponctuation seule (« ? », « ! »...) forçait un vrai saut de ligne HTML avant
        // cette ponctuation, quelle que soit l'insécable posée par nlFixTypography plus
        // bas (l'insécable empêche seulement un retour à la ligne dû au manque de place,
        // pas un <br> explicite). On le retire ici et on le remplace par un simple espace,
        // que nlFixTypography transformera ensuite en insécable comme n'importe quel autre.
        .replace(/(?:<br\s*\/?>\s*)+(?=[;:!?.,]{1,3}(?:\s|<|$))/gi, ' ')
        .replace(/(?:<br\s*\/?>\s*){2,}/gi, '</p><p>')
        .replace(/\s*(<ul[\s\S]*?<\/ul>|<ol[\s\S]*?<\/ol>)\s*/gi, '</p><p>$1</p><p>')
    : content;
  // Un paragraphe sans aucun texte visible ne doit pas produire de ligne dans l'email.
  // L'éditeur en crée en permanence — une ligne vide laissée entre deux paragraphes y
  // arrive sous la forme <div><br></div> ou <p>&nbsp;</p>. À l'écran elle vaut une simple
  // ligne vide, mais rendue en paragraphe à part entière elle ajoutait sa marge basse de
  // 20px à celle du paragraphe précédent : d'où des écarts deux fois plus grands à
  // certains endroits, et une mise en page qui ne correspondait pas à celle du dashboard.
  // L'espacement entre paragraphes est désormais le même partout, quelle que soit la
  // façon dont le brouillon a été saisi.
  const hasVisibleText = (p) => String(p)
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;|&#160;/gi, ' ')
    .trim().length > 0;
  const paragraphs = isHtml
    ? normalizedContent.split(/<\/p>\s*<p[^>]*>/i).map(p => p.replace(/^<p[^>]*>/i, '').replace(/<\/p>$/i, '').trim()).filter(hasVisibleText)
    : normalizedContent.split(/\n+/).map(p => p.trim()).filter(hasVisibleText);
  // Rendu d'un paragraphe : autorise b/strong/i/em/u/br/ul/ol/li/a, échappe le reste
  const renderPara = (para) => isHtml
    ? nlStyleLinks(para.replace(/<(?!\/?(?:b|strong|i|em|u|br|ul|ol|li|a)\b)[^>]*>/gi, ''))
    : nlEscHtml(para).replace(/\n/g, '<br>');
  const totalParas = paragraphs.length || 1;
  const totalImages = images.length;

  const separator = `
    <tr><td style="padding:4px 40px 4px; text-align:center;">
      <span style="display:inline-block; width:48px; height:1px; background:linear-gradient(90deg,transparent,rgba(212,175,55,0.4)); vertical-align:middle;"></span>
      <span style="display:inline-block; width:6px; height:6px; background:#d4af37; border-radius:50%; opacity:0.55; vertical-align:middle; margin:0 10px;"></span>
      <span style="display:inline-block; width:48px; height:1px; background:linear-gradient(90deg,rgba(212,175,55,0.4),transparent); vertical-align:middle;"></span>
    </td></tr>`;

  // largeur par défaut inchangée (600, pleine largeur de la carte) — un champ
  // optionnel img.width permet une vignette plus petite (ex: cartes du tirage
  // hebdomadaire, où 7+ images pleine largeur rendraient l'email interminable).
  //
  // Piège corrigé : même avec width réduit, l'image restait affichée en
  // pleine largeur, car le style inline width:100% (nécessaire pour le
  // comportement responsive normal) l'emporte toujours sur l'attribut HTML
  // width="…" — width:100% s'applique alors à la largeur du conteneur, pas
  // à la valeur réduite voulue. Avec img.compact, on fixe une largeur en
  // pixels DIRECTEMENT sur l'image (jamais 100%), ce qui est aussi plus
  // fiable dans les clients mail qui ignorent max-width sur les tableaux
  // (Outlook desktop notamment) ; on retire aussi le cadre décoratif (bordure,
  // ombre, séparateurs dorés) qui donnait une impression de grande taille
  // même à une image techniquement petite — pas adapté à une vignette parmi
  // 10-14 dans le même email.
  const imageRow = (img) => {
    const w = img.width && img.width > 0 ? img.width : 600;
    if (img.compact) {
      return `
      <tr><td style="padding:4px 20px; text-align:center;">
        <a href="${nlAbsUrl(img.path)}" target="_blank" style="display:inline-block; line-height:0;">
          <img src="${nlAbsUrl(img.path)}" alt="${nlEscHtml(img.name || '')}" width="${w}" style="display:inline-block; width:${w}px; max-width:${w}px; height:auto; border-radius:8px; border:1px solid rgba(212,175,55,0.22);">
        </a>
      </td></tr>`;
    }
    return `
    ${separator}
    <tr><td style="padding:8px 20px 8px; text-align:center;">
      <table cellpadding="0" cellspacing="0" style="margin:0 auto; max-width:${w}px; width:100%; border-radius:14px; overflow:hidden; border:1px solid rgba(212,175,55,0.22); box-shadow:0 6px 28px rgba(0,0,0,0.45);">
        <tr><td style="padding:0; line-height:0;">
          <a href="${nlAbsUrl(img.path)}" target="_blank" style="display:block; line-height:0;">
            <img src="${nlAbsUrl(img.path)}" alt="${nlEscHtml(img.name || '')}" width="${w}" style="display:block; width:100%; height:auto;">
          </a>
        </td></tr>
      </table>
    </td></tr>
    ${separator}`;
  };

  const paraRow = (para) => {
    const isList = /^<(ul|ol)[\s>]/i.test(para.trim());
    if (isList) {
      // Styles inline sur ul/ol/li — les clients mail ignorent le CSS externe
      const styledList = nlFixTypography(renderPara(para))
        .replace(/<ul[^>]*>/i, '<ul style="margin:0; padding-left:22px; color:#c8c0a8; font-size:16px; line-height:1.85; font-family:Georgia,serif;">')
        .replace(/<ol[^>]*>/i, '<ol style="margin:0; padding-left:22px; color:#c8c0a8; font-size:16px; line-height:1.85; font-family:Georgia,serif;">')
        .replace(/<li[^>]*>/gi, '<li style="margin-bottom:8px; padding-left:4px;">');
      return `<tr><td style="padding:0 32px 20px;">${styledList}</td></tr>`;
    }
    // Texte justifié, comme annoncé dans l'éditeur du dashboard. `text-justify:inter-word`
    // force la répartition sur les espaces (et pas à l'intérieur des mots) sur les moteurs
    // qui le gèrent, ce qui limite les blancs irréguliers faute de césure française.
    return `<tr><td style="padding:0 32px 20px;">
    <div style="color:#c8c0a8; font-size:16px; line-height:1.8; font-family:Georgia,serif; text-align:justify; text-justify:inter-word;">${nlFixTypography(renderPara(para), { addFinalPeriod: true })}</div>
  </td></tr>`;
  };

  const placedImages = images.filter(img => img.position !== undefined && img.position !== null && img.position >= 0);
  const unplacedImages = images.filter(img => img.position === undefined || img.position === null || img.position < 0);
  let bodyRows = '';
  if (placedImages.length > 0) {
    const sorted = [...placedImages].sort((a, b) => (a.position ?? 0) - (b.position ?? 0));
    paragraphs.forEach((para, i) => {
      sorted.filter(img => img.position === i).forEach(img => { bodyRows += imageRow(img); });
      bodyRows += paraRow(para);
    });
    sorted.filter(img => img.position >= paragraphs.length).forEach(img => { bodyRows += imageRow(img); });
    // Unplaced images appended after the last paragraph
    unplacedImages.forEach(img => { bodyRows += imageRow(img); });
  } else {
    const allImages = [...images];
    const totalImagesAll = allImages.length;
    let imgIdx = 0;
    paragraphs.forEach((para, i) => {
      while (imgIdx < totalImagesAll && Math.floor((imgIdx + 1) * totalParas / (totalImagesAll + 1)) === i) {
        bodyRows += imageRow(allImages[imgIdx++]);
      }
      bodyRows += paraRow(para);
    });
    while (imgIdx < totalImagesAll) { bodyRows += imageRow(allImages[imgIdx++]); }
  }

  // Bloc HTML pré-construit, inséré tel quel après le contenu normal — utilisé
  // quand une disposition (ex: grille de cartes) ne peut pas passer par le
  // pipeline de paragraphes ci-dessus, qui ne garde que des balises en ligne
  // (b/strong/i/em/u/br/ul/ol/li/a) et filtre <table>/<tr>/<td>/<img>. Alimenté
  // uniquement par du HTML généré côté serveur (voir buildWeeklyTirageContent),
  // jamais par une saisie utilisateur — donc sûr de ne pas être filtré ici.
  if (extra.raw_content_append) bodyRows += extra.raw_content_append;

  // L'image de fond reste sur la table extérieure — elle habille les marges de chaque côté
  // de la carte. C'est la carte elle-même qui devait changer : elle reposait sur un dégradé
  // semi-transparent (rgba), or ni Gmail (web et mobile) ni Outlook ne gèrent les dégradés
  // CSS sur une <table>. Le conteneur restait donc transparent et, dès que le destinataire
  // chargeait les images — ou transférait le message —, la photo remontait derrière le texte,
  // qui devenait illisible. La carte a maintenant un fond opaque, porté à la fois par
  // l'attribut bgcolor (Outlook) et par background-color : l'image ne peut plus la traverser.
  // Les liens Google Fonts sont retirés au passage : aucun client mail ne charge de feuille
  // de style externe, et ces requêtes distantes pèsent dans le score anti-spam.
  // Le contenu de la carte est construit à part pour lui appliquer nlForceOpaqueCells :
  // un fond opaque forcé sur chaque cellule, nécessaire pour Hotmail/Outlook.com qui
  // ignore le fond posé sur la <table> elle-même (voir le commentaire de la fonction).
  // La table extérieure, elle, n'est pas concernée par ce traitement : c'est
  // précisément là que l'image de fond doit rester visible, sur les marges.
  const cardInner = nlForceOpaqueCells(`
  <tr><td style="padding:0; line-height:0;">
    <a href="https://oradia.fr" target="_blank" style="display:block; line-height:0;">
      <img src="https://oradia.fr/images/medias/bandeau_newsletter-2026-11.webp" alt="Oradia — L’Oracle des Passerelles" width="700" style="display:block; width:100%; height:auto; max-width:700px;">
    </a>
  </td></tr>
  <tr><td style="padding:14px 32px; text-align:center; background:rgba(212,175,55,0.06); border-bottom:1px solid rgba(212,175,55,0.15);">
    <a href="https://oradia.fr" target="_blank" style="color:#d4af37; text-decoration:none; font-size:13px; font-weight:700; letter-spacing:0.04em; font-family:Georgia,serif;">Pas le temps de tout lire ? <span style="text-decoration:underline;">Direction oradia.fr →</span></a>
  </td></tr>
  <tr><td style="padding:30px 32px 0;">
    ${badgeHtml}
    ${displayTitle ? `<h2 style="color:#d4af37; font-family:Georgia,serif; font-size:24px; margin:0 0 20px;">${nlEscHtml(displayTitle)}</h2>` : ''}
  </td></tr>
  ${bodyRows}
  <tr><td style="padding:4px 40px 4px; text-align:center;">
    <span style="display:inline-block; width:48px; height:1px; background:linear-gradient(90deg,transparent,rgba(212,175,55,0.4)); vertical-align:middle;"></span>
    <span style="display:inline-block; width:6px; height:6px; background:#d4af37; border-radius:50%; opacity:0.55; vertical-align:middle; margin:0 10px;"></span>
    <span style="display:inline-block; width:48px; height:1px; background:linear-gradient(90deg,rgba(212,175,55,0.4),transparent); vertical-align:middle;"></span>
  </td></tr>
  ${extra.promo_banner ? (() => {
    const b = extra.promo_banner;
    const hasImage = !!b.image;
    const hasCta = !!b.cta_url;
    if (hasImage) {
      // Avec image : l'image porte le message — juste un bandeau CTA sombre en dessous
      return `
  <tr><td style="padding:0 24px 32px;">
    <table width="100%" cellpadding="0" cellspacing="0" style="border:1px solid rgba(212,175,55,0.3); border-radius:14px; overflow:hidden;">
      <tr><td style="padding:0; line-height:0;">
        ${hasCta
          ? `<a href="${nlAbsUrl(b.cta_url).replace(/"/g,'')}" style="display:block; line-height:0;"><img src="${b.image.replace(/"/g,'')}" alt="" width="100%" style="display:block; width:100%; height:auto;"></a>`
          : `<img src="${b.image.replace(/"/g,'')}" alt="" width="100%" style="display:block; width:100%; height:auto;">`}
      </td></tr>
      ${hasCta ? `<tr><td style="padding:18px 32px; text-align:center; background:linear-gradient(135deg,#0c1e3a,#07152b);">
        <a href="${nlAbsUrl(b.cta_url).replace(/"/g,'')}" style="display:inline-block; background:linear-gradient(135deg,#d4af37,#f5e7a1); color:#0a192f; text-decoration:none; padding:13px 36px; border-radius:50px; font-weight:700; font-size:15px; letter-spacing:0.05em;">${nlEscHtml(b.cta_text || 'En savoir plus')}</a>
      </td></tr>` : ''}
    </table>
  </td></tr>`;
    } else {
      // Sans image : présentation texte classique
      return `
  <tr><td style="padding:0 24px 32px;">
    <table width="100%" cellpadding="0" cellspacing="0" style="background:linear-gradient(135deg,rgba(212,175,55,0.12),rgba(212,175,55,0.06)); border:1px solid rgba(212,175,55,0.35); border-radius:14px; overflow:hidden;">
      <tr><td style="padding:28px 32px; text-align:center;">
        ${b.title ? `<p style="margin:0 0 8px; color:#d4af37; font-family:Georgia,serif; font-size:20px; font-weight:700; letter-spacing:0.05em;">${nlEscHtml(b.title)}</p>` : ''}
        ${b.desc ? `<p style="margin:0 0 20px; color:#c8c0a8; font-size:13px;">${nlEscHtml(b.desc)}</p>` : '<p style="margin:0 0 20px;"></p>'}
        ${hasCta ? `<a href="${nlAbsUrl(b.cta_url).replace(/"/g,'')}" style="display:inline-block; background:#d4af37; color:#0a192f; text-decoration:none; padding:12px 32px; border-radius:50px; font-weight:700; font-size:14px; letter-spacing:0.05em;">${nlEscHtml(b.cta_text || 'En savoir plus')}</a>` : ''}
      </td></tr>
    </table>
  </td></tr>`;
    }
  })() : ''}
  <tr><td style="padding:20px 32px 40px; text-align:center;">
    <a href="${nlAbsUrl(ctaUrl).replace(/"/g, '')}" style="display:inline-block; background:linear-gradient(135deg,#d4af37,#f5e7a1); color:#0a192f; text-decoration:none; padding:16px 40px; border-radius:50px; font-weight:700; font-size:16px; letter-spacing:0.05em;">${nlEscHtml(ctaText)}</a>
  </td></tr>
  <tr><td style="padding:36px 32px 28px; border-top:1px solid rgba(212,175,55,0.15); text-align:center;">
    <p style="margin:0 0 6px; color:#c8c0a8; font-size:13px; font-style:italic; opacity:0.7; font-family:Georgia,serif;">Avec gratitude,</p>
    <p style="margin:0 0 4px; color:#d4af37; font-size:52px; font-family:'Dancing Script','Brush Script MT','Apple Chancery',cursive; font-weight:700; line-height:1.1; letter-spacing:0.01em;">Rudy</p>
    <p style="margin:0 0 16px; color:#c8c0a8; font-size:11px; letter-spacing:0.2em; text-transform:uppercase; opacity:0.55; font-family:Georgia,serif;">Fondateur d'Oradia</p>
    <p style="margin:0 0 20px; text-align:center;">
      <span style="display:inline-block; width:32px; height:1px; background:linear-gradient(90deg,transparent,rgba(212,175,55,0.4)); vertical-align:middle;"></span>
      <span style="display:inline-block; width:5px; height:5px; background:#d4af37; border-radius:50%; opacity:0.45; vertical-align:middle; margin:0 8px;"></span>
      <span style="display:inline-block; width:32px; height:1px; background:linear-gradient(90deg,rgba(212,175,55,0.4),transparent); vertical-align:middle;"></span>
    </p>
    <p style="margin:0 0 18px;"><a href="https://oradia.fr" style="color:#d4af37; text-decoration:none; font-size:13px; letter-spacing:0.08em; font-family:Georgia,serif;">oradia.fr</a></p>
    <table role="presentation" cellpadding="0" cellspacing="0" border="0" align="center" style="margin:0 auto 22px;">
      <tr>
        <td style="padding:0 8px;">
          <a href="https://www.facebook.com/profile.php?id=61591590952794" target="_blank" style="text-decoration:none;">
            <img src="https://oradia.fr/images/medias/icon-facebook.webp" alt="Facebook Oradia" width="40" height="40" style="display:block; width:40px; height:40px; border:0;">
          </a>
        </td>
        <td style="padding:0 8px;">
          <a href="https://instagram.com/oradia_oracle_officiel" target="_blank" style="text-decoration:none;">
            <img src="https://oradia.fr/images/medias/icon-instagram.webp" alt="Instagram Oradia" width="40" height="40" style="display:block; width:40px; height:40px; border:0;">
          </a>
        </td>
        <td style="padding:0 8px;">
          <a href="https://www.youtube.com/@oradiafr" target="_blank" style="text-decoration:none;">
            <img src="https://oradia.fr/images/medias/icon-youtube.webp" alt="YouTube Oradia" width="40" height="40" style="display:block; width:40px; height:40px; border:0;">
          </a>
        </td>
      </tr>
    </table>
    <p style="margin:0; color:#c8c0a8; font-size:11px; opacity:0.4; font-family:Georgia,serif;">Vous recevez cet email car vous êtes abonné·e aux communications Oradia.<br><a href="{unsubscribe}" style="color:#c8c0a8; text-decoration:underline;">Se désabonner</a></p>
  </td></tr>`, '#0a192f');

  return `<!DOCTYPE html>
<html lang="fr"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
</head>
<body style="margin:0; padding:0; background-color:#040d1c;">
<table width="100%" cellpadding="0" cellspacing="0" bgcolor="#040d1c" background="https://oradia.fr/images/oradia-hero-4k.webp" style="background-color:#040d1c; background-image:url('https://oradia.fr/images/oradia-hero-4k.webp'); background-size:cover; background-position:center; background-repeat:no-repeat;">
<tr><td align="center" style="padding:32px 12px;">
<table width="100%" cellpadding="0" cellspacing="0" bgcolor="#0a192f" style="background-color:#0a192f; max-width:700px; margin:0 auto; border-radius:16px; overflow:hidden; border:1px solid rgba(212,175,55,0.18); box-shadow:0 10px 40px rgba(0,0,0,0.4);">
${cardInner}
</table>
</td></tr></table>
</td></tr></table>
</body></html>`;
}

// ── Délivrabilité ─────────────────────────────────────────────────────────────
// Un email HTML envoyé sans partie texte est un signal de spam classique (et le seul
// rendu possible pour les lecteurs en mode texte). On dérive la version texte du HTML
// final : impossible qu'elle diverge du message réellement envoyé.
// Le jeton {unsubscribe} traverse la conversion et reste substituable par destinataire.
function nlEmailPlainText(html) {
  return String(html)
    .replace(/<style[\s\S]*?<\/style>/gi, '')
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<a\b[^>]*href\s*=\s*"([^"]*)"[^>]*>([\s\S]*?)<\/a>/gi, (_m, href, label) => {
      const text = label.replace(/<[^>]+>/g, '').trim();
      return !text || /^https?:/i.test(text) ? href : `${text} (${href})`;
    })
    .replace(/<li[^>]*>/gi, '\n• ')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(?:p|div|h[1-6]|tr|ul|ol|table)>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;|&#160;/gi, ' ')
    .replace(/&amp;/gi, '&').replace(/&lt;/gi, '<').replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"').replace(/&#39;|&apos;/gi, "'")
    .replace(/[ \t ]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

// Désinscription en un clic (RFC 8058). Gmail et Yahoo l'exigent des expéditeurs en
// volume depuis 2024 : sans elle, les destinataires n'ont que le bouton « spam » à
// disposition, et chaque signalement dégrade la réputation du domaine.
// Le paramètre oneclick=1 impose une requête POST côté endpoint, pour qu'un antivirus
// ou un aperçu de lien qui suivrait l'URL en GET ne désinscrive personne à son insu.
function buildOneClickUnsubUrl(email) {
  return `https://oradia.fr/api/admin/unsubscribe?email=${encodeURIComponent(email)}&token=${generateUnsubToken(email)}&oneclick=1`;
}

function nlBulkHeaders(email) {
  return {
    'List-Unsubscribe': `<${buildOneClickUnsubUrl(email)}>`,
    'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click'
  };
}

// ── Envoi ciblé : campagne Brevo plutôt qu'API transactionnelle ───────────────
// Les envois ciblés (par catégorie, ou « ceux qui ne l'ont pas encore reçu ») partaient par
// l'API transactionnelle, un email à la fois. Or Brevo — comme Gmail et Yahoo — sépare le
// flux transactionnel (reçus, mots de passe, alertes) du flux marketing : y faire passer une
// newsletter dégrade la réputation des deux, et c'est l'une des causes du classement en spam.
// Une campagne ne pouvant viser qu'une liste, on en crée une temporaire, on y verse les
// contacts ciblés, on envoie, et les listes des envois précédents sont nettoyées au passage.
//
// Toute défaillance AVANT le déclenchement de la campagne renvoie sentNothing:true : l'appelant
// retombe alors sur l'envoi transactionnel, c'est-à-dire le comportement d'avant. Une fois la
// campagne déclenchée, aucun repli n'est possible sans risquer un double envoi.
const NL_TEMP_LIST_PREFIX = '[auto] Ciblage';

// Brevo n'expose pas la date de création d'une liste : on l'inscrit dans le nom, et on
// supprime ici les listes temporaires de plus de 7 jours. Jamais bloquant.
async function nlPurgeTempLists(api, folderId) {
  const r = await api(`/contacts/folders/${folderId}/lists?limit=50&offset=0`);
  if (!r.ok) return;
  const lists = (await r.json()).lists || [];
  const cutoff = Date.now() - 7 * 24 * 60 * 60 * 1000;
  const namePattern = new RegExp(`^${NL_TEMP_LIST_PREFIX.replace(/[[\]]/g, '\\$&')} (\\d{4}-\\d{2}-\\d{2})`);
  for (const l of lists) {
    const m = String(l.name || '').match(namePattern);
    if (m && Date.parse(m[1]) < cutoff) {
      await api(`/contacts/lists/${l.id}`, { method: 'DELETE' }).catch(() => {});
    }
  }
}

async function nlWaitForProcess(api, processId, deadline) {
  while (Date.now() < deadline) {
    const r = await api(`/processes/${processId}`);
    if (r.ok) {
      const status = (await r.json()).status;
      if (status === 'completed') return true;
      if (status === 'failed') return false;
    }
    await new Promise(resolve => setTimeout(resolve, 1200));
  }
  return false;
}

async function nlSendTargetedCampaign({ BREVO_API_KEY, emails, subject, html, type, deadline }) {
  const api = (path, options = {}) => fetch(`https://api.brevo.com/v3${path}`, {
    ...options,
    headers: { 'Content-Type': 'application/json', 'api-key': BREVO_API_KEY, ...(options.headers || {}) }
  });
  const fail = (stage, error) => ({ ok: false, stage, error: String(error).slice(0, 300), sentNothing: true });
  let listId = null;
  const dropList = async () => { if (listId) await api(`/contacts/lists/${listId}`, { method: 'DELETE' }).catch(() => {}); };

  try {
    // 1. Dossier d'accueil : celui de la liste newsletter, sinon le premier disponible.
    let folderId = null;
    const listRes = await api('/contacts/lists/5');
    if (listRes.ok) folderId = (await listRes.json()).folderId ?? null;
    if (!folderId) {
      const foldersRes = await api('/contacts/folders?limit=1&offset=0');
      if (foldersRes.ok) folderId = (await foldersRes.json()).folders?.[0]?.id ?? null;
    }
    if (!folderId) return fail('folder', 'Aucun dossier de contacts Brevo accessible');

    await nlPurgeTempLists(api, folderId).catch(() => {});

    const stamp = new Date().toISOString().slice(0, 10);
    const name = `${NL_TEMP_LIST_PREFIX} ${stamp} — ${subject}`.slice(0, 90);
    const createRes = await api('/contacts/lists', { method: 'POST', body: JSON.stringify({ name, folderId }) });
    if (!createRes.ok) return fail('list', await createRes.text());
    listId = (await createRes.json()).id;

    // 2. Import des contacts ciblés. `updateExistingContacts:false` et l'absence délibérée
    //    de emailBlacklist / smsBlacklist sont la garantie qu'un import ne réécrit jamais le
    //    statut d'un contact déjà connu de Brevo : personne ne peut être réabonné à son insu.
    const importRes = await api('/contacts/import', {
      method: 'POST',
      body: JSON.stringify({
        listIds: [listId],
        updateExistingContacts: false,
        emptyContactsAttributes: false,
        disableNotification: true,
        jsonBody: emails.map(email => ({ email }))
      })
    });
    if (!importRes.ok) { await dropList(); return fail('import', await importRes.text()); }
    const processId = (await importRes.json().catch(() => ({})))?.processId ?? null;
    if (processId && !(await nlWaitForProcess(api, processId, deadline))) {
      await dropList();
      return fail('import', "L'import des contacts n'a pas abouti dans le temps imparti");
    }

    // 3. Vérification avant tir. L'import est asynchrone et sa sémantique dépend du plan
    //    Brevo : si la liste est restée vide, la campagne partirait dans le vide. On préfère
    //    repasser en transactionnel plutôt que de croire un envoi parti alors qu'il ne l'est pas.
    const checkRes = await api(`/contacts/lists/${listId}`);
    const subscribers = checkRes.ok ? ((await checkRes.json()).uniqueSubscribers ?? 0) : 0;
    if (!subscribers) { await dropList(); return fail('verify', 'La liste temporaire est vide après import'); }

    const campRes = await api('/emailCampaigns', {
      method: 'POST',
      body: JSON.stringify({
        name: `${type === 'promo' ? 'Promo' : 'Newsletter'} ciblée — ${subject} — ${new Date().toISOString()}`,
        subject,
        sender: { name: 'Oradia', email: 'contact@oradia.fr' },
        replyTo: 'contact@oradia.fr',
        htmlContent: html.replace('{unsubscribe}', '{{ unsubscribe }}'),
        recipients: { listIds: [listId] }
      })
    });
    if (!campRes.ok) { await dropList(); return fail('campaign', await campRes.text()); }
    const campaignId = (await campRes.json()).id;

    const sendRes = await api(`/emailCampaigns/${campaignId}/sendNow`, { method: 'POST' });
    if (!sendRes.ok) {
      // La campagne existe mais n'est pas partie : elle reste en brouillon dans Brevo, prête
      // à être envoyée à la main. Pas de repli transactionnel ici — le doute sur ce qui est
      // réellement parti interdit tout second envoi automatique.
      return { ok: false, stage: 'send', error: String(await sendRes.text()).slice(0, 300), sentNothing: false, campaignId };
    }
    return { ok: true, campaignId, listId, subscribers };
  } catch (e) {
    await dropList();
    return fail('exception', e.message);
  }
}

// Journalise un envoi de newsletter pour chaque contact concerné (table newsletter_sends,
// voir supabase-migration-newsletter-sends.sql). Contrairement à
// newsletter_contacts.last_newsletter_sent_at/subject, qui n'en garde qu'un instantané (le
// dernier envoi seulement, écrasé à chaque fois), cette table conserve l'historique complet
// et permet de situer précisément un contact dans le parcours via l'ordre réel du brouillon
// plutôt que de le déduire par rapprochement de sujet. Colonne/table optionnelle tant que la
// migration n'est pas passée — échoue silencieusement plutôt que de casser l'envoi réel.
async function logNewsletterSends(supabase, { emails, subject, draftId, ordre, canal, sentAt, messageIds }) {
  const list = (emails || []).filter(Boolean);
  if (list.length === 0) return;
  // messageIds : { email -> message_id Brevo }, optionnel — seul l'envoi transactionnel
  // individuel (parcours) le connaît au moment de l'envoi (retourné par /v3/smtp/email),
  // pas les campagnes (un seul appel pour toute la liste, pas d'id par destinataire).
  // Sans lui, le webhook Brevo (delivered/opened/click/blocked/bounced) ne peut pas
  // rattacher ses événements à cette ligne — le statut de livraison restera inconnu,
  // sans que ça ne bloque rien (sent_at reste la seule preuve, comme avant).
  const rows = list.map(email => ({
    contact_email: email,
    draft_id: draftId || null,
    subject: subject || null,
    ordre: ordre != null ? ordre : null,
    canal: canal || null,
    sent_at: sentAt || new Date().toISOString(),
    message_id: messageIds?.[email] || null
  }));
  try {
    const { error } = await supabase.from('newsletter_sends').insert(rows);
    if (error) console.error('[newsletter] logNewsletterSends:', error.message);
  } catch (e) {
    console.error('[newsletter] logNewsletterSends exception:', e.message);
  }
}

// ── Parcours individualisé : chaque contact avance dans SA propre séquence (étape
// suivante = sa dernière étape reçue + 1), plutôt qu'une diffusion groupée qui fait
// recevoir "le dernier envoi du jour" à un nouvel inscrit au lieu de la toute première
// étape. Un contact inscrit après la fin des campagnes groupées historiques (étapes
// 1-6) démarre le parcours complet à l'étape 1 ; un contact déjà inscrit à cette
// époque les a reçues par campagne et continue directement à partir de l'étape 7,
// pour ne jamais les recevoir deux fois. Individualisé sur la SÉQUENCE (quelle étape),
// pas sur le RYTHME : tous les contacts actifs opt-in avancent d'une étape le même
// mercredi soir, quelle que soit leur date d'inscription ou celle de leur dernier
// envoi (règle produit explicite, 18/09/2026 — un ancien calcul basé sur "7 jours
// depuis le dernier envoi de CE contact" faisait sauter des mercredis à quiconque
// avait été servi hors cycle, ex. lors d'un rattrapage exceptionnel). Les étapes
// utilisées ici restent des gabarits réutilisables : jamais marquées statut='envoyé'
// (ce champ resterait un non-sens pour un envoi étalé dans le temps, contact par
// contact) — seule newsletter_sends trace qui a reçu quoi et quand.
// Partagée entre le cron hebdomadaire (action=cron-send-parcours-individual, GET,
// tous les mercredis 19h heure de Paris) et le bouton de test manuel
// (action=send-parcours-individual-now, POST admin) — un seul endroit fait
// réellement l'envoi.
// Recale le compteur de numérotation sur la plus haute pièce existante de la série :
// après suppression ou renumérotation d'un brouillon, le prochain numéro attribué suit
// sans laisser de trou (la continuité des numéros émis est une obligation légale).
async function resyncFactureSequence(sb, serie) {
  const { data } = await sb.from('factures').select('numero').eq('serie', serie);
  const max = (data || []).reduce((m, r) => Math.max(m, parseInt(String(r.numero).split('-')[1], 10) || 0), 0);
  const { error } = await sb.from('facture_sequences').update({ last_number: max, updated_at: new Date().toISOString() }).eq('serie', serie);
  if (error) console.error('[factures] resync séquence', serie, error.message);
}

async function runParcoursIndividualCron(supabase) {
  // Coupe-circuit sans redéploiement : insérer {key:'newsletter_parcours_individuel',
  // enabled:false} dans feature_flags pour revenir temporairement à la diffusion
  // groupée manuelle si besoin (absent de la table = activé par défaut).
  if (!(await isFeatureEnabled(supabase, 'newsletter_parcours_individuel'))) {
    await logSystemEvent(supabase, {
      level: 'warn', source: 'cron-send-parcours-individual',
      message: "Parcours individualisé : passage ignoré, feature flag newsletter_parcours_individuel désactivé"
    }).catch(() => {});
    return { success: true, sent: 0, skipped_reason: 'feature_disabled' };
  }
  try {
    const BREVO_API_KEY = process.env.BREVO_API_KEY;
    if (!BREVO_API_KEY) return { success: false, error: 'BREVO_API_KEY manquante' };

    const { allDrafts, steps, dueByStepId, blocked } = await computeParcoursDue(supabase);
    if (steps.length === 0) return { success: true, sent: 0, message: "Aucune étape validée dans le parcours." };

    let totalSent = 0;
    const details = [];
    for (const { step, emails } of dueByStepId.values()) {
      // L'objet reçu doit toujours commencer par "Rudy d'ORADIA - ", quelle que soit
      // l'étape (consigne explicite) — filet de sécurité pour les étapes ajoutées plus
      // tard si le sujet est saisi sans le préfixe dans le dashboard.
      const rawSubject = step.subject || 'Oradia';
      const finalSubject = rawSubject.startsWith("Rudy d'ORADIA - ") ? rawSubject : `Rudy d'ORADIA - ${rawSubject}`;
      const html = buildCommunicationEmailHtml({ ...step, subject: finalSubject });
      const text = nlEmailPlainText(html);
      let sentCount = 0;
      const BATCH = 10;
      for (let i = 0; i < emails.length; i += BATCH) {
        const batch = emails.slice(i, i + BATCH);
        const results = await Promise.all(batch.map(email => fetch('https://api.brevo.com/v3/smtp/email', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'api-key': BREVO_API_KEY },
          body: JSON.stringify({
            sender: { name: 'Oradia', email: 'contact@oradia.fr' },
            to: [{ email }],
            replyTo: { name: "Rudy d'Oradia", email: 'contact@oradia.fr' },
            subject: finalSubject,
            htmlContent: html.replace('{unsubscribe}', buildUnsubUrl(email)),
            textContent: text.replace('{unsubscribe}', buildUnsubUrl(email)),
            headers: nlBulkHeaders(email)
          })
        })));
        const sentEmails = [];
        const messageIds = {};
        // Brevo répond { messageId: "<...>" } par envoi individuel (contrairement aux
        // campagnes, ici un seul destinataire par appel) — capturé pour que le webhook
        // Brevo (delivered/opened/click/blocked/bounced, voir /brevo-webhook) puisse
        // rattacher ses événements à la bonne ligne newsletter_sends. Le corps n'est lu
        // que sur les réponses réussies : celles en erreur n'ont pas de messageId utile.
        await Promise.all(results.map(async (r, idx) => {
          if (!r.ok) return;
          sentEmails.push(batch[idx]);
          try {
            const data = await r.json();
            if (data?.messageId) messageIds[batch[idx]] = data.messageId;
          } catch (_) {}
        }));
        sentCount += sentEmails.length;
        if (sentEmails.length > 0) {
          await supabase.from('newsletter_contacts')
            // last_newsletter_status repart à null : le statut du précédent envoi ne
            // s'applique plus une fois qu'un nouveau vient d'être fait — reste vide
            // jusqu'à ce que le webhook confirme la livraison de celui-ci.
            .update({ last_newsletter_sent_at: new Date().toISOString(), last_newsletter_subject: finalSubject, last_newsletter_status: null })
            .in('email', sentEmails);
          await logNewsletterSends(supabase, {
            emails: sentEmails, subject: finalSubject, draftId: step.id,
            ordre: Number(step.extra?.ordre) || null, canal: 'parcours', messageIds
          });
        }
      }
      totalSent += sentCount;
      const ordre = Number(step.extra?.ordre) || 0;
      details.push({ ordre, subject: finalSubject, sent: sentCount, targeted: emails.length });
    }

    // Publication automatique du mercredi : avance de façon séquentielle — l'étape
    // utilisée est celle dont l'ordre suit immédiatement la dernière étape déjà
    // utilisée pour une publication (9, puis 10, puis 11...), retrouvée via
    // social_posts.ordre (voir supabase-migration-social-posts-ordre.sql). Étape 1
    // toujours exclue (accueil des tout nouveaux inscrits, jamais publié). Si la
    // prochaine étape de la séquence n'est pas encore validée, mainStep reste null :
    // aucun post cette semaine-là, elle sera retentée telle quelle la semaine suivante
    // plutôt que de sauter à une étape ultérieure.
    //
    // Remplace le choix précédent ("l'ordre le plus élevé réellement envoyé ce
    // passage-ci", puis "le plus de destinataires") : les deux dépendaient de l'envoi
    // email du même passage et pouvaient se tromper d'étape si celui-ci échouait
    // partiellement (cause identifiée le 10/09/2026) ou en cas de désabonnements
    // massifs des membres avancés.
    let mainStep = null; // { ordre, subject, text, imageUrl }
    const { data: usedOrdreRows } = await supabase.from('social_posts').select('ordre').not('ordre', 'is', null);
    const usedOrdres = new Set((usedOrdreRows || []).map(r => Number(r.ordre)));
    const nextStep = steps.find(s => {
      const o = Number(s.extra?.ordre) || 0;
      return o > 1 && !usedOrdres.has(o);
    });
    if (nextStep) {
      const rawSubject = nextStep.subject || 'Oradia';
      const finalSubject = rawSubject.startsWith("Rudy d'ORADIA - ") ? rawSubject : `Rudy d'ORADIA - ${rawSubject}`;
      const html = buildCommunicationEmailHtml({ ...nextStep, subject: finalSubject });
      mainStep = { ordre: Number(nextStep.extra?.ordre) || 0, subject: finalSubject, text: nlEmailPlainText(html), imageUrl: getNewsletterLeadImageUrl(nextStep) };
    }

    // Publication Facebook + Instagram + LinkedIn pour l'étape ci-dessus — jamais si
    // la prochaine étape de la séquence n'est pas encore validée, NI si aucun email de
    // parcours n'est réellement parti à ce passage (totalSent === 0, ex. aucun contact
    // pas encore dû cette semaine-là). Avant ce garde-fou (ajouté le 17/09/2026, suite
    // à un post publié un mercredi où aucun email n'était parti), la publication
    // avançait indépendamment des envois réels — ce qui pouvait promouvoir par les
    // réseaux sociaux une "newsletter du jour" que personne n'avait reçue.
    let social = null;
    if (mainStep && totalSent > 0) {
      social = await scheduleAutoSocialPost(supabase, { subject: mainStep.subject, textContent: mainStep.text, imageUrl: mainStep.imageUrl, ordre: mainStep.ordre });
    }

    // Journalisé pour de bon (contrairement à avant : ce cron ne laissait aucune trace
    // en base, seul le retour JSON de l'appel HTTP existait — invisible dès que ni le
    // cron externe ni personne n'affichait la réponse au moment même de l'exécution).
    // Signale explicitement la dégradation "post social parti avec le logo générique
    // au lieu d'un visuel généré" : ce n'est pas un échec (le post part quand même),
    // mais sans ce signal ici, la seule trace était le log Vercel éphémère de
    // generateSocialImage — impossible à corréler après coup avec "pourquoi ce post-là".
    const socialNote = !mainStep
      ? ' — aucun post social (prochaine étape de la séquence pas encore validée)'
      : totalSent === 0
        ? ' — aucun post social (aucun email de parcours envoyé à ce passage)'
        : social?.success
          ? ` — post social programmé${social.usedFallbackImage ? ' AVEC IMAGE DE REPLI (logo, generateSocialImage a échoué)' : ''}${!social.linkedinScheduled ? ', sans texte LinkedIn' : ''}`
          : ` — ÉCHEC de la programmation du post social : ${social?.error}`;
    await logSystemEvent(supabase, {
      level: social && !social.success ? 'warn' : (social?.usedFallbackImage ? 'warn' : 'info'),
      source: 'cron-send-parcours-individual',
      message: `Parcours individualisé : ${totalSent} email(s) envoyé(s)${socialNote}`,
      details: { sent: totalSent, steps: details, social }
    }).catch(() => {});

    // Prévient Rudy si des contacts n'ont rien reçu (ou si aucun post social ne part)
    // faute d'étape validée — sinon le manque est invisible (cf. 21/10/2026).
    const gaps = parcoursStockGaps(allDrafts, steps, blocked, usedOrdres);
    if (gaps.blocked.length > 0 || gaps.social) {
      const alerted = await sendParcoursStockAlert({ blocked: gaps.blocked, social: gaps.social, phase: 'cron', sent: totalSent }).catch(() => false);
      await logSystemEvent(supabase, {
        level: 'warn', source: 'cron-send-parcours-individual',
        message: 'Parcours individualisé : étape à valider' + (alerted ? ' (alerte envoyée)' : ' (ALERTE NON ENVOYÉE)'),
        details: gaps
      }).catch(() => {});
    }

    return { success: true, sent: totalSent, details, social };
  } catch (e) {
    await logSystemEvent(supabase, { level: 'error', source: 'cron-send-parcours-individual', message: e.message }).catch(() => {});
    return { success: false, error: e.message };
  }
}

// Calcule, sans rien envoyer, qui est dû pour le parcours individualisé : contacts dus
// groupés par étape validée (dueByStepId) et contacts bloqués faute d'étape validée
// (blocked : ordre -> nombre). Partagé par l'envoi du mercredi et par le contrôle
// d'avance (cron-parcours-stock-check) pour que les deux voient exactement la même chose.
async function computeParcoursDue(supabase) {
  const { data: allDrafts, error: draftsErr } = await supabase.from('newsletter_drafts').select('*');
  if (draftsErr) throw draftsErr;
  // Les étapes 1-6 (historique envoyé par campagne groupée avant la mise en place
  // du parcours) restent dans cette liste : elles servent de modèle pour démarrer
  // la séquence complète des nouveaux inscrits (voir cutoff ci-dessous), sans
  // jamais être renvoyées à ceux qui les ont déjà reçues via la campagne d'origine.
  const steps = (allDrafts || [])
    .filter(d => d.extra?.canal === 'parcours' && d.extra?.parcours_valide === true && (Number(d.extra?.ordre) || 0) > 0)
    .sort((a, b) => (Number(a.extra?.ordre) || 0) - (Number(b.extra?.ordre) || 0));
  if (steps.length === 0) return { allDrafts, steps, dueByStepId: new Map(), blocked: new Map(), overdue: new Map() };

  // Date du dernier envoi groupé historique (étape 6) : tout contact inscrit après
  // cette date n'a jamais reçu 1-6 par campagne et doit démarrer la séquence
  // complète à l'étape 1 ; tout contact inscrit avant les a déjà reçues et
  // continue directement à partir de l'étape 7.
  const historicalCutoff = steps
    .filter(s => (Number(s.extra?.ordre) || 0) > 0 && (Number(s.extra?.ordre) || 0) <= 6 && s.sent_at)
    .reduce((max, s) => Math.max(max, new Date(s.sent_at).getTime()), 0);

  const { data: contacts, error: contactsErr } = await supabase
    .from('newsletter_contacts')
    .select('email, created_at')
    .eq('status', 'active')
    .eq('brevo_synced', true)
    .eq('pref_newsletter_mercredi', true);
  if (contactsErr) throw contactsErr;

  // Étape la plus avancée jamais reçue par contact — sert à la fois à connaître la
  // prochaine étape due et l'ancienneté de ce dernier envoi. Basé sur l'ordre MAXIMAL
  // jamais atteint, pas sur l'envoi le plus récent par date : un envoi isolé d'une
  // étape antérieure (test manuel, resend...) est plus récent en date mais ne doit
  // jamais faire régresser un contact déjà plus avancé. Cause identifiée le
  // 17/09/2026 : un envoi de l'étape 1 hors cron, sans trace dans les logs, avait fait
  // repartir 3 contacts déjà à l'étape 7 depuis le début de la séquence.
  const { data: sends, error: sendsErr } = await supabase
    .from('newsletter_sends')
    .select('contact_email, ordre, sent_at')
    .not('ordre', 'is', null)
    .order('sent_at', { ascending: false });
  if (sendsErr) throw sendsErr;
  const lastSendByEmail = new Map();
  for (const s of sends || []) {
    const current = lastSendByEmail.get(s.contact_email);
    if (!current || Number(s.ordre) > Number(current.ordre)) lastSendByEmail.set(s.contact_email, s);
  }

  // Règle produit explicite (Rudy, 18/09/2026) : TOUS les contacts actifs opt-in
  // reçoivent la prochaine étape de leur parcours chaque mercredi soir, une étape à
  // la fois, quelle que soit leur date d'inscription ou la date de leur dernier
  // envoi — pas d'attente minimale de 7 jours par contact. Avant ce changement, un
  // contact fraîchement servi (même par un passage exceptionnel hors mercredi)
  // pouvait se retrouver à sauter le(s) mercredi(s) suivant(s) tant que 7 jours
  // pleins ne s'étaient pas écoulés depuis SON dernier envoi — ce qui n'était pas
  // le comportement voulu. Le seul garde-fou qui reste : ne jamais renvoyer deux
  // fois la même journée (double-clic sur le bouton manuel, relance du cron...).
  const now = Date.now();
  const SAME_DAY_GUARD_MS = 20 * 3600000; // 20h, couvre un double-déclenchement le même jour
  const dueByStepId = new Map(); // draft.id -> { step, emails: [] }
  const blocked = new Map(); // ordre sans étape validée -> nb de contacts qui l'attendent
  // Dernier mercredi 17h UTC (cron) déjà écoulé depuis plus d'une heure : un contact dû
  // dont le dernier envoi (ou l'inscription) est antérieur n'a PAS reçu l'envoi de ce
  // mercredi-là. overdue : ordre -> nb de ces contacts, pour signaler un retard dans le
  // dashboard au lieu d'afficher "mercredi prochain" (cf. 21/10/2026, étape 14).
  const lastWed = new Date(now - 3600000);
  lastWed.setUTCHours(17, 0, 0, 0);
  while (lastWed.getUTCDay() !== 3 || lastWed.getTime() > now - 3600000) lastWed.setUTCDate(lastWed.getUTCDate() - 1);
  const lastWedMs = lastWed.getTime();
  const overdue = new Map();
  for (const c of contacts || []) {
    const last = lastSendByEmail.get(c.email);
    const createdAt = new Date(c.created_at).getTime();
    let nextOrdre;
    if (last) {
      if (now - new Date(last.sent_at).getTime() < SAME_DAY_GUARD_MS) continue;
      nextOrdre = Number(last.ordre) + 1;
    } else if (historicalCutoff && createdAt > historicalCutoff) {
      // Nouvel inscrit depuis l'arrêt des campagnes groupées 1-6 : démarre le
      // parcours complet à l'étape 1, comme n'importe quel autre abonné, dès le
      // premier mercredi qui suit son inscription.
      nextOrdre = 1;
    } else {
      // Inscrit avant la fin de l'historique groupé : a déjà reçu 1-6 par
      // campagne, ne rejoue jamais cet historique.
      nextOrdre = 7;
    }
    const step = steps.find(s => Number(s.extra?.ordre) === nextOrdre);
    if (!step) { blocked.set(nextOrdre, (blocked.get(nextOrdre) || 0) + 1); continue; } // à jour ou étape suivante pas encore validée : signalé à Rudy (parcoursStockGaps)
    if (!dueByStepId.has(step.id)) dueByStepId.set(step.id, { step, emails: [] });
    dueByStepId.get(step.id).emails.push(c.email);
    if ((last ? new Date(last.sent_at).getTime() : createdAt) < lastWedMs) {
      overdue.set(nextOrdre, (overdue.get(nextOrdre) || 0) + 1);
    }
  }
  return { allDrafts, steps, dueByStepId, blocked, overdue };
}

// Transforme le résultat de computeParcoursDue en liste lisible pour l'alerte à Rudy :
// étapes manquantes (avec le nombre de contacts en attente) et, si aucun post social
// ne peut partir, la prochaine étape non encore utilisée pour une publication.
function parcoursStockGaps(allDrafts, steps, blocked, usedOrdres) {
  const byOrdre = new Map((allDrafts || [])
    .filter(d => d.extra?.canal === 'parcours')
    .map(d => [Number(d.extra?.ordre) || 0, d]));
  // Au-delà de la dernière étape rédigée, le contact a fini le parcours : pas un manque.
  const maxOrdre = Math.max(0, ...byOrdre.keys());
  const blockedList = [...blocked.entries()]
    .filter(([ordre]) => ordre <= maxOrdre)
    .sort((x, y) => x[0] - y[0])
    .map(([ordre, count]) => ({ ordre, count, draftExists: byOrdre.has(ordre), subject: byOrdre.get(ordre)?.subject || '' }));
  const hasSocialStep = steps.some(s => {
    const o = Number(s.extra?.ordre) || 0;
    return o > 1 && !usedOrdres.has(o);
  });
  let social = null;
  if (!hasSocialStep) {
    let o = 2;
    while (usedOrdres.has(o)) o++;
    social = { ordre: o, draftExists: byOrdre.has(o), subject: byOrdre.get(o)?.subject || '' };
  }
  return { blocked: blockedList, social };
}

// Contrôle d'avance (lundi et mardi, cron-parcours-stock-check) : prévient Rudy AVANT
// le mercredi 19h s'il manque une étape validée pour faire avancer des contacts ou
// publier sur les réseaux. Sans alerte, le manque ne se voyait pas : les contacts à
// jour ne recevaient simplement rien (constaté le 21/10/2026, étape 14 non validée).
async function runParcoursStockCheck(supabase) {
  if (!(await isFeatureEnabled(supabase, 'newsletter_parcours_individuel'))) {
    return { success: true, skipped_reason: 'feature_disabled' };
  }
  try {
    const { allDrafts, steps, blocked } = await computeParcoursDue(supabase);
    const { data: usedOrdreRows } = await supabase.from('social_posts').select('ordre').not('ordre', 'is', null);
    const usedOrdres = new Set((usedOrdreRows || []).map(r => Number(r.ordre)));
    const gaps = parcoursStockGaps(allDrafts, steps, blocked, usedOrdres);
    if (gaps.blocked.length === 0 && !gaps.social) return { success: true, alerted: false };
    const alerted = await sendParcoursStockAlert({ blocked: gaps.blocked, social: gaps.social, phase: 'avance' });
    await logSystemEvent(supabase, {
      level: 'warn', source: 'cron-parcours-stock-check',
      message: 'Parcours : étape à valider avant mercredi' + (alerted ? ' (alerte envoyée)' : " (ALERTE NON ENVOYÉE, config Brevo ?)"),
      details: gaps
    }).catch(() => {});
    return { success: true, alerted, ...gaps };
  } catch (e) {
    await logSystemEvent(supabase, { level: 'error', source: 'cron-parcours-stock-check', message: e.message }).catch(() => {});
    return { success: false, error: e.message };
  }
}

// Traçage post-envoi, commun aux deux canaux (campagne ou transactionnel) : quels contacts
// ont reçu quoi, et passage du brouillon à l'état « envoyé ».
async function nlMarkSent(supabase, { emails, subject, draftId, excludeAlreadySent, sent, failedEmails = [], ordre = null, canal = null }) {
  if (emails.length > 0) {
    if (excludeAlreadySent) {
      await supabase
        .from('newsletter_contacts')
        .update({ precommande_launch_sent_at: new Date().toISOString() })
        .in('email', emails);
    }
    // Colonne optionnelle — ignoré silencieusement si la migration last-newsletter
    // n'a pas été exécutée.
    try {
      await supabase
        .from('newsletter_contacts')
        .update({ last_newsletter_sent_at: new Date().toISOString(), last_newsletter_subject: subject })
        .in('email', emails);
    } catch (_) {}
    await logNewsletterSends(supabase, { emails, subject, draftId, ordre, canal });
  }
  await supabase
    .from('newsletter_drafts')
    .update({
      statut: 'envoyé',
      sent_at: new Date().toISOString(),
      subject,
      sent_count: sent,
      failed_count: failedEmails.length,
      failed_emails: failedEmails
    })
    .eq('id', draftId);
}

function nlSupabase() {
  return createClient(
    process.env.SUPABASE_URL || 'https://nxzetkdozynyutlbhxdx.supabase.co',
    process.env.SUPABASE_SERVICE_ROLE_KEY
  );
}

// Traduit une réponse d'erreur Brevo en message clair (clé API / liste / plan)
async function brevoErrorMessage(r, context) {
  const rawText = await r.text();
  let code = null, brevoMsg = null;
  try {
    const parsed = JSON.parse(rawText);
    code = parsed.code || null;
    brevoMsg = parsed.message || null;
  } catch (_) { /* réponse non JSON */ }

  let diagnostic;
  if (r.status === 401 || code === 'unauthorized') {
    diagnostic = "Clé API Brevo invalide ou manquante. Vérifie la variable BREVO_API_KEY sur Vercel.";
  } else if (r.status === 403 || code === 'permission_denied' || code === 'not_enough_credits') {
    diagnostic = "Ton plan Brevo ne permet pas cette action (campagnes email ou crédits insuffisants). Vérifie ton plan dans Brevo → Paramètres → Plans et facturation.";
  } else if (r.status === 404 || code === 'not_found') {
    diagnostic = "Liste de contacts introuvable. Vérifie que la liste ID 5 existe bien dans Brevo → Contacts → Listes.";
  } else if (code === 'invalid_parameter' && /sender/i.test(brevoMsg || '')) {
    diagnostic = "L'adresse expéditrice contact@oradia.fr n'est pas un expéditeur vérifié dans Brevo. Vérifie-la dans Brevo → Expéditeurs.";
  } else {
    diagnostic = "Erreur inattendue de l'API Brevo.";
  }

  return `${context} : ${diagnostic}${brevoMsg ? ` (Brevo : ${brevoMsg})` : ''}`;
}

// Notifications push (Firebase Cloud Messaging) déclenchées depuis le dashboard.
// action=register-device est publique (appelée par l'app mobile elle-même, voir
// js/push-notifications.js) ; toute autre action exige l'auth admin.
async function handleNotifications(req, res) {
  try {
    const url = new URL(req.url, `http://${req.headers.host}`);
    const action = url.searchParams.get('action');
    const supabase = nlSupabase();

    if (action === 'register-device') {
      if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });
      const body = await parseBody(req);
      const deviceId = String(body.device_id || '').trim();
      const fcmToken = String(body.fcm_token || '').trim();
      if (!deviceId || !fcmToken) return res.status(400).json({ error: 'device_id et fcm_token requis' });

      const { error } = await supabase.from('push_devices').upsert({
        device_id: deviceId,
        fcm_token: fcmToken,
        platform: body.platform ? String(body.platform).slice(0, 50) : null,
        last_seen_at: new Date().toISOString()
      }, { onConflict: 'device_id' });

      if (error) {
        // Table pas encore créée (migration non exécutée) : ne pas faire échouer
        // le chargement de l'app pour autant, juste ne rien enregistrer. PostgREST
        // renvoie ce cas comme une erreur de "schema cache", pas un code Postgres.
        if (/schema cache/i.test(error.message || '')) return res.status(200).json({ success: true });
        return res.status(500).json({ error: error.message });
      }
      return res.status(200).json({ success: true });
    }

    // Tout le reste (compteur, envoi) est réservé au dashboard admin.
    verifyAdminAuth(req);

    if (action === 'device-count') {
      const { count, error } = await supabase.from('push_devices').select('*', { count: 'exact', head: true });
      if (error) return res.status(200).json({ success: true, count: 0 });
      return res.status(200).json({ success: true, count: count || 0 });
    }

    if (action === 'send-notification') {
      if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });
      const body = await parseBody(req);
      const title = String(body.title || '').trim();
      const message = String(body.body || '').trim();
      if (!title || !message) return res.status(400).json({ error: 'Titre et message requis' });

      const projectId = process.env.FIREBASE_PROJECT_ID;
      const clientEmail = process.env.FIREBASE_CLIENT_EMAIL;
      const privateKey = (process.env.FIREBASE_PRIVATE_KEY || '').replace(/\\n/g, '\n');
      if (!projectId || !clientEmail || !privateKey) {
        return res.status(500).json({ error: 'Configuration Firebase manquante côté serveur (FIREBASE_PROJECT_ID / FIREBASE_CLIENT_EMAIL / FIREBASE_PRIVATE_KEY)' });
      }

      const { data: devices, error: devErr } = await supabase.from('push_devices').select('id, fcm_token');
      if (devErr) return res.status(500).json({ error: devErr.message });
      if (!devices || devices.length === 0) {
        return res.status(200).json({ success: true, sent: 0, failed: 0, total: 0, message: 'Aucun appareil enregistré.' });
      }

      // Échange la clé de service Firebase contre un access_token OAuth2 — flow
      // JWT-bearer standard Google, sans dépendance supplémentaire : jsonwebtoken
      // (déjà utilisé pour les sessions admin) sait déjà signer en RS256.
      const now = Math.floor(Date.now() / 1000);
      const assertion = jwt.sign({
        iss: clientEmail,
        scope: 'https://www.googleapis.com/auth/firebase.messaging',
        aud: 'https://oauth2.googleapis.com/token',
        iat: now,
        exp: now + 3600
      }, privateKey, { algorithm: 'RS256' });

      const tokenResp = await fetch('https://oauth2.googleapis.com/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
          assertion
        })
      });
      if (!tokenResp.ok) {
        const errText = await tokenResp.text();
        return res.status(502).json({ error: 'Échec authentification Firebase : ' + errText.slice(0, 300) });
      }
      const { access_token } = await tokenResp.json();

      let sent = 0, failed = 0;
      const invalidIds = [];
      await Promise.all(devices.map(async (d) => {
        try {
          const fcmResp = await fetch(`https://fcm.googleapis.com/v1/projects/${projectId}/messages:send`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${access_token}` },
            body: JSON.stringify({
              message: {
                token: d.fcm_token,
                notification: { title, body: message },
                ...(body.url ? { data: { url: String(body.url) } } : {})
              }
            })
          });
          if (fcmResp.ok) { sent++; return; }
          failed++;
          const errBody = await fcmResp.json().catch(() => ({}));
          const status = errBody && errBody.error && errBody.error.status;
          if (status === 'NOT_FOUND' || status === 'UNREGISTERED' || status === 'INVALID_ARGUMENT') {
            invalidIds.push(d.id);
          }
        } catch (e) {
          failed++;
        }
      }));

      // Nettoyage best-effort des tokens invalides (désinstallations, etc.) — n'empêche
      // pas de répondre à la requête si ça échoue.
      if (invalidIds.length > 0) {
        supabase.from('push_devices').delete().in('id', invalidIds).then(() => {}).catch(() => {});
      }

      return res.status(200).json({ success: true, sent, failed, total: devices.length });
    }

    return res.status(400).json({ error: 'action inconnue' });
  } catch (error) {
    return res.status(error.statusCode || 500).json({ error: error.message });
  }
}

async function handleNewsletter(req, res) {
  try {
    verifyAdminAuth(req);

    const url = new URL(req.url, `http://${req.headers.host}`);
    const action = url.searchParams.get('action');
    const supabase = nlSupabase();

    if (req.method === 'GET') {
      if (action === 'unsent-count') {
        const { count: total } = await supabase.from('newsletter_contacts').select('*', { count: 'exact', head: true }).eq('status', 'active');
        const { count: unsent } = await supabase.from('newsletter_contacts').select('*', { count: 'exact', head: true }).eq('status', 'active').is('precommande_launch_sent_at', null);
        return res.status(200).json({ success: true, total: total || 0, unsent: unsent || 0, already_sent: (total || 0) - (unsent || 0) });
      }

      // ── Stats agrégées par étape du parcours ("étape X envoyée à Y abonnés,
      // Z % délivrés, W % ouverts...") — construites depuis newsletter_sends, seule
      // source qui journalise chaque envoi individuellement plutôt qu'un instantané
      // écrasé à chaque fois (contrairement à newsletter_contacts). Les taux de
      // livraison/ouverture/clic dépendent du webhook Brevo (voir /brevo-webhook et
      // migration newsletter-sends-delivery-status) : sans lui configuré côté Brevo,
      // "sent" reste correct mais delivered/opened/clicked resteront à 0 partout —
      // pas une erreur de cette requête, juste une donnée qui n'arrive jamais.
      if (action === 'parcours-stats') {
        const { data: sends, error } = await supabase
          .from('newsletter_sends')
          .select('ordre, subject, sent_at, delivered_at, opened_at, clicked_at, blocked_at, bounced_at')
          .eq('canal', 'parcours');
        if (error) return res.status(500).json({ error: error.message });

        const byOrdre = new Map();
        for (const s of sends || []) {
          const ordre = s.ordre ?? 0;
          if (!byOrdre.has(ordre)) {
            byOrdre.set(ordre, { ordre, subject: s.subject || null, sent: 0, delivered: 0, opened: 0, clicked: 0, blocked: 0, bounced: 0, lastSentAt: null });
          }
          const agg = byOrdre.get(ordre);
          agg.sent++;
          if (s.delivered_at) agg.delivered++;
          if (s.opened_at) agg.opened++;
          if (s.clicked_at) agg.clicked++;
          if (s.blocked_at) agg.blocked++;
          if (s.bounced_at) agg.bounced++;
          if (!agg.subject) agg.subject = s.subject || null;
          if (!agg.lastSentAt || (s.sent_at && s.sent_at > agg.lastSentAt)) agg.lastSentAt = s.sent_at;
        }
        const pct = (num, den) => den ? Math.round((num / den) * 100) : 0;
        const steps = [...byOrdre.values()]
          .sort((a, b) => a.ordre - b.ordre)
          .map(a => ({
            ...a,
            deliveredPct: pct(a.delivered, a.sent),
            // Ouverture/clic rapportés aux délivrés (pas aux envoyés) : un email jamais
            // délivré ne peut par définition pas être ouvert — convention email standard.
            openedPct: pct(a.opened, a.delivered),
            clickedPct: pct(a.clicked, a.delivered),
            failedPct: pct(a.blocked + a.bounced, a.sent)
          }));
        return res.status(200).json({ success: true, steps, trackingConfigured: steps.some(s => s.delivered > 0) });
      }

      // ── Vue séparée « Parcours » : combine les newsletters déjà envoyées (statut
      // 'envoyé', triées par date d'envoi réelle) et les étapes du parcours pas
      // encore envoyées (extra.canal='parcours', validées ou non, triées par
      // extra.ordre) — les envoyées d'abord (ordre chronologique réel, qui prime
      // toujours sur extra.ordre une fois l'envoi effectué), puis la file dans
      // l'ordre où elle partira. Les étapes pas encore validées restent aussi
      // visibles et modifiables dans Newsletter & Réseaux (validate-parcours) ;
      // les inclure ici aussi permet de tout gérer (ordre, prévisualisation,
      // validation) depuis un seul endroit.
      // type='promo' exclu des deux listes : une annonce (lancement, ouverture de
      // précommandes...) n'appartient pas à la séquence éditoriale du parcours, même
      // une fois envoyée — voir aussi backfill-parcours-history, qui applique la même
      // exclusion pour la numérotation rétroactive.
      // `d.statut !== 'envoyé'` sur queue évite un doublon : une étape historique
      // numérotée par backfill-parcours-history est à la fois « envoyée » ET
      // « validée » (parcours_valide=true) — sans ce filtre elle apparaîtrait deux
      // fois, une fois dans `sent` et une fois dans `queue`.
      // N'affecte pas l'action 'drafts' ci-dessous : requête de base identique,
      // seul un filtre JS après coup distingue les deux vues.
      if (action === 'drafts-parcours') {
        const { data: allDrafts, error } = await supabase
          .from('newsletter_drafts')
          .select('*');
        if (error) {
          console.error('Error fetching parcours drafts:', error);
          return res.status(500).json({ error: 'Erreur lors de la récupération du parcours' });
        }
        const rows = allDrafts || [];

        // « Le veilleur intérieur » a été envoyée par l'ancien circuit de diffusion
        // manuelle (pas le pipeline valider → programmer → cron), et a donc échappé
        // aux deux passes de numérotation du parcours : backfill-parcours-history
        // l'excluait déjà (canal='parcours' présent depuis son import), et apply-
        // parcours-insights-plan ne repositionne que les étapes encore en file
        // d'attente. Son extra.ordre est resté vide (case 7 libre entre l'historique
        // 1-6 et la suite numérotée à partir de 8) — auto-corrigé ici, sans bouton
        // dédié, à chaque chargement de l'onglet, idempotent.
        const veilleur = rows.find(d => d.subject === "Rudy d'ORADIA - Le veilleur intérieur" && d.statut === 'envoyé');
        if (veilleur && Number(veilleur.extra?.ordre) !== 7) {
          veilleur.extra = { ...(veilleur.extra || {}), canal: 'parcours', ordre: 7 };
          supabase.from('newsletter_drafts').update({ extra: veilleur.extra }).eq('id', veilleur.id)
            .then(({ error: fixErr }) => { if (fixErr) console.error('[drafts-parcours] auto-fix ordre veilleur:', fixErr.message); });
        }

        const sent = rows
          .filter(d => d.statut === 'envoyé' && d.type !== 'promo' && !PARCOURS_EXCLUDED_SUBJECTS.includes(d.subject))
          .sort((a, b) => new Date(a.sent_at || a.created_at) - new Date(b.sent_at || b.created_at));
        const queue = rows
          .filter(d => d.extra?.canal === 'parcours' && d.statut !== 'envoyé')
          .sort((a, b) => (Number(a.extra?.ordre) || 0) - (Number(b.extra?.ordre) || 0));
        return res.status(200).json([...sent, ...queue]);
      }

      // ── État d'avance du parcours : sert à la fois l'alerte tableau de bord
      // ("rédige la prochaine newsletter") et le badge de l'onglet Parcours.
      // Principe : les étapes validées (extra.parcours_valide=true) forment une
      // file ordonnée par extra.ordre. sentSteps = déjà envoyées. queue = validées
      // mais pas encore envoyées, c'est l'avance dont dispose Rudy. lastScheduled =
      // parmi la queue, celle programmée le plus loin dans le futur (normalement une
      // seule à la fois dans ce flux). nextReady = la prochaine étape de la queue au
      // delà de ce qui est déjà programmé (ou du dernier envoi si rien n'est
      // programmé) : si elle existe, il y a déjà du contenu écrit d'avance, donc pas
      // besoin de rédiger — seulement, éventuellement, de le programmer.
      if (action === 'parcours-status') {
        const { data: allDrafts, error } = await supabase
          .from('newsletter_drafts')
          .select('*');
        if (error) {
          console.error('Error fetching parcours status:', error);
          return res.status(500).json({ error: "Erreur lors du calcul de l'état du parcours" });
        }
        const rows = allDrafts || [];
        const validated = rows.filter(d => d.extra?.canal === 'parcours' && d.extra?.parcours_valide === true);
        const ordreOf = d => Number(d.extra?.ordre) || 0;
        const sent = validated.filter(d => d.statut === 'envoyé').sort((a, b) => ordreOf(a) - ordreOf(b));
        const queue = validated.filter(d => d.statut !== 'envoyé').sort((a, b) => ordreOf(a) - ordreOf(b));
        // maxSentOrdre : les étapes de l'envoi individualisé (cron-send-parcours-individual)
        // ne sont JAMAIS marquées statut='envoyé' (ce sont des gabarits réutilisables,
        // chaque contact avance à son rythme) — seules les étapes 1-6/7 de l'ancien envoi
        // groupé le sont encore. Sans compléter avec newsletter_sends.ordre (qui trace,
        // lui, les vrais envois individualisés), une étape déjà partie à tout le monde
        // (ex. étape 8) restait indéfiniment "prochaine étape prête" ici, alors qu'elle
        // était déjà passée pour de bon — bug repéré le 12/09/2026 sur la carte "Parcours
        // — mercredi prochain" de l'onglet Réseaux sociaux.
        const statutSentMax = sent.length ? ordreOf(sent[sent.length - 1]) : 0;
        const { data: sendRows } = await supabase.from('newsletter_sends').select('ordre').not('ordre', 'is', null);
        const individualSentMax = (sendRows || []).reduce((max, r) => Math.max(max, Number(r.ordre) || 0), 0);
        const maxSentOrdre = Math.max(statutSentMax, individualSentMax) || null;

        const now = Date.now();
        const scheduledQueue = queue.filter(d => d.scheduled_at && new Date(d.scheduled_at).getTime() > now);
        const lastScheduled = scheduledQueue.reduce((latest, d) =>
          (!latest || new Date(d.scheduled_at) > new Date(latest.scheduled_at)) ? d : latest, null);

        const baselineOrdre = lastScheduled ? ordreOf(lastScheduled) : (maxSentOrdre || 0);
        const nextReady = queue.find(d => ordreOf(d) > baselineOrdre) || null;

        let daysUntilLastScheduled = null;
        let alertNeeded = false;
        let reason = null;
        if (lastScheduled) {
          daysUntilLastScheduled = Math.ceil((new Date(lastScheduled.scheduled_at).getTime() - now) / 86400000);
          if (daysUntilLastScheduled <= 7 && !nextReady) { alertNeeded = true; reason = 'queue-empty-soon'; }
        } else if (!nextReady) {
          alertNeeded = true; reason = 'none-scheduled';
        }

        const pick = d => d ? { id: d.id, subject: d.subject, ordre: ordreOf(d) || null, scheduled_at: d.scheduled_at || null, statut: d.statut } : null;

        // Retard : étape validée dont des contacts auraient dû recevoir l'envoi du dernier
        // mercredi (même calcul que le cron). Prioritaire sur "Opérationnel" : sans ça, la
        // carte annonçait l'étape en retard comme "envoi auto. mercredi prochain".
        let overdueSteps = [];
        try {
          const due = await computeParcoursDue(supabase);
          overdueSteps = [...due.overdue.entries()].sort((x, y) => x[0] - y[0]).map(([ordre, count]) => {
            const st = due.steps.find(x => ordreOf(x) === ordre);
            return { ordre, count, subject: st?.subject || '' };
          });
        } catch (e) { console.error('[parcours-status] retard:', e.message); }
        if (overdueSteps.length > 0) { alertNeeded = true; reason = 'overdue'; }

        return res.status(200).json({
          success: true,
          overdueSteps,
          totalWrittenSteps: validated.length,
          sentCount: sent.length,
          maxSentOrdre,
          queue: queue.map(pick),
          lastScheduled: pick(lastScheduled),
          nextReady: pick(nextReady),
          readyToSchedule: !!(nextReady && !nextReady.scheduled_at),
          alert: { needed: alertNeeded, reason, daysUntilLastScheduled }
        });
      }

      // ── Dernière étape réellement reçue, par contact — même source et même logique
      // que le cron d'envoi (runParcoursIndividualCron, table newsletter_sends filtrée
      // sur ordre non nul), au lieu de deviner l'étape à partir du sujet du dernier
      // email reçu (newsletter_contacts.last_newsletter_subject), qui se fait écraser
      // par n'importe quel envoi hors parcours (newsletter classique, relance...) et
      // affichait alors "à jour"/"dernière étape" à des contacts qui n'ont en réalité
      // reçu aucune étape du parcours. Utilisé par l'onglet Contacts > Inscrits
      // Newsletter (colonne "Avancement parcours").
      if (action === 'parcours-contact-progress') {
        const { data: sends, error } = await supabase
          .from('newsletter_sends')
          .select('contact_email, ordre, sent_at')
          .not('ordre', 'is', null)
          .order('sent_at', { ascending: false });
        if (error) {
          console.error('Error fetching parcours-contact-progress:', error);
          return res.status(500).json({ error: 'Erreur lors du calcul de l\'avancement par contact' });
        }
        const lastOrdreByEmail = {};
        for (const s of sends || []) {
          if (!(s.contact_email in lastOrdreByEmail)) lastOrdreByEmail[s.contact_email] = Number(s.ordre);
        }
        return res.status(200).json({ success: true, lastOrdreByEmail });
      }

      if (action === 'drafts') {
        const id = url.searchParams.get('id');
        if (id) {
          const { data, error } = await supabase
            .from('newsletter_drafts')
            .select('*')
            .eq('id', id)
            .maybeSingle();
          if (error) throw error;
          if (!data) return res.status(404).json({ error: 'Brouillon introuvable' });
          return res.status(200).json(data);
        }

        // Requête et tri identiques à l'origine (created_at DESC). Seules les étapes
        // du parcours déjà VALIDÉES (extra.canal='parcours' ET parcours_valide=true)
        // sont retirées de cette liste après coup, en JS — elles vivent désormais dans
        // la vue Parcours (action 'drafts-parcours' ci-dessus). Un brouillon parcours
        // pas encore validé reste ici, éditable normalement, le temps d'y ajouter les
        // illustrations et de le relire.
        const { data: allDrafts, error } = await supabase
          .from('newsletter_drafts')
          .select('*')
          .order('created_at', { ascending: false });

        const drafts = (allDrafts || []).filter(d => !(d.extra?.canal === 'parcours' && d.extra?.parcours_valide === true));

        if (error) {
          console.error('Error fetching drafts:', error);
          return res.status(500).json({ error: 'Erreur lors de la récupération des brouillons' });
        }

        return res.status(200).json(drafts || []);
      }

      if (action === 'ideas') {
        const { data, error } = await supabase
          .from('newsletter_ideas')
          .select('*')
          .order('created_at', { ascending: false });
        if (error) throw error;
        return res.status(200).json(data || []);
      }

      return res.status(200).json({ success: true, newsletters: [] });
    }

    if (req.method === 'DELETE') {
      if (action === 'ideas') {
        const id = url.searchParams.get('id');
        if (!id) return res.status(400).json({ error: 'ID requis' });
        const { error } = await supabase.from('newsletter_ideas').delete().eq('id', id);
        if (error) throw error;
        return res.status(200).json({ success: true });
      }
      if (action === 'drafts') {
        const id = url.searchParams.get('id');
        if (!id) return res.status(400).json({ error: 'ID requis' });
        const { error } = await supabase.from('newsletter_drafts').delete().eq('id', id);
        if (error) throw error;
        return res.status(200).json({ success: true });
      }
      return res.status(400).json({ error: 'Action invalide' });
    }

    if (req.method === 'POST') {
      const body = await parseBody(req);

      // ── Génération IA (newsletter ou email promotionnel) ──
      if (action === 'generate') {
        if (!process.env.ANTHROPIC_API_KEY) {
          return res.status(500).json({ error: 'ANTHROPIC_API_KEY non configurée' });
        }
        if (!body.intention || !body.intention.trim()) {
          return res.status(400).json({ error: "L'intention / le sujet est requis" });
        }

        const prompt = buildGeneratePrompt(body);
        const models = [process.env.ANTHROPIC_MODEL || 'claude-haiku-4-5', 'claude-3-5-haiku-20241022'];
        let lastErr;

        for (const model of models) {
          try {
            const aiRes = await fetch('https://api.anthropic.com/v1/messages', {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
                'x-api-key': process.env.ANTHROPIC_API_KEY,
                'anthropic-version': '2023-06-01'
              },
              body: JSON.stringify({
                model,
                max_tokens: 1500,
                messages: [{ role: 'user', content: prompt }]
              }),
              signal: AbortSignal.timeout(30000)
            });

            if (!aiRes.ok) { lastErr = await aiRes.text(); continue; }
            const data = await aiRes.json();
            let content = (data.content || []).map(b => b.text || '').join('').trim();
            if (!content) { lastErr = 'Réponse vide du modèle'; continue; }
            // Le prompt demande déjà de ne jamais utiliser le tiret cadratin, mais un LLM
            // n'obéit pas à 100 % à cette consigne — filet de sécurité mécanique identique à
            // celui utilisé pour l'analyse de tirage, pour ne plus avoir à les retirer à la main.
            content = content.replace(/\s*—\s*/g, ' ').replace(/—/g, '').replace(/–/g, '-');
            return res.status(200).json({ success: true, content });
          } catch (e) {
            lastErr = e.message;
          }
        }

        return res.status(502).json({ error: 'Erreur lors de la génération IA', details: lastErr });
      }

      // ── Suggère une description d'image COURTE et visuelle (pas un extrait du texte
      // brut, qui déroute le générateur d'image) à partir du sujet/intention/contenu de
      // la newsletter, pour que l'illustration générée par IA reste cohérente avec le
      // propos plutôt que de dépendre de ce que l'admin a pensé à taper.
      // ── Bouton « Illustrer la newsletter » : une image par appel (slot ouverture / suite),
      // dans le style des étapes validées. L'éditeur place l'image puis Rudy enregistre.
      if (action === 'illustrate-image') {
        const subject = String(body.subject || '').slice(0, 200);
        const content = String(body.content || '').slice(0, 20000);
        const slot = body.slot === 'suite' ? 'suite' : 'ouverture';
        if (!subject && !content) return res.status(400).json({ error: 'Sujet ou contenu requis' });
        try {
          const out = await nlIllustrate({ subject, content, slot });
          return res.status(200).json({ success: true, ...out });
        } catch (e) {
          return res.status(502).json({ error: e.message });
        }
      }

      // ── Retouche d'une illustration (« modifier cette image ») ──
      if (action === 'edit-illustration') {
        const url = String(body.url || '');
        const instruction = String(body.instruction || '').trim().slice(0, 600);
        if (!/^https:\/\/[a-z0-9.-]+\.supabase\.co\/storage\/v1\/object\/public\/newsletter-uploads\//.test(url)) {
          return res.status(400).json({ error: 'Image inconnue (seules les images de newsletter peuvent être retouchées)' });
        }
        if (!instruction) return res.status(400).json({ error: 'Décris la modification souhaitée' });
        try {
          const out = await nlIllustrationEdit({ url, instruction });
          return res.status(200).json({ success: true, ...out });
        } catch (e) {
          return res.status(502).json({ error: e.message });
        }
      }

      if (action === 'suggest-image-prompt') {
        if (!process.env.ANTHROPIC_API_KEY) {
          return res.status(500).json({ error: 'ANTHROPIC_API_KEY non configurée' });
        }
        const subject = (body.subject || '').slice(0, 200);
        const content = (body.content || '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').slice(0, 1200);
        if (!subject && !content) return res.status(400).json({ error: 'Sujet ou contenu requis' });

        const prompt = `Voici le sujet et le contenu d'une newsletter Oradia (oracle de développement personnel basé sur le Tore) :

Sujet : ${subject}
Contenu : ${content}

Décris en UNE SEULE phrase courte (15 mots maximum), en anglais, une scène ou un symbole visuel concret qui illustrerait bien le thème de cette newsletter — pas un résumé du texte, une vraie image (ex: "a hand releasing golden light into darkness", "two paths diverging under a starry sky").
Réponds UNIQUEMENT avec cette phrase, sans guillemets, sans préambule.`;

        try {
          const aiRes = await fetch('https://api.anthropic.com/v1/messages', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'x-api-key': process.env.ANTHROPIC_API_KEY, 'anthropic-version': '2023-06-01' },
            body: JSON.stringify({ model: 'claude-haiku-4-5', max_tokens: 100, messages: [{ role: 'user', content: prompt }] }),
            signal: AbortSignal.timeout(15000)
          });
          if (!aiRes.ok) return res.status(502).json({ error: 'Échec de la suggestion' });
          const data = await aiRes.json();
          const suggestion = (data.content || []).map(b => b.text || '').join('').trim().replace(/^["']|["']$/g, '');
          if (!suggestion) return res.status(502).json({ error: 'Réponse vide' });
          return res.status(200).json({ success: true, suggestion });
        } catch (e) {
          return res.status(502).json({ error: e.message });
        }
      }

      // ── Liste brute des intentions (anonymisées, triées par date) ──
      // Source unique : intentions_anonymes. Chaque tirage avec intention y est enregistré
      // avec sa colonne `source` ('membre' écrit par api/tirages/send-email.js, 'anonyme'
      // écrit par /intentions ci-dessous) — interroger aussi `tirages` ici doublait chaque
      // intention d'un membre (une fois par table, ~1s d'écart), d'où cette source unique.
      if (action === 'list-intentions') {
        const nlSupa = createClient(
          process.env.SUPABASE_URL || 'https://nxzetkdozynyutlbhxdx.supabase.co',
          process.env.SUPABASE_SERVICE_ROLE_KEY
        );
        const { data: fromAnon } = await nlSupa
          .from('intentions_anonymes')
          .select('intention, cartes, created_at, source')
          .not('intention', 'is', null)
          .neq('intention', '')
          .order('created_at', { ascending: false })
          .limit(200);
        return res.status(200).json({ success: true, intentions: fromAnon || [] });
      }

      // ── Analyse des intentions de tirages (insights newsletter) ──
      if (action === 'analyze-intentions') {
        if (!process.env.ANTHROPIC_API_KEY) {
          return res.status(500).json({ error: 'ANTHROPIC_API_KEY non configurée' });
        }
        const nlSupabase2 = createClient(
          process.env.SUPABASE_URL || 'https://nxzetkdozynyutlbhxdx.supabase.co',
          process.env.SUPABASE_SERVICE_ROLE_KEY
        );
        // Source unique : intentions_anonymes couvre déjà membres ET anonymes depuis le
        // correctif d'août 2026 (voir list-intentions ci-dessus) — interroger `tirages`
        // en plus doublait les intentions et les cartes des membres dans ces stats.
        const { data: anonIntentions, error: aErr } = await nlSupabase2
          .from('intentions_anonymes')
          .select('intention, cartes, created_at')
          .not('intention', 'is', null)
          .neq('intention', '')
          .order('created_at', { ascending: false })
          .limit(100);
        if (aErr) throw aErr;

        const { data: allAnon } = await nlSupabase2
          .from('intentions_anonymes')
          .select('cartes')
          .order('created_at', { ascending: false })
          .limit(200);

        const carteCount = {};
        (allAnon || []).forEach(t => {
          (t.cartes || []).forEach(c => { if (c) carteCount[c] = (carteCount[c] || 0) + 1; });
        });
        const topCartes = Object.entries(carteCount)
          .sort((a, b) => b[1] - a[1])
          .slice(0, 10)
          .map(([name, nb]) => `${name.replace(/_/g, ' ')} (${nb}x)`);

        const intentions = (anonIntentions || [])
          .map(t => t.intention.trim()).filter(Boolean);
        if (intentions.length === 0) {
          return res.status(200).json({ success: true, result: null, message: 'Aucune intention enregistrée' });
        }

        const prompt = `Tu es un assistant éditorial pour Oradia, un oracle de développement personnel basé sur le Tore.

Voici ${intentions.length} intentions posées par des utilisateurs lors de leurs tirages :

${intentions.map((i, n) => `${n + 1}. "${i}"`).join('\n')}

Cartes les plus tirées : ${topCartes.join(', ')}

Réponds UNIQUEMENT avec un JSON valide, sans markdown, sans blocs de code :
{"themes":[{"theme":"nom","pourcentage":30,"description":"explication courte"}],"besoins":["besoin 1","besoin 2","besoin 3"],"suggestions_newsletter":[{"sujet":"Titre accrocheur de la newsletter","angle":"angle éditorial en une phrase","contenu":"Corps de la newsletter : 3 à 5 paragraphes courts, ton chaleureux et introspectif, cohérent avec l'univers Oradia. Texte directement réutilisable comme base de rédaction."},{"sujet":"...","angle":"...","contenu":"..."},{"sujet":"...","angle":"...","contenu":"..."}],"cartes_dominantes":${JSON.stringify(topCartes.slice(0, 5))}}

Contraintes : exactement 5 thèmes dont les pourcentages totalisent 100, exactement 3 besoins, exactement 3 suggestions_newsletter avec chacune un contenu rédigé de 150 à 250 mots. N'utilise jamais le tiret long (—) dans aucun texte généré ; remplace-le par une virgule ou reformule la phrase. Dans le contenu des newsletters, lorsque tu mentionnes une carte du Tore, préfixe toujours son nom par "La carte" (ex : "La carte du Bâtisseur", "La carte Archive du Vivant") — jamais le nom seul précédé d'un article simple. Remplace toute occurrence de "Tore intérieur" par "espace intérieur".

IMPORTANT — confidentialité absolue : le texte des newsletters NE DOIT JAMAIS reprendre de détails concrets, spécifiques ou reconnaissables issus des intentions (ex : "vendre son cabinet", "quitter son emploi", "déménager à Lyon"). Travaille uniquement à partir des grandes tendances et des archétypes universels. Un lecteur ne doit jamais pouvoir se reconnaître ou reconnaître la situation d'une autre personne dans le texte. Reste dans le registre du symbolique, du mouvement intérieur, du questionnement universel.`;

        const models = [process.env.ANTHROPIC_MODEL || 'claude-haiku-4-5', 'claude-3-5-haiku-20241022'];
        let lastErr;
        for (const model of models) {
          try {
            const aiRes = await fetch('https://api.anthropic.com/v1/messages', {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
                'x-api-key': process.env.ANTHROPIC_API_KEY,
                'anthropic-version': '2023-06-01'
              },
              body: JSON.stringify({ model, max_tokens: 2400, messages: [{ role: 'user', content: prompt }] }),
              signal: AbortSignal.timeout(30000)
            });
            if (!aiRes.ok) { lastErr = await aiRes.text(); continue; }
            const aiData = await aiRes.json();
            let raw = (aiData.content || []).map(b => b.text || '').join('').trim();
            // Retire les blocs markdown si présents
            raw = raw.replace(/^```(?:json)?\s*/i, '').replace(/\s*```\s*$/i, '').trim();
            const result = JSON.parse(raw);
            try {
              const { logApiUsage } = require('../../lib/api-usage-tracker.js');
              await logApiUsage({
                apiName: 'analyze-intentions',
                modelName: model,
                requestTokens: aiData.usage?.input_tokens || 0,
                responseTokens: aiData.usage?.output_tokens || 0,
                status: 'success'
              });
            } catch (_) {}
            return res.status(200).json({ success: true, result, nb_intentions: intentions.length, analysed_at: new Date().toISOString() });
          } catch (e) { lastErr = e.message; }
        }
        return res.status(502).json({ error: 'Erreur analyse IA', details: lastErr });
      }

      // ── Sauvegarde d'un brouillon (newsletter ou promo) ──
      if (action === 'preview') {
        const { subject, content, intention, type, images, extra } = body;
        const html = buildCommunicationEmailHtml({ subject, content, intention, type, images: images || [], extra: extra || {} });
        return res.status(200).json({ html });
      }

      if (action === 'save') {
        const { id, subject, content, intention, type, images, extra } = body;
        const incomingExtra = extra && typeof extra === 'object' ? extra : {};

        // L'éditeur ne reconstruit que les champs qu'il connaît (cta, bannière, réseaux
        // sociaux) — sans fusion, sauvegarder un brouillon depuis l'éditeur normal
        // effacerait silencieusement toute autre clé extra déjà posée dessus (ex :
        // canal/ordre/registre/parcours_valide du parcours). On fusionne donc avec
        // l'extra existant plutôt que de l'écraser ; un champ explicitement renvoyé
        // (même vide/undefined) continue de primer et donc de pouvoir être effacé.
        let mergedExtra = incomingExtra;
        if (id) {
          const { data: existingDraft } = await supabase.from('newsletter_drafts').select('extra').eq('id', id).maybeSingle();
          if (existingDraft?.extra && typeof existingDraft.extra === 'object') {
            mergedExtra = { ...existingDraft.extra, ...incomingExtra };
          }
        }

        const payload = {
          subject: subject || '',
          content: content || '',
          intention: intention || null,
          type: type === 'promo' ? 'promo' : 'newsletter',
          images: Array.isArray(images) ? images : [],
          extra: mergedExtra,
          updated_at: new Date().toISOString()
        };

        if (id) {
          const { error } = await supabase
            .from('newsletter_drafts')
            .update(payload)
            .eq('id', id);
          if (error) {
            console.error('Error updating draft:', error);
            return res.status(500).json({ error: 'Erreur lors de la mise à jour du brouillon' });
          }
          return res.status(200).json({ success: true, message: 'Brouillon mis à jour', id });
        }

        const { data, error } = await supabase
          .from('newsletter_drafts')
          .insert({ ...payload, statut: 'brouillon', created_at: new Date().toISOString() })
          .select()
          .single();
        if (error) {
          console.error('Error creating draft:', error);
          return res.status(500).json({ error: 'Erreur lors de la création du brouillon' });
        }
        return res.status(200).json({ success: true, message: 'Brouillon créé', id: data.id });
      }

      // ── Valide une étape du parcours (extra.canal='parcours') une fois relue et
      // illustrée depuis l'éditeur normal : elle bascule de la liste des brouillons
      // vers la vue Parcours (action 'drafts-parcours'). Fusionne avec l'extra
      // existant pour ne toucher que le drapeau parcours_valide.
      if (action === 'validate-parcours') {
        const { id } = body;
        if (!id) return res.status(400).json({ error: 'id requis' });
        const { data: existingDraft, error: fetchErr } = await supabase
          .from('newsletter_drafts').select('extra').eq('id', id).maybeSingle();
        if (fetchErr) throw fetchErr;
        if (!existingDraft) return res.status(404).json({ error: 'Brouillon introuvable' });
        if (existingDraft.extra?.canal !== 'parcours') {
          return res.status(400).json({ error: "Ce brouillon n'appartient pas au parcours (extra.canal ≠ 'parcours')" });
        }
        const { error } = await supabase
          .from('newsletter_drafts')
          .update({ extra: { ...existingDraft.extra, parcours_valide: true }, updated_at: new Date().toISOString() })
          .eq('id', id);
        if (error) throw error;
        return res.status(200).json({ success: true });
      }

      // ── Teste le pipeline réel d'envoi du tirage hebdomadaire (rendu HTML +
      // Brevo) SANS jamais toucher la liste 5 des abonnés : envoi transactionnel
      // (smtp/email, un seul destinataire) à contact@oradia.fr uniquement, sur le
      // dernier brouillon extra.canal='tirage_hebdo' existant (généré via le bouton
      // "aperçu de test" ou par le vrai cron du dimanche). Ne modifie jamais le
      // statut/scheduled_at du brouillon : c'est un test de rendu et d'envoi, pas
      // un envoi réel comptant pour l'historique.
      if (action === 'test-tirage-hebdo-send') {
        const TEST_RECIPIENT = 'contact@oradia.fr';
        const BREVO_API_KEY = process.env.BREVO_API_KEY;
        if (!BREVO_API_KEY) return res.status(500).json({ error: 'BREVO_API_KEY non configurée' });

        const { data: draft, error: fetchErr } = await supabase
          .from('newsletter_drafts')
          .select('*')
          .eq('extra->>canal', 'tirage_hebdo')
          .order('created_at', { ascending: false })
          .limit(1)
          .maybeSingle();
        if (fetchErr) throw fetchErr;
        if (!draft) {
          return res.status(404).json({ error: "Aucun tirage hebdomadaire à tester — génère d'abord un aperçu de test." });
        }

        const finalSubject = `[TEST] ${draft.subject || 'Oradia'}`;
        const html = buildCommunicationEmailHtml({ ...draft, subject: finalSubject });
        const text = html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();

        const r = await fetch('https://api.brevo.com/v3/smtp/email', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'api-key': BREVO_API_KEY },
          body: JSON.stringify({
            sender: { name: 'Oradia', email: 'contact@oradia.fr' },
            to: [{ email: TEST_RECIPIENT }],
            subject: finalSubject,
            htmlContent: html.replace('{unsubscribe}', buildUnsubUrl(TEST_RECIPIENT)),
            textContent: text.replace('{unsubscribe}', buildUnsubUrl(TEST_RECIPIENT))
          })
        });
        if (!r.ok) {
          const errText = await r.text().catch(() => '');
          return res.status(502).json({ error: 'Erreur envoi Brevo : ' + errText });
        }
        return res.status(200).json({ success: true, sent_to: TEST_RECIPIENT, subject: finalSubject, draft_id: draft.id });
      }

      // ── "Le Dialogue Intérieur" — expérience de test, admin-only (voir
      // admin/dialogue-interieur.html, non reliée au site public). Réutilise
      // le tirage complet du Tore (drawSevenCards, même mécanique QRNG) plutôt
      // qu'un tirage dédié : l'ordre des familles (émotions, besoins,
      // transmutation, archétypes, révélations, actions, mémoire cosmos) sert
      // ici de trame au protocole — chaque carte révélée une par une, avec un
      // rôle précis dans le dialogue (voir les textes de cadrage côté client).
      // Cartes passerelles ignorées pour cette première version : une seule
      // carte par famille, pour garder le protocole lisible. Pas
      // d'enregistrement en base pour l'instant : aucune donnée personnelle
      // à conserver tant que l'expérience reste une maquette de test.
      if (action === 'dialogue-interieur-tirer') {
        const { cards, qrngSource } = await drawSevenCards();
        return res.status(200).json({
          success: true,
          qrngSource,
          cards: cards.map(c => ({
            family: c.family,
            familyLabel: FAMILY_LABELS[c.family] || c.family,
            name: c.name,
            quote: c.quote,
            imgSrc: resolveCardImageUrl(c.name) || ''
          }))
        });
      }

      // ── "Le Dialogue Intérieur" — synthèse de clôture (négociation,
      // remerciement, réintégration) générée à partir des 7 cartes tirées et
      // des réponses libres recueillies à chaque étape du protocole.
      if (action === 'dialogue-interieur-synthese') {
        const { intention, cards, reponses } = body;
        if (!Array.isArray(cards) || cards.length !== 7) {
          return res.status(400).json({ error: 'Les 7 cartes sont requises — relancez le tirage.' });
        }
        const synthese = await generateDialogueSynthesis({ intention, cards, reponses });
        if (!synthese) return res.status(502).json({ error: "L'oracle n'a pas pu générer la synthèse, réessayez." });
        return res.status(200).json({ success: true, synthese });
      }

      // ── Illustre une étape du parcours pas encore validée : génère deux images via
      // generateSocialImage (même API OpenAI gpt-image-1 que les publications réseaux
      // sociaux, cf. commit 66688a4) et les place dans le corps de l'email — une avant
      // le premier paragraphe (tout en début de mail) et une avant le paragraphe situé
      // aux 3/4 du texte. N'écrase jamais des images déjà présentes sur le brouillon :
      // rejoué sur une étape déjà illustrée, l'appel est un no-op (skipped:true) plutôt
      // que d'empiler des doublons ou de regénérer inutilement (coût API).
      if (action === 'add-parcours-image') {
        const { id } = body;
        if (!id) return res.status(400).json({ error: 'id requis' });
        const { data: draft, error: fetchErr } = await supabase
          .from('newsletter_drafts').select('*').eq('id', id).maybeSingle();
        if (fetchErr) throw fetchErr;
        if (!draft) return res.status(404).json({ error: 'Brouillon introuvable' });
        if (draft.extra?.canal !== 'parcours') {
          return res.status(400).json({ error: "Ce brouillon n'appartient pas au parcours (extra.canal ≠ 'parcours')" });
        }
        if (Array.isArray(draft.images) && draft.images.length > 0) {
          return res.status(200).json({ success: true, skipped: true, reason: 'Ce brouillon a déjà des images' });
        }

        const subject = draft.subject || '';
        const content = draft.content || '';
        // Compte de paragraphes : draft.content est toujours du HTML en <p> ici (produit par
        // l'éditeur du dashboard, voir nlShowEditor) — un compte de balises <p> suffit, pas
        // besoin de répliquer toute la normalisation de buildCommunicationEmailHtml pour un
        // positionnement approximatif ("environ aux 3/4").
        const totalParas = Math.max((content.match(/<p[^>]*>/gi) || []).length, 1);
        const latePosition = Math.min(totalParas - 1, Math.max(1, Math.round(totalParas * 0.75)));

        const [openingUrl, lateUrl] = await Promise.all([
          nlIllustrate({ subject, content, slot: 'ouverture' }).then(r => r.url).catch(() => null),
          nlIllustrate({ subject, content, slot: 'suite' }).then(r => r.url).catch(() => null)
        ]);
        if (!openingUrl && !lateUrl) {
          return res.status(502).json({ error: "Échec de génération des images (clé OpenAI absente ou API indisponible)" });
        }

        const images = [];
        if (openingUrl) images.push({ path: openingUrl, name: `${subject} — ouverture`, position: 0 });
        if (lateUrl) images.push({ path: lateUrl, name: `${subject} — 3/4`, position: latePosition });

        const { error: updErr } = await supabase
          .from('newsletter_drafts')
          .update({ images, updated_at: new Date().toISOString() })
          .eq('id', id);
        if (updErr) throw updErr;
        return res.status(200).json({ success: true, images });
      }

      // ── Déplace une étape en attente d'un cran dans la file (flèches ▲▼ de l'onglet
      // Parcours) : échange son extra.ordre avec celui de la voisine immédiate parmi
      // les étapes du parcours pas encore envoyées, calculée ici plutôt que fournie
      // par le client pour ne jamais dépendre d'un ordre déjà obsolète côté navigateur.
      if (action === 'move-parcours-step') {
        const { id, direction } = body;
        if (!id || (direction !== 'up' && direction !== 'down')) {
          return res.status(400).json({ error: "id et direction ('up'|'down') requis" });
        }
        const { data: allRows, error: fetchErr } = await supabase
          .from('newsletter_drafts')
          .select('id, extra, statut');
        if (fetchErr) throw fetchErr;
        const queue = (allRows || [])
          .filter(d => d.extra?.canal === 'parcours' && d.statut !== 'envoyé')
          .sort((a, b) => (Number(a.extra?.ordre) || 0) - (Number(b.extra?.ordre) || 0));
        const index = queue.findIndex(d => d.id === id);
        if (index === -1) return res.status(404).json({ error: "Étape introuvable dans la file d'attente" });
        const neighborIndex = direction === 'up' ? index - 1 : index + 1;
        if (neighborIndex < 0 || neighborIndex >= queue.length) {
          return res.status(200).json({ success: true, moved: false, message: 'Déjà en bout de file.' });
        }
        const current = queue[index];
        const neighbor = queue[neighborIndex];
        const currentOrdre = Number(current.extra?.ordre) || 0;
        const neighborOrdre = Number(neighbor.extra?.ordre) || 0;
        await Promise.all([
          supabase.from('newsletter_drafts').update({ extra: { ...current.extra, ordre: neighborOrdre } }).eq('id', current.id),
          supabase.from('newsletter_drafts').update({ extra: { ...neighbor.extra, ordre: currentOrdre } }).eq('id', neighbor.id)
        ]);
        return res.status(200).json({ success: true, moved: true });
      }

      // ── Numérote rétroactivement les newsletters déjà envoyées avant la mise en
      // place du parcours (extra.ordre), pour que l'avancement par contact et l'alerte
      // "rédige la prochaine" comptent depuis le tout premier envoi réel plutôt que de
      // les ignorer comme "hors parcours". Exclut les envois structurellement
      // promotionnels (type='promo') et ceux listés dans EXCLUDED_SUBJECTS ci-dessous
      // (newsletters "Newsletter" par étiquette mais promotionnelles par contenu —
      // annonce de lancement, campagne d'abonnement — donc hors séquence éditoriale).
      // Décale ensuite la file déjà en place (extra.canal='parcours', ordre existant)
      // pour qu'elle continue juste après ce compte historique, sans collision.
      // Idempotent : si aucun envoi non numéroté n'est trouvé, ne touche à rien — évite
      // de décaler la file une seconde fois si le bouton est cliqué par erreur.
      if (action === 'backfill-parcours-history') {
        const { data: allDrafts, error } = await supabase.from('newsletter_drafts').select('*');
        if (error) throw error;
        const rows = allDrafts || [];

        const historicalSent = rows
          .filter(d => d.statut === 'envoyé'
            && d.type !== 'promo'
            && d.extra?.canal !== 'parcours'
            && !PARCOURS_EXCLUDED_SUBJECTS.includes(d.subject))
          .sort((a, b) => new Date(a.sent_at || a.created_at) - new Date(b.sent_at || b.created_at));

        if (historicalSent.length === 0) {
          return res.status(200).json({ success: true, historicalCount: 0, message: "Rien à décaler : aucun envoi non numéroté trouvé." });
        }

        const existingQueue = rows.filter(d => d.extra?.canal === 'parcours');
        const existingOrdres = existingQueue.map(d => Number(d.extra?.ordre) || 0).filter(n => n > 0);
        const currentMinOrdre = existingOrdres.length ? Math.min(...existingOrdres) : null;
        const shift = currentMinOrdre !== null ? (historicalSent.length + 1 - currentMinOrdre) : 0;

        // 1. Décale d'abord la file existante, pour libérer les numéros 1..N avant d'y
        // placer l'historique — chaque ligne est ciblée par son id, pas de collision
        // possible même si l'ordre des updates n'est pas garanti.
        if (shift !== 0) {
          await Promise.all(existingQueue.map(d => supabase
            .from('newsletter_drafts')
            .update({ extra: { ...d.extra, ordre: (Number(d.extra?.ordre) || 0) + shift } })
            .eq('id', d.id)));
        }

        // 2. Numérote l'historique par ordre chronologique réel d'envoi.
        await Promise.all(historicalSent.map((d, index) => supabase
          .from('newsletter_drafts')
          .update({ extra: { ...(d.extra || {}), canal: 'parcours', ordre: index + 1, parcours_valide: true } })
          .eq('id', d.id)));

        return res.status(200).json({
          success: true,
          historicalCount: historicalSent.length,
          shiftedQueueCount: existingQueue.length,
          shift,
          historicalSubjects: historicalSent.map((d, index) => ({ ordre: index + 1, subject: d.subject, sent_at: d.sent_at }))
        });
      }

      // ── Intègre 5 nouvelles étapes du parcours nées de l'analyse des intentions
      // (onglet Insights > analyse des tirages, thèmes dominants réels : incertitude/
      // seuil, relations/attachements, blocages/répétitions, vocation/sens, sérénité/
      // présence), et repositionne l'ensemble de la file d'attente pour que ces
      // thèmes très concrets et fréquents arrivent tôt (juste après l'introduction du
      // parcours), avant les chapitres plus abstraits (Chronos/Kairos, dissolution du
      // soi, conscience) — un chemin qui va du plus incarné vers le plus subtil,
      // plutôt que l'inverse. N'affecte jamais les étapes déjà envoyées (historique
      // figé) : seules les étapes extra.canal='parcours' non envoyées sont retrouvées
      // par sujet exact et replacées. Idempotent : rejouer cette action ne recrée pas
      // les 5 nouvelles étapes si elles existent déjà (comparaison par sujet), et le
      // repositionnement se contente de réappliquer la même cible.
      if (action === 'apply-parcours-insights-plan') {
        const NEW_STEPS = [
          {
            subject: "Quand l'attente devient le chemin",
            registre: 'incarnee',
            content: "<p>Il y a une scène que presque tout le monde connaît. On a semé, ou décidé, ou envoyé le message qui compte, et il ne reste plus qu'à attendre. Les journées s'étirent, rien ne bouge en surface, et l'impatience s'installe comme si le temps lui-même avait cessé de travailler pour nous.</p>\n<p>Sous la terre pourtant, une graine ne reste jamais immobile. Elle absorbe l'humidité, gonfle, déploie une radicelle avant même qu'aucune pousse ne perce le sol. Le jardinier qui gratterait la terre chaque matin pour vérifier ne ferait qu'interrompre ce travail. Rien de ce qui compte, dans une germination, ne se voit depuis l'extérieur avant l'heure.</p>\n<p>L'impatience naît d'une confusion précise : elle prend l'absence de signe visible pour une absence de mouvement. Or le corps, lui, sait la différence. Une tension au ventre, un sommeil agité, une pensée qui revient sans cesse au même endroit ne sont pas des signes que rien ne se passe. Ce sont les signes que quelque chose, précisément, est en train de se réorganiser.</p>\n<p>Le seuil n'est donc pas la ligne qu'on franchit à l'arrivée. C'est tout ce temps souterrain, invisible et pourtant actif, qui prépare le moment où quelque chose pourra enfin affleurer. Vouloir l'accélérer ne change rien à la maturation. Cela ne fait qu'ajouter de la tension à un processus qui suit déjà son propre rythme.</p>\n<p>L'Oracle des Passerelles ne raccourcit pas cette attente. Il aide à la traverser autrement, à reconnaître, dans ce qui semble immobile, le travail réel qui s'y accomplit déjà.</p>"
          },
          {
            subject: "Les non-dits du cœur, ces chaînes douces",
            registre: 'incarnee',
            content: "<p>Deux personnes se taisent l'une devant l'autre, et pourtant tout circule. Une déception non dite, un besoin jamais nommé, une blessure ancienne qu'on préfère ne pas rouvrir. Le silence n'est pas vide. Il est plein de ce qu'on a choisi de ne pas dire, et ce non-dit continue de tenir la relation, aussi sûrement qu'un fil tendu entre deux mains qui n'osent plus se lâcher ni se serrer.</p>\n<p>Le psychologue Marshall Rosenberg, en observant des milliers de conflits, a fait un constat simple : la plupart des tensions ne viennent pas d'un désaccord sur les faits, mais d'une confusion entre l'observation, le jugement, l'émotion et le besoin. On dit tu ne m'écoutes jamais quand on voudrait dire je me sens seul et j'ai besoin d'être entendu. Le premier accuse. Le second ouvre. Le lien se referme sur l'un, il se rouvre sur l'autre.</p>\n<p>Ce que nous appelons attachement est souvent, en réalité, un empilement de ces besoins jamais formulés. Chacun attend que l'autre devine, et personne ne devine tout à fait juste. La chaîne n'est pas faite d'amour en trop. Elle est faite de mots qu'on a eu peur de prononcer, par crainte de déranger, de paraître exigeant, ou simplement de ne pas être compris.</p>\n<p>Nommer un besoin ne fragilise pas un lien. Cela lui donne enfin une forme sur laquelle l'autre peut s'appuyer. Ce n'est pas un aveu de faiblesse, c'est un acte de clarté, et la clarté est souvent ce qui manque le plus dans les relations qui durent depuis longtemps.</p>\n<p>L'Oracle des Passerelles aide à retrouver, sous la plainte ou le silence, le besoin réel qui attend d'être dit. Une fois nommé, il peut enfin circuler autrement qu'en tension.</p>"
          },
          {
            subject: "La répétition n'est pas une malédiction, c'est une signature",
            registre: 'incarnee',
            content: "<p>Le même obstacle revient. La même dispute, sous une autre forme. Le même mur financier, professionnel, créatif, qui semblait pourtant compris, dépassé, résolu, et qui se redresse un peu plus loin sur le chemin. On y voit facilement une malédiction, comme si quelque chose, en nous, refusait obstinément d'apprendre.</p>\n<p>Le cerveau ne fonctionne pourtant pas par malédiction. Il fonctionne par motifs. Une situation ancienne, vécue comme menaçante ou insatisfaite, laisse une empreinte, et cette empreinte devient un filtre à travers lequel des situations nouvelles sont reconnues, classées, traitées, souvent avant même que la conscience n'ait eu le temps d'intervenir. Ce n'est pas une faiblesse de caractère. C'est un système de reconnaissance qui a été efficace un jour, et qui continue de tourner.</p>\n<p>Ce qui revient n'est donc pas un hasard malheureux. C'est une signature, au sens le plus littéral : une marque reconnaissable, qui indique où se trouve encore un motif non intégré. La répétition n'est pas la preuve d'un échec, elle est l'index de ce qui demande précisément votre attention, et nulle part ailleurs.</p>\n<p>Combattre le motif de front ne le fait pas taire. On ne raye pas une signature en appuyant plus fort dessus. Ce qui la transforme, c'est de la reconnaître au moment où elle apparaît, de la nommer pour ce qu'elle est, une réponse ancienne rejouée sur un présent différent, et de laisser, une seule fois, une réponse neuve prendre sa place.</p>\n<p>L'Oracle des Passerelles ne vous promet pas de faire disparaître ce qui revient. Il vous aide à le reconnaître assez tôt pour, cette fois, choisir autrement.</p>"
          },
          {
            subject: "Vocation et sens : la sève qui vous traverse",
            registre: 'inspiree',
            content: "<p>Une question revient souvent, sous des formes différentes : à quoi cela sert-il vraiment ? Elle se pose rarement dans le confort. Elle surgit dans les carrefours, quand un métier, une vie, une routine ne suffisent plus à répondre à ce qu'on cherche.</p>\n<p>Aucun organisme vivant ne se pose cette question seul. Une racine ne pousse pas pour elle-même, elle nourrit l'arbre, qui abrite un oiseau, qui disperse une graine, qui deviendra une autre racine ailleurs. Le vivant n'a jamais fonctionné par unités séparées, mais par circulation. Ce que l'on appelle vocation n'est peut-être rien d'autre que le moment où l'on ressent, avec netteté, sa propre place dans cette circulation plus large.</p>\n<p>Certaines civilisations anciennes, notamment en Égypte, ont bâti des sociétés d'une remarquable longévité en organisant leur vie collective autour de ce principe : chaque geste, chaque saison, chaque fonction sociale était pensé en lien avec un ordre plus vaste, celui du fleuve, des cycles, du vivant qui les portait. Nous ne savons pas tout de ce que cela leur a réellement apporté, et il serait malhonnête de transformer cette observation historique en preuve définitive. Mais l'intuition qu'elle porte mérite d'être prise au sérieux : une vie déconnectée du tout se fatigue plus vite qu'une vie qui se sait reliée.</p>\n<p>Chercher sa vocation, ce n'est donc pas chercher un rôle unique et parfait, à trouver une fois pour toutes. C'est sentir, encore et encore, la direction dans laquelle votre élan nourrit quelque chose de plus grand que vous, et accepter que cette direction puisse bouger avec le temps, comme la sève change de trajet selon les saisons sans jamais cesser de circuler.</p>\n<p>L'Oracle des Passerelles ne vous donne pas de réponse toute faite sur votre vocation. Il vous aide à sentir, dans le présent retrouvé, où votre sève a envie d'aller aujourd'hui.</p>"
          },
          {
            subject: "Accueillir ce qui monte",
            registre: 'incarnee',
            content: "<p>Une émotion monte, et le premier réflexe est souvent de la repousser. La colère paraît inconvenante, la tristesse encombrante, la peur honteuse. On apprend, parfois dès l'enfance, à ranger ce qui déborde plutôt qu'à le regarder. Le calme qu'on obtient ainsi n'est pourtant pas de la sérénité. C'est une émotion mise sous pression, qui attend son heure.</p>\n<p>Les neurosciences décrivent l'émotion comme un signal, pas comme un défaut. Elle informe sur un besoin satisfait ou menacé, elle mobilise le corps pour agir en conséquence, puis elle est censée se dissiper une fois le message reçu. Ce cycle dure rarement plus de quelques minutes lorsqu'il va à son terme. Ce qui s'éternise, ce n'est presque jamais l'émotion elle-même. C'est la résistance qu'on lui oppose.</p>\n<p>Accueillir une émotion ne veut pas dire lui obéir. Cela veut dire lui laisser le temps d'être sentie, nommée, traversée, sans la juger et sans agir immédiatement sous son emprise. Entre sentir la colère et la déverser sur quelqu'un, il y a tout un espace où elle peut simplement être reconnue pour ce qu'elle transporte comme information.</p>\n<p>La sérénité, ainsi comprise, n'est pas l'absence d'émotion. C'est la capacité à laisser circuler ce qui monte sans en être submergé ni le nier. Un corps qui accueille ainsi ses mouvements intérieurs gagne, avec le temps, une stabilité que la seule maîtrise ne donne jamais.</p>\n<p>L'Oracle des Passerelles ouvre cet espace d'accueil, quelques minutes, le temps d'un tirage. Ce que vous y sentez n'a pas besoin d'être combattu. Il a seulement besoin d'être reconnu.</p>"
          }
        ];

        // Ordre cible final de toute la file (étapes déjà en place + 5 nouvelles),
        // conçu pour que les thèmes les plus concrets et les plus fréquents dans
        // l'analyse des intentions (seuil, relations, répétitions) arrivent tôt,
        // et que vocation/sérénité s'intercalent avant les chapitres les plus
        // abstraits de la fin du parcours.
        const TARGET_ORDER = [
          "Le temps n'est pas dans l'horloge",
          "Le veilleur intérieur",
          "Ce que votre corps sait avant vous",
          "Guillemant, Garnier Malet et la tentation du raccourci",
          "La brume n'est pas un vide",
          "Quand l'attente devient le chemin",
          "Le barrage",
          "Les non-dits du cœur, ces chaînes douces",
          "Chronos, Kairos, Aiôn",
          "La synchronicité vous parle de vous",
          "La liberté est un intervalle",
          "L'arbre porte son passé",
          "La répétition n'est pas une malédiction, c'est une signature",
          "D'où viennent les idées",
          "Le souffle, cette aiguille",
          "Vocation et sens : la sève qui vous traverse",
          "Romuald Leterrier et le pari du sens",
          "Quand le soi et le temps se dissolvent",
          "Accueillir ce qui monte",
          "Le passé déguisé en avenir",
          "Ce que la conscience sait faire",
          "Le geste qui décide",
          "Un oracle ne prédit pas",
          "Revenir au centre"
        ];

        const { data: allDrafts, error } = await supabase.from('newsletter_drafts').select('*');
        if (error) throw error;
        const rows = allDrafts || [];
        const existingSubjects = new Set(rows.filter(d => d.extra?.canal === 'parcours').map(d => d.subject));

        let created = 0;
        for (const step of NEW_STEPS) {
          if (existingSubjects.has(step.subject)) continue;
          const { error: insertErr } = await supabase.from('newsletter_drafts').insert({
            subject: step.subject,
            content: step.content,
            intention: null,
            type: 'newsletter',
            images: [],
            extra: { canal: 'parcours', registre: step.registre, cta_text: "Découvrir l'Oracle Oradia", cta_url: 'https://oradia.fr' }
          });
          if (!insertErr) created++;
          else console.error('[parcours-insights-plan] insert:', step.subject, insertErr.message);
        }

        // Reposition — recharge après insertion pour disposer des id des 5 nouvelles étapes.
        const { data: refreshed, error: refreshErr } = await supabase.from('newsletter_drafts').select('*');
        if (refreshErr) throw refreshErr;
        const queueBySubject = new Map(
          (refreshed || [])
            .filter(d => d.extra?.canal === 'parcours' && d.statut !== 'envoyé')
            .map(d => [d.subject, d])
        );

        let repositioned = 0;
        const notFound = [];
        await Promise.all(TARGET_ORDER.map((subject, index) => {
          const draft = queueBySubject.get(subject);
          if (!draft) { notFound.push(subject); return null; }
          const targetOrdre = 7 + index; // 1..6 réservés à l'historique déjà envoyé
          if (Number(draft.extra?.ordre) === targetOrdre) return null;
          repositioned++;
          return supabase.from('newsletter_drafts')
            .update({ extra: { ...draft.extra, ordre: targetOrdre } })
            .eq('id', draft.id);
        }));

        return res.status(200).json({ success: true, created, repositioned, notFound });
      }

      // ── Corrige le contenu de brouillons du parcours déjà créés, retrouvés par sujet
      // exact — utile quand un texte importé (admin/parcours-modeles-20.js, ou les
      // étapes créées par apply-parcours-insights-plan) doit être remplacé après coup
      // par une version relue/corrigée, sans recréer ni renuméroter l'étape. Ne touche
      // jamais une étape déjà envoyée (historique figé).
      if (action === 'fix-parcours-content') {
        const FIXES = [
          {
            subject: 'Le veilleur intérieur',
            content: "<p>Il y a des moments où quelque chose en nous sait. Avant la réflexion, avant les arguments, avant même que l'esprit ait pesé le pour et le contre, une certitude tranquille se pose. On l'appelle intuition, petite voix, pressentiment. Et parfois, contre toute logique apparente, elle voit juste.</p>\n<p>Les humains ont donné mille noms à cette présence, et cela depuis très longtemps.</p>\n<p>Socrate parlait de son daimôn : une voix intérieure qui ne lui dictait jamais quoi faire, mais qui, aux moments décisifs, lui soufflait quand s'arrêter. Les Romains l'appelaient le genius, l'esprit qui accompagne chaque être de sa naissance à son dernier souffle. Les traditions plus tardives y ont vu l'ange gardien, ce veilleur assigné à chacun, et le mot ange, en grec, signifie simplement le messager, celui qui transmet. À travers les siècles et les cultures, la même intuition revient, obstinée : nous ne sommes pas seuls à l'intérieur de nous-mêmes. Une part plus vaste veille, et parfois, elle parle.</p>\n<p>Cette part n'est pas enfermée dans l'instant comme l'est notre pensée quotidienne. Là où nous avançons pas à pas, aveugles au prochain virage, elle semble embrasser un paysage plus large. Elle sait vers quoi tend votre élan le plus profond, celui qui existait bien avant que le monde ne vous apprenne à en douter. Elle n'est pas un autre venu d'ailleurs pour vous surveiller. Elle est vous, vue depuis une hauteur que le quotidien vous cache. Elle est votre double, immatériel, hors temps et hors espace.</p>\n<p>Et elle transmet. Discrètement, sans jamais forcer. Par une image qui revient, une rencontre qui tombe au bon moment, un mot entendu qui résonne trop juste pour être fortuit. Ce sont ces instants où l'intérieur et l'extérieur semblent, l'espace d'un souffle, parler la même langue. Comme si le veilleur vous glissait, tout bas : regarde par là. Les fameuses synchronicités.</p>\n<p>Encore faut-il être assez tranquille pour l'entendre. Dans le bruit, dans la précipitation, dans la tête pleine, le message passe et se perd. Ce n'est pas qu'il n'a pas été offert. C'est que personne n'écoutait. Se relier à cette voix demande de ralentir, de faire silence, de revenir en soi, là où le murmure peut enfin devenir audible.</p>\n<p>Puis vient votre part à vous, et elle est décisive. Car le veilleur montre, mais il ne marche pas à votre place. C'est le sens même du daimôn de Socrate : il éclaire, il avertit, il oriente, mais le pas vous appartient. Là est votre pouvoir le plus précieux, votre libre arbitre : la capacité de dire oui à ce qui vous appelle, de vous engager, d'avancer dans le sens de votre vérité plutôt que de subir un chemin choisi par habitude ou par peur. Quand votre geste s'accorde à ce que cette part de vous savait déjà, quelque chose se met en place. Un alignement se fait. La vie répond.</p>\n<p>C'est tout le travail que l'Oracle des Passerelles accompagne. Elle ne vous impose rien et ne décide rien à votre place. Elle vous aide à faire silence, à revenir au centre, à percevoir ce que vous portez déjà en vous sans toujours l'entendre. Chaque tirage est une invitation à écouter cette voix plus ancienne, à retrouver l'axe, et à oser le geste qui vous rapproche de ce qui vous ressemble vraiment.</p>\n<p>Le veilleur intérieur connaît le chemin. L'Oracle des Passerelles vous aide seulement à vous en souvenir.</p>"
          },
          {
            subject: "Quand l'attente devient le chemin",
            content: "<p>Il y a une scène que presque tout le monde connaît. On a semé, ou décidé, ou envoyé le message qui compte, et il ne reste plus qu'à attendre. Les journées s'étirent, rien ne bouge en surface, et l'impatience s'installe comme si le temps lui-même avait cessé de travailler pour nous.</p>\n<p>Sous la terre pourtant, une graine ne reste jamais immobile. Elle absorbe l'humidité, gonfle, déploie une radicelle avant même qu'aucune pousse ne perce le sol. Le jardinier qui gratterait la terre chaque matin pour vérifier ne ferait qu'interrompre ce travail. Rien de ce qui compte, dans une germination, ne se voit depuis l'extérieur avant l'heure.</p>\n<p>L'impatience naît d'une confusion précise : elle prend l'absence de signe visible pour une absence de mouvement. Or le corps, lui, sait la différence. Une tension au ventre, un sommeil agité, une pensée qui revient sans cesse au même endroit ne sont pas des signes que rien ne se passe. Ce sont les signes que quelque chose, précisément, est en train de se réorganiser.</p>\n<p>Le seuil n'est donc pas la ligne qu'on franchit à l'arrivée. C'est tout ce temps souterrain, invisible et pourtant actif, qui prépare le moment où quelque chose pourra enfin affleurer. Vouloir l'accélérer ne change rien à la maturation. Cela ne fait qu'ajouter de la tension à un processus qui suit déjà son propre rythme.</p>\n<p>L'Oracle des Passerelles ne raccourcit pas cette attente. Il aide à la traverser autrement, à reconnaître, dans ce qui semble immobile, le travail réel qui s'y accomplit déjà.</p>"
          },
          {
            subject: "Les non-dits du cœur, ces chaînes douces",
            content: "<p>Deux personnes se taisent l'une devant l'autre, et pourtant tout circule. Une déception non dite, un besoin jamais nommé, une blessure ancienne qu'on préfère ne pas rouvrir. Le silence n'est pas vide. Il est plein de ce qu'on a choisi de ne pas dire, et ce non-dit continue de tenir la relation, aussi sûrement qu'un fil tendu entre deux mains qui n'osent plus se lâcher ni se serrer.</p>\n<p>Le psychologue Marshall Rosenberg, en observant des milliers de conflits, a fait un constat simple : la plupart des tensions ne viennent pas d'un désaccord sur les faits, mais d'une confusion entre l'observation, le jugement, l'émotion et le besoin. On dit tu ne m'écoutes jamais quand on voudrait dire je me sens seul et j'ai besoin d'être entendu. Le premier accuse. Le second ouvre. Le lien se referme sur l'un, il se rouvre sur l'autre.</p>\n<p>Ce que nous appelons attachement est souvent, en réalité, un empilement de ces besoins jamais formulés. Chacun attend que l'autre devine, et personne ne devine tout à fait juste. La chaîne n'est pas faite d'amour en trop. Elle est faite de mots qu'on a eu peur de prononcer, par crainte de déranger, de paraître exigeant, ou simplement de ne pas être compris.</p>\n<p>Nommer un besoin ne fragilise pas un lien. Cela lui donne enfin une forme sur laquelle l'autre peut s'appuyer. Ce n'est pas un aveu de faiblesse, c'est un acte de clarté, et la clarté est souvent ce qui manque le plus dans les relations qui durent depuis longtemps.</p>\n<p>L'Oracle des Passerelles aide à retrouver, sous la plainte ou le silence, le besoin réel qui attend d'être dit. Une fois nommé, il peut enfin circuler autrement qu'en tension.</p>"
          },
          {
            subject: "La répétition n'est pas une malédiction, c'est une signature",
            content: "<p>Le même obstacle revient. La même dispute, sous une autre forme. Le même mur financier, professionnel, créatif, qui semblait pourtant compris, dépassé, résolu, et qui se redresse un peu plus loin sur le chemin. On y voit facilement une malédiction, comme si quelque chose, en nous, refusait obstinément d'apprendre.</p>\n<p>Le cerveau ne fonctionne pourtant pas par malédiction. Il fonctionne par motifs. Une situation ancienne, vécue comme menaçante ou insatisfaite, laisse une empreinte, et cette empreinte devient un filtre à travers lequel des situations nouvelles sont reconnues, classées, traitées, souvent avant même que la conscience n'ait eu le temps d'intervenir. Ce n'est pas une faiblesse de caractère. C'est un système de reconnaissance qui a été efficace un jour, et qui continue de tourner.</p>\n<p>Ce qui revient n'est donc pas un hasard malheureux. C'est une signature, au sens le plus littéral : une marque reconnaissable, qui indique où se trouve encore un motif non intégré. La répétition n'est pas la preuve d'un échec, elle est l'index de ce qui demande précisément votre attention, et nulle part ailleurs.</p>\n<p>Combattre le motif de front ne le fait pas taire. On ne raye pas une signature en appuyant plus fort dessus. Ce qui la transforme, c'est de la reconnaître au moment où elle apparaît, de la nommer pour ce qu'elle est, une réponse ancienne rejouée sur un présent différent, et de laisser, une seule fois, une réponse neuve prendre sa place.</p>\n<p>L'Oracle des Passerelles ne vous promet pas de faire disparaître ce qui revient. Il vous aide à le reconnaître assez tôt pour, cette fois, choisir autrement.</p>"
          },
          {
            subject: "Vocation et sens : la sève qui vous traverse",
            content: "<p>Une question revient souvent, sous des formes différentes : à quoi cela sert-il vraiment ? Elle se pose rarement dans le confort. Elle surgit dans les carrefours, quand un métier, une vie, une routine ne suffisent plus à répondre à ce qu'on cherche.</p>\n<p>Aucun organisme vivant ne se pose cette question seul. Une racine ne pousse pas pour elle-même, elle nourrit l'arbre, qui abrite un oiseau, qui disperse une graine, qui deviendra une autre racine ailleurs. Le vivant n'a jamais fonctionné par unités séparées, mais par circulation. Ce que l'on appelle vocation n'est peut-être rien d'autre que le moment où l'on ressent, avec netteté, sa propre place dans cette circulation plus large.</p>\n<p>Certaines civilisations anciennes, notamment en Égypte, ont bâti des sociétés d'une remarquable longévité en organisant leur vie collective autour de ce principe : chaque geste, chaque saison, chaque fonction sociale était pensé en lien avec un ordre plus vaste, celui du fleuve, des cycles, du vivant qui les portait. Nous ne savons pas tout de ce que cela leur a réellement apporté, et il serait malhonnête de transformer cette observation historique en preuve définitive. Mais l'intuition qu'elle porte mérite d'être prise au sérieux : une vie déconnectée du tout se fatigue plus vite qu'une vie qui se sait reliée.</p>\n<p>Chercher sa vocation, ce n'est donc pas chercher un rôle unique et parfait, à trouver une fois pour toutes. C'est sentir, encore et encore, la direction dans laquelle votre élan nourrit quelque chose de plus grand que vous, et accepter que cette direction puisse bouger avec le temps, comme la sève change de trajet selon les saisons sans jamais cesser de circuler.</p>\n<p>L'Oracle des Passerelles ne vous donne pas de réponse toute faite sur votre vocation. Il vous aide à sentir, dans le présent retrouvé, où votre sève a envie d'aller aujourd'hui.</p>"
          },
          {
            subject: "Accueillir ce qui monte",
            content: "<p>Une émotion monte, et le premier réflexe est souvent de la repousser. La colère paraît inconvenante, la tristesse encombrante, la peur honteuse. On apprend, parfois dès l'enfance, à ranger ce qui déborde plutôt qu'à le regarder. Le calme qu'on obtient ainsi n'est pourtant pas de la sérénité. C'est une émotion mise sous pression, qui attend son heure.</p>\n<p>Les neurosciences décrivent l'émotion comme un signal, pas comme un défaut. Elle informe sur un besoin satisfait ou menacé, elle mobilise le corps pour agir en conséquence, puis elle est censée se dissiper une fois le message reçu. Ce cycle dure rarement plus de quelques minutes lorsqu'il va à son terme. Ce qui s'éternise, ce n'est presque jamais l'émotion elle-même. C'est la résistance qu'on lui oppose.</p>\n<p>Accueillir une émotion ne veut pas dire lui obéir. Cela veut dire lui laisser le temps d'être sentie, nommée, traversée, sans la juger et sans agir immédiatement sous son emprise. Entre sentir la colère et la déverser sur quelqu'un, il y a tout un espace où elle peut simplement être reconnue pour ce qu'elle transporte comme information.</p>\n<p>La sérénité, ainsi comprise, n'est pas l'absence d'émotion. C'est la capacité à laisser circuler ce qui monte sans en être submergé ni le nier. Un corps qui accueille ainsi ses mouvements intérieurs gagne, avec le temps, une stabilité que la seule maîtrise ne donne jamais.</p>\n<p>L'Oracle des Passerelles ouvre cet espace d'accueil, quelques minutes, le temps d'un tirage. Ce que vous y sentez n'a pas besoin d'être combattu. Il a seulement besoin d'être reconnu.</p>"
          }
        ];

        const { data: allDrafts, error } = await supabase.from('newsletter_drafts').select('id, subject, statut');
        if (error) throw error;
        const rows = allDrafts || [];

        let updated = 0;
        const notFound = [];
        await Promise.all(FIXES.map(async (fix) => {
          const draft = rows.find(d => d.subject === fix.subject && d.statut !== 'envoyé');
          if (!draft) { notFound.push(fix.subject); return; }
          const { error: updateErr } = await supabase
            .from('newsletter_drafts')
            .update({ content: fix.content, updated_at: new Date().toISOString() })
            .eq('id', draft.id);
          if (!updateErr) updated++;
          else console.error('[fix-parcours-content] update:', fix.subject, updateErr.message);
        }));

        return res.status(200).json({ success: true, updated, notFound });
      }

      // ── Déclenchement manuel (bouton admin) de l'envoi individualisé du parcours
      // (étapes ordre > 6, cadence 7 jours par contact) — même fonction que le cron
      // hebdomadaire (action=cron-send-parcours-individual, tous les mercredis 19h
      // heure de Paris), pour tester sans attendre.
      if (action === 'send-parcours-individual-now') {
        const result = await runParcoursIndividualCron(supabase);
        return res.status(200).json(result);
      }

      // ── Détecte (et, hors dry_run, supprime) les étapes du parcours encore en file
      // d'attente dont le sujet est identique à une newsletter déjà envoyée — reliquat
      // typique d'un import de modèles (admin/parcours-modeles-20.js) dont une étape a
      // fini par partir sous un autre flux (ex. avant la mise en place formelle du
      // parcours), laissant derrière elle une copie jamais envoyée du même contenu.
      // Si cette copie partait un jour, les contacts déjà à jour recevraient deux fois
      // la même newsletter. dry_run=true (par défaut) ne fait que lister, pour toujours
      // pouvoir vérifier avant de supprimer quoi que ce soit.
      if (action === 'dedupe-parcours-queue') {
        const dryRun = body.dry_run !== false;
        const { data: allDrafts, error } = await supabase.from('newsletter_drafts').select('*');
        if (error) throw error;
        const rows = allDrafts || [];
        const sentSubjects = new Set(rows.filter(d => d.statut === 'envoyé').map(d => d.subject));
        const duplicates = rows.filter(d => d.extra?.canal === 'parcours' && d.statut !== 'envoyé' && sentSubjects.has(d.subject));

        if (!dryRun && duplicates.length > 0) {
          await Promise.all(duplicates.map(d => supabase.from('newsletter_drafts').delete().eq('id', d.id)));
        }

        return res.status(200).json({
          success: true,
          dryRun,
          count: duplicates.length,
          deleted: dryRun ? 0 : duplicates.length,
          duplicates: duplicates.map(d => ({ id: d.id, subject: d.subject, ordre: Number(d.extra?.ordre) || null }))
        });
      }

      // ── Ajout d'un fragment au carnet ──
      if (action === 'ideas') {
        const { content, source } = body;
        if (!content || !content.trim()) return res.status(400).json({ error: 'Contenu requis' });
        const { data, error } = await supabase
          .from('newsletter_ideas')
          .insert({ content: content.trim(), source: source || null })
          .select()
          .single();
        if (error) throw error;
        return res.status(200).json(data);
      }

      if (action === 'delete') {
        const { id } = body;
        if (!id) return res.status(400).json({ error: 'ID du brouillon requis' });
        const { error } = await supabase.from('newsletter_drafts').delete().eq('id', id);
        if (error) {
          console.error('Error deleting draft:', error);
          return res.status(500).json({ error: 'Erreur lors de la suppression du brouillon' });
        }
        return res.status(200).json({ success: true, message: 'Brouillon supprimé' });
      }

      // ── Envoi (email de test ou diffusion réelle via Brevo) ──
      if (action === 'schedule') {
        const { draft_id, scheduled_at, subject } = body;
        if (!draft_id || !scheduled_at) return res.status(400).json({ error: 'draft_id et scheduled_at requis' });
        const updates = { scheduled_at };
        if (subject && subject.trim()) updates.subject = subject.trim();
        const { error } = await supabase.from('newsletter_drafts').update(updates).eq('id', draft_id);
        if (error) throw error;
        return res.status(200).json({ success: true });
      }

      if (action === 'unschedule') {
        const { draft_id } = body;
        if (!draft_id) return res.status(400).json({ error: 'draft_id requis' });
        const { error } = await supabase.from('newsletter_drafts').update({ scheduled_at: null }).eq('id', draft_id);
        if (error) throw error;
        return res.status(200).json({ success: true });
      }

      // Archiver / désarchiver une newsletter (sort de la liste de travail sans la supprimer)
      if (action === 'set-archived') {
        const { draft_id, archived } = body;
        if (!draft_id) return res.status(400).json({ error: 'draft_id requis' });
        const { error } = await supabase.from('newsletter_drafts')
          .update({ archived: archived === true }).eq('id', draft_id);
        if (error) {
          if (error.code === '42703') return res.status(400).json({ error: 'Migration archived requise (colonne absente)' });
          throw error;
        }
        return res.status(200).json({ success: true });
      }

      // Renvoie la dernière newsletter envoyée aux inscrits actifs qui ne l'ont pas reçue
      // (last_newsletter_sent_at nul ou antérieur au sent_at du dernier envoi).
      if (action === 'resend-last') {
        const BREVO_API_KEY = process.env.BREVO_API_KEY;
        if (!BREVO_API_KEY) return res.status(500).json({ error: 'BREVO_API_KEY non configurée' });

        const { data: lastDraft, error: lastErr } = await supabase
          .from('newsletter_drafts')
          .select('*')
          .eq('statut', 'envoyé')
          .not('sent_at', 'is', null)
          .order('sent_at', { ascending: false })
          .limit(1)
          .maybeSingle();
        if (lastErr) throw lastErr;
        if (!lastDraft) return res.status(404).json({ error: 'Aucune newsletter déjà envoyée' });

        const finalSubject = lastDraft.subject || 'Oradia';
        const html = buildCommunicationEmailHtml({ ...lastDraft, subject: finalSubject });
        const text = nlEmailPlainText(html);

        const { data: missing, error: missErr } = await supabase
          .from('newsletter_contacts')
          .select('email, last_newsletter_sent_at')
          .eq('status', 'active');
        if (missErr) {
          // Colonne absente (migration last-newsletter non exécutée)
          return res.status(400).json({ error: 'Migration last-newsletter requise (colonne last_newsletter_sent_at absente)' });
        }
        const sentAt = new Date(lastDraft.sent_at);
        const targets = (missing || [])
          .filter(c => !c.last_newsletter_sent_at || new Date(c.last_newsletter_sent_at) < sentAt)
          .map(c => c.email)
          .filter(Boolean);

        if (body.dry_run) {
          return res.status(200).json({ success: true, subject: finalSubject, sent_at: lastDraft.sent_at, targets: targets.length, emails: targets });
        }
        if (targets.length === 0) {
          return res.status(200).json({ success: true, sent: 0, message: 'Tous les inscrits actifs ont déjà reçu cette newsletter' });
        }

        // Même canal marketing que la diffusion ciblée, avec le même repli transactionnel.
        let resendFallbackReason = null;
        if (await isFeatureEnabled(supabase, 'newsletter_campagne_ciblee')) {
          const campaign = await nlSendTargetedCampaign({
            BREVO_API_KEY, emails: targets, subject: finalSubject, html,
            type: lastDraft.type, deadline: Date.now() + 15000
          });
          if (campaign.ok) {
            await supabase
              .from('newsletter_contacts')
              .update({ last_newsletter_sent_at: new Date().toISOString(), last_newsletter_subject: finalSubject })
              .in('email', targets);
            await logNewsletterSends(supabase, {
              emails: targets, subject: finalSubject, draftId: lastDraft.id,
              ordre: Number(lastDraft.extra?.ordre) || null, canal: lastDraft.extra?.canal || null
            });
            return res.status(200).json({
              success: true, channel: 'campagne', campaignId: campaign.campaignId,
              subject: finalSubject, sent: targets.length, failed: 0, failedEmails: [],
              message: `Campagne envoyée à ${campaign.subscribers} contact(s) sur ${targets.length} ciblé(s).`
            });
          }
          if (!campaign.sentNothing) {
            return res.status(502).json({
              error: `La campagne a été créée dans Brevo mais son envoi n'a pas démarré (${campaign.error}). `
                + `Aucun repli automatique n'est tenté pour ne pas risquer un double envoi : `
                + `retrouve la campagne dans Brevo → Campagnes et lance-la à la main.`
            });
          }
          resendFallbackReason = `${campaign.stage} : ${campaign.error}`;
          console.warn('[newsletter] resend-last : repli transactionnel —', resendFallbackReason);
        }

        let sent = 0;
        const sentEmails = [];
        const failedEmails = [];
        const BATCH = 10;
        for (let i = 0; i < targets.length; i += BATCH) {
          const batch = targets.slice(i, i + BATCH);
          const results = await Promise.all(batch.map(email => fetch('https://api.brevo.com/v3/smtp/email', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'api-key': BREVO_API_KEY },
            body: JSON.stringify({
              sender: { name: 'Oradia', email: 'contact@oradia.fr' },
              to: [{ email }],
              replyTo: { name: "Rudy d'Oradia", email: 'contact@oradia.fr' },
              subject: finalSubject,
              htmlContent: html.replace('{unsubscribe}', buildUnsubUrl(email)),
              textContent: text.replace('{unsubscribe}', buildUnsubUrl(email)),
              headers: nlBulkHeaders(email)
            })
          })));
          results.forEach((r, idx) => {
            if (r.ok) { sent++; sentEmails.push(batch[idx]); }
            else failedEmails.push(batch[idx]);
          });
        }

        if (sentEmails.length > 0) {
          await supabase
            .from('newsletter_contacts')
            .update({ last_newsletter_sent_at: new Date().toISOString(), last_newsletter_subject: finalSubject })
            .in('email', sentEmails);
          await logNewsletterSends(supabase, {
            emails: sentEmails, subject: finalSubject, draftId: lastDraft.id,
            ordre: Number(lastDraft.extra?.ordre) || null, canal: lastDraft.extra?.canal || null
          });
        }

        return res.status(200).json({ success: true, channel: 'transactionnel', fallbackReason: resendFallbackReason, subject: finalSubject, sent, failed: failedEmails.length, failedEmails });
      }

      if (action === 'send') {
        const { draft_id, test_email, subject, target_tags, exclude_already_sent } = body;
        if (!draft_id) return res.status(400).json({ error: 'draft_id requis' });

        const { data: draft, error: draftErr } = await supabase
          .from('newsletter_drafts')
          .select('*')
          .eq('id', draft_id)
          .maybeSingle();
        if (draftErr) throw draftErr;
        if (!draft) return res.status(404).json({ error: 'Brouillon introuvable' });

        const finalSubject = (subject && subject.trim()) || draft.subject || 'Oradia';
        const html = buildCommunicationEmailHtml({ ...draft, subject: finalSubject });
        const text = nlEmailPlainText(html);

        const BREVO_API_KEY = process.env.BREVO_API_KEY;
        if (!BREVO_API_KEY) return res.status(500).json({ error: 'BREVO_API_KEY non configurée' });

        if (test_email) {
          const r = await fetch('https://api.brevo.com/v3/smtp/email', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'api-key': BREVO_API_KEY },
            body: JSON.stringify({
              sender: { name: 'Oradia', email: 'contact@oradia.fr' },
              to: [{ email: test_email }],
              replyTo: { name: "Rudy d'Oradia", email: 'contact@oradia.fr' },
              subject: '[TEST] ' + finalSubject,
              htmlContent: html.replace('{unsubscribe}', 'https://oradia.fr'),
              textContent: text.replace('{unsubscribe}', 'https://oradia.fr')
            })
          });
          if (!r.ok) {
            return res.status(502).json({ error: await brevoErrorMessage(r, "Erreur lors de l'envoi du test") });
          }
          return res.status(200).json({ success: true });
        }

        // Diffusion ciblée : aux contacts portant une (ou plusieurs) catégorie(s), les catégories
        // restant gérées uniquement dans le dashboard. exclude_already_sent emprunte le même
        // chemin (même sans catégorie) pour permettre le suivi par contact.
        if ((Array.isArray(target_tags) && target_tags.length > 0) || exclude_already_sent) {
          let contactsQuery = supabase.from('newsletter_contacts').select('email').eq('status', 'active');
          if (Array.isArray(target_tags) && target_tags.length > 0) contactsQuery = contactsQuery.overlaps('tags', target_tags);
          if (exclude_already_sent) contactsQuery = contactsQuery.is('precommande_launch_sent_at', null);
          const { data: contacts, error: contactsErr } = await contactsQuery;
          if (contactsErr) throw contactsErr;

          const emails = [...new Set((contacts || []).map(c => c.email).filter(Boolean))];
          if (emails.length === 0) {
            return res.status(400).json({ error: exclude_already_sent ? 'Tous les contacts actifs ont déjà reçu cet email.' : 'Aucun contact actif ne correspond à cette/ces catégorie(s)' });
          }

          // Canal marketing d'abord : une campagne Brevo, comme pour la diffusion à la liste
          // complète. Le drapeau `newsletter_campagne_ciblee` permet de revenir à l'ancien
          // canal depuis Supabase sans redéploiement (drapeau absent = campagne active).
          let fallbackReason = null;
          if (await isFeatureEnabled(supabase, 'newsletter_campagne_ciblee')) {
            const campaign = await nlSendTargetedCampaign({
              BREVO_API_KEY,
              emails,
              subject: finalSubject,
              html,
              type: draft.type,
              deadline: Date.now() + 15000
            });

            if (campaign.ok) {
              await nlMarkSent(supabase, {
                emails, subject: finalSubject, draftId: draft_id,
                excludeAlreadySent: exclude_already_sent, sent: emails.length,
                ordre: Number(draft.extra?.ordre) || null, canal: draft.extra?.canal || null
              });
              if (draft.type === 'promo') {
                await scheduleAutoSocialPost(supabase, { subject: finalSubject, textContent: text, imageUrl: getNewsletterLeadImageUrl(draft) });
              }
              return res.status(200).json({
                success: true,
                channel: 'campagne',
                campaignId: campaign.campaignId,
                recipients: emails.length,
                sent: emails.length,
                failed: 0,
                failedEmails: [],
                // Écart normal : un contact désinscrit ou blacklisté côté Brevo est ciblé
                // par la requête Supabase mais exclu de la liste — donc de l'envoi.
                message: `Campagne envoyée à ${campaign.subscribers} contact(s) sur ${emails.length} ciblé(s).`
              });
            }

            if (!campaign.sentNothing) {
              return res.status(502).json({
                error: `La campagne a été créée dans Brevo mais son envoi n'a pas démarré (${campaign.error}). `
                  + `Aucun repli automatique n'est tenté pour ne pas risquer un double envoi : `
                  + `retrouve la campagne dans Brevo → Campagnes et lance-la à la main.`
              });
            }

            // Rien n'est parti : on reprend l'envoi transactionnel, à l'identique d'avant.
            fallbackReason = `${campaign.stage} : ${campaign.error}`;
            console.warn('[newsletter] campagne ciblée impossible, repli transactionnel —', fallbackReason);
          }

          // Repli : envoi individuel par lots (un email par destinataire, pas de diffusion
          // groupée visible) pour rester dans le temps d'exécution de la fonction serverless.
          // On continue même en cas d'échecs isolés, mais on s'arrête si Brevo
          // signale un quota dépassé (402, plan gratuit = 300 emails/jour).
          const BATCH_SIZE = 10;
          let sent = 0;
          const sentEmails = [];
          const failedEmails = [];
          let quotaExceeded = false;

          for (let i = 0; i < emails.length; i += BATCH_SIZE) {
            if (quotaExceeded) {
              // Quota Brevo dépassé : le reste du lot n'a pas été envoyé, à relancer demain.
              failedEmails.push(...emails.slice(i));
              break;
            }

            const batch = emails.slice(i, i + BATCH_SIZE);
            const results = await Promise.all(batch.map(email => fetch('https://api.brevo.com/v3/smtp/email', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json', 'api-key': BREVO_API_KEY },
              body: JSON.stringify({
                sender: { name: 'Oradia', email: 'contact@oradia.fr' },
                to: [{ email }],
                replyTo: { name: "Rudy d'Oradia", email: 'contact@oradia.fr' },
                subject: finalSubject,
                htmlContent: html.replace('{unsubscribe}', buildUnsubUrl(email)),
                textContent: text.replace('{unsubscribe}', buildUnsubUrl(email)),
                headers: nlBulkHeaders(email)
              })
            })));

            results.forEach((r, idx) => {
              if (r.ok) {
                sent++;
                sentEmails.push(batch[idx]);
              } else {
                failedEmails.push(batch[idx]);
                if (r.status === 402) quotaExceeded = true;
              }
            });
          }

          const failed = failedEmails.length;

          await nlMarkSent(supabase, {
            emails: sentEmails, subject: finalSubject, draftId: draft_id,
            excludeAlreadySent: exclude_already_sent, sent, failedEmails,
            ordre: Number(draft.extra?.ordre) || null, canal: draft.extra?.canal || null
          });

          if (draft.type === 'promo' && sentEmails.length > 0) {
            await scheduleAutoSocialPost(supabase, { subject: finalSubject, textContent: text, imageUrl: getNewsletterLeadImageUrl(draft) });
          }

          return res.status(200).json({
            success: true,
            channel: 'transactionnel',
            fallbackReason,
            recipients: emails.length,
            sent,
            failed,
            failedEmails,
            quotaExceeded
          });
        }

        // Diffusion réelle : campagne Brevo vers la liste newsletter (ID 5)
        const campRes = await fetch('https://api.brevo.com/v3/emailCampaigns', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'api-key': BREVO_API_KEY },
          body: JSON.stringify({
            name: `${draft.type === 'promo' ? 'Promo' : 'Newsletter'} — ${finalSubject} — ${new Date().toISOString()}`,
            subject: finalSubject,
            sender: { name: 'Oradia', email: 'contact@oradia.fr' },
            // Campagne (un seul HTML pour toute la liste) : on ne peut pas injecter
            // un token par destinataire, donc on utilise la variable native Brevo
            // {{ unsubscribe }} — le désabonnement remonte ensuite via le webhook Brevo.
            htmlContent: html.replace('{unsubscribe}', '{{ unsubscribe }}'),
            recipients: { listIds: [5] }
          })
        });
        if (!campRes.ok) {
          return res.status(502).json({ error: await brevoErrorMessage(campRes, "Erreur lors de la création de la campagne") });
        }
        const camp = await campRes.json();

        const sendRes = await fetch(`https://api.brevo.com/v3/emailCampaigns/${camp.id}/sendNow`, {
          method: 'POST',
          headers: { 'api-key': BREVO_API_KEY }
        });
        if (!sendRes.ok) {
          return res.status(502).json({ error: await brevoErrorMessage(sendRes, "Erreur lors du lancement de l'envoi") });
        }

        // Tracer la dernière newsletter par contact : la campagne part vers la liste Brevo 5,
        // donc tous les contacts actifs synchronisés sont réputés destinataires.
        // (Colonne optionnelle — ignoré si la migration last-newsletter n'est pas exécutée.)
        try {
          const { data: notified } = await supabase
            .from('newsletter_contacts')
            .update({ last_newsletter_sent_at: new Date().toISOString(), last_newsletter_subject: finalSubject })
            .eq('status', 'active')
            .eq('brevo_synced', true)
            .select('email');
          await logNewsletterSends(supabase, {
            emails: (notified || []).map(c => c.email),
            subject: finalSubject, draftId: draft_id,
            ordre: Number(draft.extra?.ordre) || null, canal: draft.extra?.canal || null
          });
        } catch (_) {}

        await supabase
          .from('newsletter_drafts')
          .update({ statut: 'envoyé', sent_at: new Date().toISOString(), subject: finalSubject, recipients_count: sent })
          .eq('id', draft_id);

        if (draft.type === 'promo') {
          await scheduleAutoSocialPost(supabase, { subject: finalSubject, textContent: text, imageUrl: getNewsletterLeadImageUrl(draft) });
        }

        return res.status(200).json({ success: true });
      }

      return res.status(400).json({ error: 'Action invalide' });
    }

    return res.status(405).json({ error: 'Method not allowed' });
  } catch (error) {
    console.error('Newsletter error:', error);
    return res.status(error.statusCode || 500).json({ error: error.message });
  }
}

// ── NEWSLETTER IMAGES ───────────────────────────────────────────────────
// Images "produit" : visuels Oradia déjà disponibles sur le site, réutilisables dans les communications
const NL_PRODUIT_IMAGES = [
  { file: 'Coffret.webp', name: 'Coffret Oradia' },
  { file: 'plateau.webp', name: 'Plateau du Tore' },
  { file: 'apercu-hd.webp', name: "Aperçu de l'oracle" },
  { file: 'oradia-hero-4k.webp', name: 'Visuel Oradia' },
  { file: 'coin-oradia.webp', name: 'Détail Oradia' }
];

// Images "Ma bibliothèque" : liste statique (mise à jour manuellement si de nouvelles images
// sont ajoutées dans images/newsletter/ambiance/). Volontairement codée en dur — un fs.readdir
// sur ce dossier ferait inclure tout le dossier /images (350+ Mo) dans la fonction serverless
// et dépasserait la limite de taille Vercel.
const NL_AMBIANCE_IMAGES = [
  { file: 'unsplash_hrerggbegny_accueillir_la_vuln_rabilit_.webp', name: 'Accueillir la vulnérabilité 1' },
  { file: 'unsplash_mgf7vfrbrei_accueillir_la_vuln_rabilit_.webp', name: 'Accueillir la vulnérabilité 2' }
];

// Petit dictionnaire FR → EN pour améliorer la pertinence des recherches Unsplash
// (l'API Unsplash répond beaucoup mieux à des mots-clés anglais).
const NL_FR_EN_DICT = {
  'lâcher-prise': 'letting go', 'lacher-prise': 'letting go', 'lâcher prise': 'letting go',
  'gratitude': 'gratitude', 'printemps': 'spring', 'été': 'summer', 'automne': 'autumn', 'hiver': 'winter',
  'lumière': 'light', 'lumiere': 'light', 'ombre': 'shadow', 'silence': 'silence', 'calme': 'calm',
  'océan': 'ocean', 'ocean': 'ocean', 'mer': 'sea', 'montagne': 'mountain', 'forêt': 'forest', 'foret': 'forest',
  'rivière': 'river', 'riviere': 'river', 'ciel': 'sky', 'étoiles': 'stars', 'etoiles': 'stars',
  'étoile': 'star', 'etoile': 'star', 'lune': 'moon', 'soleil': 'sun', 'racines': 'roots', 'racine': 'root',
  'ancrage': 'grounding', 'transformation': 'transformation', 'renaissance': 'rebirth',
  'intuition': 'intuition', 'sérénité': 'serenity', 'serenite': 'serenity', 'paix': 'peace',
  'amour': 'love', 'compassion': 'compassion', 'vulnérabilité': 'vulnerability', 'vulnerabilite': 'vulnerability',
  'courage': 'courage', 'confiance': 'trust', 'doute': 'doubt', 'peur': 'fear', 'joie': 'joy',
  'tristesse': 'sadness', 'colère': 'anger', 'colere': 'anger', 'patience': 'patience',
  'présence': 'presence', 'presence': 'presence', 'méditation': 'meditation', 'meditation': 'meditation',
  'respiration': 'breathing', 'équilibre': 'balance', 'equilibre': 'balance', 'mouvement': 'movement',
  'eau': 'water', 'terre': 'earth', 'feu': 'fire', 'air': 'air', 'vent': 'wind', 'pluie': 'rain',
  'nuit': 'night', 'jour': 'day', 'aube': 'dawn', 'crépuscule': 'dusk', 'crepuscule': 'dusk',
  'chemin': 'path', 'voyage': 'journey', 'porte': 'door', 'seuil': 'threshold', 'graine': 'seed',
  'fleur': 'flower', 'fleurs': 'flowers', 'arbre': 'tree', 'arbres': 'trees', 'feuille': 'leaf',
  'feuilles': 'leaves', 'vague': 'wave', 'vagues': 'waves', 'marée': 'tide', 'maree': 'tide',
  'brume': 'mist', 'neige': 'snow', 'glace': 'ice', 'sable': 'sand', 'désert': 'desert', 'desert': 'desert',
  'jardin': 'garden', 'nid': 'nest', 'cocon': 'cocoon', 'papillon': 'butterfly', 'oiseau': 'bird',
  'plume': 'feather', 'miroir': 'mirror', 'cercle': 'circle', 'spirale': 'spiral', 'cristal': 'crystal',
  'pierre': 'stone', 'pierres': 'stones', 'bois': 'wood', 'sentier': 'trail', 'horizon': 'horizon',
  'aurore': 'sunrise', 'coucher de soleil': 'sunset', 'nature': 'nature', 'guérison': 'healing',
  'guerison': 'healing', 'éveil': 'awakening', 'eveil': 'awakening', 'introspection': 'introspection',
  'simplicité': 'simplicity', 'simplicite': 'simplicity', 'douceur': 'softness', 'liberté': 'freedom',
  'liberte': 'freedom', 'espoir': 'hope', 'changement': 'change', 'cycle': 'cycle', 'saisons': 'seasons'
};

// Traduit grossièrement une intention/énergie en mots-clés anglais pour Unsplash.
// Garde les mots non reconnus tels quels (souvent des noms propres ou déjà en anglais).
function nlTranslateForUnsplash(text) {
  if (!text) return '';
  const normalized = text.toLowerCase()
    .replace(/[.,;:!?«»"']/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  // Essai sur les expressions à plusieurs mots d'abord
  let remaining = normalized;
  const found = [];
  for (const [fr, en] of Object.entries(NL_FR_EN_DICT)) {
    if (fr.includes(' ') || fr.includes('-')) {
      if (remaining.includes(fr)) {
        found.push(en);
        remaining = remaining.replace(fr, ' ');
      }
    }
  }

  for (const word of remaining.split(' ')) {
    if (!word) continue;
    if (NL_FR_EN_DICT[word]) found.push(NL_FR_EN_DICT[word]);
  }

  return found.length ? found.slice(0, 4).join(' ') : 'nature calm minimal';
}

// Génère les textes Facebook + Instagram adaptés à partir d'un sujet et d'un
// contenu source, via Claude. Fonction partagée entre le bouton "Publier sur
// les réseaux" du dashboard (handlePublishSocial) et la génération automatique
// du tirage hebdomadaire (runWeeklyTirageCron) — un seul prompt, jamais deux
// versions qui pourraient diverger avec le temps (même principe que la règle
// "un template email = une seule fonction", CLAUDE.md).
async function generateSocialTexts({ subject, textContent }) {
  const ANTHROPIC_API_KEY = process.env.ANTHROPIC_API_KEY;
  let facebook_text = '';
  let instagram_text = '';
  let linkedin_text = '';

  if (ANTHROPIC_API_KEY) {
    const prompt = `Tu es expert en communication digitale pour Oradia, un oracle de développement personnel basé sur le Tore.

Newsletter à adapter :
Sujet : ${subject}
Contenu : ${textContent.substring(0, 1500)}

Génère trois publications séparées :

1. FACEBOOK (300-400 mots, ton inspirant et profond, peut contenir des paragraphes, emoji discrets, appel à l'action vers le site)
2. INSTAGRAM (150-200 mots max, percutant, 5-8 hashtags pertinents en fin de texte, emojis bienvenus)
3. LINKEDIN (200-300 mots, ton sobre et professionnel, à la première personne du créateur d'Oradia, sans emoji ou avec un usage très discret, centré sur l'introspection et la clarté plutôt que sur des affirmations ésotériques ou des promesses de résultats. Termine par la mention "oradia.fr" en texte simple, PAS en première ligne, puis par 3 à 5 hashtags professionnels pertinents dans le registre du post, par exemple #DéveloppementPersonnel #Neurosciences #GestionDuTemps — jamais les hashtags plus grand public utilisés pour Instagram)

Contrainte impérative de format : les textes FACEBOOK et INSTAGRAM doivent COMMENCER par le lien "oradia.fr" sur sa propre ligne (avant même la première phrase), pour que le site soit immédiatement visible sans avoir à lire tout le post. Le texte LINKEDIN, lui, ne doit JAMAIS commencer par ce lien : ouvrir un post LinkedIn sur une URL brute casse l'accroche et n'est pas dans les codes de la plateforme — voir sa consigne spécifique ci-dessus.

Avant de répondre, relis chacun des trois textes : vérifie qu'aucun mot n'est tronqué ou mal orthographié (ex. "fabric" au lieu de "fabriqué"), et corrige silencieusement toute coquille avant de produire le JSON final.

Réponds UNIQUEMENT en JSON valide avec cette structure :
{"facebook":"texte facebook","instagram":"texte instagram","linkedin":"texte linkedin"}

Contraintes : pas de tiret long (—), langage bienveillant et spirituel, ne jamais promettre de résultats garantis.`;

    try {
      const aiRes = await fetch('https://api.anthropic.com/v1/messages', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-api-key': ANTHROPIC_API_KEY, 'anthropic-version': '2023-06-01' },
        // max_tokens relevé de 1400 à 2200 : les 3 textes combinés (~900 mots en
        // français, plus coûteux en tokens que l'anglais) approchaient l'ancienne
        // limite, ce qui poussait le modèle à se précipiter en fin de génération
        // et provoquait des mots tronqués (ex. "fabric" au lieu de "fabriqué").
        body: JSON.stringify({ model: 'claude-haiku-4-5', max_tokens: 2200, messages: [{ role: 'user', content: prompt }] })
      });
      if (aiRes.ok) {
        const aiData = await aiRes.json();
        const raw = aiData.content?.[0]?.text || '';
        const jsonMatch = raw.match(/\{[\s\S]*\}/);
        if (jsonMatch) {
          const parsed = JSON.parse(jsonMatch[0]);
          facebook_text = parsed.facebook || '';
          instagram_text = parsed.instagram || '';
          linkedin_text = parsed.linkedin || '';
        }
      }
    } catch (_) {}
  }

  // Fallback si l'IA échoue ou n'est pas configurée
  if (!facebook_text) facebook_text = `oradia.fr\n\n${subject}\n\n${textContent.substring(0, 400)}...`;
  if (!instagram_text) instagram_text = `oradia.fr\n\n${subject}\n\n${textContent.substring(0, 150)}...\n\n#oradia #oracle #developpementpersonnel #tore #conscience`;
  if (!linkedin_text) linkedin_text = `${subject}\n\n${textContent.substring(0, 400)}...\n\noradia.fr`;

  return { facebook_text, instagram_text, linkedin_text };
}

// Retrouve l'image qui s'affiche en premier dans le corps de la newsletter (juste
// sous le titre), pour que la publication automatique sur les réseaux sociaux
// reprenne ce visuel plutôt qu'une image générée par IA ou, en dernier recours,
// le logo générique. Réplique la règle de rendu de buildCommunicationEmailHtml :
// une image positionnée explicitement (img.position, choisi dans l'éditeur du
// dashboard) prime sur l'ordre du tableau ; sinon la première image du tableau
// est la première à s'afficher (répartition automatique entre les paragraphes,
// en partant du début). Cause identifiée le 17/09/2026 : aucun appelant de
// scheduleAutoSocialPost ne passait jamais imageUrl, donc chaque post partait
// soit avec une image générée par IA, soit — quand celle-ci échouait — avec le
// logo, sans lien visuel avec le contenu de la newsletter du jour.
function getNewsletterLeadImageUrl(draft) {
  const images = draft?.images || [];
  if (!images.length) return null;
  const placed = images.filter(img => img.position !== undefined && img.position !== null && img.position >= 0);
  const lead = placed.length > 0
    ? [...placed].sort((a, b) => (a.position ?? 0) - (b.position ?? 0))[0]
    : images[0];
  return lead?.path ? nlAbsUrl(lead.path) : null;
}

// Programme une publication sur les 3 réseaux (Facebook + Instagram + LinkedIn) pour un
// envoi qui n'a pas de bouton "Publier sur les réseaux" cliqué manuellement : le parcours
// d'accueil (mercredi, une fois par semaine pour l'étape la plus avancée envoyée) et les
// newsletters promotionnelles envoyées via action=send (jamais les envois de test).
// Erreur avalée : ne doit jamais faire échouer un envoi d'email déjà réussi.
async function scheduleAutoSocialPost(supabase, { subject, textContent, imageUrl, ordre }) {
  const LOGO_FALLBACK = 'https://oradia.fr/images/logo-hd-v2.webp';
  try {
    const { facebook_text, instagram_text, linkedin_text } = await generateSocialTexts({ subject, textContent });
    const generatedImage = imageUrl ? null : await generateSocialImage({ subject, textContent });
    const resolvedImage = imageUrl || generatedImage || LOGO_FALLBACK;
    const image_url = await ensureSafeSocialImageUrl(resolvedImage);
    const row = {
      subject, facebook_text, instagram_text, linkedin_text, image_url,
      scheduled_at: new Date().toISOString()
    };
    // ordre : uniquement pour les publications auto du parcours (voir
    // runParcoursIndividualCron) — sert à retrouver la dernière étape utilisée pour
    // avancer séquentiellement la semaine suivante. Colonne optionnelle tant que
    // supabase-migration-social-posts-ordre.sql n'a pas été exécutée — retombe sur
    // l'insert sans elle plutôt que de casser la programmation du post.
    let { error } = ordre != null
      ? await supabase.from('social_posts').insert({ ...row, ordre })
      : await supabase.from('social_posts').insert(row);
    if (error && ordre != null && /ordre/i.test(error.message || '')) {
      ({ error } = await supabase.from('social_posts').insert(row));
    }
    if (error) throw error;
    // usedFallbackImage signale un post programmé "en silence" avec le logo générique
    // au lieu d'un visuel généré — jamais une erreur en soi (le post part quand même),
    // mais un signal à ne pas perdre : sans lui, ce genre de dégradation (clé OpenAI
    // manquante/invalide, quota...) ne laisse aucune trace ailleurs que dans les logs
    // Vercel éphémères de generateSocialImage.
    return { success: true, usedFallbackImage: !imageUrl && !generatedImage, linkedinScheduled: !!linkedin_text };
  } catch (e) {
    console.error('[scheduleAutoSocialPost]', e.message);
    return { success: false, error: e.message };
  }
}

async function handlePublishSocial(req, res) {
  try {
    verifyAdminAuth(req);
    if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

    const url = new URL(req.url, `http://${req.headers.host}`);
    const previewOnly = url.searchParams.get('preview') === '1';

    const body = req.body || {};
    const { subject, textContent, scheduleAt, imageUrl } = body;
    if (!subject || !textContent) return res.status(400).json({ error: 'subject et textContent requis' });
    // Réseaux à cibler (cases à cocher du dashboard, les 3 activées par défaut si absentes
    // — ex. appel programmatique existant qui n'envoie pas ce champ).
    const rawNetworks = body.networks || {};
    const networks = {
      facebook: rawNetworks.facebook !== false,
      instagram: rawNetworks.instagram !== false,
      linkedin: rawNetworks.linkedin !== false
    };
    if (!networks.facebook && !networks.instagram && !networks.linkedin) {
      return res.status(400).json({ error: 'Au moins un réseau doit être sélectionné' });
    }

    const MAKE_WEBHOOK_URL = process.env.MAKE_SOCIAL_WEBHOOK_URL;
    if (!previewOnly && !MAKE_WEBHOOK_URL) return res.status(500).json({ error: 'MAKE_SOCIAL_WEBHOOK_URL non configuré' });

    // Si les textes ont déjà été édités côté client, les utiliser directement sans régénérer
    let facebook_text = body.facebook_text || '';
    let instagram_text = body.instagram_text || '';
    let linkedin_text = body.linkedin_text || '';

    if (!facebook_text || !instagram_text || !linkedin_text) {
      const generated = await generateSocialTexts({ subject, textContent });
      facebook_text = facebook_text || generated.facebook_text;
      instagram_text = instagram_text || generated.instagram_text;
      linkedin_text = linkedin_text || generated.linkedin_text;
    }

    const DEFAULT_IMAGE = 'https://oradia.fr/images/logo-hd-v2.webp';
    // Aucune image fournie (ni collée manuellement, ni reprise de la newsletter) : on en
    // génère une automatiquement (voir generateSocialImage) plutôt que de retomber
    // systématiquement sur le logo — c'était l'étape manuelle (génération via ChatGPT,
    // copier-coller de l'URL) que cette fonction remplace.
    let image_url = imageUrl || await generateSocialImage({ subject, textContent }) || DEFAULT_IMAGE;

    // Mode aperçu : retourne le texte sans envoyer à Make.com
    if (previewOnly) {
      return res.status(200).json({ success: true, facebook_text, instagram_text, linkedin_text, image_url, preview: true });
    }

    // Recadrage automatique si le ratio est hors des bornes acceptées par Instagram/Facebook
    // (voir ensureSafeSocialImageUrl) — évite l'erreur Graph API 36003 sans bloquer l'envoi.
    image_url = await ensureSafeSocialImageUrl(image_url);

    // Si une date est choisie, on N'APPELLE PAS Make.com maintenant : Facebook
    // programmerait son post correctement, mais Instagram (qui ne sait pas
    // programmer nativement) publierait tout de suite, désynchronisant les
    // deux réseaux. On enregistre donc la publication et c'est le cron
    // cron-send-scheduled (toutes les 15 min) qui déclenchera les DEUX
    // réseaux ensemble, exactement au moment dû.
    if (scheduleAt) {
      const sbSocial = createClient(
        process.env.SUPABASE_URL || 'https://nxzetkdozynyutlbhxdx.supabase.co',
        process.env.SUPABASE_SERVICE_ROLE_KEY
      );
      const scheduledRow = {
        subject, facebook_text, instagram_text, linkedin_text, image_url, scheduled_at: new Date(scheduleAt).toISOString()
      };
      let { error: insErr } = await sbSocial.from('social_posts').insert({ ...scheduledRow, networks });
      // Colonne optionnelle tant que supabase-migration-social-posts-networks.sql n'a pas
      // été exécutée — retente sans elle plutôt que de casser la programmation.
      if (insErr && /networks/i.test(insErr.message || '')) {
        ({ error: insErr } = await sbSocial.from('social_posts').insert(scheduledRow));
      }
      if (insErr) return res.status(500).json({ error: 'Erreur enregistrement programmation : ' + insErr.message });
      return res.status(200).json({ success: true, facebook_text, instagram_text, linkedin_text, image_url, scheduled: true });
    }

    // Pas de date : publication immédiate, comportement inchangé.
    const payload = {
      subject, facebook_text, instagram_text, linkedin_text, image_url, schedule_at: null, sent_at: new Date().toISOString(),
      networks,
      // À plat, en plus de l'objet networks : un filtre Make.com sur un champ imbriqué
      // demande un mapping supplémentaire, alors qu'un booléen à plat (send_facebook,
      // etc.) se branche directement sur la condition du filtre de chaque module.
      send_facebook: networks.facebook, send_instagram: networks.instagram, send_linkedin: networks.linkedin
    };
    const makeRes = await fetch(MAKE_WEBHOOK_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });

    if (!makeRes.ok) {
      const errText = await makeRes.text();
      return res.status(502).json({ error: 'Make.com webhook error', detail: errText });
    }

    return res.status(200).json({ success: true, facebook_text, instagram_text, linkedin_text, image_url });
  } catch (err) {
    if (err.message === 'Unauthorized') return res.status(401).json({ error: 'Non autorisé' });
    console.error('handlePublishSocial error:', err);
    return res.status(500).json({ error: err.message });
  }
}

async function handleNewsletterImages(req, res) {
  try {
    verifyAdminAuth(req);

    if (req.method === 'GET') {
      return res.status(200).json({ success: true, images: [] });
    }

    if (req.method === 'POST') {
      const body = await new Promise((resolve, reject) => {
        let d = '';
        req.on('data', c => d += c);
        req.on('end', () => { try { resolve(d ? JSON.parse(d) : {}); } catch (e) { reject(e); } });
        req.on('error', reject);
      });

      // Action "save" : utilisée pour les images Unsplash, pas de persistance possible
      // sur Vercel (filesystem en lecture seule) — on renvoie l'URL d'origine telle quelle.
      if (body.action === 'save') {
        return res.status(200).json({ success: false });
      }

      // Action "upload-image" : reçoit une image en base64, la stocke dans Supabase Storage
      if (body.action === 'upload-image') {
        const { filename, contentType, base64 } = body;
        if (!filename || !contentType || !base64) {
          return res.status(400).json({ error: 'filename, contentType et base64 requis' });
        }
        const allowed = ['image/jpeg', 'image/png', 'image/webp', 'image/gif'];
        if (!allowed.includes(contentType)) {
          return res.status(400).json({ error: 'Type de fichier non autorisé (jpeg, png, webp, gif uniquement)' });
        }
        const sb = createClient(
          process.env.SUPABASE_URL || 'https://nxzetkdozynyutlbhxdx.supabase.co',
          process.env.SUPABASE_SERVICE_ROLE_KEY
        );
        const buffer = Buffer.from(base64, 'base64');
        const ext = contentType.split('/')[1].replace('jpeg', 'jpg');
        const safeName = `${Date.now()}_${filename.replace(/[^a-zA-Z0-9._-]/g, '_')}.${ext}`.replace(/\.+/g, '.');
        const { error: upErr } = await sb.storage
          .from('newsletter-uploads')
          .upload(safeName, buffer, { contentType, upsert: false });
        if (upErr) throw new Error(upErr.message);
        const { data: { publicUrl } } = sb.storage.from('newsletter-uploads').getPublicUrl(safeName);
        return res.status(200).json({ success: true, url: publicUrl, name: filename });
      }

      // 1. Images produit (assets statiques du site)
      const produit = NL_PRODUIT_IMAGES
        .map(img => ({ path: `/images/${img.file}`, name: img.name, source: 'local', category: 'produit' }));

      // 2. Ma bibliothèque (images déjà collectées pour les newsletters + illustrations du Tore)
      const ambiance_locale = NL_AMBIANCE_IMAGES
        .map(img => ({ path: `/images/newsletter/ambiance/${img.file}`, name: img.name, source: 'local', category: 'ambiance' }))
        .concat(NL_LIBRARY_IMAGES.map(img => ({ path: img.path, name: img.name, source: 'local', category: img.category || 'bibliotheque' })));

      // 2b. Images importées par l'admin (Supabase Storage bucket "newsletter-uploads")
      try {
        const sbImg = createClient(
          process.env.SUPABASE_URL || 'https://nxzetkdozynyutlbhxdx.supabase.co',
          process.env.SUPABASE_SERVICE_ROLE_KEY
        );
        const { data: uploaded } = await sbImg.storage.from('newsletter-uploads').list('', { limit: 100, sortBy: { column: 'created_at', order: 'desc' } });
        if (uploaded && uploaded.length > 0) {
          uploaded.forEach(file => {
            const { data: { publicUrl } } = sbImg.storage.from('newsletter-uploads').getPublicUrl(file.name);
            ambiance_locale.push({ path: publicUrl, name: file.name.replace(/^\d+_/, '').replace(/\.[^.]+$/, ''), source: 'uploaded', category: 'bibliotheque' });
          });
        }
      } catch(e) { console.error('Erreur listing uploads:', e.message); }

      // 3. Unsplash (uniquement si une clé API est configurée)
      let unsplash = [];
      const UNSPLASH_KEY = process.env.UNSPLASH_ACCESS_KEY;
      if (UNSPLASH_KEY) {
        try {
          const rawQuery = body.theme_keywords || body.intention || 'contemplation';
          const query = nlTranslateForUnsplash(rawQuery);
          const r = await fetch(`https://api.unsplash.com/search/photos?query=${encodeURIComponent(query)}&per_page=6&orientation=landscape&content_filter=high`, {
            headers: { Authorization: `Client-ID ${UNSPLASH_KEY}` }
          });
          if (r.ok) {
            const data = await r.json();
            unsplash = (data.results || []).map(photo => ({
              path: photo.urls.regular,
              thumb: photo.urls.small,
              name: photo.alt_description || 'Photo Unsplash',
              source: 'unsplash',
              category: 'unsplash',
              download_url: photo.links.download_location,
              filename: `unsplash_${photo.id}.jpg`
            }));
          }
        } catch (e) {
          console.error('Erreur Unsplash:', e.message);
        }
      }

      return res.status(200).json({ success: true, produit, ambiance_locale, unsplash });
    }

    return res.status(405).json({ error: 'Method not allowed' });
  } catch (error) {
    console.error('Newsletter images error:', error);
    return res.status(error.statusCode || 500).json({ error: error.message });
  }
}

// ── SYNC BREVO ────────────────────────────────────────────────────────────
async function handleSyncBrevo(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });
  try {
    verifyAdminAuth(req);
    
    const BREVO_API_KEY = process.env.BREVO_API_KEY;
    if (!BREVO_API_KEY) {
      return res.status(500).json({ error: 'Clé Brevo manquante' });
    }

    const supabase = createClient(
      process.env.SUPABASE_URL,
      process.env.SUPABASE_SERVICE_ROLE_KEY
    );

    const { data: contacts, error } = await supabase
      .from('newsletter_contacts')
      .select('id, email, created_at, tags, status')
      .eq('brevo_synced', false)
      .order('created_at', { ascending: false })
      .limit(100);

    if (error) throw error;

    // Sync vers Brevo : seuls les contacts "general" (ou sans tags = anciennes
    // inscriptions) sont ajoutés à la liste 5. Les autres catégories sont
    // marquées synchronisées sans toucher à la liste Brevo.
    let synced = 0;
    let errors = 0;
    for (const contact of contacts) {
      // Un contact désinscrit ne doit JAMAIS être (ré)ajouté à la liste 5 — Brevo refuse
      // d'ailleurs d'assigner une liste à un email blacklisté, ce qui faisait échouer le
      // POST ci-dessous à chaque exécution : brevo_synced restait bloqué à false pour
      // toujours (le compteur "Contacts non sync Brevo" ne redescendait jamais pour ces
      // contacts). Rien à synchroniser ici : on marque juste la ligne à jour.
      if (contact.status === 'unsubscribed') {
        const { error: updateError } = await supabase
          .from('newsletter_contacts')
          .update({ brevo_synced: true, brevo_synced_at: new Date().toISOString() })
          .eq('id', contact.id);
        if (!updateError) synced++; else errors++;
        continue;
      }
      const isGeneral = !contact.tags || contact.tags.length === 0 || contact.tags.includes('general');
      try {
        if (isGeneral) {
          const response = await fetch('https://api.brevo.com/v3/contacts', {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'api-key': BREVO_API_KEY
            },
            body: JSON.stringify({
              email: contact.email,
              listIds: [5],          // List ID 5 = newsletter Oradia (CLAUDE.md)
              updateEnabled: true,   // Met à jour si contact déjà existant dans Brevo
              attributes: { ORADIA_INSCRIPTION: contact.created_at }
            })
          });

          // Si l'envoi réussit (200, 201 ou 409 = déjà existant), mettre à jour brevo_synced
          if (!(response.ok || response.status === 409)) {
            errors++;
            continue;
          }
        }

        const { error: updateError } = await supabase
          .from('newsletter_contacts')
          .update({
            brevo_synced: true,
            brevo_synced_at: new Date().toISOString()
          })
          .eq('id', contact.id);

        if (!updateError) {
          synced++;
        } else {
          errors++;
          console.error('Failed to update brevo_synced for', contact.email, updateError.message);
        }
      } catch (e) {
        errors++;
        console.error('Brevo sync error for', contact.email, e.message);
      }
    }

    return res.status(200).json({
      success: true,
      synced,
      errors,
      already: 0,
      message: `${synced} contacts synchronisés avec Brevo`,
      total: contacts.length
    });
  } catch (error) {
    console.error('Sync Brevo error:', error);
    return res.status(error.statusCode || 500).json({ error: error.message });
  }
}

// ── Sync des désinscriptions : interroge Brevo pour chaque abonné actif ──
// et met à jour Supabase si le contact s'est désabonné ou est blacklisté.
async function handleSyncBrevoUnsubscribes(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'POST requis' });
  try {
    verifyAdminAuth(req);

    const BREVO_API_KEY = process.env.BREVO_API_KEY;
    if (!BREVO_API_KEY) return res.status(500).json({ error: 'Clé Brevo manquante' });

    const supabase = createClient(
      process.env.SUPABASE_URL || 'https://nxzetkdozynyutlbhxdx.supabase.co',
      process.env.SUPABASE_SERVICE_ROLE_KEY
    );

    // Récupère les abonnés actifs (ceux qu'on croit inscrits dans Brevo)
    const { data: subscribers, error } = await supabase
      .from('newsletter_contacts')
      .select('id, email')
      .eq('brevo_synced', true)
      .neq('status', 'unsubscribed')
      .limit(100);

    if (error) throw error;
    if (!subscribers || subscribers.length === 0) {
      return res.status(200).json({ success: true, checked: 0, unsubscribed: 0, message: 'Aucun abonné actif à vérifier' });
    }

    let unsubscribedCount = 0;
    const now = new Date().toISOString();

    for (const contact of subscribers) {
      try {
        const r = await fetch(`https://api.brevo.com/v3/contacts/${encodeURIComponent(contact.email)}`, {
          headers: { 'api-key': BREVO_API_KEY, 'Accept': 'application/json' }
        });
        if (!r.ok) continue; // contact introuvable dans Brevo = on ne touche pas

        const brevoContact = await r.json();
        // emailBlacklisted = true : le contact a cliqué "se désabonner" dans une campagne Brevo
        // listUnsubscribed : liste des listes dont il s'est désabonné (complément)
        const listId = parseInt(process.env.BREVO_WAITLIST_LIST_ID || '5', 10);
        const unsubLists = Array.isArray(brevoContact.listUnsubscribed) ? brevoContact.listUnsubscribed : [];
        const isUnsubscribed = brevoContact.emailBlacklisted === true
          || unsubLists.some(id => String(id) === String(listId));

        if (isUnsubscribed) {
          const updatePayload = { status: 'unsubscribed', brevo_synced: false };
          try { updatePayload.unsubscribed_at = now; } catch (_) {}
          await supabase.from('newsletter_contacts').update(updatePayload).eq('id', contact.id);
          unsubscribedCount++;
        }
      } catch (e) {
        console.warn('[sync-unsubscribes] erreur pour', contact.email, e.message);
      }
    }

    return res.status(200).json({
      success: true,
      checked: subscribers.length,
      unsubscribed: unsubscribedCount,
      message: `${subscribers.length} abonnés vérifiés, ${unsubscribedCount} désabonnement(s) détecté(s)`
    });
  } catch (error) {
    console.error('handleSyncBrevoUnsubscribes error:', error);
    return res.status(error.statusCode || 500).json({ error: error.message });
  }
}

// ── SUBSCRIPTIONS ──────────────────────────────────────────────────────
async function handleSubscriptions(req, res) {
  try {
    verifyAdminAuth(req);

    const supabase = createClient(
      process.env.SUPABASE_URL || 'https://nxzetkdozynyutlbhxdx.supabase.co',
      process.env.SUPABASE_SERVICE_ROLE_KEY
    );

    // GET : liste des abonnements
    if (req.method === 'GET') {
      const { data, error } = await supabase
        .from('tore_subscriptions')
        .select('*')
        .order('created_at', { ascending: false });
      if (error) throw error;
      return res.status(200).json({ success: true, data: data || [] });
    }

    // POST : activer manuellement un abonnement
    if (req.method === 'POST') {
      const body = await new Promise((resolve, reject) => {
        let d = '';
        req.on('data', c => d += c);
        req.on('end', () => { try { resolve(d ? JSON.parse(d) : {}); } catch { resolve({}); } });
        req.on('error', reject);
      });

      const { action, email, full_name } = body;

      if (action === 'activate' && email) {
        const cleanEmail = email.toLowerCase().trim();
        // Cherche une ligne existante avant d'upsert : la contrainte d'unicité Postgres sur
        // email est sensible à la casse, un onConflict direct créerait un doublon si la
        // ligne existante a été enregistrée avec une casse différente.
        const { data: existing } = await supabase
          .from('tore_subscriptions').select('id').ilike('email', cleanEmail).single();
        const payload = {
          email: cleanEmail,
          full_name: full_name || '',
          status: 'active',
          created_at: new Date().toISOString(),
          updated_at: new Date().toISOString()
        };
        const { error } = existing
          ? await supabase.from('tore_subscriptions').update(payload).eq('id', existing.id)
          : await supabase.from('tore_subscriptions').upsert(payload, { onConflict: 'email' });
        if (error) throw error;
        return res.status(200).json({ success: true, message: `Abonnement activé pour ${email}` });
      }

      if (action === 'revoke' && email) {
        const { error } = await supabase
          .from('tore_subscriptions')
          .update({ status: 'revoked', updated_at: new Date().toISOString() })
          .ilike('email', email.toLowerCase().trim());
        if (error) throw error;
        return res.status(200).json({ success: true, message: `Abonnement révoqué pour ${email}` });
      }

      return res.status(400).json({ error: 'Action invalide. Utilisez action: activate|revoke + email' });
    }

    return res.status(405).json({ error: 'Method not allowed' });
  } catch (error) {
    console.error('Subscriptions error:', error);
    return res.status(error.statusCode || 500).json({ error: error.message });
  }
}

// Récupère toutes les lignes d'une requête Supabase/PostgREST, en paginant avec .range().
// PostgREST plafonne les lignes renvoyées par requête (souvent 1000, réglable seulement
// depuis le dashboard du projet) indépendamment de tout .limit() côté client — un
// dépassement silencieux, invisible tant qu'on ne compare pas le total attendu au total
// reçu. queryFactory doit reconstruire une requête fraîche à chaque appel (les builders
// Supabase ne sont pas réutilisables) et INCLURE un .order() explicite : sans tri stable,
// une pagination par pages successives peut sauter ou dupliquer des lignes.
async function sbFetchAllRows(queryFactory, { pageSize = 1000, maxRows = 30000 } = {}) {
  const all = [];
  for (let from = 0; all.length < maxRows; from += pageSize) {
    const { data, error } = await queryFactory().range(from, from + pageSize - 1);
    if (error) throw error;
    const rows = data || [];
    all.push(...rows);
    if (rows.length < pageSize) break; // dernière page atteinte
  }
  return all;
}

// ============ ROUTEUR PRINCIPAL ============
module.exports = async (req, res) => {
  setCORS(res, req);

  if (req.method === 'OPTIONS') {
    return res.status(200).end();
  }

  // Route selon le path
  const fullPath = req.url?.split('?')[0] || '';
  const path = fullPath.replace(/^\/api\/admin/, '') || '/';
  
  // Ajouter req.query depuis l'URL si absent
  const urlParams = new URLSearchParams(req.url?.split('?')[1] || '');
  if (!req.query) req.query = {};
  if (!req.query.action) req.query.action = urlParams.get('action') || '';
  
  try {
    if (path === '/auth' || path === '/auth/') {
      return await handleAuth(req, res);
    }
    
    if (path === '/data' || path === '/data/') {
      return await handleData(req, res);
    }
    
    if (path === '/contacts-export' || path === '/contacts-export/') {
      return await handleContactsExport(req, res);
    }
    
    if (path === '/newsletter' || path === '/newsletter/') {
      return await handleNewsletter(req, res);
    }

    if (path === '/notifications' || path === '/notifications/') {
      return await handleNotifications(req, res);
    }
    
    if (path === '/newsletter-images' || path === '/newsletter-images/') {
      return await handleNewsletterImages(req, res);
    }
    
    if (path === '/sync-brevo' || path === '/sync-brevo/') {
      return await handleSyncBrevo(req, res);
    }

    if (path === '/publish-social' || path === '/publish-social/') {
      return await handlePublishSocial(req, res);
    }

    if (path === '/social-posts' || path === '/social-posts/') {
      verifyAdminAuth(req);
      const sbSocialList = createClient(
        process.env.SUPABASE_URL || 'https://nxzetkdozynyutlbhxdx.supabase.co',
        process.env.SUPABASE_SERVICE_ROLE_KEY
      );
      if (req.method === 'GET') {
        const { data, error } = await sbSocialList.from('social_posts').select('*').order('scheduled_at', { ascending: true });
        if (error) return res.status(200).json({ success: true, posts: [] }); // migration pas encore exécutée
        return res.status(200).json({ success: true, posts: data || [] });
      }
      if (req.method === 'DELETE') {
        const id = urlParams.get('id');
        if (!id) return res.status(400).json({ error: 'id requis' });
        const { error } = await sbSocialList.from('social_posts').delete().eq('id', id).eq('statut', 'programmé');
        if (error) return res.status(500).json({ error: error.message });
        return res.status(200).json({ success: true });
      }
      if (req.method === 'POST') {
        const body = await parseBody(req);
        // Publier immédiatement un post programmé (ex. rattrapage d'un post en retard)
        if (body.action === 'publish-now' && body.id) {
          const { data: post, error: fErr } = await sbSocialList.from('social_posts').select('*').eq('id', body.id).maybeSingle();
          if (fErr) return res.status(500).json({ error: fErr.message });
          if (!post) return res.status(404).json({ error: 'Post introuvable' });
          const MAKE_WEBHOOK_URL = process.env.MAKE_SOCIAL_WEBHOOK_URL;
          if (!MAKE_WEBHOOK_URL) return res.status(400).json({ error: 'MAKE_SOCIAL_WEBHOOK_URL manquant côté serveur' });
          // Même réservation que sendDueSocialPosts : un clic pendant le passage d'un cron
          // (ou un double clic) ne doit jamais publier deux fois.
          const { data: claimed, error: claimError } = await sbSocialList.from('social_posts')
            .update({ statut: 'en_cours' }).eq('id', post.id).eq('statut', 'programmé').select('id');
          if (claimError) return res.status(500).json({ error: claimError.message });
          if (!claimed || claimed.length === 0) return res.status(409).json({ error: 'Ce post est déjà en cours de publication ou publié.' });
          const netw = { facebook: true, instagram: true, linkedin: true, ...(post.networks || {}) };
          try {
            // Même filet JPEG que sendDueSocialPosts (Instagram refuse le WebP).
            if (post.image_url && !/\.jpe?g(\?|$)/i.test(post.image_url)) {
              post.image_url = await ensureSafeSocialImageUrl(post.image_url);
              await sbSocialList.from('social_posts').update({ image_url: post.image_url }).eq('id', post.id);
            }
            const makeRes = await fetch(MAKE_WEBHOOK_URL, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ subject: post.subject, facebook_text: post.facebook_text, instagram_text: post.instagram_text, linkedin_text: post.linkedin_text, image_url: post.image_url, schedule_at: null, sent_at: new Date().toISOString(),
                networks: netw, send_facebook: netw.facebook, send_instagram: netw.instagram, send_linkedin: netw.linkedin })
            });
            if (!makeRes.ok) throw new Error(`Make.com ${makeRes.status}`);
            await sbSocialList.from('social_posts').update({ statut: 'envoyé', sent_at: new Date().toISOString() }).eq('id', post.id);
            return res.status(200).json({ success: true });
          } catch (e) {
            await sbSocialList.from('social_posts').update({ statut: 'échec', error_message: e.message }).eq('id', post.id);
            return res.status(502).json({ error: e.message });
          }
        }
        // Marquer comme publié SANS renvoyer (cas d'un post deja en ligne via Make.com)
        if (body.action === 'mark-published' && body.id) {
          const { error } = await sbSocialList.from('social_posts')
            .update({ statut: 'envoyé', sent_at: new Date().toISOString() }).eq('id', body.id);
          if (error) return res.status(500).json({ error: error.message });
          return res.status(200).json({ success: true });
        }
        // Archiver / desarchiver un post publie
        if (body.action === 'set-archived' && body.id) {
          const { error } = await sbSocialList.from('social_posts')
            .update({ archived: body.archived === true }).eq('id', body.id);
          if (error) {
            if (error.code === '42703') return res.status(400).json({ error: 'Migration archived (social_posts) requise' });
            return res.status(500).json({ error: error.message });
          }
          return res.status(200).json({ success: true });
        }
        return res.status(400).json({ error: 'Action inconnue' });
      }
      return res.status(405).json({ error: 'Method not allowed' });
    }

    if (path === '/sync-brevo-unsubscribes' || path === '/sync-brevo-unsubscribes/') {
      return await handleSyncBrevoUnsubscribes(req, res);
    }

    // ── Statistiques des campagnes newsletter (Brevo) + analyse IA ──
    if (path === '/newsletter-stats' || path === '/newsletter-stats/') {
      verifyAdminAuth(req);
      const BREVO_API_KEY = process.env.BREVO_API_KEY;
      if (!BREVO_API_KEY) return res.status(500).json({ error: 'BREVO_API_KEY non configurée' });

      // Récupérer les 20 dernières campagnes envoyées avec leurs statistiques.
      // IMPORTANT : depuis une évolution de l'API Brevo, les statistiques ne sont
      // PLUS incluses par défaut — il faut explicitement demander statistics=globalStats,
      // sinon chaque campagne revient avec 0 délivré / 0% partout (bug corrigé ici).
      let campRes = await fetch('https://api.brevo.com/v3/emailCampaigns?status=sent&limit=20&sort=desc&statistics=globalStats', {
        headers: { 'api-key': BREVO_API_KEY }
      });
      if (!campRes.ok) {
        // Repli : on retire limit/sort (source d'anciennes 503 transitoires) mais on
        // GARDE statistics=globalStats, sans quoi les chiffres resteraient à zéro.
        campRes = await fetch('https://api.brevo.com/v3/emailCampaigns?status=sent&statistics=globalStats', {
          headers: { 'api-key': BREVO_API_KEY }
        });
      }
      if (!campRes.ok) return res.status(502).json({ error: `Brevo ${campRes.status}` });
      const campData = await campRes.json();
      const campaigns = (campData.campaigns || []).map(c => {
        const g = c.statistics?.globalStats || (Array.isArray(c.statistics?.campaignStats) ? c.statistics.campaignStats[0] : null) || {};
        const delivered = g.delivered || 0;
        return {
          id: c.id,
          name: c.name,
          subject: c.subject,
          sentDate: c.sentDate,
          delivered,
          uniqueViews: g.uniqueViews || 0,
          uniqueClicks: g.uniqueClicks || 0,
          unsubscriptions: g.unsubscriptions || 0,
          softBounces: g.softBounces || 0,
          hardBounces: g.hardBounces || 0,
          openRate: delivered ? Math.round((g.uniqueViews || 0) / delivered * 1000) / 10 : 0,
          clickRate: delivered ? Math.round((g.uniqueClicks || 0) / delivered * 1000) / 10 : 0
        };
      });

      // action=analyze : envoyer les stats à Claude pour des pistes d'amélioration
      if (urlParams.get('action') === 'analyze' && req.method === 'POST') {
        const ANTHROPIC_API_KEY = process.env.ANTHROPIC_API_KEY;
        if (!ANTHROPIC_API_KEY) return res.status(500).json({ error: 'ANTHROPIC_API_KEY non configurée' });
        const statsText = campaigns.map(c =>
          `- "${c.subject}" (${(c.sentDate || '').slice(0, 10)}) : ${c.delivered} délivrés, ${c.openRate}% ouverture, ${c.clickRate}% clic, ${c.unsubscriptions} désinscriptions`
        ).join('\n');
        const aiRes = await fetch('https://api.anthropic.com/v1/messages', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-api-key': ANTHROPIC_API_KEY, 'anthropic-version': '2023-06-01' },
          body: JSON.stringify({
            model: 'claude-haiku-4-5',
            max_tokens: 1200,
            messages: [{
              role: 'user',
              content: `Tu es consultant email marketing pour Oradia, un oracle de développement personnel (audience francophone, univers spirituel bienveillant, newsletter hebdomadaire, liste modeste en croissance).

Voici les statistiques réelles des dernières campagnes newsletter (référence marché : ~35-40% d'ouverture, ~2-4% de clic pour ce type de niche) :
${statsText}

Analyse ces chiffres et donne :
1. Un constat honnête en 2-3 phrases (tendances, points forts, points faibles)
2. Les 3 pistes d'amélioration les plus impactantes, concrètes et actionnables (objets d'email, moment d'envoi, contenu, segmentation...)
Réponds en français, sans tiret long, format markdown compact.`
            }]
          })
        });
        if (!aiRes.ok) return res.status(502).json({ error: `Anthropic ${aiRes.status}` });
        const aiData = await aiRes.json();
        return res.status(200).json({ success: true, analysis: aiData.content?.[0]?.text || '', campaigns });
      }

      return res.status(200).json({ success: true, campaigns });
    }

    // ── Registre de fonctionnalités : lister / activer / désactiver ──
    // ── Blog : CRUD des articles gérés depuis le dashboard ──
    if (path === '/blog' || path === '/blog/') {
      const sbBlog = createClient(
        process.env.SUPABASE_URL || 'https://nxzetkdozynyutlbhxdx.supabase.co',
        process.env.SUPABASE_SERVICE_ROLE_KEY
      );
      const blogAction = urlParams.get('action') || '';

      // ── Lectures PUBLIQUES (pas d'auth) ──
      if (req.method === 'GET' && blogAction === 'public-list') {
        const { data, error } = await sbBlog.from('blog_articles')
          .select('slug, title, description, cover_image, read_minutes, published_at')
          .eq('published', true).order('published_at', { ascending: false });
        if (error) return res.status(200).json({ success: true, articles: [] });
        res.setHeader('Cache-Control', 'public, max-age=120, s-maxage=120');
        return res.status(200).json({ success: true, articles: data || [] });
      }
      if (req.method === 'GET' && blogAction === 'get' && urlParams.get('slug')) {
        const { data, error } = await sbBlog.from('blog_articles')
          .select('slug, title, description, cover_image, content_html, read_minutes, published_at')
          .eq('slug', urlParams.get('slug')).eq('published', true).maybeSingle();
        if (error || !data) return res.status(404).json({ error: 'Article introuvable' });
        res.setHeader('Cache-Control', 'public, max-age=120, s-maxage=120');
        return res.status(200).json({ success: true, article: data });
      }

      // ── Le reste exige l'authentification admin ──
      verifyAdminAuth(req);

      if (req.method === 'GET' && blogAction === 'get-admin' && urlParams.get('id')) {
        const { data, error } = await sbBlog.from('blog_articles').select('*').eq('id', urlParams.get('id')).maybeSingle();
        if (error || !data) return res.status(404).json({ error: 'Article introuvable' });
        return res.status(200).json({ success: true, article: data });
      }
      if (req.method === 'GET') {
        const { data, error } = await sbBlog.from('blog_articles')
          .select('id, slug, title, description, cover_image, read_minutes, published, created_at, updated_at, published_at')
          .order('updated_at', { ascending: false });
        if (error) return res.status(200).json({ success: true, articles: [] });
        return res.status(200).json({ success: true, articles: data || [] });
      }

      if (req.method === 'POST' && blogAction === 'upload-image') {
        const body = await parseBody(req);
        const dataUrl = String(body.image || '');
        const m = dataUrl.match(/^data:(image\/[a-z+]+);base64,(.+)$/i);
        if (!m) return res.status(400).json({ error: 'Image invalide (attendu data URL base64)' });
        const ext = (m[1].split('/')[1] || 'png').replace('jpeg', 'jpg');
        const buffer = Buffer.from(m[2], 'base64');
        if (buffer.length > 5 * 1024 * 1024) return res.status(400).json({ error: 'Image trop lourde (max 5 Mo)' });
        const filename = `article_${Date.now()}.${ext}`;
        const { error: upErr } = await sbBlog.storage.from('blog-images').upload(filename, buffer, { contentType: m[1], upsert: false });
        if (upErr) return res.status(500).json({ error: 'Échec upload : ' + upErr.message });
        const { data: { publicUrl } } = sbBlog.storage.from('blog-images').getPublicUrl(filename);
        return res.status(200).json({ success: true, url: publicUrl });
      }

      if (req.method === 'POST') {
        const body = await parseBody(req);
        const slugify = (s) => String(s || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '')
          .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 80);
        const title = String(body.title || '').trim();
        if (!title) return res.status(400).json({ error: 'Titre requis' });
        const slug = slugify(body.slug || title);
        if (!slug) return res.status(400).json({ error: 'Slug invalide' });
        const now = new Date().toISOString();
        const record = {
          slug, title,
          description: String(body.description || '').trim() || null,
          cover_image: String(body.cover_image || '').trim() || null,
          content_html: String(body.content_html || ''),
          read_minutes: parseInt(body.read_minutes) || 5,
          published: !!body.published,
          updated_at: now
        };
        if (body.published) record.published_at = body.published_at || now;

        if (body.id) {
          const { error } = await sbBlog.from('blog_articles').update(record).eq('id', body.id);
          if (error) return res.status(500).json({ error: error.message });
          return res.status(200).json({ success: true, id: body.id, slug });
        } else {
          record.created_at = now;
          const { data, error } = await sbBlog.from('blog_articles').insert(record).select('id').single();
          if (error) return res.status(500).json({ error: error.message.includes('duplicate') ? 'Un article avec ce slug existe déjà' : error.message });
          return res.status(200).json({ success: true, id: data.id, slug });
        }
      }

      if (req.method === 'DELETE') {
        const id = urlParams.get('id');
        if (!id) return res.status(400).json({ error: 'id requis' });
        const { error } = await sbBlog.from('blog_articles').delete().eq('id', id);
        if (error) return res.status(500).json({ error: error.message });
        return res.status(200).json({ success: true });
      }

      return res.status(405).json({ error: 'Method not allowed' });
    }

    if (path === '/features' || path === '/features/') {
      verifyAdminAuth(req);
      const sbFeat = createClient(
        process.env.SUPABASE_URL || 'https://nxzetkdozynyutlbhxdx.supabase.co',
        process.env.SUPABASE_SERVICE_ROLE_KEY
      );
      if (req.method === 'GET') {
        const { data, error } = await sbFeat.from('feature_flags').select('*').order('category').order('label');
        if (error) return res.status(200).json({ success: true, features: [] }); // migration pas encore exécutée
        // Compteur du mois d'essai offert (QR code du livret), affiché sous son interrupteur.
        let oracleTrial = null;
        try {
          const { countOracleTrials, getOracleTrialSettings } = require('../../lib/oracle-trial.js');
          oracleTrial = { used: await countOracleTrials(sbFeat), max: (await getOracleTrialSettings(sbFeat)).max };
        } catch (e) { /* colonne trial_source absente : pas de compteur */ }
        return res.status(200).json({ success: true, features: data || [], oracleTrial });
      }
      if (req.method === 'POST') {
        const body = await parseBody(req);
        const key = String(body.key || '').trim();
        if (!key || typeof body.enabled !== 'boolean') return res.status(400).json({ error: 'key et enabled (boolean) requis' });
        const { data: updated, error } = await sbFeat.from('feature_flags').update({ enabled: body.enabled, updated_at: new Date().toISOString() }).eq('key', key).select('key');
        if (error) return res.status(500).json({ error: error.message });
        // Sans ce contrôle, une clé absente de la table renvoyait "succès" sans rien changer.
        if (!updated || updated.length === 0) return res.status(404).json({ error: `Fonctionnalité inconnue : ${key}` });
        return res.status(200).json({ success: true });
      }
      return res.status(405).json({ error: 'Method not allowed' });
    }

    // Mois offert via le QR code du livret : statistiques (GET) et réglage du plafond /
    // seuil d'alerte (POST { max, alertPct }) — carte dédiée dans l'onglet Analytique.
    if (path === '/oracle-trial' || path === '/oracle-trial/') {
      verifyAdminAuth(req);
      const sbTrial = createClient(
        process.env.SUPABASE_URL || 'https://nxzetkdozynyutlbhxdx.supabase.co',
        process.env.SUPABASE_SERVICE_ROLE_KEY
      );
      const trialLib = require('../../lib/oracle-trial.js');
      if (req.method === 'GET') {
        try {
          return res.status(200).json({ success: true, ...(await trialLib.getOracleTrialStats(sbTrial)) });
        } catch (e) { return res.status(500).json({ error: e.message }); }
      }
      if (req.method === 'POST') {
        const body = await parseBody(req);
        try {
          const saved = await trialLib.setOracleTrialSettings(sbTrial, body);
          // Le nouveau plafond peut déjà être proche : alerte immédiate le cas échéant.
          await trialLib.checkOracleTrialAlert(sbTrial);
          return res.status(200).json({ success: true, ...saved });
        } catch (e) { return res.status(400).json({ error: e.message }); }
      }
      return res.status(405).json({ error: 'Method not allowed' });
    }

    // Coût de revient par coffret de l'oracle physique (Dashboard > Devis & Coûts > Coût
    // de revient) : hypothèses éditables (GET) et mise à jour (POST), voir lib/oracle-cost.js.
    if (path === '/cost-assumptions' || path === '/cost-assumptions/') {
      verifyAdminAuth(req);
      const sbCost = createClient(
        process.env.SUPABASE_URL || 'https://nxzetkdozynyutlbhxdx.supabase.co',
        process.env.SUPABASE_SERVICE_ROLE_KEY
      );
      const costLib = require('../../lib/oracle-cost.js');
      if (req.method === 'GET') {
        try {
          const assumptions = await costLib.getCostAssumptions(sbCost);
          const shopConfig = require('../../lib/shop-config.js');
          return res.status(200).json({
            success: true,
            assumptions,
            grid: costLib.computeCostGrid(assumptions),
            offers: shopConfig.getPublicCatalog().offers
          });
        } catch (e) { return res.status(500).json({ error: e.message }); }
      }
      if (req.method === 'POST') {
        const body = await parseBody(req);
        try {
          const assumptions = await costLib.setCostAssumptions(sbCost, body);
          return res.status(200).json({
            success: true,
            assumptions,
            grid: costLib.computeCostGrid(assumptions)
          });
        } catch (e) { return res.status(400).json({ error: e.message }); }
      }
      return res.status(405).json({ error: 'Method not allowed' });
    }

    if (path === '/env-status' || path === '/env-status/') {
      verifyAdminAuth(req);
      const VARS = ['SUPABASE_URL','SUPABASE_SERVICE_ROLE_KEY','STRIPE_SECRET_KEY','STRIPE_WEBHOOK_SECRET','BREVO_API_KEY','ANTHROPIC_API_KEY','ADMIN_SESSION_SECRET','ADMIN_EMAIL','ADMIN_PASSWORD_HASH','CRON_SECRET','VERCEL_TOKEN','GITHUB_TOKEN','OPENAI_API_KEY'];
      // VERCEL_GIT_COMMIT_MESSAGE = message du commit déployé (nos noms de version
      // sont toujours en 1ère ligne du message, ex: "tore-v3.6.8-mail-checkin-j3-harmonise").
      // Fournie automatiquement par Vercel, aucune configuration nécessaire.
      const commitMsg = (process.env.VERCEL_GIT_COMMIT_MESSAGE || '').split('\n')[0].trim();
      return res.status(200).json({
        ...Object.fromEntries(VARS.map(k => [k, !!process.env[k]])),
        _deployedVersion: commitMsg || null
      });
    }

    // ── Prototype livret audio : texte → synthèse vocale (OpenAI TTS) ──
    if (path === '/generate-audio' || path === '/generate-audio/') {
      verifyAdminAuth(req);
      if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });
      const sbAudioFlag = createClient(
        process.env.SUPABASE_URL || 'https://nxzetkdozynyutlbhxdx.supabase.co',
        process.env.SUPABASE_SERVICE_ROLE_KEY
      );
      if (!(await isFeatureEnabled(sbAudioFlag, 'audio_livret_prototype'))) {
        return res.status(403).json({ error: 'Fonctionnalité désactivée depuis le registre de fonctionnalités' });
      }
      const OPENAI_API_KEY = process.env.OPENAI_API_KEY;
      if (!OPENAI_API_KEY) return res.status(500).json({ error: 'OPENAI_API_KEY non configurée' });

      const body = await parseBody(req);
      const text = String(body.text || '').trim();
      if (!text) return res.status(400).json({ error: 'text requis' });
      // Limite dure de l'API OpenAI TTS sur le champ "input", pas un quota — un texte plus
      // long est rejeté par OpenAI (400), pas seulement facturé plus cher.
      if (text.length > 4096) return res.status(400).json({ error: `Texte trop long (${text.length} caractères, max 4096 par génération — limite de l'API OpenAI).` });
      // "alloy" — voix neutre par défaut, correcte en français. Personnalisable : passer
      // une autre voix (echo/fable/onyx/nova/shimmer) depuis le dashboard via voice_id.
      const voice = String(body.voice_id || 'alloy').trim();

      const ttsRes = await fetch('https://api.openai.com/v1/audio/speech', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${OPENAI_API_KEY}` },
        body: JSON.stringify({ model: 'tts-1', input: text, voice, response_format: 'mp3' })
      });
      if (!ttsRes.ok) {
        const errText = await ttsRes.text().catch(() => '');
        return res.status(502).json({ error: `Erreur OpenAI (${ttsRes.status}) : ${errText.slice(0, 300)}` });
      }
      const audioBuffer = Buffer.from(await ttsRes.arrayBuffer());

      const sbAudio = createClient(
        process.env.SUPABASE_URL || 'https://nxzetkdozynyutlbhxdx.supabase.co',
        process.env.SUPABASE_SERVICE_ROLE_KEY
      );
      const filename = `audio_${Date.now()}.mp3`;
      const { error: upErr } = await sbAudio.storage
        .from('newsletter-uploads')
        .upload(filename, audioBuffer, { contentType: 'audio/mpeg', upsert: false });
      if (upErr) return res.status(500).json({ error: 'Génération réussie mais échec de l\'hébergement : ' + upErr.message });
      const { data: { publicUrl } } = sbAudio.storage.from('newsletter-uploads').getPublicUrl(filename);

      // Tarif OpenAI TTS (tts-1) : par caractère, pas par token — estimation ajustable.
      const OPENAI_TTS_COST_PER_1M_CHARS_USD = parseFloat(process.env.OPENAI_TTS_COST_PER_1M_CHARS_USD || '15');
      try {
        const { logApiUsage } = require('../../lib/api-usage-tracker.js');
        await logApiUsage({
          apiName: 'openai-audio',
          modelName: 'tts-1',
          costUsd: (text.length / 1000000) * OPENAI_TTS_COST_PER_1M_CHARS_USD,
          status: 'success'
        });
      } catch (_) {}

      return res.status(200).json({ success: true, url: publicUrl, characters_used: text.length });
    }

    if (path === '/unsubscribe' || path === '/unsubscribe/') {
      // action=generate : génère le lien pour un email (admin seulement)
      if (urlParams.get('action') === 'generate') {
        verifyAdminAuth(req);
        const email = (urlParams.get('email') || '').trim().toLowerCase();
        if (!email) return res.status(400).json({ error: 'email requis' });
        return res.status(200).json({ url: buildUnsubUrl(email) });
      }

      // Endpoint PUBLIC — pas d'auth admin requise
      const email = (urlParams.get('email') || '').trim().toLowerCase();
      const token = (urlParams.get('token') || '').trim();
      if (!email || !token) return res.status(400).json({ error: 'Paramètres manquants' });

      // Lien de l'en-tête List-Unsubscribe (RFC 8058) : la désinscription ne doit se
      // produire que sur le POST envoyé par le client mail. Cette URL circule en clair
      // dans les en-têtes ; un antivirus ou un générateur d'aperçu qui la visiterait en
      // GET désinscrirait l'abonné sans qu'il ait rien demandé.
      if (urlParams.get('oneclick') === '1' && req.method !== 'POST') {
        res.setHeader('Content-Type', 'text/html; charset=utf-8');
        return res.status(200).end(`<!DOCTYPE html><html lang="fr"><head><meta charset="utf-8"><meta http-equiv="refresh" content="0;url=${nlEscHtml(buildUnsubUrl(email))}"></head><body><p><a href="${nlEscHtml(buildUnsubUrl(email))}">Confirmer ma désinscription</a></p></body></html>`);
      }
      const expectedToken = generateUnsubToken(email);
      if (token !== expectedToken) return res.status(403).json({ error: 'Lien invalide ou expiré' });
      const sb = createClient(
        process.env.SUPABASE_URL || 'https://nxzetkdozynyutlbhxdx.supabase.co',
        process.env.SUPABASE_SERVICE_ROLE_KEY
      );
      // Match insensible à la casse : les contacts importés de Brevo ou ajoutés
      // manuellement peuvent être stockés avec des majuscules, alors que `email`
      // est normalisé en minuscules. On échappe les jokers SQL (_ et %, qui sont
      // des caractères valides dans une adresse) pour éviter tout sur-appariement.
      const emailPattern = email.replace(/[\\%_]/g, (c) => '\\' + c);
      await sb.from('newsletter_contacts')
        .update({ status: 'unsubscribed', brevo_synced: false, unsubscribed_at: new Date().toISOString() })
        .ilike('email', emailPattern);
      const BREVO_API_KEY = process.env.BREVO_API_KEY;
      if (BREVO_API_KEY) {
        await fetch('https://api.brevo.com/v3/contacts/lists/5/contacts/remove', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'api-key': BREVO_API_KEY },
          body: JSON.stringify({ emails: [email] })
        }).catch(() => {});
      }
      return res.status(200).json({ success: true });
    }

    if (path === '/sync-all' || path === '/sync-all/' || path === '/import-brevo' || path === '/import-brevo/') {
      verifyAdminAuth(req);
      const BREVO_API_KEY = process.env.BREVO_API_KEY;
      if (!BREVO_API_KEY) return res.status(500).json({ error: 'BREVO_API_KEY manquant' });
      const sb = createClient(
        process.env.SUPABASE_URL || 'https://nxzetkdozynyutlbhxdx.supabase.co',
        process.env.SUPABASE_SERVICE_ROLE_KEY
      );

      // ── 1. Brevo → Supabase : récupère tous les contacts liste 5 ──
      let brevoContacts = [];
      let offset = 0;
      const pageSize = 500;
      while (true) {
        const r = await fetch(`https://api.brevo.com/v3/contacts/lists/5/contacts?limit=${pageSize}&offset=${offset}&sort=desc`, {
          headers: { 'api-key': BREVO_API_KEY, 'Accept': 'application/json' }
        });
        if (!r.ok) break;
        const data = await r.json();
        const batch = data.contacts || [];
        brevoContacts = brevoContacts.concat(batch);
        if (batch.length < pageSize) break;
        offset += pageSize;
      }

      const now = new Date().toISOString();
      const brevoEmailSet = new Set(brevoContacts.map(c => (c.email || '').toLowerCase().trim()));

      // Contacts déjà désinscrits localement : la désinscription locale prime, on ne les
      // réactive JAMAIS même s'ils sont encore présents dans la liste Brevo 5.
      const { data: localUnsub } = await sb.from('newsletter_contacts')
        .select('email').eq('status', 'unsubscribed');
      const localUnsubSet = new Set((localUnsub || []).map(c => (c.email || '').toLowerCase().trim()));

      // Upsert dans Supabase — les contacts blacklistés passent en unsubscribed
      let pulled = 0;
      const toReblacklist = [];
      if (brevoContacts.length > 0) {
        const rows = brevoContacts.map(c => {
          const email = (c.email || '').toLowerCase().trim();
          // Désinscrit localement mais pas encore blacklisté côté Brevo → on garde
          // unsubscribed et on planifie un re-blacklist pour aligner Brevo.
          if (localUnsubSet.has(email) && !c.emailBlacklisted) {
            toReblacklist.push(email);
            return { email, status: 'unsubscribed', brevo_synced: false, brevo_synced_at: now, source: 'brevo-sync' };
          }
          // brevo_synced: true dans les deux cas — cette ligne reflète l'état RÉEL et déjà
          // confirmé côté Brevo (contact actif dans la liste 5, ou blacklisté), il n'y a donc
          // plus rien à pousser. Mettre `!c.emailBlacklisted` ici (comme avant) marquait tout
          // contact blacklisté comme "non synchronisé" pour toujours : à chaque exécution
          // silencieuse de /sync-all (à chaque chargement du dashboard), cet upsert écrasait
          // le brevo_synced=true posé par ailleurs et faisait réapparaître le même contact
          // dans le compteur "Contacts non sync Brevo", sans jamais pouvoir redescendre.
          return {
            email,
            status: c.emailBlacklisted ? 'unsubscribed' : 'active',
            brevo_synced: true,
            brevo_synced_at: now,
            source: 'brevo-sync'
          };
        }).filter(r => r.email);
        const { error } = await sb.from('newsletter_contacts')
          .upsert(rows, { onConflict: 'email' });
        if (!error) pulled = rows.length;
      }

      // Aligne Brevo : blackliste + retire de la liste 5 les désinscrits locaux encore actifs côté Brevo
      if (toReblacklist.length > 0) {
        for (const email of toReblacklist) {
          try {
            await fetch(`https://api.brevo.com/v3/contacts/${encodeURIComponent(email)}`, {
              method: 'PUT',
              headers: { 'Content-Type': 'application/json', 'api-key': BREVO_API_KEY },
              body: JSON.stringify({ emailBlacklisted: true })
            });
          } catch (_) {}
        }
        try {
          await fetch('https://api.brevo.com/v3/contacts/lists/5/contacts/remove', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'api-key': BREVO_API_KEY },
            body: JSON.stringify({ emails: toReblacklist })
          });
        } catch (_) {}
      }

      // ── 2. Supabase → Brevo : contacts actifs non encore synchro ──
      const { data: unsynced } = await sb.from('newsletter_contacts')
        .select('email')
        .eq('status', 'active')
        .eq('brevo_synced', false);

      let pushed = 0;
      const toAdd = (unsynced || []).map(c => c.email).filter(e => e && !brevoEmailSet.has(e));
      if (toAdd.length > 0) {
        const r = await fetch('https://api.brevo.com/v3/contacts/lists/5/contacts/add', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'api-key': BREVO_API_KEY },
          body: JSON.stringify({ emails: toAdd })
        }).catch(() => null);
        if (r && (r.ok || r.status === 204)) {
          await sb.from('newsletter_contacts')
            .update({ brevo_synced: true, brevo_synced_at: now })
            .in('email', toAdd);
          pushed = toAdd.length;
        }
      }

      // ── 3. Désinscriptions Brevo → Supabase (contacts blacklistés) ──
      const blacklisted = brevoContacts.filter(c => c.emailBlacklisted).map(c => (c.email || '').toLowerCase().trim()).filter(Boolean);
      let unsubscribed = 0;
      if (blacklisted.length > 0) {
        const { error } = await sb.from('newsletter_contacts')
          .update({ status: 'unsubscribed', brevo_synced: false, unsubscribed_at: now })
          .in('email', blacklisted)
          .neq('status', 'unsubscribed');
        if (!error) unsubscribed = blacklisted.length;
      }

      return res.status(200).json({ success: true, pulled, pushed, unsubscribed });
    }

    if (path === '/subscriptions' || path === '/subscriptions/') {
      return await handleSubscriptions(req, res);
    }

    if (path === '/support-update' || path === '/support-update/') {
      // Marquer message comme lu/archivé/répondu — délégué à handleData avec section=support-update
      if (!req.query) req.query = {};
      req.query.section = 'support-update';
      return await handleData(req, res);
    }

    if (path === '/support-publish' || path === '/support-publish/') {
      // Publier/dépublier un témoignage — délégué à handleData avec section=support-publish
      if (!req.query) req.query = {};
      req.query.section = 'support-publish';
      return await handleData(req, res);
    }

    if (path === '/support-reply' || path === '/support-reply/') {
      // Répondre à un message support via Brevo — délégué à handleData avec section=support-reply
      if (!req.query) req.query = {};
      req.query.section = 'support-reply';
      return await handleData(req, res);
    }

    if (path === '/support-delete' || path === '/support-delete/') {
      // Suppression définitive — délégué à handleData avec section=support-delete
      if (!req.query) req.query = {};
      req.query.section = 'support-delete';
      return await handleData(req, res);
    }

    // ── Témoignages publiés — endpoint PUBLIC, pas d'auth admin (lu par oracle.html) ──
    if (path === '/testimonials' || path === '/testimonials/') {
      if (req.method !== 'GET') return res.status(405).json({ error: 'Method not allowed' });
      const sbPublic = createClient(
        process.env.SUPABASE_URL || 'https://nxzetkdozynyutlbhxdx.supabase.co',
        process.env.SUPABASE_SERVICE_ROLE_KEY
      );
      if (!(await isFeatureEnabled(sbPublic, 'testimonials_public'))) {
        return res.status(200).json({ success: true, testimonials: [] });
      }
      const { data, error } = await sbPublic
        .from('support_messages')
        .select('name, message, publication, published_at')
        .eq('type', 'temoignage')
        .eq('published', true)
        .neq('publication', 'non') // respecte le refus explicite de publication de l'auteur
        .order('published_at', { ascending: false })
        .limit(12);
      if (error) return res.status(500).json({ error: error.message });
      const testimonials = (data || []).map(t => ({
        name: t.publication === 'anonyme' ? null : (t.name || null),
        message: t.message
      }));
      res.setHeader('Cache-Control', 'public, max-age=300, s-maxage=300');
      return res.status(200).json({ success: true, testimonials });
    }

    // ── Étude des synchronicités — statistiques PUBLIQUES anonymisées ──
    // Page etude-synchronicites.html. Ne renvoie QUE des agrégats (aucun texte
    // libre, aucun champ nominatif) — les témoignages restent réservés au
    // dashboard admin, non modérés pour une diffusion publique.
    if (path === '/synchronicity-public' || path === '/synchronicity-public/') {
      if (req.method !== 'GET') return res.status(405).json({ error: 'Method not allowed' });
      const sbSync = createClient(
        process.env.SUPABASE_URL || 'https://nxzetkdozynyutlbhxdx.supabase.co',
        process.env.SUPABASE_SERVICE_ROLE_KEY
      );
      if (!(await isFeatureEnabled(sbSync, 'synchronicity_study_public'))) {
        return res.status(200).json({ success: true, data: { total: 0, avgScore: null, scoreDistrib: [], typeCounts: {}, resonanceCounts: {} } });
      }
      let { data: rows, error: sErr } = await sbSync
        .from('synchronicity_stats')
        .select('score_synchronicites, types_synchronicites, resonance_tirage, qrng_source');
      if (sErr) {
        // Table/colonne absente (migration non exécutée) : renvoyer un jeu vide plutôt qu'une 500
        return res.status(200).json({ success: true, data: { total: 0, avgScore: null, scoreDistrib: [], typeCounts: {}, resonanceCounts: {} } });
      }
      // Validité scientifique : uniquement les tirages 100% quantiques (ANU ou Outshift)
      const anuRows = (rows || []).filter(r => QUANTUM_SOURCES.includes(r.qrng_source));
      const avgScore = anuRows.length > 0
        ? (anuRows.reduce((s, r) => s + (r.score_synchronicites || 0), 0) / anuRows.length).toFixed(1)
        : null;
      const scoreDistrib = Array.from({ length: 10 }, (_, i) => ({
        score: i + 1,
        count: anuRows.filter(r => r.score_synchronicites === i + 1).length
      }));
      const typeCounts = {};
      anuRows.forEach(r => (r.types_synchronicites || []).forEach(t => { typeCounts[t] = (typeCounts[t] || 0) + 1; }));
      const resonanceCounts = { fort: 0, plutot_oui: 0, peu: 0, non: 0 };
      anuRows.forEach(r => { if (r.resonance_tirage && resonanceCounts[r.resonance_tirage] !== undefined) resonanceCounts[r.resonance_tirage]++; });

      // Compteur public de tirages réalisés (preuve sociale). funnel_events compte
      // TOUS les tirages lancés, y compris les visiteurs anonymes. Dégrade en null
      // si la table n'existe pas — le front n'affiche le compteur que s'il est présent.
      let totalTirages = null;
      try {
        const { count } = await sbSync.from('funnel_events').select('*', { count: 'exact', head: true }).eq('event_name', 'tirage_lance');
        if (typeof count === 'number') totalTirages = count;
      } catch (_) {}

      // Résonance immédiate : note 1-10 donnée juste après l'analyse (distincte des
      // synchronicités observées dans les jours suivants). Dégrade en jeu vide si la
      // migration resonance_immediate n'a pas encore été exécutée.
      let resonanceImmediate = { total: 0, avgScore: null, distrib: [] };
      try {
        const { data: resRows, error: resErr } = await sbSync
          .from('resonance_immediate')
          .select('score');
        if (!resErr && Array.isArray(resRows)) {
          const total = resRows.length;
          const avg = total > 0 ? (resRows.reduce((s, r) => s + (r.score || 0), 0) / total).toFixed(1) : null;
          const distrib = Array.from({ length: 10 }, (_, i) => ({
            score: i + 1,
            count: resRows.filter(r => r.score === i + 1).length
          }));
          resonanceImmediate = { total, avgScore: avg, distrib };
        }
      } catch (_) {}

      // Ressenti avant lecture contre analyse : agrégats seulement (aucune ligne individuelle).
      // Le verdict n'est montré qu'à partir de 30 paires, pour ne pas surinterpréter.
      let ressenti = null;
      try {
        const { computeRessentiStats } = require('../../lib/ressenti-stats.js');
        const { data: rRows, error: rErr } = await sbSync
          .from('ressenti_alignement')
          .select('qrng_source, ressenti_tags, analyse_tags, alignement_declare, lecture_choisie, espoir, ressenti_aucun, temoin_tags, temoin_cards')
          .limit(5000);
        if (!rErr && Array.isArray(rRows)) {
          const st = computeRessentiStats(rRows, [], [], QUANTUM_SOURCES, { permutations: 300 });
          const al = st.alignementTous || {};
          ressenti = {
            total: st.totalValides,
            avecDeuxCotes: st.avecDeuxCotes,
            alignement: al.n >= 30 ? { n: al.n, reel: al.reel, hasard: al.hasard, p: al.p } : { n: al.n, reel: null, hasard: null, p: null },
            declare: st.declare,
            ecartTonalite: st.ecartTonalite,
            lecture: st.lecture,
            // Contrôle le plus net : vraies cartes contre cartes témoins, même intention (verdict dès 30 paires).
            temoin: (st.temoin && st.temoin.n >= 30)
              ? { n: st.temoin.n, reel: st.temoin.reel, temoin: st.temoin.temoin, ecart: st.temoin.ecart, p: st.temoin.p }
              : { n: st.temoin ? st.temoin.n : 0, reel: null, temoin: null, ecart: null, p: null }
          };
        }
      } catch (_) {}

      // Pas de cache : la page publique de l'étude doit refléter les données en temps réel.
      res.setHeader('Cache-Control', 'no-store');
      return res.status(200).json({
        success: true,
        totalTirages,
        data: { total: anuRows.length, avgScore, scoreDistrib, typeCounts, resonanceCounts },
        resonanceImmediate,
        ressenti
      });
    }

    // ── Parrainage — endpoints PUBLICS, pas d'auth admin ──
    // action=convert : un filleul vient de compléter son 1er tirage via un lien de parrainage
    // action=claim : le détenteur d'un code vient réclamer les bonus de ses filleuls convertis
    if (path === '/referral' || path === '/referral/') {
      const sbRef = createClient(
        process.env.SUPABASE_URL || 'https://nxzetkdozynyutlbhxdx.supabase.co',
        process.env.SUPABASE_SERVICE_ROLE_KEY
      );
      const refBody = req.method === 'POST' ? await parseBody(req) : {};
      const action = req.method === 'GET' ? urlParams.get('action') : refBody.action;

      if (action === 'convert' && req.method === 'POST') {
        if (!(await isFeatureEnabled(sbRef, 'referral'))) return res.status(200).json({ success: false, reason: 'feature_disabled' });
        const code = String(refBody.code || '').trim().slice(0, 64);
        if (!code) return res.status(400).json({ error: 'code requis' });
        const { error } = await sbRef.from('referral_conversions').insert({ code });
        if (error) return res.status(200).json({ success: false }); // dégrade en silence si migration absente
        return res.status(200).json({ success: true });
      }

      if (action === 'claim' && req.method === 'GET') {
        const code = String(urlParams.get('code') || '').trim().slice(0, 64);
        if (!code) return res.status(400).json({ error: 'code requis' });
        const { data: pending, error } = await sbRef
          .from('referral_conversions')
          .select('id')
          .eq('code', code)
          .is('claimed_at', null)
          .limit(50);
        if (error) return res.status(200).json({ success: true, claimed: 0 });
        if (!pending || pending.length === 0) return res.status(200).json({ success: true, claimed: 0 });
        await sbRef.from('referral_conversions')
          .update({ claimed_at: new Date().toISOString() })
          .in('id', pending.map(p => p.id));
        return res.status(200).json({ success: true, claimed: pending.length });
      }

      return res.status(400).json({ error: 'Action invalide' });
    }

    if (
      path === '/mondial-relay-pickup-points' || path === '/mondial-relay-pickup-points/' ||
      // vercel.json réécrit /api/mondial-relay/pickup-points (route PUBLIQUE utilisée par livraison.html)
      // vers ce fichier — mais req.url conserve le chemin d'origine, qui ne commence pas par /api/admin
      // et n'est donc pas raccourci par le .replace ci-dessus. On le détecte donc explicitement ici.
      fullPath === '/api/mondial-relay/pickup-points' || fullPath === '/api/mondial-relay/pickup-points/'
    ) {
      return await handleMondialRelayPickupPoints(req, res);
    }

    // ── Guidances par visio ──
    if (path === '/guidances' || path === '/guidances/') {
      verifyAdminAuth(req);
      const sb = createClient(
        process.env.SUPABASE_URL || 'https://nxzetkdozynyutlbhxdx.supabase.co',
        process.env.SUPABASE_SERVICE_ROLE_KEY
      );

      if (req.method === 'GET') {
        const page = parseInt(urlParams.get('page') || '1', 10);
        const statusFilter = urlParams.get('status') || '';
        const limit = 20;
        const offset = (page - 1) * limit;
        let query = sb.from('guidances')
          .select('*', { count: 'exact' })
          .order('scheduled_at', { ascending: false })
          .range(offset, offset + limit - 1);
        const idFilter = urlParams.get('id');
        if (idFilter) query = query.eq('id', idFilter);
        if (statusFilter) query = query.eq('status', statusFilter);
        const { data, error, count } = await query;
        if (error) throw error;
        return res.status(200).json({ success: true, data: data || [], total: count || 0, page });
      }

      if (req.method === 'POST') {
        const body = await parseBody(req);
        const { id, status, notes } = body;
        if (!id) return res.status(400).json({ error: 'id requis' });
        const updates = {};
        if (status !== undefined) updates.status = status;
        if (notes !== undefined) updates.notes = notes;
        const { error } = await sb.from('guidances').update(updates).eq('id', id);
        if (error) throw error;
        return res.status(200).json({ success: true });
      }

      return res.status(405).end();
    }

    // ── Tracking de pages vues (route publique, appelée par js/page-tracker.js) ──
    if (path === '/track' || path === '/track/') {
      if (req.method !== 'POST') return res.status(405).end();
      try {
        const body = await parseBody(req);
        const pagePath = String(body.path || '').slice(0, 300);
        const referrer = String(body.referrer || '').slice(0, 500);
        const sessionId = String(body.session_id || '').slice(0, 100);
        const userAgent = String(body.user_agent || '').slice(0, 500);
        const isNewVisitor = body.is_new_visitor === true;
        const isApp = body.is_app === true;
        const utmSource = String(body.utm_source || '').slice(0, 100) || null;
        // Étape nommée du funnel de conversion (facultatif) — voir funnel_events.
        const FUNNEL_EVENTS = ['intention_commencee', 'intention_bloquee', 'intention_saisie','tirage_lance', 'analyse_affichee', 'email_laisse', 'precommande_offre_ajoutee', 'precommande_checkout_lance', 'parrainage_lien_utilise',
          'guidance_cta_clic', 'guidance_formule_clic', 'guidance_consentement', 'guidance_calendrier_affiche', 'guidance_calendrier_erreur', 'guidance_reservation',
          // Contrôle d'intention avant le tirage (lib/intention-check.js) : refus, refus maintenu, panne vue par le
          // serveur, fonction injoignable vue par le navigateur (déclenche l'alerte, voir plus bas).
          'intention_ia_refusee', 'intention_ia_maintenue', 'intention_ia_indisponible', 'intention_ia_injoignable',
          // Même chose avec le motif du refus (lu par la carte « Contrôle de l'intention » de Surveillance).
          'intention_ia_refusee_fermee', 'intention_ia_refusee_prediction', 'intention_ia_refusee_multiple', 'intention_ia_refusee_incomprehensible',
          'intention_ia_maintenue_prediction', 'intention_ia_maintenue_multiple', 'intention_ia_maintenue_incomprehensible'];
        const event = FUNNEL_EVENTS.includes(String(body.event || '')) ? body.event : null;
        if (!sessionId || (!pagePath && !event)) return res.status(204).end();
        // Rejette les requêtes qui ne proviennent pas réellement d'une page oradia.fr. Cet
        // endpoint est public (le tracker JS du site l'appelle sans authentification), donc
        // n'importe quel script peut lui poster un JSON avec un faux champ "referrer" — c'est
        // exactement le "referrer spam" observé dans Analytiques (des sites sans aucun rapport
        // qui apparaissaient comme provenance, alors qu'aucun lien vers oradia.fr n'existe chez
        // eux). Origin/Referer sont fixés par le navigateur lui-même, jamais falsifiables
        // depuis du JS de page : une vraie requête envoyée par js/page-tracker.js depuis
        // oradia.fr en porte toujours au moins un des deux (sendBeacon/fetch same-origin).
        const ALLOWED_TRACK_HOSTS = new Set(['oradia.fr', 'www.oradia.fr', 'oradia-site.vercel.app']);
        const hostFromHeader = (h) => { try { return new URL(h).hostname; } catch (_) { return ''; } };
        const originHost = hostFromHeader(req.headers.origin || '');
        const refererHost = hostFromHeader(req.headers.referer || '');
        if (!ALLOWED_TRACK_HOSTS.has(originHost) && !ALLOWED_TRACK_HOSTS.has(refererHost)) {
          return res.status(204).end();
        }
        // Filtrer les bots connus côté serveur (user-agent)
        const BOT_PATTERN = /bot|crawler|spider|crawling|scraper|headless|phantom|puppeteer|playwright|selenium|webdriver|googlebot|bingbot|slurp|duckduckbot|baiduspider|yandex|sogou|facebot|facebookexternalhit|ia_archiver|semrush|ahrefs|mj12bot|dotbot|petalbot|bytespider|gptbot|ccbot|claudebot|anthropic|amazonbot|applebot|archive\.org|python-requests|python-urllib|go-http|node-fetch|axios|okhttp|curl|wget|libwww|httpclient|scrapy|masscan|zgrab|censys|nuclei|uptimerobot|pingdom|statuscake|newrelic|datadog|site24x7|monitis|lighthouse|pagespeed|gtmetrix|headlesschrome/i;
        // Rejeter aussi les user-agents vides ou trop courts (typique des scripts sans navigateur)
        // et le drapeau headless envoyé par le tracker client.
        if (!userAgent || userAgent.length < 15 || BOT_PATTERN.test(userAgent) || body.headless === true) return res.status(204).end();
        // ── Erreur JS côté client (envoyée par js/page-tracker.js) ──
        // On la journalise dans system_logs (source=client) pour que le dashboard
        // mesure aussi les vrais bugs UX, en plus des erreurs serveur.
        const clientError = String(body.client_error || '').slice(0, 300);
        const clientErrorSource = String(body.error_source || '').slice(0, 300);
        // Filtre miroir de celui de js/page-tracker.js (isKnownNoise) : un visiteur
        // avec une version mise en cache de ce script avant le correctif enverrait
        // encore ce bruit sans ce second filtre côté serveur (incidents 2026-12 :
        // navigateur intégré Facebook/Instagram, "Script error." cross-origin sans
        // fichier source, rejet de promesse "[promise] No response").
        const isKnownClientNoise = clientErrorSource.startsWith('iabjs://')
          || (clientError === 'Script error.' && !clientErrorSource)
          || clientError === '[promise] No response';
        const sb = createClient(process.env.SUPABASE_URL || 'https://nxzetkdozynyutlbhxdx.supabase.co', process.env.SUPABASE_SERVICE_ROLE_KEY);
        if (clientError && isKnownClientNoise) return res.status(204).end();
        // La fonction du contrôle d'intention (api/fenetre) est injoignable : elle ne peut pas se signaler
        // elle-même, c'est donc le navigateur du visiteur qui prévient cette autre fonction.
        if (event === 'intention_ia_injoignable') {
          await require('../../lib/intention-alert.js').signalerIncident({ supabase: sb, type: 'injoignable', raison: `Signalé par le navigateur d'un visiteur (page ${pagePath || 'inconnue'})` });
        }
        if (clientError) {
          await logSystemEvent(sb, {
            level: 'error',
            source: 'client',
            method: 'JS',
            path: pagePath || null,
            message: clientError,
            details: {
              error_source: clientErrorSource,
              line: body.error_line || null,
              col: body.error_col || null,
              user_agent: userAgent || null
            }
          });
          return res.status(204).end();
        }
        if (pagePath) {
          await sb.from('page_views').insert({ path: pagePath, referrer: referrer || null, session_id: sessionId, user_agent: userAgent || null, is_new_visitor: isNewVisitor, is_app: isApp, utm_source: utmSource });
        }
        if (event) {
          await sb.from('funnel_events').insert({ session_id: sessionId, event_name: event, path: pagePath || null }).select().single()
            .then(() => {}, () => {}); // ignore silencieusement si la migration n'est pas encore exécutée
        }
      } catch (_) { /* le tracking ne doit jamais faire échouer la requête côté visiteur */ }
      return res.status(204).end();
    }

    // ── Étude rétrocausalité : enregistrement d'une session (route PUBLIQUE, depuis tore.html) ──
    // Reçoit le "présent" (octet live du tirage). Le serveur y adjoint le "passé"
    // (octet du pool scellé AVANT l'intention). Le "futur" est résolu plus tard par le cron.
    if (path === '/experiment-record' || path === '/experiment-record/') {
      if (req.method !== 'POST') return res.status(405).end();
      try {
        const body = await parseBody(req);
        const presentByte = parseInt(body.present_byte, 10);
        if (!Number.isInteger(presentByte) || presentByte < 0 || presentByte > 255) return res.status(204).end();
        const qrngSource = String(body.qrng_source || 'unknown').slice(0, 20);
        const sessionId = String(body.session_id || '').slice(0, 100) || null;
        let intentionAt = new Date();
        if (body.intention_at) { const d = new Date(body.intention_at); if (!isNaN(d.getTime())) intentionAt = d; }
        const presentBit = presentByte >= 128 ? 1 : 0;
        const sb = createClient(process.env.SUPABASE_URL || 'https://nxzetkdozynyutlbhxdx.supabase.co', process.env.SUPABASE_SERVICE_ROLE_KEY);

        // Assigner le "passé" : plus ancien octet du pool scellé AVANT l'intention
        let pastBit = null, pastCommittedAt = null, pastHash = null;
        try {
          const { data: pb } = await sb.from('retro_pool')
            .select('id, bit_value, committed_at, batch_hash')
            .is('consumed_at', null)
            .lt('committed_at', intentionAt.toISOString())
            .order('committed_at', { ascending: true }).limit(1);
          if (pb && pb[0]) {
            const b = pb[0];
            await sb.from('retro_pool').update({ consumed_at: new Date().toISOString(), consumed_role: 'past', consumed_session: sessionId }).eq('id', b.id);
            pastBit = b.bit_value; pastCommittedAt = b.committed_at; pastHash = b.batch_hash;
          }
        } catch (_) { /* pool absent : session enregistrée sans "passé" */ }

        // source quantique vérifiée (ANU, Outshift) = valide pour l'étude ; sinon exclue (repli crypto)
        const status = QUANTUM_SOURCES.includes(qrngSource) ? 'complete' : 'excluded';
        await sb.from('retro_sessions').insert({
          session_id: sessionId,
          intention_at: intentionAt.toISOString(),
          present_byte: presentByte, present_bit: presentBit,
          past_bit: pastBit, past_committed_at: pastCommittedAt, past_commit_hash: pastHash,
          qrng_source: qrngSource, status
        });
      } catch (_) { /* étude non bloquante : jamais d'erreur renvoyée au visiteur */ }
      return res.status(204).end();
    }

    if (path === '/system-logs' || path === '/system-logs/') {
      verifyAdminAuth(req);
      const sb = createClient(process.env.SUPABASE_URL || 'https://nxzetkdozynyutlbhxdx.supabase.co', process.env.SUPABASE_SERVICE_ROLE_KEY);
      if (req.method === 'GET') {
        const level = urlParams.get('level') || '';
        const limit = Math.min(parseInt(urlParams.get('limit') || '200', 10), 500);
        const since = urlParams.get('since') || '';
        let q = sb.from('system_logs').select('*').order('created_at', { ascending: false }).limit(limit);
        if (level) q = q.eq('level', level);
        if (since) q = q.gte('created_at', since);
        const { data, error, count } = await q;
        if (error) throw error;
        return res.status(200).json({ success: true, data: data || [], total: count });
      }
      if (req.method === 'DELETE') {
        const { error } = await sb.from('system_logs').delete().lt('created_at', new Date(Date.now() - 86400000).toISOString());
        if (error) throw error;
        return res.status(200).json({ success: true });
      }
      return res.status(405).end();
    }

    // ── Compteur de quota quantique ANU (onglet Analytique) ──
    // Compte les appels à l'API ANU du mois en cours (source : table qrng_usage,
    // alimentée par api/qrng.js). Un appel 'anu' = 1 requête qui consomme le quota.
    if (path === '/qrng-stats' || path === '/qrng-stats/') {
      verifyAdminAuth(req);
      if (req.method !== 'GET') return res.status(405).end();
      const sb = createClient(process.env.SUPABASE_URL || 'https://nxzetkdozynyutlbhxdx.supabase.co', process.env.SUPABASE_SERVICE_ROLE_KEY);
      const now = new Date();
      const monthStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)).toISOString();
      // Quota mensuel combiné (ANU + Outshift) — configurable via ANU_MONTHLY_QUOTA (défaut : 100, plan gratuit).
      const quota = parseInt(process.env.ANU_MONTHLY_QUOTA || '100', 10);
      try {
        const [anuOnlyRes, outshiftRes, fbRes, recentRes, lastCallRes] = await Promise.all([
          sb.from('qrng_usage').select('*', { count: 'exact', head: true }).eq('outcome', 'anu').gte('created_at', monthStart),
          sb.from('qrng_usage').select('*', { count: 'exact', head: true }).eq('outcome', 'outshift').gte('created_at', monthStart),
          sb.from('qrng_usage').select('*', { count: 'exact', head: true }).eq('outcome', 'fallback').gte('created_at', monthStart),
          sb.from('qrng_usage').select('created_at,reason,status_code').eq('outcome', 'fallback').order('created_at', { ascending: false }).limit(5),
          sb.from('qrng_usage').select('created_at,outcome').order('created_at', { ascending: false }).limit(1)
        ]);
        if (anuOnlyRes.error) throw anuOnlyRes.error;
        const anuOnly = anuOnlyRes.count || 0;
        const outshiftOnly = outshiftRes.count || 0;
        const anu = anuOnly + outshiftOnly; // total quantique (ANU + Outshift) ; champ 'anu' conservé pour compat dashboard
        const fallback = fbRes.count || 0;
        const lastCall = (lastCallRes.data && lastCallRes.data[0]) || null;
        return res.status(200).json({
          success: true,
          month: monthStart.slice(0, 7),
          anu,
          anu_only: anuOnly,
          outshift: outshiftOnly,
          fallback,
          total: anu + fallback,
          quota,
          quota_pct: quota > 0 ? Math.min(100, Math.round((anuOnly / quota) * 100)) : null,
          recent_fallbacks: recentRes.data || [],
          last_call: lastCall ? { at: lastCall.created_at, outcome: lastCall.outcome } : null
        });
      } catch (e) {
        // Table absente (migration non exécutée) ou DB indisponible : on dégrade proprement.
        return res.status(200).json({
          success: false,
          error: 'Table qrng_usage introuvable — exécute supabase-migration-qrng-usage.sql.',
          month: monthStart.slice(0, 7), anu: 0, fallback: 0, total: 0, quota, quota_pct: 0, recent_fallbacks: []
        });
      }
    }

    // ── Étude rétrocausalité : statistiques en direct ──
    // Compare le bit du tirage PRÉSENT au bit PRÉ-TIRÉ (passé) et au bit POST-TIRÉ (futur).
    // Sous H0 (aucun effet), les taux de correspondance valent la baseline marginale.
    if (path === '/experiment-stats' || path === '/experiment-stats/') {
      verifyAdminAuth(req);
      if (req.method !== 'GET') return res.status(405).end();
      const sb = createClient(process.env.SUPABASE_URL || 'https://nxzetkdozynyutlbhxdx.supabase.co', process.env.SUPABASE_SERVICE_ROLE_KEY);
      const { arm, joint, concurrencyLabels, resonanceLabels, statsByLabel } = require('../../lib/retro-stats.js');

      try {
        const [sessRes, preRes, poolRes, poolOldestRes, poolNewestRes, lastCronRes, recentSessRes] = await Promise.all([
          sb.from('retro_sessions').select('id,session_id,intention_at,present_bit,past_bit,future_bit').eq('status', 'complete').in('qrng_source', QUANTUM_SOURCES).limit(200000),
          sb.from('retro_preregistration').select('*').order('registered_at', { ascending: true }).limit(1),
          sb.from('retro_pool').select('*', { count: 'exact', head: true }).is('consumed_at', null),
          sb.from('retro_pool').select('committed_at').is('consumed_at', null).order('committed_at', { ascending: true }).limit(1),
          sb.from('retro_pool').select('committed_at').is('consumed_at', null).order('committed_at', { ascending: false }).limit(1),
          sb.from('system_logs').select('created_at,level,message').eq('source', 'cron-retro-pool').order('created_at', { ascending: false }).limit(1),
          sb.from('retro_sessions').select('past_bit').gte('created_at', new Date(Date.now() - 7 * 24 * 3600 * 1000).toISOString())
        ]);
        if (sessRes.error) throw sessRes.error;
        const rows = sessRes.data || [];

        // ── Segmentations exploratoires (résonance subjective, concurrence de tirages) ──
        // Voir supabase-migration-retro-segments.sql : hypothèses enregistrées séparément
        // de retro_preregistration (jamais modifiée), car ajoutées après le début de la
        // collecte — jamais à présenter avec la même confiance que H1/H2 tant que non
        // répliquées sur des données postérieures à leur enregistrement. Isolé dans son
        // propre try/catch : une table manquante (migration pas encore appliquée) ne doit
        // jamais faire échouer les chiffres principaux passé/futur ci-dessus.
        let segments = null;
        try {
          const CONCURRENCY_WINDOW_MIN = 10;
          const [owRes, synRes, exploRes] = await Promise.all([
            sb.from('observation_windows').select('id,session_id').not('session_id', 'is', null).limit(20000),
            sb.from('synchronicity_responses').select('observation_window_id,resonance_tirage').limit(20000),
            sb.from('retro_exploratory_hypotheses').select('label,registered_at')
          ]);
          if (owRes.error) throw owRes.error;
          if (synRes.error) throw synRes.error;

          const resonanceLabelById = resonanceLabels(rows, owRes.data, synRes.data);
          const concurrencyLabelById = concurrencyLabels(rows, CONCURRENCY_WINDOW_MIN);

          const exploByLabel = {};
          for (const e of (exploRes.data || [])) exploByLabel[e.label] = e.registered_at;

          segments = {
            concurrency_window_minutes: CONCURRENCY_WINDOW_MIN,
            resonance: {
              registered_at: exploByLabel.resonance_subjective || null,
              ...statsByLabel(rows, resonanceLabelById, ['forte', 'faible'])
            },
            concurrence: {
              registered_at: exploByLabel.concurrence_tirages || null,
              ...statsByLabel(rows, concurrencyLabelById, ['solo', 'accompagne'])
            }
          };
        } catch (segErr) {
          console.error('[experiment-stats] segments exploratoires indisponibles:', segErr.message);
        }
        const pre = (preRes.data && preRes.data[0]) || null;
        const targetN = (pre && pre.target_n) || parseInt(process.env.RETRO_TARGET_N || '10000', 10);

        // Santé du pool : stock dispo + ancienneté du plus vieux nombre en stock (garantit
        // qu'il existe bien un "passé" pré-scellé pour les nouveaux tirages) + dernier passage
        // du cron de remplissage + taux réel de sessions ayant reçu un past_bit sur 7 jours.
        const oldestCommittedAt = (poolOldestRes.data && poolOldestRes.data[0]?.committed_at) || null;
        const newestCommittedAt = (poolNewestRes.data && poolNewestRes.data[0]?.committed_at) || null;
        const lastCron = (lastCronRes.data && lastCronRes.data[0]) || null;
        const recentSess = recentSessRes.data || [];
        const recentWithPast = recentSess.filter(r => r.past_bit != null).length;
        const poolAvailable = poolRes.count || 0;
        const oldestAgeHours = oldestCommittedAt ? (Date.now() - new Date(oldestCommittedAt).getTime()) / 3600000 : null;
        const lastCronAgeHours = lastCron ? (Date.now() - new Date(lastCron.created_at).getTime()) / 3600000 : null;

        let poolHealth = 'unknown';
        if (poolAvailable === 0) poolHealth = 'empty';
        else if (lastCron && lastCron.level === 'error') poolHealth = 'cron_failed';
        else if (lastCronAgeHours != null && lastCronAgeHours > 26) poolHealth = 'cron_stale';
        else if (oldestAgeHours != null && oldestAgeHours < 20) poolHealth = 'no_buffer'; // pas encore un plein cycle de stock "veille"
        else poolHealth = 'ok';

        return res.status(200).json({
          success: true,
          n_total: rows.length,
          target_n: targetN,
          progress_pct: targetN > 0 ? Math.min(100, Math.round((rows.length / targetN) * 100)) : null,
          alpha: pre ? Number(pre.alpha) : 0.05,
          registered_at: pre ? pre.registered_at : null,
          hypotheses: pre ? pre.hypotheses : null,
          pool_health: {
            status: poolHealth,
            available: poolAvailable,
            oldest_committed_at: oldestCommittedAt,
            oldest_age_hours: oldestAgeHours != null ? Math.round(oldestAgeHours * 10) / 10 : null,
            newest_committed_at: newestCommittedAt,
            last_cron: lastCron ? { at: lastCron.created_at, level: lastCron.level, message: lastCron.message, age_hours: Math.round(lastCronAgeHours * 10) / 10 } : null,
            recent_sessions_7d: recentSess.length,
            recent_sessions_7d_with_past: recentWithPast
          },
          pool_available: poolRes.count || 0,
          past: arm(rows, 'past_bit'),
          future: arm(rows, 'future_bit'),
          // Modèle conjoint passé + futur (voir lib/retro-stats.js)
          joint: joint(rows, pre ? Number(pre.alpha) : 0.05),
          segments
        });
      } catch (e) {
        return res.status(200).json({
          success: false,
          error: "Tables de l'étude introuvables — exécute supabase-migration-retrocausalite.sql.",
          n_total: 0, target_n: parseInt(process.env.RETRO_TARGET_N || '10000', 10), progress_pct: 0,
          pool_available: 0, past: { n: 0 }, future: { n: 0 }, segments: null
        });
      }
    }

    // ── Étude passé/présent/futur : version PUBLIQUE (route sans auth admin) ──
    // Mêmes chiffres que /experiment-stats, mais accessible depuis la page publique
    // etude-retrocausalite.html, sur le modèle de /synchronicity-public.
    if (path === '/experiment-public' || path === '/experiment-public/') {
      if (req.method !== 'GET') return res.status(405).json({ error: 'Method not allowed' });
      const sb = createClient(process.env.SUPABASE_URL || 'https://nxzetkdozynyutlbhxdx.supabase.co', process.env.SUPABASE_SERVICE_ROLE_KEY);

      if (!(await isFeatureEnabled(sb, 'retro_study_public'))) {
        return res.status(200).json({ success: true, n_total: 0, target_n: 10000, progress_pct: 0, past: { n: 0 }, future: { n: 0 } });
      }

      const twoSidedP = (z) => {
        const x = Math.abs(z) / Math.SQRT2;
        const t = 1 / (1 + 0.3275911 * x);
        const erf = 1 - (((((1.061405429 * t - 1.453152027) * t) + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-x * x);
        return Math.max(0, Math.min(1, 1 - erf));
      };
      const arm = (rows, key) => {
        const valid = rows.filter(r => r.present_bit != null && r[key] != null);
        const n = valid.length;
        if (n === 0) return { n: 0, matches: 0, rate: null, baseline: null, deviation: null, z: null, p: null, significant: false };
        let matches = 0, sumP = 0, sumO = 0;
        for (const r of valid) { if (r.present_bit === r[key]) matches++; sumP += r.present_bit; sumO += r[key]; }
        const pPresent = sumP / n, pOther = sumO / n;
        const baseline = pPresent * pOther + (1 - pPresent) * (1 - pOther);
        const rate = matches / n;
        const se = Math.sqrt(baseline * (1 - baseline) / n) || 0;
        const z = se > 0 ? (rate - baseline) / se : 0;
        const p = twoSidedP(z);
        return { n, matches, rate, baseline, deviation: rate - baseline, z, p, significant: p < 0.05 };
      };

      try {
        const [sessRes, preRes] = await Promise.all([
          sb.from('retro_sessions').select('present_bit,past_bit,future_bit').eq('status', 'complete').in('qrng_source', QUANTUM_SOURCES).limit(200000),
          sb.from('retro_preregistration').select('target_n,alpha,registered_at').order('registered_at', { ascending: true }).limit(1)
        ]);
        if (sessRes.error) throw sessRes.error;
        const rows = sessRes.data || [];
        const pre = (preRes.data && preRes.data[0]) || null;
        const targetN = (pre && pre.target_n) || parseInt(process.env.RETRO_TARGET_N || '10000', 10);
        res.setHeader('Cache-Control', 'public, max-age=1800, s-maxage=1800');
        return res.status(200).json({
          success: true,
          n_total: rows.length,
          target_n: targetN,
          progress_pct: targetN > 0 ? Math.min(100, Math.round((rows.length / targetN) * 100)) : null,
          registered_at: pre ? pre.registered_at : null,
          past: arm(rows, 'past_bit'),
          future: arm(rows, 'future_bit')
        });
      } catch (e) {
        return res.status(200).json({ success: true, n_total: 0, target_n: parseInt(process.env.RETRO_TARGET_N || '10000', 10), progress_pct: 0, past: { n: 0 }, future: { n: 0 } });
      }
    }

    if (path === '/transactions' || path === '/transactions/') {
      verifyAdminAuth(req);
      const sb = createClient(process.env.SUPABASE_URL || 'https://nxzetkdozynyutlbhxdx.supabase.co', process.env.SUPABASE_SERVICE_ROLE_KEY);
      if (req.method === 'GET') {
        const year = urlParams.get('year') || new Date().getFullYear().toString();
        const month = urlParams.get('month') || '';
        const type = urlParams.get('type') || '';
        const dateFrom = month ? `${year}-${month.padStart(2,'0')}-01` : `${year}-01-01`;
        const dateTo = month
          ? new Date(parseInt(year,10), parseInt(month,10), 0).toISOString().slice(0,10)
          : `${year}-12-31`;
        let q = sb.from('transactions').select('*').gte('date', dateFrom).lte('date', dateTo).order('date', { ascending: false });
        if (type) q = q.eq('type', type);
        const { data, error } = await q;
        if (error) throw error;
        const recetteRows = (data || []).filter(t => t.type === 'recette');
        const recettes = recetteRows.reduce((s, t) => s + parseFloat(t.amount), 0);
        const depenses = (data || []).filter(t => t.type === 'depense').reduce((s, t) => s + parseFloat(t.amount), 0);

        // Déclaration URSSAF : TOUT l'encaissé de la période, ventilé dans les trois cases
        // du formulaire. Les précommandes et les dons y sont inclus — en micro-entreprise la
        // comptabilité est de trésorerie, et un encaissement reste un encaissement même si la
        // contrepartie n'est pas livrée (cf. lib/urssaf.js, qui porte la règle en détail).
        // Un remboursement se déduit du CA du mois où il est effectué, via un montant négatif.
        // Remplace l'ancienne base "abonnements uniquement" (sous-déclaration) et aligne ce
        // calcul sur celui du rapport mensuel, qui divergeait.
        const urssafCalc = computeUrssaf(recetteRows, month ? `${year}-${month.padStart(2,'0')}` : `${year}-12-31`);
        const recettesDeclarables = urssafCalc.base;
        const urssaf = urssafCalc.total;

        // Frais Stripe réels (balance transactions), à titre informatif uniquement —
        // n'affecte jamais le calcul URSSAF (qui se base sur le montant brut encaissé, conformément
        // au régime micro-entrepreneur). Repli sur l'estimation si l'API Stripe est injoignable.
        const STRIPE_SOURCES = ['precommande', 'abonnement', 'don', 'guidance'];
        const stripeRows = recetteRows.filter(t => STRIPE_SOURCES.includes(t.source));
        const feesResult = month
          ? await getMonthlyStripeFees(sb, `${year}-${month.padStart(2,'0')}`)
          : await getStripeFeesForPeriod(`${dateFrom}T00:00:00.000Z`, new Date(Date.parse(`${dateTo}T00:00:00.000Z`) + 86400000));
        const stripeFeesAreReal = feesResult.ok;
        const stripeFees = stripeFeesAreReal
          ? feesResult.feesEur
          : estimateStripeFees(stripeRows.reduce((s, t) => s + parseFloat(t.amount), 0), stripeRows.length);
        // Ce qui reste vraiment : l'URSSAF est un décaissement au même titre que Stripe.
        const tresorerieReelleEstimee = recettes - stripeFees - depenses - urssaf;

        // Ces deux totaux ne servent plus qu'à rappeler dans le dashboard d'où vient le
        // chiffre, pas à justifier un écart — mais doivent exclure ce qui est marqué
        // "hors assiette" (apport personnel, remboursement non imposable...), sinon le
        // rappel resterait trompeur même une fois correctement sorti de la base URSSAF
        // elle-même (incident 2026-12 : un apport personnel saisi comme "don en espèces").
        const recettesPrecommandeIncluses = recetteRows
          .filter(t => t.source === 'precommande' && categoryOf(t) !== EXCLUDED_CATEGORY)
          .reduce((s, t) => s + parseFloat(t.amount), 0);
        const recettesDonsInclus = recetteRows
          .filter(t => (t.source === 'don' || t.source === 'don-especes') && categoryOf(t) !== EXCLUDED_CATEGORY)
          .reduce((s, t) => s + parseFloat(t.amount), 0);
        const recettesHorsAssiette = urssafCalc.excluded || 0;

        // Nombre de factures jointes par transaction — une seule requête groupée plutôt
        // qu'un appel par ligne, pour afficher un badge dans la liste sans surcharger l'API.
        let invoiceCounts = {};
        if ((data || []).length > 0) {
          const { data: invoiceRows } = await sb
            .from('transaction_invoices')
            .select('transaction_id')
            .in('transaction_id', data.map(t => t.id));
          (invoiceRows || []).forEach(r => { invoiceCounts[r.transaction_id] = (invoiceCounts[r.transaction_id] || 0) + 1; });
        }
        // Facture émise à l'origine de la recette, pour pouvoir la consulter depuis la
        // ligne de comptabilité plutôt que d'aller la chercher dans l'onglet Facturation.
        let facturesById = {};
        const factureIds = (data || []).map(t => t.facture_id).filter(Boolean);
        if (factureIds.length > 0) {
          const { data: factureRows } = await sb.from('factures').select('id, numero, storage_path').in('id', factureIds);
          (factureRows || []).forEach(f => { facturesById[f.id] = f; });
        }
        const dataWithInvoiceCounts = (data || []).map(t => ({
          ...t,
          invoice_count: invoiceCounts[t.id] || 0,
          facture: t.facture_id ? (facturesById[t.facture_id] || null) : null
        }));

        return res.status(200).json({
          success: true,
          data: dataWithInvoiceCounts,
          summary: {
            recettes, depenses, net: recettes - depenses, urssaf,
            stripeFees, stripeFeesAreReal,
            stripeFeesError: stripeFeesAreReal ? null : feesResult.error,
            stripeFeesDetail: stripeFeesAreReal
              ? { processing: feesResult.processingFeesEur, other: feesResult.otherFeesEur, chargeCount: feesResult.chargeCount, refundCount: feesResult.refundCount }
              : null,
            // Conservé pour compatibilité avec le dashboard déjà déployé.
            stripeFeesEstimate: stripeFees,
            tresorerieReelleEstimee,
            breakdown: {
              recettesDeclarables,
              // Les trois cases du formulaire URSSAF, nommées comme elles y figurent.
              cases: urssafCalc.categories,
              cotisations: urssafCalc.cotisations,
              cfp: urssafCalc.cfp,
              acre: urssafCalc.acre,
              acreLastDay: urssafCalc.acreLastDay,
              recettesPrecommandeIncluses, recettesDonsInclus, recettesHorsAssiette
            }
          }
        });
      }
      if (req.method === 'POST') {
        const body = await parseBody(req);
        if (body.id) {
          const { id, ...updates } = body;
          const { error } = await sb.from('transactions').update(updates).eq('id', id);
          if (error) throw error;
          return res.status(200).json({ success: true });
        }
        const { error, data } = await sb.from('transactions').insert(body).select().single();
        if (error) throw error;
        return res.status(200).json({ success: true, data });
      }
      if (req.method === 'DELETE') {
        const id = urlParams.get('id');
        if (!id) return res.status(400).json({ error: 'id requis' });
        const { error } = await sb.from('transactions').delete().eq('id', id);
        if (error) throw error;
        return res.status(200).json({ success: true });
      }
      return res.status(405).end();
    }

    // ============================================================
    // FACTURATION — clients, devis, factures, livre des recettes
    // ============================================================
    // Tout vit dans ce routeur : Vercel Hobby plafonne à 12 fonctions serverless et
    // /api/ en compte déjà 12. Aucun nouveau fichier n'est possible dans /api/.
    //
    // RÈGLE CENTRALE : une facture n'est pas une recette. Elle ne produit une ligne
    // dans `transactions` qu'au moment où elle est marquée payée, à la DATE DU
    // PAIEMENT. Créer ou envoyer une facture ne touche jamais la comptabilité.

    if (path === '/clients' || path === '/clients/') {
      verifyAdminAuth(req);
      const sb = createClient(process.env.SUPABASE_URL || 'https://nxzetkdozynyutlbhxdx.supabase.co', process.env.SUPABASE_SERVICE_ROLE_KEY);

      if (req.method === 'GET') {
        const { data, error } = await sb.from('clients').select('*')
          .eq('archived', false).order('nom', { ascending: true });
        if (error) throw error;
        return res.status(200).json({ success: true, data: data || [] });
      }
      if (req.method === 'POST') {
        const body = await parseBody(req);
        if (!body.nom || !String(body.nom).trim()) return res.status(400).json({ error: 'Le nom du client est obligatoire' });
        if (body.id) {
          const { id, ...updates } = body;
          updates.updated_at = new Date().toISOString();
          const { error } = await sb.from('clients').update(updates).eq('id', id);
          if (error) throw error;
          return res.status(200).json({ success: true });
        }
        const { data, error } = await sb.from('clients').insert(body).select().single();
        if (error) throw error;
        return res.status(200).json({ success: true, data });
      }
      if (req.method === 'DELETE') {
        // Archivage plutôt que suppression : les factures émises gardent un lien vers
        // le client, et une pièce comptable ne doit pas perdre son destinataire.
        const id = urlParams.get('id');
        if (!id) return res.status(400).json({ error: 'id requis' });
        const { error } = await sb.from('clients').update({ archived: true }).eq('id', id);
        if (error) throw error;
        return res.status(200).json({ success: true });
      }
      return res.status(405).end();
    }

    if (path === '/prestation-modeles' || path === '/prestation-modeles/') {
      verifyAdminAuth(req);
      const sb = createClient(process.env.SUPABASE_URL || 'https://nxzetkdozynyutlbhxdx.supabase.co', process.env.SUPABASE_SERVICE_ROLE_KEY);
      if (req.method === 'GET') {
        const { data, error } = await sb.from('prestation_modeles').select('*').order('ordre', { ascending: true });
        if (error) throw error;
        return res.status(200).json({ success: true, data: data || [] });
      }
      if (req.method === 'POST') {
        const body = await parseBody(req);
        if (body.id) {
          const { id, ...updates } = body;
          const { error } = await sb.from('prestation_modeles').update(updates).eq('id', id);
          if (error) throw error;
          return res.status(200).json({ success: true });
        }
        const { data, error } = await sb.from('prestation_modeles').insert(body).select().single();
        if (error) throw error;
        return res.status(200).json({ success: true, data });
      }
      if (req.method === 'DELETE') {
        const id = urlParams.get('id');
        if (!id) return res.status(400).json({ error: 'id requis' });
        const { error } = await sb.from('prestation_modeles').delete().eq('id', id);
        if (error) throw error;
        return res.status(200).json({ success: true });
      }
      return res.status(405).end();
    }

    if (path === '/factures' || path === '/factures/') {
      verifyAdminAuth(req);
      const sb = createClient(process.env.SUPABASE_URL || 'https://nxzetkdozynyutlbhxdx.supabase.co', process.env.SUPABASE_SERVICE_ROLE_KEY);

      if (req.method === 'GET') {
        const id = urlParams.get('id');
        if (id) {
          const [{ data: facture, error: e1 }, { data: lignes, error: e2 }] = await Promise.all([
            sb.from('factures').select('*, clients(*)').eq('id', id).single(),
            sb.from('facture_lignes').select('*').eq('facture_id', id).order('ordre', { ascending: true })
          ]);
          if (e1) throw e1;
          if (e2) throw e2;
          return res.status(200).json({ success: true, data: { ...facture, lignes: lignes || [] } });
        }

        let q = sb.from('factures').select('*, clients(nom, email)').order('date_emission', { ascending: false }).order('numero', { ascending: false });
        const statut = urlParams.get('statut');
        const type   = urlParams.get('type');
        const annee  = urlParams.get('year');
        const client = urlParams.get('client_id');
        // Sans filtre explicite, les pièces annulées sont masquées : elles ne demandent
        // plus rien et encombrent la liste. Elles restent consultables via le filtre,
        // et ne sont jamais supprimées — leur numéro doit rester dans la séquence.
        if (statut) q = q.eq('statut', statut);
        else q = q.neq('statut', 'annulee');
        if (type)   q = q.eq('type', type);
        if (client) q = q.eq('client_id', client);
        if (annee)  q = q.gte('date_emission', `${annee}-01-01`).lte('date_emission', `${annee}-12-31`);
        const { data, error } = await q;
        if (error) throw error;

        const rows = data || [];
        const today = parisDate(new Date().toISOString());
        // Une facture envoyée dont l'échéance est passée est en retard : c'est ce que
        // la liste met en avant, pas le total émis (qui n'a pas de sens comptable ici).
        const enRetard = rows.filter(f => f.type === 'facture' && f.statut === 'envoyee' && f.date_echeance && f.date_echeance < today);
        const sum = (list) => list.reduce((s, f) => s + (parseFloat(f.total_ht) || 0), 0);
        return res.status(200).json({
          success: true,
          data: rows,
          summary: {
            enAttente:        sum(rows.filter(f => f.type === 'facture' && f.statut === 'envoyee')),
            enAttenteCount:   rows.filter(f => f.type === 'facture' && f.statut === 'envoyee').length,
            enRetard:         sum(enRetard),
            enRetardCount:    enRetard.length,
            enRetardIds:      enRetard.map(f => f.id),
            brouillonsCount:  rows.filter(f => f.statut === 'brouillon').length
          }
        });
      }

      if (req.method === 'POST') {
        const body = await parseBody(req);
        const lignes = Array.isArray(body.lignes) ? body.lignes : [];
        const { lignes: _omit, clients: _omit2, ...entete } = body;

        // Le total vient toujours des lignes, jamais du client : un total envoyé par
        // le navigateur pourrait diverger de ce que le PDF affiche.
        const totalFromLignes = lignes.reduce((s, l) =>
          s + (parseFloat(l.quantite) || 0) * (parseFloat(l.prix_unitaire) || 0), 0);

        // Échéance calculée, jamais recopiée — c'est l'origine du « 31/09/2026 »
        // imprimé sur les deux premières factures, sur un mois de trente jours.
        const addDays = (ymd, days) => {
          const [y, m, d] = String(ymd).slice(0, 10).split('-').map(Number);
          const dt = new Date(Date.UTC(y, m - 1, d));
          dt.setUTCDate(dt.getUTCDate() + (parseInt(days, 10) || 0));
          return dt.toISOString().slice(0, 10);
        };

        if (body.id) {
          const { data: existing, error: eExist } = await sb.from('factures').select('statut, numero, serie').eq('id', body.id).single();
          if (eExist) throw eExist;
          // Une pièce envoyée est figée : la modifier après coup reviendrait à changer
          // un document que le client détient déjà.
          if (existing.statut !== 'brouillon') {
            return res.status(409).json({ error: `La pièce ${existing.numero} a déjà été envoyée et ne peut plus être modifiée. Créez un avoir ou une nouvelle pièce.` });
          }
          const updates = { ...entete, total_ht: totalFromLignes, updated_at: new Date().toISOString() };
          delete updates.id; delete updates.numero; delete updates.serie;
          // Le numéro d'un BROUILLON reste modifiable : il n'a pas encore de valeur
          // légale, et supprimer un brouillon au milieu de la série laisse sinon un trou
          // (F01-00003, F01-00005…). Même série (préfixe), 5 chiffres, jamais en double.
          const wanted = String(body.numero || '').trim().toUpperCase();
          if (wanted && wanted !== existing.numero) {
            const prefix = existing.numero.split('-')[0];
            if (!new RegExp('^' + prefix + '-\\d{5}$').test(wanted)) {
              return res.status(400).json({ error: 'Numéro invalide : format attendu ' + prefix + '-00001' });
            }
            const { data: dup } = await sb.from('factures').select('id').eq('numero', wanted).neq('id', body.id).limit(1);
            if (dup && dup.length) return res.status(409).json({ error: 'Le numéro ' + wanted + ' est déjà utilisé par une autre pièce.' });
            updates.numero = wanted;
          }
          if (updates.date_emission) updates.date_echeance = addDays(updates.date_emission, updates.delai_paiement_jours || 30);
          const { error } = await sb.from('factures').update(updates).eq('id', body.id);
          if (error) throw error;
          if (updates.numero) await resyncFactureSequence(sb, existing.serie || existing.numero.split('-')[0]);
          await sb.from('facture_lignes').delete().eq('facture_id', body.id);
          if (lignes.length) {
            const { error: eL } = await sb.from('facture_lignes').insert(lignes.map((l, i) => ({
              facture_id: body.id, designation: l.designation, date_prestation: l.date_prestation || null,
              quantite: parseFloat(l.quantite) || 1, prix_unitaire: parseFloat(l.prix_unitaire) || 0,
              total: (parseFloat(l.quantite) || 1) * (parseFloat(l.prix_unitaire) || 0), ordre: i
            })));
            if (eL) throw eL;
          }
          return res.status(200).json({ success: true, id: body.id });
        }

        // Numéro attribué par la base, pas par l'application : la continuité de la
        // numérotation est une obligation légale et deux créations simultanées
        // produiraient sinon le même numéro.
        const serie = entete.type === 'devis' ? 'D01' : 'F01';
        const { data: numero, error: eNum } = await sb.rpc('next_facture_numero', { p_serie: serie });
        if (eNum) throw eNum;

        let clientSnapshot = null;
        if (entete.client_id) {
          const { data: c } = await sb.from('clients').select('*').eq('id', entete.client_id).single();
          if (c) clientSnapshot = c;
        }

        const dateEmission = entete.date_emission || parisDate(new Date().toISOString());
        const delai = parseInt(entete.delai_paiement_jours, 10) || 30;
        const { data: created, error } = await sb.from('factures').insert({
          ...entete,
          numero, serie,
          date_emission: dateEmission,
          delai_paiement_jours: delai,
          date_echeance: addDays(dateEmission, delai),
          client_snapshot: clientSnapshot,
          total_ht: totalFromLignes,
          statut: 'brouillon'
        }).select().single();
        if (error) throw error;

        if (lignes.length) {
          const { error: eL } = await sb.from('facture_lignes').insert(lignes.map((l, i) => ({
            facture_id: created.id, designation: l.designation, date_prestation: l.date_prestation || null,
            quantite: parseFloat(l.quantite) || 1, prix_unitaire: parseFloat(l.prix_unitaire) || 0,
            total: (parseFloat(l.quantite) || 1) * (parseFloat(l.prix_unitaire) || 0), ordre: i
          })));
          if (eL) throw eL;
        }
        return res.status(200).json({ success: true, data: created });
      }

      if (req.method === 'DELETE') {
        const id = urlParams.get('id');
        if (!id) return res.status(400).json({ error: 'id requis' });
        const { data: f, error: eGet } = await sb.from('factures').select('statut, numero, serie').eq('id', id).single();
        if (eGet) throw eGet;
        // Un brouillon n'a aucune valeur juridique : il se supprime. Une pièce émise
        // ne se supprime jamais (trou dans la numérotation), elle s'annule.
        if (f.statut === 'brouillon') {
          const { error } = await sb.from('factures').delete().eq('id', id);
          if (error) throw error;
          // Le prochain numéro attribué reprend juste après la plus haute pièce restante.
          await resyncFactureSequence(sb, f.serie || f.numero.split('-')[0]);
          return res.status(200).json({ success: true, deleted: true });
        }
        const { error } = await sb.from('factures').update({ statut: 'annulee', updated_at: new Date().toISOString() }).eq('id', id);
        if (error) throw error;
        return res.status(200).json({ success: true, deleted: false, message: `${f.numero} a été annulée. Une pièce émise ne peut pas être supprimée : cela créerait un trou dans la numérotation.` });
      }
      return res.status(405).end();
    }

    // Envoi d'une pièce : archive le PDF, l'envoie au client, passe en « envoyée ».
    // Ne crée AUCUNE recette — l'encaissement viendra plus tard, cf. /factures/payer.
    if (path === '/factures/send' || path === '/factures/send/') {
      verifyAdminAuth(req);
      if (req.method !== 'POST') return res.status(405).end();
      const sb = createClient(process.env.SUPABASE_URL || 'https://nxzetkdozynyutlbhxdx.supabase.co', process.env.SUPABASE_SERVICE_ROLE_KEY);
      const body = await parseBody(req);
      const { id, pdfBase64, test } = body;

      // Test depuis l'onglet Mails : mêmes fonctions d'envoi, données d'exemple.
      // Jamais de second template écrit ici (règle CLAUDE.md).
      if (test) {
        // Sans destinataire précisé : l'adresse de l'émetteur (Paramètres > Entreprise).
        let toEmail = body.toEmail;
        if (!toEmail) {
          const { data: ci } = await sb.from('app_settings').select('value').eq('key', 'company_info').maybeSingle();
          toEmail = ci?.value?.email || 'contact@oradia.fr';
        }
        // Bouton « M'envoyer un test » de l'éditeur : les vraies données du formulaire
        // (preview), mêmes fonctions d'envoi que l'envoi réel. Sinon jeu d'exemple.
        let data = exempleFacture();
        const pv = body.preview;
        if (pv && pv.facture && Array.isArray(pv.lignes)) {
          let client = {};
          if (pv.clientId) {
            const { data: c } = await sb.from('clients').select('*').eq('id', pv.clientId).maybeSingle();
            if (c) client = c;
          }
          data = { facture: pv.facture, lignes: pv.lignes, client };
        }
        const send = data.facture.type === 'devis' ? sendDevisEmail : sendFactureEmail;
        const result = await send({ ...data, client: { ...data.client, email: toEmail }, pdfBase64: pdfBase64 || null, supabase: sb, test: true });
        return res.status(result.ok ? 200 : 502).json({ success: result.ok, error: result.error || null, sentTo: toEmail });
      }

      if (!id) return res.status(400).json({ error: 'id requis' });
      const [{ data: facture, error: e1 }, { data: lignes, error: e2 }] = await Promise.all([
        sb.from('factures').select('*, clients(*)').eq('id', id).single(),
        sb.from('facture_lignes').select('*').eq('facture_id', id).order('ordre', { ascending: true })
      ]);
      if (e1) throw e1;
      if (e2) throw e2;

      const client = facture.clients || facture.client_snapshot || {};
      if (!client.email) return res.status(400).json({ error: `Aucune adresse email pour ${client.nom || 'ce client'}. Complétez sa fiche avant d'envoyer.` });
      if (!pdfBase64) return res.status(400).json({ error: 'PDF manquant' });

      // Continuité de la numérotation : une pièce ne peut être émise que sous le numéro
      // qui suit immédiatement la dernière pièce déjà émise de sa série (obligation
      // légale, pas de trou ni de saut). Le numéro d'un brouillon reste modifiable
      // dans l'éditeur pour se remettre en ordre avant l'envoi.
      if (facture.statut === 'brouillon' && facture.serie) {
        const { data: emises, error: eEm } = await sb.from('factures').select('numero').eq('serie', facture.serie).neq('statut', 'brouillon');
        if (eEm) throw eEm;
        const suffixe = n => parseInt(String(n).split('-')[1], 10) || 0;
        const attendu = (emises || []).reduce((m, r) => Math.max(m, suffixe(r.numero)), 0) + 1;
        if (suffixe(facture.numero) !== attendu) {
          const numeroAttendu = facture.serie + '-' + String(attendu).padStart(5, '0');
          const { data: occupant } = await sb.from('factures').select('id').eq('numero', numeroAttendu).neq('id', id).limit(1);
          return res.status(409).json({
            error: 'Envoi bloqué : la prochaine pièce à émettre doit porter le numéro ' + numeroAttendu + ' (celle-ci est ' + facture.numero + '). ' +
              (occupant && occupant.length
                ? 'Ce numéro est pris par un autre brouillon : envoyez-le d\'abord, ou renumérotez-le.'
                : 'Ouvrez ce brouillon et mettez ' + numeroAttendu + ' dans le champ Numéro, puis renvoyez.')
          });
        }
      }

      // Archivage avant envoi : la pièce émise doit être conservée dix ans, et c'est
      // ce même fichier qui sera rattaché aux relances.
      const storagePath = `${facture.date_emission.slice(0, 4)}/${facture.numero}.pdf`;
      const { error: eUp } = await sb.storage.from('factures-emises')
        .upload(storagePath, Buffer.from(pdfBase64, 'base64'), { contentType: 'application/pdf', upsert: true });
      if (eUp) throw eUp;

      const send = facture.type === 'devis' ? sendDevisEmail : sendFactureEmail;
      const result = await send({ facture, lignes: lignes || [], client, pdfBase64, supabase: sb, copie: true });
      if (!result.ok) return res.status(502).json({ error: `Envoi impossible : ${result.error}` });

      const { error: eUpd } = await sb.from('factures').update({
        statut: 'envoyee', sent_at: new Date().toISOString(), sent_to: client.email,
        storage_path: storagePath, updated_at: new Date().toISOString()
      }).eq('id', id);
      if (eUpd) throw eUpd;
      return res.status(200).json({ success: true, sentTo: client.email });
    }

    // Relance d'impayé. Réutilise le PDF archivé : aucune régénération, donc aucun
    // risque que le client reçoive deux versions différentes d'une même facture.
    if (path === '/factures/relance' || path === '/factures/relance/') {
      verifyAdminAuth(req);
      if (req.method !== 'POST') return res.status(405).end();
      const sb = createClient(process.env.SUPABASE_URL || 'https://nxzetkdozynyutlbhxdx.supabase.co', process.env.SUPABASE_SERVICE_ROLE_KEY);
      const { id } = await parseBody(req);
      if (!id) return res.status(400).json({ error: 'id requis' });

      const [{ data: facture, error: e1 }, { data: lignes }] = await Promise.all([
        sb.from('factures').select('*, clients(*)').eq('id', id).single(),
        sb.from('facture_lignes').select('*').eq('facture_id', id).order('ordre', { ascending: true })
      ]);
      if (e1) throw e1;
      if (facture.statut === 'payee') return res.status(409).json({ error: `${facture.numero} est déjà réglée.` });
      if (facture.statut !== 'envoyee') return res.status(409).json({ error: `${facture.numero} n'a pas encore été envoyée.` });

      const client = facture.clients || facture.client_snapshot || {};
      let pdfBase64 = null;
      if (facture.storage_path) {
        const { data: file } = await sb.storage.from('factures-emises').download(facture.storage_path);
        if (file) pdfBase64 = Buffer.from(await file.arrayBuffer()).toString('base64');
      }

      const today = parisDate(new Date().toISOString());
      const joursRetard = facture.date_echeance
        ? Math.max(0, Math.round((Date.parse(today) - Date.parse(facture.date_echeance)) / 86400000))
        : 0;
      const rang = (facture.relance_count || 0) + 1;

      const result = await sendRelanceEmail({ facture, lignes: lignes || [], client, pdfBase64, rang, joursRetard, supabase: sb });
      if (!result.ok) return res.status(502).json({ error: `Relance impossible : ${result.error}` });

      const { error } = await sb.from('factures').update({
        relance_count: rang, last_relance_at: new Date().toISOString(), updated_at: new Date().toISOString()
      }).eq('id', id);
      if (error) throw error;
      return res.status(200).json({ success: true, rang, joursRetard });
    }

    // Encaissement — LE seul endroit où une facture devient du chiffre d'affaires.
    // La recette est datée du PAIEMENT, jamais de l'émission : c'est ce qui empêche
    // de déclarer en août une facture émise le 26 août et encaissée en septembre.
    if (path === '/factures/payer' || path === '/factures/payer/') {
      verifyAdminAuth(req);
      if (req.method !== 'POST') return res.status(405).end();
      const sb = createClient(process.env.SUPABASE_URL || 'https://nxzetkdozynyutlbhxdx.supabase.co', process.env.SUPABASE_SERVICE_ROLE_KEY);
      const { id, date_paiement, mode_paiement } = await parseBody(req);
      if (!id) return res.status(400).json({ error: 'id requis' });
      if (!date_paiement) return res.status(400).json({ error: "La date d'encaissement est obligatoire : c'est elle qui détermine le mois de déclaration." });

      const { data: facture, error: e1 } = await sb.from('factures').select('*, clients(nom)').eq('id', id).single();
      if (e1) throw e1;
      if (facture.statut === 'payee') return res.status(409).json({ error: `${facture.numero} est déjà marquée payée.` });
      if (facture.type === 'devis')   return res.status(409).json({ error: `${facture.numero} est un devis : convertissez-le en facture d'abord.` });

      const clientNom = (facture.clients && facture.clients.nom) || (facture.client_snapshot && facture.client_snapshot.nom) || '';
      const { data: tx, error: eTx } = await sb.from('transactions').insert({
        date: String(date_paiement).slice(0, 10),
        type: 'recette',
        category: 'prestation',
        description: `${facture.numero} — ${clientNom}`.trim(),
        amount: facture.total_ht,
        source: 'manuel',
        urssaf_category: facture.urssaf_category,
        facture_id: facture.id
      }).select().single();
      if (eTx) throw eTx;

      const { error } = await sb.from('factures').update({
        statut: 'payee', date_paiement: String(date_paiement).slice(0, 10),
        mode_paiement: mode_paiement || null, transaction_id: tx.id, updated_at: new Date().toISOString()
      }).eq('id', id);
      if (error) throw error;

      return res.status(200).json({
        success: true,
        transaction: tx,
        message: `${facture.numero} encaissée le ${String(date_paiement).slice(0,10)} — ${facture.total_ht} € ajoutés au chiffre d'affaires de ce mois-là.`
      });
    }

    // Lien signé vers le PDF d'une facture émise, pour la consulter depuis la
    // comptabilité. Bucket `factures-emises` (pièces émises), à ne pas confondre
    // avec `transaction-invoices` (justificatifs reçus, joints aux dépenses).
    if (path === '/factures/pdf-url' || path === '/factures/pdf-url/') {
      verifyAdminAuth(req);
      if (req.method !== 'POST') return res.status(405).end();
      const sb = createClient(process.env.SUPABASE_URL || 'https://nxzetkdozynyutlbhxdx.supabase.co', process.env.SUPABASE_SERVICE_ROLE_KEY);
      const { id } = await parseBody(req);
      if (!id) return res.status(400).json({ error: 'id requis' });
      const { data: f, error } = await sb.from('factures').select('numero, storage_path').eq('id', id).single();
      if (error) throw error;
      if (!f.storage_path) {
        return res.status(404).json({ error: `Aucun PDF archivé pour ${f.numero} : cette facture a été reprise depuis un document antérieur au dashboard. Joignez l'original avec le trombone si vous voulez le conserver ici.` });
      }
      const { data: signed, error: eSign } = await sb.storage.from('factures-emises').createSignedUrl(f.storage_path, 300);
      if (eSign) return res.status(500).json({ error: 'Lien impossible à générer : ' + eSign.message });
      return res.status(200).json({ success: true, url: signed.signedUrl, numero: f.numero });
    }

    // Annulation d'un encaissement saisi par erreur (mauvaise date, mauvaise facture).
    // Supprime la recette créée et ramène la facture en « envoyée ». Ce n'est pas un
    // remboursement client — un vrai remboursement se saisit comme un montant négatif,
    // qui se déduit du chiffre d'affaires du mois où il est effectué.
    if (path === '/factures/annuler-paiement' || path === '/factures/annuler-paiement/') {
      verifyAdminAuth(req);
      if (req.method !== 'POST') return res.status(405).end();
      const sb = createClient(process.env.SUPABASE_URL || 'https://nxzetkdozynyutlbhxdx.supabase.co', process.env.SUPABASE_SERVICE_ROLE_KEY);
      const { id } = await parseBody(req);
      if (!id) return res.status(400).json({ error: 'id requis' });

      const { data: facture, error: e1 } = await sb.from('factures').select('*').eq('id', id).single();
      if (e1) throw e1;
      if (facture.statut !== 'payee') return res.status(409).json({ error: `${facture.numero} n'est pas marquée payée.` });

      if (facture.transaction_id) {
        const { error: eDel } = await sb.from('transactions').delete().eq('id', facture.transaction_id);
        if (eDel) throw eDel;
      }
      const { error } = await sb.from('factures').update({
        statut: 'envoyee', date_paiement: null, mode_paiement: null,
        transaction_id: null, updated_at: new Date().toISOString()
      }).eq('id', id);
      if (error) throw error;
      return res.status(200).json({
        success: true,
        message: `Encaissement annulé : ${facture.numero} repasse en attente de règlement et la recette de ${facture.total_ht} € a été retirée du chiffre d'affaires.`
      });
    }

    // Conversion d'un devis accepté en facture : nouvelle pièce, nouveau numéro dans
    // la série des factures. Le devis est conservé et marqué accepté.
    if (path === '/factures/convertir' || path === '/factures/convertir/') {
      verifyAdminAuth(req);
      if (req.method !== 'POST') return res.status(405).end();
      const sb = createClient(process.env.SUPABASE_URL || 'https://nxzetkdozynyutlbhxdx.supabase.co', process.env.SUPABASE_SERVICE_ROLE_KEY);
      const { id } = await parseBody(req);
      if (!id) return res.status(400).json({ error: 'id requis' });

      const [{ data: devis, error: e1 }, { data: lignes }] = await Promise.all([
        sb.from('factures').select('*').eq('id', id).single(),
        sb.from('facture_lignes').select('*').eq('facture_id', id).order('ordre', { ascending: true })
      ]);
      if (e1) throw e1;
      if (devis.type !== 'devis') return res.status(409).json({ error: `${devis.numero} est déjà une facture.` });

      const { data: numero, error: eNum } = await sb.rpc('next_facture_numero', { p_serie: 'F01' });
      if (eNum) throw eNum;

      const today = parisDate(new Date().toISOString());
      const [y, m, d] = today.split('-').map(Number);
      const ech = new Date(Date.UTC(y, m - 1, d));
      ech.setUTCDate(ech.getUTCDate() + (devis.delai_paiement_jours || 30));

      const { data: created, error } = await sb.from('factures').insert({
        numero, serie: 'F01', type: 'facture', statut: 'brouillon',
        client_id: devis.client_id, client_snapshot: devis.client_snapshot,
        date_emission: today, date_echeance: ech.toISOString().slice(0, 10),
        delai_paiement_jours: devis.delai_paiement_jours, periode_label: devis.periode_label,
        total_ht: devis.total_ht, urssaf_category: devis.urssaf_category,
        notes: devis.notes
      }).select().single();
      if (error) throw error;

      if ((lignes || []).length) {
        await sb.from('facture_lignes').insert(lignes.map((l, i) => ({
          facture_id: created.id, designation: l.designation, date_prestation: l.date_prestation,
          quantite: l.quantite, prix_unitaire: l.prix_unitaire, total: l.total, ordre: i
        })));
      }
      await sb.from('factures').update({ statut: 'acceptee', updated_at: new Date().toISOString() }).eq('id', id);
      return res.status(200).json({ success: true, data: created });
    }

    // Livre des recettes — registre chronologique obligatoire en micro-entreprise.
    // Colonnes pensées pour être relues par un tiers : c'est ce fichier qu'une
    // plateforme agréée avalera pour l'e-reporting de septembre 2027.
    if (path === '/livre-recettes' || path === '/livre-recettes/') {
      verifyAdminAuth(req);
      if (req.method !== 'GET') return res.status(405).end();
      const sb = createClient(process.env.SUPABASE_URL || 'https://nxzetkdozynyutlbhxdx.supabase.co', process.env.SUPABASE_SERVICE_ROLE_KEY);
      const year = urlParams.get('year') || String(new Date().getFullYear());

      const { data, error } = await sb.from('transactions')
        .select('date, description, amount, source, category, urssaf_category, facture_id, factures(numero, mode_paiement, client_snapshot)')
        .eq('type', 'recette')
        .gte('date', `${year}-01-01`).lte('date', `${year}-12-31`)
        .order('date', { ascending: true });
      if (error) throw error;

      const LIBELLE_CASE = {
        bnc: 'Recettes BNC', bic_ventes: 'BIC ventes', bic_prestations: 'BIC prestations',
        [EXCLUDED_CATEGORY]: 'Hors assiette (non imposable)'
      };
      const esc = (v) => {
        const s = String(v == null ? '' : v);
        return /[";\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
      };
      const header = ['Date d\'encaissement', 'Référence', 'Client', 'Nature de la recette', 'Case URSSAF', 'Montant encaissé (EUR)', 'Mode de règlement'];
      const lines = [header.join(';')];
      let total = 0;

      for (const t of data || []) {
        const f = t.factures || {};
        const snap = f.client_snapshot || {};
        const cat = categoryOf(t);
        total += parseFloat(t.amount) || 0;
        lines.push([
          t.date, f.numero || '', snap.nom || '', t.description || t.category || '',
          LIBELLE_CASE[cat] || cat,
          (parseFloat(t.amount) || 0).toFixed(2).replace('.', ','),
          f.mode_paiement || (t.source === 'manuel' ? '' : 'Stripe')
        ].map(esc).join(';'));
      }
      lines.push(['', '', '', 'TOTAL', '', total.toFixed(2).replace('.', ','), ''].map(esc).join(';'));

      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename=livre-des-recettes-${year}.csv`);
      // BOM : sans lui Excel lit le CSV en latin-1 et casse les accents.
      return res.status(200).send('﻿' + lines.join('\n'));
    }

    if (path === '/analytics' || path === '/analytics/') {
      verifyAdminAuth(req);
      const range = urlParams.get('range') || '7d';
      const days = range === '365d' ? 365 : range === '30d' ? 30 : range === '7d' ? 7 : 1;
      const now = Date.now();
      const since = new Date(now - days * 86400000).toISOString();
      const prevSince = new Date(now - days * 2 * 86400000).toISOString();
      const sb = createClient(process.env.SUPABASE_URL || 'https://nxzetkdozynyutlbhxdx.supabase.co', process.env.SUPABASE_SERVICE_ROLE_KEY);

      const computeTraffic = (rows) => {
        const v = rows || [];
        const uniqueSessions = new Set(v.map(r => r.session_id)).size;
        const pageCounts = {};
        v.forEach(r => { if (r.path) pageCounts[r.path] = (pageCounts[r.path] || 0) + 1; });
        const topPages = Object.entries(pageCounts).sort((a,b) => b[1]-a[1]).slice(0,10).map(([path,count]) => ({path,count}));
        const SELF_REFERRERS = new Set(['oradia.fr', 'www.oradia.fr', 'oradia-site.vercel.app']);
        const FRIENDLY_NAMES = {
          'google.com': 'Google',
          'google.fr': 'Google',
          'bing.com': 'Bing',
          'yahoo.com': 'Yahoo',
          'duckduckgo.com': 'DuckDuckGo',
          'facebook.com': 'Facebook',
          'lm.facebook.com': 'Facebook',
          'l.facebook.com': 'Facebook',
          'instagram.com': 'Instagram',
          'l.instagram.com': 'Instagram',
          'linkedin.com': 'LinkedIn',
          'lnkd.in': 'LinkedIn',
          'twitter.com': 'X (Twitter)',
          't.co': 'X (Twitter)',
          'x.com': 'X (Twitter)',
          'pinterest.com': 'Pinterest',
          'youtube.com': 'YouTube',
          'tiktok.com': 'TikTok',
          'reddit.com': 'Reddit',
        };
        const EMAIL_DOMAINS = /sendibm|brevo|sendinblue|mailchimp|mailjet|sendgrid|mandrill|mailerlite|constantcontact|campaign-archive|list-manage/i;
        // Trafic payant identifié via ?utm_source=... (voir js/page-tracker.js) — sans ça,
        // un clic sur une annonce Google Ads arrive avec referrer=google.com ou vide, donc
        // indiscernable du trafic organique Google dans "Provenance des visiteurs".
        const UTM_SOURCE_NAMES = { google_ads: 'Google Ads (payant)' };
        // Une provenance par VISITEUR (1re page vue de la session), pas par page vue :
        // la source utm reste mémorisée toute la session, si bien que compter les pages
        // vues gonflait Google Ads au-delà du nombre de visiteurs (« 107 % du trafic »).
        const firstViewBySession = new Map();
        v.forEach(r => {
          const cur = firstViewBySession.get(r.session_id);
          if (!cur || String(r.created_at) < String(cur.created_at)) firstViewBySession.set(r.session_id, r);
        });
        const referrerCounts = {};
        firstViewBySession.forEach(r => {
          let ref = 'Accès direct';
          if (r.utm_source) {
            ref = UTM_SOURCE_NAMES[r.utm_source] || (r.utm_source + ' (payant)');
          } else if (r.referrer) {
            try {
              const hostname = new URL(r.referrer).hostname.replace(/^www\./, '');
              if (SELF_REFERRERS.has(hostname)) return;
              if (EMAIL_DOMAINS.test(hostname)) { ref = 'Email / Newsletter'; }
              else { ref = FRIENDLY_NAMES[hostname] || hostname; }
            } catch(_) { ref = 'Accès direct'; }
          }
          referrerCounts[ref] = (referrerCounts[ref] || 0) + 1;
        });
        const topReferrers = Object.entries(referrerCounts).sort((a,b) => b[1]-a[1]).slice(0,8).map(([referrer,count]) => ({referrer,count}));
        const byDay = {};
        v.forEach(r => { const d = r.created_at.slice(0,10); byDay[d] = (byDay[d] || 0) + 1; });
        const dailyViews = Object.entries(byDay).sort((a,b) => a[0]<b[0]?-1:1).map(([date,count]) => ({date,count}));
        const sessionPageCount = {};
        v.forEach(r => { sessionPageCount[r.session_id] = (sessionPageCount[r.session_id] || 0) + 1; });
        const singlePageSessions = Object.values(sessionPageCount).filter(n => n === 1).length;
        const bounceRate = uniqueSessions > 0 ? (singlePageSessions / uniqueSessions * 100) : null;
        const pagesPerVisit = uniqueSessions > 0 ? (v.length / uniqueSessions) : null;
        // Nouveaux vs anciens visiteurs. Le tracker ne pose is_new_visitor=true que sur la
        // toute première page vue de l'appareil (le flag localStorage est posé aussitôt) :
        // une session est donc "nouvelle" dès qu'UNE de ses vues porte true — peu importe
        // l'ordre de tri des vues.
        const sessionIsNew = {};
        v.forEach(r => {
          if (r.is_new_visitor === true) sessionIsNew[r.session_id] = true;
          else if (r.is_new_visitor === false && !(r.session_id in sessionIsNew)) sessionIsNew[r.session_id] = false;
        });
        let newVisitors = 0, returningVisitors = 0;
        Object.values(sessionIsNew).forEach(isNew => { if (isNew) newVisitors++; else returningVisitors++; });

        // ── Répartition par appareil (depuis le user-agent) ──
        const devices = { mobile: 0, tablette: 0, ordinateur: 0 };
        // Une session = un appareil : on classe sur la 1re vue rencontrée par session.
        const sessionDevice = {};
        v.forEach(r => {
          if (sessionDevice[r.session_id]) return;
          const ua = r.user_agent || '';
          let d = 'ordinateur';
          if (/iPad|Tablet|PlayBook|Silk|(Android(?!.*Mobile))/i.test(ua)) d = 'tablette';
          else if (/Mobi|Android|iPhone|iPod|IEMobile|BlackBerry|Opera Mini/i.test(ua)) d = 'mobile';
          sessionDevice[r.session_id] = d;
        });
        Object.values(sessionDevice).forEach(d => { devices[d] = (devices[d] || 0) + 1; });

        // ── Affluence par heure (0-23) et par jour de semaine (lun-dim) ──
        const byHour = Array(24).fill(0);
        const byWeekday = Array(7).fill(0); // 0 = lundi … 6 = dimanche
        v.forEach(r => {
          const dt = new Date(r.created_at);
          byHour[dt.getHours()]++;
          byWeekday[(dt.getDay() + 6) % 7]++; // convertit dim=0 en fin de semaine
        });

        // ── Pages d'entrée (1re page de chaque session) ──
        const firstBySession = {};
        // v est trié du plus récent au plus ancien : on garde la plus ancienne vue par session
        v.forEach(r => { firstBySession[r.session_id] = r.path; });
        const landingCounts = {};
        Object.values(firstBySession).forEach(p => { landingCounts[p] = (landingCounts[p] || 0) + 1; });
        const landingPages = Object.entries(landingCounts).sort((a,b) => b[1]-a[1]).slice(0,8).map(([path,count]) => ({path,count}));

        // ── Version anglaise (/en/) : vues déjà filtrées anti-bot par ce même calcul,
        // donc ce chiffre hérite du filtrage BOT_PATTERN + validation origin/referer
        // appliqué à l'insertion dans page_views (voir POST /track ci-dessus).
        const enRows = v.filter(r => r.path && (r.path === '/en' || r.path === '/en/' || r.path.indexOf('/en/') === 0));
        const enTraffic = {
          views: enRows.length,
          unique_visitors: new Set(enRows.map(r => r.session_id)).size,
          share_pct: v.length > 0 ? +(enRows.length / v.length * 100).toFixed(1) : 0
        };

        return { total_views: v.length, unique_visitors: uniqueSessions, top_pages: topPages, top_referrers: topReferrers, daily_views: dailyViews, bounce_rate: bounceRate, pages_per_visit: pagesPerVisit, new_visitors: newVisitors, returning_visitors: returningVisitors, devices, by_hour: byHour, by_weekday: byWeekday, landing_pages: landingPages, en_traffic: enTraffic };
      };

      // ── Trafic réel (pages vues du site, via js/page-tracker.js) ──
      // Un .limit() côté client ne suffit pas : Supabase/PostgREST impose son propre
      // plafond de lignes par requête (souvent 1000, réglable seulement depuis le
      // dashboard du projet, pas depuis ce code) qui l'écrase silencieusement. Comme
      // les lignes reviennent triées du plus récent au plus ancien, le dépassement
      // coupait la période demandée à ses derniers jours au lieu de couvrir toute la
      // fenêtre "since" — un graphique "1 an" ne remontait en réalité qu'à quelques
      // jours, et le total de vues stagnait à ce plafond. On pagine donc nous-mêmes
      // avec .range() jusqu'à épuisement des lignes, quel que soit le plafond réel.
      const [views, prevViews] = await Promise.all([
        sbFetchAllRows(() => sb.from('page_views')
          .select('created_at,path,referrer,session_id,is_new_visitor,user_agent,is_app,utm_source')
          .gte('created_at', since).not('path', 'like', '/admin%')
          .order('created_at', { ascending: false })),
        sbFetchAllRows(() => sb.from('page_views')
          .select('created_at,session_id')
          .gte('created_at', prevSince).lt('created_at', since).not('path', 'like', '/admin%')
          .order('created_at', { ascending: false }))
      ]);
      const traffic = computeTraffic(views);
      const prevTraffic = computeTraffic(prevViews);
      const pctChange = (curr, prev) => (prev > 0 ? Math.round(((curr - prev) / prev) * 100) : (curr > 0 ? 100 : 0));
      traffic.views_change_pct = pctChange(traffic.total_views, prevTraffic.total_views);
      traffic.visitors_change_pct = pctChange(traffic.unique_visitors, prevTraffic.unique_visitors);

      // ── Usage de l'app mobile native (is_app, posé par js/page-tracker.js via
      // window.Capacitor.isNativePlatform()) — permet de voir si l'app est
      // effectivement utilisée, par qui (sessions) et à quel moment (heure/jour).
      {
        const appViews = views.filter(v => v.is_app);
        const appSessions = new Set(appViews.map(v => v.session_id));
        const appPageCounts = {};
        appViews.forEach(v => { appPageCounts[v.path] = (appPageCounts[v.path] || 0) + 1; });
        const appTopPages = Object.entries(appPageCounts).sort((a,b) => b[1]-a[1]).slice(0,10).map(([path,count]) => ({ path, count }));
        const appByHour = Array(24).fill(0);
        appViews.forEach(v => { const h = new Date(v.created_at).getHours(); appByHour[h]++; });
        const appByDay = {};
        appViews.forEach(v => { const d = v.created_at.slice(0,10); appByDay[d] = (appByDay[d] || 0) + 1; });
        // Nouveaux vs anciens visiteurs de l'app — même logique que sessionIsNew plus haut
        // (une session est "nouvelle" dès qu'une de ses vues porte is_new_visitor=true).
        const appSessionIsNew = {};
        appViews.forEach(v => {
          if (v.is_new_visitor === true) appSessionIsNew[v.session_id] = true;
          else if (v.is_new_visitor === false && !(v.session_id in appSessionIsNew)) appSessionIsNew[v.session_id] = false;
        });
        let appNewVisitors = 0, appReturningVisitors = 0;
        Object.values(appSessionIsNew).forEach(isNew => { if (isNew) appNewVisitors++; else appReturningVisitors++; });
        traffic.app_usage = {
          total_views: appViews.length,
          unique_sessions: appSessions.size,
          top_pages: appTopPages,
          by_hour: appByHour,
          by_day: Object.entries(appByDay).sort((a,b) => a[0] < b[0] ? -1 : 1).map(([date,count]) => ({ date, count })),
          new_visitors: appNewVisitors,
          returning_visitors: appReturningVisitors,
          last_seen: appViews.length ? appViews[0].created_at : null
        };
      }

      // ── Santé technique (erreurs, depuis system_logs) ──
      // On distingue les erreurs serveur (API) des erreurs JS côté client
      // (source=client, envoyées par js/page-tracker.js) : ce ne sont pas les mêmes
      // bugs et l'analyse doit les traiter différemment.
      const { data: logs } = await sb.from('system_logs').select('level,source').gte('created_at', since);
      const errors = (logs || []).filter(l => l.level === 'error').length;
      const clientErrors = (logs || []).filter(l => l.level === 'error' && l.source === 'client').length;
      const serverErrors = errors - clientErrors;
      const warnings = (logs || []).filter(l => l.level === 'warning').length;

      // ── Funnel de conversion + conversions réelles de la période ──
      // Calculé AVANT l'analyse IA pour que le prompt dispose des vrais chiffres de
      // conversion (sinon l'IA parle de conversion à l'aveugle). Dégrade proprement
      // si une table/migration manque.
      let funnel = null;
      let funnelPrecommande = null;
      let funnelGuidance = null;
      try {
        // Même plafond de pagination que plus haut — non chaîné à la première requête
        // uniquement par coïncidence de volumes actuels, mais silencieusement exposé au
        // même risque de troncature dès que le trafic sur la page Tore grandira.
        const [toreViews, events, { count: newSubs }, precommandeViews, { count: preordersPayees }, guidanceViews, guidancesBooked] = await Promise.all([
          sbFetchAllRows(() => sb.from('page_views').select('session_id')
            .gte('created_at', since).ilike('path', '%tore.html%').order('created_at', { ascending: false })),
          sbFetchAllRows(() => sb.from('funnel_events').select('session_id, event_name, path')
            .gte('created_at', since).order('created_at', { ascending: false })),
          sb.from('tore_subscriptions').select('*', { count: 'exact', head: true }).gte('created_at', since).eq('status', 'active'),
          sbFetchAllRows(() => sb.from('page_views').select('session_id')
            .gte('created_at', since).ilike('path', '%precommande-oracle.html%').order('created_at', { ascending: false })),
          sb.from('preorders').select('*', { count: 'exact', head: true }).gte('created_at', since).eq('paid_status', 'completed'),
          sbFetchAllRows(() => sb.from('page_views').select('session_id')
            .gte('created_at', since).in('path', ['/guidance', '/guidance.html', '/guidance/']).order('created_at', { ascending: false })),
          // Réservations réellement enregistrées par le webhook Cal.com (table guidances).
          sb.from('guidances').select('*', { count: 'exact', head: true }).gte('created_at', since)
            .then(r => r, () => ({ count: null }))
        ]);
        // Funnel CHAÎNÉ : chaque étape ne compte que les sessions ayant franchi
        // cette étape ET toutes les précédentes. Sans chaînage, les compteurs
        // étaient indépendants par événement, ce qui pouvait produire des taux
        // « % de l'étape préc. » incohérents (voire > 100 %). On garantit ici une
        // décroissance monotone et de vrais taux de conversion.
        const sessionsFor = (name) => new Set((events || []).filter(e => e.event_name === name).map(e => e.session_id));
        const chain = (prevSet, curSet) => { const r = new Set(); for (const s of curSet) if (prevSet.has(s)) r.add(s); return r; };

        const visitSessions = new Set((toreViews || []).map(r => r.session_id));
        // « Intention commencée » (1re frappe ou exemple touché, suivi depuis déc. 2026) :
        // une intention valide implique qu'elle a été commencée, d'où l'union — garde le
        // tunnel décroissant même sur des périodes antérieures à ce suivi.
        const sCommencee = chain(visitSessions, new Set([...sessionsFor('intention_commencee'), ...sessionsFor('intention_saisie')]));
        const sIntention = chain(visitSessions, sessionsFor('intention_saisie'));
        const sTirage    = chain(sIntention,    sessionsFor('tirage_lance'));
        const sAnalyse   = chain(sTirage,       sessionsFor('analyse_affichee'));
        const sEmail     = chain(sAnalyse,      sessionsFor('email_laisse'));
        funnel = {
          visites:            visitSessions.size,
          intentions_commencees: sCommencee.size,
          intentions_saisies: sIntention.size,
          // Clics sur « Commencer le Tirage » avec une intention incomplète (question non
          // valide ou genre non choisi) : mesure la friction du formulaire.
          intentions_bloquees: chain(visitSessions, sessionsFor('intention_bloquee')).size,
          tirages_lances:     sTirage.size,
          analyses_affichees: sAnalyse.size,
          emails_laisses:     sEmail.size,
          // Les abonnements viennent d'une autre table (tore_subscriptions) : la
          // souscription passe par une redirection Stripe qui perd le session_id,
          // donc cette étape n'est PAS chaînable par session — on la présente comme
          // une conversion de la période, pas comme un sous-ensemble des emails.
          abonnements:        newSubs || 0
        };

        // Funnel précommande de l'oracle physique — mêmes principes que ci-dessus.
        // Le clic "Procéder au paiement" redirige vers livraison.html (formulaire de
        // livraison) avant la session Stripe : precommande_checkout_lance capture donc
        // l'intention de payer, pas encore la création de la session Stripe elle-même.
        const precoVisitSessions = new Set((precommandeViews || []).map(r => r.session_id));
        const sOffreAjoutee = chain(precoVisitSessions, sessionsFor('precommande_offre_ajoutee'));
        const sCheckoutLance = chain(sOffreAjoutee,      sessionsFor('precommande_checkout_lance'));
        funnelPrecommande = {
          visites:              precoVisitSessions.size,
          offres_ajoutees:      sOffreAjoutee.size,
          checkouts_lances:     sCheckoutLance.size,
          // Comme "abonnements" ci-dessus : la session Stripe finale n'est pas chaînable
          // par session_id (redirection Stripe), présenté comme conversion de la période.
          precommandes_payees:  preordersPayees || 0
        };

        // Funnel guidance : distingue « personne ne clique » d'un bug technique
        // (calendrier Cal.com qui ne s'affiche pas, réservation non enregistrée…).
        // Étapes chaînées par session à partir de la visite de /guidance ; les clics vers
        // /guidance depuis les autres pages sont présentés à part, par page d'origine.
        const guidanceVisitSessions = new Set((guidanceViews || []).map(r => r.session_id));
        const sFormule    = chain(guidanceVisitSessions, sessionsFor('guidance_formule_clic'));
        const sConsent    = chain(sFormule,    sessionsFor('guidance_consentement'));
        const sCalendrier = chain(sConsent,    sessionsFor('guidance_calendrier_affiche'));
        const sResa       = chain(sCalendrier, sessionsFor('guidance_reservation'));
        const ctaEvents = (events || []).filter(e => e.event_name === 'guidance_cta_clic');
        const ctaByPage = {};
        for (const e of ctaEvents) { const k = e.path || '(inconnue)'; ctaByPage[k] = (ctaByPage[k] || 0) + 1; }
        funnelGuidance = {
          cta_clics:            ctaEvents.length,
          cta_par_page:         Object.entries(ctaByPage).map(([page, clics]) => ({ page, clics })).sort((a, b) => b.clics - a.clics).slice(0, 10),
          visites:              guidanceVisitSessions.size,
          formules_cliquees:    sFormule.size,
          consentements:        sConsent.size,
          calendriers_affiches: sCalendrier.size,
          calendriers_erreur:   sessionsFor('guidance_calendrier_erreur').size,
          reservations_suivies: sResa.size,
          // Non chaîné (webhook Cal.com) : réservations réellement enregistrées sur la période.
          reservations_enregistrees: guidancesBooked && guidancesBooked.count != null ? guidancesBooked.count : null
        };
      } catch (_) { /* migration funnel_events pas encore exécutée — on omet simplement le funnel */ }

      // ── Programme de parrainage : combien de liens ont été utilisés, et combien
      // ont réellement abouti (le filleul est allé jusqu'au bout d'un tirage) ──
      // "Utilisé" = événement parrainage_lien_utilise (posé dès que le bonus du filleul
      // est crédité, voir js/referral.js) ; "abouti" = ligne dans referral_conversions
      // (posée seulement quand le filleul termine son 1er tirage). Le delta entre les
      // deux mesure l'attrition : des gens cliquent le lien mais ne tirent jamais.
      let referral = null;
      try {
        const [linkEvents, { data: refRows }] = await Promise.all([
          sbFetchAllRows(() => sb.from('funnel_events').select('session_id')
            .eq('event_name', 'parrainage_lien_utilise').gte('created_at', since)),
          sb.from('referral_conversions').select('code, claimed_at').gte('converted_at', since)
        ]);
        const liensUtilises = new Set((linkEvents || []).map(e => e.session_id)).size;
        const conversions = refRows || [];
        const bonusReclames = conversions.filter(c => c.claimed_at).length;
        referral = {
          liens_utilises: liensUtilises,
          conversions_abouties: conversions.length,
          taux_conversion_pct: liensUtilises > 0 ? Math.round((conversions.length / liensUtilises) * 100) : null,
          parrains_actifs: new Set(conversions.map(c => c.code)).size,
          bonus_reclames: bonusReclames,
          bonus_en_attente: conversions.length - bonusReclames
        };
      } catch (_) { /* migration referral_conversions ou funnel_events pas encore exécutée */ }

      // ── Conversions réelles de la période (précommandes, dons, inscriptions newsletter) ──
      const conversions = {};
      await Promise.all([
        sb.from('preorders').select('*', { count: 'exact', head: true }).gte('created_at', since)
          .then(({ count }) => { conversions.precommandes = count || 0; }, () => { conversions.precommandes = null; }),
        sb.from('donors').select('*', { count: 'exact', head: true }).gte('created_at', since)
          .then(({ count }) => { conversions.dons = count || 0; }, () => { conversions.dons = null; }),
        sb.from('newsletter_contacts').select('*', { count: 'exact', head: true }).gte('created_at', since).eq('status', 'active')
          .then(({ count }) => { conversions.inscriptions_newsletter = count || 0; }, () => { conversions.inscriptions_newsletter = null; })
      ]);

      if (req.method === 'POST') {
        if (!process.env.ANTHROPIC_API_KEY) {
          return res.status(500).json({ error: 'ANTHROPIC_API_KEY non configurée' });
        }
        // Taux de passage étape par étape calculés ici (l'IA se trompait en les
        // recalculant) + plus grosse perte en nombre de visiteurs, par tunnel.
        const describeFunnel = (name, steps) => {
          const lines = [];
          let worst = null;
          for (let i = 1; i < steps.length; i++) {
            const [prevLabel, prev] = steps[i - 1];
            const [label, cur] = steps[i];
            if (prev == null || cur == null) continue;
            const pct = prev > 0 ? Math.round(cur / prev * 100) : null;
            const lost = Math.max(prev - cur, 0);
            lines.push(`  - ${prevLabel} → ${label} : ${cur}/${prev}${pct != null ? ` (${pct} %)` : ''}${prev < 30 ? ' — échantillon faible' : ''}`);
            if (!worst || lost > worst.lost) worst = { lost, text: `${prevLabel} → ${label} (${lost} visiteurs perdus)` };
          }
          if (!lines.length) return `- ${name} : pas assez de données.`;
          return `- ${name} :\n${lines.join('\n')}${worst && worst.lost > 0 ? `\n  - Plus grosse perte : ${worst.text}` : ''}`;
        };
        const funnelRatesText = [
          funnel && describeFunnel('Tirage du Tore', [
            ['visite tore.html', funnel.visites], ['intention commencée', funnel.intentions_commencees],
            ['intention valide', funnel.intentions_saisies], ['tirage lancé', funnel.tirages_lances],
            ['analyse affichée', funnel.analyses_affichees], ['email laissé', funnel.emails_laisses]
          ]),
          funnelPrecommande && describeFunnel('Précommande oracle', [
            ['visite page précommande', funnelPrecommande.visites], ['offre ajoutée', funnelPrecommande.offres_ajoutees],
            ['paiement lancé', funnelPrecommande.checkouts_lances]
          ]),
          funnelGuidance && describeFunnel('Guidance', [
            ['visite /guidance', funnelGuidance.visites], ['formule cliquée', funnelGuidance.formules_cliquees],
            ['conditions acceptées', funnelGuidance.consentements], ['calendrier affiché', funnelGuidance.calendriers_affiches]
          ])
        ].filter(Boolean).join('\n') || '- Indisponibles sur la période.';
        const { recentChangelog } = require('../../lib/site-changelog.js');
        const changelogText = recentChangelog(90).map(e => `- ${e.date} : ${e.change}`).join('\n') || '- Aucun changement notable consigné.';
        const prompt = `Tu es consultant en growth marketing pour Oradia, un site français d'oracle/guidance spirituelle (vente d'un oracle physique en précommande, abonnement "Tore" pour tirages en ligne à 8€/mois, guidances individuelles par visio, dons libres).

Période analysée : du ${new Date(since).toLocaleDateString('fr-FR', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'Europe/Paris' })} au ${new Date(now).toLocaleDateString('fr-FR', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'Europe/Paris' })} (${days} jour${days > 1 ? 's' : ''}).

Voici les statistiques de trafic réelles de cette période (comparées à la période précédente de même durée) :
- Pages vues : ${traffic.total_views} (${traffic.views_change_pct >= 0 ? '+' : ''}${traffic.views_change_pct}% vs période précédente)
- Visiteurs uniques : ${traffic.unique_visitors} (${traffic.visitors_change_pct >= 0 ? '+' : ''}${traffic.visitors_change_pct}%)
- Pages vues par visite : ${traffic.pages_per_visit != null ? traffic.pages_per_visit.toFixed(2) : 'N/A'}
- Taux de rebond (visite d'une seule page) : ${traffic.bounce_rate != null ? traffic.bounce_rate.toFixed(0) + '%' : 'N/A'}
- Pages les plus consultées : ${traffic.top_pages.map(p => `${p.path} (${p.count})`).join(', ') || 'aucune donnée'}
- Provenance des visiteurs (nombre de visiteurs distincts par source, d'après leur 1re page) : ${traffic.top_referrers.map(r => `${r.referrer} (${r.count})`).join(', ') || 'aucune donnée'}
- Pages d'entrée (1re page de la visite) : ${(traffic.landing_pages||[]).map(p => `${p.path} (${p.count})`).join(', ') || 'aucune donnée'}
- Appareils : mobile ${traffic.devices?.mobile||0}, ordinateur ${traffic.devices?.ordinateur||0}, tablette ${traffic.devices?.tablette||0}
- Nouveaux vs récurrents : ${traffic.new_visitors} nouveaux / ${traffic.returning_visitors} récurrents
- Affluence par jour (lun→dim) : ${(traffic.by_weekday||[]).join(', ')}
- Affluence par heure (0h→23h) : ${(traffic.by_hour||[]).join(', ')}

Tunnel de conversion du tirage en ligne (visiteurs distincts à chaque étape) :
${funnel ? `- Visites de la page de tirage (tore.html) : ${funnel.visites}
- Intention commencée (1re frappe ou exemple touché ; suivi depuis le 2 décembre 2026) : ${funnel.intentions_commencees}
- Intention valide (question ouverte + genre choisi) : ${funnel.intentions_saisies}
- Clics sur « Commencer le Tirage » avec une intention incomplète (une aide s'affiche) : ${funnel.intentions_bloquees}
- Tirage lancé : ${funnel.tirages_lances}
- Analyse affichée : ${funnel.analyses_affichees}
- Email laissé : ${funnel.emails_laisses}
- Nouveaux abonnements Tore sur la période : ${funnel.abonnements}` : '- Données de tunnel indisponibles sur la période.'}

Tunnel de conversion de la précommande oracle physique (visiteurs distincts à chaque étape) :
${funnelPrecommande ? `- Visites de la page précommande (precommande-oracle.html) : ${funnelPrecommande.visites}
- Offre ajoutée au panier : ${funnelPrecommande.offres_ajoutees}
- Paiement lancé (passage au formulaire de livraison) : ${funnelPrecommande.checkouts_lances}
- Précommandes payées sur la période : ${funnelPrecommande.precommandes_payees}` : '- Données de tunnel indisponibles sur la période.'}

Tunnel de réservation des guidances individuelles (page /guidance, réservation via un calendrier Cal.com intégré) :
${funnelGuidance ? `- Clics vers /guidance depuis les autres pages (« Prendre rendez-vous », menu…) : ${funnelGuidance.cta_clics}
- Visites de /guidance : ${funnelGuidance.visites}
- Clic sur une formule (30 min ou 1 h) : ${funnelGuidance.formules_cliquees}
- Conditions acceptées : ${funnelGuidance.consentements}
- Calendrier affiché : ${funnelGuidance.calendriers_affiches} (erreurs de chargement : ${funnelGuidance.calendriers_erreur})
- Réservations confirmées : ${funnelGuidance.reservations_enregistrees == null ? funnelGuidance.reservations_suivies : funnelGuidance.reservations_enregistrees}` : '- Données indisponibles sur la période.'}

Conversions réelles de la période :
- Précommandes de l'oracle physique : ${conversions.precommandes == null ? 'N/A' : conversions.precommandes}
- Dons libres : ${conversions.dons == null ? 'N/A' : conversions.dons}
- Nouvelles inscriptions newsletter : ${conversions.inscriptions_newsletter == null ? 'N/A' : conversions.inscriptions_newsletter}

Programme de parrainage ("offrir un tirage à un proche", chaque lien utilisé crédite immédiatement 1 tirage gratuit au filleul ; le parrain gagne 1 tirage quand le filleul termine son 1er tirage) :
${referral ? `- Liens de parrainage utilisés (bonus filleul crédité) : ${referral.liens_utilises}
- Dont allés au bout d'un 1er tirage (conversion réelle) : ${referral.conversions_abouties}${referral.taux_conversion_pct != null ? ` (${referral.taux_conversion_pct}% des liens utilisés)` : ''}
- Parrains distincts ayant obtenu au moins une conversion : ${referral.parrains_actifs}
- Bonus parrain réclamés : ${referral.bonus_reclames} / en attente de réclamation : ${referral.bonus_en_attente}` : '- Données de parrainage indisponibles sur la période (ou aucun lien utilisé).'}

Santé technique (erreurs journalisées, pas forcément visibles par le visiteur) :
- Erreurs serveur (API) : ${serverErrors}
- Erreurs JavaScript côté client (bugs réellement rencontrés dans le navigateur) : ${clientErrors}
- Avertissements : ${warnings}

Taux de passage calculés par le serveur (fiables — utilise-les tels quels, ne les recalcule pas) :
${funnelRatesText}

Fonctionnement réel du site (faits à respecter, ne fais aucune hypothèse contraire) :
- Tirage du Tore : le visiteur écrit son intention (question ouverte) et indique s'il est un homme ou une femme, puis touche « Commencer le Tirage » ; il retourne 7 cartes et lance 6 fois une pièce ; l'analyse IA s'affiche ensuite sur tore-analysis.html. L'email n'est demandé qu'APRÈS l'analyse, jamais avant le tirage.
- 2 tirages gratuits à vie par appareil, puis abonnement unique (5 € le 1er mois puis 8 €/mois, tirages illimités). Une partie des visiteurs de tore.html a déjà utilisé ses 2 tirages gratuits.
- Les visiteurs sont anonymes : on ne peut écrire qu'aux inscrits newsletter, aux abonnés et aux personnes ayant laissé leur email après un tirage. Ne propose pas de « relancer les visiteurs récurrents » par email.
- Le formulaire propose déjà des exemples de questions cliquables et une checklist de validation en temps réel ; le site a déjà un blog, une newsletter (Brevo), des campagnes Google Ads et un suivi de conversion interne.
- Guidances individuelles en visio (30 min 30 €, 1 h 60 €), en français uniquement, réservées via Cal.com sur /guidance.
- « Pages vues » ≠ « visiteurs » : un visiteur peut voir plusieurs fois la même page (retour arrière, rechargement, reprise d'un tirage). Ne compare jamais des pages vues à des visiteurs.

Changements récents du site (pour juger un avant/après ; si un problème a déjà été traité, évalue son effet au lieu de le recommander à nouveau) :
${changelogText}

Analyse ces chiffres et donne-moi, en français, de façon concise et actionnable (utilise des puces, pas de blabla) :
1. Ce qui va bien
2. Ce qui est préoccupant ou à surveiller
3. 3 à 5 actions concrètes et priorisées pour améliorer le trafic et la conversion du site, en tenant compte du contexte (petit site indépendant, trafic encore faible, donc ne suggère pas d'analyses nécessitant un grand volume de données)

Consignes d'interprétation importantes :
- Le tunnel ci-dessus montre où les visiteurs décrochent : concentre les recommandations sur la plus grosse fuite entre deux étapes, pas sur des généralités.
- Pour le parrainage : si le taux de conversion (liens utilisés → 1er tirage terminé) est bas, c'est un signal que le parcours du filleul après clic sur le lien a un problème (pas que le programme lui-même ne marche pas) — creuse cette piste plutôt que de recommander "communiquer plus sur le parrainage" par défaut. À l'inverse, si peu de liens sont utilisés mais que ceux qui le sont convertissent bien, le problème est en amont (visibilité/incitation à partager, pas le parcours filleul).
- Ne confonds pas erreurs serveur et erreurs client : les erreurs serveur sont des incidents d'API (souvent invisibles pour le visiteur), les erreurs client sont des bugs JS vécus dans le navigateur (impact UX direct). Si les deux sont à 0 ou très faibles, ne dramatise pas une « catastrophe technique ».
- Priorise les actions sur les leviers déjà en place plutôt que d'en réinventer : le site a déjà un blog (SEO de contenu), des CTA en page d'accueil, et un suivi de conversion first-party. Ne recommande pas d'« ajouter Google Analytics / Pixel Facebook » ni d'« écrire des articles » sans vérifier ce qui existe déjà.

Sois honnête si les données sont trop limitées pour conclure quoi que ce soit de fiable — dans ce cas dis-le clairement plutôt que d'inventer des tendances. À ce volume de trafic, rappelle que le taux de rebond et le mix de canaux sont peu significatifs.

Format de la réponse :
- Titre : « # Analyse Oradia — » suivi de la période réelle indiquée plus haut. N'écris JAMAIS de texte à compléter entre crochets ([date], [X]…).
- Markdown simple uniquement : titres #, ##, ###, puces « - », **gras**. Pas de tableau, pas de ligne « --- ».
- Reste concis (environ 450 mots maximum au total) pour que la réponse ne soit jamais coupée : au plus 5 puces par section, et pour chaque action 3 sous-puces maximum.
- Un pourcentage de visiteurs ne peut pas dépasser 100 % : vérifie tes calculs.
- Quand une étape compte moins de 30 visiteurs, signale que la conclusion est fragile.
- Distingue clairement ce qui est mesuré (chiffres ci-dessus) de ce qui est une hypothèse (écris « hypothèse : »).`;

        const models = [process.env.ANTHROPIC_MODEL || 'claude-haiku-4-5', 'claude-3-5-haiku-20241022'];
        let lastErr;
        for (const model of models) {
          try {
            const aiRes = await fetch('https://api.anthropic.com/v1/messages', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json', 'x-api-key': process.env.ANTHROPIC_API_KEY, 'anthropic-version': '2023-06-01' },
              // 1200 tokens coupaient la réponse en pleine action (« - ** » final) :
              // marge relevée, la concision est demandée dans le prompt.
              // Température basse : analyse factuelle et stable d'un clic à l'autre.
              body: JSON.stringify({ model, max_tokens: 2500, temperature: 0.2, messages: [{ role: 'user', content: prompt }] }),
              signal: AbortSignal.timeout(50000)
            });
            if (!aiRes.ok) { lastErr = await aiRes.text(); continue; }
            const data = await aiRes.json();
            let content = (data.content || []).map(b => b.text || '').join('').trim();
            if (!content) { lastErr = 'Réponse vide du modèle'; continue; }
            if (data.stop_reason === 'max_tokens') {
              // Retire la dernière ligne inachevée plutôt que d'afficher un « - ** » orphelin.
              content = content.replace(/\n[^\n]*$/, '').trim() + '\n\n*(Analyse tronquée : relancez pour une version complète.)*';
            }
            return res.status(200).json({ success: true, analysis: content });
          } catch (e) { lastErr = e.message; }
        }
        return res.status(502).json({ error: 'Erreur lors de l\'analyse IA', details: lastErr });
      }

      // Le funnel et les conversions sont calculés plus haut (avant l'analyse IA)
      // pour être partagés entre la réponse GET et le prompt POST.
      if (req.method !== 'GET') return res.status(405).end();
      return res.status(200).json({
        success: true,
        range,
        traffic,
        funnel,
        funnel_precommande: funnelPrecommande,
        funnel_guidance: funnelGuidance,
        referral,
        conversions,
        logs_stats: { errors, server_errors: serverErrors, client_errors: clientErrors, warnings, total: (logs||[]).length }
      });
    }

    // ── Stats réseaux sociaux (Instagram + Facebook, via l'API Graph Meta) ──
    // Utilise un token de Page longue durée (META_PAGE_ACCESS_TOKEN) — jamais exposé
    // au client, uniquement utilisé côté serveur ici. Les métriques "reach/impressions"
    // (instagram_manage_insights) ne sont pas encore accessibles (permission avancée en
    // attente de validation Meta) : on expose ce qui est disponible sans elle — abonnés,
    // nombre de publications, likes et commentaires par publication, pour les deux
    // plateformes (elles partagent le même token de Page).
    if (path === '/social-stats' || path === '/social-stats/') {
      verifyAdminAuth(req);
      if (req.method !== 'GET') return res.status(405).end();
      const pageToken = process.env.META_PAGE_ACCESS_TOKEN;
      const igId = process.env.META_IG_BUSINESS_ID;
      const pageId = process.env.META_PAGE_ID;
      if (!pageToken || !igId) {
        return res.status(200).json({ success: false, error: 'Intégration Instagram non configurée (variables META_PAGE_ACCESS_TOKEN / META_IG_BUSINESS_ID manquantes).' });
      }

      const result = { success: true, instagram: null, facebook: null };
      const sb = createClient(process.env.SUPABASE_URL || 'https://nxzetkdozynyutlbhxdx.supabase.co', process.env.SUPABASE_SERVICE_ROLE_KEY);

      // Enregistre l'instantané du jour (idempotent, une ligne par plateforme/jour) et
      // renvoie la croissance vs. le snapshot le plus proche d'il y a 7 jours. Sert de
      // filet pour Instagram (pas d'historique fourni par l'API sans
      // instagram_manage_insights) — dégrade proprement (null) tant que la migration
      // supabase-migration-social-stats-history.sql n'est pas encore passée.
      async function snapshotAndGetGrowth(platform, followers) {
        if (followers == null) return null;
        const today = new Date().toISOString().slice(0, 10);
        try {
          await sb.from('social_stats_history').upsert({ platform, snapshot_date: today, followers }, { onConflict: 'platform,snapshot_date' });
          const weekAgo = new Date(Date.now() - 7 * 86400000).toISOString().slice(0, 10);
          const { data: past } = await sb.from('social_stats_history')
            .select('followers, snapshot_date')
            .eq('platform', platform)
            .lte('snapshot_date', weekAgo)
            .order('snapshot_date', { ascending: false })
            .limit(1)
            .maybeSingle();
          if (!past) return null;
          return followers - past.followers;
        } catch (e) {
          console.error(`[social-stats] snapshot ${platform}:`, e.message);
          return null;
        }
      }

      try {
        const accountRes = await fetch(`https://graph.facebook.com/v21.0/${igId}?fields=username,followers_count,follows_count,media_count&access_token=${pageToken}`);
        const account = await accountRes.json();
        if (account.error) throw new Error(account.error.message);

        const mediaRes = await fetch(`https://graph.facebook.com/v21.0/${igId}/media?fields=id,caption,permalink,timestamp,media_type,media_url,thumbnail_url,like_count,comments_count&limit=12&access_token=${pageToken}`);
        const mediaData = await mediaRes.json();
        if (mediaData.error) throw new Error(mediaData.error.message);
        const media = (mediaData.data || []).map(m => ({
          id: m.id,
          caption: (m.caption || '').slice(0, 140),
          permalink: m.permalink,
          timestamp: m.timestamp,
          media_type: m.media_type,
          thumbnail: m.media_type === 'VIDEO' ? m.thumbnail_url : m.media_url,
          likes: m.like_count ?? 0,
          comments: m.comments_count ?? 0
        }));
        const totals = media.reduce((acc, m) => ({ likes: acc.likes + m.likes, comments: acc.comments + m.comments }), { likes: 0, comments: 0 });
        const igGrowth7d = await snapshotAndGetGrowth('instagram', account.followers_count);

        result.instagram = {
          account: { username: account.username, followers: account.followers_count, follows: account.follows_count, media_count: account.media_count },
          media,
          totals,
          new_followers_7d: igGrowth7d,
          insights_available: false
        };
      } catch (err) {
        console.error('[social-stats] Erreur API Instagram:', err.message);
        result.instagram = { error: err.message };
      }

      if (pageId) {
        try {
          const pageRes = await fetch(`https://graph.facebook.com/v21.0/${pageId}?fields=name,fan_count,followers_count&access_token=${pageToken}`);
          const page = await pageRes.json();
          if (page.error) throw new Error(page.error.message);

          const postsRes = await fetch(`https://graph.facebook.com/v21.0/${pageId}/posts?fields=message,created_time,permalink_url,full_picture,reactions.summary(total_count),comments.summary(total_count)&limit=12&access_token=${pageToken}`);
          const postsData = await postsRes.json();
          if (postsData.error) throw new Error(postsData.error.message);
          const posts = (postsData.data || []).map(p => ({
            id: p.id,
            message: (p.message || '').slice(0, 140),
            permalink: p.permalink_url,
            timestamp: p.created_time,
            thumbnail: p.full_picture || null,
            likes: p.reactions?.summary?.total_count ?? 0,
            comments: p.comments?.summary?.total_count ?? 0
          }));
          const fbTotals = posts.reduce((acc, p) => ({ likes: acc.likes + p.likes, comments: acc.comments + p.comments }), { likes: 0, comments: 0 });

          // Insights de Page (read_insights) : noms de métriques valides en v21 — beaucoup
          // d'anciens noms (page_impressions, page_fans, page_fan_adds...) sont retirés de
          // l'API et renvoient une erreur générique "must be a valid insights metric", sans
          // lister d'alternative ; ceux-ci ont été trouvés par tâtonnement.
          let insights = null;
          try {
            const since = new Date(Date.now() - 7 * 86400000).toISOString().slice(0, 10);
            const until = new Date().toISOString().slice(0, 10);
            const metrics = 'page_daily_follows_unique,page_post_engagements,page_views_total';
            const insightsRes = await fetch(`https://graph.facebook.com/v21.0/${pageId}/insights?metric=${metrics}&period=day&since=${since}&until=${until}&access_token=${pageToken}`);
            const insightsData = await insightsRes.json();
            if (insightsData.error) throw new Error(insightsData.error.message);
            const byMetric = {};
            (insightsData.data || []).forEach(m => { byMetric[m.name] = (m.values || []).map(v => ({ date: v.end_time.slice(0, 10), value: v.value })); });
            const sum = (arr) => (arr || []).reduce((a, v) => a + (v.value || 0), 0);
            insights = {
              new_followers_7d: sum(byMetric.page_daily_follows_unique),
              engagements_7d: sum(byMetric.page_post_engagements),
              page_views_7d: sum(byMetric.page_views_total),
              daily_new_followers: byMetric.page_daily_follows_unique || [],
              daily_engagements: byMetric.page_post_engagements || [],
              daily_page_views: byMetric.page_views_total || []
            };
          } catch (err) {
            console.error('[social-stats] Erreur insights Facebook:', err.message);
          }

          result.facebook = {
            page: { name: page.name, fans: page.fan_count, followers: page.followers_count },
            posts,
            totals: fbTotals,
            insights
          };
        } catch (err) {
          console.error('[social-stats] Erreur API Facebook:', err.message);
          result.facebook = { error: err.message };
        }
      }

      return res.status(200).json(result);
    }

    // ── Sauvegarde d'une intention anonyme (visiteur sans compte) ──
    if (path === '/intentions' || path === '/intentions/') {
      if (req.method !== 'POST') return res.status(405).end();
      const body = await parseBody(req);
      const intention = (body.intention || '').trim();
      if (!intention) return res.status(400).json({ error: 'intention requise' });
      const sb = createClient(
        process.env.SUPABASE_URL || 'https://nxzetkdozynyutlbhxdx.supabase.co',
        process.env.SUPABASE_SERVICE_ROLE_KEY
      );
      const { error: iErr } = await sb.from('intentions_anonymes').insert({
        intention,
        source: 'anonyme',
        cartes: body.cartes || null
      });
      if (iErr) { console.error('[intentions_anonymes]', iErr); return res.status(500).json({ error: 'Erreur sauvegarde' }); }
      return res.status(200).json({ success: true });
    }

    // ── Webhook Brevo : synchronisation des désinscriptions newsletter ──
    // Brevo appelle ce endpoint quand un contact se désinscrit d'une campagne email.
    // URL à configurer dans Brevo > Paramètres > Webhooks : /api/admin/brevo-webhook?key=BREVO_WEBHOOK_SECRET
    if (path === '/brevo-webhook' || path === '/brevo-webhook/') {
      // Vérification du secret partagé (clé dans query param)
      const webhookKey = urlParams.get('key') || req.query?.key;
      const expectedKey = process.env.BREVO_WEBHOOK_SECRET;
      if (expectedKey && webhookKey !== expectedKey) {
        console.warn('[brevo-webhook] Clé invalide reçue');
        return res.status(401).json({ error: 'Unauthorized' });
      }

      if (req.method !== 'POST') return res.status(405).end();

      const body = await parseBody(req);
      // Brevo envoie : { event: 'unsubscribed'|'hardBounced'|'softBounced'|..., email: '...' }
      const event = body.event || '';
      const email = (body.email || '').trim().toLowerCase();
      // Nom de champ non garanti identique partout selon la doc/version Brevo — on
      // essaie les variantes connues plutôt que de dépendre d'une seule.
      const messageId = body['message-id'] || body.messageId || body.message_id || null;

      if (!email) return res.status(400).json({ error: 'email manquant' });

      const sb = createClient(
        process.env.SUPABASE_URL || 'https://nxzetkdozynyutlbhxdx.supabase.co',
        process.env.SUPABASE_SERVICE_ROLE_KEY
      );

      // Statut de livraison réel d'un envoi individuel journalisé (voir
      // logNewsletterSends/message_id, migration newsletter-sends-delivery-status) —
      // indépendant de la gestion d'abonnement ci-dessous, les deux peuvent s'appliquer
      // au même événement (ex: hardBounced marque le contact désabonné ET l'envoi
      // bounced). Sans message_id (campagnes, événements antérieurs à cette fonction-
      // nalité) il n'y a simplement rien à rattacher — pas une erreur.
      const DELIVERY_EVENTS = {
        delivered:   { field: 'delivered_at' },
        opened:      { field: 'opened_at' },
        uniqueOpened:{ field: 'opened_at' },
        click:       { field: 'clicked_at' },
        blocked:     { field: 'blocked_at', contactStatus: 'blocked' },
        softBounced: { field: 'bounced_at', bounceType: 'soft', contactStatus: 'bounced' },
        hardBounced: { field: 'bounced_at', bounceType: 'hard', contactStatus: 'bounced' }
      };
      const deliveryEvent = DELIVERY_EVENTS[event];
      if (deliveryEvent && messageId) {
        try {
          const { data: sendRow } = await sb.from('newsletter_sends')
            .select('id, contact_email, subject')
            .eq('message_id', messageId)
            .maybeSingle();
          if (sendRow) {
            // "Ne pas écraser" : delivered_at/opened_at/clicked_at ne se posent qu'une
            // fois (première occurrence) — une 2e ouverture ne doit pas repousser la
            // date de "1ère ouverture". bounced_at/blocked_at n'arrivent qu'une fois de
            // toute façon (l'envoi s'arrête là).
            const sendUpdates = { [deliveryEvent.field]: new Date().toISOString() };
            if (deliveryEvent.bounceType) sendUpdates.bounce_type = deliveryEvent.bounceType;
            await sb.from('newsletter_sends')
              .update(sendUpdates)
              .eq('id', sendRow.id)
              .is(deliveryEvent.field, null);

            // Miroir sur newsletter_contacts.last_newsletter_status, mais seulement si cet
            // envoi est bien le DERNIER connu pour ce contact (sujet identique au sujet
            // courant) — un événement tardif sur un envoi plus ancien, dépassé depuis par
            // un envoi plus récent, ne doit pas écraser le statut de ce dernier.
            if (deliveryEvent.contactStatus) {
              const emailPattern = email.replace(/[\\%_]/g, (c) => '\\' + c);
              await sb.from('newsletter_contacts')
                .update({ last_newsletter_status: deliveryEvent.contactStatus })
                .ilike('email', emailPattern)
                .eq('last_newsletter_subject', sendRow.subject);
            } else if (deliveryEvent.field === 'delivered_at') {
              const emailPattern = email.replace(/[\\%_]/g, (c) => '\\' + c);
              await sb.from('newsletter_contacts')
                .update({ last_newsletter_status: 'delivered' })
                .ilike('email', emailPattern)
                .eq('last_newsletter_subject', sendRow.subject);
            }
          }
        } catch (e) {
          console.error('[brevo-webhook] delivery tracking error:', e.message);
        }
      }

      // "blocked" traité comme un désabonnement définitif au même titre que hardBounced :
      // ça signifie que le contact est déjà sur la liste de blocage de Brevo (plainte
      // spam ou rejets répétés côté destinataire) — Brevo n'essaiera plus jamais de lui
      // délivrer un email, donc le garder "Inscrit" est trompeur et continuer à l'inclure
      // dans les envois n'a plus aucun effet. "softBounced" reste volontairement exclu
      // (souvent transitoire — boîte pleine, serveur indisponible un instant).
      if (event === 'unsubscribed' || event === 'hardBounced' || event === 'blocked') {
        const updates = {
          status: 'unsubscribed',
          brevo_synced: false,
          unsubscribed_at: new Date().toISOString()
        };
        // Match insensible à la casse (voir endpoint /unsubscribe) : indispensable
        // pour que les désinscriptions de campagne Brevo remontent bien dans Supabase,
        // même si le contact y est stocké avec des majuscules.
        const emailPattern = email.replace(/[\\%_]/g, (c) => '\\' + c);
        const { error } = await sb.from('newsletter_contacts').update(updates).ilike('email', emailPattern);
        if (error) {
          console.error('[brevo-webhook] update error:', error.message);
          return res.status(500).json({ error: 'db error' });
        }
        console.log(`[brevo-webhook] ${event} pour ${email}`);
        return res.status(200).json({ success: true, event, email });
      }

      if (deliveryEvent) return res.status(200).json({ success: true, event, email, tracked: !!messageId });

      // Événement non géré — on répond 200 pour que Brevo ne retry pas
      return res.status(200).json({ success: true, ignored: event });
    }

    // Route par défaut - liste des routes disponibles
    return res.status(200).json({
      success: true,
      message: 'API Admin - Routes disponibles',
      routes: [
        '/api/admin/auth?action=login|logout|me',
        '/api/admin/data',
        '/api/admin/contacts-export',
        '/api/admin/newsletter',
        '/api/admin/newsletter-images',
        '/api/admin/sync-brevo',
        '/api/admin/subscriptions',
        '/api/admin/mondial-relay-pickup-points'
      ]
    });
  } catch (error) {
    console.error('Admin router error:', error);
    try {
        const logSb = createClient(process.env.SUPABASE_URL || 'https://nxzetkdozynyutlbhxdx.supabase.co', process.env.SUPABASE_SERVICE_ROLE_KEY);
        await logSb.from('system_logs').insert({ level: 'error', source: 'api/admin', path: req.url, method: req.method, status_code: error.statusCode || 500, message: error.message, details: { stack: error.stack?.slice(0,300) } });
    } catch (_) {}
    return res.status(500).json({ error: 'Erreur serveur' });
  }
};

// ============ FONCTIONS MONDIAL RELAY ============

/**
 * Calcule le hash Security selon la doc Mondial Relay WSI4_PointRelais_Recherche
 */
function calculateSecurity(payload, privateKey) {
  // Ordre exact des paramètres selon doc WSI4_PointRelais_Recherche
  const securityString = [
    payload.Enseigne,
    payload.Pays,
    payload.NumPointRelais || '',
    payload.Ville || '',
    payload.CP || '',
    payload.Latitude || '',
    payload.Longitude || '',
    payload.Taille || '',
    payload.Poids || '',
    payload.Action,
    payload.DelaiEnvoi || '',
    payload.RayonRecherche || '',
    payload.NombreResultats || '',
    payload.TypeActivite || '',
    payload.NACE || ''
  ].join('') + privateKey;
  
  // Hash MD5 en majuscules selon doc Mondial Relay
  const hash = crypto.createHash('md5').update(securityString, 'utf8').digest('hex').toUpperCase();
  
  return hash;
}

/**
 * Génère le body SOAP XML pour WSI4_PointRelais_Recherche
 */
function generateSOAPBody(payload) {
  return `<?xml version="1.0" encoding="utf-8"?>
<soap:Envelope xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xmlns:xsd="http://www.w3.org/2001/XMLSchema" xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/">
  <soap:Body>
    <WSI4_PointRelais_Recherche xmlns="http://www.mondialrelay.fr/webservice/">
      <Enseigne>${payload.Enseigne}</Enseigne>
      <Pays>${payload.Pays}</Pays>
      <NumPointRelais>${payload.NumPointRelais || ''}</NumPointRelais>
      <Ville>${payload.Ville || ''}</Ville>
      <CP>${payload.CP || ''}</CP>
      <Latitude>${payload.Latitude || ''}</Latitude>
      <Longitude>${payload.Longitude || ''}</Longitude>
      <Taille>${payload.Taille || ''}</Taille>
      <Poids>${payload.Poids || ''}</Poids>
      <Action>${payload.Action}</Action>
      <DelaiEnvoi>${payload.DelaiEnvoi || ''}</DelaiEnvoi>
      <RayonRecherche>${payload.RayonRecherche || ''}</RayonRecherche>
      <NombreResultats>${payload.NombreResultats || ''}</NombreResultats>
      <TypeActivite>${payload.TypeActivite || ''}</TypeActivite>
      <NACE>${payload.NACE || ''}</NACE>
      <Security>${payload.Security}</Security>
    </WSI4_PointRelais_Recherche>
  </soap:Body>
</soap:Envelope>`;
}

/**
 * Appel réel à l'API Mondial Relay
 */
async function callMondialRelayAPI(postalCode, country) {
  const payload = {
    Enseigne: MONDIAL_RELAY_ENSEIGNE,
    Pays: country,
    NumPointRelais: '',
    Ville: '',
    CP: postalCode,
    Latitude: '',
    Longitude: '',
    Taille: '', // Vide par défaut selon doc
    Poids: '',
    Action: '24R', // Point Relais L
    DelaiEnvoi: '0',
    RayonRecherche: '',
    NombreResultats: '20',
    TypeActivite: '',
    NACE: ''
  };

  // Calculer le Security hash
  const security = calculateSecurity(payload, MONDIAL_RELAY_PRIVATE_KEY);
  payload.Security = security;

  // Générer le body SOAP XML
  const soapBody = generateSOAPBody(payload);

  const response = await fetch(MONDIAL_RELAY_API1_URL, {
    method: 'POST',
    headers: {
      'Content-Type': 'text/xml; charset=utf-8',
      'SOAPAction': 'http://www.mondialrelay.fr/webservice/WSI4_PointRelais_Recherche',
      'MessageType': 'CALL'
    },
    body: soapBody
  });

  console.log(`API Mondial Relay - Status: ${response.status} ${response.statusText}`);

  if (!response.ok) {
    throw new Error(`API Mondial Relay HTTP error: ${response.status} ${response.statusText}`);
  }

  const xmlResponse = await response.text();
  
  // Parser la réponse XML et convertir en JSON
  return parseMondialRelayResponse(xmlResponse);
}

/**
 * Parser la réponse XML de Mondial Relay
 */
async function parseMondialRelayResponse(xmlResponse) {
  const parser = new xml2js.Parser({
    explicitArray: false,
    ignoreAttrs: false,
    mergeAttrs: true
  });

  const parsedData = await parser.parseStringPromise(xmlResponse);

  // Récupérer WSI4_PointRelais_RechercheResult avec les variants SOAP possibles
  const result = 
    parsedData?.['soap:Envelope']?.['soap:Body']?.WSI4_PointRelais_RechercheResponse?.WSI4_PointRelais_RechercheResult
    || parsedData?.['soap12:Envelope']?.['soap12:Body']?.WSI4_PointRelais_RechercheResponse?.WSI4_PointRelais_RechercheResult
    || parsedData?.soap?.Envelope?.Body?.WSI4_PointRelais_RechercheResponse?.WSI4_PointRelais_RechercheResult;

  if (!result) {
    throw new Error('No WSI4_PointRelais_RechercheResult node found');
  }

  const details = result?.PointsRelais?.PointRelais_Details;
  if (!details) {
    throw new Error('No PointRelais_Details node found');
  }

  console.log('Structure trouvée: PointsRelais.PointRelais_Details');

  // Gérer les variantes: objet unique ou tableau
  const pointsArray = Array.isArray(details) ? details : [details];

  // Vérifier les STAT dans chaque point relais (robuste avec trim)
  const invalidStat = pointsArray.find(
    p => String(p?.STAT || '').trim() && String(p.STAT).trim() !== '0'
  );
  if (invalidStat) {
    throw new Error(`Erreur métier Mondial Relay - STAT: ${invalidStat.STAT}`);
  }

  const mappedPoints = pointsArray
    .filter(point => point && point.Num && point.LgAdr1)
    .map(point => ({
      id: point.Num || '',
      name: point.LgAdr1 || '',
      address1: point.LgAdr1 || '',
      // LgAdr2/3/4 sont chacune une ligne distincte (max 32 car.) : on les concatène
      // pour ne pas perdre d'information quand l'adresse du point relais tient sur plusieurs lignes
      address2: [point.LgAdr2, point.LgAdr3, point.LgAdr4].filter(Boolean).join(', '),
      postalCode: point.CP || '',
      city: point.Ville || '',
      country: point.Pays || 'FR',
      latitude: point.Latitude ? parseFloat(point.Latitude) : null,
      longitude: point.Longitude ? parseFloat(point.Longitude) : null
    }));

  return mappedPoints;
}

/**
 * Recherche les points relais via API Mondial Relay
 */
async function searchPickupPoints(postalCode, country) {
  try {
    const points = await callMondialRelayAPI(postalCode, country);
    console.log(`Recherche points relais pour ${postalCode}, ${country}: ${points.length} trouvés`);
    return points;
  } catch (error) {
    console.error('Erreur API Mondial Relay:', error.message);
    throw error;
  }
}

/**
 * Interroge le suivi détaillé Mondial Relay (WSI2_TracingColisDetaille_Liste)
 * pour un lot de numéros d'expédition, et renvoie ceux qui sont marqués livrés.
 * Security = MD5(Enseigne + Expedition + Langue + ClePrivee).toUpperCase()
 */
async function trackMondialRelayShipments(trackingNumbers) {
  const expedition = trackingNumbers.join(';');
  const langue = 'FR';
  const securityString = MONDIAL_RELAY_ENSEIGNE + expedition + langue + MONDIAL_RELAY_PRIVATE_KEY;
  const security = crypto.createHash('md5').update(securityString, 'utf8').digest('hex').toUpperCase();

  const soapBody = `<?xml version="1.0" encoding="utf-8"?>
<soap:Envelope xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xmlns:xsd="http://www.w3.org/2001/XMLSchema" xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/">
  <soap:Body>
    <WSI2_TracingColisDetaille_Liste xmlns="http://www.mondialrelay.fr/webservice/">
      <Enseigne>${MONDIAL_RELAY_ENSEIGNE}</Enseigne>
      <Expedition>${expedition}</Expedition>
      <Langue>${langue}</Langue>
      <Security>${security}</Security>
    </WSI2_TracingColisDetaille_Liste>
  </soap:Body>
</soap:Envelope>`;

  const response = await fetch(MONDIAL_RELAY_API1_URL, {
    method: 'POST',
    headers: {
      'Content-Type': 'text/xml; charset=utf-8',
      'SOAPAction': 'http://www.mondialrelay.fr/webservice/WSI2_TracingColisDetaille_Liste',
      'MessageType': 'CALL'
    },
    body: soapBody
  });

  if (!response.ok) {
    throw new Error(`API Mondial Relay (tracing) HTTP error: ${response.status} ${response.statusText}`);
  }

  const xmlResponse = await response.text();
  const parser = new xml2js.Parser({ explicitArray: false, ignoreAttrs: false, mergeAttrs: true });
  const parsedData = await parser.parseStringPromise(xmlResponse);

  const result =
    parsedData?.['soap:Envelope']?.['soap:Body']?.WSI2_TracingColisDetaille_ListeResponse?.WSI2_TracingColisDetaille_ListeResult
    || parsedData?.['soap12:Envelope']?.['soap12:Body']?.WSI2_TracingColisDetaille_ListeResponse?.WSI2_TracingColisDetaille_ListeResult
    || parsedData?.soap?.Envelope?.Body?.WSI2_TracingColisDetaille_ListeResponse?.WSI2_TracingColisDetaille_ListeResult;

  if (!result) {
    throw new Error('No WSI2_TracingColisDetaille_ListeResult node found');
  }

  const expeditionsRaw = result?.Tracing_Detaille_Result?.Expedition;
  const expeditions = !expeditionsRaw ? [] : (Array.isArray(expeditionsRaw) ? expeditionsRaw : [expeditionsRaw]);

  // Un colis est considéré "livré" si l'un de ses événements de suivi contient
  // un libellé évoquant la livraison (la doc Mondial Relay liste plusieurs
  // libellés français possibles selon le type de livraison).
  const delivered = new Set();
  for (const exp of expeditions) {
    const num = exp?.NumeroExpedition || exp?.Numero;
    if (!num) continue;
    const tracesRaw = exp?.Traces?.Trace;
    const traces = !tracesRaw ? [] : (Array.isArray(tracesRaw) ? tracesRaw : [tracesRaw]);
    const isDelivered = traces.some(t => /livr/i.test(t?.Libelle || ''));
    if (isDelivered) delivered.add(String(num));
  }

  return delivered;
}

/**
 * Vérifie les commandes "expédiées" et marque automatiquement comme "livrées"
 * celles dont le suivi Mondial Relay indique une livraison effectuée.
 * Appelé quotidiennement par GitHub Actions (secret CRON_SECRET).
 */
async function checkMondialRelayDeliveries(supabase, res) {
  if (!MONDIAL_RELAY_ENSEIGNE || !MONDIAL_RELAY_PRIVATE_KEY) {
    return res.status(200).json({ success: true, checked: 0, delivered: 0, message: 'Mondial Relay non configuré' });
  }

  const { data: shipped, error } = await supabase
    .from('preorders')
    .select('id, tracking_number')
    .eq('shipping_status', 'shipped')
    .not('tracking_number', 'is', null);
  if (error) throw error;

  if (!shipped || shipped.length === 0) {
    return res.status(200).json({ success: true, checked: 0, delivered: 0 });
  }

  const trackingNumbers = shipped.map(o => o.tracking_number).filter(Boolean);

  let deliveredSet;
  try {
    deliveredSet = await trackMondialRelayShipments(trackingNumbers);
  } catch (e) {
    console.error('[Cron] Erreur suivi Mondial Relay:', e.message);
    return res.status(200).json({ success: false, checked: trackingNumbers.length, delivered: 0, error: e.message });
  }

  let deliveredCount = 0;
  for (const order of shipped) {
    if (deliveredSet.has(String(order.tracking_number))) {
      const { error: updateError } = await supabase
        .from('preorders')
        .update({ shipping_status: 'delivered', delivered_at: new Date().toISOString() })
        .eq('id', order.id);
      if (!updateError) deliveredCount++;
    }
  }

  return res.status(200).json({ success: true, checked: trackingNumbers.length, delivered: deliveredCount });
}

/**
 * Handler pour la recherche de points relais Mondial Relay
 */
async function handleMondialRelayPickupPoints(req, res) {
  if (req.method !== 'GET') {
    return res.status(405).json({
      success: false,
      error: 'Method not allowed',
      message: 'Méthode non autorisée'
    });
  }

  if (!MONDIAL_RELAY_ENSEIGNE || !MONDIAL_RELAY_PRIVATE_KEY) {
    console.error('Configuration Mondial Relay manquante:', {
      ENSEIGNE: !!MONDIAL_RELAY_ENSEIGNE,
      PRIVATE_KEY: !!MONDIAL_RELAY_PRIVATE_KEY
    });
    return res.status(500).json({
      success: false,
      error: 'Configuration Error',
      message: 'Service Mondial Relay non configuré correctement'
    });
  }

  try {
    const { postalCode, country = 'FR' } = req.query;

    // 4 chiffres minimum (codes postaux suisses/belges), 5 pour la France.
    if (!postalCode || postalCode.length < 4) {
      return res.status(400).json({
        success: false,
        error: 'Bad Request',
        message: 'Code postal invalide'
      });
    }

    const points = await searchPickupPoints(postalCode, country);

    return res.status(200).json({
      success: true,
      points
    });
  } catch (error) {
    console.error('Erreur recherche points relais:', error.message);

    return res.status(500).json({
      success: false,
      error: 'Service error',
      message: 'Une erreur est survenue lors de la recherche des points relais'
    });
  }
}

