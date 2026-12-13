-- ═══════════════════════════════════════════════════════════════════
-- Rollback of 2026-12-workspace-team.sql — removes invitations and the
-- team chat. Members added through accepted invitations stay members
-- (workspace_members is not touched). Chat messages are deleted.
-- Deploy the previous backend first (or accept 503 TEAM_UNAVAILABLE on the
-- team endpoints). One transaction.
-- ═══════════════════════════════════════════════════════════════════

BEGIN;
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_publication_tables WHERE pubname = 'supabase_realtime' AND schemaname = 'public' AND tablename = 'workspace_messages') THEN
    ALTER PUBLICATION supabase_realtime DROP TABLE public.workspace_messages;
  END IF;
END $$;
DROP TABLE IF EXISTS public.workspace_messages;
DROP FUNCTION IF EXISTS public.camo_is_workspace_member(uuid);
-- Team billing columns: the old backend ignores them. Dropping them loses
-- who-did-what for team charges and lets a stale team action be refunded to
-- the member instead of the owner — keep them unless the old backend is back.
DROP INDEX IF EXISTS public.credit_transactions_ws_idx;
ALTER TABLE public.credit_transactions DROP COLUMN IF EXISTS workspace_id;
ALTER TABLE public.credit_transactions DROP COLUMN IF EXISTS actor_user_id;
ALTER TABLE public.credit_actions      DROP COLUMN IF EXISTS payer_user_id;
DROP TABLE IF EXISTS public.workspace_invitations;
COMMIT;
