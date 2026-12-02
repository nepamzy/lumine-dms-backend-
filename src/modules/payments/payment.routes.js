const express = require("express");
const router = express.Router();
const { authenticate, authorize, authenticateAdminOrCron } = require("../../middleware/auth.middleware");
const { initializeHandler, verifyHandler, reconcileHandler } = require("./payment.controller");

router.post("/initialize", authenticate, authorize("customer", "distributor"), initializeHandler);
router.get("/verify/:reference", authenticate, verifyHandler);
// Admin session OR the scheduler's X-Cron-Secret (used on hosts with no
// long-running process, where the in-process timer in server.js can't run).
router.post("/reconcile", authenticateAdminOrCron, reconcileHandler);

// Note: POST /webhook is intentionally NOT here — it's mounted directly in
// app.js with express.raw() before the global JSON parser, since Paystack's
// signature verification requires the exact raw request bytes.

module.exports = router;
