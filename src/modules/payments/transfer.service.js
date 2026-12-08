const db = require("../../config/db");
const ApiError = require("../../utils/ApiError");
const { getOrderById, validatePaymentAmount, markPaidInFull } = require("../orders/order.service");
const notifications = require("../notifications/notification.service");
const { getBankDetails } = require("../../config/manualTransfer");
const ownerShare = require("../owner/owner.service");

// ---------------------------------------------------------------------------
// Manual bank-transfer payments (see config/manualTransfer.js).
//
// Lifecycle of an order_payments row with payment_method = 'manual_transfer':
//   1. buyer taps Pay      -> row created: status 'pending', submitted_at NULL,
//                             unique transfer_reference (e.g. CHR-COS-156)
//   2. buyer transfers, then presses "I've paid"
//                          -> submitted_at set, admins emailed
//   3. admin approves      -> 'successful' (counts toward the order)
//      admin rejects       -> 'failed' (buyer told why)
// Nothing here ever talks to Paystack.
// ---------------------------------------------------------------------------

const ROLE_CODES = { customer: "COS", distributor: "DIS", sales_rep: "REP" };
const ROLE_LABELS = { customer: "Customer", distributor: "Distributor", sales_rep: "Sales Rep" };

async function getBuyerIdentity(userId) {
  const r = await db.query(
    `SELECT u.id, u.full_name, u.role, d.distributor_type
     FROM users u LEFT JOIN distributors d ON d.user_id = u.id
     WHERE u.id = $1`,
    [userId]
  );
  const u = r.rows[0];
  if (!u) throw new ApiError(404, "User not found");
  const kind = u.role === "customer" ? "customer" : u.distributor_type === "distributor" ? "distributor" : "sales_rep";
  return { id: u.id, fullName: u.full_name, kind, roleCode: ROLE_CODES[kind], roleLabel: ROLE_LABELS[kind] };
}

// First three letters of the person's first name, upper-case, padded with X
// ("Christiana" -> CHR, "Li" -> LIX).
function namePrefix(fullName) {
  const first = String(fullName || "").trim().split(/\s+/)[0] || "";
  const letters = first.normalize("NFD").replace(/[^A-Za-z]/g, "").toUpperCase();
  return (letters + "XXX").slice(0, 3);
}

function randomIndex() {
  return 100 + Math.floor(Math.random() * 900); // 100–999
}

// ---------------------------------------------------------------------------
// Buyer side
// ---------------------------------------------------------------------------

async function assertMayPay(order, buyerId) {
  if (order.customer_id === buyerId) return;
  // A customer a rep registered has no login — the rep pays on their behalf.
  const proxy = await db.query(
    `SELECT 1 FROM customer_profiles cp
     JOIN distributors d ON d.id = cp.registered_by_distributor_id
     WHERE cp.user_id = $1 AND d.user_id = $2`,
    [order.customer_id, buyerId]
  );
  if (proxy.rows.length === 0) throw new ApiError(403, "This isn't your order");
}

function shapeTransfer(row, identity) {
  return {
    paymentId: row.id,
    reference: row.transfer_reference,
    amount: Number(row.amount),
    submittedAt: row.submitted_at,
    name: identity.fullName,
    role: identity.roleLabel,
  };
}

// Opens (or reuses) a transfer attempt and returns what the buyer must see:
// bank details, their name + role, and the reference to put in the transfer.
async function initializeManualTransfer(orderId, amount, buyerUserId) {
  const order = await getOrderById(orderId);
  await assertMayPay(order, buyerUserId);
  await validatePaymentAmount(order, amount);
  const identity = await getBuyerIdentity(buyerUserId);

  // Reuse an open attempt (details shown, "I've paid" not yet pressed) so
  // tapping Pay twice doesn't spawn a pile of references.
  const open = await db.query(
    `SELECT * FROM order_payments
     WHERE order_id = $1 AND recorded_by = $2 AND payment_method = 'manual_transfer'
       AND status = 'pending' AND submitted_at IS NULL
     ORDER BY recorded_at DESC LIMIT 1`,
    [orderId, buyerUserId]
  );
  if (open.rows[0]) {
    const upd = await db.query(`UPDATE order_payments SET amount = $1 WHERE id = $2 RETURNING *`, [amount, open.rows[0].id]);
    return { bank: getBankDetails(), transfer: shapeTransfer(upd.rows[0], identity) };
  }

  const prefix = `${namePrefix(identity.fullName)}-${identity.roleCode}`;
  for (let attempt = 0; attempt < 40; attempt++) {
    const reference = `${prefix}-${randomIndex()}`;
    try {
      const ins = await db.query(
        `INSERT INTO order_payments (order_id, amount, recorded_by, status, payment_method, transfer_reference)
         VALUES ($1, $2, $3, 'pending', 'manual_transfer', $4) RETURNING *`,
        [orderId, amount, buyerUserId, reference]
      );
      return { bank: getBankDetails(), transfer: shapeTransfer(ins.rows[0], identity) };
    } catch (err) {
      if (err.code !== "23505") throw err; // reference taken — try another index
    }
  }
  throw new ApiError(500, "Couldn't generate a payment reference. Please try again.");
}

