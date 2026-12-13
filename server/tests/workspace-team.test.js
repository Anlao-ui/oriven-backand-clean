// ════════════════════════════════════════════════════════════════
// Workspace team: email invitations, roles, team chat (2026-12).
//
// Runs the REAL server.js through tests/helpers/mockServer.js: Supabase is
// in memory, SMTP is a recorder, Resend is a fake handler — no email leaves
// this process, no real accounts.
//
// A. Who may invite (owner only), validation, the token is never stored
// B. Delivery: email off → honest "not sent" + link; Resend; SMTP fallback
// C. Accepting: existing user, wrong user, unverified, role from invitation
// D. New user: signs up with the invited address, then accepts
// E. Resend (new token, old one dead, cooldown) / revoke / expiry
// F. Roles: co-owner, editor, viewer; nobody changes own role; primary owner safe
// G. Team chat: members only; viewers may write; strangers refused
// H. Migration not run yet → 503 TEAM_UNAVAILABLE, nothing breaks
// RUN: node tests/workspace-team.test.js   (from server/)
// ════════════════════════════════════════════════════════════════
const crypto = require('crypto');
const { boot, reporter } = require('./helpers/mockServer');
const H = boot({ port: 5661, env: { ORIVEN_TEST_HOOKS: '1' } });
const { check, log, done } = reporter();

