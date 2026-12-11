// Free Ad Check (services/adCheck.js). Pure and mock-only: no network, no
// Supabase, no AI provider.  Run: node tests/ad-check.test.js
const assert = require('assert');
const adCheck = require('../services/adCheck');

let passed = 0, failed = 0;
async function t(name, fn) {
  try { await fn(); passed++; console.log('  ok  ' + name); } catch (err) { failed++; console.log('  FAIL ' + name + '\n       ' + (err && err.stack || err)); }
}

const PAGE = 'Bakkerij De Molen bakes fresh sourdough bread every morning in Utrecht. Order online before 22:00 and pick up tomorrow. '
  + 'Rated 4.8 by 300 customers on Google. Organic flour from our own mill, no additives. Order now for pick-up. '.repeat(3);
const OK_FETCH = async (url) => ({ ok: true, url, finalUrl: url, domain: 'demolen.nl', title: 'Bakkerij De Molen', description: 'Fresh sourdough in Utrecht', text: PAGE });
const AI_JSON = JSON.stringify({
  business: 'A bakery in Utrecht selling fresh sourdough for pick-up.',
  language: 'en',
  checks: [
    { id: 'offer', status: 'clear', note: 'Fresh sourdough is obvious.', quote: 'bakes fresh sourdough bread every morning' },
    { id: 'audience', status: 'weak', note: 'Say who it is for.', quote: 'Utrecht' },
    { id: 'proof', status: 'clear', note: 'Good rating.', quote: 'Rated 4.8 by 300 customers on Google' },
    { id: 'cta', status: 'clear', note: 'Clear.', quote: 'this quote is not on the page at all' },
    { id: 'difference', status: 'missing', note: '', quote: 'ignored' },
  ],
  platform: { name: 'meta', why: 'Local audience.' },
  ads: [
    { platform: 'Meta', angle: 'Morning fresh', headline: 'Sourdough, baked this morning', text: 'Order before 22:00, pick up tomorrow.', cta: 'Order now' },
    { platform: 'Google', angle: 'Local search', headline: 'Bakery in Utrecht', text: 'Organic flour from our own mill.', cta: 'Order' },
    { platform: 'Myspace', angle: 'x', headline: 'Bad platform', text: 'falls back to Meta', cta: 'Go' },
    { platform: 'TikTok', angle: 'too many', headline: 'Fourth', text: 'dropped', cta: 'Go' },
  ],
});

function fakeRes() {
  return { code: 200, body: null, status(c) { this.code = c; return this; }, json(b) { this.body = b; return this; } };
}
const req = (url, ip) => ({ body: { url }, headers: { 'x-forwarded-for': ip || '1.2.3.4' }, ip: '10.0.0.1' });

