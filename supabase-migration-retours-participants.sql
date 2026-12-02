-- Retours des participants (questionnaire de fin de fenêtre d'observation) :
-- classement par IA des textes libres, consentement de publication, lien avec la session
-- de l'étude rétrocausalité. Additif, sans impact sur l'existant.
ALTER TABLE public.synchronicity_responses
  ADD COLUMN IF NOT EXISTS orientation_temporelle text,
  ADD COLUMN IF NOT EXISTS tags text[] NOT NULL DEFAULT '{}',
  ADD COLUMN IF NOT EXISTS classified_at timestamptz,
  ADD COLUMN IF NOT EXISTS consent_publication boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS published_support_id uuid;
ALTER TABLE public.synchronicity_responses DROP CONSTRAINT IF EXISTS synchronicity_responses_orientation_check;
ALTER TABLE public.synchronicity_responses
  ADD CONSTRAINT synchronicity_responses_orientation_check
  CHECK (orientation_temporelle IS NULL OR orientation_temporelle IN ('passe','futur','les_deux','aucune','incertain'));