// Buyer presses "I've paid": flags the row for admin review and emails the
// admins the full details. Idempotent.
async function submitManualTransfer(paymentId, buyerUserId) {
  const r = await db.query(
    `SELECT * FROM order_payments WHERE id = $1 AND payment_method = 'manual_transfer'`,
    [paymentId]
  );
  const payment = r.rows[0];
  if (!payment || payment.recorded_by !== buyerUserId) throw new ApiError(404, "Payment not found");
  if (payment.status !== "pending") throw new ApiError(409, "This payment has already been reviewed");

  if (!payment.submitted_at) {
    const upd = await db.query(
      `UPDATE order_payments SET submitted_at = now() WHERE id = $1 AND submitted_at IS NULL RETURNING *`,
      [paymentId]
    );
    if (upd.rows[0]) {
      const order = await getOrderById(payment.order_id);
      const identity = await getBuyerIdentity(buyerUserId);
      notifications
        .notifyAdminTransferSubmitted({ order, payment: upd.rows[0], identity, bank: getBankDetails() })
        .catch((err) => console.error("Admin transfer notification failed:", err.message));
      notifications
        .notifyTransferSubmittedToBuyer({ order, payment: upd.rows[0], userId: buyerUserId })
        .catch(() => {});
    }
  }
  return { submitted: true };
}

// ---------------------------------------------------------------------------
// Admin side
// ---------------------------------------------------------------------------

// Everything awaiting a human decision: transfers the buyer says they've
// made, plus any Paystack checkout still "pending" from before the cut-off
// (those are no longer auto-checked, so admin settles them by hand).
async function listPendingForReview() {
  const r = await db.query(
    `SELECT p.id, p.order_id, p.amount, p.recorded_at, p.submitted_at, p.payment_method,
            p.transfer_reference, p.paystack_reference,
            o.order_number, o.total_amount,
            u.full_name AS buyer_name, u.role AS buyer_role, d.distributor_type AS buyer_distributor_type,
            c.full_name AS customer_name
     FROM order_payments p
     JOIN orders o ON o.id = p.order_id AND o.deleted_at IS NULL
     JOIN users u ON u.id = p.recorded_by
     LEFT JOIN distributors d ON d.user_id = u.id
     JOIN users c ON c.id = o.customer_id
     WHERE p.status = 'pending'
       AND ( (p.payment_method = 'manual_transfer' AND p.submitted_at IS NOT NULL)
          OR (p.payment_method = 'paystack' AND p.recorded_at > now() - interval '14 days') )
     ORDER BY COALESCE(p.submitted_at, p.recorded_at) ASC`
  );
  return r.rows.map((p) => {
    const kind = p.buyer_role === "customer" ? "customer" : p.buyer_distributor_type === "distributor" ? "distributor" : "sales_rep";
    return {
      id: p.id,
      orderId: p.order_id,
      orderNumber: p.order_number,
      orderTotal: Number(p.total_amount),
      amount: Number(p.amount),
      method: p.payment_method,
      reference: p.transfer_reference || p.paystack_reference,
      buyerName: p.buyer_name,
      buyerRole: ROLE_LABELS[kind],
      customerName: p.customer_name,
      submittedAt: p.submitted_at,
      recordedAt: p.recorded_at,
    };
  });
}

async function approveTransfer(paymentId, adminId, { amount, note } = {}) {
  const r = await db.query(`SELECT * FROM order_payments WHERE id = $1`, [paymentId]);
  const payment = r.rows[0];
  if (!payment) throw new ApiError(404, "Payment not found");
  if (payment.status !== "pending") throw new ApiError(409, "This payment has already been reviewed");

  const beforeOrder = await getOrderById(payment.order_id);
  let finalAmount = Number(payment.amount);
  if (amount !== undefined && amount !== null && amount !== "") {
    finalAmount = Number(amount);
    const remaining = Number(beforeOrder.total_amount) - beforeOrder.payment.totalPaid;
    if (!(finalAmount > 0)) throw new ApiError(400, "Enter a valid amount");
    if (finalAmount > remaining + 0.005) throw new ApiError(400, "That's more than what is still owed on this order");
  }

  const upd = await db.query(
    `UPDATE order_payments
     SET status = 'successful', amount = $1, reviewed_by = $2, reviewed_at = now(), review_note = $3
     WHERE id = $4 AND status = 'pending' RETURNING *`,
    [finalAmount, adminId, note ? String(note).slice(0, 255) : null, paymentId]
  );
  if (!upd.rows[0]) throw new ApiError(409, "This payment has already been reviewed");

  const order = await getOrderById(payment.order_id);
  if (beforeOrder.payment.percent < 100 && order.payment.percent >= 100) {
    await markPaidInFull(payment.order_id);
  }
  ownerShare.afterPaymentConfirmed().catch(() => {});
  notifications.notifyPaymentSuccess(order, order.customer_id).catch(() => {});
  if (payment.recorded_by !== order.customer_id) {
    notifications.notifyPaymentSuccess(order, payment.recorded_by).catch(() => {});
  }
  notifications.notifyAdminPaymentReceived(order, finalAmount).catch(() => {});
  return { order };
}

async function rejectTransfer(paymentId, adminId, { note } = {}) {
  const upd = await db.query(
    `UPDATE order_payments
     SET status = 'failed', reviewed_by = $1, reviewed_at = now(), review_note = $2
     WHERE id = $3 AND status = 'pending' RETURNING *`,
    [adminId, note ? String(note).slice(0, 255) : null, paymentId]
  );
  const payment = upd.rows[0];
  if (!payment) throw new ApiError(409, "This payment was not found or has already been reviewed");
  const order = await getOrderById(payment.order_id);
  notifications
    .notifyTransferRejected({ order, payment, userId: payment.recorded_by, note })
    .catch(() => {});
  return { order };
}

module.exports = {
  initializeManualTransfer,
  submitManualTransfer,
  listPendingForReview,
  approveTransfer,
  rejectTransfer,
  namePrefix,
};
