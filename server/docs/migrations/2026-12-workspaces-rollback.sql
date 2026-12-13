-- ═══════════════════════════════════════════════════════════════════
-- Rollback of 2026-12-workspaces.sql (PHASE 1). Run
-- 2026-12-workspaces-phase2-rollback.sql first if phase 2 was applied.
--
-- Pre-flight (nothing is changed when it fails):
--   • data in a client (non-default) workspace would become mixed into the
--     account's own data once workspace_id is gone (the old backend reads by
--     user_id), so the file stops and names the tables. Only to accept that
--     mixing deliberately, run first, in the same session (this file opens
--     its own transaction, so SET LOCAL would not reach it):
--       SET workspaces.rollback_discard_clients = 'on';
--     (rows are never deleted by this file).
--   • connections made with the new backend (ad_connections rows that are
--     not imported legacy integrations) are lost for the old backend, which
--     only reads integrations. They are listed in a NOTICE.
-- Removes: the triggers and functions, the workspace_id / ad_account_id /
-- target columns, and the new tables. integrations (legacy connections) was
-- never changed and keeps working.
-- One transaction.
-- ═══════════════════════════════════════════════════════════════════

BEGIN;

DO $$
DECLARE t text; v_n bigint; v_report text := '';
  v_tables text[] := ARRAY[
    'business_profile', 'brand_cores', 'business_website_knowledge', 'business_products',
    'business_audiences', 'business_competitors', 'business_learnings', 'business_memory',
    'campaigns', 'publish_operations', 'creative_assets', 'creative_asset_comments',
    'automation_rules', 'automation_jobs', 'automation_executions', 'automation_approvals',
    'automation_notifications', 'autopilot_recommendations', 'autopilot_tasks', 'autopilot_workflows',
    'intelligence_events', 'platform_analysis_cache', 'daily_briefing_cache', 'onboarding_sessions'];
BEGIN
  IF to_regclass('public.workspaces') IS NULL THEN RAISE NOTICE 'phase 1 not applied — nothing to roll back'; RETURN; END IF;
  FOREACH t IN ARRAY v_tables LOOP
    CONTINUE WHEN to_regclass('public.' || t) IS NULL;
    CONTINUE WHEN NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = t AND column_name = 'workspace_id');
    EXECUTE format('SELECT count(*) FROM public.%I x JOIN public.workspaces w ON w.id = x.workspace_id WHERE NOT w.is_default', t) INTO v_n;
    IF v_n > 0 THEN v_report := v_report || format('%s: %s; ', t, v_n); END IF;
  END LOOP;
  IF v_report <> '' AND coalesce(current_setting('workspaces.rollback_discard_clients', true), '') <> 'on' THEN
    RAISE EXCEPTION 'client workspaces hold data (%), which the old backend would mix into the account''s own data — rollback stopped, nothing changed', v_report;
  END IF;
  SELECT count(*) INTO v_n FROM public.ad_connections WHERE NOT legacy_integration;
  IF v_n > 0 THEN RAISE NOTICE '% connection(s) made with the new backend are not in integrations and will need reconnecting', v_n; END IF;

  FOREACH t IN ARRAY v_tables LOOP
    CONTINUE WHEN to_regclass('public.' || t) IS NULL;
    EXECUTE format('DROP TRIGGER IF EXISTS workspace_fill_default ON public.%I', t);
    EXECUTE format('DROP INDEX IF EXISTS public.%I', t || '_workspace_key');
    EXECUTE format('ALTER TABLE public.%I DROP COLUMN IF EXISTS workspace_id', t);
  END LOOP;
  IF to_regclass('public.campaigns') IS NOT NULL THEN
    ALTER TABLE public.campaigns DROP COLUMN IF EXISTS ad_account_id;
    ALTER TABLE public.campaigns DROP COLUMN IF EXISTS target;
  END IF;
  IF to_regclass('public.publish_operations') IS NOT NULL THEN
    ALTER TABLE public.publish_operations DROP COLUMN IF EXISTS ad_account_id;
  END IF;
END $$;

-- Policies first: workspaces_member_read reads workspace_members.
DO $$ BEGIN
  IF to_regclass('public.workspaces') IS NOT NULL THEN DROP POLICY IF EXISTS workspaces_member_read ON public.workspaces; END IF;
  IF to_regclass('public.workspace_members') IS NOT NULL THEN DROP POLICY IF EXISTS workspace_members_self_read ON public.workspace_members; END IF;
END $$;
DROP FUNCTION IF EXISTS public.workspace_fill_default();
DROP FUNCTION IF EXISTS public.workspace_default_for(uuid);
DROP TABLE IF EXISTS public.workspace_ad_accounts;
DROP TABLE IF EXISTS public.ad_accounts;
DROP TABLE IF EXISTS public.ad_connections;
DROP TABLE IF EXISTS public.workspace_members;
DROP TABLE IF EXISTS public.workspaces;

COMMIT;
