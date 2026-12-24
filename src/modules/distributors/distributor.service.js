const db = require("../../config/db");
const ApiError = require("../../utils/ApiError");
const { notifyDistributorApproved, notifyDistributorRejected, notify } = require("../notifications/notification.service");
const { paystackClient } = require("../../config/paystack");

// Lazily required to avoid a require-cycle at module-load time (auth.service
// doesn't depend on distributor.service, so this is safe either way, but
// lazy keeps the dependency direction obvious).
function authService() {
  return require("../auth/auth.service");
}

// Requires the caller to be a TRUE distributor (never a sales rep — only a
// true distributor gets a Paystack subaccount, since only their affiliated
// customers/reps' payments ever need to split away from main). Returns the
// distributor row.
async function requireTrueDistributor(userId) {
  const distResult = await db.query(
    `SELECT id, business_name, distributor_type, paystack_subaccount_code, paystack_settlement_bank,
            paystack_account_number, paystack_account_name
     FROM distributors WHERE user_id = $1`,
    [userId]
  );
  if (distResult.rows.length === 0) throw new ApiError(404, "Distributor profile not found");
  const dist = distResult.rows[0];
  if (dist.distributor_type !== "distributor") {
    throw new ApiError(403, "Only distributors can manage a payout bank account");
  }
  return dist;
}

// Nigerian bank list, cached in-process — it changes rarely and Paystack
// itself recommends caching it rather than calling /bank on every page
// load. Refreshed at most once an hour.
let bankListCache = null;
let bankListCachedAt = 0;
const BANK_LIST_CACHE_MS = 60 * 60 * 1000;

async function listBanks() {
  if (!process.env.PAYSTACK_SECRET_KEY) {
    throw new ApiError(503, "Payments aren't connected yet — Paystack isn't configured. Contact support.");
  }
  if (bankListCache && Date.now() - bankListCachedAt < BANK_LIST_CACHE_MS) {
    return bankListCache;
  }
  let response;
  try {
    response = await paystackClient().get("/bank", { params: { country: "nigeria", currency: "NGN" } });
  } catch (err) {
    if (bankListCache) return bankListCache; // stale cache beats a hard failure
    throw new ApiError(502, "Could not load the bank list from Paystack. Please try again.");
  }
  bankListCache = (response.data.data || []).map((b) => ({ name: b.name, code: b.code }));
  bankListCachedAt = Date.now();
  return bankListCache;
}

// Free — resolves an account number + bank code to the account holder's
// name via Paystack, WITHOUT creating or changing anything. Lets the
// distributor see who they're about to attach as their payout account
// before confirming. Never trust a client-supplied account name for the
// actual subaccount creation below — always re-resolve server-side there.
async function resolveBankAccount(userId, { bankCode, accountNumber }) {
  await requireTrueDistributor(userId);
  if (!process.env.PAYSTACK_SECRET_KEY) {
    throw new ApiError(503, "Payments aren't connected yet — Paystack isn't configured. Contact support.");
  }
  if (!bankCode || !accountNumber) {
    throw new ApiError(400, "Bank and account number are required");
  }
  let response;
  try {
    response = await paystackClient().get("/bank/resolve", {
      params: { account_number: accountNumber, bank_code: bankCode },
    });
  } catch (err) {
    throw new ApiError(
      400,
      err.response?.data?.message || "Couldn't verify that account. Please check the details and try again."
    );
  }
  return { accountNumber: response.data.data.account_number, accountName: response.data.data.account_name };
}

// Creates the distributor's Paystack subaccount — only after they've seen
// the resolved account name (via resolveBankAccount above) and explicitly
// confirmed. percentage_charge: 0 means 0% of every split transaction goes
// to Paystack's main/platform account — 100% goes to this subaccount (see
// Paystack's subaccount docs: percentage_charge is the MAIN account's cut).
// Re-resolves the account name itself rather than trusting whatever the
// client sends back from the earlier verify step, so a tampered client
// can never register a subaccount under a name that doesn't actually match
// the bank's own records for that account number.
async function createSubaccountForDistributor(userId, { bankCode, accountNumber }) {
  const dist = await requireTrueDistributor(userId);
  if (!process.env.PAYSTACK_SECRET_KEY) {
    throw new ApiError(503, "Payments aren't connected yet — Paystack isn't configured. Contact support.");
  }
  if (!bankCode || !accountNumber) {
    throw new ApiError(400, "Bank and account number are required");
  }

  const resolved = await resolveBankAccount(userId, { bankCode, accountNumber });

  let response;
  try {
    response = await paystackClient().post("/subaccount", {
      business_name: dist.business_name || resolved.accountName,
      settlement_bank: bankCode,
      account_number: accountNumber,
      percentage_charge: 0,
    });
  } catch (err) {
    throw new ApiError(
      400,
      err.response?.data?.message || "Couldn't set up your payout account with Paystack. Please try again."
    );
  }

  const subaccountCode = response.data.data.subaccount_code;
  await db.query(
    `UPDATE distributors
     SET paystack_subaccount_code = $1, paystack_settlement_bank = $2,
         paystack_account_number = $3, paystack_account_name = $4
     WHERE id = $5`,
    [subaccountCode, bankCode, accountNumber, resolved.accountName, dist.id]
  );

  return {
    subaccountCode,
    bankCode,
    accountNumber,
    accountName: resolved.accountName,
  };
}

// Read-only status for the distributor's own dashboard — never re-fetches
// from Paystack, just reflects what's on file.
async function getPayoutAccountStatus(userId) {
  const dist = await requireTrueDistributor(userId);
  return {
    configured: !!dist.paystack_subaccount_code,
    settlementBank: dist.paystack_settlement_bank || null,
    accountNumber: dist.paystack_account_number || null,
    accountName: dist.paystack_account_name || null,
  };
}

