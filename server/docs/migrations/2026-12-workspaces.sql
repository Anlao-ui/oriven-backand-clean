-- ═══════════════════════════════════════════════════════════════════
-- Workspaces + multiple ad-platform connections (2026-12) — PHASE 1
--
-- What it adds (additive only: no row is deleted, no existing column is
-- changed or dropped, the old backend keeps working unchanged):
--   workspaces            one per business/client. Every account gets one
--                         default workspace ("personal/business"); client
--                         workspaces are created in the app.
--   workspace_members     who can open a workspace (owner / editor / viewer).
--   ad_connections        one row per OAuth login (a user can connect several
--                         logins of the same platform). Holds the tokens:
--                         service role only, like integrations.
--   ad_accounts           the ad accounts each login can reach.
--   workspace_ad_accounts which ad accounts a workspace uses, its default per
--                         platform and the account's Page / Pixel / identity /
--                         profile (settings). An ad account belongs to at most
--                         one workspace.
--   workspace_id          nullable column (+ index, FK with ON DELETE CASCADE)
--                         on every table that holds business, brand, campaign,
--                         research, automation or plan data.
--   campaigns.ad_account_id / campaigns.target, publish_operations.ad_account_id
--                         the exact account a campaign was published to.
--
-- Existing data: every account gets a default workspace (named after its
-- business, else "My business") and every existing row is assigned to it —
-- nothing moves between accounts. The legacy integrations table is NOT
-- changed: the backend copies each legacy connection into ad_connections /
-- ad_accounts the first time it is used (services/adConnections.js).
-- Billing stays on the account (profiles, purchases, credit_*): untouched.
--
-- New rows written by the OLD backend (deploy window) get the user's default
-- workspace from a BEFORE INSERT trigger, so nothing is left unassigned.
--
-- Unique keys per workspace (business_profile, brand_cores,
-- business_website_knowledge, onboarding_sessions, business_learnings,
-- platform_analysis_cache, daily_briefing_cache) are
-- ADDED here next to the old per-user ones. The old per-user keys are dropped
-- by PHASE 2 (2026-12-workspaces-phase2.sql), run right after the new backend
-- is live: until then a second workspace of the same account cannot save its
-- own business profile/brand/plan (the request fails; nothing is overwritten).
--
-- Browser access: the 2026-11 browser lockdown gives browsers nothing on new
-- tables; this file also revokes explicitly and enables RLS (no policies =
-- service role only, read policies by membership for defence in depth).
--
-- Safe to run more than once. One transaction.
-- Order: after all 2026-10/11 migrations. Then deploy the backend, then
-- 2026-12-workspaces-phase2.sql, then the frontend.
-- Rollback: 2026-12-workspaces-rollback.sql
-- ═══════════════════════════════════════════════════════════════════

BEGIN;

-- gen_random_uuid() is built into Postgres 13+ (Supabase: 15); no extension needed.

-- ── Tables ──────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.workspaces (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  name          text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 80),
  kind          text NOT NULL DEFAULT 'client' CHECK (kind IN ('business', 'client')),
  is_default    boolean NOT NULL DEFAULT false,
  settings      jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  archived_at   timestamptz,
  CHECK (NOT (is_default AND archived_at IS NOT NULL))
);
CREATE UNIQUE INDEX IF NOT EXISTS workspaces_one_default ON public.workspaces (owner_user_id) WHERE is_default;
CREATE INDEX IF NOT EXISTS workspaces_owner_idx ON public.workspaces (owner_user_id);

CREATE TABLE IF NOT EXISTS public.workspace_members (
  workspace_id uuid NOT NULL REFERENCES public.workspaces(id) ON DELETE CASCADE,
  user_id      uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  role         text NOT NULL DEFAULT 'editor' CHECK (role IN ('owner', 'editor', 'viewer')),
  added_by     uuid,
  created_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, user_id)
);
CREATE INDEX IF NOT EXISTS workspace_members_user_idx ON public.workspace_members (user_id);

