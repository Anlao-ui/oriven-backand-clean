// ════════════════════════════════════════════════════════════════
// Workspaces migrations (2026-12) — runs the REAL SQL files against a real
// Postgres (PGlite) set up like Supabase (roles anon / authenticated /
// service_role, auth.users, auth.uid(), default "GRANT ALL" privileges),
// with tables shaped like production's (a user_id primary key, a user_id
// unique constraint, a plain unique index, composite keys).
//
// Proves:
//   phase 1   every existing account gets ONE default workspace (named after
//             its business); every row of its data moves into it; nothing
//             else changes (row counts and contents, credits, connections);
//             the old backend keeps working (insert without workspace_id,
//             upsert ON CONFLICT (user_id)); browsers can't read the new
//             connection tables; running it twice changes nothing.
//   phase 2   a second profile per account (client workspace) becomes
//             possible; a user_id primary key becomes an id; idempotent.
//   rollbacks refuse while client workspaces hold data, then restore the
//             old keys and columns without deleting account data.
//
// Needs @electric-sql/pglite (not a dependency of this app):
//   npm install --no-save @electric-sql/pglite   (or set PGLITE_PATH)
// RUN: node tests/workspaces-migration.test.js   (from oriven-backend/server)
// ════════════════════════════════════════════════════════════════
const fs = require('fs');
const path = require('path');
const MIG = path.resolve(__dirname, '..', 'docs', 'migrations');
let PGlite;
try { PGlite = require(process.env.PGLITE_PATH || '@electric-sql/pglite').PGlite; } catch (_) {
  console.log('SKIPPED — @electric-sql/pglite not installed (npm install --no-save @electric-sql/pglite, or set PGLITE_PATH).');
  process.exit(0);
}
let pass = 0, fail = 0;
const check = (n, ok, info) => { ok ? pass++ : fail++; console.log((ok ? '  PASS — ' : '  FAIL — ') + n + (ok || info === undefined ? '' : ' :: ' + JSON.stringify(info).slice(0, 400))); };
const sql = (f) => fs.readFileSync(path.join(MIG, f), 'utf8');
const A = '11111111-1111-4111-8111-111111111111', B = '22222222-2222-4222-8222-222222222222';
const C = '33333333-3333-4333-8333-333333333333', X = '99999999-9999-4999-8999-999999999999'; // X: deleted account (orphan rows)

const DATA_TABLES = ['profiles', 'business_profile', 'brand_cores', 'onboarding_sessions', 'business_learnings', 'platform_analysis_cache', 'daily_briefing_cache', 'campaigns', 'publish_operations', 'automation_rules', 'integrations', 'credit_transactions'];
const COLS = { // the original columns, to compare contents before/after
  profiles: 'id, email, credits_balance, subscription_status', business_profile: 'user_id, company_name', brand_cores: 'id, user_id, brand_data',
  onboarding_sessions: 'id, user_id, step', business_learnings: 'id, user_id, entity_type, entity_name, category, note',
  platform_analysis_cache: 'id, user_id, platform, date_range, payload', daily_briefing_cache: 'user_id, local_date, payload',
  campaigns: 'id, user_id, name, external_account_id', publish_operations: 'id, user_id, platform, external_campaign_id',
  automation_rules: 'id, user_id, name', integrations: 'id, user_id, provider, access_token', credit_transactions: 'id, user_id, amount',
};

