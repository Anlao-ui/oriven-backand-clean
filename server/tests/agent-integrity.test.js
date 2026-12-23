// ════════════════════════════════════════════════════════════════
// Assistant integrity (services/agents.js), without a database: every
// account has CAMO, so the lookup reads and writes nothing — a database
// that fails or holds an old choice changes nothing.
//
//   A. resolveAgent: CAMO, assigned, no database access (even when it fails)
//   B. assignAgent/chooseAgent: an old id or camo is accepted as CAMO and
//      nothing is written; an unknown id is refused
//
// RUN: node tests/agent-integrity.test.js   (from oriven-backend/server)
// ════════════════════════════════════════════════════════════════
const path = require('path');
const agents = require(path.join(__dirname, '..', 'services', 'agents'));

let pass = 0, fail = 0;
function check(name, ok, info) { if (ok) pass++; else { fail++; console.log('FAIL — ' + name + (info !== undefined ? ' | ' + JSON.stringify(info) : '')); } }

// A database that records every access and fails every call.
function trapDb() {
  const touched = [];
  return { touched, from(t) { touched.push(t); throw Object.assign(new Error('fetch failed'), { code: 'ECONNRESET' }); } };
}
const A = '00000000-0000-0000-0000-00000000000a';

(async () => {
  {
    const db = trapDb();
    const r = await agents.resolveAgent(db, A);
    check('A1 CAMO, assigned', r.id === 'camo' && r.assigned === true, r);
    check('A2 …without touching the database (a failing database can’t change the answer)', db.touched.length === 0, db.touched);
    const r2 = await agents.resolveAgent(trapDb(), null);
    check('A3 no user → CAMO too', r2.id === 'camo');
  }
  {
    const db = trapDb();
    for (const id of ['scout', 'vector', 'nova', 'momentum', 'metric', 'flux', 'camo']) {
      const got = await agents.chooseAgent(db, A, id);
      const got2 = await agents.assignAgent(db, A, id);
      check('B1 ' + id + ' is accepted as CAMO', got === 'camo' && got2 === 'camo');
    }
    check('B2 …and nothing is written', db.touched.length === 0, db.touched);
    let e = null; try { await agents.assignAgent(db, A, 'skynet'); } catch (x) { e = x; }
    check('B3 an unknown id → 400 INVALID_AGENT', e && e.code === 'INVALID_AGENT' && e.status === 400);
  }
  console.log(`agent-integrity: ${pass + fail} checks run, ${pass} passed, ${fail} failed.`);
  process.exit(fail ? 1 : 0);
})();