// Registers a customer directly on behalf of the caller — for people
// without an Android phone / who can't do the signup flow themselves. Same
// fields and rules as a normal customer signup (business name still
// mandatory), except location isn't required and the customer is
// auto-assigned straight to the caller. Callable by a sales rep (existing
// behavior) or a true distributor (new — distributors can now build their
// own customer book directly, same as a sales rep always could).
async function registerCustomerForRep(callerUserId, payload) {
  const repResult = await db.query(
    `SELECT id, distributor_type FROM distributors WHERE user_id = $1`,
    [callerUserId]
  );
  if (repResult.rows.length === 0) {
    console.error("registerCustomerForRep blocked: no distributors row found for user_id", callerUserId);
    throw new ApiError(403, "Only sales reps and distributors can register a customer directly");
  }

  const { businessName, customerType, deliveryAddress, password, ...rest } = payload;

  // This is a contact record, not a functioning account — the customer
  // never logs in themselves, so the password is random and never shared
  // anywhere. login() also explicitly blocks these accounts as a second
  // layer, but not issuing a real password is the first line of defense.
  const crypto = require("crypto");
  const randomPassword = crypto.randomBytes(24).toString("hex");

  return authService().register({
    ...rest,
    password: randomPassword,
    role: "customer",
    extra: { businessName, customerType, deliveryAddress },
    registeredByDistributorId: repResult.rows[0].id,
  });
}

// Distributor-only (never a sales rep — a sales rep doesn't manage other
// reps): onboards a new sales rep directly. Unlike registerCustomerForRep,
// this creates a REAL, real account — the new rep needs to actually log in
// and work — so email/phone/password all come from the form the
// distributor fills in on their behalf, and the rep can change the
// password later (or use forgot-password if they don't know what was set).
// Auto-approved and immediately active — the registering distributor is
// vouching for them, same as their own customer registrations never
// needing separate admin approval.
async function registerSalesRepForDistributor(distributorUserId, payload) {
  const distResult = await db.query(
    `SELECT id, distributor_type FROM distributors WHERE user_id = $1`,
    [distributorUserId]
  );
  const isTrueDistributor =
    distResult.rows.length > 0 &&
    String(distResult.rows[0].distributor_type || "").trim().toLowerCase() === "distributor";
  if (!isTrueDistributor) {
    throw new ApiError(403, "Only distributors can register a sales rep directly");
  }

  const { fullName, email, phone, password, state, localGovernment, businessName, address } = payload;
  if (!fullName || !email || !phone || !password || !state) {
    throw new ApiError(400, "Full name, email, phone, password, and state are required");
  }
  if (password.length < 8) {
    throw new ApiError(400, "Password must be at least 8 characters");
  }

  return authService().register({
    fullName,
    email,
    phone,
    password,
    role: "distributor",
    state,
    localGovernment,
    extra: { distributorType: "sales_rep", businessName, address },
    registeredByDistributorId: distResult.rows[0].id,
  });
}

async function listDistributors({ status, distributorType } = {}) {
  const conditions = ["u.deleted_at IS NULL"];
  const params = [];
  if (status) {
    params.push(status);
    conditions.push(`d.approval_status = $${params.length}`);
  }
  if (distributorType) {
    params.push(distributorType);
    conditions.push(`d.distributor_type = $${params.length}`);
  }
  const where = `WHERE ${conditions.join(" AND ")}`;

  const result = await db.query(
    `SELECT d.*, u.full_name, u.email, u.phone, u.state, u.status AS user_status, t.name AS territory_name,
            (SELECT COUNT(*) FROM users u2 WHERE u2.email = u.email AND u2.deleted_at IS NOT NULL) AS prior_accounts_count
     FROM distributors d
     JOIN users u ON u.id = d.user_id
     LEFT JOIN territories t ON t.id = d.territory_id
     ${where}
     ORDER BY d.created_at DESC`,
    params
  );
  return result.rows;
}

// Soft-delete — see removeCustomer in customer.service.js for the full
// rationale. Works for both a sales rep and a true distributor; the row
// stays in `distributors` untouched, only the linked `users` row is marked
// deleted, which is what every list/lookup filters on.
async function removeDistributor(distributorId) {
  const dist = await db.query("SELECT user_id FROM distributors WHERE id = $1", [distributorId]);
  if (dist.rows.length === 0) throw new ApiError(404, "Distributor not found");

  const result = await db.query(
    `UPDATE users SET deleted_at = now() WHERE id = $1 AND deleted_at IS NULL RETURNING id`,
    [dist.rows[0].user_id]
  );
  if (result.rows.length === 0) throw new ApiError(400, "Already removed");
  return result.rows[0];
}

