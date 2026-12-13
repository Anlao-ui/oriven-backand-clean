// ════════════════════════════════════════════════════════════════
// Team seats per plan (2026-12): people per workspace, the owner included.
//   Flex 1 · Monthly / Quarterly / Semi-Annual / Annual 10
// One central number (services/pricing.js TEAM_SEATS), enforced on the
// server when inviting, re-sending, accepting and adding directly.
//
// Runs the REAL server.js through tests/helpers/mockServer.js (Supabase in
// memory). No network, no real accounts, no email.
//
// A. Every plan: its limit, the owner counted, shown as "x of y"
// B. Inviting until full; open invitations count; revoke / expiry frees a seat
// C. Accepting when the workspace filled up (or the plan changed) meanwhile
// D. Plan ended, renewed, changed to a lower limit: nobody removed, only new people refused
// E. Invitations / accepts at the same moment never go over the limit
// F. Roles and existing checks still hold; direct add is limited too
// RUN: node tests/workspace-seats.test.js   (from server/)
// ════════════════════════════════════════════════════════════════
const { boot, reporter } = require('./helpers/mockServer');
const H = boot({ port: 5664, env: { ORIVEN_TEST_HOOKS: '1' } });
const { check, log, done } = reporter();
const pricing = require('../services/pricing');

