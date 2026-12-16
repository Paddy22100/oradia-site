// lib/tore-analysis-prompt.js
// Construit le prompt d'analyse IA du Tore et découpe la réponse en sections
// (cartes / pistes à explorer / synthèse / fenêtre d'observation). Utilisé par
// api/analyse-tirage.js (tirage manuel, via fetch côté client) et par le
// runner des tirages programmés (api/tirages/send-email.js?action=run-scheduled-draws),
// pour que les deux flux produisent exactement le même type d'analyse.
const { FAMILY_LABELS } = require('./tore-deck.js');
const { logApiUsage } = require('./api-usage-tracker.js');
const { structureFromCards, LINE_ORDER } = require('./structure/derivees.js');
const { TONALITES } = require('./ressenti-stats.js');

// Labels de famille anglais, utilisés uniquement quand lang === 'en' (pages
// en/tore.html et en/tore-analysis.html). Les cartes tirées côté EN portent
// déjà des noms anglais (voir scripts/_en-card-names.js) ; FAMILY_LABELS
// (tore-deck.js) reste français, partagé avec le flux FR par défaut.
const EN_FAMILY_LABELS = {
  emotions: 'Emotions',
  besoins: 'Needs',
  transmutation: 'Transmutation',
  archetypes: 'Archetypes',
  revelations: 'Revelations',
  actions: 'Actions',
  memoire_cosmos: 'Cosmic Memory'
};

// Construit le bloc "contexte interne" de lecture fractale (structure cachée des 6
// cartes à polarité — Mémoire Cosmos reste hors de ce calcul, voir
// lib/structure/derivees.js) à injecter dans le prompt. Calculé entièrement par
// derivees.js (jamais par le modèle) ; ce texte ne doit JAMAIS ressortir tel quel dans
// la réponse de l'IA ni, a fortiori, dans une réponse envoyée au client — seules les
// idées qu'il porte doivent se retrouver, reformulées, dans l'analyse. Retourne une
// chaîne vide si les 6 cartes à polarité ne sont pas toutes présentes (ex. appel
// depuis un contexte qui ne fournit pas cards avec polarity, comme le tirage anglais
// qui n'utilise pas ce chemin de prompt) — jamais d'erreur bloquante pour autant.
function buildFractalInstruction(cards) {
  const s = structureFromCards(cards);
  if (!s) return '';

  const label = fam => FAMILY_LABELS[fam] || fam;
  const labelPair = pair => pair.familles.map(label).join(' et ');
  const niv = s.troisNiveaux;

  const resonanceLines = s.correspondances.map(c => {
    const famA = LINE_ORDER[c.lignes[0] - 1];
    const famB = LINE_ORDER[c.lignes[1] - 1];
    const verbe = c.etat === 'resonance' ? 'se répondent' : 'se bloquent l\'une l\'autre';
    return `${label(famA)} et ${label(famB)} ${verbe}`;
  }).join(' ; ');

  const mutationLines = s.lignesMutantes
    .map(pos => {
      const fam = LINE_ORDER[pos - 1];
      const bridge = s.bridgeByFamily[fam];
      if (!bridge) return '';
      return `Une tension s'est manifestée du côté de "${label(fam)}", et la carte "${bridge.name}" (famille Actions) est venue y apporter un complément.`;
    })
    .filter(Boolean)
    .join(' ');

  // Déduplication : pour certaines figures (ex. 63/64, structure alternée), nucléaire,
  // opposée et retournée peuvent mathématiquement coïncider sur la même figure — sans
  // ce garde-fou, le prompt répéterait 3 fois les mêmes mots-clés verbatim.
  const seenNumeros = new Set([s.nucleaire.numero]);
  const opposeeLine = (() => {
    if (seenNumeros.has(s.opposee.numero)) return '';
    seenNumeros.add(s.opposee.numero);
    return `- Ce qui reste en retrait ou demande à être intégré : ${s.opposee.motsCles}\n`;
  })();
  const retourneeLine = (() => {
    if (!s.retournee || seenNumeros.has(s.retournee.numero)) return '';
    seenNumeros.add(s.retournee.numero);
    return `- Vu depuis l'extérieur, par un regard autre que celui de l'utilisateur : ${s.retournee.motsCles}\n`;
  })();
  const devenirLine = (() => {
    if (!s.devenir || seenNumeros.has(s.devenir.numero)) return '';
    seenNumeros.add(s.devenir.numero);
    return `- La direction vers laquelle la situation cherche déjà à évoluer : ${s.devenir.motsCles}\n`;
  })();

  return `
CONTEXTE INTERNE (ne jamais le citer, ne jamais dire qu'il existe — sert uniquement à nourrir ta compréhension) :
- Ce qui agit en profondeur, sous la surface de ce tirage : ${s.nucleaire.motsCles}
${opposeeLine}${retourneeLine}${devenirLine}- Trois échelles où une même dynamique peut se rejouer : l'intime et le corps (${labelPair(niv.intime)}), le lien aux autres (${labelPair(niv.lien)}), le sens et le collectif (${labelPair(niv.sens)}).
- Entre ces échelles : ${resonanceLines}.
${mutationLines ? mutationLines + '\n' : ''}
INTERDITS ABSOLUS dans ta réponse :
- Aucune mention du Yi Jing, Yi King, I Ching, Livre des Mutations, ni d'aucune tradition chinoise.
- Aucun des mots : hexagramme, trigramme, nucléaire, King Wen, Fu Xi, gua, kua.
- Aucun numéro de figure, aucun nom de figure parmi ceux évoqués ci-dessus, aucune référence à une figure « opposée », « retournée », « nucléaire » ou « de devenir ».
- Ne dis jamais que tu disposes d'informations supplémentaires ou d'un contexte caché : le lecteur doit avoir l'impression d'une lecture fine et cohérente des cartes, rien de plus.
Reformule tout ce qui précède entièrement avec tes propres mots, intégré au récit, jamais recopié tel quel.

MANIÈRE DE LIRE (applique ceci dans "## Ce que disent vos cartes" et dans "## Synthèse", sans jamais nommer la méthode) :
1. Lecture fractale : montre comment une même dynamique se rejoue aux trois échelles ci-dessus, et l'endroit où elle se transforme en passant de l'une à l'autre.
2. Le cœur caché : nomme, en langage courant, ce qui agit en profondeur sous la surface du tirage.
3. L'ombre : nomme ce qui manque, ce qui est tenu à distance ou ce qui demande à être intégré.
4. Le miroir : s'il y a un regard extérieur mentionné ci-dessus, utilise-le pour dire comment la situation peut être perçue depuis l'extérieur ou par l'autre.
5. Le mouvement : s'il y a une direction de devenir mentionnée ci-dessus, décris vers où la situation cherche à évoluer, en t'appuyant sur la ou les cartes complémentaires citées.
6. Résonances : quand deux échelles se répondent, dis-le ; quand elles se bloquent, nomme le décalage.
`;
}

