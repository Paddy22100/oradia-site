// api/fenetre/index.js
// Routeur unifié pour la fenêtre d'observation
// POST /api/fenetre/activation  → active une fenêtre + email immédiat
// POST /api/fenetre/close        → cron : envoie emails de clôture
// POST /api/fenetre/survey       → reçoit le questionnaire de synchronicité

import { createClient } from '@supabase/supabase-js';
import jwt from 'jsonwebtoken';
import { classerRetour } from '../../lib/retours-classification.js';
import { normaliserTags, jaccard, ESPOIRS } from '../../lib/ressenti-stats.js';
import { genererTemoin } from '../../lib/temoin.js';
import { verifierIntention } from '../../lib/intention-check.js';
import { getClientIP, hitRateLimit } from '../../lib/rate-limit.js';
import { waitUntil } from '@vercel/functions';

const supabase = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_SERVICE_ROLE_KEY
);

// Sources de hasard considérées comme quantique vérifié (valides pour l'étude scientifique).
const QUANTUM_SOURCES = ['anu', 'outshift'];

const BREVO_API_KEY = process.env.BREVO_API_KEY;
const FROM_EMAIL = 'oracle@oradia.fr';
const FROM_NAME = 'Oracle Oradia';

const corsHeaders = {
  'Access-Control-Allow-Origin': process.env.FRONTEND_URL || 'https://oradia.fr',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type'
};

function setCORS(res) {
  Object.entries(corsHeaders).forEach(([k, v]) => res.setHeader(k, v));
}

// Un "Gateway Timeout" de Supabase (observé en prod le 2026-09-12, en même temps que sur
// api/tirages/send-email.js — probablement plusieurs crons qui sollicitent Supabase à
// quelques secondes d'intervalle) est transitoire mais peut durer plus qu'un seul court
// délai : une unique retentative après 1,5s s'est révélée insuffisante lors d'un incident
// récurrent. Jusqu'à 2 retentatives avec un délai croissant (1,5s puis 3s), sans changer
// le comportement si l'erreur persiste malgré tout (elle remonte telle quelle).
async function withGatewayTimeoutRetry(queryFn, maxRetries = 2, delaysMs = [1500, 3000]) {
  let result = await queryFn();
  let attempt = 0;
  while (result.error && /gateway timeout/i.test(result.error.message || '') && attempt < maxRetries) {
    await new Promise(r => setTimeout(r, delaysMs[attempt] ?? delaysMs[delaysMs.length - 1]));
    result = await queryFn();
    attempt++;
  }
  return result;
}

// Vérifie si un email est déjà abonné à la liste newsletter Brevo.
// En cas d'erreur/timeout, retourne false pour ne pas bloquer l'envoi.
async function isBrevoSubscribed(email) {
  try {
    const r = await fetch(`https://api.brevo.com/v3/contacts/${encodeURIComponent(email)}`, {
      headers: { 'api-key': BREVO_API_KEY }
    });
    if (!r.ok) return false;
    const contact = await r.json();
    const listId = parseInt(process.env.BREVO_NEWSLETTER_LIST_ID || '5');
    return Array.isArray(contact.listIds) && contact.listIds.includes(listId);
  } catch { return false; }
}

// ============ ACTIVATION ============
async function handleActivation(req, res) {
  let body;
  try {
    if (req.body && typeof req.body === 'object') {
      body = req.body;
    } else if (req.body && typeof req.body === 'string') {
      body = JSON.parse(req.body);
    } else if (typeof req.json === 'function') {
      body = await req.json();
    } else {
      body = JSON.parse(await streamToString(req));
    }
  } catch {
    return res.status(400).json({ success: false, message: 'Invalid JSON' });
  }

  const { email, intention, cards, attentionPoints, durationDays, observationText, qrngSource, synthese, lang, sessionId } = body;

  if (!email || !durationDays) {
    return res.status(400).json({ success: false, message: 'email et durationDays requis' });
  }

  // Normaliser la source du tirage : source quantique vérifiée (ANU, Outshift) telle
  // quelle, sinon 'fallback'. Seules les sources quantiques sont valides pour l'étude.
  const normalizedQrngSource = QUANTUM_SOURCES.includes(qrngSource) ? qrngSource : 'fallback';

  const closesAt = new Date(Date.now() + durationDays * 24 * 60 * 60 * 1000);

  // 1. Stocker dans Supabase
  const { data: row, error } = await supabase
    .from('observation_windows')
    .insert({
      email,
      intention: intention || '',
      cards: cards || [],
      attention_points: attentionPoints || [],
      duration_days: durationDays,
      closes_at: closesAt.toISOString(),
      qrng_source: normalizedQrngSource,
      synthese: synthese || null,
      lang: lang === 'en' ? 'en' : 'fr', // langue de l'email de clôture et du questionnaire
      // Identifiant de session générique (js/page-tracker.js), transmis tel quel si présent —
      // relie cette fenêtre à sa session de l'étude rétrocausalité (lib/retro-stats.js),
      // jamais utilisé comme identité (pas de PII dedans).
      session_id: (typeof sessionId === 'string' && sessionId.trim()) ? sessionId.trim().slice(0, 100) : null,
      // response_token généré automatiquement par la DB (DEFAULT gen_random_uuid())
    })
    .select('id')
    .single();

  if (error) {
    console.error('[fenetre] Supabase error:', error);
    return res.status(500).json({ success: false, message: 'Erreur de stockage' });
  }

  // 2. Plus d'email séparé - les données seront envoyées avec l'email du tirage
  // La fenêtre d'observation est maintenant incluse dans l'email complet du tirage
  // Note : response_token disponible après migration supabase-migration-synchronicity.sql

  return res.status(200).json({ success: true, closesAt: closesAt.toISOString() });
}

