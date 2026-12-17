const asyncHandler = require("../../utils/asyncHandler");
const ApiError = require("../../utils/ApiError");
const orderService = require("./order.service");

const createHandler = asyncHandler(async (req, res) => {
  const { items, customerId, buyerId } = req.body;
  // Sales reps / true distributors place orders on behalf of a customer
  // (customerId in body, checked against their own assignment in
  // order.service.js). Admin can place an order on behalf of ANY buyer —
  // most commonly a true distributor's own restock order — via buyerId;
  // order.service.js only honors that when the placer's role is admin.
  // Everyone else just buys as req.user.
  let resolvedBuyerId = req.user.id;
  if (req.user.role === "distributor" && customerId) {
    resolvedBuyerId = customerId;
  } else if (req.user.role === "admin" && buyerId) {
    resolvedBuyerId = buyerId;
  }
  const placedByUserId = resolvedBuyerId !== req.user.id ? req.user.id : undefined;
  const order = await orderService.createOrder(resolvedBuyerId, items, { placedByUserId });
  res.status(201).json({ success: true, data: order });
});

const listHandler = asyncHandler(async (req, res) => {
  const orders = await orderService.listOrders(req.user, { status: req.query.status });
  res.json({ success: true, data: orders });
});

const getOneHandler = asyncHandler(async (req, res) => {
  const order = await orderService.getOrderById(req.params.id);
  // ownership is enforced for mutations; reads are scoped via listOrders in the UI,
  // but double-check here for direct-link access
  if (req.user.role === "customer" && order.customer_id !== req.user.id) {
    throw new ApiError(403, "You don't have access to this order");
  }
  res.json({ success: true, data: order });
});

const cancelHandler = asyncHandler(async (req, res) => {
  const order = await orderService.cancelOrder(req.params.id, req.user);
  res.json({ success: true, message: "Order cancelled", data: order });
});

const editItemsHandler = asyncHandler(async (req, res) => {
  const { items } = req.body;
  const order = await orderService.editOrderItems(req.params.id, items, req.user);
  res.json({ success: true, data: order });
});

const shortfallHandler = asyncHandler(async (req, res) => {
  const { items, note } = req.body;
  const result = await orderService.recordOrderShortfall(req.params.id, items, req.user, note);
  res.json({ success: true, data: result });
});

const deleteHandler = asyncHandler(async (req, res) => {
  const result = await orderService.deleteOrder(req.params.id, req.user);
  res.json({ success: true, message: "Order removed", data: result });
});

const restoreHandler = asyncHandler(async (req, res) => {
  const result = await orderService.restoreOrder(req.params.id, req.user);
  res.json({ success: true, message: "Order restored", data: result });
});

const listDeletedHandler = asyncHandler(async (req, res) => {
  const orders = await orderService.listDeletedOrders();
  res.json({ success: true, data: orders });
});

const updateStatusHandler = asyncHandler(async (req, res) => {
  const { status } = req.body;
  if (!status) throw new ApiError(400, "status is required");
  const order = await orderService.updateStatus(req.params.id, status, req.user);
  res.json({ success: true, data: order });
});

const assignDistributorHandler = asyncHandler(async (req, res) => {
  const { distributorId } = req.body;
  if (!distributorId) throw new ApiError(400, "distributorId is required");
  const order = await orderService.assignDistributor(req.params.id, distributorId);
  res.json({ success: true, data: order });
});

const logPaymentHandler = asyncHandler(async (req, res) => {
  const { amount, note, percentOfTotal } = req.body;
  if (!amount && !percentOfTotal) throw new ApiError(400, "amount or percentOfTotal is required");
  const order = await orderService.logPayment(req.params.id, amount ? Number(amount) : undefined, req.user, note, {
    percentOfTotal: percentOfTotal ? Number(percentOfTotal) : undefined,
  });
  res.json({ success: true, data: order });
});

const reversePaymentHandler = asyncHandler(async (req, res) => {
  const { reason, notifyBuyer } = req.body || {};
  const order = await orderService.reversePayment(req.params.id, req.params.paymentId, req.user, reason, {
    notifyBuyer: notifyBuyer !== false,
  });
  res.json({ success: true, data: order });
});

const confirmTransportHandler = asyncHandler(async (req, res) => {
  const order = await orderService.confirmTransport(req.params.id, req.user);
  res.json({ success: true, data: order });
});

const confirmReceivedHandler = asyncHandler(async (req, res) => {
  const order = await orderService.confirmReceived(req.params.id, req.user, { as: req.body.as });
  res.json({ success: true, data: order });
});

const listExpiringHandler = asyncHandler(async (req, res) => {
  const orders = await orderService.listExpiringOrders(req.user);
  res.json({ success: true, data: orders });
});

const runMonthlyTargetSweepHandler = asyncHandler(async (req, res) => {
  const result = await orderService.runMonthlyTargetSweep();
  res.json({ success: true, data: result });
});

module.exports = {
  createHandler,
  listHandler,
  getOneHandler,
  cancelHandler,
  editItemsHandler,
  shortfallHandler,
  deleteHandler,
  restoreHandler,
  listDeletedHandler,
  updateStatusHandler,
  assignDistributorHandler,
  logPaymentHandler,
  reversePaymentHandler,
  confirmTransportHandler,
  confirmReceivedHandler,
  listExpiringHandler,
  runMonthlyTargetSweepHandler,
};