// Approving a distributor also flips their user account from 'pending' to
// 'active' — otherwise they'd be approved but still locked out at login.
async function approveDistributor(distributorId, territoryId) {
  const client = await db.pool.connect();
  try {
    await client.query("BEGIN");

    // The lock makes a second tap on Approve wait for the first. It then finds
    // them approved already and doesn't send the good news again.
    const before = await client.query("SELECT approval_status FROM distributors WHERE id = $1 FOR UPDATE", [distributorId]);
    if (before.rows.length === 0) throw new ApiError(404, "Distributor not found");

    // COALESCE(approved_at, now()) rather than a bare overwrite — approving
    // twice (or re-approving after a suspend) shouldn't reset a sales rep's
    // Target Overview cycle anchor to a new date.
    const distResult = await client.query(
      `UPDATE distributors SET approval_status = 'approved', territory_id = COALESCE($1, territory_id),
              approved_at = COALESCE(approved_at, now())
       WHERE id = $2 RETURNING *`,
      [territoryId || null, distributorId]
    );

    await client.query(
      `UPDATE users SET status = 'active' WHERE id = $1`,
      [distResult.rows[0].user_id]
    );

    await client.query("COMMIT");

    if (before.rows[0].approval_status !== "approved") {
      notifyDistributorApproved(distResult.rows[0].user_id, distResult.rows[0].distributor_type).catch(() => {});
    }

    return distResult.rows[0];
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
}

async function rejectDistributor(distributorId) {
  const result = await db.query(
    `UPDATE distributors SET approval_status = 'rejected' WHERE id = $1 AND approval_status <> 'rejected' RETURNING *`,
    [distributorId]
  );
  if (result.rows.length === 0) {
    // A second tap: they've been turned down, and told, already.
    const already = await db.query("SELECT * FROM distributors WHERE id = $1", [distributorId]);
    if (already.rows.length === 0) throw new ApiError(404, "Distributor not found");
    return already.rows[0];
  }
  notifyDistributorRejected(result.rows[0].user_id, result.rows[0].distributor_type).catch(() => {});
  return result.rows[0];
}

async function suspendDistributor(distributorId) {
  const client = await db.pool.connect();
  try {
    await client.query("BEGIN");
    const distResult = await client.query(
      `UPDATE distributors SET approval_status = 'suspended' WHERE id = $1 RETURNING *`,
      [distributorId]
    );
    if (distResult.rows.length === 0) throw new ApiError(404, "Distributor not found");

    await client.query(`UPDATE users SET status = 'suspended' WHERE id = $1`, [
      distResult.rows[0].user_id,
    ]);
    await client.query("COMMIT");
    return distResult.rows[0];
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
}

// Admin-only. Corrects an account's distributor_type after the fact —
// needed because every row defaulted to 'sales_rep' when this type split
// was introduced (migration 006), so anyone who signed up before then (or
// through a flow that didn't explicitly pick "Distributor") is stuck on
// the Sales Rep dashboard with no way to self-fix it. This is a pure
// reclassification: approval_status, territory, referral history, and
// every existing order/customer link are untouched, so a promoted account
// immediately starts seeing the hierarchy tabs (listHierarchyCustomers,
// listHierarchySalesReps) built from its existing registered_by/assigned
// relationships — nothing needs to be backfilled.
async function changeDistributorType(distributorId, distributorType) {
  if (!["sales_rep", "distributor"].includes(distributorType)) {
    throw new ApiError(400, "distributorType must be 'sales_rep' or 'distributor'");
  }
  // Guard against orphaning: flipping a true distributor DOWN to sales_rep
  // while they still have sales reps registered under them would leave
  // those reps pointing at a registered_by_distributor_id that's no
  // longer a true distributor — a broken link nothing else here checks
  // for. Block it with a clear reason instead; admin can reassign those
  // reps elsewhere first (reassignSalesRep below) if this is really wanted.
  if (distributorType === "sales_rep") {
    const childReps = await db.query(
      `SELECT COUNT(*) FROM distributors WHERE registered_by_distributor_id = $1`,
      [distributorId]
    );
    if (Number(childReps.rows[0].count) > 0) {
      throw new ApiError(
        400,
        `Can't change this to Sales Rep — they still have ${childReps.rows[0].count} sales rep(s) registered under them. Reassign those first.`
      );
    }
  }
  const result = await db.query(
    `UPDATE distributors SET distributor_type = $1 WHERE id = $2 RETURNING *`,
    [distributorType, distributorId]
  );
  if (result.rows.length === 0) throw new ApiError(404, "Distributor not found");
  return result.rows[0];
}

// Admin moves a sales rep to a different parent distributor (or to null,
// making them independent — self-registered-but-unaffiliated). Distinct
// from reassignCustomerDistributor in customer.service.js, which does the
// same thing one level down (a customer between distributors/reps).
async function reassignSalesRep(salesRepDistributorId, newParentDistributorId) {
  const repResult = await db.query("SELECT id, distributor_type FROM distributors WHERE id = $1", [
    salesRepDistributorId,
  ]);
  if (repResult.rows.length === 0) throw new ApiError(404, "Sales rep not found");
  if (repResult.rows[0].distributor_type !== "sales_rep") {
    throw new ApiError(400, "Only a sales rep account can be reassigned to a distributor this way");
  }

  if (newParentDistributorId) {
    if (newParentDistributorId === salesRepDistributorId) {
      throw new ApiError(400, "A sales rep can't be their own parent distributor");
    }
    const parentResult = await db.query("SELECT id, distributor_type FROM distributors WHERE id = $1", [
      newParentDistributorId,
    ]);
    if (parentResult.rows.length === 0) throw new ApiError(404, "Target distributor not found");
    if (parentResult.rows[0].distributor_type !== "distributor") {
      throw new ApiError(400, "Target must be a true distributor, not another sales rep");
    }
  }

  const result = await db.query(
    `UPDATE distributors SET registered_by_distributor_id = $1 WHERE id = $2 RETURNING *`,
    [newParentDistributorId || null, salesRepDistributorId]
  );
  return result.rows[0];
}

// Data-integrity sweep for the distributor→sales-rep→customer hierarchy —
// surfaces links that are structurally valid (the foreign keys guarantee
// that much) but functionally broken: a customer or sales rep still
// pointing at a distributor whose account has since been removed or
// suspended. Nothing here auto-fixes anything — distributors are meant to
// run their own book their own way, so this is purely a "here's what needs
// a human's attention" report for admin, via the existing reassignment
// tools (reassignSalesRep above, reassignDistributor in customer.service).
async function auditHierarchyLinks() {
  const orphanedCustomers = await db.query(
    `SELECT u.id, u.full_name, cp.assigned_distributor_id, du.full_name AS distributor_name, du.status AS distributor_status
     FROM customer_profiles cp
     JOIN users u ON u.id = cp.user_id
     JOIN distributors d ON d.id = cp.assigned_distributor_id
     JOIN users du ON du.id = d.user_id
     WHERE u.deleted_at IS NULL AND u.role = 'customer' AND (du.deleted_at IS NOT NULL OR du.status = 'suspended')`
  );
  const orphanedSalesReps = await db.query(
    `SELECT u.id, u.full_name, d.registered_by_distributor_id, pu.full_name AS parent_name, pu.status AS parent_status
     FROM distributors d
     JOIN users u ON u.id = d.user_id
     JOIN distributors pd ON pd.id = d.registered_by_distributor_id
     JOIN users pu ON pu.id = pd.user_id
     WHERE u.deleted_at IS NULL AND d.registered_by_distributor_id IS NOT NULL
       AND (pu.deleted_at IS NOT NULL OR pu.status = 'suspended' OR pd.distributor_type != 'distributor')`
  );
  return { orphanedCustomers: orphanedCustomers.rows, orphanedSalesReps: orphanedSalesReps.rows };
}

// Flat, cross-distributor monitoring view for admin — every sales rep on
// the platform in one list (parent distributor name included), regardless
// of which distributor they're under, so admin doesn't have to open each
// distributor's modal one at a time to spot a rep who's underperforming or
// worth a closer look. Purely a read — same as adminListHierarchySalesReps,
// this is an admin-only endpoint the distributor or rep has no visibility
// into at all; nothing in their own dashboards calls or reflects this.
async function adminListAllSalesReps() {
  const result = await db.query(
    `SELECT d.id, u.full_name, u.email, u.phone, d.business_name, d.approval_status, u.status AS user_status,
            d.registered_by_distributor_id, pu.full_name AS parent_distributor_name,
            (SELECT COUNT(*) FROM customer_profiles cp WHERE cp.assigned_distributor_id = d.id) AS customer_count,
            COALESCE(
              (SELECT SUM(op.amount) FROM order_payments op
               JOIN orders o ON o.id = op.order_id
               WHERE o.distributor_id = d.id AND op.status = 'successful'),
              0
            ) AS total_revenue
     FROM distributors d
     JOIN users u ON u.id = d.user_id
     LEFT JOIN distributors pd ON pd.id = d.registered_by_distributor_id
     LEFT JOIN users pu ON pu.id = pd.user_id
     WHERE d.distributor_type = 'sales_rep' AND u.deleted_at IS NULL
     ORDER BY total_revenue DESC`
  );
  return result.rows;
}

async function listTerritories() {
  const result = await db.query("SELECT * FROM territories ORDER BY state ASC, name ASC");
  return result.rows;
}

async function createTerritory({ name, state }) {
  if (!name || !state) throw new ApiError(400, "name and state are required");
  const result = await db.query(
    `INSERT INTO territories (name, state) VALUES ($1, $2) RETURNING *`,
    [name, state]
  );
  return result.rows[0];
}

// Distributor's own referral code, plus counts of customers referred through
// it vs. currently assigned to them (these can differ after an admin
// reassignment — referred_by never changes, assigned_distributor_id can).
async function getReferralInfo(userId) {
  const distResult = await db.query(
    `SELECT id, referral_code, business_name, distributor_type FROM distributors WHERE user_id = $1`,
    [userId]
  );
  if (distResult.rows.length === 0) throw new ApiError(404, "Distributor profile not found");
  const distributor = distResult.rows[0];

  const counts = await db.query(
    `SELECT
       COUNT(*) FILTER (WHERE referred_by_distributor_id = $1) AS referred_count,
       COUNT(*) FILTER (WHERE assigned_distributor_id = $1) AS assigned_count
     FROM customer_profiles`,
    [distributor.id]
  );

  return {
    referralCode: distributor.referral_code,
    businessName: distributor.business_name,
    distributorType: distributor.distributor_type,
    referredCount: Number(counts.rows[0].referred_count),
    assignedCount: Number(counts.rows[0].assigned_count),
  };
}

// Full activity history for one distributor — profile, every order routed
// to them, each order's payment status, delivery status, and line items.
// Used by the admin's distributor-detail view.
async function getDistributorHistory(distributorId) {
  const profileResult = await db.query(
    `SELECT d.id, d.business_name, d.approval_status, d.referral_code, d.distributor_type, d.created_at,
            u.full_name, u.email, u.phone, u.state, u.local_government, u.address, u.status AS user_status,
            t.name AS territory_name
     FROM distributors d
     JOIN users u ON u.id = d.user_id
     LEFT JOIN territories t ON t.id = d.territory_id
     WHERE d.id = $1`,
    [distributorId]
  );
  if (profileResult.rows.length === 0) throw new ApiError(404, "Distributor not found");

  const ordersResult = await db.query(
    `SELECT o.id, o.order_number, o.status, o.total_amount, o.created_at,
            del.gps_status AS delivery_status,
            cu.full_name AS customer_full_name, cp.business_name AS customer_business_name,
            COALESCE(
              (SELECT SUM(amount) FROM order_payments WHERE order_id = o.id AND status = 'successful'),
              0
            ) AS paid_amount,
            COALESCE(
              (SELECT json_agg(json_build_object(
                 'productName', pr.name, 'size', v.size, 'quantity', oi.quantity,
                 'unitPrice', oi.unit_price, 'lineTotal', oi.line_total
               ) ORDER BY pr.name)
               FROM order_items oi
               JOIN products pr ON pr.id = oi.product_id
               LEFT JOIN product_variants v ON v.id = oi.variant_id
               WHERE oi.order_id = o.id),
              '[]'
            ) AS items
     FROM orders o
     LEFT JOIN deliveries del ON del.order_id = o.id
     LEFT JOIN users cu ON cu.id = o.customer_id
     LEFT JOIN customer_profiles cp ON cp.user_id = o.customer_id
     WHERE o.distributor_id = $1 AND o.deleted_at IS NULL
     ORDER BY o.created_at DESC`,
    [distributorId]
  );

  const orders = ordersResult.rows.map((o) => ({
    ...o,
    payment_percent: Number(o.total_amount) > 0 ? (Number(o.paid_amount) / Number(o.total_amount)) * 100 : 0,
  }));
  const totalOrders = orders.length;
  const totalRevenue = orders.reduce((sum, o) => sum + Number(o.paid_amount || 0), 0);
  const pendingPayments = orders.filter((o) => o.payment_percent < 100).length;
  const failedPayments = 0;

  // Distinct from the `orders` list above (o.distributor_id — direct
  // delivery/assignment to this exact row): this is every order anywhere in
  // this TRUE distributor's whole hierarchy — a customer or sales rep
  // registered under them, or that sales rep's own personal orders climbing
  // up to this distributor. Empty for a sales rep's own history (a sales
  // rep is never itself a "registered_under" target — see
  // resolveRegisteredUnderDistributor in order.service.js), which is
  // expected: only a true distributor has a hierarchy to report on.
  const repOrdersResult = await db.query(
    `SELECT o.id, o.order_number, o.status, o.total_amount, o.created_at,
            cu.full_name AS customer_full_name, cp.business_name AS customer_business_name,
            pu.full_name AS placed_by_name,
            COALESCE(
              (SELECT SUM(amount) FROM order_payments WHERE order_id = o.id AND status = 'successful'),
              0
            ) AS paid_amount
     FROM orders o
     LEFT JOIN users cu ON cu.id = o.customer_id
     LEFT JOIN customer_profiles cp ON cp.user_id = o.customer_id
     LEFT JOIN users pu ON pu.id = o.placed_by_user_id
     WHERE o.registered_under_distributor_id = $1 AND o.deleted_at IS NULL
     ORDER BY o.created_at DESC`,
    [distributorId]
  );
  const repCustomerOrders = repOrdersResult.rows.map((o) => ({
    ...o,
    payment_percent: Number(o.total_amount) > 0 ? (Number(o.paid_amount) / Number(o.total_amount)) * 100 : 0,
  }));

  return {
    profile: profileResult.rows[0],
    orders,
    repCustomerOrders,
    summary: { totalOrders, totalRevenue, pendingPayments, failedPayments },
  };
}

// The caller's own book of customers — both those who signed up themselves
// and those the caller registered directly — used to pick who they're
// placing an order on behalf of. Both a sales rep and a true
// distributor can have one now (a distributor's own customer book, per
// their direct registration power).
async function listMyCustomers(userId) {
  const distResult = await db.query(
    "SELECT id, distributor_type FROM distributors WHERE user_id = $1",
    [userId]
  );
  if (distResult.rows.length === 0) throw new ApiError(404, "Distributor profile not found");
  const dist = distResult.rows[0];

  const result = await db.query(
    `SELECT u.id, u.full_name, u.email, u.phone, cp.business_name
     FROM customer_profiles cp
     JOIN users u ON u.id = cp.user_id
     WHERE cp.assigned_distributor_id = $1
       AND u.deleted_at IS NULL
     ORDER BY u.full_name ASC`,
    [dist.id]
  );
  return result.rows;
}

async function requireSalesRepDistributorId(userId) {
  const distResult = await db.query("SELECT id, distributor_type FROM distributors WHERE user_id = $1", [userId]);
  if (distResult.rows.length === 0) throw new ApiError(404, "Distributor profile not found");
  if (distResult.rows[0].distributor_type !== "sales_rep") {
    throw new ApiError(403, "Only sales reps have a customer book");
  }
  return distResult.rows[0].id;
}

// Every customer this rep is either currently assigned, or has ever
// fulfilled an order for — broader than listMyCustomers (which only shows
// current assignments and excludes proxy-registered walk-ins), because
// Track Record needs to keep showing a customer's history even after
// they've been reassigned or removed, not just make them disappear.
async function listTrackRecordCustomers(userId) {
  const distributorId = await requireSalesRepDistributorId(userId);

  const result = await db.query(
    `SELECT DISTINCT u.id, u.full_name, u.email, u.phone, cp.business_name,
            (cp.assigned_distributor_id = $1) AS currently_assigned,
            COALESCE(stats.total_owed, 0) AS total_owed,
            COALESCE(stats.total_paid, 0) AS total_paid
     FROM users u
     JOIN customer_profiles cp ON cp.user_id = u.id
     LEFT JOIN LATERAL (
       SELECT SUM(o.total_amount) AS total_owed,
              SUM(COALESCE(
                (SELECT SUM(amount) FROM order_payments WHERE order_id = o.id AND status = 'successful'),
                0
              )) AS total_paid
       FROM orders o
       WHERE o.customer_id = u.id AND o.distributor_id = $1 AND o.deleted_at IS NULL AND o.status != 'cancelled'
     ) stats ON true
     WHERE u.deleted_at IS NULL AND u.role = 'customer'
       AND (
         cp.assigned_distributor_id = $1
         OR EXISTS (
           SELECT 1 FROM orders o WHERE o.customer_id = u.id AND o.distributor_id = $1 AND o.deleted_at IS NULL
         )
       )
     ORDER BY u.full_name ASC`,
    [distributorId]
  );
  // Payment "standing" (item 10) — the sales rep dashboard's auto-ranked
  // view sorts customers by this: nothing owed (no active orders, or every
  // order fully paid) reads as 100%, fully settled, same as a genuinely
  // paid-off customer.
  return result.rows.map((c) => ({
    ...c,
    paymentPercent: Number(c.total_owed) > 0 ? (Number(c.total_paid) / Number(c.total_owed)) * 100 : 100,
  }));
}

// One customer's order history as this rep should see it: full detail if
// they're still assigned to this rep, but only their 100%-paid orders if
// they've since been reassigned elsewhere or removed — the reassigned-away
// customer keeps showing up in Track Record, just without their unpaid
// history following them around a rep they're no longer with.
async function getCustomerHistoryForRep(userId, customerId) {
  const distributorId = await requireSalesRepDistributorId(userId);

  const customerResult = await db.query(
    `SELECT u.id, u.full_name, u.email, u.phone, cp.business_name,
            (cp.assigned_distributor_id = $1) AS currently_assigned
     FROM users u
     JOIN customer_profiles cp ON cp.user_id = u.id
     WHERE u.id = $2 AND u.deleted_at IS NULL AND u.role = 'customer'`,
    [distributorId, customerId]
  );
  if (customerResult.rows.length === 0) throw new ApiError(404, "Customer not found");
  const customer = customerResult.rows[0];

  const ordersResult = await db.query(
    `SELECT o.id, o.order_number, o.status, o.total_amount, o.created_at,
            COALESCE((SELECT SUM(amount) FROM order_payments WHERE order_id = o.id AND status = 'successful'), 0) AS paid_amount
     FROM orders o
     WHERE o.customer_id = $1 AND o.distributor_id = $2 AND o.deleted_at IS NULL
     ORDER BY o.created_at DESC`,
    [customerId, distributorId]
  );

  let orders = ordersResult.rows.map((o) => ({
    ...o,
    payment_percent: Number(o.total_amount) > 0 ? (Number(o.paid_amount) / Number(o.total_amount)) * 100 : 0,
  }));
  if (!customer.currently_assigned) {
    orders = orders.filter((o) => o.payment_percent >= 100);
  }

  return { customer, orders };
}

// Read-only visibility for a TRUE distributor (item 8) — every real
// customer anywhere in their hierarchy: assigned directly to them, or to
// one of their sales reps. Deliberately no management capability lives
// here or anywhere else in this file for a true distributor's view of
// their hierarchy — payment approval and order management stay
// exclusively admin-controlled.
async function _hierarchyCustomersForDistId(distId) {
  const result = await db.query(
    `SELECT u.id, u.full_name, u.email, u.phone, cp.business_name,
            CASE WHEN cp.assigned_distributor_id = $1 THEN NULL ELSE ru.full_name END AS assigned_rep_name
     FROM customer_profiles cp
     JOIN users u ON u.id = cp.user_id
     LEFT JOIN distributors rd ON rd.id = cp.assigned_distributor_id
     LEFT JOIN users ru ON ru.id = rd.user_id
     WHERE u.deleted_at IS NULL AND u.role = 'customer'
       AND (
         cp.assigned_distributor_id = $1
         OR cp.assigned_distributor_id IN (SELECT id FROM distributors WHERE registered_by_distributor_id = $1)
       )
     ORDER BY u.full_name ASC`,
    [distId]
  );
  return result.rows;
}

async function listHierarchyCustomers(userId) {
  const dist = await requireTrueDistributor(userId);
  return _hierarchyCustomersForDistId(dist.id);
}

// Full order/payment detail for one hierarchy customer — same read-only
// guarantee as listHierarchyCustomers above.
async function getHierarchyCustomerHistory(userId, customerId) {
  const dist = await requireTrueDistributor(userId);
  const customerResult = await db.query(
    `SELECT u.id, u.full_name, u.email, u.phone, cp.business_name, cp.assigned_distributor_id
     FROM users u JOIN customer_profiles cp ON cp.user_id = u.id
     WHERE u.id = $1 AND u.deleted_at IS NULL AND u.role = 'customer'`,
    [customerId]
  );
  if (customerResult.rows.length === 0) throw new ApiError(404, "Customer not found");
  const customer = customerResult.rows[0];

  let inHierarchy = customer.assigned_distributor_id === dist.id;
  if (!inHierarchy && customer.assigned_distributor_id) {
    const repCheck = await db.query(
      `SELECT 1 FROM distributors WHERE id = $1 AND registered_by_distributor_id = $2`,
      [customer.assigned_distributor_id, dist.id]
    );
    inHierarchy = repCheck.rows.length > 0;
  }
  if (!inHierarchy) throw new ApiError(403, "This customer isn't in your hierarchy");

  const ordersResult = await db.query(
    `SELECT o.id, o.order_number, o.status, o.total_amount, o.created_at,
            COALESCE(
              (SELECT SUM(amount) FROM order_payments WHERE order_id = o.id AND status = 'successful'),
              0
            ) AS paid_amount,
            COALESCE(
              (SELECT json_agg(json_build_object(
                 'productName', pr.name, 'size', v.size, 'quantity', oi.quantity,
                 'unitPrice', oi.unit_price, 'lineTotal', oi.line_total
               ) ORDER BY pr.name)
               FROM order_items oi
               JOIN products pr ON pr.id = oi.product_id
               LEFT JOIN product_variants v ON v.id = oi.variant_id
               WHERE oi.order_id = o.id),
              '[]'
            ) AS items
     FROM orders o
     WHERE o.customer_id = $1 AND o.deleted_at IS NULL
     ORDER BY o.created_at DESC`,
    [customerId]
  );
  const orders = ordersResult.rows.map((o) => ({
    ...o,
    payment_percent: Number(o.total_amount) > 0 ? (Number(o.paid_amount) / Number(o.total_amount)) * 100 : 0,
  }));

  return { customer, orders };
}

// Read-only visibility for a TRUE distributor (item 8) — every sales rep
// they onboarded, with summary stats (their own customer count + revenue
// from those customers' orders). No approval/suspend/remove action lives
// here — that stays exclusively admin-controlled, same as customers above.
async function _hierarchySalesRepsForDistId(distId) {
  const result = await db.query(
    `SELECT d.id, u.full_name, u.email, u.phone, d.business_name, d.approval_status, u.status AS user_status,
            (SELECT COUNT(*) FROM customer_profiles cp WHERE cp.assigned_distributor_id = d.id) AS customer_count,
            COALESCE(
              (SELECT SUM(op.amount) FROM order_payments op
               JOIN orders o ON o.id = op.order_id
               WHERE o.distributor_id = d.id AND op.status = 'successful'),
              0
            ) AS total_revenue
     FROM distributors d
     JOIN users u ON u.id = d.user_id
     WHERE d.registered_by_distributor_id = $1 AND u.deleted_at IS NULL
     ORDER BY u.full_name ASC`,
    [distId]
  );
  return result.rows;
}

async function listHierarchySalesReps(userId) {
  const dist = await requireTrueDistributor(userId);
  return _hierarchySalesRepsForDistId(dist.id);
}

// Admin-only counterparts of the two above — same queries, just scoped by
// distributorId directly (no requireTrueDistributor ownership check, since
// the caller is admin, not the distributor themself). Lets the admin
// Distributors tab show a roster of who's actually in a distributor's
// hierarchy, not just their order history.
async function adminListHierarchyCustomers(distributorId) {
  const distResult = await db.query("SELECT id, distributor_type FROM distributors WHERE id = $1", [distributorId]);
  if (distResult.rows.length === 0) throw new ApiError(404, "Distributor not found");
  if (distResult.rows[0].distributor_type !== "distributor") return [];
  return _hierarchyCustomersForDistId(distributorId);
}

async function adminListHierarchySalesReps(distributorId) {
  const distResult = await db.query("SELECT id, distributor_type FROM distributors WHERE id = $1", [distributorId]);
  if (distResult.rows.length === 0) throw new ApiError(404, "Distributor not found");
  if (distResult.rows[0].distributor_type !== "distributor") return [];
  return _hierarchySalesRepsForDistId(distributorId);
}

// A sales rep's monthly target runs on THEIR OWN cycle — the same
// day-of-month they were approved, not the calendar month — since reps get
// approved all through the month, not just on the 1st. Adds `months`
// calendar months to `date`, clamping the day instead of overflowing into
// the following month (naive Date.UTC(y, m+1, 31) on a 30-day month rolls
// into March, not to Feb's last day — that bug is exactly what this avoids).
function addMonthsClamped(date, months) {
  const h = date.getUTCHours(), mi = date.getUTCMinutes(), s = date.getUTCSeconds();
  const targetFirst = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + months, 1, h, mi, s));
  const daysInTargetMonth = new Date(Date.UTC(targetFirst.getUTCFullYear(), targetFirst.getUTCMonth() + 1, 0)).getUTCDate();
  const clampedDay = Math.min(date.getUTCDate(), daysInTargetMonth);
  return new Date(Date.UTC(targetFirst.getUTCFullYear(), targetFirst.getUTCMonth(), clampedDay, h, mi, s));
}