// ============ CLOSE (CRON) ============
async function handleClose(req, res) {
  // Sécurité : accepter uniquement les appels Vercel Cron ou un token admin
  const authHeader = req.headers['authorization'] || '';
  if (
    req.headers['x-vercel-cron'] !== '1' &&
    authHeader !== `Bearer ${process.env.CRON_SECRET}`
  ) {
    return res.status(401).json({ error: 'Unauthorized' });
  }

  // Récupérer les fenêtres arrivées à terme dans les 96 dernières heures, email non envoyé.
  // Fenêtre de 96h (4 jours) : tolère qu'un passage quotidien du cron soit manqué sans
  // perdre définitivement l'envoi. Le filtre gte(closes_at, cutoff) évite quand même
  // d'envoyer rétroactivement aux fenêtres fermées depuis longtemps (le texte du mail
  // dit « vos jours viennent de s'achever », il ne doit pas partir des semaines trop tard).
  const now = new Date();
  const cutoffWindow = new Date(now.getTime() - 96 * 60 * 60 * 1000).toISOString();
  const { data: windows, error } = await withGatewayTimeoutRetry(() => supabase
    .from('observation_windows')
    .select('*, response_token')
    .lte('closes_at', now.toISOString())
    .gte('closes_at', cutoffWindow)
    .is('closing_email_sent_at', null)
    .limit(50));

  if (error) {
    console.error('[fenetre] Supabase error:', error);
    return res.status(500).json({ error: error.message });
  }

  if (!windows || windows.length === 0) {
    return res.status(200).json({ processed: 0 });
  }

  let sent = 0;
  for (const win of windows) {
    try {
      // response_token disponible seulement après migration synchronicity
      const alreadySub = await isBrevoSubscribed(win.email);
      const emailHTML = buildClosingEmail(win, win.response_token || null, alreadySub);

      await fetch('https://api.brevo.com/v3/smtp/email', {
        method: 'POST',
        headers: {
          'api-key': BREVO_API_KEY,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          sender: { name: FROM_NAME, email: FROM_EMAIL },
          to: [{ email: win.email }],
          subject: closingEmailSubject(win.lang),
          htmlContent: emailHTML,
        }),
      });

      await supabase
        .from('observation_windows')
        .update({ closing_email_sent_at: new Date().toISOString() })
        .eq('id', win.id);

      sent++;
    } catch (err) {
      console.error(`[fenetre] Failed for ${win.email}:`, err.message);
    }
  }

  return res.status(200).json({ processed: sent });
}

// ============ SURVEY ============
async function handleSurvey(req, res) {
  let body;
  try {
    if (req.body && typeof req.body === 'object') body = req.body;
    else if (req.body && typeof req.body === 'string') body = JSON.parse(req.body);
    else if (typeof req.json === 'function') body = await req.json();
    else body = JSON.parse(await streamToString(req));
  } catch {
    return res.status(400).json({ success: false, message: 'Invalid JSON' });
  }

  const { token, score, types, resonance, etat, temoignage, consent } = body;

  if (!token || !score) {
    return res.status(400).json({ success: false, message: 'token et score requis' });
  }

  // Vérifier que le token existe et récupérer l'observation_window_id
  const { data: win, error: winErr } = await supabase
    .from('observation_windows')
    .select('id, response_token')
    .eq('response_token', token)
    .single();

  if (winErr || !win) {
    return res.status(404).json({ success: false, message: 'Token invalide ou expiré' });
  }

  // Insérer les réponses (upsert : si déjà répondu on met à jour)
  const { error: insertErr } = await supabase
    .from('synchronicity_responses')
    .upsert({
      response_token:        token,
      observation_window_id: win.id,
      score_synchronicites:  parseInt(score, 10),
      types_synchronicites:  Array.isArray(types) ? types : [],
      resonance_tirage:      resonance || null,
      etat_interieur:        etat || null,
      temoignage:            temoignage || null,
      consent_publication:   consent === true && !!(temoignage && String(temoignage).trim()),
    }, { onConflict: 'response_token' });

  if (insertErr) {
    console.error('[fenetre/survey] Supabase error:', insertErr);
    return res.status(500).json({ success: false, message: 'Erreur de stockage' });
  }

  // Classement du texte libre par IA (passé / futur / les deux...). Best-effort : un échec ne
  // bloque jamais la réponse ; le dashboard permet de classer plus tard.
  if (temoignage && String(temoignage).trim()) {
    try {
      const c = await classerRetour(temoignage);
      if (c) {
        await supabase.from('synchronicity_responses').update({
          orientation_temporelle: c.orientation, tags: c.tags, classified_at: new Date().toISOString()
        }).eq('response_token', token);
      }
    } catch (_) { /* non bloquant */ }
  }

  return res.status(200).json({ success: true });
}

// ============ RÉSONANCE IMMÉDIATE ============
// Note de 1 à 10 donnée juste après l'analyse du tirage — distincte de l'étude
// des synchronicités (qui, elle, mesure ce qui est observé dans les jours suivants).
// Anonyme, pas d'auth requise : même logique que l'activation de fenêtre.
async function handleResonance(req, res) {
  let body;
  try {
    if (req.body && typeof req.body === 'object') body = req.body;
    else if (req.body && typeof req.body === 'string') body = JSON.parse(req.body);
    else if (typeof req.json === 'function') body = await req.json();
    else body = JSON.parse(await streamToString(req));
  } catch {
    return res.status(400).json({ success: false, message: 'Invalid JSON' });
  }

  const { score, intention, cards, qrngSource, email } = body;
  const scoreInt = parseInt(score, 10);
  if (!Number.isFinite(scoreInt) || scoreInt < 1 || scoreInt > 10) {
    return res.status(400).json({ success: false, message: 'score requis (1 à 10)' });
  }

  const { error } = await supabase.from('resonance_immediate').insert({
    score: scoreInt,
    intention: (intention || '').slice(0, 2000),
    cards: Array.isArray(cards) ? cards : [],
    qrng_source: QUANTUM_SOURCES.includes(qrngSource) ? qrngSource : 'fallback',
    email: email || null,
  });

  if (error) {
    // Migration pas encore exécutée : ne pas casser l'expérience utilisateur pour autant.
    console.error('[fenetre/resonance] Supabase error:', error.message);
    return res.status(200).json({ success: false, message: 'Non enregistré' });
  }

  return res.status(200).json({ success: true });
}