(async () => {
  const db = new PGlite();
  const q = async (s, p) => (await db.query(s, p)).rows;
  const one = async (s, p) => (await q(s, p))[0];
  const tryExec = async (s) => { try { await db.exec(s); return null; } catch (e) { try { await db.exec('ROLLBACK'); } catch (_) {} return e; } };
  async function snapshot() {
    const out = {};
    for (const t of DATA_TABLES) out[t] = JSON.stringify(await q(`SELECT ${COLS[t]} FROM public.${t} ORDER BY 1, 2`));
    return out;
  }
  async function asUser(uid, s) {
    await db.exec(`BEGIN; SET LOCAL ROLE authenticated; SELECT set_config('request.jwt.claim.sub', '${uid}', true);`);
    try { return { rows: (await db.query(s)).rows }; } catch (e) { return { error: e.message }; } finally { await db.exec('ROLLBACK'); }
  }

  await db.exec(`
    CREATE ROLE anon NOLOGIN; CREATE ROLE authenticated NOLOGIN; CREATE ROLE service_role NOLOGIN BYPASSRLS;
    CREATE SCHEMA auth;
    CREATE TABLE auth.users (id uuid PRIMARY KEY, email text);
    CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $$ SELECT nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
    GRANT USAGE ON SCHEMA auth TO anon, authenticated, service_role;
    GRANT EXECUTE ON FUNCTION auth.uid() TO anon, authenticated, service_role;
    GRANT USAGE ON SCHEMA public TO anon, authenticated, service_role;
    ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON TABLES TO anon, authenticated, service_role;
    ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON SEQUENCES TO anon, authenticated, service_role;
    ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT EXECUTE ON FUNCTIONS TO anon, authenticated, service_role;
    INSERT INTO auth.users VALUES ('${A}', 'a@example.invalid'), ('${B}', 'b@example.invalid');

    CREATE TABLE public.profiles (id uuid PRIMARY KEY, email text, credits_balance int, subscription_status text);
    INSERT INTO public.profiles VALUES ('${A}', 'a@example.invalid', 640, 'professional'), ('${B}', 'b@example.invalid', 90, 'creator');
    -- production-like shapes: a user_id PRIMARY KEY, a UNIQUE constraint, a plain unique index, composite keys
    CREATE TABLE public.business_profile (user_id uuid PRIMARY KEY, company_name text);
    CREATE TABLE public.brand_cores (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), user_id uuid UNIQUE, brand_data jsonb);
    CREATE TABLE public.onboarding_sessions (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), user_id uuid NOT NULL, step text);
    CREATE UNIQUE INDEX onboarding_sessions_user_uniq ON public.onboarding_sessions (user_id);
    CREATE TABLE public.business_learnings (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), user_id uuid, entity_type text, entity_name text, category text, note text,
      UNIQUE (user_id, entity_type, entity_name, category));
    CREATE TABLE public.platform_analysis_cache (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), user_id uuid, platform text, date_range text, payload jsonb,
      UNIQUE (user_id, platform, date_range));
    CREATE TABLE public.daily_briefing_cache (user_id uuid, local_date date, payload jsonb, PRIMARY KEY (user_id, local_date));
    CREATE TABLE public.campaigns (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), user_id uuid, name text, external_account_id text);
    CREATE TABLE public.publish_operations (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), user_id uuid, platform text, external_campaign_id text);
    CREATE TABLE public.automation_rules (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), user_id uuid, name text);
    CREATE TABLE public.integrations (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), user_id uuid, provider text, access_token text);
    CREATE TABLE public.credit_transactions (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), user_id uuid, amount int, created_at timestamptz DEFAULT now());
    CREATE TABLE public.credit_actions (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), user_id uuid NOT NULL, lane text, status text, credits_cost int, charged boolean);
    CREATE PUBLICATION supabase_realtime;
    DO $$ DECLARE t text; BEGIN FOREACH t IN ARRAY ARRAY['business_profile','brand_cores','onboarding_sessions','business_learnings','platform_analysis_cache','daily_briefing_cache','campaigns','publish_operations','automation_rules','integrations','credit_transactions'] LOOP
      EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', t);
      EXECUTE format('CREATE POLICY own_rows ON public.%I FOR SELECT TO authenticated USING (auth.uid() = user_id)', t); END LOOP; END $$;

    INSERT INTO public.business_profile VALUES ('${A}', 'Ann''s Candles');
    INSERT INTO public.brand_cores (user_id, brand_data) VALUES ('${A}', '{"tagline":"Hand-poured"}'), ('${B}', '{"tagline":"B brand"}');
    INSERT INTO public.onboarding_sessions (user_id, step) VALUES ('${A}', 'done');
    INSERT INTO public.business_learnings (user_id, entity_type, entity_name, category, note) VALUES ('${A}', 'campaign', 'Spring', 'creative', 'video wins');
    INSERT INTO public.platform_analysis_cache (user_id, platform, date_range, payload) VALUES ('${A}', 'meta', 'last_30d', '{"spend":120}');
    INSERT INTO public.daily_briefing_cache VALUES ('${A}', '2026-12-10', '{"brief":"A"}');
    INSERT INTO public.campaigns (user_id, name, external_account_id) VALUES ('${A}', 'Spring', 'act_111'), ('${B}', 'B launch', 'act_222'), ('${X}', 'orphan', 'act_999');
    INSERT INTO public.publish_operations (user_id, platform, external_campaign_id) VALUES ('${A}', 'meta', '2001');
    INSERT INTO public.automation_rules (user_id, name) VALUES ('${A}', 'Pause big spenders');
    INSERT INTO public.integrations (user_id, provider, access_token) VALUES ('${A}', 'meta_ads', 'meta-token-A'), ('${B}', 'tiktok_ads', 'tt-token-B');
    INSERT INTO public.credit_transactions (user_id, amount) VALUES ('${A}', -30), ('${B}', 500);
  `);
  const before = await snapshot();

  // ── Phase 1 ──
  console.log('\nPhase 1 (2026-12-workspaces.sql)');
  let err = await tryExec(sql('2026-12-workspaces.sql'));
  check('P1.1 runs without error', !err, err && err.message);
  const ws = await q(`SELECT id, owner_user_id, name, kind, is_default FROM public.workspaces ORDER BY owner_user_id`);
  check('P1.2 one default workspace per existing account', ws.length === 2 && ws.every((w) => w.is_default), ws);
  const wsA = ws.find((w) => w.owner_user_id === A), wsB = ws.find((w) => w.owner_user_id === B);
  check('P1.3 named after the business (A) / "My business" (B, no profile)', wsA && wsA.name === 'Ann\'s Candles' && wsB && wsB.name === 'My business', ws);
  const mem = await q(`SELECT workspace_id, user_id, role FROM public.workspace_members`);
  check('P1.4 each owner is the owner member of their workspace', mem.length === 2 && mem.every((m) => m.role === 'owner' && ws.some((w) => w.id === m.workspace_id && w.owner_user_id === m.user_id)), mem);
  let wrong = [];
  for (const t of ['business_profile', 'brand_cores', 'onboarding_sessions', 'business_learnings', 'platform_analysis_cache', 'daily_briefing_cache', 'campaigns', 'publish_operations', 'automation_rules']) {
    const bad = await q(`SELECT x.user_id, x.workspace_id FROM public.${t} x LEFT JOIN public.workspaces w ON w.owner_user_id = x.user_id AND w.is_default
                         WHERE x.user_id <> '${X}' AND x.workspace_id IS DISTINCT FROM w.id`);
    if (bad.length) wrong.push(t);
  }
  check('P1.5 every row of every account is in that account’s default workspace', !wrong.length, wrong);
  const orphan = await one(`SELECT workspace_id FROM public.campaigns WHERE user_id = '${X}'`);
  check('P1.6 rows of a deleted account stay (workspace_id NULL: in no workspace)', orphan && orphan.workspace_id === null);
  const after = await snapshot();
  const changed = DATA_TABLES.filter((t) => before[t] !== after[t]);
  check('P1.7 no row added, removed or changed in any existing table (profiles, credits, connections included)', !changed.length, changed);
  check('P1.8 integrations has no workspace column (legacy connections untouched)', !(await one(`SELECT 1 AS x FROM information_schema.columns WHERE table_name = 'integrations' AND column_name = 'workspace_id'`)));
  check('P1.9 campaigns can remember their ad account (ad_account_id, target)', (await q(`SELECT column_name FROM information_schema.columns WHERE table_name = 'campaigns' AND column_name IN ('ad_account_id', 'target')`)).length === 2);

  // The old backend keeps working between phase 1 and the new backend.
  err = await tryExec(`INSERT INTO public.business_profile (user_id, company_name) VALUES ('${B}', 'B Bikes') ON CONFLICT (user_id) DO UPDATE SET company_name = excluded.company_name`);
  const bp = await one(`SELECT workspace_id FROM public.business_profile WHERE user_id = '${B}'`);
  check('P1.10 old backend: upsert ON CONFLICT (user_id) works; the trigger files it in the default workspace', !err && bp && bp.workspace_id === wsB.id, err && err.message);
  await db.exec(`INSERT INTO auth.users VALUES ('${C}', 'c@example.invalid'); INSERT INTO public.profiles VALUES ('${C}', 'c@example.invalid', 0, 'none');`);
  err = await tryExec(`INSERT INTO public.campaigns (user_id, name) VALUES ('${C}', 'first')`);
  const cc = await one(`SELECT c.workspace_id, w.is_default, w.owner_user_id FROM public.campaigns c JOIN public.workspaces w ON w.id = c.workspace_id WHERE c.user_id = '${C}'`);
  check('P1.11 a new account’s first row creates its default workspace (trigger)', !err && cc && cc.is_default && cc.owner_user_id === C, err ? err.message : cc);

  // Browsers.
  let r = await asUser(A, `SELECT id FROM public.workspaces`);
  check('P1.12 a signed-in browser has no access to the new tables (backend only)', !!r.error, r);
  r = await asUser(A, `SELECT access_token FROM public.ad_connections`);
  check('P1.13 … in particular not to ad-platform tokens', !!r.error && /permission/i.test(r.error), r);
  r = await asUser(A, `SELECT public.workspace_default_for('${B}')`);
  check('P1.14 a browser cannot call workspace_default_for', !!r.error, r);
  r = await asUser(A, `SELECT user_id FROM public.campaigns`);
  check('P1.15 existing per-user read policies unchanged (A still sees only own campaigns)', !r.error && r.rows.length === 1 && r.rows[0].user_id === A, r);

  // Idempotent.
  err = await tryExec(sql('2026-12-workspaces.sql'));
  check('P1.16 running phase 1 again: no error, still one default each', !err && (await one(`SELECT count(*)::int AS n FROM public.workspaces`)).n === 3, err && err.message);

  // Before phase 2 a second profile per account is refused by the old key.
  await db.exec(`INSERT INTO public.workspaces (owner_user_id, name, kind, is_default) VALUES ('${A}', 'Client Bakery', 'client', false)`);
  const wsBakery = (await one(`SELECT id FROM public.workspaces WHERE name = 'Client Bakery'`)).id;
  err = await tryExec(`INSERT INTO public.business_profile (user_id, workspace_id, company_name) VALUES ('${A}', '${wsBakery}', 'Bakery Bros')`);
  check('P1.17 before phase 2 the old per-account key still holds (deploy order matters)', !!err && /duplicate|unique/i.test(err.message), err && err.message);

  // ── Phase 2 ──
  console.log('\nPhase 2 (2026-12-workspaces-phase2.sql)');
  err = await tryExec(sql('2026-12-workspaces-phase2.sql'));
  check('P2.1 runs without error', !err, err && err.message);
  err = await tryExec(`INSERT INTO public.business_profile (user_id, workspace_id, company_name) VALUES ('${A}', '${wsBakery}', 'Bakery Bros')`);
  check('P2.2 an account can now have a profile per workspace', !err, err && err.message);
  err = await tryExec(`INSERT INTO public.business_profile (user_id, workspace_id, company_name) VALUES ('${A}', '${wsBakery}', 'dup')`);
  check('P2.3 … but still one per workspace', !!err && /duplicate|unique/i.test(err.message));
  const pk = await q(`SELECT a.attname FROM pg_index i JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = ANY (i.indkey) WHERE i.indrelid = 'public.business_profile'::regclass AND i.indisprimary`);
  check('P2.4 a user_id primary key became an id primary key (every row got an id)', pk.length === 1 && pk[0].attname === 'id' && (await one(`SELECT count(*)::int AS n FROM public.business_profile WHERE id IS NULL`)).n === 0, pk);
  err = await tryExec(`INSERT INTO public.brand_cores (user_id, workspace_id, brand_data) VALUES ('${A}', '${wsBakery}', '{"tagline":"Fresh"}') ON CONFLICT (workspace_id) DO UPDATE SET brand_data = excluded.brand_data`);
  check('P2.5 brand_cores: new backend upsert ON CONFLICT (workspace_id) works', !err, err && err.message);
  err = await tryExec(`INSERT INTO public.onboarding_sessions (user_id, workspace_id, step) VALUES ('${A}', '${wsBakery}', 'start')`);
  check('P2.6 onboarding_sessions: plain unique index on user_id removed', !err, err && err.message);
  err = await tryExec(`INSERT INTO public.daily_briefing_cache (user_id, workspace_id, local_date, payload) VALUES ('${A}', '${wsBakery}', '2026-12-10', '{"brief":"Bakery"}')`);
  check('P2.7 daily_briefing_cache: composite primary key replaced, one brief per workspace and day', !err, err && err.message);
  err = await tryExec(`INSERT INTO public.business_learnings (user_id, workspace_id, entity_type, entity_name, category, note) VALUES ('${A}', '${wsBakery}', 'campaign', 'Spring', 'creative', 'bakery learning')`);
  check('P2.8 business_learnings: the same learning can exist per workspace', !err, err && err.message);
  const kept = await snapshot();
  check('P2.9 no existing row changed by phase 2 (only rows added in the tests above)', JSON.parse(kept.profiles).length === 3 && JSON.parse(kept.integrations).length === 2 && kept.credit_transactions === before.credit_transactions);
  err = await tryExec(sql('2026-12-workspaces-phase2.sql'));
  check('P2.10 running phase 2 again: no error', !err, err && err.message);

  // ── Team: invitations + chat (2026-12-workspace-team.sql) ──
  console.log('\nTeam (2026-12-workspace-team.sql)');
  err = await tryExec(sql('2026-12-workspace-team.sql'));
  check('T.1 runs without error', !err, err && err.message);
  err = await tryExec(sql('2026-12-workspace-team.sql'));
  check('T.2 running it again: no error', !err, err && err.message);
  const inv = (email, hash, status) => tryExec(`INSERT INTO public.workspace_invitations (workspace_id, email, role, token_hash, status, invited_by, expires_at) VALUES ('${wsBakery}', '${email}', 'editor', '${hash}', '${status || 'pending'}', '${A}', now() + interval '7 days')`);
  err = await inv('c@example.invalid', 'h1');
  check('T.3 an invitation can be stored', !err, err && err.message);
  err = await inv('C@Example.invalid', 'h2');
  check('T.4 one open invitation per address per workspace (case-insensitive)', !!err && /duplicate|unique/i.test(err.message));
  err = await inv('c@example.invalid', 'h3', 'revoked');
  check('T.5 … closed invitations don\u2019t block a new one', !err, err && err.message);
  err = await inv('d@example.invalid', 'h1');
  check('T.6 token hashes are unique', !!err && /duplicate|unique/i.test(err.message));
  err = await tryExec(`INSERT INTO public.workspace_invitations (workspace_id, email, role, token_hash, expires_at) VALUES ('${wsBakery}', 'e@example.invalid', 'admin', 'h9', now())`);
  check('T.7 only owner / editor / viewer roles', !!err && /check/i.test(err.message));
  err = await tryExec(`INSERT INTO public.workspace_messages (workspace_id, user_id, body) VALUES ('${wsBakery}', '${A}', 'Hello team')`);
  check('T.8 a chat message can be stored', !err, err && err.message);
  err = await tryExec(`INSERT INTO public.workspace_messages (workspace_id, user_id, body) VALUES ('${wsBakery}', '${A}', '')`);
  check('T.9 empty messages are refused', !!err);
  let br = await asUser(A, `SELECT * FROM public.workspace_invitations`);
  check('T.10 browsers can\u2019t read invitations (even the owner\u2019s own)', !!br.error || br.rows.length === 0, br);
  // Realtime: a member's browser may READ its workspace's chat (RLS), nobody else's
  await db.exec(`INSERT INTO public.workspace_members (workspace_id, user_id, role) VALUES ('${wsBakery}', '${A}', 'owner') ON CONFLICT DO NOTHING`); // the server adds this on create
  br = await asUser(A, `SELECT body FROM public.workspace_messages`);
  check('T.11 a member\u2019s browser can read its own workspace\u2019s chat (for Realtime)', !br.error && br.rows.length === 1 && br.rows[0].body === 'Hello team', br);
  br = await asUser(B, `SELECT body FROM public.workspace_messages`);
  check('T.11b … a non-member\u2019s browser sees nothing', !br.error && br.rows.length === 0, br);
  br = await asUser(A, `INSERT INTO public.workspace_messages (workspace_id, user_id, body) VALUES ('${wsBakery}', '${A}', 'sneaky')`);
  check('T.11c … and browsers can\u2019t write chat messages directly (only the server)', !!br.error, br);
  await db.exec(`UPDATE public.workspaces SET archived_at = now() WHERE id = '${wsBakery}'`);
  br = await asUser(A, `SELECT body FROM public.workspace_messages`);
  check('T.11d … not even the owner once the workspace is archived', !br.error && br.rows.length === 0, br);
  await db.exec(`UPDATE public.workspaces SET archived_at = NULL WHERE id = '${wsBakery}'`);
  check('T.11e the chat table is in the supabase_realtime publication', (await one(`SELECT count(*)::int AS n FROM pg_publication_tables WHERE pubname = 'supabase_realtime' AND tablename = 'workspace_messages'`)).n === 1);
  const cols = (await q(`SELECT table_name || '.' || column_name AS c FROM information_schema.columns WHERE table_schema = 'public' AND column_name IN ('payer_user_id', 'actor_user_id', 'workspace_id') AND table_name IN ('credit_actions', 'credit_transactions')`)).map((x) => x.c).sort();
  check('T.11f team billing columns added (credit_actions.payer_user_id, credit_transactions.actor_user_id + workspace_id)', cols.join() === 'credit_actions.payer_user_id,credit_transactions.actor_user_id,credit_transactions.workspace_id', cols);
  br = await asUser(A, `INSERT INTO public.workspace_invitations (workspace_id, email, role, token_hash, expires_at) VALUES ('${wsBakery}', 'x@example.invalid', 'owner', 'hx', now())`);
  check('T.12 browsers can\u2019t create invitations', !!br.error, br);
  const keptT = await snapshot();
  check('T.13 no existing data changed', keptT.credit_transactions === before.credit_transactions && JSON.parse(keptT.profiles).length === 3);
  err = await tryExec(sql('2026-12-workspace-team-rollback.sql'));
  check('T.14 team rollback runs', !err && !(await one(`SELECT to_regclass('public.workspace_invitations') AS t`)).t && !!(await one(`SELECT to_regclass('public.workspaces') AS t`)).t, err && err.message);
  check('T.14b … and removes the team billing columns and the publication entry', (await one(`SELECT count(*)::int AS n FROM information_schema.columns WHERE table_schema = 'public' AND column_name IN ('payer_user_id', 'actor_user_id') AND table_name IN ('credit_actions', 'credit_transactions')`)).n === 0 && (await one(`SELECT count(*)::int AS n FROM pg_publication_tables WHERE pubname = 'supabase_realtime'`)).n === 0);
  err = await tryExec(sql('2026-12-workspace-team.sql'));
  check('T.15 … and can be applied again', !err, err && err.message);
  err = await tryExec(sql('2026-12-workspace-team-rollback.sql'));

  // ── Rollbacks ──
  console.log('\nRollbacks');
  err = await tryExec(sql('2026-12-workspaces-phase2-rollback.sql'));
  check('R2.1 phase 2 rollback refuses while an account has a profile in two workspaces (nothing changed)', !!err && /more than one workspace/.test(err.message) && (await one(`SELECT count(*)::int AS n FROM public.business_profile WHERE user_id = '${A}'`)).n === 2, err && err.message);
  // The client data is removed by hand (a deliberate decision) …
  for (const t of ['business_profile', 'brand_cores', 'onboarding_sessions', 'business_learnings']) await db.exec(`DELETE FROM public.${t} WHERE workspace_id = '${wsBakery}'`);
  err = await tryExec(sql('2026-12-workspaces-phase2-rollback.sql'));
  check('R2.2 … then phase 2 rollback runs', !err, err && err.message);
  check('R2.3 the client workspace’s cached brief is removed, the own one kept', (await q(`SELECT payload FROM public.daily_briefing_cache WHERE user_id = '${A}'`)).map((x) => x.payload.brief).join() === 'A');
  err = await tryExec(`INSERT INTO public.business_profile (user_id, company_name) VALUES ('${A}', 'second')`);
  check('R2.4 one profile per account is enforced again (old backend’s ON CONFLICT (user_id) has its key)', !!err && /duplicate|unique/i.test(err.message));

  await db.exec(`INSERT INTO public.automation_rules (user_id, workspace_id, name) VALUES ('${A}', '${wsBakery}', 'client rule')`);
  err = await tryExec(sql('2026-12-workspaces-rollback.sql'));
  check('R1.1 phase 1 rollback refuses while a client workspace holds data (nothing changed)', !!err && /client workspaces hold data/.test(err.message) && !!(await one(`SELECT to_regclass('public.workspaces') AS t`)).t, err && err.message);
  await db.exec(`DELETE FROM public.automation_rules WHERE workspace_id = '${wsBakery}'`);
  err = await tryExec(sql('2026-12-workspaces-rollback.sql'));
  check('R1.2 … then phase 1 rollback runs', !err, err && err.message);
  check('R1.3 new tables and columns are gone', !(await one(`SELECT to_regclass('public.workspaces') AS t`)).t && !(await one(`SELECT 1 AS x FROM information_schema.columns WHERE column_name = 'workspace_id' AND table_schema = 'public'`)));
  const end = await snapshot();
  check('R1.4 account data, credits and connections are all still there', JSON.parse(end.integrations).length === 2 && end.credit_transactions === before.credit_transactions && JSON.parse(end.campaigns).length === 4 && JSON.parse(end.brand_cores).length === 2, { campaigns: JSON.parse(end.campaigns).length });
  err = await tryExec(`INSERT INTO public.campaigns (user_id, name) VALUES ('${A}', 'after rollback')`);
  check('R1.5 the old backend writes as before (no trigger left behind)', !err, err && err.message);

  console.log(`\n${pass + fail} checks run, ${pass} passed, ${fail} failed.`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error('CRASH', e); process.exit(1); });