// Every cycle from a rep's approval date up to and including the one
// containing `now` — cycle 0 is [approvedAt, approvedAt+1mo), cycle 1 is
// [approvedAt+1mo, approvedAt+2mo), etc. Returned oldest-first.
function buildApprovalCycles(approvedAt, now = new Date()) {
  const anchor = new Date(approvedAt);
  const cycles = [];
  for (let i = 0; ; i++) {
    const start = addMonthsClamped(anchor, i);
    const end = addMonthsClamped(anchor, i + 1);
    cycles.push({ index: i, start, end, isCurrent: start <= now && now < end });
    if (now < end) break;
  }
  return cycles;
}

// Admin-only. The list of a sales rep's own monthly cycles (for the picker
// that replaced the old shared year/month grid) plus which one is current.
async function listRepCycles(distributorId) {
  const result = await db.query(`SELECT approved_at FROM distributors WHERE id = $1`, [distributorId]);
  if (result.rows.length === 0) throw new ApiError(404, "Sales rep not found");
  if (!result.rows[0].approved_at) {
    throw new ApiError(400, "This sales rep has no recorded approval date yet.");
  }
  return buildApprovalCycles(result.rows[0].approved_at);
}

// Real pack math, not bottle count or order count: orders are placed in
// quarter-pack increments (24 bottles/pack for 35cl & 50cl, 12 for 1L —
// must match order.service.js's QUARTER_PACK_UNITS/packSize), so a single
// order_items row's `quantity` column is bottles, never packs on its own.
const PACK_SIZE_SQL_CASE = `CASE WHEN pv.size = '1L' THEN 12.0 ELSE 24.0 END`;

