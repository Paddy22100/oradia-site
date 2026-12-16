-- ============================================================
-- Migration : étude « ressenti / alignement avec l'analyse »
-- À exécuter dans Supabase (projet oradia-prod) > SQL Editor.
-- Rejouable sans risque (IF NOT EXISTS).
--
-- Données : AUCUN email, AUCUN texte libre, AUCUNE intention. Seulement des codes de
-- ressenti (12 mots possibles), des codes de tonalité de l'analyse, et des identifiants
-- pseudonymes (draw_id propre au tirage, session_id déjà utilisé par l'étude rétrocausalité).
-- ============================================================

CREATE TABLE IF NOT EXISTS ressenti_alignement (
  id                    uuid PRIMARY KEY DEFAULT gen_random_uuid(),

  -- Identifiant du tirage, généré dans le navigateur (d_ + lettres/chiffres). Sert à
  -- compléter la même ligne en plusieurs étapes (ressenti, puis analyse, puis réponse).
  draw_id               text NOT NULL UNIQUE CHECK (draw_id ~ '^d_[a-z0-9]{8,40}$'),

  -- Même session que js/page-tracker.js : permet de relier au questionnaire des
  -- synchronicités via observation_windows.session_id. Jamais utilisé comme identité.
  session_id            text,
  qrng_source           text,                      -- seules les sources quantiques comptent pour l'étude
  lang                  text NOT NULL DEFAULT 'fr',

  -- Ressenti saisi par la personne : 0 à 3 mots du vocabulaire commun.
  ressenti_tags         text[] NOT NULL DEFAULT '{}'
                        CHECK (cardinality(ressenti_tags) <= 3
                           AND ressenti_tags <@ ARRAY['elan','doute','apaisement','tension','curiosite','lourdeur',
                                                      'joie','peur','clarte','attente','tristesse','colere']::text[]),
  -- true = le ressenti a été saisi avant l'apparition du premier mot de l'analyse
  -- (cas propre pour l'étude) ; false = saisi pendant ou après la lecture.
  ressenti_avant_lecture boolean,

  -- Tonalité de la lecture, décrite par le modèle sans connaître le ressenti.
  analyse_tags          text[] NOT NULL DEFAULT '{}'
                        CHECK (cardinality(analyse_tags) <= 3
                           AND analyse_tags <@ ARRAY['elan','doute','apaisement','tension','curiosite','lourdeur',
                                                     'joie','peur','clarte','attente','tristesse','colere']::text[]),

  -- Indice de Jaccard calculé par le serveur (0 = aucun mot commun, 1 = identiques).
  alignement_objectif   numeric(4,3) CHECK (alignement_objectif IS NULL OR (alignement_objectif BETWEEN 0 AND 1)),

  -- Jugement de la personne après lecture.
  alignement_declare    text CHECK (alignement_declare IN ('oui','en_partie','non')),

  -- Lectures alternatives : affichées ? laquelle parle le plus (A = lecture principale) ?
  alt_readings_shown    boolean NOT NULL DEFAULT false,
  lecture_choisie       text CHECK (lecture_choisie IN ('A','B','C')),

  created_at            timestamptz NOT NULL DEFAULT now(),
  updated_at            timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_ressenti_alignement_created ON ressenti_alignement (created_at DESC);
CREATE INDEX IF NOT EXISTS idx_ressenti_alignement_session ON ressenti_alignement (session_id);

-- Accès uniquement via service_role (fonctions serverless), comme synchronicity_responses.
ALTER TABLE ressenti_alignement ENABLE ROW LEVEL SECURITY;

-- Ajout (décembre 2026) : ce que la personne espérait entendre, saisi avant la lecture.
ALTER TABLE ressenti_alignement
  ADD COLUMN IF NOT EXISTS espoir text CHECK (espoir IN ('rassurant','stimulant','bousculant','aucun'));

-- Ajout (décembre 2026) : « aucun mot ne convient » et analyse témoin.
-- Analyse témoin : pour la même intention, une seconde analyse est générée en coulisses avec d'autres cartes
-- (tirage serveur, mêmes règles du jeu), JAMAIS montrée à la personne. Seules ses tonalités sont gardées,
-- pour mesurer ce qu'apportent les vraies cartes par rapport à la seule intention.
ALTER TABLE ressenti_alignement
  ADD COLUMN IF NOT EXISTS ressenti_aucun boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS temoin_tags text[] NOT NULL DEFAULT '{}'
    CHECK (cardinality(temoin_tags) <= 3
       AND temoin_tags <@ ARRAY['elan','doute','apaisement','tension','curiosite','lourdeur',
                                'joie','peur','clarte','attente','tristesse','colere']::text[]),
  ADD COLUMN IF NOT EXISTS temoin_cards jsonb,
  ADD COLUMN IF NOT EXISTS temoin_at timestamptz;

-- Contrôle rapide après exécution (doit renvoyer 0 ligne, la table est vide) :
-- SELECT count(*) FROM ressenti_alignement;