const U = (n, e, extra) => Object.assign({ id: '00000000-0000-4000-8000-00000000' + n, email: e }, extra || {});
const A = U('a001', 'owner@example.invalid');        // primary owner
const C = U('c003', 'colleague@example.invalid');    // existing user, invited
const E = U('e005', 'editor@example.invalid');       // will be editor
const V = U('f006', 'viewer@example.invalid');       // will be viewer
const O = U('d004', 'coowner@example.invalid');      // will be co-owner
const X = U('b002', 'stranger@example.invalid');     // never invited
const N = U('a0a7', 'newbie@example.invalid');       // signs up later
const Q = U('a0a8', 'unverified@example.invalid');   // email not verified
const T = { A: 'tk_a', C: 'tk_c', E: 'tk_e', V: 'tk_v', O: 'tk_o', X: 'tk_x', N: 'tk_n', Q: 'tk_q' };
const call = (m, p, tok, body, ws) => H.call(m, p, tok, body, ws ? { 'X-Workspace-Id': ws } : {});
const rows = (t) => H.rows(t);
const tokenOf = (url) => decodeURIComponent((String(url || '').match(/[?&]invite=([^&\s"<]+)/) || [])[1] || '');
const setEnv = (o) => { for (const [k, v] of Object.entries(o)) { if (v == null) delete process.env[k]; else process.env[k] = v; } };

const RESEND = [];
H.net.handler = async (url, opts) => {
  if (!/^https:\/\/api\.resend\.com\//.test(url)) return null;
  RESEND.push(JSON.parse(opts.body));
  return new Response(JSON.stringify({ id: 're_' + RESEND.length }), { status: 200, headers: { 'Content-Type': 'application/json' } });
};

(async () => {
  const quiet = await H.start();
  Object.assign(H.TOKENS, { [T.A]: A, [T.C]: C, [T.E]: E, [T.V]: V, [T.O]: O, [T.X]: X, [T.Q]: Q });
  rows('profiles').push(
    { id: A.id, email: A.email, first_name: 'Ann', subscription_status: 'professional', credits_balance: 700, email_verified: true },
    { id: C.id, email: C.email, first_name: 'Cas', subscription_status: 'professional', credits_balance: 80, email_verified: true },
    { id: E.id, email: E.email, first_name: 'Eva', subscription_status: 'professional', credits_balance: 10 },
    { id: V.id, email: V.email, first_name: 'Vic', subscription_status: 'professional', credits_balance: 10 },
    { id: O.id, email: O.email, first_name: 'Olu', subscription_status: 'professional', credits_balance: 10 },
    { id: X.id, email: X.email, subscription_status: 'professional', credits_balance: 10 },
    { id: Q.id, email: Q.email, subscription_status: 'professional', credits_balance: 10, email_verified: false });

  let r = await call('GET', '/api/workspaces', T.A);
  const wsOwn = r.body.workspaces[0].id;
  r = await call('POST', '/api/workspaces', T.A, { name: 'Bakery Bros' });
  const wsB = r.body.workspace.id;
  rows('business_profile').push({ user_id: A.id, workspace_id: wsB, company_name: 'Bakery Bros Ltd' });
  for (const t of Object.values(T)) await call('GET', '/api/workspaces', t); // default workspaces for everyone

  // ── A ──
  log('\nA. Who may invite; validation; token never stored');
  const invite = async (tok, ws, email, role) => call('POST', '/api/workspaces/' + ws + '/invitations', tok, { email, role });
  {
    r = await invite(T.X, wsB, C.email, 'editor');
    check('A.1 a stranger cannot invite', r.status === 404 && !rows('workspace_invitations').length, r.body);
    r = await invite(T.A, wsB, 'not-an-email', 'editor');
    check('A.2 invalid email refused', r.status === 400 && r.body.code === 'EMAIL_INVALID');
    r = await invite(T.A, wsB, C.email, 'admin');
    check('A.3 unknown role refused', r.status === 400 && r.body.code === 'ROLE_INVALID');
    r = await invite(T.A, wsB, A.email, 'editor');
    check('A.4 inviting an existing member is refused', r.status === 409 && r.body.code === 'ALREADY_MEMBER', r.body);
  }

  // ── B ──
  log('\nB. Delivery');
  let tokC;
  {
    setEnv({ EMAIL_MODE: null, RESEND_API_KEY: null, EMAIL_FROM: null, SMTP_USER: null, SMTP_PASS: null });
    r = await invite(T.A, wsB, 'Colleague@Example.invalid', 'viewer');
    check('B.1 without an email provider: created, honestly "not sent", link returned to the owner', r.status === 201 && r.body.emailSent === false && r.body.delivery === 'email_off' && /\/app\?invite=/.test(r.body.acceptUrl || ''), r.body);
    tokC = tokenOf(r.body.acceptUrl);
    const row = rows('workspace_invitations')[0];
    check('B.2 only the hash is stored (never the token)', row && row.token_hash === crypto.createHash('sha256').update(tokC).digest('hex') && !JSON.stringify(row).includes(tokC), row);
    check('B.3 email normalised, role and 7-day expiry stored', row.email === C.email && row.role === 'viewer' && Math.abs(Date.parse(row.expires_at) - Date.now() - 7 * 864e5) < 60e3);
    check('B.4 token is long and random (>= 32 bytes)', tokC.length >= 43);
    r = await invite(T.A, wsB, C.email, 'editor');
    check('B.5 a second open invitation for the same address is refused', r.status === 409 && r.body.code === 'ALREADY_INVITED');

    setEnv({ EMAIL_MODE: 'live', RESEND_API_KEY: 're_test_mock', EMAIL_FROM: 'CAMO <test@example.invalid>' });
    r = await invite(T.A, wsB, E.email, 'editor');
    const sent = RESEND[RESEND.length - 1] || {};
    check('B.6 with Resend configured: really sent through Resend', r.status === 201 && r.body.emailSent === true && r.body.delivery === 'resend' && RESEND.length === 1, r.body);
    check('B.7 … no link in the owner’s response when the email went out', r.body.acceptUrl === undefined);
    check('B.8 … the email names the workspace, inviter and role and carries the accept link', sent.to && sent.to[0] === E.email && /Bakery Bros/.test(sent.subject) && /Ann/.test(sent.subject) && /Editor/.test(sent.text) && /\/app\?invite=/.test(sent.html), sent.subject);
    var tokE = tokenOf(sent.text);

    setEnv({ EMAIL_MODE: null, SMTP_USER: 'smtp-user', SMTP_PASS: 'smtp-pass' });
    const before = H.mail.length;
    r = await invite(T.A, wsB, V.email, 'viewer');
    check('B.9 Resend off + SMTP configured: sent through SMTP', r.status === 201 && r.body.emailSent === true && r.body.delivery === 'smtp' && H.mail.length === before + 1 && H.mail[H.mail.length - 1].to === V.email, r.body);
    var tokV = tokenOf(H.mail[H.mail.length - 1].text);
    r = await invite(T.A, wsB, O.email, 'owner');
    var tokO = tokenOf(H.mail[H.mail.length - 1].text);
    setEnv({ SMTP_USER: null, SMTP_PASS: null });
    r = await call('GET', '/api/workspaces/' + wsB + '/invitations', T.A);
    check('B.10 the owner sees all open invitations with status and delivery', r.status === 200 && r.body.invitations.length === 4 && r.body.invitations.every((i) => i.status === 'pending') && r.body.invitations.some((i) => i.delivery === 'sent:smtp'), r.body);
    check('B.11 the list never contains tokens or hashes', !JSON.stringify(r.body).includes('token'));
  }

  // ── C ──
  log('\nC. Accepting');
  {
    r = await H.call('GET', '/api/invitations/' + tokC);
    check('C.1 preview without sign-in: workspace name, role, masked email', r.status === 200 && r.body.invitation.workspaceName === 'Bakery Bros' && r.body.invitation.role === 'viewer' && r.body.invitation.email !== C.email && /@example\.invalid$/.test(r.body.invitation.email), r.body);
    r = await H.call('GET', '/api/invitations/' + 'x'.repeat(43));
    check('C.2 an invalid token reveals nothing', r.status === 404 && !JSON.stringify(r.body).includes('Bakery'));
    r = await call('POST', '/api/invitations/accept', null, { token: tokC });
    check('C.3 accepting needs sign-in', r.status === 401);
    r = await call('POST', '/api/invitations/accept', T.X, { token: tokC });
    check('C.4 another account cannot use someone else’s invitation', r.status === 403 && r.body.code === 'INVITE_EMAIL_MISMATCH' && !rows('workspace_members').some((m) => m.user_id === X.id && m.workspace_id === wsB));
    r = await call('POST', '/api/invitations/accept', T.C, { token: tokC, role: 'owner' });
    check('C.5 the invited user accepts', r.status === 200 && r.body.workspace.id === wsB, r.body);
    const m = rows('workspace_members').find((x) => x.user_id === C.id && x.workspace_id === wsB);
    check('C.6 … with the role from the invitation (a role in the request is ignored)', m && m.role === 'viewer', m);
    check('C.7 … the invitation is marked accepted', rows('workspace_invitations').find((i) => i.email === C.email).status === 'accepted');
    r = await call('GET', '/api/workspaces', T.C);
    check('C.8 the workspace appears for the new member (and not the owner’s own business)', r.body.workspaces.some((w) => w.id === wsB && w.role === 'viewer') && !r.body.workspaces.some((w) => w.id === wsOwn));
    r = await call('POST', '/api/invitations/accept', T.C, { token: tokC });
    check('C.9 accepting twice is harmless', r.status === 200 && r.body.already === true);
    r = await call('POST', '/api/invitations/accept', T.E, { token: tokC });
    check('C.10 a used link can’t be used by anyone else', r.status === 410 || r.status === 403);
    for (const [tok, k] of [[tokE, T.E], [tokV, T.V], [tokO, T.O]]) await call('POST', '/api/invitations/accept', k, { token: tok });
    const role = (u) => (rows('workspace_members').find((x) => x.user_id === u.id && x.workspace_id === wsB) || {}).role;
    check('C.11 editor, viewer and co-owner joined with their roles', role(E) === 'editor' && role(V) === 'viewer' && role(O) === 'owner', { E: role(E), V: role(V), O: role(O) });
    r = await invite(T.A, wsB, Q.email, 'editor');
    const tokQ = tokenOf(r.body.acceptUrl);
    r = await call('POST', '/api/invitations/accept', T.Q, { token: tokQ });
    check('C.12 an unverified address must confirm its email first', r.status === 403 && r.body.code === 'EMAIL_UNVERIFIED');
  }

  // ── D ──
  log('\nD. New user');
  {
    r = await invite(T.A, wsB, N.email, 'editor');
    const tokN = tokenOf(r.body.acceptUrl);
    check('D.1 an address without a CAMO account can be invited', r.status === 201);
    r = await H.call('GET', '/api/invitations/' + tokN);
    check('D.2 the preview works before they have an account', r.status === 200 && r.body.invitation.status === 'pending');
    // signs up (account + profile), then accepts
    H.TOKENS[T.N] = N;
    rows('profiles').push({ id: N.id, email: N.email, first_name: 'Nia', email_verified: true });
    r = await call('POST', '/api/invitations/accept', T.N, { token: tokN });
    check('D.3 after signing up with that address they accept', r.status === 200 && rows('workspace_members').some((m) => m.user_id === N.id && m.workspace_id === wsB && m.role === 'editor'), r.body);
  }

  // ── E ──
  log('\nE. Resend, revoke, expiry');
  {
    r = await invite(T.A, wsB, 'later@example.invalid', 'viewer');
    const id = r.body.invitation.id, tok1 = tokenOf(r.body.acceptUrl);
    r = await call('POST', '/api/workspaces/' + wsB + '/invitations/' + id + '/resend', T.A, {});
    check('E.1 resend right away hits the cooldown', r.status === 429 && r.body.code === 'RESEND_COOLDOWN');
    const row = rows('workspace_invitations').find((i) => i.id === id);
    row.last_sent_at = new Date(Date.now() - 120e3).toISOString();
    r = await call('POST', '/api/workspaces/' + wsB + '/invitations/' + id + '/resend', T.A, {});
    const tok2 = tokenOf(r.body.acceptUrl);
    check('E.2 resend issues a new link', r.status === 200 && tok2 && tok2 !== tok1 && r.body.invitation.sendCount === 2, r.body);
    r = await H.call('GET', '/api/invitations/' + tok1);
    check('E.3 … and the old link stops working', r.status === 404);
    r = await call('POST', '/api/workspaces/' + wsB + '/invitations/' + id + '/resend', T.E, {});
    check('E.4 an editor cannot resend', r.status === 403);
    r = await call('DELETE', '/api/workspaces/' + wsB + '/invitations/' + id, T.E);
    check('E.5 an editor cannot revoke', r.status === 403 && rows('workspace_invitations').find((i) => i.id === id).status === 'pending');
    r = await call('DELETE', '/api/workspaces/' + wsB + '/invitations/' + id, T.A);
    check('E.6 the owner revokes', r.status === 200 && rows('workspace_invitations').find((i) => i.id === id).status === 'revoked');
    r = await H.call('GET', '/api/invitations/' + tok2);
    check('E.7 a revoked invitation shows as revoked', r.status === 200 && r.body.invitation.status === 'revoked');
    H.TOKENS.tk_later = U('a0a9', 'later@example.invalid');
    rows('profiles').push({ id: H.TOKENS.tk_later.id, email: 'later@example.invalid', email_verified: true });
    r = await call('POST', '/api/invitations/accept', 'tk_later', { token: tok2 });
    check('E.8 … and cannot be accepted', r.status === 410 && r.body.code === 'INVITE_REVOKED');
    r = await invite(T.A, wsB, 'late2@example.invalid', 'viewer');
    const tok3 = tokenOf(r.body.acceptUrl);
    rows('workspace_invitations').find((i) => i.email === 'late2@example.invalid').expires_at = new Date(Date.now() - 1000).toISOString();
    r = await call('GET', '/api/workspaces/' + wsB + '/invitations', T.A);
    check('E.9 an expired invitation is listed as expired', r.body.invitations.some((i) => i.email === 'late2@example.invalid' && i.status === 'expired'));
    H.TOKENS.tk_late2 = U('a0aa', 'late2@example.invalid');
    rows('profiles').push({ id: H.TOKENS.tk_late2.id, email: 'late2@example.invalid', email_verified: true });
    r = await call('POST', '/api/invitations/accept', 'tk_late2', { token: tok3 });
    check('E.10 an expired invitation cannot be accepted', r.status === 410 && r.body.code === 'INVITE_EXPIRED');
    r = await invite(T.A, wsB, 'late2@example.invalid', 'viewer');
    check('E.11 after expiry the address can be invited again', r.status === 201);
  }

  // ── F ──
  log('\nF. Roles and rights');
  {
    r = await call('GET', '/api/workspaces/' + wsB + '/members', T.A);
    const me = r.body.members.find((m) => m.you);
    check('F.1 member list: name, email, role; the primary owner is marked and protected', r.status === 200 && me.isPrimaryOwner && me.canChangeRole === false && r.body.members.some((m) => m.email === E.email && m.name === 'Eva' && m.role === 'editor' && m.canChangeRole), r.body.members);
    r = await call('PATCH', '/api/workspaces/' + wsB + '/members/' + V.id, T.E, { role: 'editor' });
    check('F.2 an editor cannot change roles', r.status === 403 && rows('workspace_members').find((m) => m.user_id === V.id && m.workspace_id === wsB).role === 'viewer');
    r = await call('PATCH', '/api/workspaces/' + wsB + '/members/' + E.id, T.E, { role: 'owner' });
    check('F.3 an editor cannot make themself owner', r.status === 403 && rows('workspace_members').find((m) => m.user_id === E.id && m.workspace_id === wsB).role === 'editor');
    r = await invite(T.E, wsB, 'friend@example.invalid', 'owner');
    check('F.4 an editor cannot invite', r.status === 403);
    r = await call('DELETE', '/api/workspaces/' + wsB + '/members/' + V.id, T.E);
    check('F.5 an editor cannot remove members', r.status === 403 && rows('workspace_members').some((m) => m.user_id === V.id && m.workspace_id === wsB));
    r = await call('PATCH', '/api/workspaces/' + wsB, T.E, { name: 'Hijacked' });
    check('F.6 an editor cannot rename the workspace', r.status === 403);
    r = await call('PATCH', '/api/workspaces/' + wsB + '/members/' + V.id, T.V, { role: 'owner' });
    check('F.7 a viewer cannot give themself a role', r.status === 403 && rows('workspace_members').find((m) => m.user_id === V.id && m.workspace_id === wsB).role === 'viewer');
    r = await call('PUT', '/api/brand-core', T.V, { brandCore: { tagline: 'viewer' } }, wsB);
    check('F.8 a viewer changes nothing in the workspace', r.status === 403 && r.body.code === 'WORKSPACE_READ_ONLY');
    r = await call('PATCH', '/api/workspaces/' + wsB + '/members/' + V.id, T.O, { role: 'editor' });
    check('F.9 a co-owner can change roles', r.status === 200 && rows('workspace_members').find((m) => m.user_id === V.id && m.workspace_id === wsB).role === 'editor');
    r = await call('PATCH', '/api/workspaces/' + wsB + '/members/' + O.id, T.O, { role: 'viewer' });
    check('F.10 nobody changes their own role', r.status === 403 && r.body.code === 'OWN_ROLE');
    r = await call('PATCH', '/api/workspaces/' + wsB + '/members/' + A.id, T.O, { role: 'viewer' });
    check('F.11 the primary owner can’t be demoted', r.status === 409 && rows('workspace_members').find((m) => m.user_id === A.id && m.workspace_id === wsB).role === 'owner');
    r = await call('DELETE', '/api/workspaces/' + wsB + '/members/' + A.id, T.O);
    check('F.12 … nor removed', r.status === 409);
    r = await call('PATCH', '/api/workspaces/' + wsB, T.O, { name: 'Bakery Brothers' });
    check('F.13 a co-owner can rename; the new name is what everyone gets', r.status === 200 && (await call('GET', '/api/workspaces', T.E)).body.workspaces.find((w) => w.id === wsB).name === 'Bakery Brothers');
    r = await call('DELETE', '/api/workspaces/' + wsB, T.O);
    check('F.14 only the primary owner archives', r.status === 403 && !rows('workspaces').find((w) => w.id === wsB).archived_at);
    r = await invite(T.O, wsB, 'friend@example.invalid', 'editor');
    check('F.15 a co-owner can invite', r.status === 201);
    r = await call('DELETE', '/api/workspaces/' + wsB + '/members/' + N.id, T.O);
    check('F.16 a co-owner removes a member; access ends at once', r.status === 200 && (await call('GET', '/api/business/profile', T.N, null, wsB)).status === 403);
    r = await call('DELETE', '/api/workspaces/' + wsB + '/members/' + V.id, T.V);
    check('F.17 a member can leave', r.status === 200 && !rows('workspace_members').some((m) => m.user_id === V.id && m.workspace_id === wsB));
    r = await invite(T.A, wsOwn, C.email, 'editor');
    check('F.18 the owner can now also invite people to their own business workspace', r.status === 201, r.body);
    r = await call('GET', '/api/workspaces', T.A);
    const b = r.body.workspaces.find((w) => w.id === wsB);
    check('F.19 workspace list carries member count, own-business flag and manage right', b.memberCount >= 4 && b.canManage === true && r.body.workspaces.find((w) => w.id === wsOwn).ownBusiness === true, b);
    const p = rows('profiles').find((x) => x.id === A.id);
    check('F.20 credits and plan untouched by all of this', p.credits_balance === 700 && p.subscription_status === 'professional');
  }

  // ── G ──
  log('\nG. Team chat');
  {
    r = await call('POST', '/api/workspaces/' + wsB + '/messages', T.A, { body: 'Hello team <b>' });
    check('G.1 a member posts', r.status === 201 && r.body.message.body === 'Hello team <b>' && r.body.message.mine === true);
    r = await call('GET', '/api/workspaces/' + wsB + '/messages', T.E);
    check('G.2 other members read it, with the author', r.status === 200 && r.body.messages.length === 1 && r.body.messages[0].author === 'Ann' && r.body.messages[0].mine === false);
    r = await call('GET', '/api/workspaces/' + wsB + '/messages', T.X);
    check('G.3 a stranger cannot read', r.status === 404);
    r = await call('POST', '/api/workspaces/' + wsB + '/messages', T.X, { body: 'hi' });
    check('G.4 … nor write', r.status === 404 && rows('workspace_messages').length === 1);
    r = await call('POST', '/api/workspaces/' + wsB + '/messages', T.C, { body: 'viewer here' }, wsB);
    check('G.5 a viewer may write in the chat', r.status === 201, r.body);
    r = await call('POST', '/api/workspaces/' + wsB + '/messages', T.A, { body: '   ' });
    check('G.6 empty messages refused', r.status === 400);
    r = await call('GET', '/api/workspaces/' + wsOwn + '/messages', T.E);
    check('G.7 chats are per workspace', r.status === 404);
  }

  // ── H ──
  log('\nH. Migration not run yet');
  {
    H.MISSING.workspace_invitations = 'table'; H.MISSING.workspace_messages = 'table';
    r = await call('GET', '/api/workspaces/' + wsB + '/invitations', T.A);
    check('H.1 invitations answer 503 TEAM_UNAVAILABLE', r.status === 503 && r.body.code === 'TEAM_UNAVAILABLE', r.body);
    r = await call('GET', '/api/workspaces/' + wsB + '/messages', T.A);
    check('H.2 chat answers 503 TEAM_UNAVAILABLE', r.status === 503);
    r = await call('GET', '/api/workspaces/' + wsB + '/members', T.A);
    check('H.3 members and workspaces keep working', r.status === 200 && (await call('GET', '/api/workspaces', T.A)).status === 200);
    delete H.MISSING.workspace_invitations; delete H.MISSING.workspace_messages;
  }

  done(quiet);
})().catch((e) => { console.error(e); process.exit(1); });
