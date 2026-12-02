// lib/retours-classification.js
// Classement par IA des témoignages libres du questionnaire de fin de fenêtre d'observation
// (table synchronicity_responses). Sert l'étude de rétrocausalité : le texte évoque-t-il
// plutôt le passé, le futur, les deux, ou aucun des deux comme influence sur le présent ?
// Ne reçoit QUE le texte : jamais d'e-mail ni d'identité. Ne lève jamais d'exception.

const ORIENTATIONS = ['passe', 'futur', 'les_deux', 'aucune', 'incertain'];
const TAGS = [
  'synchronicite_observee',   // un fait précis, un hasard signifiant est rapporté
  'pas_de_synchronicite',     // la personne dit n'en avoir pas vu / ne pas en chercher
  'resonance_analyse',        // lien explicite avec le texte de l'analyse du tirage
  'detachement_conscience',   // lâcher-prise, observation, conscientisation
  'reve_corps_emotion',       // rêve, ressenti corporel, émotion
  'remarque_protocole'        // remarque sur la fenêtre d'observation, sa durée, le questionnaire
];

function buildPrompt(texte) {
  return `Tu classes un court témoignage laissé par un participant à une étude ouverte sur la synchronicité et la rétrocausalité (un tirage d'oracle, puis une "fenêtre d'observation" de quelques jours).

Question de recherche : le participant décrit-il une influence du PASSÉ sur ce qu'il vit (événement antérieur, souvenir, cause passée), du FUTUR sur ce qu'il vit (anticipation confirmée, "j'écris mon futur", effet qui précède sa cause), des DEUX, ou d'aucun des deux ?

Règles :
- Ne te prononce que sur ce que le texte dit explicitement ou très clairement. Si c'est ambigu : "incertain". Si le texte ne parle pas de temporalité : "aucune".
- Ne devine rien sur la personne. N'invente rien.
- "les_deux" seulement si le texte porte clairement les deux directions.

Réponds UNIQUEMENT par un objet JSON, sans texte autour :
{"orientation":"passe|futur|les_deux|aucune|incertain","tags":[...],"justification":"une phrase courte"}
Valeurs possibles de "tags" (zéro, un ou plusieurs) : ${TAGS.join(', ')}.

Témoignage :
"""
${String(texte).slice(0, 3000)}
"""`;
}

function extractJson(text) {
  const t = String(text || '');
  const a = t.indexOf('{'), b = t.lastIndexOf('}');
  if (a < 0 || b <= a) return null;
  try { return JSON.parse(t.slice(a, b + 1)); } catch (_) { return null; }
}

function validate(parsed) {
  if (!parsed || !ORIENTATIONS.includes(parsed.orientation)) return null;
  const tags = Array.isArray(parsed.tags) ? parsed.tags.filter(t => TAGS.includes(t)) : [];
  return {
    orientation: parsed.orientation,
    tags: [...new Set(tags)],
    justification: typeof parsed.justification === 'string' ? parsed.justification.slice(0, 300) : ''
  };
}

// texte → { orientation, tags, justification } ou null (clé absente, modèle indisponible, JSON invalide).
async function classerRetour(texte) {
  if (!process.env.ANTHROPIC_API_KEY || !texte || !String(texte).trim()) return null;
  const model = process.env.ANTHROPIC_MODEL || 'claude-haiku-4-5';
  try {
    const resp = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-api-key': process.env.ANTHROPIC_API_KEY, 'anthropic-version': '2023-06-01' },
      body: JSON.stringify({ model, max_tokens: 300, temperature: 0, messages: [{ role: 'user', content: buildPrompt(texte) }] }),
      signal: AbortSignal.timeout(15000)
    });
    if (!resp.ok) return null;
    const data = await resp.json();
    return validate(extractJson(data.content?.[0]?.text || ''));
  } catch (e) {
    console.error('[classerRetour]', e.message);
    return null;
  }
}

module.exports = { classerRetour, ORIENTATIONS, TAGS };
