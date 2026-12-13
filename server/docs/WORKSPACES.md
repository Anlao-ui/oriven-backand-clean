# Workspaces and multiple ad-platform logins (2026-12)

## What it is

- **Workspaces.** Every CAMO account has one *own business* workspace (the default) and can create *client* workspaces.
  - Each workspace has its own business profile, brand identity, website knowledge, products, audiences, competitors, learnings, memory, campaigns, publish records, creatives, research, plans, automations, Autopilot items, caches and onboarding/plan session.
  - Client workspaces can be shared with other CAMO users as **editor** (can work) or **viewer** (read-only).
- **Logins and ad accounts.**
  - A user can connect several logins per platform. A login is one OAuth connection, stored in `ad_connections`.
  - Each login lists the ad accounts it can reach (`ad_accounts`).
  - A workspace uses ad accounts through `workspace_ad_accounts`: one workspace per ad account, one default per platform. Each link has its own Page, Pixel, identity and profile settings.
- **Campaigns keep their account.**
  - Publishing records the ad account on the campaign: `campaigns.ad_account_id` + `campaigns.target`, and `publish_operations.ad_account_id`.
  - Pause, resume, budget edits, statistics and automations of that campaign always go through that account and its login. Changing the workspace's default never moves a campaign.
  - If the account was removed from the workspace, the action is refused with `CAMPAIGN_ACCOUNT_MISSING`. If its login was disconnected, it is refused with `RECONNECT_REQUIRED`.
- **Billing.** Credits and the subscription stay with the CAMO user (profiles). Every workspace of a user uses the same balance. A colleague working in your client workspace uses *their own* credits.

## How requests are scoped (backend)

- **Workspace middleware.** `X-Workspace-Id` selects the workspace (server.js workspace middleware).
  - The server checks membership on every request (30 s cache). An unknown, archived or foreign workspace gets `403 WORKSPACE_FORBIDDEN`. There is no fallback to another workspace.
  - Without the header, the user's default workspace is used.
  - Viewers get `403 WORKSPACE_READ_ONLY` for any write and for `GET /api/<platform>/auth-url`.
