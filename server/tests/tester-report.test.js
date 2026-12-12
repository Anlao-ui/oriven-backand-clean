// ════════════════════════════════════════════════════════════════
// Tester report, Dec 2026 — backend findings. Pure unit tests: no network,
// no database, no AI calls.
//
//   A. Ad brand (services/adBrand.js): CAMO's own logo/taglines never go
//      into another brand's ad; the image check flags them.
//   B. Chat tool JSON (services/chatToolIntent.js): a tool call anywhere in
//      the reply is recognised; raw JSON / tool names never reach the user.
//   C. Launch checks (services/campaignSpec.js): budget guard + currency,
//      destination never "ready" without a page the user gave, wrong-brand
//      image blocks, "connect" vs "reconnect", edited copy is published.
//   D. Currency suggestion (services/createCompat.js): a Dutch business
//      gets EUR, never USD by default.
//
// RUN: node tests/tester-report.test.js   (from server/)
// ════════════════════════════════════════════════════════════════
const B = require('../services/adBrand');
const C = require('../services/chatToolIntent');
const S = require('../services/campaignSpec');
const CC = require('../services/createCompat');

let pass = 0, fail = 0;
const check = (name, ok, info) => { ok ? pass++ : fail++; console.log((ok ? '  PASS — ' : '  FAIL — ') + name + (ok || info === undefined ? '' : ' :: ' + JSON.stringify(info).slice(0, 500))); };
const codes = (issues, level) => issues.filter((i) => !level || i.level === level).map((i) => i.code);

console.log('\nA. Ad brand');
const acct = { companyName: 'CAMO', brandName: 'CAMO', website: 'https://joincamo.com' };
const other = B.resolve('Northbean Coffee', acct);
check('A.1 another brand: not the account brand; the account name and domain are excluded', other.name === 'Northbean Coffee' && other.isAccountBrand === false && other.excluded.includes('CAMO') && other.excluded.some((x) => /joincamo/.test(x)), other);
const own = B.resolve('', { companyName: 'Northbean B.V.' });
check('A.2 no brand given → the account’s own brand (legal suffix tolerated)', own.name === 'Northbean B.V.' && own.isAccountBrand === true && B.resolve('northbean', { companyName: 'Northbean B.V.' }).isAccountBrand === true);
check('A.3 the tool’s own names are excluded for every customer brand', own.excluded.includes('CAMO'));
const scrubbed = B.scrubPrompt('A CAMO bag of Northbean beans, joincamo.com printed below', other.excluded);
check('A.4 excluded names are removed from the image prompt (whole words only)', !/CAMO|joincamo/i.test(scrubbed) && /Northbean/.test(scrubbed) && B.scrubPrompt('camouflage pattern', ['CAMO']) === 'camouflage pattern', scrubbed);
const rules = B.imageRules(other);
check('A.5 image rules name only the ad’s brand and forbid the excluded ones', /Northbean Coffee/.test(rules) && /CAMO/.test(rules), rules.slice(0, 200));
check('A.6 vision check: CAMO text on a Northbean ad → wrong_brand', B.assessImageText(['CAMO', 'Northbean'], other).status === 'wrong_brand' && B.assessImageText(['CAMO'], other).wrongBrand[0] === 'CAMO');
check('A.7 only the ad’s own brand → ok; other text → text; no answer → unchecked (never "ok")', B.assessImageText(['Northbean Coffee'], other).status === 'ok' && B.assessImageText(['FRESH ROAST'], other).status === 'text' && B.assessImageText(null, other).status === 'unchecked');
check('A.8 the vision answer is parsed defensively', JSON.stringify(B.parseVision('```json\n{"text":["CAMO"]}\n```')) === '["CAMO"]' && B.parseVision('no idea') === null);