// ============ CONTRÔLE D'INTENTION (avant le tirage) ============
// POST /api/fenetre/intention-check { intention, lang } -> { success, ok, verdict, reformulation }
// Un petit appel IA juge si l'intention est une vraie question ouverte (voir lib/intention-check.js).
// Fail-open partout : limite atteinte, interrupteur coupé ou panne => ok:true, jamais de blocage.
// Interrupteur : INTENTION_CHECK_ENABLED=0. Plafond global : INTENTION_CHECK_DAILY_CAP (défaut 500).
// Panne du contrôle d'intention : trace dans system_logs (onglet Surveillance du dashboard, niveau
// erreur) et mail à contact@oradia.fr. Anti-rafale : au plus 1 ligne de log par minute et 1 mail
// par heure, pour qu'une longue panne ne noie ni les logs ni la boîte mail. Ne lève jamais.
async function signalerPanneIntention(raison) {
  try {
    const message = `Contrôle d'intention indisponible : les visiteurs voient « Réessayez dans un instant » et ne peuvent plus lancer de tirage. ${raison || ''}`.trim();
    const log = await hitRateLimit(supabase, { bucket: 'intention-panne-log', key: 'all', windowSeconds: 60, max: 1 });
    if (log.allowed) {
      await supabase.from('system_logs').insert({
        level: 'error', source: 'intention-check', method: 'POST', path: '/api/fenetre/intention-check',
        status_code: 503, message, details: { raison: raison || null, coupe_circuit: 'INTENTION_CHECK_ENABLED=0 dans Vercel, puis redéployer' }
      });
    }
    const mail = await hitRateLimit(supabase, { bucket: 'intention-panne-mail', key: 'all', windowSeconds: 3600, max: 1 });
    if (!mail.allowed || !process.env.BREVO_API_KEY) return;
    await fetch('https://api.brevo.com/v3/smtp/email', {
      method: 'POST',
      headers: { 'api-key': process.env.BREVO_API_KEY, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        sender: { name: 'Oradia Système', email: 'contact@oradia.fr' },
        to: [{ email: 'contact@oradia.fr' }],
        subject: '⚠️ Oradia — Contrôle d\'intention en panne : les tirages sont bloqués',
        htmlContent: `
          <p>Le contrôle IA de l'intention avant le tirage ne répond plus.</p>
          <p><strong>Conséquence :</strong> les visiteurs voient « Réessayez dans un instant » et ne peuvent plus lancer de tirage tant que la panne dure.</p>
          <p><strong>Raison :</strong> ${String(raison || 'inconnue').replace(/[<>&]/g, c => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;' }[c]))}</p>
          <p><strong>Pour rouvrir les tirages tout de suite :</strong> dans Vercel, ajoutez la variable d'environnement <code>INTENTION_CHECK_ENABLED</code> avec la valeur <code>0</code>, puis redéployez. Le formulaire repasse au contrôle local seul. Remettez-la à <code>1</code> (ou supprimez-la) une fois la panne terminée.</p>
          <p><a href="https://vercel.com/paddy22100s-projects/oradia-site/settings/environment-variables">→ Ouvrir les variables Vercel</a></p>
          <p>Le détail est dans le dashboard, onglet Surveillance (source <code>intention-check</code>). Ce mail est envoyé au plus une fois par heure.</p>`
      }),
      signal: AbortSignal.timeout(8000)
    });
  } catch (e) {
    console.warn('[fenetre/intention-check] signalement de panne échoué:', e.message);
  }
}

async function handleIntentionCheck(req, res) {
  const passer = { success: true, ok: true, verdict: 'ok', reformulation: null };
  let body;
  try {
    if (req.body && typeof req.body === 'object') body = req.body;
    else if (req.body && typeof req.body === 'string') body = JSON.parse(req.body);
    else if (typeof req.json === 'function') body = await req.json();
    else body = JSON.parse(await streamToString(req));
  } catch {
    return res.status(400).json({ success: false, message: 'Invalid JSON' });
  }
  const intention = String(body.intention || '').trim().slice(0, 500);
  if (intention.length < 3) return res.status(200).json(passer);
  if (process.env.INTENTION_CHECK_ENABLED === '0') return res.status(200).json(passer);

  const parIp = await hitRateLimit(supabase, { bucket: 'intention-ip', key: getClientIP(req), windowSeconds: 86400, max: 15 });
  if (!parIp.allowed) return res.status(200).json(passer);
  const global = await hitRateLimit(supabase, { bucket: 'intention-global', key: 'all', windowSeconds: 86400, max: parseInt(process.env.INTENTION_CHECK_DAILY_CAP || '500', 10) });
  if (!global.allowed) return res.status(200).json(passer);

  const r = await verifierIntention({ intention, lang: body.lang === 'en' ? 'en' : 'fr' });
  if (r.indisponible === true) waitUntil(signalerPanneIntention(r.raison));
  // indisponible : l'appel IA a réellement échoué (panne, lenteur, réponse illisible). Le navigateur
  // demande alors de réessayer. Limites atteintes et interrupteur coupé passent sans cet indicateur.
  return res.status(200).json({ success: true, ok: r.ok, verdict: r.verdict, reformulation: r.reformulation, indisponible: r.indisponible === true });
}