function buildAnalysisPrompt({ intention, cards, gender, lang, astroContext, referencePost, altReadings = true }) {
  if (lang === 'en') return buildAnalysisPromptEn({ intention, cards, gender, altReadings });

  const cardsDescription = cards.map((c, i) => {
    const bridge = c.bridgeCard ? ` (passerelle: ${c.bridgeCard.name})` : '';
    const famLabel = FAMILY_LABELS[c.family] || c.family;
    return `${i + 1}. Famille ${famLabel}: ${c.name}${bridge}`;
  }).join('\n');

  const genderInstruction = gender === 'homme'
    ? "L'utilisateur est un homme. Accorde les adjectifs et participes passés au masculin quand tu t'adresses à lui directement."
    : gender === 'femme'
    ? "L'utilisateur est une femme. Accorde les adjectifs et participes passés au féminin quand tu t'adresses à elle directement."
    : "Ne fais pas d'accord genré — utilise des formulations neutres ou épicènes.";

  // Uniquement pour le tirage collectif hebdomadaire (cron-tirage-hebdo) : sans cette
  // consigne explicite, le modèle traitait la phrase astro glissée dans "intention"
  // comme un simple décor avant de répondre à la question générique de la phase
  // lunaire — l'analyse ne citait jamais Mercure/Vénus/Saturne rétrogrades pourtant
  // nommés juste au-dessus dans l'email (constat Rudy, tirage du 1er novembre 2026).
  const astroInstruction = astroContext
    ? `\nCONTEXTE ASTROLOGIQUE DE LA SEMAINE : "${astroContext}"\nCeci est le tirage collectif hebdomadaire (pas une question personnelle). Dans "Ce que cela vous invite à explorer" et dans la "Synthèse", relie explicitement au moins deux éléments précis de ce contexte (signe du Soleil ou de la Lune, planète(s) rétrograde(s) nommée(s) et son thème propre : Mercure = communication, Vénus = relations et valeurs, Saturne = structure et responsabilités, etc.) aux énergies des cartes tirées. Ne te limite pas à une lecture générique de la phase lunaire : nomme la planète et montre le lien concret avec au moins une carte.\n`
    : '';

  // Post récent d'un compte d'astrologie que Rudy suit, à utiliser comme inspiration
  // ponctuelle (pas une source à citer) : jamais de citation ni de reprise du texte,
  // et surtout pas de section dédiée qui allongerait l'analyse.
  const referenceInstruction = referencePost
    ? `\nINSPIRATION (post récent d'un compte d'astrologie suivi par Oradia, à NE JAMAIS citer ni recopier, même partiellement) : "${referencePost}"\nSi une idée de ce post résonne avec les cartes tirées, tu peux t'en inspirer librement dans l'analyse, reformulée entièrement avec tes propres mots, sans jamais la nommer comme source ni lui consacrer une section à part, et sans que l'analyse en devienne plus longue. Si rien ne résonne naturellement avec les cartes, ignore ce post.\n`
    : '';

  const fractalInstruction = buildFractalInstruction(cards);

  // Étude ressenti / alignement : le modèle ne reçoit jamais le ressenti de la personne.
  // Il décrit seulement la tonalité de sa propre lecture avec les 12 codes communs.
  const altSection = altReadings
    ? `## Autres lectures possibles
Propose deux autres façons de lire ce même tirage, sous un angle différent de ta lecture principale (par exemple : le corps plutôt que la relation, ce qui se prépare plutôt que ce qui se vit, le regard de l'autre plutôt que le sien).
Écris exactement deux lignes, chacune de 2 phrases au plus, qui commencent respectivement par "Lecture B : " et "Lecture C : ".
Ces lectures sont des hypothèses, pas des vérités : formule-les avec prudence ("peut-être", "il se pourrait que"), sans jamais dire que la lecture principale est fausse.

`
    : '';
  const tonalitesSection = !altReadings ? '' : `

## Tonalités
Pour terminer, sur une seule ligne, donne les 3 tonalités qui décrivent le mieux ta lecture, choisies uniquement parmi ces codes : ${TONALITES.join(', ')}.
Écris seulement les codes, séparés par des virgules, sans aucune phrase. Cette ligne est technique et ne doit contenir rien d'autre.`;

  return `Tu es l'Oracle Oradia, un guide introspectif bienveillant.

${genderInstruction}

INTENTION DE L'UTILISATEUR : "${intention || 'question personnelle'}"

CARTES TIRÉES :
${cardsDescription}
${astroInstruction}${referenceInstruction}${fractalInstruction}
Rédige une analyse en ${altReadings ? 6 : 5} sections, avec ce ton : chaleureux, précis, jamais générique.

IMPORTANT : Style d'écriture
- N'utilise JAMAIS de tirets (—) ou de points (•) dans ton texte
- Écris en phrases complètes et fluides
- Pas de listes à puces, pas de tirets narratifs
- Style narratif continu et élégant
- Écris exclusivement en français, sans aucun mot ni expression en anglais (même des mots courants comme "mindset", "flow", "insight" : utilise toujours leur équivalent français)
- Ne mentionne jamais une date précise (jour, mois, "ce 28 janvier"...) : tu ne connais pas la date réelle de ce tirage. Utilise des formulations intemporelles ("aujourd'hui", "ce jour", "en ce moment", "les jours qui viennent")

## Ce que disent vos cartes
En 4-5 phrases maximum, raconte ce que ces cartes révèlent ensemble pour cette intention spécifique.
Sois concret : nomme les cartes, évoque leurs énergies, montre la connexion entre elles.
Pas de généralités. Un seul utilisateur, une seule situation.

## Ce que cela vous invite à explorer
En 3-4 phrases, quelles pistes concrètes ouvertes par ce tirage ?
Corps, relations, décisions, timing, ce qui demande attention — en lien direct avec les cartes.

## Synthèse
Un paragraphe court (3-4 phrases) qui noue le tout avec une phrase de fermeture porteuse.

${altSection}## Fenêtre d'observation
En 3 à 5 lignes maximum :
Propose une durée en jours (7, 14 ou 28) adaptée à l'intention et aux cartes.
7 jours = question concrète ou relationnelle. 14 jours = question professionnelle ou de transition. 28 jours (cycle lunaire) = question de fond, transformation profonde.
Donne 2 points d'attention spécifiques à CE tirage (pas des généralités) :
des registres précis où porter l'attention (corps, relations, rêves, résistances, synchronicités, etc.)
en lien direct avec les cartes tirées.
Termine par une phrase courte qui dit comment savoir si la fenêtre a été fructueuse.
Format : texte narratif court, pas de liste à puces, pas de tirets.${tonalitesSection}

Contraintes : pas de tiret long (—), langage bienveillant, ne jamais promettre de résultats garantis.

Avant de répondre, relis l'intégralité du texte et corrige silencieusement toute faute :
- Accords sujet-verbe, en particulier avec "vous" (vouvoiement) : le verbe doit se terminer en "-ez" ("vous repoussez", pas "vous repousse"), y compris dans une subordonnée éloignée du "vous" ("les décisions que vous repoussez", pas "repousse").
- N'accole jamais le nom d'une carte à sa famille comme si c'était un seul groupe nominal (jamais "la Stimulation en famille des Besoins" ou "le Repli en famille des Peurs") : nomme la carte et sa famille séparément et naturellement ("la carte Stimulation, dans la famille des Besoins" ou simplement "Stimulation").
- Orthographe et frappe : aucun mot tronqué ou mal orthographié.`;
}