console.log('\nB. Chat tool JSON');
const it = C.parse('Sure, here is a new one! {"tool":"generate_new_creative","params":{"instruction":"brighter"}}');
check('B.1 a tool call after some text is recognised (it used to need the reply to start with "{")', it && it.tool === 'generate_new_creative' && it.params.instruction === 'brighter' && /Sure/.test(it.preface), it);
check('B.2 a fenced tool call is recognised', (C.parse('```json\n{"tool":"edit_ad_copy","params":{"field":"headline"}}\n```') || {}).tool === 'edit_ad_copy');
check('B.3 ordinary JSON-looking text is not a tool call', C.parse('Use {curly} braces') === null && C.parse('{"tool":"Not A Tool!"}') === null);
const clean = C.sanitizeReply('Okay {"tool":"generate_new_creative","params":{}} — running generate_new_creative now.', ['generate_new_creative']);
check('B.4 raw JSON and internal tool names never reach the user', !/[{}]|generate_new_creative|"tool"/.test(clean) && /Okay/.test(clean), clean);

console.log('\nC. Launch checks');
const profile = { company_name: 'CAMO', website: 'joincamo.com', country: 'Nederland' };
const metaOpts = { pixels: [{ id: 'px1', name: 'Shop' }], pageId: 'pg1', instagramChecked: true, instagramUserId: 'ig1', currency: 'EUR', connected: true };
const base = (extra) => Object.assign({
  campaignName: 'Winter blend', platform: 'meta', strategy: { goal: 'Traffic' },
  visualConcepts: [{ conceptRef: 'a', generatedImageUrl: 'https://cdn.example.invalid/a.png', imageSource: 'ai', brandCheck: { status: 'ok' } }],
  concepts: [{ angle: 'a', adCopy: { headline: 'Fresh roast', primaryText: 'Roasted this week.' }, cta: 'Shop now' }],
}, extra || {});
const v = (pkg, opts) => { const o = opts || metaOpts; const spec = S.buildSpec(pkg, 'meta', { profile, options: o }); return { spec, issues: S.validate(spec, { options: o }) }; };

let r = S.applyChanges(base(), 'meta', { budget: 99999 }, { options: metaOpts });
check('C.1 99,999 per day is refused by the editor (above the safety limit)', r.rejected.some((x) => x.code === 'budget_too_high') && !r.applied.length, r.rejected);
r = S.applyChanges(base(), 'meta', { budget: 800 }, { options: metaOpts });
let x = v(r.pkg);
check('C.2 800 per day is stored but blocks publishing until that exact amount is confirmed', r.applied.length === 1 && codes(x.issues, 'error').includes('budget_high_unconfirmed'), codes(x.issues, 'error'));
r = S.applyChanges(r.pkg, 'meta', { budgetConfirmed: true }, { options: metaOpts });
x = v(r.pkg);
check('C.3 confirmed → no longer blocking; spec.budget.highConfirmed', !codes(x.issues, 'error').includes('budget_high_unconfirmed') && x.spec.budget.highConfirmed === true);
r = S.applyChanges(r.pkg, 'meta', { budget: 900 }, { options: metaOpts });
check('C.4 changing the amount clears the old confirmation', codes(v(r.pkg).issues, 'error').includes('budget_high_unconfirmed'));
const jpy = S.budgetLimits('JPY'), eur = S.budgetLimits('EUR');
check('C.5 limits follow the account currency (JPY limits are far higher than EUR)', jpy.max > eur.max * 100 && eur.confirmAbove === 500 && eur.max === 25000, { jpy, eur });
r = S.applyChanges(base(), 'meta', { budget: 30000 }, { options: Object.assign({}, metaOpts, { currency: 'JPY' }) });
check('C.6 30,000 JPY per day is accepted on a JPY account', r.applied.length === 1, r.rejected);
x = v(S.applyChanges(base(), 'meta', { budget: 30 }).pkg, Object.assign({}, metaOpts, { currency: null }));
check('C.7 unknown currency → a warning that names the ad account currency', codes(x.issues, 'warning').includes('budget_currency_unknown'));