CREATE TABLE IF NOT EXISTS public.ad_connections (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id            uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  provider           text NOT NULL CHECK (provider IN ('meta_ads', 'google_ads', 'tiktok_ads', 'pinterest_ads', 'snapchat_ads')),
  external_user_id   text NOT NULL,
  external_user_name text,
  access_token       text,
  refresh_token      text,
  token_expiry       timestamptz,
  scopes             text,
  status             text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'reauth', 'revoked')),
  meta               jsonb NOT NULL DEFAULT '{}'::jsonb,
  legacy_integration boolean NOT NULL DEFAULT false,
  connected_at       timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now(),
  UNIQUE (user_id, provider, external_user_id)
);
CREATE INDEX IF NOT EXISTS ad_connections_user_idx ON public.ad_connections (user_id, provider);

CREATE TABLE IF NOT EXISTS public.ad_accounts (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  connection_id       uuid NOT NULL REFERENCES public.ad_connections(id) ON DELETE CASCADE,
  user_id             uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  provider            text NOT NULL,
  external_account_id text NOT NULL,
  name                text,
  currency            text,
  timezone            text,
  status              text,
  meta                jsonb NOT NULL DEFAULT '{}'::jsonb,
  discovered_at       timestamptz NOT NULL DEFAULT now(),
  UNIQUE (connection_id, external_account_id)
);
CREATE INDEX IF NOT EXISTS ad_accounts_user_idx ON public.ad_accounts (user_id, provider);

CREATE TABLE IF NOT EXISTS public.workspace_ad_accounts (
  workspace_id  uuid NOT NULL REFERENCES public.workspaces(id) ON DELETE CASCADE,
  ad_account_id uuid NOT NULL REFERENCES public.ad_accounts(id) ON DELETE CASCADE,
  provider      text NOT NULL,
  is_default    boolean NOT NULL DEFAULT false,
  settings      jsonb NOT NULL DEFAULT '{}'::jsonb,
  linked_by     uuid,
  linked_at     timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, ad_account_id),
  UNIQUE (ad_account_id)                       -- one workspace per ad account
);
CREATE UNIQUE INDEX IF NOT EXISTS workspace_ad_accounts_one_default ON public.workspace_ad_accounts (workspace_id, provider) WHERE is_default;

