'use strict';
// GET /api/report.pdf — the advertising report of the request's workspace
// (X-Workspace-Id, checked by the workspace middleware) as a PDF download.
//   ?period=last_month|this_month|last_7|last_30|last_90   &lang=en|nl|de|fr|es|pt
// Accounts that couldn't be read are named in the PDF and counted in
// X-Report-Missing. No readable account → an error, never an empty report.
// Read-only; figures: services/workspaceReport.js, layout: workspaceReportPdf.js.
const createReport = require('../services/workspaceReport');
const pdf = require('../services/workspaceReportPdf');

module.exports = function workspaceReportRoutes(app, D) {
  const report = createReport(D);
  app.get('/api/report.pdf', D.requireSubIfAuthed, async (req, res) => {
    res.set('Cache-Control', 'no-store');
    const ws = req.user && req.user._ws;
    if (!ws) return res.status(401).json({ error: 'Authentication required' });
    const key = String(req.query.period || 'last_month');
    if (!createReport.PERIODS.includes(key)) return res.status(400).json({ error: 'Choose a period.', code: 'BAD_PERIOD' });
    const p = createReport.period(key);
    if (!p) return res.status(400).json({ error: 'This month has no full day yet. Choose last month.', code: 'NO_FULL_DAY' });
    const lang = pdf.LANGS.includes(req.query.lang) ? req.query.lang : 'en';
    try {
      const mine = (await D.workspaces.list(req.user.id)).find((w) => w.id === ws.id);
      const accounts = await report.collect(req.user, ws.id, p);
      if (!accounts.length) return res.status(422).json({ error: 'This workspace has no ad account yet. Connect one in Ad Platforms first.', code: 'NO_AD_ACCOUNTS' });
      const data = createReport.build(accounts, p);
      if (!data.groups.length) {
        const re = data.missing.every((m) => m.status === 'reconnect');
        return res.status(re ? 409 : 502).json({ error: re ? 'The ad accounts in this workspace need to be reconnected in Ad Platforms first.' : 'The ad platforms didn’t return figures right now. Try again in a moment.', code: re ? 'RECONNECT_REQUIRED' : 'PLATFORM_UNAVAILABLE' });
      }
      const name = (mine && mine.name) || 'Workspace';
      const buf = await pdf.render(Object.assign(data, { name, lang }));
      const file = (name.normalize('NFKD').replace(/[^\w\s-]/g, '').trim().replace(/\s+/g, '-').slice(0, 60) || 'workspace') + '-ad-report-' + p.since + '-' + p.until + '.pdf';
      res.set({ 'Content-Type': 'application/pdf', 'Content-Disposition': 'attachment; filename="' + file + '"', 'X-Report-Missing': String(data.missing.length), 'Access-Control-Expose-Headers': 'Content-Disposition, X-Report-Missing' });
      res.send(buf);
    } catch (err) {
      console.error('[report.pdf]', err && (err.code || err.message));
      res.status(500).json({ error: 'The report couldn’t be made. Please try again.', code: 'REPORT_FAILED' });
    }
  });
};
