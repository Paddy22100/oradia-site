// lib/intention-alert.js
// Alertes du contrôle d'intention (voir lib/intention-check.js) : chaque incident est
//  1. inscrit dans system_logs (onglet Surveillance du dashboard), avec une limite de fréquence ;
//  2. envoyé par mail à contact@oradia.fr, avec une limite de fréquence par type d'incident.
//
// Types d'incident :
//  - panne          : l'appel à l'IA échoue (panne, délai, réponse illisible). Détecté par le serveur.
//  - injoignable    : la fonction du site ne répond pas du tout. Détecté par le NAVIGATEUR du visiteur,
//                     signalé à une autre fonction du site (/api/admin/track) puisque la première est
//                     justement celle qui est en panne.
//  - plafond_global : le plafond quotidien d'appels est atteint (le tirage passe alors sans contrôle IA).
//  - plafond_ip     : une adresse a atteint son plafond quotidien (usage anormal possible).
//
// Mail de secours : si Brevo refuse ou ne répond pas, l'échec est inscrit dans Surveillance et l'envoi
// est retenté 5 minutes plus tard à l'incident suivant, jusqu'à ce qu'un mail parte réellement.
// Ne lève jamais d'exception : un échec d'alerte ne doit jamais gêner un visiteur.
'use strict';
const { hitRateLimit } = require('./rate-limit.js');

const COUPE_CIRCUIT = "Pour rouvrir les tirages tout de suite : dans Vercel, ajoutez la variable d'environnement INTENTION_CHECK_ENABLED avec la valeur 0, puis redéployez. Remettez-la à 1 (ou supprimez-la) une fois la panne terminée.";

const TYPES = {
  panne: {
    niveau: 'error', logSec: 60, mailSec: 3600,
    titre: "Contrôle d'intention en panne : les tirages sont bloqués",
    resume: "Le contrôle IA de l'intention avant le tirage ne répond plus. Les visiteurs voient « Réessayez dans un instant » et ne peuvent plus lancer de tirage tant que la panne dure.",
    action: COUPE_CIRCUIT
  },
  injoignable: {
    niveau: 'error', logSec: 60, mailSec: 3600,
    titre: "Contrôle d'intention injoignable : les tirages sont bloqués",
    resume: "Le navigateur d'un visiteur n'a pas pu joindre la fonction du site qui contrôle l'intention (fonction hors service, coupure réseau côté serveur ou réponse trop lente). Les visiteurs voient « Réessayez dans un instant » et ne peuvent plus lancer de tirage.",
    action: COUPE_CIRCUIT + " Vérifiez aussi l'état du déploiement sur Vercel."
  },
  plafond_global: {
    niveau: 'warning', logSec: 3600, mailSec: 86400,
    titre: "Plafond quotidien du contrôle d'intention atteint",
    resume: "Le plafond quotidien d'appels du contrôle d'intention est atteint. Jusqu'à la fin de la fenêtre de 24 h glissantes, les tirages passent SANS contrôle IA (seul le contrôle local de la forme de la phrase reste actif).",
    action: "Si c'est un vrai pic de fréquentation, augmentez la variable Vercel INTENTION_CHECK_DAILY_CAP (défaut 500). Sinon, il peut s'agir d'un usage abusif : consultez la table api_rate_limits dans Supabase (bucket intention-ip, colonne key = adresse)."
  },
  plafond_ip: {
    niveau: 'warning', logSec: 600, mailSec: 86400,
    titre: "Une adresse a atteint son plafond du contrôle d'intention",
    resume: "Une adresse a dépassé son plafond quotidien d'appels du contrôle d'intention. Ses tirages passent sans contrôle IA jusqu'à la fin de la fenêtre. Cela peut être un usage abusif ou automatisé.",
    action: "Consultez la table api_rate_limits dans Supabase (bucket intention-ip, colonne key = adresse) pour identifier l'adresse."
  }
};

