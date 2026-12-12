// ════════════════════════════════════════════════════════════════
// A new image asked for in Create's ad editor chat (tester report Dec 2026)
//
// generate_new_creative costs credits, so the chat first returns a
// pendingAction with the price; nothing is generated or charged until the
// user confirms (POST /api/ai/execute). The confirmed result comes back as
// appliedEdit (image URL + brand check) so the editor can apply it. Tool
// JSON never leaks into the reply.
//
// In-process server with an in-memory Supabase and a fake AI provider
// (tests/helpers/mockServer.js). No real users, AI calls or ad accounts.
// RUN: node tests/ad-edit-confirm.test.js   (from oriven-backend/server)
// ════════════════════════════════════════════════════════════════
const { boot, reporter } = require('./helpers/mockServer');
const H = boot({ port: 5677 });
const { check, log, done } = reporter();

// ── AI provider fake ──
// Ad-editor chat: scripted replies. Vision (image brand check): the text
// read from the image. Images: a fixed URL.
const AI = { queue: [], vision: '{"text":[]}', images: 0, chats: 0 };
const jres = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
H.net.handler = async (url, opts) => {
  if (/aimlapi\.com\/v1\/images\/generations/.test(url)) { AI.images++; return jres(200, { data: [{ url: 'https://img.test/new-' + AI.images + '.png' }] }); }
  if (!/aimlapi\.com\/v1\/chat\/completions/.test(url)) return null;
  let body = {}; try { body = JSON.parse(opts.body); } catch (_) {}
  const msgs = body.messages || [];
  const hasImage = msgs.some((m) => Array.isArray(m.content) && m.content.some((c) => c && c.type === 'image_url'));
  if (hasImage) return jres(200, { choices: [{ message: { content: AI.vision }, finish_reason: 'stop' }], usage: { prompt_tokens: 5, completion_tokens: 5 } });
  const sys = (msgs[0] && msgs[0].content) || '';
  // The ad editor (plans without the full assistant) or the assistant (with
  // it): both offer this tool while an ad is open.
  const isEditor = /ad editor inside CAMO Create|personal assistant inside CAMO|You are CAMO, CAMO/.test(typeof sys === 'string' ? sys : JSON.stringify(sys));
  if (isEditor) AI.chats++;
  const content = isEditor && AI.queue.length ? AI.queue.shift() : 'Okay.';
  return jres(200, { model: 'claude-haiku-4-5', choices: [{ message: { content }, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 5 } });
};

const FUTURE = new Date(Date.now() + 20 * 864e5).toISOString();
const UID = '00000000-0000-4000-8000-000000007701';
H.rows('profiles').push({ id: UID, email: 'adedit@example.invalid', subscription_status: 'paid', access_plan: 'monthly', access_expires_at: FUTURE, credits_balance: 500, onboarding_completed: true, preferences: {} });
H.rows('business_profile').push({ user_id: UID, company_name: 'CAMO Test Studio', website: 'https://camo-test.example' });
H.TOKENS.tok_a = { id: UID, email: 'adedit@example.invalid' };
const bal = () => H.rows('profiles').find((p) => p.id === UID).credits_balance;
const idem = () => ({ 'X-Idempotency-Key': 'k-' + Math.random().toString(36).slice(2) });

const PKG = {
  platform: 'meta', campaignName: 'Northbean launch',
  adBrand: { name: 'Northbean Coffee', isAccountBrand: false },
  metaAds: { headline: 'Fresh beans', primaryText: 'Roasted in Utrecht.', cta: 'Shop Now' },
  visualConcepts: [{ conceptRef: 'a', imagePrompts: ['A bag of coffee beans on a wooden table'], generatedImageUrl: 'https://img.test/old.png', imageSource: 'ai' }],
};
const ctx = () => ({ page: 'ad-workspace', currentCampaign: { campaignName: 'Northbean launch', platform: 'meta', pkg: JSON.parse(JSON.stringify(PKG)) } });
const chat = (message) => H.call('POST', '/api/ai/chat', 'tok_a', { message, context: ctx() }, idem());

(async () => {
  await H.start();

  log('\nA. A new image waits for the user’s OK, with its price');
  AI.queue.push('Sure, I’ll make a cleaner image. {"tool":"generate_new_creative","params":{"instruction":"no logo, cleaner"}}');
  const b0 = bal();
  let r = await chat('Remove the logo from the image');
  const pa = r.body && r.body.pendingAction;
  check('A.1 the chat returns a pendingAction (nothing generated yet)', r.status === 200 && !!pa && AI.images === 0, r.body);
  check('A.2 the summary names the ad’s brand and the credit cost', !!pa && /brand: Northbean Coffee/.test(pa.summary) && /costs \d+ credits/.test(pa.summary), pa && pa.summary);
  check('A.3 no tool JSON or tool name in what the user sees', !/"tool"|generate_new_creative/.test(JSON.stringify({ reply: r.body.reply, preface: pa && pa.preface, summary: pa && pa.summary })), r.body);
  // The chat message itself is charged separately (ai_chat); the image is not charged yet.
  const FC = require(require('path').join(H.SERVER_DIR, 'services', 'creditManager')).FEATURE_COSTS;
  const afterChat = bal();
  check('A.4 no image credits taken before confirming (only the chat message)', b0 - afterChat === (FC.ai_chat || 0), { before: b0, after: afterChat, chat: FC.ai_chat });

  log('\nB. Confirming runs it once and returns the result for the editor');
  r = await H.call('POST', '/api/ai/execute', 'tok_a', { actionId: pa && pa.id });
  const ae = r.body && r.body.appliedEdit;
  check('B.1 confirmed → image generated once', r.status === 200 && AI.images === 1, { status: r.status, body: r.body, images: AI.images });
  check('B.2 appliedEdit carries the tool, the new image URL and its brand check', !!ae && ae.tool === 'generate_new_creative' && ae.execResult && /img\.test\/new-1/.test(ae.execResult.imageUrl) && ae.execResult.brandCheck && ae.execResult.brandCheck.status === 'ok', ae);
  check('B.3 the image credits are taken now', afterChat - bal() === FC.image_generation, { afterChat, now: bal(), image: FC.image_generation });
  check('B.4 the message states the cost', /\d+ credits/.test(r.body.message || ''), r.body.message);
  r = await H.call('POST', '/api/ai/execute', 'tok_a', { actionId: pa && pa.id });
  check('B.5 the same confirmation can’t run twice', r.status !== 200 && AI.images === 1, { status: r.status, body: r.body });

  log('\nC. A wrong brand on the new image is reported, not hidden');
  AI.queue.push('{"tool":"generate_new_creative","params":{}}');
  AI.vision = '{"text":["CAMO","joincamo.com"]}';
  r = await chat('Give me a different image');
  const pa2 = r.body && r.body.pendingAction;
  r = await H.call('POST', '/api/ai/execute', 'tok_a', { actionId: pa2 && pa2.id });
  const c2 = r.body && r.body.appliedEdit && r.body.appliedEdit.execResult && r.body.appliedEdit.execResult.brandCheck;
  check('C.1 brand check says wrong_brand (CAMO on a Northbean ad)', !!c2 && c2.status === 'wrong_brand', c2);
  check('C.2 the message tells the user Launch will block it', /still shows/.test(r.body.message || '') && /Launch will block it/.test(r.body.message || ''), r.body.message);

  log('\nD. Other confirmed actions don’t send editor results');
  check('D.1 appliedEdit only for the ad editor’s own tools (server.js AD_EDIT_TOOL_NAMES)', /AD_EDIT_TOOL_NAMES\.has\(result\.tool\)/.test(require('fs').readFileSync(require('path').join(H.SERVER_DIR, 'server.js'), 'utf8')));

  done();
})().catch((e) => { console.error(e); process.exit(1); });
