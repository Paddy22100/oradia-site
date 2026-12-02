-- Ajoute 'hors_assiette' aux valeurs autorisées de transactions.urssaf_category : marqueur
-- explicite pour une recette réellement encaissée mais qui n'est PAS du chiffre d'affaires
-- (apport personnel du fondateur, remboursement non imposable...). Voir lib/urssaf.js
-- (EXCLUDED_CATEGORY) — sans cette valeur, toute recette retombait forcément dans l'une des
-- trois cases déclarables, y compris un apport personnel saisi via "Don (espèces)" faute de
-- meilleure option (incident 2026-12 : 12 982,25 € d'apport comptés à tort comme CA imposable).

ALTER TABLE transactions DROP CONSTRAINT IF EXISTS transactions_urssaf_category_check;
ALTER TABLE transactions ADD CONSTRAINT transactions_urssaf_category_check
  CHECK (urssaf_category = ANY (ARRAY['bnc'::text, 'bic_ventes'::text, 'bic_prestations'::text, 'hors_assiette'::text]));