function echapper(s) {
  return String(s == null ? '' : s).replace(/[<>&]/g, c => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;' }[c]));
}

async function mailDejaEnvoye(supabase, type, mailSec) {
  try {
    const depuis = new Date(Date.now() - mailSec * 1000).toISOString();
    const { count, error } = await supabase.from('api_rate_limits')
      .select('id', { count: 'exact', head: true })
      .eq('bucket', 'alerte-mail-' + type).gte('created_at', depuis);
    if (error) return false; // en cas de doute, on laisse la limite d'essais faire son travail
    return (count || 0) > 0;
  } catch { return false; }
}

async function envoyerMail(def, type, raison) {
  const apiKey = process.env.BREVO_API_KEY;
  if (!apiKey) return { ok: false, erreur: 'BREVO_API_KEY absente' };
  try {
    const resp = await fetch('https://api.brevo.com/v3/smtp/email', {
      method: 'POST',
      headers: { 'api-key': apiKey, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        sender: { name: 'Oradia Système', email: 'contact@oradia.fr' },
        to: [{ email: 'contact@oradia.fr' }],
        subject: (def.niveau === 'error' ? '⚠️ Oradia — ' : 'Oradia — ') + def.titre,
        htmlContent: `
          <p>${echapper(def.resume)}</p>
          <p><strong>Détail :</strong> ${echapper(raison || 'non précisé')}</p>
          <p><strong>Que faire :</strong> ${echapper(def.action)}</p>
          <p><a href="https://vercel.com/paddy22100s-projects/oradia-site/settings/environment-variables">→ Ouvrir les variables Vercel</a></p>
          <p style="color:#777;font-size:12px;">Le détail est dans le dashboard, onglet Surveillance (source intention-check). Ce mail est envoyé au plus ${def.mailSec >= 86400 ? 'une fois par jour' : 'une fois par heure'} pour ce type d'incident.</p>`
      }),
      signal: AbortSignal.timeout(8000)
    });
    if (!resp.ok) return { ok: false, erreur: 'Brevo a répondu ' + resp.status };
    return { ok: true };
  } catch (e) {
    return { ok: false, erreur: 'Brevo injoignable : ' + String(e && e.message || e).slice(0, 120) };
  }
}

async function signalerIncident({ supabase, type, raison }) {
  try {
    const def = TYPES[type];
    if (!def || !supabase) return;
    const detail = raison ? String(raison).slice(0, 300) : null;

    const log = await hitRateLimit(supabase, { bucket: 'alerte-log-' + type, key: 'all', windowSeconds: def.logSec, max: 1 });
    if (log.allowed) {
      await supabase.from('system_logs').insert({
        level: def.niveau, source: 'intention-check', method: 'POST', path: '/api/fenetre/intention-check',
        status_code: def.niveau === 'error' ? 503 : 429,
        message: `${def.titre}. ${detail || ''}`.trim(),
        details: { type, raison: detail, que_faire: def.action }
      });
    }

    if (await mailDejaEnvoye(supabase, type, def.mailSec)) return;
    // Au plus un essai d'envoi toutes les 5 minutes : si Brevo est en panne, on ne le martèle pas.
    const essai = await hitRateLimit(supabase, { bucket: 'alerte-essai-' + type, key: 'all', windowSeconds: 300, max: 1 });
    if (!essai.allowed) return;

    const r = await envoyerMail(def, type, detail);
    if (r.ok) {
      await supabase.from('api_rate_limits').insert({ bucket: 'alerte-mail-' + type, key: 'sent' });
    } else {
      await supabase.from('system_logs').insert({
        level: 'error', source: 'intention-check', method: 'POST', path: '/api/fenetre/intention-check', status_code: 502,
        message: `Alerte « ${def.titre} » : mail à contact@oradia.fr NON envoyé (${r.erreur}). Nouvel essai dans 5 minutes si l'incident continue.`,
        details: { type, raison: detail, erreur_mail: r.erreur }
      });
    }
  } catch (e) {
    console.warn('[intention-alert] signalement échoué:', e && e.message);
  }
}

module.exports = { signalerIncident, TYPES };