const rows = (t) => H.rows(t);
const call = (m, p, tok, body, ws) => H.call(m, p, tok, body, ws ? { 'X-Workspace-Id': ws } : {});
const future = (d) => new Date(Date.now() + (d || 200) * 864e5).toISOString();
const past = () => new Date(Date.now() - 3 * 864e5).toISOString();
const tokenOf = (url) => decodeURIComponent((String(url || '').match(/[?&]invite=([^&\s"<]+)/) || [])[1] || '');
let n = 0;
const uid = () => '00000000-0000-4000-8000-' + String(++n).padStart(12, '0');
const USERS = {};
function person(label, plan, opts) {
  const id = uid(), email = label + '@example.invalid', tok = 'tk_' + label;
  const o = opts || {};
  rows('profiles').push(Object.assign({ id, email, first_name: label, email_verified: true, credits_balance: plan ? 1000 : 0, created_at: '2025-01-01T00:00:00.000Z', onboarding_completed: !!plan },
    plan ? { subscription_status: 'paid', access_plan: plan, access_expires_at: future() } : { subscription_status: 'free' }, o));
  H.TOKENS[tok] = { id, email };
  return (USERS[label] = { id, email, tok });
}
const prof = (u) => rows('profiles').find((p) => p.id === u.id);
async function ownWs(u) { return (await call('GET', '/api/workspaces', u.tok)).body.workspaces.find((w) => w.isDefault).id; }
const seatsOf = async (u, ws) => (await call('GET', '/api/workspaces/' + ws + '/members', u.tok)).body.seats;
const invite = (u, ws, email, role) => call('POST', '/api/workspaces/' + ws + '/invitations', u.tok, { email, role: role || 'editor' });
const accept = (u, token) => call('POST', '/api/invitations/accept', u.tok, { token });
const memberCount = (ws) => rows('workspace_members').filter((m) => m.workspace_id === ws).length;

(async () => {
  await H.start();

  // ── A. Every plan ──
  log('\nA. The limit of every plan; the owner counts');
  const plans = { flex: 1, monthly: 10, quarterly: 10, semiannual: 10, annual: 10 };
  for (const [plan, max] of Object.entries(plans)) {
    const o = person('own_' + plan, plan);
    const ws = await ownWs(o);
    const s = await seatsOf(o, ws);
    check(`A.${plan} ${pricing.PLANS[plan].name}: ${max} seat${max > 1 ? 's' : ''}, the owner already uses one (1 of ${max})`, s && s.max === max && s.used === 1 && s.members === 1 && s.available === max - 1 && s.active === true, s);
  }
  const fo = USERS.own_flex, fws = await ownWs(fo);
  let r = await invite(fo, fws, 'friend@example.invalid');
  check('A.6 Flex: inviting anyone is refused — the owner fills the one seat', r.status === 409 && r.body.code === 'TEAM_LIMIT_REACHED' && /Flex plan is for one person/.test(r.body.error) && r.body.seats && r.body.seats.used === 1, r.body);
  check('A.7 … and no invitation was stored', !rows('workspace_invitations').some((i) => i.workspace_id === fws));
  r = await invite(USERS.own_annual, await ownWs(USERS.own_annual), 'colleague@example.invalid');
  check('A.8 Annual: inviting someone works (2 of 10)', r.status === 201 && (await seatsOf(USERS.own_annual, await ownWs(USERS.own_annual))).used === 2, r.body);
  check('A.9 every plan’s number comes from the one central table', pricing.publicPlans().every((p) => p.teamSeats === plans[p.id]));

  // ── B. Inviting until full ──
  log('\nB. Monthly: inviting until full');
  const M = person('mo', 'monthly');
  const mws = await ownWs(M);
  const inv = [];
  for (let i = 1; i <= 9; i++) {
    r = await invite(M, mws, 'm' + i + '@example.invalid', i === 9 ? 'viewer' : 'editor');
    inv.push(r.body);
    if (r.status !== 201) log('  invite ' + i + ' → ' + r.status + ' ' + JSON.stringify(r.body));
  }
  let s = await seatsOf(M, mws);
  check('B.1 nine open invitations fit (owner + 9 = 10 of 10)', inv.every((b) => b.invitation) && s.used === 10 && s.pending === 9 && s.available === 0, s);
  r = await invite(M, mws, 'm10@example.invalid');
  check('B.2 the tenth person is refused: open invitations count as taken seats', r.status === 409 && r.body.code === 'TEAM_LIMIT_REACHED' && /All 10 seats/.test(r.body.error) && /9 open invitations/.test(r.body.error), r.body);
  r = await call('DELETE', '/api/workspaces/' + mws + '/invitations/' + inv[8].invitation.id, M.tok);
  s = await seatsOf(M, mws);
  check('B.3 revoking an invitation frees its seat (9 of 10)', r.status === 200 && s.used === 9, s);
  r = await invite(M, mws, 'm10@example.invalid');
  check('B.4 … so the next invitation goes through', r.status === 201, r.body);
  const m10 = r.body;
  const row1 = rows('workspace_invitations').find((i) => i.id === inv[0].invitation.id);
  row1.expires_at = past();
  s = await seatsOf(M, mws);
  check('B.5 an expired invitation no longer takes a seat', s.used === 9 && s.pending === 8, s);
  r = await invite(M, mws, 'm11@example.invalid');
  check('B.6 the freed seat can be used again', r.status === 201, r.body);
  row1.last_sent_at = past();
  r = await call('POST', '/api/workspaces/' + mws + '/invitations/' + inv[0].invitation.id + '/resend', M.tok);
  check('B.7 re-sending the expired one now would go over → refused, nothing sent', r.status === 409 && r.body.code === 'TEAM_LIMIT_REACHED', r.body);

  // ── C. Accepting ──
  log('\nC. Accepting');
  const P2 = person('m2', null);
  r = await accept(P2, tokenOf(inv[1].acceptUrl));
  s = await seatsOf(M, mws);
  check('C.1 an invited person without a plan of their own accepts; their seat moves from invitation to member', r.status === 200 && s.members === 2 && s.used === 10, { r: r.body, s });
  r = await call('GET', '/api/onboarding/state', P2.tok);
  check('C.2 … and works in the owner’s workspace without a plan of their own', r.body.access && r.body.access.route === 'app' && r.body.access.via === 'team', r.body.access);
  // The owner switches to Flex (1 seat) while invitations are open.
  prof(M).access_plan = 'flex';
  const P3 = person('m3', null);
  r = await accept(P3, tokenOf(inv[2].acceptUrl));
  check('C.3 the plan changed to Flex meanwhile → accepting is refused, worded for the invitee', r.status === 409 && r.body.code === 'TEAM_LIMIT_REACHED' && /no free seat right now/.test(r.body.error), r.body);
  const irow = rows('workspace_invitations').find((i) => i.id === inv[2].invitation.id);
  check('C.4 … they are not added and the invitation stays open', memberCount(mws) === 2 && irow.status === 'pending', irow.status);
  prof(M).access_plan = 'quarterly'; // changed to a 10-seat plan
  r = await accept(P3, tokenOf(inv[2].acceptUrl));
  check('C.5 after changing to Quarterly the same link works', r.status === 200 && memberCount(mws) === 3, r.body);

  // ── D. Plan ended / renewed / lower limit ──
  log('\nD. Plan ended, renewed, lower limit');
  prof(M).access_expires_at = past();
  s = await seatsOf(M, mws);
  check('D.1 plan ended: shown as ended, nobody removed', s.active === false && s.max === 0 && memberCount(mws) === 3, s);
  r = await invite(M, mws, 'late@example.invalid');
  check('D.2 … new invitations refused with a clear reason', r.status === 409 && r.body.code === 'TEAM_LIMIT_REACHED' && /plan has ended/.test(r.body.error) && /keeps their seat/.test(r.body.error), r.body);
  const P4 = person('m4', null);
  r = await accept(P4, tokenOf(inv[3].acceptUrl));
  check('D.3 … and open invitations can’t be accepted meanwhile', r.status === 409 && memberCount(mws) === 3, r.body);
  prof(M).access_expires_at = future(30); // renewed
  r = await accept(P4, tokenOf(inv[3].acceptUrl));
  s = await seatsOf(M, mws);
  check('D.4 renewed: the invitation works again, seats back to 10', r.status === 200 && s.active && s.max === 10 && s.members === 4, s);
  prof(M).access_plan = 'flex'; // a lower limit with four people in the workspace
  s = await seatsOf(M, mws);
  check('D.5 changed to Flex with 4 people: all 4 stay (no automatic removal)', memberCount(mws) === 4 && s.max === 1 && s.used > s.max, s);
  r = await invite(M, mws, 'more@example.invalid');
  check('D.6 … but no one new can be invited', r.status === 409 && r.body.code === 'TEAM_LIMIT_REACHED', r.body);
  r = await call('GET', '/api/workspaces/' + mws + '/members', P2.tok);
  check('D.7 … and the members still see the workspace and the count', r.status === 200 && r.body.members.length === 4 && r.body.seats.used === s.used, r.body.seats);
  prof(M).access_plan = 'annual';

  // ── E. At the same moment ──
  log('\nE. At the same moment');
  // Owner + 7 open invitations = 8 of 10: two seats free, five invitations at once.
  const B = person('bb', 'semiannual');
  const bws = await ownWs(B);
  for (let i = 0; i < 7; i++) await invite(B, bws, 'pre' + i + '@example.invalid');
  const burst = await Promise.all(Array.from({ length: 5 }, (_, i) => invite(B, bws, 'burst' + i + '@example.invalid')));
  const ok = burst.filter((x) => x.status === 201).length;
  s = await seatsOf(B, bws);
  check('E.1 five invitations at once with two seats free: never over 10, at most two get through', s.used <= 10 && ok >= 1 && ok <= 2 && burst.every((x) => x.status === 201 || x.body.code === 'TEAM_LIMIT_REACHED'), { ok, s, codes: burst.map((x) => x.status) });
  check('E.2 a refused one is not left open (no hidden seat taken)', rows('workspace_invitations').filter((i) => i.workspace_id === bws && i.status === 'pending').length === s.pending);
  // Two accepts at once when only one more member fits (the central number lowered for this test).
  const Q = person('qq', 'monthly');
  const qws = await ownWs(Q);
  const a1 = await invite(Q, qws, 'qa@example.invalid'), a2 = await invite(Q, qws, 'qb@example.invalid');
  const QA = person('qa', null), QB = person('qb', null);
  const keep = pricing.PLANS.monthly.teamSeats;
  pricing.PLANS.monthly.teamSeats = 2; // owner + 1
  const both = await Promise.all([accept(QA, tokenOf(a1.body.acceptUrl)), accept(QB, tokenOf(a2.body.acceptUrl))]);
  pricing.PLANS.monthly.teamSeats = keep;
  log('  (accepts at once: ' + both.map((x) => x.status).join(', ') + ')');
  check('E.3 two accepts at once with one seat free: at most one gets in, never over the limit', memberCount(qws) <= 2 && both.filter((x) => x.status === 200).length <= 1 && both.every((x) => x.status === 200 || x.body.code === 'TEAM_LIMIT_REACHED'), both.map((x) => x.status));
  check('E.4 … a refused invitation stays open (can be accepted later)', both.every((x, i) => x.status === 200 || rows('workspace_invitations').find((r2) => r2.id === [a1, a2][i].body.invitation.id).status === 'pending'));

  // ── F. Roles, existing checks, direct add ──
  log('\nF. Roles and existing checks');
  const Z = person('zz', 'monthly');
  const zws = await ownWs(Z);
  const ze = await invite(Z, zws, 'ze@example.invalid', 'editor');
  const zv = await invite(Z, zws, 'zv@example.invalid', 'viewer');
  const ZE = person('ze', null), ZV = person('zv', null);
  await accept(ZE, tokenOf(ze.body.acceptUrl)); await accept(ZV, tokenOf(zv.body.acceptUrl));
  r = await invite(ZE, zws, 'x1@example.invalid');
  check('F.1 an editor can’t invite (owner only), even with seats free', r.status === 403 && r.body.code === 'OWNER_ONLY', r.body);
  r = await invite(ZV, zws, 'x2@example.invalid');
  check('F.2 a viewer can’t invite', r.status === 403, r.body);
  r = await call('GET', '/api/workspaces/' + zws + '/members', ZV.tok);
  check('F.3 a viewer sees the members and “3 of 10 seats used”', r.status === 200 && r.body.seats.used === 3 && r.body.seats.max === 10, r.body.seats);
  r = await call('GET', '/api/workspaces/' + zws + '/members', USERS.own_flex.tok);
  check('F.4 a stranger gets nothing (not even the seat count)', r.status === 404 && !r.body.seats, r.body);
  r = await invite(Z, zws, 'ze@example.invalid');
  check('F.5 existing checks still first: already a member', r.status === 409 && r.body.code === 'ALREADY_MEMBER', r.body);
  const fx = USERS.own_flex;
  person('direct', 'monthly');
  r = await call('POST', '/api/workspaces/' + fws + '/members', fx.tok, { email: 'direct@example.invalid', role: 'editor' });
  check('F.6 the old direct add is limited too (Flex owner can’t add anyone)', r.status === 409 && r.body.code === 'TEAM_LIMIT_REACHED' && memberCount(fws) === 1, r.body);
  r = await call('POST', '/api/workspaces/' + zws + '/members', Z.tok, { email: 'direct@example.invalid', role: 'viewer' });
  check('F.7 … and works when a seat is free', r.status === 201 && memberCount(zws) === 4, r.body);
  r = await call('PATCH', '/api/workspaces/' + zws + '/members/' + ZV.id, Z.tok, { role: 'editor' });
  check('F.8 changing a role needs no extra seat', r.status === 200, r.body);
  const credits = rows('profiles').filter((p) => p.subscription_status === 'paid').map((p) => p.credits_balance);
  check('F.9 inviting, accepting and seat checks never touch credits', credits.every((c) => c === 1000), credits);

  done();
})().catch((e) => { console.error(e); process.exit(1); });
