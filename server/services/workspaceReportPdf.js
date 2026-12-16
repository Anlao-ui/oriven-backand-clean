'use strict';
// ── Workspace report: the PDF (2026-12) ──────────────────────────────
// Draws what services/workspaceReport.js build() returns, on A4, with a fixed
// layout: title → summary → key figures → spend per day → ad accounts →
// campaigns → how to read it. No AI: the summary is filled-in sentences
// (workspaceReportText.js). Accounts in another currency get their own block,
// never one mixed total.
// Font: Geist (SIL Open Font License, assets/fonts/OFL.txt), embedded.
const path = require('path');
const PDFDocument = require('pdfkit');
const T = require('./workspaceReportText');

const FONT = (n) => path.join(__dirname, '..', 'assets', 'fonts', 'Geist-' + n + '.ttf');
const C = { ink: '#171725', sub: '#5C5C6E', line: '#E6E5ED', axis: '#BDBBCB', soft: '#F7F6FB', purple: '#7041C8', good: '#1B7A43', bad: '#B23A2A' };
const M = 44, W = 595.28, H = 841.89, CW = W - 2 * M, BOTTOM = H - 58;
const LABEL = { google: 'Google Ads', meta: 'Meta Ads', tiktok: 'TikTok Ads', pinterest: 'Pinterest Ads', snapchat: 'Snapchat Ads' };
const LOCALE = { en: 'en-GB', nl: 'nl-NL', de: 'de-DE', fr: 'fr-FR', es: 'es-ES', pt: 'pt-PT' };
const LANGS = Object.keys(LOCALE);

// No ligatures: copied or searched text keeps its letters ("figures").
const PLAIN = { liga: false };