(async () => {
  console.log('ad-check');

  await t('normalizeUrl adds https and rejects junk', () => {
    assert.strictEqual(adCheck.normalizeUrl('demolen.nl'), 'https://demolen.nl/');
    assert.strictEqual(adCheck.normalizeUrl(' https://demolen.nl/brood#x '), 'https://demolen.nl/brood');
    assert.strictEqual(adCheck.normalizeUrl(''), '');
    assert.strictEqual(adCheck.normalizeUrl('localhost'), '');
    assert.strictEqual(adCheck.normalizeUrl('ftp://demolen.nl'), '');
    assert.strictEqual(adCheck.normalizeUrl('javascript:alert(1)'), '');
  });

  await t('cacheKey ignores www, case, query and trailing slash', () => {
    const k = adCheck.cacheKey('https://www.DeMolen.nl/');
    assert.strictEqual(k, adCheck.cacheKey('https://demolen.nl/?utm_source=x'));
    assert.notStrictEqual(k, adCheck.cacheKey('https://demolen.nl/brood'));
  });

  await t('sanitize verifies quotes and computes the score itself', () => {
    const r = adCheck.sanitize(JSON.parse(AI_JSON), PAGE);
    const by = Object.fromEntries(r.checks.map((c) => [c.id, c]));
    assert.strictEqual(by.offer.status, 'clear');
    assert.ok(by.offer.quote);
    assert.strictEqual(by.cta.status, 'weak', 'clear without a real quote becomes weak');
    assert.strictEqual(by.cta.quote, '');
    assert.ok(/couldn’t find one clear line/.test(by.cta.note), 'praise replaced when unconfirmed');
    assert.strictEqual(by.audience.quote, '', 'quote under 10 chars dropped');
    assert.strictEqual(by.difference.quote, '');
    assert.strictEqual(by.difference.note, 'We couldn’t find this on the page.');
    assert.strictEqual(r.score, 20 + 10 + 20 + 10 + 0);
    assert.deepStrictEqual(r.platform, { name: 'Meta', why: 'Local audience.' });
    assert.strictEqual(r.ads.length, 3);
    assert.strictEqual(r.ads[2].platform, 'Meta');
    assert.deepStrictEqual(r.checks.map((c) => c.id), adCheck.CHECK_IDS);
  });

  await t('sanitize survives garbage', () => {
    const r = adCheck.sanitize({ checks: 'x', ads: [{ headline: 5 }], platform: { name: 'Nope' } }, PAGE);
    assert.strictEqual(r.score, 0);
    assert.strictEqual(r.checks.length, 5);
    assert.strictEqual(r.ads.length, 0);
    assert.strictEqual(r.platform, null);
  });

  await t('long model strings are cut', () => {
    const r = adCheck.sanitize({ ads: [{ platform: 'Meta', headline: 'h'.repeat(500), text: 't'.repeat(5000), cta: 'c'.repeat(99) }] }, PAGE);
    assert.ok(r.ads[0].headline.length <= 60 && r.ads[0].text.length <= 300 && r.ads[0].cta.length <= 30);
  });

  await t('prompt marks page text as untrusted', () => {
    const p = adCheck.buildPrompt({ text: PAGE, title: 'T' }, 'https://demolen.nl/');
    assert.ok(/untrusted/i.test(p.system));
    assert.ok(p.user.includes('<page_text>'));
  });

  await t('handler: full result, then cache (no second AI call)', async () => {
    adCheck._resetForTests();
    let calls = 0;
    adCheck._setForTests({ fetchUrl: OK_FETCH, aiText: async (task) => { calls++; assert.strictEqual(task, 'public-ad-check'); return '```json\n' + AI_JSON + '\n```'; } });
    const r1 = fakeRes(); await adCheck.handle(req('demolen.nl'), r1);
    assert.strictEqual(r1.code, 200, JSON.stringify(r1.body));
    assert.strictEqual(r1.body.score, 60);
    assert.strictEqual(r1.body.domain, 'demolen.nl');
    const r2 = fakeRes(); await adCheck.handle(req('https://www.demolen.nl/', '9.9.9.9'), r2);
    assert.strictEqual(r2.code, 200);
    assert.strictEqual(r2.body.cached, true);
    assert.strictEqual(calls, 1);
  });

  await t('handler: invalid input → 400', async () => {
    adCheck._resetForTests();
    const r = fakeRes(); await adCheck.handle({ body: {}, headers: {} }, r);
    assert.strictEqual(r.code, 400);
    assert.strictEqual(r.body.code, 'INVALID_URL');
  });

  await t('handler: unreadable site → 422 without an AI call', async () => {
    adCheck._resetForTests();
    let calls = 0;
    adCheck._setForTests({ aiText: async () => { calls++; return AI_JSON; } });
    const cases = [
      [async () => ({ ok: false, code: 'private_address', reason: 'x' }), 'INVALID_URL'],
      [async () => ({ ok: false, code: 'http_error', reason: 'status 403' }), 'SITE_BLOCKED'],
      [async () => ({ ok: false, code: 'timeout' }), 'SITE_TIMEOUT'],
      [async (u) => ({ ok: true, url: u, text: 'Just a moment... checking your browser ' + 'x'.repeat(300) }), 'SITE_BLOCKED'],
      [async (u) => ({ ok: true, url: u, text: 'tiny' }), 'SITE_EMPTY'],
    ];
    let i = 0;
    for (const [fetchUrl, code] of cases) {
      adCheck._setForTests({ fetchUrl });
      const r = fakeRes(); await adCheck.handle(req('site' + (i++) + '.com', '5.5.5.' + i), r);
      assert.strictEqual(r.code, 422, code);
      assert.strictEqual(r.body.code, code);
    }
    assert.strictEqual(calls, 0);
  });

  await t('limits: per network per day', async () => {
    adCheck._resetForTests();
    adCheck._setForTests({ fetchUrl: OK_FETCH, aiText: async () => AI_JSON });
    for (let i = 0; i < 3; i++) { const r = fakeRes(); await adCheck.handle(req('shop' + i + '.com', '7.7.7.7'), r); assert.strictEqual(r.code, 200); }
    const r = fakeRes(); await adCheck.handle(req('shop9.com', '7.7.7.7'), r);
    assert.strictEqual(r.code, 429);
    assert.strictEqual(r.body.code, 'IP_LIMIT');
    const other = fakeRes(); await adCheck.handle(req('shop9.com', '8.8.8.8'), other);
    assert.strictEqual(other.code, 200);
  });

  await t('limits: failed fetches are capped per network too', async () => {
    adCheck._resetForTests();
    adCheck._setForTests({ fetchUrl: async () => ({ ok: false, code: 'timeout' }) });
    for (let i = 0; i < 10; i++) { const r = fakeRes(); await adCheck.handle(req('slow' + i + '.com', '6.6.6.6'), r); assert.strictEqual(r.code, 422); }
    const r = fakeRes(); await adCheck.handle(req('slow99.com', '6.6.6.6'), r);
    assert.strictEqual(r.code, 429);
  });

  await t('limits: global daily cap', async () => {
    adCheck._resetForTests();
    process.env.AD_CHECK_DAILY_LIMIT = '2';
    adCheck._setForTests({ fetchUrl: OK_FETCH, aiText: async () => AI_JSON });
    for (let i = 0; i < 2; i++) { const r = fakeRes(); await adCheck.handle(req('g' + i + '.com', '1.1.1.' + i), r); assert.strictEqual(r.code, 200); }
    const r = fakeRes(); await adCheck.handle(req('g9.com', '1.1.1.9'), r);
    assert.strictEqual(r.code, 503);
    assert.strictEqual(r.body.code, 'DAILY_LIMIT');
    delete process.env.AD_CHECK_DAILY_LIMIT;
  });

  await t('limits reset on a new UTC day', async () => {
    adCheck._resetForTests();
    let now = Date.parse('2026-12-11T23:59:00Z');
    adCheck._setForTests({ now: () => now, fetchUrl: OK_FETCH, aiText: async () => AI_JSON });
    for (let i = 0; i < 3; i++) await adCheck.handle(req('d' + i + '.com', '3.3.3.3'), fakeRes());
    const r = fakeRes(); await adCheck.handle(req('d9.com', '3.3.3.3'), r); assert.strictEqual(r.code, 429);
    now = Date.parse('2026-12-12T00:01:00Z');
    const r2 = fakeRes(); await adCheck.handle(req('d9.com', '3.3.3.3'), r2); assert.strictEqual(r2.code, 200);
    adCheck._setForTests({ now: () => Date.now() });
  });

  await t('handler: AI failure → 503 BUSY, not cached', async () => {
    adCheck._resetForTests();
    let fail = true;
    adCheck._setForTests({ fetchUrl: OK_FETCH, aiText: async () => { if (fail) { const e = new Error('spend'); e.code = 'AI_SPEND_LIMIT'; throw e; } return AI_JSON; } });
    const r = fakeRes(); await adCheck.handle(req('busy.com', '4.4.4.4'), r);
    assert.strictEqual(r.code, 503);
    assert.strictEqual(r.body.code, 'BUSY');
    fail = false;
    const r2 = fakeRes(); await adCheck.handle(req('busy.com', '4.4.4.5'), r2);
    assert.strictEqual(r2.code, 200);
    assert.ok(!r2.body.cached);
  });

  await t('handler: unparseable AI answer → 503', async () => {
    adCheck._resetForTests();
    adCheck._setForTests({ fetchUrl: OK_FETCH, aiText: async () => 'sorry, no' });
    const r = fakeRes(); await adCheck.handle(req('junk.com'), r);
    assert.strictEqual(r.code, 503);
  });

  await t('concurrent requests for one site share one AI call', async () => {
    adCheck._resetForTests();
    let calls = 0;
    adCheck._setForTests({ fetchUrl: OK_FETCH, aiText: async () => { calls++; await new Promise((r) => setTimeout(r, 20)); return AI_JSON; } });
    const a = fakeRes(), b = fakeRes();
    await Promise.all([adCheck.handle(req('same.com', '2.2.2.1'), a), adCheck.handle(req('same.com', '2.2.2.2'), b)]);
    assert.strictEqual(a.code, 200); assert.strictEqual(b.code, 200);
    assert.strictEqual(calls, 1);
  });

  await t('records anonymous counts: fresh, cached and refused (no url or domain)', async () => {
    adCheck._resetForTests();
    const seen = [];
    adCheck._setForTests({ onEvent: (name, props) => seen.push([name, props]), fetchUrl: OK_FETCH, aiText: async () => AI_JSON });
    await adCheck.handle(req('count.com', '11.1.1.1'), fakeRes());
    await adCheck.handle(req('count.com', '11.1.1.2'), fakeRes());
    adCheck._setForTests({ fetchUrl: async () => ({ ok: false, code: 'timeout' }) });
    await adCheck.handle(req('nope.com', '11.1.1.3'), fakeRes());
    assert.deepStrictEqual(seen, [['ad_check_completed', { kind: 'fresh' }], ['ad_check_completed', { kind: 'cached' }], ['ad_check_failed', { reason: 'SITE_TIMEOUT' }]]);
    adCheck._setForTests({ onEvent: () => { throw new Error('db down'); }, fetchUrl: OK_FETCH });
    const r = fakeRes(); await adCheck.handle(req('still.com', '11.1.1.4'), r);
    assert.strictEqual(r.code, 200, 'a failing counter never breaks the check');
  });

  await t('the result buttons may be counted before sign-in', () => {
    const onboarding = require('../services/onboarding');
    const ok = onboarding.acceptClientEvent({ event: 'ad_check_cta_click', props: { target: 'signup' } }, null);
    assert.strictEqual(ok.name, 'ad_check_cta_click');
    assert.strictEqual(onboarding.acceptClientEvent({ event: 'ad_check_completed' }, null).error, 'unknown_event', 'checks are counted by the server only');
  });

  await t('model router sends the task to the fast model', () => {
    const router = require('../services/modelRouter');
    const r = router.routeTask('public-ad-check');
    assert.strictEqual(r.model, router.MODELS.aiml.fast);
  });

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