// ============ RESSENTI / ALIGNEMENT ============
// POST /api/fenetre/ressenti : complète, en plusieurs étapes, la ligne d'un tirage dans
// ressenti_alignement (ressenti, tonalité de l'analyse, jugement, lecture choisie).
// Anonyme : aucun email, aucun texte libre. Un échec ne casse jamais l'expérience.
async function handleRessenti(req, res) {
  let body;
  try {
    if (req.body && typeof req.body === 'object') body = req.body;
    else if (req.body && typeof req.body === 'string') body = JSON.parse(req.body);
    else if (typeof req.json === 'function') body = await req.json();
    else body = JSON.parse(await streamToString(req));
  } catch {
    return res.status(400).json({ success: false, message: 'Invalid JSON' });
  }

  const drawId = String(body.drawId || '');
  if (!/^d_[a-z0-9]{8,40}$/.test(drawId)) {
    return res.status(400).json({ success: false, message: 'drawId invalide' });
  }

  const patch = {};
  if (body.ressentiTags !== undefined) patch.ressenti_tags = normaliserTags(body.ressentiTags, 3);
  if (typeof body.avantLecture === 'boolean') patch.ressenti_avant_lecture = body.avantLecture;
  if (body.analyseTags !== undefined) patch.analyse_tags = normaliserTags(body.analyseTags, 3);
  if (['oui', 'en_partie', 'non'].includes(body.alignementDeclare)) patch.alignement_declare = body.alignementDeclare;
  if (['A', 'B', 'C'].includes(body.lectureChoisie)) patch.lecture_choisie = body.lectureChoisie;
  if (body.altShown === true) patch.alt_readings_shown = true;
  if (ESPOIRS.includes(body.espoir)) patch.espoir = body.espoir;
  // « Aucun mot ne convient » : choix délibéré, compté à part (mesure la couverture du vocabulaire).
  if (body.ressentiAucun === true) { patch.ressenti_aucun = true; patch.ressenti_tags = []; }
  else if (patch.ressenti_tags && patch.ressenti_tags.length) patch.ressenti_aucun = false;
  if (typeof body.sessionId === 'string' && body.sessionId.trim()) patch.session_id = body.sessionId.trim().slice(0, 100);
  patch.qrng_source = QUANTUM_SOURCES.includes(body.qrngSource) ? body.qrngSource : 'fallback';
  patch.lang = body.lang === 'en' ? 'en' : 'fr';

  // L'alignement objectif est calculé ici, jamais fourni par le navigateur.
  const { data: existant } = await supabase
    .from('ressenti_alignement')
    .select('ressenti_tags, analyse_tags, temoin_at')
    .eq('draw_id', drawId)
    .maybeSingle();
  const fusion = { ...(existant || {}), ...patch };
  const t = fusion.ressenti_tags || [];
  const a = fusion.analyse_tags || [];
  patch.alignement_objectif = t.length && a.length ? Number(jaccard(t, a).toFixed(3)) : null;
  patch.updated_at = new Date().toISOString();

  const { error } = await supabase
    .from('ressenti_alignement')
    .upsert({ draw_id: drawId, ...patch }, { onConflict: 'draw_id' });
  if (error) {
    // Migration pas encore exécutée : ne pas casser l'expérience utilisateur pour autant.
    console.error('[fenetre/ressenti] Supabase error:', error.message);
    return res.status(200).json({ success: false, message: 'Non enregistré' });
  }

  // Analyse témoin : générée en arrière-plan, la personne n'attend rien et ne la voit jamais.
  if (body.temoin === true && process.env.TEMOIN_ENABLED !== '0') {
    try { waitUntil(declencherTemoin(req, drawId, body, fusion, existant)); }
    catch (e) { console.warn('[fenetre/ressenti] témoin non lancé:', e.message); }
  }
  return res.status(200).json({ success: true });
}

// Génère l'analyse témoin (voir lib/temoin.js) avec des garde-fous de coût : une seule fois par tirage,
// seulement après une lecture déposée, seulement pour un tirage quantique, plafonds par IP et par jour,
// interrupteur TEMOIN_ENABLED=0. Un échec laisse temoin_at renseigné sans tonalités : la ligne est
// simplement ignorée par les statistiques, sans nouvelle tentative.
async function declencherTemoin(req, drawId, body, fusion, existant) {
  try {
    if (!QUANTUM_SOURCES.includes(fusion.qrng_source)) return;
    if (!(fusion.ressenti_tags || []).length) return;
    if (existant && existant.temoin_at) return;
    const intention = String(body.intention || '').trim().slice(0, 2000);
    if (intention.length < 3) return;

    const parIp = await hitRateLimit(supabase, { bucket: 'temoin-ip', key: getClientIP(req), windowSeconds: 86400, max: 12 });
    if (!parIp.allowed) return;
    const global = await hitRateLimit(supabase, { bucket: 'temoin-global', key: 'all', windowSeconds: 86400, max: parseInt(process.env.TEMOIN_DAILY_CAP || '200', 10) });
    if (!global.allowed) { console.warn('[fenetre/ressenti] plafond journalier des analyses témoins atteint'); return; }

    const { data: pris } = await supabase
      .from('ressenti_alignement')
      .update({ temoin_at: new Date().toISOString() })
      .eq('draw_id', drawId)
      .is('temoin_at', null)
      .select('draw_id');
    if (!pris || !pris.length) return; // une autre requête s'en charge déjà

    const gender = ['homme', 'femme'].includes(body.gender) ? body.gender : 'neutre';
    const t = await genererTemoin({ intention, gender, lang: body.lang === 'en' ? 'en' : 'fr' });
    await supabase
      .from('ressenti_alignement')
      .update({ temoin_tags: normaliserTags(t.tags, 3), temoin_cards: t.cartes, updated_at: new Date().toISOString() })
      .eq('draw_id', drawId);
  } catch (e) {
    console.warn('[fenetre/ressenti] témoin non généré:', e.message);
  }
}

// ============ EMAIL TEMPLATES ============
// Plus d'email d'activation - les données sont incluses dans l'email du tirage

// Mêmes libellés que FAMILY_LABELS (lib/tore-deck.js), dupliqués ici pour éviter un
// import CommonJS depuis ce fichier en ES modules.
const FAMILY_LABELS_FENETRE = {
  emotions: 'Émotions', besoins: 'Besoins', actions: 'Actions',
  archetypes: 'Archétypes', revelations: 'Révélations', memoire_cosmos: 'Mémoire Cosmos',
  transmutations: 'Transmutations', transmutation: 'Transmutation'
};
const FAMILY_LABELS_FENETRE_EN = {
  emotions: 'Emotions', besoins: 'Needs', actions: 'Actions',
  archetypes: 'Archetypes', revelations: 'Revelations', memoire_cosmos: 'Cosmic Memory',
  transmutations: 'Transmutations', transmutation: 'Transmutation'
};

// Email de clôture d'une fenêtre d'observation, dans la langue de la fenêtre
// (observation_windows.lang : 'en' si activée depuis /en/tore-analysis.html).
function closingEmailSubject(lang) {
  return lang === 'en'
    ? `Rudy from Oradia - Your observation window is closing, what did you perceive?`
    : `Rudy d'Oradia - Votre fenêtre d'observation se referme, qu'avez-vous perçu ?`;
}

