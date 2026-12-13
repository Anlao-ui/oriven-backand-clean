-- ═══════════════════════════════════════════════════════════════════
-- Workspaces (2026-12) — PHASE 2: drop the per-account unique keys
--
-- Run right AFTER the new backend is live (it writes these tables per
-- workspace). The old backend upserts with ON CONFLICT (user_id) and stops
-- working against these tables once this has run — do not run it before.
--
-- Changes (no row is deleted or changed):
--   business_profile, brand_cores, business_website_knowledge,
--   onboarding_sessions: the unique key / primary key on (user_id) alone is
--     removed; the per-workspace key from PHASE 1 stays. A table whose
--     PRIMARY KEY was (user_id) gets an id uuid primary key instead.
--   business_learnings: the (user_id, entity_type, entity_name, category) key
--     is removed; (workspace_id, entity_type, entity_name, category) stays.
--   platform_analysis_cache (user_id, platform, date_range) and
--   daily_briefing_cache (user_id, local_date): same, per workspace.
-- Constraint names are found in the catalogue (production names are not
-- assumed). Safe to run more than once. One transaction.
-- Rollback: 2026-12-workspaces-phase2-rollback.sql
-- ═══════════════════════════════════════════════════════════════════

BEGIN;

DO $$
DECLARE
  t text; r record; v_cols text[]; v_rel regclass;
  v_single text[] := ARRAY['business_profile', 'brand_cores', 'business_website_knowledge', 'onboarding_sessions'];
BEGIN
  -- Phase 1 must be in place.
  IF to_regclass('public.workspaces') IS NULL THEN RAISE EXCEPTION 'run 2026-12-workspaces.sql first'; END IF;

  FOREACH t IN ARRAY v_single || ARRAY['business_learnings', 'platform_analysis_cache', 'daily_briefing_cache'] LOOP
    v_rel := to_regclass('public.' || t);
    CONTINUE WHEN v_rel IS NULL;
    v_cols := CASE t WHEN 'business_learnings' THEN ARRAY['user_id', 'entity_type', 'entity_name', 'category']
                     WHEN 'platform_analysis_cache' THEN ARRAY['user_id', 'platform', 'date_range']
                     WHEN 'daily_briefing_cache' THEN ARRAY['user_id', 'local_date']
                     ELSE ARRAY['user_id'] END;
    IF to_regclass('public.' || t || '_workspace_key') IS NULL THEN
      IF t IN ('platform_analysis_cache', 'daily_briefing_cache') THEN CONTINUE; END IF;  -- caches without those columns
      RAISE EXCEPTION '%: per-workspace key missing — run 2026-12-workspaces.sql first', t;
    END IF;
    -- Constraints (unique or primary key) on exactly these columns.
    FOR r IN
      SELECT c.conname, c.contype FROM pg_constraint c
       WHERE c.conrelid = v_rel AND c.contype IN ('u', 'p')
         AND (SELECT array_agg(a.attname::text ORDER BY a.attname) FROM pg_attribute a WHERE a.attrelid = v_rel AND a.attnum = ANY (c.conkey))
             = (SELECT array_agg(x ORDER BY x) FROM unnest(v_cols) x)
    LOOP
      IF r.contype = 'p' THEN
        EXECUTE format('ALTER TABLE public.%I DROP CONSTRAINT %I', t, r.conname);
        EXECUTE format('ALTER TABLE public.%I ADD COLUMN IF NOT EXISTS id uuid DEFAULT gen_random_uuid()', t);
        EXECUTE format('UPDATE public.%I SET id = gen_random_uuid() WHERE id IS NULL', t);
        EXECUTE format('ALTER TABLE public.%I ALTER COLUMN id SET NOT NULL', t);
        EXECUTE format('ALTER TABLE public.%I ADD CONSTRAINT %I PRIMARY KEY (id)', t, t || '_pkey');
        EXECUTE format('ALTER TABLE public.%I ALTER COLUMN user_id SET NOT NULL', t);
        RAISE NOTICE '%: primary key (%) replaced by id', t, array_to_string(v_cols, ', ');
      ELSE
        EXECUTE format('ALTER TABLE public.%I DROP CONSTRAINT %I', t, r.conname);
        RAISE NOTICE '%: unique key % dropped', t, r.conname;
      END IF;
    END LOOP;
    -- Plain unique indexes on exactly these columns (not backing a constraint).
    FOR r IN
      SELECT i.indexrelid::regclass::text AS idx FROM pg_index i
       WHERE i.indrelid = v_rel AND i.indisunique AND NOT i.indisprimary
         AND NOT EXISTS (SELECT 1 FROM pg_constraint c WHERE c.conindid = i.indexrelid)
         AND i.indpred IS NULL
         AND (SELECT array_agg(a.attname::text ORDER BY a.attname) FROM pg_attribute a WHERE a.attrelid = v_rel AND a.attnum = ANY (i.indkey::int2[]))
             = (SELECT array_agg(x ORDER BY x) FROM unnest(v_cols) x)
    LOOP
      EXECUTE format('DROP INDEX %s', r.idx);
      RAISE NOTICE '%: unique index % dropped', t, r.idx;
    END LOOP;
    EXECUTE format('CREATE INDEX IF NOT EXISTS %I ON public.%I (user_id)', t || '_user_idx', t);
  END LOOP;
END $$;

COMMIT;