// Variante anglaise du prompt, utilisée par en/tore.html et en/tore-analysis.html
// (via api/analyse-tirage.js quand lang === 'en'). Titres de section alignés
// un-pour-un avec les marqueurs attendus par le parsing client de
// en/tore-analysis.html (splitAISections / parseObservationSection).
function buildAnalysisPromptEn({ intention, cards, gender, altReadings = false }) {
  const cardsDescription = cards.map((c, i) => {
    const bridge = c.bridgeCard ? ` (bridge: ${c.bridgeCard.name})` : '';
    const famLabel = EN_FAMILY_LABELS[c.family] || c.family;
    return `${i + 1}. ${famLabel} family: ${c.name}${bridge}`;
  }).join('\n');

  const genderInstruction = "Address the user directly, using natural English phrasing.";

  // Same study as the French prompt: the model never receives the user's own reading. It only describes
  // the tone of its own reading with the same 12 language-independent codes (glossed here for clarity).
  const TONE_GLOSS = { elan: 'drive', doute: 'doubt', apaisement: 'calm', tension: 'tension', curiosite: 'curiosity', lourdeur: 'heaviness',
    joie: 'joy', peur: 'fear', clarte: 'clarity', attente: 'waiting', tristesse: 'sadness', colere: 'anger' };
  const altSection = altReadings
    ? `## Other possible readings
Offer two other ways of reading this same draw, from a different angle than your main reading (for example: the body rather than the relationship, what is being prepared rather than what is being lived, the other person's view rather than one's own).
Write exactly two lines, each of 2 sentences at most, starting respectively with "Reading B : " and "Reading C : ".
These readings are hypotheses, not truths: phrase them cautiously ("perhaps", "it could be that"), and never say the main reading is wrong.

`
    : '';
  const tonesSection = !altReadings ? '' : `

## Tones
To finish, on a single line, give the 3 tones that best describe your reading, chosen only from these codes: ${TONALITES.map(c => `${c} (${TONE_GLOSS[c]})`).join(', ')}.
Write only the codes (the French words, without the parentheses), separated by commas, with no sentence. This line is technical and must contain nothing else.`;

  return `You are the Oradia Oracle, a warm and insightful guide.

${genderInstruction}

USER'S INTENTION: "${intention || 'personal question'}"

CARDS DRAWN:
${cardsDescription}

Write an analysis in ${altReadings ? 6 : 4} sections, with this tone: warm, precise, never generic.

IMPORTANT: Writing style
- NEVER use dashes (—) or bullet points (•) in your text
- Write in complete, flowing sentences
- No bulleted lists, no narrative dashes
- Continuous, elegant narrative style
- Write exclusively in English
- Never mention a specific date (day, month, "this January 28th"...): you do not know the real date of this draw. Use timeless phrasing ("today", "right now", "these days", "in the days ahead")

## What Your Cards Say
In 4-5 sentences maximum, tell what these cards reveal together for this specific intention.
Be concrete: name the cards, evoke their energies, show the connection between them.
No generalities. One user, one situation.

## What This Invites You to Explore
In 3-4 sentences, what concrete paths does this draw open up?
Body, relationships, decisions, timing, what calls for attention — directly connected to the cards.

## Synthesis
A short paragraph (3-4 sentences) that ties it all together with a meaningful closing sentence.

${altSection}## Observation Window
In 3 to 5 lines maximum:
Suggest a duration in days (7, 14, or 28) suited to the intention and the cards.
7 days = a concrete or relational question. 14 days = a professional or transitional question. 28 days (lunar cycle) = a deep-seated question, profound transformation.
Give 2 points of attention specific to THIS draw (not generalities):
precise registers where attention should be placed (body, relationships, dreams, resistances, synchronicities, etc.)
directly connected to the cards drawn.
End with a short sentence saying how to know if the window was fruitful.
Format: short narrative text, no bulleted list, no dashes.${tonesSection}

Constraints: no em dash (—), warm language, never promise guaranteed results.`;
}

