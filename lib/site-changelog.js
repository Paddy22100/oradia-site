// lib/site-changelog.js
// Journal des changements du site qui peuvent influencer le trafic ou la conversion.
// Transmis à l'analyse IA du dashboard (Analytique) pour qu'elle relie une évolution
// des chiffres à un changement réel (avant/après) au lieu de recommander ce qui
// existe déjà ou d'inventer des causes.
//
// À COMPLÉTER à chaque modification visible du parcours (formulaire, CTA, prix, pages,
// campagnes publicitaires…) : une ligne datée, factuelle, la plus récente en premier.
// Seules les entrées des 90 derniers jours sont envoyées à l'IA.

const SITE_CHANGELOG = [
  { date: '2026-12-16', change: "Retour aux prix de lancement de l'oracle : STANDARD 38 € (sortie 42 €), ÉDITION SIGNATURE 42 € (sortie 46 €), GUIDANCE OFFERTE 48 € (sortie 52 €). L'AFNIL ayant confirmé que l'oracle (jeu de cartes) relève du GTIN GS1 et non de l'ISBN, la loi Lang ne s'applique pas : retrait de toute mention ISBN/loi Lang/loi Darcos sur le site et les CGV. Commande payée au prix du 16/11 au 16/12 (39,90 €, 09/12) : Rudy a choisi de ne pas rembourser la différence de 1,90 €." },
  { date: '2026-12-16', change: "Dashboard, onglet Comptabilité : le bandeau de la synchronisation des frais Stripe ne signale plus comme « sans ligne » les paiements remboursés ni les paiements de test faits avec une adresse exclue de la comptabilité ; il les compte à part, discrètement, et ne signale que les paiements à vérifier." },
  { date: '2026-12-16', change: "Dashboard, onglet Comptabilité : nouveau champ « Solde bancaire » (montant, date du relevé, note facultative), saisi à la main, avec un rappel quand il date de plus de 7 jours." },
  { date: '2026-12-16', change: "Dashboard, onglet Surveillance : nouvelle carte « Contrôle de l'intention (30 derniers jours) ». Elle montre, par motif (prédiction, plusieurs questions, pas une question, oui/non), le nombre de refus et la part des refus « maintenus » (la personne a renvoyé le même texte et est passée quand même), avec une indication quand le contrôle semble trop sévère (à partir de 20 refus et 50 % de maintenus), ainsi que le nombre de contrôles impossibles. tore.html (FR/EN) enregistre désormais un événement par motif." },
  { date: '2026-12-16', change: "Contrôle d'intention : alertes. Une panne de l'appel IA, une fonction injoignable (signalée par le navigateur du visiteur à une autre route du site), un plafond d'usage atteint (global ou par adresse) ou un mail d'alerte non parti (Brevo) sont inscrits dans l'onglet Surveillance du dashboard (source intention-check) et envoyés par mail à la boîte de contact, au plus un mail par type et par heure (par jour pour les plafonds). Les événements intention_ia_refusee / maintenue / indisponible / injoignable sont enfin enregistrés dans les statistiques d'entonnoir." },
  { date: '2026-12-16', change: "tore.html (FR/EN) : contrôle de l'intention avant le tirage. Les variantes mal orthographiées de « est-ce que » sont reconnues comme questions fermées, et un petit appel IA juge le sens (question fermée oui/non, prédiction d'un fait précis, plusieurs questions, texte incompréhensible) avec une reformulation proposée en un toucher. Une intention refusée (prédiction, plusieurs questions) puis renvoyée à l'identique passe. Le bouton affiche « Un instant… » pendant le contrôle (jusqu'à 7 s). En cas de panne ou de lenteur, la personne voit « Réessayez dans un instant » (les limites d'usage atteintes laissent passer). Une question oui/non refusée ne peut pas être maintenue." },
  { date: '2026-12-16', change: "tore-analysis.html (FR/EN) : le ressenti devient une étape « Votre lecture d'abord » avant l'analyse (l'analyse reste masquée jusqu'à « Voir l'analyse » ou « Passer »), avec la question facultative « ce que vous espériez entendre » ; la version anglaise reçoit la même chose (étape, autres lectures possibles, politique de confidentialité)." },
  { date: '2026-12-15', change: "tore-analysis.html : bloc facultatif « Votre ressenti » (12 mots au toucher, avant la lecture), mise en regard avec les tonalités de la lecture, et section « Autres lectures possibles » (2 lectures alternatives, présentées comme des pistes de réflexion) avec choix de la lecture qui parle le plus." },
  { date: '2026-12-14', change: "Pages commande et précommande : nouvelle photo de la pièce de tirage (version retenue, or antique sur les deux faces, disque argent), sur fond bleu nuit au lieu du fond étoilé." },
  { date: '2026-12-14', change: "tore.html (FR/EN) : nouveaux visuels de la pièce de tirage (version retenue pour la fabrication : or antique sur les deux faces, triangle d'un côté, disque argent de l'autre)." },
  { date: '2026-12-14', change: "tore.html (FR/EN) et tirages programmés : deux pièces lancées ensemble ; la carte passerelle n'apparaît que si les deux contredisent la carte (1 chance sur 4 au lieu d'1 sur 2, soit 1,5 passerelle par tirage en moyenne au lieu de 3)." },
  { date: '2026-12-02', change: "tore.html (FR/EN) : dictée vocale optionnelle de l'intention (bouton micro, reconnaissance vocale native du navigateur, visible seulement si le navigateur la supporte)." },
  { date: '2026-12-02', change: "tore.html (FR/EN) : formulaire d'intention simplifié — le « ? » final n'est plus obligatoire (ajouté automatiquement), le genre apparaît dans la checklist, le bouton « Commencer le Tirage » n'est plus grisé sans explication (un clic indique ce qui manque), exemple de question unique dans le champ. Nouveaux événements suivis : intention_commencee, intention_bloquee." },
  { date: '2026-12-02', change: "Analyse IA : provenance des visiteurs comptée par visiteur (1re page de la visite) et non plus par page vue — les chiffres Google Ads antérieurs étaient surestimés." },
  { date: '2026-12-01', change: "Guidances : les boutons « Prendre rendez-vous » (page Accompagnements, fenêtre après les 2 tirages gratuits, pieds de page) menaient à une page « Bientôt disponible » ; ils mènent désormais à /guidance. Suivi des clics et du parcours de réservation ajouté." },
  { date: '2026-11-17', change: "Essai gratuit d'un mois via le QR code de l'oracle, plafonné à un nombre d'essais défini." },
  { date: '2026-11-16', change: "Prix de précommande de l'oracle : 39,90 / 43,90 / 49,90 € ; abonnement Tore : offre 5 € le 1er mois puis 8 €/mois." }
];

function recentChangelog(days = 90, now = Date.now()) {
  const since = new Date(now - days * 86400000).toISOString().slice(0, 10);
  return SITE_CHANGELOG.filter(e => e.date >= since);
}

module.exports = { SITE_CHANGELOG, recentChangelog };
