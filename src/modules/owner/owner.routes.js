const express = require("express");
const { authenticate, authorize } = require("../../middleware/auth.middleware");
const asyncHandler = require("../../utils/asyncHandler");
const svc = require("./owner.service");

const router = express.Router();
router.use(authenticate, authorize("admin"), svc.requireOwner);

router.get("/revenue-share", asyncHandler(async (req, res) => {
  res.json({ success: true, data: await svc.getStatus() });
}));
router.get("/revenue-share/banks", asyncHandler(async (req, res) => {
  res.json({ success: true, data: await svc.listBanks() });
}));
router.post("/revenue-share/resolve", asyncHandler(async (req, res) => {
  res.json({ success: true, data: await svc.resolveAccount(req.body || {}) });
}));
router.put("/revenue-share/account", asyncHandler(async (req, res) => {
  res.json({ success: true, data: await svc.saveAccount(req.body || {}) });
}));

module.exports = router;
