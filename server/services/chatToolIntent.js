'use strict';
// Reading the assistant's reply for a tool call (tester report Dec 2026:
// "the chat edit replied with raw code ('tool: generate_new_creative') and
// the image never changed").
//
// The model is told to answer with ONLY {"tool": ..., "params": ...}, but it
// often writes a sentence first ("Got it — I'll generate a fresh creative.")
// and then the JSON, sometimes inside a code fence. The old parser only
// accepted a reply that started with "{", so such a reply was shown to the
// user as text — JSON included — and the tool never ran.
//
// parse(raw) finds a tool call anywhere in the reply and returns it with the
// text around it (preface). sanitizeReply() makes sure no tool JSON or
// internal tool name ever reaches the user in a plain reply.

// Every balanced {...} block in the text, outermost first, in order.
function _jsonBlocks(text) {
  const out = [];
  for (let i = 0; i < text.length; i++) {
    if (text[i] !== '{') continue;
    let depth = 0, inStr = false, esc = false;
    for (let j = i; j < text.length; j++) {
      const c = text[j];
      if (inStr) {
        if (esc) esc = false;
        else if (c === '\\') esc = true;
        else if (c === '"') inStr = false;
        continue;
      }
      if (c === '"') inStr = true;
      else if (c === '{') depth++;
      else if (c === '}') { depth--; if (depth === 0) { out.push({ start: i, end: j + 1, text: text.slice(i, j + 1) }); i = j; break; } }
    }
  }
  return out;
}

function _strip(text, block) {
  const before = text.slice(0, block.start).replace(/```(?:json)?\s*$/i, '');
  const after = text.slice(block.end).replace(/^\s*```/, '');
  return (before + ' ' + after).replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
}

// Returns { tool, params, preface } or null when the reply holds no tool call.
function parse(raw) {
  const text = String(raw || '');
  for (const b of _jsonBlocks(text)) {
    try {
      const obj = JSON.parse(b.text);
      if (obj && typeof obj.tool === 'string' && /^[a-z][a-z0-9_]{1,60}$/.test(obj.tool)) {
        return { tool: obj.tool, params: obj.params && typeof obj.params === 'object' ? obj.params : {}, preface: _strip(text, b) };
      }
    } catch (_) { /* not JSON */ }
  }
  return null;
}

// Removes tool-call JSON and internal tool names from a reply shown to the
// user. toolNames: the registered tool names. Returns '' when nothing
// readable is left.
function sanitizeReply(raw, toolNames) {
  let text = String(raw || '');
  for (const b of _jsonBlocks(text).reverse()) {
    try {
      const obj = JSON.parse(b.text);
      if (obj && (typeof obj.tool === 'string' || obj.params !== undefined)) text = _strip(text, b);
    } catch (_) { /* leave non-JSON braces alone */ }
  }
  text = text.replace(/```(?:json)?\s*```/gi, '');
  for (const n of toolNames || []) {
    if (!n || n.length < 4) continue;
    text = text.replace(new RegExp('`?\\b' + n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\b`?', 'g'), 'that action');
  }
  return text.replace(/[ \t]{2,}/g, ' ').replace(/ +([.,!?])/g, '$1').replace(/\n{3,}/g, '\n\n').trim();
}

module.exports = { parse, sanitizeReply };
