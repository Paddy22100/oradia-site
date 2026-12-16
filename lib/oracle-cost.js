// lib/oracle-cost.js
// Coût de revient par coffret de L'Oracle des Passerelles (physique), affiché en lecture
// seule dans Dashboard > Devis & Coûts > Coût de revient. Hypothèses éditables depuis le
// dashboard, stockées dans app_settings (clé COST_SETTINGS_KEY), service_role uniquement —
// même mécanisme que oracle_trial (voir lib/oracle-trial.js).
//
// L'oracle est un jeu de cartes (code douanier 9504 40 00), pas un livre : droits de douane
// et TVA à l'import s'appliquent (pas d'ISBN, pas de GS1 au même régime qu'un livre). Codes
// GS1 France (GTIN) : 268,80 € TTC la 1re année (tranche CA ≤ 50 000 €), 124,80 € TTC/an
// ensuite. Remplace l'ancienne ligne "ISBN 45 €" (supprimée — l'oracle n'y est pas éligible).
//
// Formule (par coffret, pour une configuration/quantité/scénario de fret donnés) :
//   fob     = fobTableEur[config][quantite]
//   fret_u  = fret_total(quantite, scenario) / quantite
//   base    = fob + fret_u
//   droits  = dutyRate * base
//   tva     = importVatRate * (base + droits)          // non récupérable (franchise TVA, art. 293 B)
//   fixes_u = (toolingEur + gs1Year1Eur) / quantite
//   cout_livre = base + droits + tva + fixes_u
// Le prototype (déjà payé) est un coût de lancement distinct, jamais réparti par coffret.

const { ESTIMATE_RATE: STRIPE_ESTIMATE_RATE, ESTIMATE_FIXED_EUR: STRIPE_ESTIMATE_FIXED_EUR } = require('./stripe-fees.js');

const SETTINGS_KEY = 'oracle_cost_assumptions';

const QUANTITIES = [1000, 2000, 3000, 5000];
const CONFIGS = ['A', 'B', 'C'];
const FREIGHT_SCENARIOS = ['bas', 'median', 'haut'];

// Valeurs par défaut — brief "Oracle sans ISBN" du 16/12/2026. Les champs à null sont
// volontairement non renseignés (devis/décision en attente) : jamais de valeur inventée,
// voir getCostAssumptions() et computeCostPerBox() qui les signalent au lieu de les combler.
const DEFAULT_ASSUMPTIONS = {
  exchangeRateUsdEur: 0.8627, // 1 $ = 0,8627 € — pour référence ; les FOB ci-dessous sont déjà en €.
  fobTableEur: {
    A: { 1000: 7.17, 2000: 5.79, 3000: 5.31, 5000: 4.99 },
    B: { 1000: 7.38, 2000: 6.00, 3000: 5.53, 5000: 5.19 },
    C: { 1000: 7.63, 2000: 6.25, 3000: 5.78, 5000: 5.43 }
  },
  selectedConfig: 'C', // retenue : B + embossage + vernis — prix définitif en attente de Whatz
  toolingEur: 129.41, // outillage jeton, une fois
  customsCode: '9504 40 00', // cartes à jouer
  dutyRate: 0.027, // droits de douane : 2,7 % de (FOB + fret)
  importVatRate: 0.20, // TVA à l'import : 20 % de (FOB + fret + droits), non récupérable
  importVatRecoverable: false,
  gs1Year1Eur: 268.80, // GS1 France, 1re année (tranche CA ≤ 50 000 €) : 120 € HT + 104 € HT TTC
  gs1RenewalEur: 124.80, // années suivantes (104 € HT)
  // Fret porte à porte (transitaire), par quantité et scénario — en attente des devis au-delà
  // de 1 000 et 2 000 ex. (null = [À COMPLÉTER], jamais une valeur extrapolée).
  freightEur: {
    1000: { bas: 500, median: 1000, haut: 1500 },
    2000: { bas: 1000, median: 1500, haut: 2500 },
    3000: { bas: null, median: null, haut: null },
    5000: { bas: null, median: null, haut: null }
  },
  // Prototype Whatz : coût de lancement, jamais réparti par coffret (affiché à part).
  prototype: {
    paidEur: 802.31,
    deductedIfProductionEur: 431.35,
    netCostEur: 370.96
  },
  // Paramètres de marge. Frais Stripe : repris de lib/stripe-fees.js (ESTIMATE_RATE /
  // ESTIMATE_FIXED_EUR, 1,5 % + 0,25 € — tarif standard cartes européennes, déjà utilisé
  // ailleurs dans le dashboard comme estimation avant réconciliation réelle). C'est une
  // estimation, pas le taux réellement négocié sur le compte Stripe de Rudy — d'où
  // stripeFeeIsEstimate : à confirmer/ajuster depuis le dashboard une fois connu.
  stripeFeePct: STRIPE_ESTIMATE_RATE,
  stripeFeeFixedEur: STRIPE_ESTIMATE_FIXED_EUR,
  stripeFeeIsEstimate: true,
  // Emballage + expédition client, par coffret : repris de la ligne "Estimation (RAJA /
  // Cellpack Emballages)" de l'onglet Devis fournisseurs > Expédition (manufacturing_quotes,
  // 1,20 €/unité, statut "à étudier") — estimation explicitement non confirmée là-bas aussi,
  // pas un devis reçu. À ajuster ici dès qu'un devis réel est chiffré.
  packagingShippingCostEur: 1.20,
  packagingCostIsEstimate: true
};