-- ── Default workspace helper + insert trigger ───────────────────────
-- Returns (creating when missing) the default workspace of an account.
CREATE OR REPLACE FUNCTION public.workspace_default_for(p_user uuid)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE v uuid; v_name text;
BEGIN
  IF p_user IS NULL THEN RETURN NULL; END IF;
  SELECT id INTO v FROM public.workspaces WHERE owner_user_id = p_user AND is_default LIMIT 1;
  IF v IS NOT NULL THEN RETURN v; END IF;
  IF NOT EXISTS (SELECT 1 FROM auth.users WHERE id = p_user) THEN RETURN NULL; END IF;
  IF to_regclass('public.business_profile') IS NOT NULL THEN
    EXECUTE 'SELECT NULLIF(btrim(company_name), '''') FROM public.business_profile WHERE user_id = $1 LIMIT 1' INTO v_name USING p_user;
  END IF;
  INSERT INTO public.workspaces (owner_user_id, name, kind, is_default)
  VALUES (p_user, left(coalesce(v_name, 'My business'), 80), 'business', true)
  ON CONFLICT (owner_user_id) WHERE is_default DO NOTHING;
  SELECT id INTO v FROM public.workspaces WHERE owner_user_id = p_user AND is_default LIMIT 1;
  INSERT INTO public.workspace_members (workspace_id, user_id, role) VALUES (v, p_user, 'owner') ON CONFLICT DO NOTHING;
  RETURN v;
END $$;
REVOKE ALL ON FUNCTION public.workspace_default_for(uuid) FROM PUBLIC;
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN EXECUTE 'REVOKE ALL ON FUNCTION public.workspace_default_for(uuid) FROM anon'; END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN EXECUTE 'REVOKE ALL ON FUNCTION public.workspace_default_for(uuid) FROM authenticated'; END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN EXECUTE 'GRANT EXECUTE ON FUNCTION public.workspace_default_for(uuid) TO service_role'; END IF;
END $$;

-- A row inserted without a workspace (old backend, browser brand save) goes to
-- the owner's default workspace.
CREATE OR REPLACE FUNCTION public.workspace_fill_default()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  IF NEW.workspace_id IS NULL AND NEW.user_id IS NOT NULL THEN
    NEW.workspace_id := public.workspace_default_for(NEW.user_id);
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION public.workspace_fill_default() FROM PUBLIC;

-- ── Default workspace for every existing account ────────────────────
-- Named after the business profile's company name when there is one.
DO $$
BEGIN
  IF to_regclass('public.business_profile') IS NOT NULL THEN
    INSERT INTO public.workspaces (owner_user_id, name, kind, is_default)
    SELECT p.id, left(coalesce((SELECT NULLIF(btrim(b.company_name), '') FROM public.business_profile b WHERE b.user_id = p.id LIMIT 1), 'My business'), 80), 'business', true
      FROM public.profiles p JOIN auth.users u ON u.id = p.id
     WHERE NOT EXISTS (SELECT 1 FROM public.workspaces w WHERE w.owner_user_id = p.id AND w.is_default);
  ELSE
    INSERT INTO public.workspaces (owner_user_id, name, kind, is_default)
    SELECT p.id, 'My business', 'business', true
      FROM public.profiles p JOIN auth.users u ON u.id = p.id
     WHERE NOT EXISTS (SELECT 1 FROM public.workspaces w WHERE w.owner_user_id = p.id AND w.is_default);
  END IF;
END $$;
INSERT INTO public.workspace_members (workspace_id, user_id, role)
SELECT w.id, w.owner_user_id, 'owner' FROM public.workspaces w
ON CONFLICT DO NOTHING;

-- ── workspace_id on every workspace-owned table ─────────────────────
DO $$
DECLARE
  t text; v_missing bigint;
  v_tables text[] := ARRAY[
    'business_profile', 'brand_cores', 'business_website_knowledge', 'business_products',
    'business_audiences', 'business_competitors', 'business_learnings', 'business_memory',
    'campaigns', 'publish_operations', 'creative_assets', 'creative_asset_comments',
    'automation_rules', 'automation_jobs', 'automation_executions', 'automation_approvals',
    'automation_notifications', 'autopilot_recommendations', 'autopilot_tasks', 'autopilot_workflows',
    'intelligence_events', 'platform_analysis_cache', 'daily_briefing_cache', 'onboarding_sessions'];
BEGIN
  FOREACH t IN ARRAY v_tables LOOP
    CONTINUE WHEN to_regclass('public.' || t) IS NULL;
    CONTINUE WHEN NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = t AND column_name = 'user_id');
    EXECUTE format('ALTER TABLE public.%I ADD COLUMN IF NOT EXISTS workspace_id uuid', t);
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = ('public.' || t)::regclass AND conname = t || '_workspace_fk') THEN
      EXECUTE format('ALTER TABLE public.%I ADD CONSTRAINT %I FOREIGN KEY (workspace_id) REFERENCES public.workspaces(id) ON DELETE CASCADE', t, t || '_workspace_fk');
    END IF;
    EXECUTE format('CREATE INDEX IF NOT EXISTS %I ON public.%I (workspace_id)', t || '_workspace_idx', t);
    -- Backfill: the owner's default workspace (accounts that still exist).
    EXECUTE format('UPDATE public.%I x SET workspace_id = w.id FROM public.workspaces w
                     WHERE x.workspace_id IS NULL AND w.owner_user_id = x.user_id AND w.is_default', t);
    EXECUTE format('SELECT count(*) FROM public.%I WHERE workspace_id IS NULL', t) INTO v_missing;
    IF v_missing > 0 THEN RAISE NOTICE '%: % row(s) without an existing account keep workspace_id NULL (never shown in any workspace)', t, v_missing; END IF;
    EXECUTE format('DROP TRIGGER IF EXISTS workspace_fill_default ON public.%I', t);
    EXECUTE format('CREATE TRIGGER workspace_fill_default BEFORE INSERT ON public.%I FOR EACH ROW EXECUTE FUNCTION public.workspace_fill_default()', t);
  END LOOP;
END $$;

-- Per-workspace unique keys, next to the old per-user ones (PHASE 2 drops those).
DO $$
BEGIN
  IF to_regclass('public.business_profile') IS NOT NULL THEN
    CREATE UNIQUE INDEX IF NOT EXISTS business_profile_workspace_key ON public.business_profile (workspace_id);
  END IF;
  IF to_regclass('public.brand_cores') IS NOT NULL THEN
    CREATE UNIQUE INDEX IF NOT EXISTS brand_cores_workspace_key ON public.brand_cores (workspace_id);
  END IF;
  IF to_regclass('public.business_website_knowledge') IS NOT NULL THEN
    CREATE UNIQUE INDEX IF NOT EXISTS business_website_knowledge_workspace_key ON public.business_website_knowledge (workspace_id);
  END IF;
  IF to_regclass('public.onboarding_sessions') IS NOT NULL THEN
    CREATE UNIQUE INDEX IF NOT EXISTS onboarding_sessions_workspace_key ON public.onboarding_sessions (workspace_id);
  END IF;
  IF to_regclass('public.business_learnings') IS NOT NULL
     AND (SELECT count(*) FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'business_learnings'
           AND column_name IN ('entity_type', 'entity_name', 'category')) = 3 THEN
    CREATE UNIQUE INDEX IF NOT EXISTS business_learnings_workspace_key ON public.business_learnings (workspace_id, entity_type, entity_name, category);
  END IF;
  IF to_regclass('public.platform_analysis_cache') IS NOT NULL
     AND (SELECT count(*) FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'platform_analysis_cache'
           AND column_name IN ('platform', 'date_range')) = 2 THEN
    CREATE UNIQUE INDEX IF NOT EXISTS platform_analysis_cache_workspace_key ON public.platform_analysis_cache (workspace_id, platform, date_range);
  END IF;
  IF to_regclass('public.daily_briefing_cache') IS NOT NULL
     AND EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'daily_briefing_cache' AND column_name = 'local_date') THEN
    CREATE UNIQUE INDEX IF NOT EXISTS daily_briefing_cache_workspace_key ON public.daily_briefing_cache (workspace_id, local_date);
  END IF;
END $$;

-- The exact ad account of a campaign (kept for good; actions use it).
DO $$
BEGIN
  IF to_regclass('public.campaigns') IS NOT NULL THEN
    ALTER TABLE public.campaigns ADD COLUMN IF NOT EXISTS ad_account_id uuid REFERENCES public.ad_accounts(id) ON DELETE SET NULL;
    ALTER TABLE public.campaigns ADD COLUMN IF NOT EXISTS target jsonb;
    CREATE INDEX IF NOT EXISTS campaigns_ad_account_idx ON public.campaigns (ad_account_id);
  END IF;
  IF to_regclass('public.publish_operations') IS NOT NULL THEN
    ALTER TABLE public.publish_operations ADD COLUMN IF NOT EXISTS ad_account_id uuid REFERENCES public.ad_accounts(id) ON DELETE SET NULL;
  END IF;
END $$;

-- ── Browser access: none on the new tables (service role only) ──────
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['workspaces', 'workspace_members', 'ad_connections', 'ad_accounts', 'workspace_ad_accounts'] LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', t);
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN EXECUTE format('REVOKE ALL ON public.%I FROM anon', t); END IF;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN EXECUTE format('REVOKE ALL ON public.%I FROM authenticated', t); END IF;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON public.%I TO service_role', t); END IF;
  END LOOP;
END $$;
-- Defence in depth (no browser grant uses them today): members may read
-- their own workspaces and memberships. Tokens (ad_connections) have no policy.
DROP POLICY IF EXISTS workspaces_member_read ON public.workspaces;
CREATE POLICY workspaces_member_read ON public.workspaces FOR SELECT
  USING (EXISTS (SELECT 1 FROM public.workspace_members m WHERE m.workspace_id = workspaces.id AND m.user_id = auth.uid()));
DROP POLICY IF EXISTS workspace_members_self_read ON public.workspace_members;
CREATE POLICY workspace_members_self_read ON public.workspace_members FOR SELECT
  USING (user_id = auth.uid());

-- ── Self-check ──────────────────────────────────────────────────────
DO $$
DECLARE v_without bigint;
BEGIN
  SELECT count(*) INTO v_without FROM public.profiles p JOIN auth.users u ON u.id = p.id
   WHERE NOT EXISTS (SELECT 1 FROM public.workspaces w WHERE w.owner_user_id = p.id AND w.is_default);
  IF v_without > 0 THEN RAISE EXCEPTION 'workspaces: % account(s) without a default workspace', v_without; END IF;
END $$;

COMMIT;
