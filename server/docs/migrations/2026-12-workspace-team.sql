-- ═══════════════════════════════════════════════════════════════════
-- Workspace team: email invitations + team chat (2026-12)
--
-- Adds (additive only — no existing table, column or row changes):
--   workspace_invitations  an invitation to join a workspace by email with a
--                          role (owner / editor / viewer). Only the SHA-256
--                          hash of the token is stored; the token itself is
--                          only in the email. Expires after 7 days. Status:
--                          pending / accepted / revoked ("expired" is a
--                          pending row past expires_at).
--   workspace_messages     the workspace's team chat (members only).
--   Team billing (who pays for work in a workspace = its owner):
--     credit_actions.payer_user_id        the account a paid action charged,
--                                          so a refund (sweep) goes back to it
--     credit_transactions.actor_user_id   who did it (a team member)
--     credit_transactions.workspace_id    where
--   Realtime team chat:
--     public.camo_is_workspace_member(uuid)  SECURITY DEFINER helper
--     SELECT policy on workspace_messages for signed-in members only, and the
--     table in the supabase_realtime publication — so a member's browser gets
--     new messages of ITS workspaces instantly (Realtime applies RLS per
--     subscriber). Writing stays server-only (no INSERT/UPDATE/DELETE grant).
--
-- Browser access: invitations none (RLS on, no policies, grants revoked);
-- messages read-only for members (see above). The backend reads and writes
-- with the service role and checks membership and roles itself.
--
-- Safe to run more than once. One transaction.
-- Order: after 2026-12-workspaces.sql + phase 2. Run BEFORE deploying the
-- backend that serves /api/workspaces/:id/invitations and /messages (that
-- backend answers 503 TEAM_UNAVAILABLE while these tables are missing).
-- Rollback: 2026-12-workspace-team-rollback.sql
-- ═══════════════════════════════════════════════════════════════════

BEGIN;

CREATE TABLE IF NOT EXISTS public.workspace_invitations (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id  uuid NOT NULL REFERENCES public.workspaces(id) ON DELETE CASCADE,
  email         text NOT NULL CHECK (char_length(email) BETWEEN 3 AND 254),
  role          text NOT NULL DEFAULT 'editor' CHECK (role IN ('owner', 'editor', 'viewer')),
  token_hash    text NOT NULL UNIQUE,
  status        text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'accepted', 'revoked')),
  invited_by    uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  expires_at    timestamptz NOT NULL,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  accepted_at   timestamptz,
  accepted_by   uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  last_sent_at  timestamptz,
  send_count    integer NOT NULL DEFAULT 0,
  last_delivery text
);
-- One open invitation per person per workspace.
CREATE UNIQUE INDEX IF NOT EXISTS workspace_invitations_one_pending
  ON public.workspace_invitations (workspace_id, lower(email)) WHERE status = 'pending';
CREATE INDEX IF NOT EXISTS workspace_invitations_ws_idx ON public.workspace_invitations (workspace_id, created_at DESC);

CREATE TABLE IF NOT EXISTS public.workspace_messages (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES public.workspaces(id) ON DELETE CASCADE,
  user_id      uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  body         text NOT NULL CHECK (char_length(body) BETWEEN 1 AND 2000),
  created_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS workspace_messages_ws_idx ON public.workspace_messages (workspace_id, created_at DESC);

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['workspace_invitations', 'workspace_messages'] LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', t);
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN EXECUTE format('REVOKE ALL ON public.%I FROM anon', t); END IF;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN EXECUTE format('REVOKE ALL ON public.%I FROM authenticated', t); END IF;
  END LOOP;
END $$;

-- ── Team billing columns (additive, nullable) ──────────────────────
ALTER TABLE public.credit_actions      ADD COLUMN IF NOT EXISTS payer_user_id uuid;
ALTER TABLE public.credit_transactions ADD COLUMN IF NOT EXISTS actor_user_id uuid;
ALTER TABLE public.credit_transactions ADD COLUMN IF NOT EXISTS workspace_id  uuid;
CREATE INDEX IF NOT EXISTS credit_transactions_ws_idx ON public.credit_transactions (workspace_id, created_at DESC) WHERE workspace_id IS NOT NULL;

-- ── Realtime team chat: members may READ their workspaces' messages ──
CREATE OR REPLACE FUNCTION public.camo_is_workspace_member(ws uuid)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $f$
  SELECT EXISTS (
    SELECT 1 FROM public.workspace_members m
    JOIN public.workspaces w ON w.id = m.workspace_id
    WHERE m.workspace_id = ws AND m.user_id = auth.uid() AND w.archived_at IS NULL
  );
$f$;
REVOKE ALL ON FUNCTION public.camo_is_workspace_member(uuid) FROM PUBLIC;
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    GRANT EXECUTE ON FUNCTION public.camo_is_workspace_member(uuid) TO authenticated;
    GRANT SELECT ON public.workspace_messages TO authenticated;
  END IF;
END $$;
DROP POLICY IF EXISTS workspace_messages_member_read ON public.workspace_messages;
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    CREATE POLICY workspace_messages_member_read ON public.workspace_messages
      FOR SELECT TO authenticated USING (public.camo_is_workspace_member(workspace_id));
  END IF;
END $$;
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_publication WHERE pubname = 'supabase_realtime')
     AND NOT EXISTS (SELECT 1 FROM pg_publication_tables WHERE pubname = 'supabase_realtime' AND schemaname = 'public' AND tablename = 'workspace_messages') THEN
    ALTER PUBLICATION supabase_realtime ADD TABLE public.workspace_messages;
  END IF;
END $$;

COMMIT;