// Admin-only. A sales rep's Target Overview for one of THEIR OWN cycles
// (see buildApprovalCycles — not a shared calendar month): every order
// that's been through the monthly sweep (moved_to_target_overview_at set),
// credited to whichever cycle it actually reached 100% paid
// (paid_in_full_at) -- not when it was placed. Attribution is by
// orders.distributor_id, frozen at order-creation time, same rule as
// getCustomerHistoryForRep above -- a rep keeps credit for a sale even if
// the customer is later reassigned to someone else.
//
// Packs, not orders, are the real unit — a rep is paid per pack sold
// (target: 30 packs/cycle), and one order can be anywhere from a quarter
// pack to dozens, so counting orders as a proxy for packs (the previous
// version of this) understated or overstated every rep's actual number.
async function getTargetOverviewForRep(distributorId, cycleIndex) {
  const cycles = await listRepCycles(distributorId);
  const cycle = cycles[cycleIndex];
  if (!cycle) throw new ApiError(400, "That cycle doesn't exist for this sales rep yet.");

  const ordersResult = await db.query(
    `SELECT o.id, o.order_number, o.total_amount, o.paid_in_full_at, o.created_at,
            u.full_name AS customer_name, cp.business_name AS customer_business_name,
            COALESCE((
              SELECT SUM(oi.quantity / ${PACK_SIZE_SQL_CASE})
              FROM order_items oi JOIN product_variants pv ON pv.id = oi.variant_id
              WHERE oi.order_id = o.id
            ), 0) AS packs
     FROM orders o
     JOIN users u ON u.id = o.customer_id
     LEFT JOIN customer_profiles cp ON cp.user_id = o.customer_id
     WHERE o.distributor_id = $1
       AND o.moved_to_target_overview_at IS NOT NULL
       AND o.paid_in_full_at >= $2 AND o.paid_in_full_at < $3
       AND o.deleted_at IS NULL
     ORDER BY o.paid_in_full_at DESC`,
    [distributorId, cycle.start, cycle.end]
  );

  const orders = ordersResult.rows.map((o) => ({ ...o, packs: Number(o.packs) }));
  const totalRevenue = orders.reduce((sum, o) => sum + Number(o.total_amount), 0);
  const totalPacks = orders.reduce((sum, o) => sum + o.packs, 0);

  return {
    cycle,
    orders,
    summary: { totalOrders: orders.length, totalPacks, totalRevenue },
  };
}

