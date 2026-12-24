const asyncHandler = require("../../utils/asyncHandler");
const customerService = require("./customer.service");
const authService = require("../auth/auth.service");

const listHandler = asyncHandler(async (req, res) => {
  const customers = await customerService.listCustomers({ distributorId: req.query.distributorId });
  res.json({ success: true, data: customers });
});

// Admin reassigns which distributor a customer is currently linked to.
// Body: { distributorId: "<uuid>" | null }
const reassignDistributorHandler = asyncHandler(async (req, res) => {
  const customer = await customerService.reassignDistributor(req.params.id, req.body.distributorId);
  res.json({ success: true, data: customer });
});

const historyHandler = asyncHandler(async (req, res) => {
  const [history, passwordCodeUntil] = await Promise.all([
    customerService.getCustomerHistory(req.params.id),
    authService.passwordCodeUntil(req.params.id),
  ]);
  res.json({ success: true, data: { ...history, passwordCodeUntil } });
});

const removeHandler = asyncHandler(async (req, res) => {
  await customerService.removeCustomer(req.params.id);
  res.json({ success: true, message: "Removed" });
});

// Answers with { code, expiresAt }. This is the only time the code can be seen.
const passwordCodeHandler = asyncHandler(async (req, res) => {
  const made = await authService.makePasswordCode(req.params.id, req.user.id);
  res.status(201).json({ success: true, data: made });
});

module.exports = { listHandler, reassignDistributorHandler, historyHandler, removeHandler, passwordCodeHandler };
