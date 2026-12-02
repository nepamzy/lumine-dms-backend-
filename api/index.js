// Vercel serverless entry: lets the same Express app run on Vercel
// (vercel.json sends every request here). The long-running server.js is NOT
// used on Vercel — no app.listen, no in-process timers. The payment
// reconciliation safety net is instead triggered on a schedule through
// POST /api/payments/reconcile (see .github/workflows/scheduled-jobs.yml).
require("../src/instrument");
module.exports = require("../src/app");