function buildClosingEmail(win, responseToken, isSubscribed = false) {
  const en = win.lang === 'en';
  const familyLabel = f => (en ? FAMILY_LABELS_FENETRE_EN : FAMILY_LABELS_FENETRE)[f] || f || '';
  const T = en ? {
    bannerImg: 'https://oradia.fr/images/medias/bandeau_mail_fenetre_observation-en.webp', bannerAlt: 'Observation window — ORADIA',
    h1: 'Your observation window is closing, what did you perceive?',
    sub: `Your ${win.duration_days} day${win.duration_days > 1 ? 's' : ''} of observation have just come to an end`,
    recall: 'Reminder of your draw', synth: 'Summary of your draw',
    intro: 'Here are a few questions to close this window mindfully:',
    q1: 'What resonated, even quietly, during these days?',
    q2: 'Was there a conversation, an image, a moment that echoed your intention?',
    q3: 'If nothing obvious appeared, what inside you may have shifted?',
    observing: 'You were observing',
    study: 'Your observations are valuable. By answering 5 quick questions,<br>you contribute to a study on synchronicities and retrocausality.',
    studyBtn: 'Share my experience (5 min)', anon: 'Anonymous · No personal data is stored',
    surveyUrl: 'https://oradia.fr/en/synchronicite.html', drawUrl: 'https://oradia.fr/en/tore.html', drawBtn: 'Make a new draw',
    preImg: 'https://oradia.fr/images/medias/banniere-facebook-en.webp', preAlt: 'Oradia Oracle — Pre-orders open',
    preKicker: 'Pre-orders open', preTitle: 'The Oradia Oracle', preSub: '64 cards · Booklet · Initiatory tale · Handcrafted coin', preBtn: 'Pre-order',
    nl: "By the way: you're not subscribed to the Oradia newsletter — this email was simply sent to you after your observation window. To receive my next messages:",
    nlBtn: 'Subscribe to the newsletter', nlUrl: 'https://oradia.fr/en/index.html#footer-newsletter-section',
    gratitude: 'With gratitude,', founder: 'Founder of Oradia',
    footer: "You're receiving this email because you activated an observation window on oradia.fr."
  } : {
    bannerImg: 'https://oradia.fr/images/medias/bandeau_mail_fenetre_observation.webp', bannerAlt: "Fenêtre d'observation — ORADIA",
    h1: "Votre fenêtre d'observation se referme, qu'avez-vous perçu ?",
    sub: `Vos ${win.duration_days} jour${win.duration_days > 1 ? 's' : ''} d'observation viennent de s'achever`,
    recall: 'Rappel de votre tirage', synth: 'Synthèse de votre tirage',
    intro: 'Voici quelques questions pour clore cette fenêtre avec conscience :',
    q1: "Qu'est-ce qui a résonné, même discrètement, pendant ces jours&nbsp;?",
    q2: "Y a-t-il eu une conversation, une image, un moment qui a fait écho à votre intention&nbsp;?",
    q3: "Si rien d'apparent n'est apparu, qu'est-ce qui, en vous, a peut-être bougé&nbsp;?",
    observing: 'Vous observiez',
    study: 'Vos observations ont de la valeur. En répondant à 5 questions rapides,<br>vous contribuez à une étude sur les synchronicités et la rétrocausalité.',
    studyBtn: 'Partager mon vécu (5 min)', anon: "Anonyme · Aucune donnée personnelle n'est stockée",
    surveyUrl: 'https://oradia.fr/synchronicite.html', drawUrl: 'https://oradia.fr/tore.html', drawBtn: 'Faire un nouveau tirage',
    preImg: 'https://oradia.fr/images/medias/banniere-facebook.webp', preAlt: 'Oracle Oradia — Précommandes ouvertes',
    preKicker: 'Précommandes ouvertes', preTitle: "L'Oracle Oradia", preSub: '64 cartes · Livret · Conte initiatique · Pièce artisanale', preBtn: 'Précommander',
    nl: "Au fait : tu n'es pas inscrit·e à la newsletter Oradia, cet email t'a simplement été envoyé suite à ta fenêtre d'observation. Pour recevoir mes prochains messages :",
    nlBtn: "S'inscrire à la newsletter", nlUrl: 'https://oradia.fr/#footer-newsletter-section',
    gratitude: 'Avec gratitude,', founder: "Fondateur d'Oradia",
    footer: "Tu reçois cet email car tu as activé une fenêtre d'observation sur oradia.fr."
  };
  const attentionHTML = (win.attention_points || [])
    .map(p => `<li style="margin-bottom:10px;color:#e9e7df;line-height:1.7;">${escapeHtml(p)}</li>`)
    .join('');

  // Rappel des cartes tirées — sans ça, l'utilisateur qui reçoit ce mail plusieurs
  // jours après son tirage ne se souvient souvent plus de son contenu, ce qui
  // n'incite pas à répondre au questionnaire de clôture.
  const cardsHTML = Array.isArray(win.cards) && win.cards.length
    ? win.cards.map(c => `<span style="display:inline-block;background:rgba(212,175,55,0.1);border:1px solid rgba(212,175,55,0.3);border-radius:20px;padding:6px 14px;margin:3px;font-family:'Cormorant Garamond',Georgia,serif;font-size:14px;color:#f0c75e;">${escapeHtml(familyLabel(c.family))} — ${escapeHtml(c.name || '')}</span>`).join('')
    : '';

  // Gabarit recalqué sur le design désormais commun aux emails ORADIA
  // (mail d'analyse / confirmations / bienvenue) — Palier 3 #17 :
  // structure en <table> pleine largeur, fond dégradé #0a1628→#051428,
  // bordure dorée fine, image d'en-tête, polices Cormorant Garamond + Lora.
  return `<!DOCTYPE html>
<html lang="${en ? 'en' : 'fr'}">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <link href="https://fonts.googleapis.com/css2?family=Cormorant+Garamond:wght@300;400;600;700&family=Lora:ital,wght@0,400;0,600;1,400&family=Dancing+Script:wght@700&display=swap" rel="stylesheet">
</head>
<body style="margin:0;padding:0;width:100%;background:#0a1830;">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" background="https://oradia.fr/images/oradia-hero-4k.webp" style="width:100%;min-width:100%;background-image:url('https://oradia.fr/images/oradia-hero-4k.webp');background-size:cover;background-position:center;background-repeat:no-repeat;background-color:#0a1830;margin:0;padding:0;">
    <tr>
      <td align="center" style="padding:48px 20px;">

        <!-- Container principal -->
        <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="max-width:600px;background:linear-gradient(160deg, #16294a 0%, #0d1d38 45%, #0a1830 100%);border:1px solid rgba(212,175,55,0.5);border-radius:18px;box-shadow:0 0 60px rgba(212,175,55,0.18), 0 12px 40px rgba(0,0,0,0.5);overflow:hidden;">

          <!-- Filet lumineux supérieur -->
          <tr><td style="height:3px;background:linear-gradient(90deg, transparent, #f0c75e 40%, #fff4d0 50%, #f0c75e 60%, transparent);line-height:3px;font-size:0;">&nbsp;</td></tr>

          <!-- Header avec image -->
          <tr>
            <td align="center" style="padding:0;position:relative;">
              <div style="position:relative;width:100%;height:200px;overflow:hidden;">
                <img src="${T.bannerImg}" alt="${T.bannerAlt}" width="600" style="display:block;width:100%;height:auto;max-height:220px;object-fit:cover;border:0;">
                <div style="position:absolute;top:0;left:0;right:0;bottom:0;background:linear-gradient(180deg, rgba(13,29,56,0) 0%, rgba(13,29,56,0.35) 60%, rgba(13,29,56,0.75) 100%);"></div>
              </div>
            </td>
          </tr>

          <!-- Titre principal -->
          <tr>
            <td align="center" style="padding:32px 40px 24px 40px;">
              <h1 style="margin:0;color:#ffe9a8;font-family:'Cormorant Garamond',Georgia,serif;font-size:28px;font-weight:400;line-height:1.3;letter-spacing:1px;text-transform:uppercase;text-shadow:0 0 24px rgba(240,199,94,0.45);">
                ${T.h1}
              </h1>
              <div style="width:80px;height:2px;background:linear-gradient(90deg, transparent 0%, #f0c75e 50%, transparent 100%);margin:20px auto;border-radius:2px;"></div>
              <p style="margin:0;color:#d8bf72;font-family:'Lora',Georgia,serif;font-size:15px;font-style:italic;line-height:1.6;letter-spacing:0.5px;">
${T.sub}
              </p>
            </td>
          </tr>

          <!-- Corps du message -->
          <tr>
            <td style="padding:0 40px 32px 40px;">

              ${win.intention ? `<p style="margin:0 0 16px 0;color:#f5e7a1;font-family:'Lora',Georgia,serif;font-style:italic;font-size:15px;line-height:1.7;text-align:center;">«&nbsp;${escapeHtml(win.intention)}&nbsp;»</p>` : ''}

              ${cardsHTML ? `<p style="margin:0 0 8px 0;color:#f0c75e;font-family:'Lora',Georgia,serif;font-size:11px;letter-spacing:0.15em;text-transform:uppercase;text-align:center;">${T.recall}</p>
              <p style="margin:0 0 20px 0;text-align:center;">${cardsHTML}</p>` : ''}

              ${win.synthese ? `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin:0 0 28px;background:rgba(212,175,55,0.05);border-left:3px solid rgba(212,175,55,0.5);border-radius:0 10px 10px 0;">
                <tr><td style="padding:16px 20px;">
                  <p style="margin:0 0 6px;color:#f0c75e;font-family:'Lora',Georgia,serif;font-size:10px;letter-spacing:0.15em;text-transform:uppercase;">${T.synth}</p>
                  <p style="margin:0;color:#e9e7df;font-family:'Lora',Georgia,serif;font-size:14px;line-height:1.75;">${escapeHtml(win.synthese)}</p>
                </td></tr>
              </table>` : ''}

              <p style="margin:0 0 20px 0;color:#d1d5db;font-family:'Lora',Georgia,serif;font-size:15px;line-height:1.9;text-align:center;">
                ${T.intro}
              </p>

              <!-- Encadré questions -->
              <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin:0 0 24px;background:linear-gradient(145deg, rgba(212,175,55,0.10), rgba(212,175,55,0.04));border:1px solid rgba(212,175,55,0.4);border-radius:14px;">
                <tr>
                  <td align="center" style="padding:26px 28px;text-align:center;">
                    <p style="margin:0 0 16px 0;color:#fbe6b6;font-family:'Lora',Georgia,serif;font-size:14px;line-height:1.8;font-style:italic;">${T.q1}</p>
                    <p style="margin:0 0 16px 0;color:#fbe6b6;font-family:'Lora',Georgia,serif;font-size:14px;line-height:1.8;font-style:italic;">${T.q2}</p>
                    <p style="margin:0;color:#fbeeb6;font-family:'Lora',Georgia,serif;font-size:14px;line-height:1.8;font-style:italic;">${T.q3}</p>
                  </td>
                </tr>
              </table>

              ${attentionHTML ? `
              <!-- Encadré "Vous observiez" -->
              <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin:0 0 28px;background:linear-gradient(145deg, rgba(26,54,93,0.5), rgba(212,175,55,0.05));border:1px solid rgba(212,175,55,0.3);border-radius:14px;">
                <tr>
                  <td align="center" style="padding:22px 28px;text-align:center;">
                    <p style="margin:0 0 14px;color:#f0c75e;font-family:'Lora',Georgia,serif;font-size:11px;letter-spacing:0.15em;text-transform:uppercase;">${T.observing}</p>
                    <ul style="margin:0;padding:0;list-style:none;">${attentionHTML}</ul>
                  </td>
                </tr>
              </table>` : ''}

              <!-- CTA Questionnaire synchronicité -->
              ${responseToken ? `
              <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin:0 0 16px;">
                <tr>
                  <td style="background:linear-gradient(145deg, rgba(42,82,152,0.28), rgba(212,175,55,0.06));border:1px solid rgba(212,175,55,0.35);border-radius:14px;padding:22px 24px;text-align:center;">
                    <p style="margin:0 0 14px;color:#e8e4d4;font-family:'Lora',Georgia,serif;font-size:14px;line-height:1.7;">
                      ${T.study}
                    </p>
                    <a href="${T.surveyUrl}?token=${responseToken}" style="display:inline-block;background:linear-gradient(135deg, #3a6bb0 0%, #5a8fd8 100%);color:#ffffff;font-family:'Lora',Georgia,serif;font-size:14px;font-weight:600;text-decoration:none;padding:14px 28px;border-radius:8px;letter-spacing:0.5px;border:1px solid rgba(150,190,255,0.5);box-shadow:0 4px 16px rgba(90,143,216,0.35);">
                      ${T.studyBtn}
                    </a>
                    <p style="margin:12px 0 0;color:#9ca3af;font-family:'Lora',Georgia,serif;font-size:11px;font-style:italic;">
                      ${T.anon}
                    </p>
                  </td>
                </tr>
              </table>
              ` : ''}

              <!-- CTA Nouveau tirage -->
              <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin:8px 0 32px;">
                <tr>
                  <td align="center" style="padding:0;">
                    <a href="${T.drawUrl}" style="display:inline-block;background:linear-gradient(135deg, #d4af37 0%, #f0c75e 100%);color:#0a1628;font-family:'Lora',Georgia,serif;font-size:15px;font-weight:600;text-decoration:none;padding:16px 32px;border-radius:4px;letter-spacing:0.5px;box-shadow:0 4px 12px rgba(212,175,55,0.3);">
                      ${T.drawBtn}
                    </a>
                  </td>
                </tr>
              </table>

              <!-- Séparateur -->
              <div style="width:100%;height:1px;background:linear-gradient(90deg, transparent 0%, rgba(212,175,55,0.3) 50%, transparent 100%);margin:0 0 32px 0;"></div>

              <!-- Bandeau précommande -->
              <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin:0 0 24px;border:1px solid rgba(212,175,55,0.35);border-radius:14px;">
                <tr><td style="padding:0;line-height:0;font-size:0;">
                  <img src="${T.preImg}" alt="${T.preAlt}" width="600" style="display:block;width:100%;height:auto;border:0;border-radius:14px 14px 0 0;">
                </td></tr>
                <tr><td style="background:linear-gradient(135deg,rgba(212,175,55,0.12),rgba(212,175,55,0.06));padding:24px 32px;text-align:center;border-radius:0 0 14px 14px;">
                  <p style="margin:0 0 6px;color:rgba(212,175,55,0.55);font-family:'Lora',Georgia,serif;font-size:11px;letter-spacing:0.4em;text-transform:uppercase;">${T.preKicker}</p>
                  <p style="margin:0 0 6px;color:#f0c75e;font-family:'Cormorant Garamond',Georgia,serif;font-size:20px;font-weight:600;">${T.preTitle}</p>
                  <p style="margin:0 0 16px;color:#c8c0a8;font-family:'Lora',Georgia,serif;font-size:13px;line-height:1.6;">${T.preSub}</p>
                  <a href="https://oradia.fr/precommande-oracle.html" style="display:inline-block;background:linear-gradient(135deg,#d4af37,#f5e7a1);color:#0a192f;text-decoration:none;padding:12px 32px;border-radius:50px;font-weight:700;font-size:13px;letter-spacing:0.05em;font-family:'Lora',Georgia,serif;">${T.preBtn}</a>
                </td></tr>
              </table>

            </td>
          </tr>

          ${isSubscribed ? '' : `<tr><td style="padding:0 24px 16px;">
            <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" background="https://oradia.fr/images/medias/newsletter_image.webp" style="border:1px solid rgba(212,175,55,0.3);border-radius:14px;background-image:url('https://oradia.fr/images/medias/newsletter_image.webp');background-size:cover;background-position:center top;">
              <tr><td align="center" style="padding:32px 28px;text-align:center;background:linear-gradient(135deg,rgba(4,14,30,0.88) 0%,rgba(5,20,40,0.82) 100%);border-radius:13px;">
                <p style="margin:0 0 18px;color:#c8c0a8;font-family:'Lora',Georgia,serif;font-size:13px;line-height:1.75;">${T.nl}</p>
                <a href="${T.nlUrl}" style="display:inline-block;background:linear-gradient(135deg,#d4af37,#f5e7a1);color:#0a192f;text-decoration:none;padding:12px 28px;border-radius:50px;font-weight:700;font-size:13px;letter-spacing:0.05em;font-family:'Lora',Georgia,serif;">${T.nlBtn}</a>
              </td></tr>
            </table>
          </td></tr>`}

          <!-- Signature -->
          <tr>
            <td align="center" style="padding:36px 40px 28px; border-top:1px solid rgba(212,175,55,0.15); text-align:center;">
              <p style="margin:0 0 6px;color:#c8c0a8;font-size:13px;font-style:italic;opacity:0.7;font-family:Georgia,serif;">${T.gratitude}</p>
              <p style="margin:0 0 4px;color:#d4af37;font-size:52px;font-family:'Dancing Script','Brush Script MT','Apple Chancery',cursive;font-weight:700;line-height:1.1;letter-spacing:0.01em;">Rudy</p>
              <p style="margin:0 0 16px;color:#c8c0a8;font-size:11px;letter-spacing:0.2em;text-transform:uppercase;opacity:0.55;font-family:Georgia,serif;">${T.founder}</p>
              <p style="margin:0 0 20px;text-align:center;">
                <span style="display:inline-block;width:32px;height:1px;background:linear-gradient(90deg,transparent,rgba(212,175,55,0.4));vertical-align:middle;"></span>
                <span style="display:inline-block;width:5px;height:5px;background:#d4af37;border-radius:50%;opacity:0.45;vertical-align:middle;margin:0 8px;"></span>
                <span style="display:inline-block;width:32px;height:1px;background:linear-gradient(90deg,rgba(212,175,55,0.4),transparent);vertical-align:middle;"></span>
              </p>
              <p style="margin:0 0 14px;"><a href="https://oradia.fr" style="color:#d4af37;text-decoration:none;font-size:13px;letter-spacing:0.08em;font-family:Georgia,serif;">oradia.fr</a></p>
              <table role="presentation" cellpadding="0" cellspacing="0" border="0" align="center" style="margin:0 auto;"><tr><td style="padding:0 7px;"><a href="https://www.facebook.com/profile.php?id=61591590952794" target="_blank"><img src="https://oradia.fr/images/medias/icon-facebook.webp" alt="Facebook" width="34" height="34" style="display:block;width:34px;height:34px;border:0;"></a></td><td style="padding:0 7px;"><a href="https://instagram.com/oradia_oracle_officiel" target="_blank"><img src="https://oradia.fr/images/medias/icon-instagram.webp" alt="Instagram" width="34" height="34" style="display:block;width:34px;height:34px;border:0;"></a></td><td style="padding:0 7px;"><a href="https://www.youtube.com/@oradiafr" target="_blank"><img src="https://oradia.fr/images/medias/icon-youtube.webp" alt="YouTube" width="34" height="34" style="display:block;width:34px;height:34px;border:0;"></a></td></tr></table>
            </td>
          </tr>

          <!-- Footer -->
          <tr>
            <td style="padding:20px 40px;background:rgba(5,10,20,0.6);border-top:1px solid rgba(212,175,55,0.1);text-align:center;">
              <p style="margin:0;color:#9ca3af;font-family:'Lora',Georgia,serif;font-size:11px;line-height:1.6;opacity:0.5;">
                ${T.footer}
              </p>
            </td>
          </tr>

        </table>
      </td>
    </tr>
  </table>
</body>
</html>`;
}