// Admin-only. Every order linked to one rep (customers' orders AND the rep's
// own purchases, both carry orders.distributor_id = rep), grouped by month.
// An order sits in the month it was paid in full; if it isn't paid yet it
// sits in the month it was placed and is flagged unpaid.
async function getRepOrdersByMonth(distributorId) {
  const profile = await db.query(
    `SELECT d.id, d.user_id, u.full_name, d.business_name
     FROM distributors d JOIN users u ON u.id = d.user_id WHERE d.id = $1`,
    [distributorId]
  );
  if (profile.rows.length === 0) throw new ApiError(404, "Sales rep not found");
  const rep = profile.rows[0];

  const result = await db.query(
    `SELECT o.id, o.order_number, o.status, o.total_amount, o.created_at, o.paid_in_full_at,
            to_char(COALESCE(o.paid_in_full_at, o.created_at) AT TIME ZONE 'Africa/Lagos', 'YYYY-MM') AS month,
            u.full_name AS customer_name, cp.business_name AS customer_business_name,
            (o.customer_id = $2) AS is_own_order,
            COALESCE((SELECT SUM(amount) FROM order_payments WHERE order_id = o.id AND status = 'successful'), 0) AS paid_amount,
            COALESCE((
              SELECT SUM(oi.quantity / ${PACK_SIZE_SQL_CASE})
              FROM order_items oi JOIN product_variants pv ON pv.id = oi.variant_id
              WHERE oi.order_id = o.id
            ), 0) AS packs
     FROM orders o
     JOIN users u ON u.id = o.customer_id
     LEFT JOIN customer_profiles cp ON cp.user_id = o.customer_id
     WHERE o.distributor_id = $1 AND o.deleted_at IS NULL AND o.status <> 'cancelled'
     ORDER BY COALESCE(o.paid_in_full_at, o.created_at) DESC`,
    [distributorId, rep.user_id]
  );

  const months = new Map();
  for (const r of result.rows) {
    const order = {
      ...r,
      packs: Number(r.packs),
      paid_in_full: !!r.paid_in_full_at,
      payment_percent: Number(r.total_amount) > 0 ? (Number(r.paid_amount) / Number(r.total_amount)) * 100 : 0,
    };
    if (!months.has(r.month)) {
      months.set(r.month, { month: r.month, orders: [], totalOrders: 0, paidInFullOrders: 0, ownOrders: 0, packs: 0, orderedValue: 0, paidValue: 0 });
    }
    const m = months.get(r.month);
    m.orders.push(order);
    m.totalOrders += 1;
    if (order.paid_in_full) m.paidInFullOrders += 1;
    if (order.is_own_order) m.ownOrders += 1;
    m.packs += order.packs;
    m.orderedValue += Number(order.total_amount);
    m.paidValue += Number(order.paid_amount);
  }
  return { rep, months: [...months.values()] };
}

