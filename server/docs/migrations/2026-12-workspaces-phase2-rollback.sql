-- ═══════════════════════════════════════════════════════════════════
-- Rollback of 2026-12-workspaces-phase2.sql — puts the per-account unique
-- keys back (needed before running the OLD backend again).
--
-- Only possible while every account has at most one row in these tables,
-- i.e. no client workspace saved its own business profile / brand / website
-- / plan yet. Pre-flight: if any account has more than one row, nothing is
-- changed and the file stops, naming the table and the number of accounts.
-- Business data rows are never deleted by this file: move or remove
-- client-workspace rows deliberately first (non-default workspace_id). Only
-- client-workspace CACHE rows (platform_analysis_cache, daily_briefing_cache)
-- are removed; they are rebuilt on demand.
-- A primary key replaced by phase 2 comes back as a UNIQUE key (the id
-- primary key stays). One transaction.
-- ═══════════════════════════════════════════════════════════════════

BEGIN;

DO $$
DECLARE t text; v_dupes bigint;
BEGIN
  FOREACH t IN ARRAY ARRAY['business_profile', 'brand_cores', 'business_website_knowledge', 'onboarding_sessions'] LOOP
    CONTINUE WHEN to_regclass('public.' || t) IS NULL;
    EXECUTE format('SELECT count(*) FROM (SELECT user_id FROM public.%I GROUP BY user_id HAVING count(*) > 1) d', t) INTO v_dupes;
    IF v_dupes > 0 THEN RAISE EXCEPTION '%: % account(s) have rows in more than one workspace — rollback stopped, nothing changed', t, v_dupes; END IF;
  END LOOP;
  IF to_regclass('public.business_learnings') IS NOT NULL THEN
    SELECT count(*) INTO v_dupes FROM (SELECT 1 FROM public.business_learnings GROUP BY user_id, entity_type, entity_name, category HAVING count(*) > 1) d;
    IF v_dupes > 0 THEN RAISE EXCEPTION 'business_learnings: % duplicate learning(s) across workspaces — rollback stopped, nothing changed', v_dupes; END IF;
  END IF;

  FOREACH t IN ARRAY ARRAY['business_profile', 'brand_cores', 'business_website_knowledge', 'onboarding_sessions'] LOOP
    CONTINUE WHEN to_regclass('public.' || t) IS NULL;
    EXECUTE format('CREATE UNIQUE INDEX IF NOT EXISTS %I ON public.%I (user_id)', t || '_user_key', t);
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = ('public.' || t)::regclass AND conname = t || '_user_key') THEN
      EXECUTE format('ALTER TABLE public.%I ADD CONSTRAINT %I UNIQUE USING INDEX %I', t, t || '_user_key', t || '_user_key');
    END IF;
  END LOOP;
  IF to_regclass('public.business_learnings') IS NOT NULL THEN
    CREATE UNIQUE INDEX IF NOT EXISTS business_learnings_user_key ON public.business_learnings (user_id, entity_type, entity_name, category);
  END IF;
  -- Caches: a row per workspace becomes a row per account again (cached
  -- analyses/briefings of client workspaces are removed; they are rebuilt).
  IF to_regclass('public.platform_analysis_cache_workspace_key') IS NOT NULL THEN
    DELETE FROM public.platform_analysis_cache x USING public.workspaces w WHERE w.id = x.workspace_id AND NOT w.is_default;
    CREATE UNIQUE INDEX IF NOT EXISTS platform_analysis_cache_user_key ON public.platform_analysis_cache (user_id, platform, date_range);
  END IF;
  IF to_regclass('public.daily_briefing_cache_workspace_key') IS NOT NULL THEN
    DELETE FROM public.daily_briefing_cache x USING public.workspaces w WHERE w.id = x.workspace_id AND NOT w.is_default;
    CREATE UNIQUE INDEX IF NOT EXISTS daily_briefing_cache_user_key ON public.daily_briefing_cache (user_id, local_date);
  END IF;
END $$;

COMMIT;