const otherBrand = { adBrand: { name: 'Northbean Coffee', isAccountBrand: false, excluded: ['CAMO'] } };
x = v(base(otherBrand));
check('C.8 another brand’s ad never lands on the account’s website by default (url_missing)', x.spec.tracking.destinationUrl === '' && codes(x.issues, 'error').includes('url_missing'), x.spec.tracking);
x = v(base({ strategy: { goal: 'Traffic', suggestedLandingPageUrl: 'https://northbean.example' } }));
check('C.9 a page the AI suggested is not "ready": the user must confirm it (url_unconfirmed)', codes(x.issues, 'error').includes('url_unconfirmed'), codes(x.issues));
x = v(base({ strategy: { goal: 'Traffic', landingPageUrl: 'https://northbean.example/shop' } }));
check('C.10 a page the user gave is accepted', !codes(x.issues, 'error').some((c) => /^url_/.test(c)));
x = v(base());
check('C.11 own-account ad with only the profile website → a warning (check it), not silently ready', codes(x.issues, 'warning').includes('url_from_profile'));

const wrong = base({ visualConcepts: [{ conceptRef: 'a', generatedImageUrl: 'https://cdn.example.invalid/a.png', imageSource: 'ai', brandCheck: { status: 'wrong_brand', wrongBrand: ['CAMO'], otherText: [] } }] });
x = v(Object.assign(wrong, otherBrand));
const wb = x.issues.find((i) => i.code === 'image_wrong_brand');
check('C.12 an image showing CAMO on a Northbean ad blocks publishing (Creative is not READY)', !!wb && wb.level === 'error' && S.sectionOf(wb.field) === 'creative', wb);
x = v(base({ visualConcepts: [{ conceptRef: 'a', generatedImageUrl: 'https://cdn.example.invalid/a.png', imageSource: 'ai' }] }));
check('C.13 an AI image that was never checked → a warning to look at it', codes(x.issues, 'warning').includes('image_unchecked'));
x = v(base({ visualConcepts: [{ conceptRef: 'a', generatedImageUrl: 'https://cdn.example.invalid/a.png', imageSource: 'own' }] }));
check('C.14 the user’s own image isn’t checked', !x.issues.some((i) => /^image_/.test(i.code)));

const sales = base({ strategy: { goal: 'Sales', landingPageUrl: 'https://northbean.example' } });
x = v(sales, { connected: false, currency: null });
const px = x.issues.find((i) => i.code === 'pixel_choose');
check('C.15 never-connected Meta → "Connect … in Ad Platforms", not "Reconnect"', px && px.variant === 'not_connected' && /Connect your Meta ad account in Ad Platforms/.test(px.message) && !/Reconnect/.test(px.message), px);
x = v(sales, { connected: true, currency: 'EUR' });
const px2 = x.issues.find((i) => i.code === 'pixel_choose');
check('C.16 connected but the pixels couldn’t be read → "Reconnect"', px2 && px2.variant === 'unchecked' && /Reconnect/.test(px2.message), px2);

const edited = base({ metaAds: { headline: 'My own headline', primaryText: 'My own text.' }, editedCopy: { headline: true, primaryText: true } });
const spec = S.buildSpec(edited, 'meta', { profile, options: metaOpts });
const ads = spec.adGroups.reduce((a, g) => a.concat(g.ads || []), []);
check('C.17 copy edited in the workspace / chat is what gets published (not the original concept copy)', ads.length && ads.every((a) => a.headline === 'My own headline' && a.primaryText === 'My own text.'), ads.map((a) => [a.headline, a.primaryText]));

console.log('\nD. Currency');
check('D.1 Dutch business (profile country) → EUR', CC.suggestCurrency({ country: 'Nederland' }, 'en-US').code === 'EUR');
check('D.2 no country, a .nl website → EUR (from the website)', CC.suggestCurrency({}, 'en-US', { website: 'northbean.nl' }).code === 'EUR');
const d = CC.suggestCurrency({}, 'en-US');
check('D.3 nothing known → EUR as an explicit default, never USD from an en-US browser', d.code === 'EUR' && d.source === 'default', d);
check('D.4 a profile currency always wins', CC.suggestCurrency({ currency: 'GBP', country: 'Nederland' }, 'nl-NL').code === 'GBP');

console.log('\n' + (pass + fail) + ' checks run, ' + pass + ' passed, ' + fail + ' failed.');
process.exit(fail ? 1 : 0);