// Nudges a customer to complete payment on an order — the sales rep's
// "Ping" action in Track Record. Reuses the existing generic notify();
// channel "email" falls back to SMS automatically for a phone-only
// customer (same effectiveChannel logic every other notification uses).
async function pingCustomer(userId, customerId, orderId) {
  const distributorId = await requireSalesRepDistributorId(userId);

  const orderResult = await db.query(
    `SELECT order_number FROM orders WHERE id = $1 AND customer_id = $2 AND distributor_id = $3 AND deleted_at IS NULL`,
    [orderId, customerId, distributorId]
  );
  if (orderResult.rows.length === 0) throw new ApiError(404, "Order not found for this customer");

  const customerResult = await db.query(`SELECT full_name FROM users WHERE id = $1`, [customerId]);
  if (customerResult.rows.length === 0) throw new ApiError(404, "Customer not found");

  await notify({
    userId: customerId,
    type: "payment_reminder",
    channel: "email",
    message: `Hi ${customerResult.rows[0].full_name}, this is Lumine. You have an outstanding balance on order ${orderResult.rows[0].order_number}. Please complete payment soon to keep your account in good standing. Thank you!`,
  });
}

// Everything currently in the trash — customers, sales reps, and
// distributors together, admin-only. Nothing here is destroyed; this is
// purely a visibility view.
async function listTrash() {
  const result = await db.query(
    `SELECT u.id, u.full_name, u.email, u.phone, u.role, u.deleted_at,
            d.business_name AS distributor_business_name, d.distributor_type,
            cp.business_name AS customer_business_name
     FROM users u
     LEFT JOIN distributors d ON d.user_id = u.id
     LEFT JOIN customer_profiles cp ON cp.user_id = u.id
     WHERE u.deleted_at IS NOT NULL
     ORDER BY u.deleted_at DESC`
  );
  return result.rows;
}