// Nettoyage post-API identique à analyse-tirage.js (tirets/points narratifs).
function cleanAnalysisText(text) {
  return String(text || '')
    .replace(/—/g, '')
    .replace(/–/g, '-')
    .replace(/•/g, '')
    .replace(/\s*—\s*/g, ' ')
    .replace(/\s*•\s*/g, ' ')
    .replace(/\n\s*—\s*/g, '\n')
    .replace(/\n\s*•\s*/g, '\n')
    // Séparateurs Markdown (---, ***, ___) que le modèle glisse entre les sections :
    // en ligne seule ou collés en fin de paragraphe, ils ressortaient tels quels
    // (« …que vous cherchez. --- » dans la synthèse des emails de tirage).
    .replace(/^[ \t]*([-*_])(?:[ \t]*\1){2,}[ \t]*$/gm, '')
    .replace(/[ \t]+-{3,}[ \t]*$/gm, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

// Découpe le texte généré par l'IA en { cards, explore, synthesis, observation }
// à partir des titres "## ...". Même logique que splitAISections() dans tore-analysis.html.
function splitAnalysisSections(fullText) {
  const result = { cards: '', explore: '', synthesis: '', observation: '' };
  const normalized = fullText || '';
  const matches = [...normalized.matchAll(/^##\s+(.+)$/gmi)];
  if (!matches.length) { result.cards = normalized.trim(); return result; }

  matches.forEach((match, index) => {
    const title = match[1].trim().toLowerCase();
    const start = match.index + match[0].length;
    const end = matches[index + 1] ? matches[index + 1].index : normalized.length;
    const content = normalized.slice(start, end).trim();
    // Titres français et anglais (buildAnalysisPromptEn : "What Your Cards Say", etc.)
    if (title.includes('cartes') || title.includes('cards')) result.cards = content;
    if (title.includes('explorer') || title.includes('explore')) result.explore = content;
    if (title.includes('synthèse') || title.includes('synthesis')) result.synthesis = content;
    if (title.includes('observation')) result.observation = content;
  });

  return result;
}

// Extrait 2-3 points d'attention du texte de la fenêtre d'observation. Même
// heuristique que extractObservationPoints() dans tore-analysis.html.
function extractObservationPoints(text) {
  const explicit = text
    .split('\n')
    .filter(l => l.trim())
    .filter(l => /^[-•*\d]/.test(l.trim()))
    .map(l => l.replace(/^[-•*\d.]\s*/, '').trim())
    .filter(l => l.length > 15)
    .slice(0, 3);

  if (explicit.length) return explicit;

  let points = text
    .split(/(?<=[.!?])\s+/)
    .map(s => s.trim())
    .filter(s => /(corps|relation|rêve|resistance|résistance|synchronicité|émotion|besoin|signe|conversation|décision|silence|tension|élan)/i.test(s))
    .filter(s => s.length > 25);

  points = points.filter((point, index) => {
    const pointLower = point.toLowerCase();
    return !points.slice(0, index).some(prevPoint => {
      const prevLower = prevPoint.toLowerCase();
      const pointWords = pointLower.split(' ').filter(w => w.length > 3);
      const prevWords = prevLower.split(' ').filter(w => w.length > 3);
      const commonWords = pointWords.filter(w => prevWords.includes(w));
      return commonWords.length > Math.min(pointWords.length, prevWords.length) * 0.7;
    });
  });

  return points.slice(0, 3);
}

// Durée suggérée par l'IA, ramenée à l'option la plus proche parmi 7/14/28
// (même règle que injectObservationWindow() dans tore-analysis.html).
function parseObservationSection(text) {
  if (!text) return null;
  const daysMatch = text.match(/\b(\d+)\s*jour/i);
  const rawDays = daysMatch ? parseInt(daysMatch[1], 10) : 14;
  const days = !rawDays ? 7 : rawDays <= 7 ? 7 : rawDays <= 14 ? 14 : 28;
  const points = extractObservationPoints(text);
  return { text, days, points };
}

// Appelle Claude pour générer l'analyse d'un tirage sans passer par le client
// (tirages programmés, tirage hebdomadaire automatique...). Partagé entre
// api/tirages/send-email.js (tirages programmés par abonné) et
// api/admin/index.js (action=cron-tirage-hebdo) pour qu'un seul endroit gère
// le choix du modèle, les retries et le logging d'usage API.
async function generateAnalysisViaClaude({ intention, cards, gender, userEmail, lang, astroContext, referencePost }) {
  const prompt = buildAnalysisPrompt({ intention, cards, gender, lang, astroContext, referencePost, altReadings: false });
  // Dédoublonné : sans ANTHROPIC_MODEL configuré (cas courant), les deux entrées
  // valaient le même modèle — un timeout (25s, AbortSignal ci-dessous) sur la
  // 1ère tentative relançait alors une 2e tentative identique, doublant l'attente
  // pour rien. Un vrai modèle alternatif reste retenté.
  const models = [...new Set([process.env.ANTHROPIC_MODEL || 'claude-haiku-4-5', 'claude-haiku-4-5'])];

  for (const model of models) {
    const startTime = Date.now();
    try {
      const resp = await fetch('https://api.anthropic.com/v1/messages', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-api-key': process.env.ANTHROPIC_API_KEY, 'anthropic-version': '2023-06-01' },
        body: JSON.stringify({ model, max_tokens: 1024, temperature: 0.7, messages: [{ role: 'user', content: prompt }] }),
        signal: AbortSignal.timeout(25000)
      });
      const duration = Date.now() - startTime;
      if (!resp.ok) {
        const err = await resp.json().catch(() => ({}));
        logApiUsage({
          apiName: 'anthropic-claude', modelName: model, requestTokens: null, responseTokens: null,
          userEmail, status: 'error', errorMessage: err.error?.message || 'Unknown error', requestDurationMs: duration
        }).catch(e => console.warn('[generateAnalysisViaClaude] Erreur logging API error:', e.message));
        continue;
      }
      const data = await resp.json();
      logApiUsage({
        apiName: 'anthropic-claude', modelName: model,
        requestTokens: data.usage?.input_tokens ?? null,
        responseTokens: data.usage?.output_tokens ?? null,
        userEmail, status: 'success', requestDurationMs: duration
      }).catch(e => console.warn('[generateAnalysisViaClaude] Erreur logging API usage:', e.message));
      const raw = cleanAnalysisText(data.content?.[0]?.text || '');
      if (!raw) continue;
      return splitAnalysisSections(raw);
    } catch (e) {
      console.error('[generateAnalysisViaClaude] Anthropic error:', e.message);
      logApiUsage({
        apiName: 'anthropic-claude', modelName: model, requestTokens: null, responseTokens: null,
        userEmail, status: 'error', errorMessage: e.message, requestDurationMs: Date.now() - startTime
      }).catch(err => console.warn('[generateAnalysisViaClaude] Erreur logging API exception:', err.message));
    }
  }
  return null;
}

module.exports = { buildAnalysisPrompt, buildFractalInstruction, cleanAnalysisText, splitAnalysisSections, parseObservationSection, generateAnalysisViaClaude };