// ============ UTILITAIRES ============
function escapeHtml(text) {
  if (!text) return '';
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;');
}

function streamToString(stream) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    stream.on('data', c => chunks.push(c));
    stream.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    stream.on('error', reject);
  });
}

// ============ ROUTEUR PRINCIPAL ============
export default async function handler(req, res) {
  setCORS(res);

  if (req.method === 'OPTIONS') return res.status(200).end();

  const path = req.url?.split('?')[0] || '';

  try {
    if (path.includes('intention-check')) {
      if (req.method !== 'POST') return res.status(405).json({ success: false });
      return await handleIntentionCheck(req, res);
    }

    if (path.includes('activation')) {
      if (req.method !== 'POST') return res.status(405).json({ success: false });
      return await handleActivation(req, res);
    }

    if (path.includes('close')) {
      if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });
      return await handleClose(req, res);
    }

    if (path.includes('survey')) {
      if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });
      return await handleSurvey(req, res);
    }

    if (path.includes('ressenti')) {
      if (req.method !== 'POST') return res.status(405).json({ success: false });
      return await handleRessenti(req, res);
    }

    if (path.includes('resonance')) {
      if (req.method !== 'POST') return res.status(405).json({ success: false });
      return await handleResonance(req, res);
    }

    // GET /api/fenetre/window?token=<uuid>
    // Retourne les données publiques de la fenêtre (cards, intention, duration_days) sans email
    if (path.includes('window') && req.method === 'GET') {
      const token = new URL(req.url, 'https://oradia.fr').searchParams.get('token');
      if (!token) return res.status(400).json({ error: 'Token requis' });
      const { data: win, error } = await supabase
        .from('observation_windows')
        .select('cards, intention, duration_days, closes_at, attention_points')
        .eq('response_token', token)
        .maybeSingle();
      if (error || !win) return res.status(404).json({ error: 'Fenêtre introuvable' });
      return res.status(200).json({ success: true, window: win });
    }

    // POST /api/fenetre/test-preview → envoie un mail de clôture de test à contact@oradia.fr
    if (path.includes('test-preview')) {
      const authHeader = req.headers['authorization'] || '';
      const rawToken = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : '';
      let isAuthorized = rawToken === process.env.CRON_SECRET || rawToken === process.env.ADMIN_SECRET;
      if (!isAuthorized && rawToken) {
        try {
          const decoded = jwt.verify(rawToken, process.env.ADMIN_SESSION_SECRET);
          isAuthorized = decoded.type === 'admin';
        } catch (_) {}
      }
      if (!isAuthorized) return res.status(401).json({ error: 'Non autorisé' });
      const testWin = {
        email: 'contact@oradia.fr',
        duration_days: 14,
        closes_at: new Date().toISOString(),
        intention: 'Trouver ma voie professionnelle et oser ce changement',
        attention_points: ['Les signes liés à un changement de direction', 'Les rencontres ou conversations inattendues', 'Les rêves et images récurrentes']
      };
      // ?lang=en : aperçu de la version anglaise (bouton « Test EN » de l'onglet Mails).
      const testLang = (req.query && req.query.lang === 'en') || /[?&]lang=en\b/.test(req.url || '') ? 'en' : 'fr';
      if (testLang === 'en') {
        testWin.lang = 'en';
        testWin.intention = 'Find my professional path and dare to make this change';
        testWin.attention_points = ['Signs of a change of direction', 'Unexpected encounters or conversations', 'Recurring dreams and images'];
      }
      const emailHTML = buildClosingEmail(testWin, 'TOKEN-TEST-EXEMPLE-1234');
      const brevoRes = await fetch('https://api.brevo.com/v3/smtp/email', {
        method: 'POST',
        headers: { 'api-key': BREVO_API_KEY, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          sender: { name: FROM_NAME, email: FROM_EMAIL },
          to: [{ email: 'contact@oradia.fr' }],
          subject: testWin.lang === 'en' ? '[TEST] ' + closingEmailSubject('en') : '[TEST] Votre fenêtre d\'observation se referme, qu\'avez-vous perçu ?',
          htmlContent: emailHTML
        })
      });
      if (!brevoRes.ok) { const t = await brevoRes.text(); throw new Error(`Brevo ${brevoRes.status}: ${t}`); }
      return res.status(200).json({ success: true, sentTo: 'contact@oradia.fr' });
    }

    // POST /api/fenetre/send-closing → envoi manuel (admin) du mail de clôture pour une fenêtre précise
    // Distinct du cron handleClose : pas de fenêtre de 48h, fonctionne même si déjà envoyé (renvoi volontaire).
    if (path.includes('send-closing')) {
      if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });
      const authHeader = req.headers['authorization'] || '';
      const rawToken = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : '';
      let isAuthorized = false;
      if (rawToken) {
        try {
          const decoded = jwt.verify(rawToken, process.env.ADMIN_SESSION_SECRET);
          isAuthorized = decoded.type === 'admin';
        } catch (_) {}
      }
      if (!isAuthorized) return res.status(401).json({ error: 'Non autorisé' });

      let body;
      try {
        body = req.body && typeof req.body === 'object' ? req.body : JSON.parse(await streamToString(req));
      } catch {
        return res.status(400).json({ error: 'Invalid JSON' });
      }
      const { id } = body;
      if (!id) return res.status(400).json({ error: 'id requis' });

      const { data: win, error: fetchErr } = await supabase
        .from('observation_windows')
        .select('*, response_token')
        .eq('id', id)
        .maybeSingle();
      if (fetchErr || !win) return res.status(404).json({ error: 'Fenêtre introuvable' });

      const alreadySubManual = await isBrevoSubscribed(win.email);
      const emailHTML = buildClosingEmail(win, win.response_token || null, alreadySubManual);
      const brevoRes = await fetch('https://api.brevo.com/v3/smtp/email', {
        method: 'POST',
        headers: { 'api-key': BREVO_API_KEY, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          sender: { name: FROM_NAME, email: FROM_EMAIL },
          to: [{ email: win.email }],
          subject: closingEmailSubject(win.lang),
          htmlContent: emailHTML,
        })
      });
      if (!brevoRes.ok) { const t = await brevoRes.text(); throw new Error(`Brevo ${brevoRes.status}: ${t}`); }

      await supabase
        .from('observation_windows')
        .update({ closing_email_sent_at: new Date().toISOString() })
        .eq('id', id);

      return res.status(200).json({ success: true, sentTo: win.email });
    }

    return res.status(404).json({ success: false, error: 'Route non trouvée' });
  } catch (err) {
    console.error('[fenetre] Error:', err);
    return res.status(500).json({ success: false, error: 'Erreur serveur' });
  }
}