// Admin-only. Reverses a soft-delete for any role (customer, distributor,
// sales rep) — the operation itself doesn't need to be role-specific.
// Checks first whether a newer account has since taken the same email or
// phone (the partial-unique index only applies to non-deleted rows, so
// that's allowed to happen once this one's gone) — restoring would violate
// that index, so this rejects clearly instead of letting the UPDATE throw
// a raw DB error.
async function restoreUser(userId) {
  const userResult = await db.query(`SELECT id, email, phone, deleted_at FROM users WHERE id = $1`, [userId]);
  if (userResult.rows.length === 0) throw new ApiError(404, "User not found");
  const user = userResult.rows[0];
  if (!user.deleted_at) throw new ApiError(400, "User is not deleted");

  const conflict = await db.query(
    `SELECT id FROM users WHERE (email = $1 OR phone = $2) AND deleted_at IS NULL AND id != $3`,
    [user.email, user.phone, userId]
  );
  if (conflict.rows.length > 0) {
    throw new ApiError(
      409,
      "Can't restore — a newer account already uses this email or phone. Remove or change that account first."
    );
  }

  const result = await db.query(`UPDATE users SET deleted_at = NULL WHERE id = $1 RETURNING id`, [userId]);
  return result.rows[0];
}

module.exports = {
  listDistributors,
  approveDistributor,
  rejectDistributor,
  suspendDistributor,
  changeDistributorType,
  reassignSalesRep,
  auditHierarchyLinks,
  adminListAllSalesReps,
  listTerritories,
  createTerritory,
  getReferralInfo,
  getDistributorHistory,
  listMyCustomers,
  listTrackRecordCustomers,
  getCustomerHistoryForRep,
  getTargetOverviewForRep,
  getRepOrdersByMonth,
  listRepCycles,
  pingCustomer,
  removeDistributor,
  listTrash,
  restoreUser,
  registerCustomerForRep,
  registerSalesRepForDistributor,
  listBanks,
  resolveBankAccount,
  createSubaccountForDistributor,
  getPayoutAccountStatus,
  listHierarchyCustomers,
  getHierarchyCustomerHistory,
  listHierarchySalesReps,
  adminListHierarchyCustomers,
  adminListHierarchySalesReps,
};
