// lib/temoin.js
// Analyse TÉMOIN de l'étude « ressenti / alignement ».
//
// Pour une même intention, on génère en coulisses une seconde analyse avec d'autres cartes
// (tirage serveur, mêmes règles du jeu et même hasard quantique que le tirage réel), avec le même
// prompt, le même modèle et les mêmes paramètres que l'analyse réelle. Elle n'est JAMAIS montrée à
// personne : seules ses tonalités et les noms de ses cartes sont gardés.
//
// Ce que cela permet : comparer le ressenti d'une personne à l'analyse de SES cartes et à celle de
// cartes tirées au hasard pour LA MÊME question. Tout ce qui vient de la question (ton, thème, mots)
// est présent des deux côtés ; l'écart restant vient des cartes.
'use strict';

async function genererTemoin({ intention, gender, lang }) {
  const { drawSevenCards } = require('./tore-deck.js');
  const { buildAnalysisPrompt, cleanAnalysisText } = require('./tore-analysis-prompt.js');
  const { extraireTonalites } = require('./ressenti-stats.js');
  const { logApiUsage } = require('./api-usage-tracker.js');

  const { cards, qrngSource } = await drawSevenCards();
  const langue = lang === 'en' ? 'en' : 'fr';
  const prompt = buildAnalysisPrompt({ intention, cards, gender, lang: langue, altReadings: true });
  const model = process.env.ANTHROPIC_MODEL || 'claude-haiku-4-5';
  const debut = Date.now();

  const resp = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-api-key': process.env.ANTHROPIC_API_KEY, 'anthropic-version': '2023-06-01' },
    body: JSON.stringify({ model, max_tokens: 1500, temperature: 0.7, messages: [{ role: 'user', content: prompt }] }),
    signal: AbortSignal.timeout(20000) // la fonction fenetre est limitée à 30 s, tirage des cartes compris
  });
  const duree = Date.now() - debut;
  if (!resp.ok) {
    const err = await resp.json().catch(() => ({}));
    logApiUsage({ apiName: 'anthropic-claude', modelName: model, requestTokens: null, responseTokens: null,
      status: 'error', errorMessage: 'temoin: ' + (err.error?.message || resp.status), requestDurationMs: duree }).catch(() => {});
    throw new Error('Anthropic ' + resp.status);
  }
  const data = await resp.json();
  logApiUsage({ apiName: 'anthropic-claude', modelName: model,
    requestTokens: data.usage?.input_tokens ?? null, responseTokens: data.usage?.output_tokens ?? null,
    status: 'success', requestDurationMs: duree }).catch(() => {});

  const { tags } = extraireTonalites(cleanAnalysisText(data.content?.[0]?.text || ''));
  return {
    tags,
    cartes: { source: qrngSource, cards: cards.map(c => ({ family: c.family, name: c.name, bridge: c.bridgeCard ? c.bridgeCard.name : null })) }
  };
}

module.exports = { genererTemoin };