function render(data) {
  const lang = T[data.lang] ? data.lang : 'en', loc = LOCALE[lang], S = T[lang];
  const doc = new PDFDocument({ size: 'A4', margin: M, bufferPages: true, lang: loc, info: { Title: S.title + ' - ' + data.name, Author: data.name, Creator: 'CAMO' } });
  const chunks = [];
  const done = new Promise((res, rej) => { doc.on('data', (c) => chunks.push(c)); doc.on('end', () => res(Buffer.concat(chunks))); doc.on('error', rej); });
  doc.registerFont('r', FONT('Regular')); doc.registerFont('m', FONT('Medium')); doc.registerFont('b', FONT('SemiBold'));
  doc.font('r');
  const glyphs = doc._font.font;

  // ── text helpers ──
  const t = (k, v) => S[k].replace(/\{(\w+)\}/g, (_, x) => (v && v[x] != null ? v[x] : ''));
  // Emoji and scripts the font lacks would print as empty boxes: left out.
  const clean = (s, fallback) => {
    const out = Array.from(String(s == null ? '' : s).normalize('NFC').replace(/[   \s]+/g, ' ')).filter((c) => glyphs.hasGlyphForCodePoint(c.codePointAt(0))).join('').replace(/ +/g, ' ').trim();
    return out || fallback || '-';
  };
  const day = (s, o) => new Date(s + 'T00:00:00Z').toLocaleDateString(loc, Object.assign({ timeZone: 'UTC', day: 'numeric', month: 'short', year: 'numeric' }, o));
  const range = (p) => clean((p.since.slice(0, 4) === p.until.slice(0, 4) ? day(p.since, { year: undefined }) : day(p.since)) + ' – ' + day(p.until));
  const nf = (v, o) => clean(new Intl.NumberFormat(loc, o).format(v));
  const money = (v, cur, whole) => {
    if (v == null) return '–';
    const o = cur ? { style: 'currency', currency: cur, currencyDisplay: 'narrowSymbol' } : { minimumFractionDigits: 2, maximumFractionDigits: 2 };
    if (whole && Math.abs(v) >= 1000) { o.minimumFractionDigits = 0; o.maximumFractionDigits = 0; }
    try { return nf(v, o); } catch (_) { return cur + ' ' + nf(v, { maximumFractionDigits: 2 }); }
  };
  const int = (v) => (v == null ? '–' : nf(v, { maximumFractionDigits: Math.abs(v) < 1000 ? 1 : 0 }));
  const pct = (v) => (v == null ? '–' : nf(v / 100, { style: 'percent', minimumFractionDigits: 2, maximumFractionDigits: 2 }));
  const ratio = (v) => (v == null ? '–' : nf(v, { minimumFractionDigits: 2, maximumFractionDigits: 2 }));
  const fit = (s, w) => { if (doc.widthOfString(s) <= w) return s; let x = s; while (x.length > 1 && doc.widthOfString(x + '…') > w) x = x.slice(0, -1); return x.trim() + '…'; };
  const put = (s, x, y, w, o) => {
    o = o || {}; doc.font(o.f || 'r').fontSize(o.s || 9.5).fillColor(o.c || C.ink);
    const str = o.fit === false ? s : fit(s, w);
    doc.text(str, o.a === 'right' ? x + w - doc.widthOfString(str) : x, y, { lineBreak: false, features: PLAIN });
  };
  let y = M;
  const room = (h) => { if (y + h <= BOTTOM) return false; doc.addPage(); y = M; return true; };
  const heading = (s, need) => { room(22 + need); put(s, M, y, CW, { f: 'b', s: 12.5 }); y += 22; };
  const para = (s, o) => {
    o = o || {}; const size = () => doc.font('r').fontSize(o.s || 9.5);
    size(); const h = doc.heightOfString(s, { width: CW, lineGap: 2.5 }); room(h);
    size().fillColor(o.c || C.ink).text(s, M, y, { width: CW, lineGap: 2.5, features: PLAIN }); y += h + (o.after == null ? 6 : o.after);
  };

  // ── title ──
  const prevText = range(data.period.prev), today = new Date().toISOString().slice(0, 10);
  put(S.title, M, y, CW, { f: 'm', s: 10, c: C.purple }); y += 18;
  put(clean(data.name, 'Workspace'), M, y, CW, { f: 'b', s: 25 }); y += 36;
  put(range(data.period), M, y, CW * 0.6, { f: 'm', s: 11.5 });
  put(t('made', { d: clean(day(today)) }), M + CW * 0.6, y + 1, CW * 0.4, { s: 9, c: C.sub, a: 'right' }); y += 17;
  if (data.groups.some((g) => g.prev)) { put(t('compared', { p: prevText }), M, y, CW, { s: 9, c: C.sub }); y += 14; }
  y += 8; doc.moveTo(M, y).lineTo(M + CW, y).lineWidth(1).strokeColor(C.line).stroke(); y += 18;

  // Key figures, 4 × 2. good: 1 = higher is better, -1 = lower is better, 0 = neutral.
  function tiles(k, q, cur) {
    const was = q || {};
    const list = [
      ['spend', money(k.spend, cur, true), k.spend, was.spend, 0], ['value', k.value == null ? null : money(k.value, cur, true), k.value, was.value, 1],
      ['roas', k.roas == null ? null : ratio(k.roas), k.roas, was.roas, 1], ['left', k.left == null ? null : money(k.left, cur, true), k.left, was.left, 1],
      ['conv', int(k.conversions), k.conversions, was.conversions, 1], ['cpa', money(k.cpa, cur), k.cpa, was.cpa, -1],
      ['ctr', pct(k.ctr), k.ctr, was.ctr, 1], ['cpc', money(k.cpc, cur), k.cpc, was.cpc, -1],
    ];
    const gap = 8, tw = (CW - 3 * gap) / 4, th = 64;
    room(2 * th + gap);
    list.forEach(([key, text, now, before, good], i) => {
      const tx = M + (i % 4) * (tw + gap), ty = y + Math.floor(i / 4) * (th + gap);
      doc.roundedRect(tx, ty, tw, th, 8).fill(C.soft);
      put(S[key], tx + 10, ty + 10, tw - 20, { s: 8.5, c: C.sub });
      const big = text == null ? S.nm : text; let size = text == null ? 11 : 16;
      doc.font('b').fontSize(size); while (size > 9 && doc.widthOfString(big) > tw - 20) { size -= 0.5; doc.fontSize(size); }
      put(big, tx + 10, ty + 24 + (16 - size) / 2, tw - 20, { f: 'b', s: size, c: text == null ? C.sub : C.ink });
      if (now == null || !(before > 0)) return; // no honest percentage from zero, unknown or a negative figure
      const d = Math.round((now - before) / before * 100), ay = ty + 47;
      const col = !good || !d ? C.sub : (d > 0) === (good > 0) ? C.good : C.bad;
      if (d > 0) doc.polygon([tx + 10, ay + 8], [tx + 16, ay + 8], [tx + 13, ay + 3]).fill(col);
      if (d < 0) doc.polygon([tx + 10, ay + 3], [tx + 16, ay + 3], [tx + 13, ay + 8]).fill(col);
      put((d > 0 ? '+' : '') + nf(d / 100, { style: 'percent' }), tx + (d ? 20 : 10), ay, tw - 30, { f: 'm', s: 8.5, c: col });
    });
    y += 2 * th + gap + 22;
  }

  // Spend per day: one series, one colour, one axis.
  function chart(daily, cur) {
    const max = Math.max(...daily.map((d) => d.spend));
    if (!(max > 0)) return;
    heading(S.day, 130);
    const p10 = Math.pow(10, Math.floor(Math.log10(max / 3)));
    const step = [1, 2, 2.5, 5, 10].map((m) => m * p10).find((s) => max / s <= 4) || 10 * p10;
    const n = Math.ceil(max / step - 1e-9), top = n * step, dec = step % 1 ? 2 : 0;
    const tick = (v) => { const o = { minimumFractionDigits: dec, maximumFractionDigits: dec }; try { return nf(v, cur ? Object.assign({ style: 'currency', currency: cur, currencyDisplay: 'narrowSymbol' }, o) : o); } catch (_) { return nf(v, o); } };
    doc.font('r').fontSize(8);
    const lw = Math.max(...Array.from({ length: n + 1 }, (_, i) => doc.widthOfString(tick(i * step))));
    const x0 = M + lw + 8, cw = M + CW - x0, ch = 92, base = y + ch + 4;
    for (let i = 0; i <= n; i++) {
      const ly = base - i / n * ch;
      doc.moveTo(x0, ly).lineTo(x0 + cw, ly).lineWidth(i ? 0.5 : 0.8).strokeColor(i ? C.line : C.axis).stroke();
      put(tick(i * step), M, ly - 5, lw, { s: 8, c: C.sub, a: 'right', fit: false });
    }
    const slot = cw / daily.length, bw = Math.min(22, slot - Math.min(2, slot * 0.25));
    daily.forEach((d, i) => {
      const h = d.spend / top * ch; if (h <= 0) return;
      const bx = x0 + i * slot + (slot - bw) / 2, r = Math.min(4, bw / 2, h), e = bx + bw;
      doc.path(`M${bx},${base} L${bx},${base - h + r} Q${bx},${base - h} ${bx + r},${base - h} L${e - r},${base - h} Q${e},${base - h} ${e},${base - h + r} L${e},${base} Z`).fill(C.purple);
    });
    const marks = daily.length <= 8 ? daily.map((_, i) => i) : [0, 0.25, 0.5, 0.75, 1].map((f) => Math.round(f * (daily.length - 1)));
    marks.forEach((i) => {
      const s = clean(day(daily[i].date, { year: undefined })); doc.font('r').fontSize(8); const w = doc.widthOfString(s);
      put(s, Math.min(M + CW - w, Math.max(x0, x0 + (i + 0.5) * slot - w / 2)), base + 5, w, { s: 8, c: C.sub, fit: false });
    });
    y = base + 34;
  }

  // Tables: r = figures, or { onlySpend } for the remainder row.
  function table(title, first, cur, rows) {
    const cols = [['spend', 66, (r) => money(r.spend, cur, true)], ['clicks', 46, (r) => int(r.clicks)], ['ctr', 46, (r) => pct(r.ctr)], ['conv', 66, (r) => int(r.conversions)], ['cpa', 92, (r) => money(r.cpa, cur)], ['roas', 42, (r) => ratio(r.roas)]];
    const nameW = CW - cols.reduce((s, c) => s + c[1], 0);
    const each = (fn) => { let x = M + nameW; cols.forEach((c) => { fn(c, x); x += c[1]; }); };
    const head = () => {
      put(S[first], M, y, nameW - 10, { f: 'm', s: 8.5, c: C.sub });
      each((c, x) => put(S[c[0]], x, y, c[1], { f: 'm', s: 8.5, c: C.sub, a: 'right' }));
      y += 15; doc.moveTo(M, y).lineTo(M + CW, y).lineWidth(0.8).strokeColor(C.axis).stroke(); y += 7;
    };
    heading(title, 66); head(); // never a table head without its first row
    rows.forEach(([name, small, r, bold]) => {
      // Campaign names get two lines when they need them.
      const w = nameW - 12; doc.font(bold ? 'b' : 'm').fontSize(9.5);
      const two = doc.widthOfString(name) > w, h = (small ? 29 : 21) + (two ? 12 : 0);
      if (room(h)) head();
      if (two) {
        const words = name.split(' '); let a = words.shift(); doc.font('m').fontSize(9.5);
        while (words.length && doc.widthOfString(a + ' ' + words[0]) <= w) a += ' ' + words.shift();
        put(a, M, y, w, { f: bold ? 'b' : 'm' }); if (words.length) put(words.join(' '), M, y + 12, w, { f: bold ? 'b' : 'm' });
      } else put(name, M, y, w, { f: bold ? 'b' : 'm' });
      if (small) put(small, M, y + (two ? 24 : 12), w, { s: 8, c: C.sub });
      each((c, x) => { if (r.onlySpend == null) put(c[2](r), x, y, c[1], { f: bold ? 'b' : 'r', a: 'right' }); else if (c[0] === 'spend') put(money(r.onlySpend, cur, true), x, y, c[1], { a: 'right' }); });
      y += h - 5; doc.moveTo(M, y).lineTo(M + CW, y).lineWidth(0.5).strokeColor(C.line).stroke(); y += 6;
    });
    y += 14;
  }

  // ── one block per currency ──
  data.groups.forEach((g, i) => {
    const cur = g.currency, k = g.total, idle = k.spend === 0 && k.impressions === 0;
    if (i) { doc.addPage(); y = M; }
    if (data.groups.length > 1) { put(t('amounts', { c: cur || S.noCur }), M, y, CW, { f: 'b', s: 12.5 }); y += 22; }
    const says = idle ? [S.none] : [t('s1', { spend: money(k.spend, cur) }), k.conversions > 0 ? t('s2', { clicks: int(k.clicks), conv: int(k.conversions), cpa: money(k.cpa, cur) }) : t('s2b', { clicks: int(k.clicks) })];
    if (!idle && k.value != null) says.push(t('s3', { value: money(k.value, cur), roas: ratio(k.roas) }));
    para(says.join(' '), { s: 11.5, after: 14 });
    tiles(k, g.prev, cur);
    if (g.daily && g.daily.length > 1) chart(g.daily, cur);
    table(S.accounts, 'acc', cur, g.accounts.map((a) => [LABEL[a.platform], clean(a.name), a]).concat(g.accounts.length > 1 ? [[S.total, null, k, true]] : []));
    if (g.campaigns.length) table(S.campaigns, 'camp', cur, g.campaigns.map((c) => [clean(c.name, S.camp), LABEL[c.platform], c]).concat(g.rest ? [[S.rest, null, { onlySpend: g.rest }]] : []));
  });

  // ── notes ──
  const lbl = (a) => LABEL[a.platform] + ' (' + clean(a.name) + ')';
  const names = (l) => Array.from(new Set(l.map((a) => LABEL[a.platform]))).join(', ');
  const notes = [];
  data.groups.forEach((g) => {
    const noValue = g.accounts.filter((a) => !a.reportsValue && a.spend > 0), noConv = g.accounts.filter((a) => !a.reportsConversions && a.spend > 0);
    if (g.total.value != null && noValue.length) notes.push(t('nValue', { p: names(noValue) }));
    if (g.total.value == null && g.total.spend > 0) notes.push(S.nNoValue);
    if (noConv.length) notes.push(t('nConv', { p: names(noConv) }));
    g.accounts.forEach((a) => { if (a.from) notes.push(t('nFrom', { a: lbl(a), d: clean(day(a.from)) })); });
  });
  if (data.missing.length) { heading(S.miss, 30); data.missing.forEach((a) => para(t(a.status === 'reconnect' ? 'missRe' : 'missFail', { a: lbl(a) }))); y += 10; }
  if (data.groups.some((g) => g.total.value != null)) notes.push(S.n1, S.n2);
  notes.push(S.n3);
  if (data.groups.some((g) => g.prev)) notes.push(t('n4', { p: prevText }));
  heading(S.how, 60);
  Array.from(new Set(notes)).forEach((s) => para(s, { s: 9, c: C.sub, after: 5 }));

  // ── footer on every page ──
  const pages = doc.bufferedPageRange().count;
  for (let i = 0; i < pages; i++) {
    doc.switchToPage(i); doc.page.margins.bottom = 0;
    put(S.by + ' · joincamo.com', M, H - 36, CW / 2, { s: 8, c: C.sub });
    put(t('page', { n: i + 1, t: pages }), M + CW / 2, H - 36, CW / 2, { s: 8, c: C.sub, a: 'right' });
  }
  doc.end();
  return done;
}

module.exports = { render, LANGS };