- **Account-level routes.** These always use the default workspace: onboarding (except progress, recovery and plan reads/regeneration) and `/api/agent`.
- **Scoped client.** `services/workspaceContext.js` wraps the service-role client used by every route and service (`supabaseAdmin`). On the 24 workspace tables:
  - every select, update and delete is filtered by `workspace_id`;
  - every insert and upsert gets `workspace_id`;
  - a `user_id` filter is dropped inside a workspace (so members see the workspace's rows);
  - `onConflict: 'user_id'` becomes `workspace_id` on the single-row tables.
- **Background jobs.** Monitoring, the daily-brief prewarm and automations run per workspace (`adConnections.workspacesUsing`, `WSC.run`).
- **Ad-platform routes.** All of them read the connection through `services/adConnections.js` (`get`/`view`/`update`), which resolves the target account in this order:
  1. an explicit `adAccountId` (body, query or `X-Ad-Account-Id`);
  2. the campaign's recorded account (campaign routes; middleware in server.js);
  3. the workspace default;
  4. the only linked account.

  Publishing requires an explicit choice when the workspace has more than one account for that platform: `409 ACCOUNT_REQUIRED` with the list.
- **Unrecorded campaigns.** For a campaign CAMO has no record of (made in the platform's own tool), the workspace default is used. Every platform scopes the action to that account:
  - Meta: ownership check;
  - Google: `customers/<id>`;
  - TikTok: `advertiser_id`;
  - Pinterest: ad-account path;
  - Snapchat: ad-account path plus an `ad_account_id` check.
- **Legacy connections.**
  - `integrations` rows are copied into `ad_connections` / `ad_accounts` the first time a user is seen (`importLegacy`). All their ad accounts are linked to the default workspace, and the selected one stays the default with its Page and Pixel.
  - Token refreshes of a legacy login are mirrored back to `integrations`, so a rollback keeps working logins.
  - `integrations` itself is never changed by the migration.

## Frontend

- `js/workspaces.js` (loads first):
  - remembers the open client workspace (`camo_ws_sel_v1`, per user; ignored for another signed-in user);
  - namespaces CAMO's own localStorage/sessionStorage keys per client workspace (`ws:<id>:<key>`). The own business keeps the original keys, and account-level keys stay shared;
  - after a 403 `WORKSPACE_FORBIDDEN`, returns to the own business.
- `js/supabase.js` adds `X-Workspace-Id` to `apiFetch` and to raw `fetch()` calls to the API.
- `js/workspaces-ui.js` + `css/workspaces.css`:
  - the sidebar switcher;
  - the Accounts dashboard on the Ad Platforms page (accounts in this workspace, logins, link/unlink/default, connect another login, disconnect one login, people, workspaces);
  - the account picker when publishing (`ACCOUNT_REQUIRED`). The choice is saved on the campaign (`camp.targets[platform]`), and the server's record is kept as `camp.target`.
- `js/auth.js` reads and writes the brand identity through `/api/brand-core`, no longer through the `brand_cores` table.
- Switching reloads the app, so nothing in memory carries over.

## Deploy order (production)

1. **SQL phase 1:** `docs/migrations/2026-12-workspaces.sql`.
   - Additive only. Old backend keeps working: the trigger files its inserts in the default workspace, and the old per-user keys stay.
   - Self-check: every account gets a default workspace.
   - Verify with the queries in the file header.
2. **Backend** (this branch).
3. **SQL phase 2:** `docs/migrations/2026-12-workspaces-phase2.sql`.
   - Drops the per-account unique keys on the single-row tables, so a second business profile / brand / onboarding row per account (client workspace) becomes possible.
   - The old backend stops working against those tables after this, so do not run it before step 2.
   - Until phase 2 runs, client workspaces can't save a business profile/brand (unique violation). Run it right after the backend is live.
4. **Frontend** (this branch).

**Rollback:**
1. `2026-12-workspaces-phase2-rollback.sql`. It refuses while an account has rows in more than one workspace.
2. Old backend.
3. `2026-12-workspaces-rollback.sql`. It refuses while client workspaces hold data. To accept mixing them into the account deliberately, run `SET workspaces.rollback_discard_clients = 'on';` in the same session first.

Connections made with the new backend only (not legacy) need reconnecting after a rollback.

## Tested (locally, no real platform)

Backend (`server/tests`):

| Suite | What it covers | Checks |
|---|---|---|
| `workspaces.test.js` | real server.js, in-memory Supabase, fake Meta Graph API that records token and account per request: migration of an existing customer, isolation, strangers refused, several logins, publish account choice, campaign actions through the campaign's own account (`WRONG_ACCOUNT`, `CAMPAIGN_ACCOUNT_MISSING`, `RECONNECT_REQUIRED`), Page per account, members/viewer, credits unchanged, OAuth callback into a client workspace, automations per workspace and account | 87 |
| `workspaces-migration.test.js` | the real SQL on PGlite with production-like keys: phase 1, phase 2, both rollbacks, old-backend compatibility, browser access to the new tables | 36 |
| Existing mock suites | updated where they read `integrations` directly | — |

Frontend (`tests/workspaces.test.js`, fenced browser, 28 checks): switcher, header, storage separation, Accounts dashboard, publish picker and remembered account, viewer, removed access, another user on the same browser.

## Not verified / limitations

- **No real platform tested.** Nothing was run against real Meta, Google, TikTok, Pinterest or Snapchat accounts. OAuth with a second login, account discovery, publishing to a chosen account and pause/resume through a second login are covered only by mocks.
- **How logins are told apart.**
  - Meta and Google identify a login by the platform user (Meta user id, Google email).
  - TikTok, Pinterest and Snapchat give no stable user id in the flows used here: a login is recognised by the ad accounts it reaches. Reconnecting a login that now reaches entirely different accounts creates a new connection instead of updating the old one.
- **Choosing a different login is the platform's job.** The platform's own sign-in decides which login is used. To add a different login, the user must switch or sign out on the platform first (the Accounts page says so).
- **Members need an existing account.** Members are added by the email of an existing CAMO account. There are no invitations by email yet.
- **Credits are per user.** Billing is per user: no per-client budgets or invoices.
- **Unscoped tables.** Tables not in `workspaceContext.SCOPED` (for example `events`, `credit_*`, `profiles`, `integrations`) are account-level by design.
