const express = require("express");
const router = express.Router();
const { authenticate, authorize, authenticateAdminOrCron } = require("../../middleware/auth.middleware");
const {
  initializeHandler,
  verifyHandler,
  reconcileHandler,
  transferInfoHandler,
  submitTransferHandler,
  pendingTransfersHandler,
  approveTransferHandler,
  rejectTransferHandler,
} = require("./payment.controller");

router.post("/initialize", authenticate, authorize("customer", "distributor"), initializeHandler);
router.get("/verify/:reference", authenticate, verifyHandler);

// Manual bank-transfer flow (see config/manualTransfer.js)
router.get("/transfer-info", authenticate, transferInfoHandler);
router.post("/transfers/:id/submit", authenticate, authorize("customer", "distributor"), submitTransferHandler);
router.get("/transfers/pending", authenticate, authorize("admin"), pendingTransfersHandler);
router.post("/transfers/:id/approve", authenticate, authorize("admin"), approveTransferHandler);
router.post("/transfers/:id/reject", authenticate, authorize("admin"), rejectTransferHandler);
// Admin session OR the scheduler's X-Cron-Secret (used on hosts with no
// long-running process, where the in-process timer in server.js can't run).
router.post("/reconcile", authenticateAdminOrCron, reconcileHandler);

// Note: POST /webhook is intentionally NOT here — it's mounted directly in
// app.js with express.raw() before the global JSON parser, since Paystack's
// signature verification requires the exact raw request bytes.

module.exports = router;
