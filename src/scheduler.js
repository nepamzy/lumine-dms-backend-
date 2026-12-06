// In-process "clock" for the API. Runs the recurring jobs from inside the server
// so they don't depend on an outside scheduler:
//   - daily batch      : once per UTC day (00:00 UTC = 1am Nigeria), with catch-up on boot
//   - monthly sweep    : on the 1st of each UTC month (from 00:05 UTC)
//   - keep-alive ping  : hits our own public /health every 10 min so Render's free
//                        plan does not put the server to sleep while it is running
// (Payment reconciliation already has its own interval in server.js.)
//
// All jobs are idempotent (the daily batch is guarded by auto_batch_runs; the sweep
// only touches rows that are still eligible), so a double run is harmless. The GitHub
// "Scheduled jobs" workflow can stay as a backup for the same reason.
// Set SCHEDULER_DISABLED=true to turn the clock off.

const TICK_MS = 60 * 1000;
const PING_MS = 10 * 60 * 1000;
const RETRY_AFTER_FAIL_MS = 5 * 60 * 1000;

const state = {
  lastDailyKey: null,
  lastMonthlyKey: null,
  lastAttempt: { daily: 0, monthly: 0 },
  busy: { daily: false, monthly: false },
};

async function runJob(name, fn) {
  if (state.busy[name]) return false;
  state.busy[name] = true;
  state.lastAttempt[name] = Date.now();
  try {
    const result = await fn();
    console.log(`[scheduler] ${name} done:`, JSON.stringify(result));
    return true;
  } catch (err) {
    console.error(`[scheduler] ${name} failed:`, err.message);
    return false;
  } finally {
    state.busy[name] = false;
  }
}

function canRetry(name) {
  return Date.now() - state.lastAttempt[name] >= RETRY_AFTER_FAIL_MS;
}

async function tick(now = new Date(), jobs = {}) {
  const runDaily = jobs.runDailyBatchCreation || (() => require("./modules/products/product.service").runDailyBatchCreation());
  const runMonthly = jobs.runMonthlyTargetSweep || (() => require("./modules/orders/order.service").runMonthlyTargetSweep());

  const dayKey = now.toISOString().slice(0, 10);
  if (state.lastDailyKey !== dayKey && canRetry("daily")) {
    if (await runJob("daily", runDaily)) state.lastDailyKey = dayKey;
  }

  const monthKey = dayKey.slice(0, 7);
  const afterWindow = now.getUTCHours() > 0 || now.getUTCMinutes() >= 5;
  if (now.getUTCDate() === 1 && afterWindow && state.lastMonthlyKey !== monthKey && canRetry("monthly")) {
    if (await runJob("monthly", runMonthly)) state.lastMonthlyKey = monthKey;
  }
}

async function pingSelf() {
  // RENDER_EXTERNAL_URL is set automatically by Render; SELF_PING_URL overrides it.
  const base = process.env.SELF_PING_URL || process.env.RENDER_EXTERNAL_URL;
  if (!base) return;
  try {
    const res = await fetch(`${base.replace(/\/$/, "")}/health`);
    if (!res.ok) console.error("[scheduler] keep-alive ping got status", res.status);
  } catch (err) {
    console.error("[scheduler] keep-alive ping failed:", err.message);
  }
}

function startScheduler() {
  if (process.env.SCHEDULER_DISABLED === "true") {
    console.log("[scheduler] disabled via SCHEDULER_DISABLED");
    return;
  }
  setTimeout(() => tick(), 20 * 1000); // catch-up shortly after boot
  setInterval(() => tick(), TICK_MS);
  setInterval(pingSelf, PING_MS);
  console.log("[scheduler] started (daily batch, monthly sweep, keep-alive ping)");
}

module.exports = { startScheduler, tick, pingSelf, _state: state };
