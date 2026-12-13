# Team + billing: live integration test (two real CAMO accounts)

Run this once after the release (email fixed → team SQL → backend → frontend), in production.

Takes about 30–40 minutes. Costs a few dozen credits of the owner's account.

## Before you start

| What | How to check |
|---|---|
| **Email works** | Resend shows joincamo.com as *Verified*. A test email to yourself arrives (step 0). |
| **Migration ran** | Supabase SQL editor runs query Q1 below. Expected result: 3 rows. |
| **Backend live** | `https://oriven-backand-clean.onrender.com/api/version` shows the new commit. |
| **Frontend live** | joincamo.com/app has the sidebar item "Workspace" with the tabs Workspaces / Team / Chat. |

**Accounts:**
- **A, owner:** your own account with an active plan.
- **B, member:** a second address of your own that has NO CAMO account yet (for example a Gmail alias `you+camo-team@gmail.com`, if your mailbox supports aliases). B never buys a plan.

**Browsers:**
- **A** in your normal browser.
- **B** in a private window or a second browser. Never sign both in in the same window.

**Note before the test:** A's credit balance (sidebar profile row), for example `1,000`.

## Steps

| # | Who | Do | Expected | ✔ |
|---|---|---|---|---|
| 0 | A | Account → trigger any email you'd normally get, or sign up B (step 3) | Email arrives within 2 minutes; sender `@joincamo.com`, not in spam | |
| 1 | A | Workspace → Workspaces → "+ New workspace" → name `Team test` → Switch to it | Sidebar shows "Team test" | |
| 2 | A | Workspace → Team → invite B's address, role **Editor** | Message "Invitation sent"; list shows it as *Waiting · Email sent* (not "Not emailed" — that would mean email still fails) | |
| 3 | B | Open the email → "Accept invitation" | Lands on joincamo.com/app?invite=…; asks to sign up / sign in | |
| 4 | B | Sign up with exactly the invited address, verify the email, sign in | Verification email arrives; after sign-in: "Join Team test?" with role Editor | |
| 5 | B | Accept | App opens **in Team test** — no paywall, no onboarding questions. Profile row: "Credits from <A's first name>" | |
| 6 | B | Workspace page | Header: "You're an editor in <A>'s workspace. <A>'s plan and credits pay for what you do here." B's own workspace shows "Needs your own plan"; no "+ New workspace" | |
| 7 | B | Sign out, sign in again | Opens Team test again directly | |
| 8 | A+B | Both open Workspace → Chat in Team test. Status shows **Live** for both | | |
| 9 | A | Send "hello from A" | Appears at B **within ~1 s**, without refresh | |
| 10 | B | Send "hello from B" | Appears at A within ~1 s; at B on the right (own message), at A on the left with B's name | |
| 11 | B | Turn wifi off 10 s, A sends a message meanwhile, wifi on | B shows "Connection lost — reconnecting…", then Live, and the missed message appears | |
| 12 | B | Reload; sign out/in | Chat history is still there | |
| 13 | B | In Team test: Create → generate one ad text (or any action with a credit price) | Works. Note its credit price (e.g. 25) | |
| 14 | A | Look at the profile row (refresh) | A's balance went down by exactly that price (1,000 → 975). B's own balance stays 0 | |
| 15 | — | Supabase SQL: Q2 below | Newest charged row: `user_id` = A, `actor_user_id` = B, `workspace_id` = Team test | |
| 16 | B | Switch to B's own workspace → try the same action | Refused (needs own plan); A's balance unchanged | |
| 17 | A | Team → change B's role to **Viewer** | B (after refresh) can read and chat, but generating is refused "You can view this workspace but not change it"; no credits charged | |
| 18 | A | Team → remove B | — | |
| 19 | B | Without signing out: click anything / send a chat message | Refused within ~30 s ("You don't have access to this workspace (anymore)") and moved to own workspace; chat receives nothing new | |
| 20 | B | Sign out and in | Back to the normal "choose a plan" route (no team anymore) | |
| 21 | A | Subscription page | A's plan and end date unchanged | |

**Team seats (5 min):**
- **S1:** A's Team tab shows "2 of 10 seats used" after step 5 (A and B). An open invitation also takes a seat.
- **S2:** Only if A is on **Flex**: the Team tab says the plan is for one person and has no invite form. Skip this on a 10-seat plan; the limit itself is covered by the automated tests.

**Invitation edge cases (optional, 5 min):**
- Invite B again, then **Revoke**. B's link says "no longer valid".
- **Resend**: the old email's link stops working, the new one works.
- Open an invitation while signed in as A (wrong email). It is refused with a "wrong email" explanation.

## Queries (Supabase SQL editor, read-only)

```sql
-- Q1: migration ran (expect 3 rows)
select table_name, column_name from information_schema.columns
where table_schema = 'public' and column_name in ('payer_user_id','actor_user_id','workspace_id')
  and table_name in ('credit_actions','credit_transactions');

-- Q2: who paid for the latest team actions
select created_at, user_id as payer, actor_user_id as actor, workspace_id, feature_key, credits_cost, charged
from credit_transactions where actor_user_id is not null order by created_at desc limit 5;
```

## Stop and roll back if

- a member's action is charged to the member, or to nobody;
- a balance goes negative;
- someone other than a member sees chat messages;
- the owner's subscription changes.

Order of the rollback: old frontend → old backend → `2026-12-workspace-team-rollback.sql`. Balances are untouched by the rollback.