function clone(v) { return JSON.parse(JSON.stringify(v)); }

async function getCostAssumptions(supabase) {
  try {
    const { data, error } = await supabase.from('app_settings').select('value').eq('key', SETTINGS_KEY).maybeSingle();
    if (error || !data?.value) return clone(DEFAULT_ASSUMPTIONS);
    // Fusion superficielle : une hypothèse jamais enregistrée garde sa valeur par défaut,
    // y compris si de nouveaux champs sont ajoutés ici après le premier enregistrement.
    const saved = data.value;
    return {
      ...clone(DEFAULT_ASSUMPTIONS),
      ...saved,
      fobTableEur: { ...clone(DEFAULT_ASSUMPTIONS.fobTableEur), ...(saved.fobTableEur || {}) },
      freightEur: { ...clone(DEFAULT_ASSUMPTIONS.freightEur), ...(saved.freightEur || {}) },
      prototype: { ...clone(DEFAULT_ASSUMPTIONS.prototype), ...(saved.prototype || {}) }
    };
  } catch (e) {
    return clone(DEFAULT_ASSUMPTIONS);
  }
}

async function setCostAssumptions(supabase, patch) {
  const current = await getCostAssumptions(supabase);
  const next = {
    ...current,
    ...patch,
    fobTableEur: { ...current.fobTableEur, ...(patch.fobTableEur || {}) },
    freightEur: { ...current.freightEur, ...(patch.freightEur || {}) },
    prototype: { ...current.prototype, ...(patch.prototype || {}) }
  };
  const { error } = await supabase.from('app_settings')
    .upsert({ key: SETTINGS_KEY, value: next, updated_at: new Date().toISOString() }, { onConflict: 'key' });
  if (error) throw new Error(error.message);
  return next;
}

const round2 = n => Math.round((n + Number.EPSILON) * 100) / 100;

// Coût de revient d'un coffret pour une config/quantité/scénario donnés. Retourne null
// quand une donnée nécessaire manque (fret non renseigné) plutôt que d'extrapoler.
function computeCostPerBox(assumptions, { config, quantity, freightScenario }) {
  const fob = assumptions.fobTableEur?.[config]?.[quantity];
  const freightTotal = assumptions.freightEur?.[quantity]?.[freightScenario];
  if (fob == null || freightTotal == null) return null;

  const freightUnit = freightTotal / quantity;
  const base = fob + freightUnit;
  const duty = assumptions.dutyRate * base;
  const importVat = assumptions.importVatRate * (base + duty);
  const fixedUnit = (assumptions.toolingEur + assumptions.gs1Year1Eur) / quantity;
  const costPerBox = base + duty + importVat + fixedUnit;

  return {
    fob: round2(fob),
    freightUnit: round2(freightUnit),
    base: round2(base),
    duty: round2(duty),
    importVat: round2(importVat),
    fixedUnit: round2(fixedUnit),
    costPerBox: round2(costPerBox)
  };
}

// Grille complète (toutes configs × quantités × scénarios de fret) pour l'affichage dashboard.
function computeCostGrid(assumptions) {
  const grid = {};
  for (const config of CONFIGS) {
    grid[config] = {};
    for (const quantity of QUANTITIES) {
      grid[config][quantity] = {};
      for (const scenario of FREIGHT_SCENARIOS) {
        grid[config][quantity][scenario] = computeCostPerBox(assumptions, { config, quantity, freightScenario: scenario });
      }
    }
  }
  return grid;
}

// Marge par formule de vente, pour une config/quantité/fret donnés. priceCentsOffers vient
// de lib/shop-config.js (OFFERS) — jamais dupliqué ici, pour rester la source unique des prix.
function computeMargin(assumptions, costResult, priceEur) {
  if (!costResult) return null;
  const stripeFeeKnown = assumptions.stripeFeePct != null || assumptions.stripeFeeFixedEur != null;
  const stripeFee = stripeFeeKnown
    ? round2(priceEur * (assumptions.stripeFeePct || 0) + (assumptions.stripeFeeFixedEur || 0))
    : null;
  const packaging = assumptions.packagingShippingCostEur;
  const knownDeductions = (stripeFee || 0) + (packaging || 0);
  return {
    priceEur: round2(priceEur),
    costPerBox: costResult.costPerBox,
    stripeFee, // null = [À COMPLÉTER], non déduit
    stripeFeeIsEstimate: !!assumptions.stripeFeeIsEstimate,
    packagingShippingCostEur: packaging, // null = [À COMPLÉTER], non déduit
    packagingCostIsEstimate: !!assumptions.packagingCostIsEstimate,
    marginEur: round2(priceEur - costResult.costPerBox - knownDeductions),
    marginComplete: stripeFeeKnown && packaging != null
  };
}

module.exports = {
  SETTINGS_KEY,
  QUANTITIES,
  CONFIGS,
  FREIGHT_SCENARIOS,
  DEFAULT_ASSUMPTIONS,
  getCostAssumptions,
  setCostAssumptions,
  computeCostPerBox,
  computeCostGrid,
  computeMargin
};
