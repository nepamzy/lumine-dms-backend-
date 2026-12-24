const db = require("../../config/db");
const ApiError = require("../../utils/ApiError");
const { reserveStockFEFO, resolveTierPrice } = require("../products/product.service");
const { notify, notifyOrderCreated, notifyDistributorAssigned, notifyOutForDelivery, notifyPaymentSuccess, notifyAdminOrderPlaced, notifyAdminPaymentReceived, notifyPaymentReversed, notifyAdminPaymentReversed, notifyOrderCancelled, notifyOrderEdited, notifyShortfallRecorded } = require("../notifications/notification.service");

function generateOrderNumber() {
  const datePart = new Date().toISOString().slice(0, 10).replace(/-/g, "");
  const randomPart = Math.floor(1000 + Math.random() * 9000);
  return `LUM-${datePart}-${randomPart}`;
}

const PRODUCTION_DELAY_HOURS = 48;
// First-installment floors — only the FIRST successful payment on an order
// needs to clear this; once it has, later top-ups can be any amount.
const CUSTOMER_FIRST_PAYMENT_MIN_PERCENT = 60;
// Distributor first-payment floor is graduated, not a flat constant — see
// getDistributorFirstPaymentMinPercent below. Anyone whose distributor
// account already existed before this update shipped is "old" and gets the
// relaxed 65% floor immediately; anyone joining after it starts at the
// stricter 85% and graduates down to 65% once they've completed 10 batches
// of purchase (their own orders) on the platform.
const NEW_DISTRIBUTOR_CUTOFF = new Date("2026-09-28T00:00:00Z");
const NEW_DISTRIBUTOR_FIRST_PAYMENT_MIN_PERCENT = 85;
const OLD_DISTRIBUTOR_FIRST_PAYMENT_MIN_PERCENT = 65;
const NEW_DISTRIBUTOR_GRADUATION_ORDER_COUNT = 10;
// Every buyer type — customer, distributor, or sales rep buying for
// themselves — must reach 100% paid on every existing order before placing
// another. Distributors previously got an 85% carve-out here, which is
// exactly what let a new order go out while real money was still owed.
const NEXT_ORDER_MIN_PERCENT = 100;
// Minimum orderable increment. Was half-pack only; customers asked for a
// smaller quarter-pack option too, so this now holds quarter-pack bottle
// counts instead (half of the old half-pack values) — a half-pack order is
// still perfectly valid, it's just 2 quarter-pack units instead of 1.
const QUARTER_PACK_UNITS = { "35cl": 6, "50cl": 6, "1L": 3 }; // must match frontend src/utils/packSizes.js

// What some bottles on an order cost, in whole naira. The price of one bottle is
// kept to the kobo, so a ₦22,000 pack of 24 is stored as ₦916.67 and adds back
// up to ₦22,000.08. Going through the pack price, which is always whole naira,
// keeps those odd kobo out of the total.
function bottlesInNaira(unitPrice, size, quantity) {
  const packSize = (QUARTER_PACK_UNITS[size] || 1) * 4;
  const packPrice = Math.round(Number(unitPrice) * packSize);
  return Math.round((packPrice * quantity) / packSize);
}

// A buyer's order-level "kind" for pricing/payment-rule purposes, derived
// from the raw role + distributor_type columns joined onto an order row
// (aliased as buyer_role / buyer_distributor_type everywhere this is used).
function resolveBuyerKindFromRow(row) {
  if (row.buyer_role === "distributor" && row.buyer_distributor_type === "sales_rep") return "salesRepSelf";
  if (row.buyer_role === "distributor") return "distributor";
  return "customer";
}
const EXPIRY_WINDOW_DAYS = 50; // set on the order the moment it's confirmed "on transport"
const EXPIRY_RED_DAYS = 35; // <= this many days left = red (close to expiring)
const EXPIRY_YELLOW_DAYS = 40; // <= this many days left (and > red) = yellow (worth watching)

const VALID_TRANSITIONS = {
  pending: ["paid", "cancelled"],
  paid: ["processing", "cancelled"],
  processing: ["out_for_delivery", "cancelled"],
  out_for_delivery: ["delivered"],
  delivered: [],
  cancelled: [],
};

// Picks the first approved SALES REP (never a true distributor — customers
// are never attached to distributors) whose territory matches the
// customer's state. Falls back to unassigned (admin can assign manually)
// if no match is found — never blocks order creation on this.
async function findDistributorForState(client, state) {
  const result = await client.query(
    `SELECT d.id FROM distributors d
     JOIN territories t ON t.id = d.territory_id
     WHERE t.state = $1 AND d.approval_status = 'approved' AND d.distributor_type = 'sales_rep'
     LIMIT 1`,
    [state]
  );
  return result.rows[0]?.id || null;
}

// A buyer can be: a real customer, a "true" distributor buying for
// themselves, or (new) a sales rep buying for THEIR OWN personal order —
// distinct from a sales rep placing an order on a customer's behalf.
// Returns { id, state, kind: 'customer'|'distributor'|'salesRepSelf' }.
async function resolveBuyer(client, buyerId, { allowRegisteredCustomer = false } = {}) {
  const result = await client.query(
    `SELECT u.id, u.state, u.role, d.id AS distributor_row_id, d.distributor_type, cp.registered_by_distributor_id
     FROM users u
     LEFT JOIN distributors d ON d.user_id = u.id
     LEFT JOIN customer_profiles cp ON cp.user_id = u.id
     WHERE u.id = $1`,
    [buyerId]
  );
  if (result.rows.length === 0) throw new ApiError(404, "Buyer not found");
  const row = result.rows[0];

  // Customers a sales rep registered directly (no-Android-phone provision)
  // are contact records only — orders for them are always the sales rep's
  // OWN order (self-order), never placed "on behalf of" this record.
  // Updated: the rep/distributor who registered them (or admin) CAN now book
  // orders for them — createOrder passes allowRegisteredCustomer only when
  // someone else is placing the order, and its assignment check then makes
  // sure that someone is the customer's own rep (or admin).
  if (row.role === "customer" && row.registered_by_distributor_id && !allowRegisteredCustomer) {
    throw new ApiError(
      400,
      "This customer was registered by a sales rep and can't receive orders directly — place this as your own order instead."
    );
  }

  if (row.role === "customer") return { id: row.id, state: row.state, kind: "customer" };
  if (row.role === "distributor" && row.distributor_type === "distributor") {
    return { id: row.id, state: row.state, kind: "distributor", distributorRowId: row.distributor_row_id };
  }
  if (row.role === "distributor" && row.distributor_type === "sales_rep") {
    return { id: row.id, state: row.state, kind: "salesRepSelf", distributorRowId: row.distributor_row_id };
  }
  throw new ApiError(403, "Only customers and distributors can place their own orders");
}

// Blocks placing a new order until every one of the buyer's existing
// orders is fully (100%) paid — applies the same way to customers, true
// distributors, and sales reps buying for themselves.
async function assertCanPlaceOrder(client, buyerId) {
  const result = await client.query(
    `SELECT o.id, o.order_number, o.total_amount,
            COALESCE((SELECT SUM(amount) FROM order_payments WHERE order_id = o.id AND status = 'successful'), 0) AS paid
     FROM orders o
     WHERE o.customer_id = $1 AND o.status != 'cancelled' AND o.deleted_at IS NULL`,
    [buyerId]
  );

  for (const row of result.rows) {
    const percent = Number(row.total_amount) > 0 ? (Number(row.paid) / Number(row.total_amount)) * 100 : 100;
    if (percent < NEXT_ORDER_MIN_PERCENT) {
      throw new ApiError(
        400,
        `You have an unpaid order (${row.order_number}) at ${percent.toFixed(0)}% paid. ` +
          `It must be fully paid (100%) before you can place a new order.`
      );
    }
  }
}

// Validates + prices a set of { variantId, quantity } items and reserves
// FEFO stock for them. Shared by createOrder (new orders) and
// editOrderItems (amending an existing pre-production order) so both
// always price and reserve stock identically.
//
// IMPORTANT: for a distributor, the bulk-discount tier is picked ONCE using
// the TOTAL pack count across every item in the order (all products/sizes
// combined) — not each item's own individual pack count. That single tier
// then applies to every line, each at its own product/size price within
// that tier. This needed two passes: first tally every item's own pack
// count to get the order-wide total, then price everything against it.
async function buildOrderItemRows(client, buyer, items, { allowUnavailableVariantIds = [] } = {}) {
  let totalAmount = 0;
  let totalPacks = 0;
  const orderItemRows = []; // { productId, variantId, batchId, quantity, unitPrice }
  const resolvedItems = []; // pass-1 output, reused in pass 2 to avoid re-querying

  // Pass 1 — validate every item and tally the order-wide pack count
  for (const item of items) {
    if (!item.variantId || !item.quantity || item.quantity <= 0) {
      throw new ApiError(400, "Each item needs a valid variantId and quantity > 0");
    }

    const variantResult = await client.query(
      `SELECT v.id AS variant_id, v.product_id, v.size, v.pack_price, v.is_available, p.is_active, p.name AS product_name
       FROM product_variants v
       JOIN products p ON p.id = v.product_id
       WHERE v.id = $1`,
      [item.variantId]
    );
    if (variantResult.rows.length === 0) {
      throw new ApiError(404, `Variant ${item.variantId} not found`);
    }
    const variant = variantResult.rows[0];
    if (!variant.is_active) {
      throw new ApiError(400, `This product is no longer available`);
    }
    // A size admin has switched off. An existing order being edited may keep
    // lines it already had; nothing new of that size can be added.
    if (variant.is_available === false && !allowUnavailableVariantIds.includes(String(item.variantId))) {
      throw new ApiError(
        400,
        `${variant.product_name} ${variant.size} is not available right now. Please get in touch with the team to know when it will be.`
      );
    }
    if (variant.pack_price == null) {
      throw new ApiError(400, `No price configured for this product yet`);
    }

    // Orders are placed in quarter-pack increments — never single bottles.
    // 50cl/35cl come 24 to a pack (quarter = 6); 1L comes 12 to a pack
    // (quarter = 3). This is the smallest unit a customer can order.
    const quarterPackUnit = QUARTER_PACK_UNITS[variant.size] || 1;
    if (item.quantity % quarterPackUnit !== 0) {
      throw new ApiError(
        400,
        `${variant.size} must be ordered in quarter-pack increments of ${quarterPackUnit} bottles`
      );
    }

    const packSize = quarterPackUnit * 4;
    const packs = item.quantity / packSize;
    totalPacks += packs;

    resolvedItems.push({ item, variant, packSize, packs });
  }

  const SALES_REP_MAX_PACKS = 5;
  if (buyer.kind === "salesRepSelf" && totalPacks > SALES_REP_MAX_PACKS) {
    throw new ApiError(
      400,
      `Sales rep orders are capped at ${SALES_REP_MAX_PACKS} packs total across all products (this order is ${totalPacks} packs).`
    );
  }

  // Pass 2 — price every item against the ORDER-WIDE total pack count
  for (const { item, variant, packSize } of resolvedItems) {
    // Pricing is per PACK. Customers and sales reps always pay the flat
    // pack price — no discount, ever. Only a true distributor buying for
    // themselves gets the bulk tier discount, and that tier is chosen
    // using the combined pack count of the WHOLE order, not this item alone.
    let pricePerPack = Number(variant.pack_price);

    // Owner's live-payment test account: when TEST_PRICE_USER_ID is set, that
    // ONE user can buy exactly a half pack (12 bottles) of Full Cream 35cl for
    // N300 total, so a real Paystack payment can be tried cheaply. Everyone
    // else is untouched. Remove the env var to switch it off.
    if (
      process.env.TEST_PRICE_USER_ID &&
      buyer.id === process.env.TEST_PRICE_USER_ID &&
      variant.size === "35cl" &&
      String(variant.product_name).toUpperCase() === "FULL CREAM" &&
      item.quantity === 12
    ) {
      pricePerPack = 600; // 24 bottles/pack -> N25 a bottle -> N300 for 12
    }

    if (buyer.kind === "distributor") {
      const tiers = await client.query(`SELECT min_qty, price FROM price_tiers WHERE variant_id = $1`, [
        item.variantId,
      ]);
      pricePerPack = resolveTierPrice(tiers.rows, totalPacks) ?? pricePerPack;
    }

    const unitPrice = pricePerPack / packSize;

    // FEFO reservation — may split across multiple batches if needed
    const allocations = await reserveStockFEFO(client, variant.product_id, item.quantity);

    for (const allocation of allocations) {
      orderItemRows.push({
        productId: variant.product_id,
        variantId: item.variantId,
        batchId: allocation.batchId,
        quantity: allocation.quantity,
        unitPrice,
      });
      totalAmount += allocation.quantity * unitPrice;
    }
  }

  return { orderItemRows, totalAmount };
}

// Resolves which TRUE distributor (if any) this order's buyer chain
// ultimately belongs to — used for Paystack split routing (payment.service's
// initializePaystackPayment) and the admin Normal vs Distributor Orders
// split. Frozen onto the order at creation time; a later reassignment never
// retroactively reclassifies an already-placed order, same philosophy as
// the existing Target Overview attribution.
//   - A customer whose home distributor (their actual assigned_distributor_id,
//     passed in as `homeDistributorId`) IS a true distributor -> that distributor.
//   - A customer whose home distributor is a sales rep -> that rep's own
//     parent (whoever onboarded the rep), if any, else null.
//   - A sales rep buying for themselves -> their own parent distributor, if any.
//   - A true distributor buying for themselves -> always null; they deal
//     directly with the business, so splits never apply to their own order.
async function resolveRegisteredUnderDistributor(client, buyer, homeDistributorId) {
  if (buyer.kind === "distributor") return null;

  if (buyer.kind === "salesRepSelf") {
    if (!buyer.distributorRowId) return null;
    const result = await client.query(
      `SELECT registered_by_distributor_id FROM distributors WHERE id = $1`,
      [buyer.distributorRowId]
    );
    return result.rows[0]?.registered_by_distributor_id || null;
  }

  // buyer.kind === "customer"
  if (!homeDistributorId) return null;
  const homeResult = await client.query(
    `SELECT distributor_type, registered_by_distributor_id FROM distributors WHERE id = $1`,
    [homeDistributorId]
  );
  const home = homeResult.rows[0];
  if (!home) return null;
  if (home.distributor_type === "distributor") return homeDistributorId;
  return home.registered_by_distributor_id || null;
}

async function createOrder(buyerId, items, { placedByUserId } = {}) {
  if (!Array.isArray(items) || items.length === 0) {
    throw new ApiError(400, "Order must contain at least one item");
  }

  const client = await db.pool.connect();
  try {
    await client.query("BEGIN");

    const buyer = await resolveBuyer(client, buyerId, {
      allowRegisteredCustomer: !!(placedByUserId && placedByUserId !== buyerId),
    });

    // If a sales rep OR a true distributor is placing this order on the
    // customer's behalf, confirm the customer is actually assigned to them
    // first. No distributor_type restriction here — a true distributor gets
    // the exact same on-behalf-of ordering rights a sales rep already had,
    // for any customer assigned to them (however that assignment happened:
    // direct registration, referral, or auto-match).
    //
    // Admin is a separate case: they can place an order on behalf of ANY
    // buyer — a customer, a true distributor restocking, or a sales rep's
    // own order — with no assignment check at all. Admin's authority here
    // isn't scoped to a hierarchy the way a distributor's on-behalf-of
    // rights are; same "admin's word is authoritative for every user type"
    // principle as validateAdminPaymentAmount.
    if (placedByUserId && placedByUserId !== buyerId) {
      const placerResult = await client.query("SELECT role FROM users WHERE id = $1", [placedByUserId]);
      const placerIsAdmin = placerResult.rows[0]?.role === "admin";

      if (!placerIsAdmin) {
        if (buyer.kind !== "customer") {
          throw new ApiError(400, "Orders can only be placed on behalf of a customer");
        }
        const assignedCheck = await client.query(
          `SELECT 1 FROM customer_profiles cp
           JOIN distributors d ON d.id = cp.assigned_distributor_id
           WHERE cp.user_id = $1 AND d.user_id = $2`,
          [buyerId, placedByUserId]
        );
        if (assignedCheck.rows.length === 0) {
          throw new ApiError(403, "You can only place orders for customers assigned to you");
        }
      }
    }

    await assertCanPlaceOrder(client, buyer.id);

    const customer = buyer; // kept as `customer` below to minimize diff noise

    const { orderItemRows, totalAmount } = await buildOrderItemRows(client, buyer, items);

    // orders.distributor_id means two different things depending on who's
    // buying: for a CUSTOMER it's the sales rep assigned to deliver/route
    // this order (looked up via their assignment, below). For a true
    // DISTRIBUTOR buying for themselves, there's no separate deliverer —
    // the order IS their own activity, so this is set to their own
    // distributor row instead. Leaving it null in that case (the previous
    // behavior) silently hid self-placed orders from the admin's
    // per-distributor history tab, even though the order was clearly
    // theirs. (Deliberately NOT extended to a sales rep's own personal
    // order — that would make their own purchase count as a customer sale
    // toward their Target Overview, which reads the same distributor_id
    // column, and that's a separate policy call this bug report didn't ask
    // for.)
    let distributorId = null;
    if (customer.kind === "customer") {
      // Use the customer's ACTUAL assigned sales rep (set at
      // registration/referral time) so every order they place — whether
      // they click it themselves or their sales rep places it on their
      // behalf — always routes to the same rep. Only fall back to a fresh
      // state-based match if they somehow have no assignment yet.
      const assignedResult = await client.query(
        `SELECT assigned_distributor_id FROM customer_profiles WHERE user_id = $1`,
        [buyer.id]
      );
      distributorId = assignedResult.rows[0]?.assigned_distributor_id || null;
      if (!distributorId) {
        distributorId = await findDistributorForState(client, customer.state);
      }
    } else if (customer.kind === "distributor" || customer.kind === "salesRepSelf") {
      // A sales rep's own purchase is linked to their own row too, so it
      // shows under them in Sales Monitor and counts toward their Target
      // Overview (the owner asked for own orders to count).
      distributorId = customer.distributorRowId || null;
    }

    const registeredUnderDistributorId = await resolveRegisteredUnderDistributor(client, customer, distributorId);

    const orderNumber = generateOrderNumber();

    const orderResult = await client.query(
      `INSERT INTO orders (order_number, customer_id, distributor_id, status, total_amount, placed_by_user_id, registered_under_distributor_id)
       VALUES ($1, $2, $3, 'pending', $4, $5, $6) RETURNING *`,
      [orderNumber, buyer.id, distributorId, totalAmount, placedByUserId || buyer.id, registeredUnderDistributorId]
    );
    const order = orderResult.rows[0];

   for (const row of orderItemRows) {
      await client.query(
        `INSERT INTO order_items (order_id, product_id, variant_id, batch_id, quantity, unit_price)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [order.id, row.productId, row.variantId, row.batchId, row.quantity, row.unitPrice]
      );
    }
    await client.query("COMMIT");
    const fullOrder = await getOrderById(order.id);

    // Notifications are fire-and-forget side effects — never let them
    // delay the response or roll back an already-committed order.
    notifyOrderCreated(fullOrder, buyer.id).catch(() => {});
    notifyAdminOrderPlaced(fullOrder, fullOrder.customer_name).catch(() => {});
    if (distributorId) {
      db.query("SELECT user_id FROM distributors WHERE id = $1", [distributorId])
        .then((r) => {
          if (r.rows[0]) notifyDistributorAssigned(fullOrder.order_number, r.rows[0].user_id);
        })
        .catch(() => {});
    }

    return fullOrder;
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
}

async function getPaymentSummary(orderId, totalAmount) {
  const result = await db.query(
    `SELECT id, amount, status, recorded_by, note, recorded_at, paystack_reference,
            reversed_at, reversal_reason,
            (SELECT full_name FROM users WHERE id = order_payments.recorded_by) AS recorded_by_name,
            (SELECT full_name FROM users WHERE id = order_payments.reversed_by) AS reversed_by_name
     FROM order_payments WHERE order_id = $1 ORDER BY recorded_at ASC`,
    [orderId]
  );
  // Only Paystack-confirmed payments count toward the total — a 'pending'
  // row (checkout started but not yet confirmed) or 'failed' one never
  // counts, no matter what amount was entered.
  const totalPaid = result.rows
    .filter((p) => p.status === "successful")
    .reduce((sum, p) => sum + Number(p.amount), 0);
  const percent = Number(totalAmount) > 0 ? (totalPaid / Number(totalAmount)) * 100 : 0;
  return { totalPaid, percent, payments: result.rows };
}

// Shared validation for any payment attempt — used both by the (legacy)
// manual logPayment and the real Paystack initialize flow. Throws if the
// amount isn't allowed; returns nothing if it's fine.
// Graduated first-payment floor for a distributor buyer — see the constants
// above for the policy. order.customer_id is the distributor's own user id
// when this is their own order (buyerKind === "distributor").
async function getDistributorFirstPaymentMinPercent(order) {
  const distResult = await db.query(`SELECT created_at FROM distributors WHERE user_id = $1`, [order.customer_id]);
  const dist = distResult.rows[0];
  if (!dist || new Date(dist.created_at) < NEW_DISTRIBUTOR_CUTOFF) {
    return OLD_DISTRIBUTOR_FIRST_PAYMENT_MIN_PERCENT;
  }

  const countResult = await db.query(
    `SELECT COUNT(*) FROM orders WHERE customer_id = $1 AND id != $2 AND status != 'cancelled' AND deleted_at IS NULL`,
    [order.customer_id, order.id]
  );
  const batchesPurchased = Number(countResult.rows[0].count);
  return batchesPurchased >= NEW_DISTRIBUTOR_GRADUATION_ORDER_COUNT
    ? OLD_DISTRIBUTOR_FIRST_PAYMENT_MIN_PERCENT
    : NEW_DISTRIBUTOR_FIRST_PAYMENT_MIN_PERCENT;
}

// Per-account exceptions to the "sales reps pay their own order 100% upfront"
// rule: user id -> minimum first-payment percent. Christiana (Okoli
// Christiana Uzoamaka) may pay in two parts, first payment at least 80%.
const SALES_REP_INSTALLMENT_EXCEPTIONS = {
  "fdd72fc6-5185-44ae-a945-9c5087ad7fca": 80,
};

async function validatePaymentAmount(order, amount) {
  if (!(amount > 0)) throw new ApiError(400, "Payment amount must be greater than zero");
  if (order.payment.totalPaid >= Number(order.total_amount)) {
    throw new ApiError(400, "This order is already fully paid");
  }

  const remaining = Number(order.total_amount) - order.payment.totalPaid;
  if (Number(amount) > remaining) {
    throw new ApiError(400, `Payment amount can't exceed the remaining balance of ₦${remaining.toLocaleString()}`);
  }

  const wouldBeTotal = order.payment.totalPaid + Number(amount);
  const wouldCompleteOrder = wouldBeTotal >= Number(order.total_amount);

  // A sales rep's own personal order must be paid 100% upfront — no
  // partial/installment payments at all, ever. Any amount that wouldn't
  // fully settle the order is rejected outright.
  const repException = order.buyerKind === "salesRepSelf" ? SALES_REP_INSTALLMENT_EXCEPTIONS[order.customer_id] : null;
  if (repException && !wouldCompleteOrder && order.payment.totalPaid === 0) {
    const minPayment = (repException / 100) * Number(order.total_amount);
    if (Number(amount) < minPayment) {
      throw new ApiError(
        400,
        `Your first payment on this order must be at least ${repException}% of the total (₦${minPayment.toLocaleString()}) unless it completes the order.`
      );
    }
  } else if (order.buyerKind === "salesRepSelf" && !wouldCompleteOrder && !repException) {
    throw new ApiError(
      400,
      "Sales rep orders must be paid in full upfront — partial payments aren't allowed on this order type."
    );
  }

  // Customers and distributors can both pay in installments, but the FIRST
  // successful payment on the order must clear a minimum floor (60% for a
  // customer, graduated 65-85% for a distributor — see
  // getDistributorFirstPaymentMinPercent) — once that's in, later top-ups
  // can be any amount at all, no floor applies to them.
  const isFirstPayment = order.payment.totalPaid === 0;
  if (isFirstPayment && !wouldCompleteOrder && order.buyerKind !== "salesRepSelf") {
    const minPercent =
      order.buyerKind === "distributor"
        ? await getDistributorFirstPaymentMinPercent(order)
        : CUSTOMER_FIRST_PAYMENT_MIN_PERCENT;
    const minPayment = (minPercent / 100) * Number(order.total_amount);
    if (Number(amount) < minPayment) {
      throw new ApiError(
        400,
        `Your first payment on this order must be at least ${minPercent}% of the total (₦${minPayment.toLocaleString()}) unless it completes the order.`
      );
    }
  }
}

// Placed and in-production are derived, never stored: placed = the order
// exists; production = 48 hours have passed since creation, regardless of
// payment status. Transport and received are manual, stored ticks.
function computeStage(order, buyerKind) {
  const hoursSincePlaced = (Date.now() - new Date(order.created_at).getTime()) / (1000 * 60 * 60);
  const production = hoursSincePlaced >= PRODUCTION_DELAY_HOURS;
  const transport = !!order.transport_confirmed_at;

  const received =
    buyerKind === "distributor" || buyerKind === "salesRepSelf"
      ? {
          admin: !!order.received_confirmed_admin_at,
          buyer: !!order.received_confirmed_buyer_at,
          allDone: !!order.received_confirmed_admin_at && !!order.received_confirmed_buyer_at,
        }
      : {
          admin: !!order.received_confirmed_admin_at,
          staff: !!order.received_confirmed_staff_at,
          buyer: !!order.received_confirmed_buyer_at,
          allDone:
            !!order.received_confirmed_admin_at &&
            !!order.received_confirmed_staff_at &&
            !!order.received_confirmed_buyer_at,
        };

  return { placed: true, production, transport, received };
}

// includeDeleted lets the trash/restore flow (admin-only) still look up a
// soft-deleted order by ID. Every other caller leaves this false, which is
// what keeps a deleted order from being viewable/mutable through any of the
// functions below that go through this lookup.
async function getOrderById(id, { includeDeleted = false } = {}) {
  const orderResult = await db.query(
    `SELECT o.*, u.role AS buyer_role, d.distributor_type AS buyer_distributor_type,
            u.full_name AS customer_name, u.email AS customer_email, u.phone AS customer_phone,
            COALESCE(NULLIF(TRIM(ad.business_name), ''), adu.full_name) AS sales_rep_name, ad.distributor_type AS assigned_type
     FROM orders o
     JOIN users u ON u.id = o.customer_id
     LEFT JOIN distributors d ON d.user_id = u.id
     LEFT JOIN distributors ad ON ad.id = o.distributor_id
     LEFT JOIN users adu ON adu.id = ad.user_id
     WHERE o.id = $1`,
    [id]
  );
  if (orderResult.rows.length === 0) throw new ApiError(404, "Order not found");
  const order = orderResult.rows[0];
  if (order.deleted_at && !includeDeleted) throw new ApiError(404, "Order not found");
  const buyerKind = resolveBuyerKindFromRow(order);

  const itemsResult = await db.query(
    `SELECT oi.*, p.name AS product_name, p.sku, b.batch_number, b.expiry_date, v.size AS variant_size
     FROM order_items oi
     JOIN products p ON p.id = oi.product_id
     JOIN product_batches b ON b.id = oi.batch_id
     LEFT JOIN product_variants v ON v.id = oi.variant_id
     WHERE oi.order_id = $1`,
    [id]
  );

  const payment = await getPaymentSummary(id, order.total_amount);
  const stage = computeStage(order, buyerKind);
  const expiry = getExpiryInfo(order.expiry_date);
  const paymentDue = getPaymentDueInfo({ ...order, payment });

  // Surfaced so the frontend's "your first payment must be at least X%"
  // hint stays accurate under the graduated distributor floor (old
  // distributor vs new-and-not-yet-graduated) instead of a hardcoded 85%.
  // Only computed when it'd actually be shown — no payment landed yet.
  let firstPaymentMinPercent = null;
  if (payment.totalPaid === 0) {
    if (buyerKind === "distributor") {
      firstPaymentMinPercent = await getDistributorFirstPaymentMinPercent(order);
    } else if (buyerKind === "customer") {
      firstPaymentMinPercent = CUSTOMER_FIRST_PAYMENT_MIN_PERCENT;
    } else if (buyerKind === "salesRepSelf" && SALES_REP_INSTALLMENT_EXCEPTIONS[order.customer_id]) {
      firstPaymentMinPercent = SALES_REP_INSTALLMENT_EXCEPTIONS[order.customer_id];
    }
  }

  return { ...order, items: itemsResult.rows, payment, stage, buyerKind, expiry, paymentDue, firstPaymentMinPercent, shortfalls: await getOrderShortfalls(id) };
}

// Customers see only their own orders; distributors see only assigned orders; admins see all
async function listOrders(user, { status } = {}) {
  const conditions = ["o.deleted_at IS NULL"];
  const values = [];
  let i = 1;
  // True for anyone viewing THEIR OWN purchases (customer, or a true
  // distributor buying for themselves) — those keep seeing an order even
  // after the monthly Target Overview sweep moves it out of the
  // admin/sales-rep working Orders list.
  let isOwnPurchaseView = false;

  if (user.role === "customer") {
    conditions.push(`o.customer_id = $${i++}`);
    values.push(user.id);
    isOwnPurchaseView = true;
  } else if (user.role === "distributor") {
    const distResult = await db.query(
      "SELECT id, distributor_type FROM distributors WHERE user_id = $1",
      [user.id]
    );
    if (distResult.rows.length === 0) throw new ApiError(404, "Distributor profile not found");
    const dist = distResult.rows[0];
    if (dist.distributor_type === "distributor") {
      // A true distributor sees their OWN purchases (always, same as a
      // customer would — never swept away), PLUS any orders they've placed
      // on behalf of a customer assigned to them (those behave like a sales
      // rep's working queue: subject to the same Target Overview sweep
      // below, since it's customer business, not the distributor's own).
      conditions.push(`(o.customer_id = $${i++} OR (o.distributor_id = $${i++} AND o.moved_to_target_overview_at IS NULL))`);
      values.push(user.id, dist.id);
      isOwnPurchaseView = true;
    } else {
      // A sales rep sees orders they're assigned to deliver, PLUS their own
      // personal orders (which never get distributor_id set to themselves —
      // see createOrder — so without this OR, a rep's own order would be
      // placeable and payable but then permanently invisible in their own
      // Orders list, since customer_id = distributor_id never matches
      // either branch on its own). Own purchases stay visible past the
      // Target Overview sweep, same as every other buyer's own purchases.
      conditions.push(`(o.customer_id = $${i++} OR (o.distributor_id = $${i++} AND o.moved_to_target_overview_at IS NULL))`);
      values.push(user.id, dist.id);
      isOwnPurchaseView = true;
    }
  }
  // admin: no filter, sees everything (except the Target Overview sweep below)

  if (!isOwnPurchaseView) {
    conditions.push("o.moved_to_target_overview_at IS NULL");
  }

  if (status) {
    conditions.push(`o.status = $${i++}`);
    values.push(status);
  }

  const where = conditions.length ? `WHERE ${conditions.join(" AND ")}` : "";
  const result = await db.query(
    `SELECT o.*, u.full_name AS customer_name, u.state AS customer_state, u.role AS buyer_role,
            COALESCE(rud.business_name, rudu.full_name) AS registered_under_distributor_name,
            COALESCE(NULLIF(TRIM(ad.business_name), ''), adu.full_name) AS sales_rep_name, ad.distributor_type AS assigned_type,
            COALESCE((SELECT SUM(amount) FROM order_payments WHERE order_id = o.id AND status = 'successful'), 0) AS paid_amount
     FROM orders o
     JOIN users u ON u.id = o.customer_id
     LEFT JOIN distributors rud ON rud.id = o.registered_under_distributor_id
     LEFT JOIN users rudu ON rudu.id = rud.user_id
     LEFT JOIN distributors ad ON ad.id = o.distributor_id
     LEFT JOIN users adu ON adu.id = ad.user_id
     ${where}
     ORDER BY o.created_at DESC`,
    values
  );
  return result.rows.map((row) => ({
    ...row,
    buyerKind: resolveBuyerKindFromRow(row),
    paymentPercent: Number(row.total_amount) > 0 ? (Number(row.paid_amount) / Number(row.total_amount)) * 100 : 0,
  }));
}

// Who may open an order: Lumine's admins, the person it belongs to, and the
// people who look after that person. For a sales rep that means orders they
// placed or handle and their own customers. A distributor also sees the
// customers of the sales reps they brought in, and those reps' own orders,
// the same people their dashboard lists.
async function assertCanAccessOrder(order, user) {
  if (user.role === "admin") return;
  if (order.customer_id === user.id) return;
  if (user.role === "distributor") {
    if (order.placed_by_user_id === user.id) return;
    const result = await db.query(
      `SELECT 1
       FROM distributors me
       LEFT JOIN customer_profiles cp ON cp.user_id = $2
       LEFT JOIN distributors rep ON rep.id = cp.assigned_distributor_id
       LEFT JOIN distributors buyer ON buyer.user_id = $2
       WHERE me.user_id = $1
         AND (me.id = $3
           OR me.id = $4
           OR cp.assigned_distributor_id = me.id
           OR cp.registered_by_distributor_id = me.id
           OR rep.registered_by_distributor_id = me.id
           OR buyer.registered_by_distributor_id = me.id)
       LIMIT 1`,
      [user.id, order.customer_id, order.distributor_id, order.registered_under_distributor_id]
    );
    if (result.rows.length > 0) return;
  }
  throw new ApiError(403, "You don't have access to this order");
}

// Same check for callers that only have the order's id. Answers "not found"
// for an order that isn't there, like getOrderById.
async function assertCanAccessOrderById(orderId, user) {
  const result = await db.query(
    `SELECT customer_id, placed_by_user_id, distributor_id, registered_under_distributor_id
     FROM orders WHERE id = $1 AND deleted_at IS NULL`,
    [orderId]
  );
  if (result.rows.length === 0) throw new ApiError(404, "Order not found");
  await assertCanAccessOrder(result.rows[0], user);
}

// Admin only: it can move an order to any next status, "cancelled" included.
async function updateStatus(orderId, newStatus, actingUser) {
  if (actingUser.role !== "admin") throw new ApiError(403, "Only admin can change an order's status");
  const order = await getOrderById(orderId);

  const allowedNext = VALID_TRANSITIONS[order.status] || [];
  if (!allowedNext.includes(newStatus)) {
    throw new ApiError(
      400,
      `Cannot move order from "${order.status}" to "${newStatus}"`
    );
  }

  const result = await db.query(
    `UPDATE orders SET status = $1, updated_at = now() WHERE id = $2 RETURNING *`,
    [newStatus, orderId]
  );

  if (newStatus === "out_for_delivery") {
    notifyOutForDelivery(result.rows[0], order.customer_id).catch(() => {});
  }

  return result.rows[0];
}

// Releases reserved stock back to its batches — used when an order is cancelled before payment.
// Only the customer whose order it is, or an admin, can cancel. Sales reps and
// distributors can't cancel anything, not even an order of their own (the
// owner's rule): they ask Lumine to do it.
async function cancelOrder(orderId, actingUser) {
  if (!["customer", "admin"].includes(actingUser.role)) {
    throw new ApiError(403, "Sales reps and distributors can't cancel an order. Please ask Lumine to cancel it.");
  }
  const order = await getOrderById(orderId);
  await assertCanAccessOrder(order, actingUser);

  if (!["pending", "paid"].includes(order.status)) {
    throw new ApiError(400, `Order in status "${order.status}" can no longer be cancelled`);
  }
  if (order.stage.production) {
    throw new ApiError(400, "This order has entered production and can no longer be cancelled");
  }

  const client = await db.pool.connect();
  try {
    await client.query("BEGIN");

    for (const item of order.items) {
      await client.query(
        `UPDATE product_batches SET quantity_on_hand = quantity_on_hand + $1 WHERE id = $2`,
        [item.quantity, item.batch_id]
      );
    }

    const result = await client.query(
      `UPDATE orders SET status = 'cancelled', updated_at = now() WHERE id = $1 RETURNING *`,
      [orderId]
    );

    await client.query("COMMIT");
    notifyOrderCancelled(order, order.customer_id).catch(() => {});
    return result.rows[0];
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
}

// Lets the buyer (or the sales rep who placed it on their behalf, or an
// admin) change what's in an order — but only up until it enters
// production (48hrs after creation), same cutoff as cancelOrder. Old
// reserved stock is released and the new items are priced/reserved fresh,
// using the exact same pricing logic as a brand-new order.
async function editOrderItems(orderId, items, actingUser) {
  if (!Array.isArray(items) || items.length === 0) {
    throw new ApiError(400, "Order must contain at least one item");
  }

  const client = await db.pool.connect();
  try {
    await client.query("BEGIN");

    // FOR UPDATE OF o — not a bare FOR UPDATE — because Postgres refuses to
    // lock rows from the nullable side of an outer join, and d (a buyer who
    // isn't a distributor has no matching row there) is exactly that. Only
    // the orders row actually needs locking here anyway.
    const orderResult = await client.query(
      `SELECT o.*, u.role AS buyer_role, d.distributor_type AS buyer_distributor_type
       FROM orders o
       JOIN users u ON u.id = o.customer_id
       LEFT JOIN distributors d ON d.user_id = u.id
       WHERE o.id = $1
       FOR UPDATE OF o`,
      [orderId]
    );
    if (orderResult.rows.length === 0) throw new ApiError(404, "Order not found");
    const order = orderResult.rows[0];
    if (order.deleted_at) throw new ApiError(404, "Order not found");

    const isAdmin = actingUser.role === "admin";
    const isBuyer = order.customer_id === actingUser.id;
    const isPlacer = order.placed_by_user_id === actingUser.id;
    if (!isAdmin && !isBuyer && !isPlacer) {
      throw new ApiError(403, "You don't have access to this order");
    }

    if (!["pending", "paid"].includes(order.status)) {
      throw new ApiError(400, `Order in status "${order.status}" can no longer be edited`);
    }

    const hoursSincePlaced = (Date.now() - new Date(order.created_at).getTime()) / (1000 * 60 * 60);
    if (hoursSincePlaced >= PRODUCTION_DELAY_HOURS) {
      throw new ApiError(400, "This order has entered production and can no longer be edited");
    }

    const buyerKind = resolveBuyerKindFromRow(order);

    // Release the old reservation before re-pricing/re-reserving the new items
    const oldItems = await client.query(
      `SELECT batch_id, quantity, variant_id FROM order_items WHERE order_id = $1`,
      [orderId]
    );
    const previousVariantIds = oldItems.rows.map((r) => String(r.variant_id));
    for (const item of oldItems.rows) {
      await client.query(
        `UPDATE product_batches SET quantity_on_hand = quantity_on_hand + $1 WHERE id = $2`,
        [item.quantity, item.batch_id]
      );
    }
    await client.query(`DELETE FROM order_items WHERE order_id = $1`, [orderId]);

    const { orderItemRows, totalAmount } = await buildOrderItemRows(
      client,
      { id: order.customer_id, kind: buyerKind },
      items,
      { allowUnavailableVariantIds: previousVariantIds }
    );

    for (const row of orderItemRows) {
      await client.query(
        `INSERT INTO order_items (order_id, product_id, variant_id, batch_id, quantity, unit_price)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [orderId, row.productId, row.variantId, row.batchId, row.quantity, row.unitPrice]
      );
    }

    await client.query(
      `UPDATE orders SET total_amount = $1, updated_at = now() WHERE id = $2`,
      [totalAmount, orderId]
    );

    await client.query("COMMIT");
    const updated = await getOrderById(orderId);
    notifyOrderEdited(updated, updated.customer_id).catch(() => {});
    return updated;
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
}

// Admin-only. Records units that couldn't actually be produced for this
// order — reduces the matching order_items quantities (and total_amount)
// directly, the same way editOrderItems does, but works at ANY stage
// (including well past the 48h edit cutoff, even after delivery) since a
// production shortfall is a fact about reality that doesn't care whether
// the person happened to already edit their own order in time. Logged to
// order_shortfalls for a visible "here's what changed and why" trail
// instead of the total just quietly dropping.
//
// Deliberately does NOT touch product_batches.quantity_on_hand — unlike
// cancelling/editing an order (where the reserved stock genuinely exists
// and is being freed up for someone else), a shortfall means that stock
// never actually existed to begin with. Releasing it back to the pool
// would let it be sold again for product that isn't there.
async function recordOrderShortfall(orderId, shortfallItems, actingUser, note) {
  if (actingUser.role !== "admin") throw new ApiError(403, "Only admin can record a production shortfall");
  if (!Array.isArray(shortfallItems) || shortfallItems.length === 0) {
    throw new ApiError(400, "Provide at least one item that couldn't be produced");
  }

  const client = await db.pool.connect();
  try {
    await client.query("BEGIN");

    const orderResult = await client.query(`SELECT * FROM orders WHERE id = $1 FOR UPDATE`, [orderId]);
    if (orderResult.rows.length === 0 || orderResult.rows[0].deleted_at) throw new ApiError(404, "Order not found");
    const order = orderResult.rows[0];
    if (!["pending", "paid"].includes(order.status)) {
      throw new ApiError(400, `Order in status "${order.status}" can't be adjusted for a shortfall`);
    }

    let totalShortfallAmount = 0;

    for (const { variantId, quantity } of shortfallItems) {
      if (!variantId || !(quantity > 0)) {
        throw new ApiError(400, "Each shortfall line needs a variantId and a quantity greater than zero");
      }

      const itemRows = await client.query(
        `SELECT oi.id, oi.product_id, oi.quantity, oi.unit_price, v.size
         FROM order_items oi JOIN product_variants v ON v.id = oi.variant_id
         WHERE oi.order_id = $1 AND oi.variant_id = $2 ORDER BY oi.quantity DESC`,
        [orderId, variantId]
      );
      const onOrder = itemRows.rows.reduce((sum, r) => sum + r.quantity, 0);
      if (quantity > onOrder) {
        throw new ApiError(
          400,
          `Can't record a shortfall of ${quantity} — only ${onOrder} of that item were on this order in the first place`
        );
      }

      let remaining = quantity;
      const unitPrice = Number(itemRows.rows[0].unit_price);
      const productId = itemRows.rows[0].product_id;
      for (const row of itemRows.rows) {
        if (remaining <= 0) break;
        const take = Math.min(remaining, row.quantity);
        if (take === row.quantity) {
          await client.query(`DELETE FROM order_items WHERE id = $1`, [row.id]);
        } else {
          await client.query(`UPDATE order_items SET quantity = quantity - $1 WHERE id = $2`, [take, row.id]);
        }
        remaining -= take;
      }

      const amount = bottlesInNaira(unitPrice, itemRows.rows[0].size, quantity);
      totalShortfallAmount += amount;
      await client.query(
        `INSERT INTO order_shortfalls (order_id, product_id, variant_id, quantity, unit_price, amount, note, recorded_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
        [orderId, productId, variantId, quantity, unitPrice, amount, note || null, actingUser.id]
      );
    }

    const newTotal = Math.max(0, Number(order.total_amount) - totalShortfallAmount);
    await client.query(`UPDATE orders SET total_amount = $1, updated_at = now() WHERE id = $2`, [newTotal, orderId]);

    await client.query("COMMIT");

    const updatedOrder = await getOrderById(orderId);
    const overpaidBy = Math.max(0, updatedOrder.payment.totalPaid - newTotal);
    notifyShortfallRecorded(updatedOrder, updatedOrder.customer_id, overpaidBy).catch(() => {});
    return { order: updatedOrder, overpaidBy };
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
}

async function getOrderShortfalls(orderId) {
  const result = await db.query(
    `SELECT os.*, p.name AS product_name, pv.size AS variant_size, u.full_name AS recorded_by_name
     FROM order_shortfalls os
     JOIN products p ON p.id = os.product_id
     JOIN product_variants pv ON pv.id = os.variant_id
     JOIN users u ON u.id = os.recorded_by
     WHERE os.order_id = $1
     ORDER BY os.created_at DESC`,
    [orderId]
  );
  return result.rows;
}

// Admin-only. Soft-deletes an order (never a hard DELETE — payments and
// deliveries reference orders without cascade, so a real DELETE would
// throw the moment either table has a row). If the order hadn't already
// been delivered or cancelled, its reserved stock is released back first,
// same as a cancellation, so inventory doesn't leak.
async function deleteOrder(orderId, actingUser) {
  if (actingUser.role !== "admin") throw new ApiError(403, "Only admin can delete an order");

  const order = await getOrderById(orderId);

  const client = await db.pool.connect();
  try {
    await client.query("BEGIN");

    if (!["delivered", "cancelled"].includes(order.status)) {
      for (const item of order.items) {
        await client.query(
          `UPDATE product_batches SET quantity_on_hand = quantity_on_hand + $1 WHERE id = $2`,
          [item.quantity, item.batch_id]
        );
      }
    }

    const result = await client.query(
      `UPDATE orders SET deleted_at = now(), updated_at = now() WHERE id = $1 AND deleted_at IS NULL RETURNING id`,
      [orderId]
    );
    if (result.rows.length === 0) throw new ApiError(404, "Order not found or already removed");

    await client.query("COMMIT");
    return result.rows[0];
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
}

// Admin-only. Reverses a soft-delete — does NOT attempt to automatically
// re-reserve stock, even if it was released back to the pool when this
// order was deleted (see deleteOrder above): that stock may have since
// been sold to someone else, so silently re-decrementing it here risks
// either failing unpredictably or double-booking. The caller is told
// whether stock was released so the UI can surface a manual
// "verify availability" notice instead of pretending nothing happened.
async function restoreOrder(orderId, actingUser) {
  if (actingUser.role !== "admin") throw new ApiError(403, "Only admin can restore an order");

  const order = await getOrderById(orderId, { includeDeleted: true });
  if (!order.deleted_at) throw new ApiError(400, "Order is not deleted");

  const result = await db.query(
    `UPDATE orders SET deleted_at = NULL, updated_at = now() WHERE id = $1 AND deleted_at IS NOT NULL RETURNING id`,
    [orderId]
  );
  if (result.rows.length === 0) throw new ApiError(404, "Order not found or not deleted");

  const stockWasReleased = !["delivered", "cancelled"].includes(order.status);
  return { id: result.rows[0].id, stockWasReleased };
}

// Admin-only. Everything currently in the order trash, full detail per
// row — this is what the Trash page's Orders tab shows.
async function listDeletedOrders() {
  const result = await db.query(
    `SELECT id FROM orders WHERE deleted_at IS NOT NULL ORDER BY deleted_at DESC`
  );
  const orders = [];
  for (const row of result.rows) {
    orders.push(await getOrderById(row.id, { includeDeleted: true }));
  }
  return orders;
}

async function assignDistributor(orderId, distributorId) {
  const distResult = await db.query(
    "SELECT id FROM distributors WHERE id = $1 AND approval_status = 'approved'",
    [distributorId]
  );
  if (distResult.rows.length === 0) {
    throw new ApiError(404, "Approved distributor not found");
  }

  const result = await db.query(
    `UPDATE orders SET distributor_id = $1, updated_at = now() WHERE id = $2 RETURNING *`,
    [distributorId, orderId]
  );
  if (result.rows.length === 0) throw new ApiError(404, "Order not found");
  return result.rows[0];
}

// Logs a payment toward an order. Only the buyer (whoever owns customer_id
// on this order) or an admin can log a payment. Distributor orders enforce
// a per-payment floor of 70% of the total — unless this payment is the one
// that completes the order (brings it to 100%), so a small final top-up
// isn't wrongly blocked. Customers can pay any amount, any number of times.
// Manual payment logging — kept as an admin-only escape hatch (e.g.
// reconciling a payment confirmed by other means), NOT exposed to buyers.
// Real buyer-facing payments always go through Paystack via
// initializePaystackPayment / confirmPaystackPayment below, so they only
// ever count once the money is actually confirmed received.
// Baseline sanity checks only — no role-specific floors. Used for admin's
// manual authorization, which deliberately overrides the distributor 70%
// floor and the sales-rep-must-pay-in-full-only rule: admin's word is
// authoritative for every user type, full stop.
function validateAdminPaymentAmount(order, amount) {
  if (!(amount > 0)) throw new ApiError(400, "Payment amount must be greater than zero");
  if (order.payment.totalPaid >= Number(order.total_amount)) {
    throw new ApiError(400, "This order is already fully paid");
  }
  const remaining = Number(order.total_amount) - order.payment.totalPaid;
  if (Number(amount) > remaining) {
    throw new ApiError(400, `Amount can't exceed the remaining balance of ₦${remaining.toLocaleString()}`);
  }
}

// Admin-only manual payment entry — this is the authoritative "admin's
// word surpasses Paystack" path: it marks the payment successful
// immediately, with no Paystack confirmation involved at all, and applies
// to every buyer type (customer, distributor, sales rep) equally —
// bypassing their normal payment-amount restrictions entirely. Accepts
// either a raw amount or a percentOfTotal (e.g. 40 for 40%), so admin can
// enter whichever is more convenient — percentOfTotal is converted to a
// naira amount against the order's total before validation.
async function logPayment(orderId, amount, actingUser, note, { percentOfTotal } = {}) {
  if (actingUser.role !== "admin") {
    throw new ApiError(403, "Payments must go through Paystack — only admin can log a manual entry");
  }

  const order = await getOrderById(orderId);

  let resolvedAmount = amount;
  if (percentOfTotal != null && percentOfTotal > 0) {
    resolvedAmount = (Number(percentOfTotal) / 100) * Number(order.total_amount);
  }

  validateAdminPaymentAmount(order, resolvedAmount);

  await db.query(
    `INSERT INTO order_payments (order_id, amount, recorded_by, note, status) VALUES ($1, $2, $3, $4, 'successful')`,
    [orderId, resolvedAmount, actingUser.id, note || null]
  );

  const updatedOrder = await getOrderById(orderId);
  if (order.payment.percent < 100 && updatedOrder.payment.percent >= 100) {
    await markPaidInFull(orderId);
  }
  notifyPaymentSuccess(updatedOrder, updatedOrder.customer_id).catch(() => {});
  // Same heads-up the Paystack path gives every admin, so a manually
  // recorded payment never goes unannounced.
  notifyAdminPaymentReceived(updatedOrder, resolvedAmount, { recordedBy: actingUser.full_name || "An admin" }).catch(() => {});
  return updatedOrder;
}

// Admin-only "deauthorise": undoes a payment an admin manually authorised
// by mistake (e.g. recorded on the wrong person's order, or recorded before
// the money actually arrived). Mirrors logPayment: the row is kept for the
// audit trail but flipped to 'reversed', so every total, report, rep sales
// figure and Target Overview number — which all count only status
// 'successful' — drops it automatically. If the order is no longer fully
// paid because of this, its paid-in-full stamp (and any Target Overview
// sweep) is cleared too, so it stops being credited to a month it didn't
// earn. Payments confirmed by Paystack are real money and can't be undone
// here — those go through a Paystack refund.
async function reversePayment(orderId, paymentId, actingUser, reason, { notifyBuyer = true } = {}) {
  if (actingUser.role !== "admin") throw new ApiError(403, "Only admin can deauthorise a payment");
  const cleanReason = String(reason || "").trim();
  if (cleanReason.length < 3) throw new ApiError(400, "Please give a short reason for deauthorising this payment");

  const client = await db.pool.connect();
  let reversedAmount;
  try {
    await client.query("BEGIN");
    const found = await client.query(
      `SELECT * FROM order_payments WHERE id = $1 AND order_id = $2 FOR UPDATE`,
      [paymentId, orderId]
    );
    const payment = found.rows[0];
    if (!payment) throw new ApiError(404, "Payment not found on this order");
    if (payment.status === "reversed") throw new ApiError(400, "This payment has already been deauthorised");
    if (payment.status !== "successful") {
      throw new ApiError(400, "Only a confirmed payment can be deauthorised");
    }
    if (payment.paystack_reference) {
      throw new ApiError(
        400,
        "This payment was confirmed by Paystack, so real money moved. It can't be deauthorised here — refund it from the Paystack dashboard instead."
      );
    }
    reversedAmount = Number(payment.amount);

    await client.query(
      `UPDATE order_payments
       SET status = 'reversed', reversed_at = now(), reversed_by = $2, reversal_reason = $3
       WHERE id = $1`,
      [paymentId, actingUser.id, cleanReason.slice(0, 255)]
    );

    const paid = await client.query(
      `SELECT COALESCE(SUM(amount), 0) AS paid FROM order_payments WHERE order_id = $1 AND status = 'successful'`,
      [orderId]
    );
    const orderRow = await client.query(`SELECT total_amount FROM orders WHERE id = $1`, [orderId]);
    const stillFull = Number(paid.rows[0].paid) >= Number(orderRow.rows[0].total_amount);
    if (!stillFull) {
      await client.query(
        `UPDATE orders SET paid_in_full_at = NULL, moved_to_target_overview_at = NULL, updated_at = now() WHERE id = $1`,
        [orderId]
      );
    }
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }

  const updatedOrder = await getOrderById(orderId);
  if (notifyBuyer) {
    notifyPaymentReversed(updatedOrder, updatedOrder.customer_id, reversedAmount).catch(() => {});
  }
  notifyAdminPaymentReversed(updatedOrder, reversedAmount, {
    reversedBy: actingUser.full_name || "An admin",
    reason: cleanReason,
  }).catch(() => {});
  return updatedOrder;
}

// Records the moment an order's payments first reach 100% — this is what
// determines which month it gets credited to in Target Overview, NOT the
// month it was originally placed. The IS NULL guard makes this safe to call
// more than once (e.g. if a later correction briefly dipped and re-crossed
// 100% — only the first crossing counts).
async function markPaidInFull(orderId) {
  await db.query(
    `UPDATE orders SET paid_in_full_at = now() WHERE id = $1 AND paid_in_full_at IS NULL`,
    [orderId]
  );
}

// Admin-only: moves an order to "on transport." Also stamps expiry_date =
// now + 50 days, which drives the expiry countdown shown across every role.
async function confirmTransport(orderId, actingUser) {
  if (actingUser.role !== "admin") throw new ApiError(403, "Only admin can confirm transport");

  const result = await db.query(
    `UPDATE orders
     SET transport_confirmed_at = now(),
         expiry_date = now() + ($2 || ' days')::interval,
         updated_at = now()
     WHERE id = $1 AND transport_confirmed_at IS NULL RETURNING *`,
    [orderId, EXPIRY_WINDOW_DAYS]
  );
  if (result.rows.length === 0) {
    throw new ApiError(400, "Order not found, or transport is already confirmed");
  }
  return getOrderById(orderId);
}

// Days remaining until expiry, and which color band that falls into. Red =
// closest to expiring (urgent), green = plenty of time left.
function getExpiryInfo(expiryDate) {
  if (!expiryDate) return null;
  const daysRemaining = Math.ceil((new Date(expiryDate).getTime() - Date.now()) / (1000 * 60 * 60 * 24));
  const band = daysRemaining <= EXPIRY_RED_DAYS ? "red" : daysRemaining <= EXPIRY_YELLOW_DAYS ? "yellow" : "green";
  return { daysRemaining, band };
}

// Days remaining on the customer's 2-week post-arrival payment window
// (see confirmReceived's 65% reminder). Null once the order is fully paid
// or if no reminder was ever triggered.
function getPaymentDueInfo(order) {
  if (!order.payment_due_at) return null;
  if (order.payment.percent >= 100) return null;
  const daysRemaining = Math.ceil((new Date(order.payment_due_at).getTime() - Date.now()) / (1000 * 60 * 60 * 24));
  return { dueAt: order.payment_due_at, daysRemaining, overdue: daysRemaining < 0 };
}

// Multi-party "received" confirmation. `as` lets an admin tick a box on
// someone else's behalf (e.g. the distributor's own confirmation), which is
// recorded as done-by-admin so the UI can show who actually clicked it.
async function confirmReceived(orderId, actingUser, { as } = {}) {
  const order = await getOrderById(orderId);
  const isAdmin = actingUser.role === "admin";
  const isBuyer = order.customer_id === actingUser.id;

  let column, byColumn, byUserId;

  if (as === "admin" || (!as && isAdmin)) {
    if (!isAdmin) throw new ApiError(403, "Only admin can confirm the admin box");
    column = "received_confirmed_admin_at";
  } else if (as === "staff") {
    if (order.buyerKind !== "customer") throw new ApiError(400, "This order has no staff confirmation step");
    if (!isAdmin) {
      // Confirm the actor really is this order's assigned sales rep.
      const check = await db.query(
        `SELECT 1 FROM distributors d WHERE d.id = $1 AND d.user_id = $2`,
        [order.distributor_id, actingUser.id]
      );
      if (check.rows.length === 0) throw new ApiError(403, "You're not the sales rep assigned to this order");
    }
    column = "received_confirmed_staff_at";
    byColumn = "received_confirmed_staff_by";
    byUserId = actingUser.id;
  } else if (as === "buyer") {
    if (!isAdmin && !isBuyer) throw new ApiError(403, "Only the buyer or admin can confirm this box");
    column = "received_confirmed_buyer_at";
    byColumn = "received_confirmed_buyer_by";
    byUserId = actingUser.id;
  } else if (!as && isBuyer) {
    column = "received_confirmed_buyer_at";
    byColumn = "received_confirmed_buyer_by";
    byUserId = actingUser.id;
  } else {
    throw new ApiError(400, "Unable to determine which confirmation box to tick");
  }

  const wasFirstReceivedConfirmation =
    !order.received_confirmed_admin_at && !order.received_confirmed_staff_at && !order.received_confirmed_buyer_at;

  const setClauses = [`${column} = now()`, "updated_at = now()"];
  const values = [orderId];
  if (byColumn) {
    setClauses.push(`${byColumn} = $${values.length + 1}`);
    values.push(byUserId);
  }

  // Customers must have paid at least 65% by the time the order arrives;
  // sales reps buying for themselves must have paid 100% (no partial
  // payments allowed on that order type at all). Either way, this is the
  // moment ("arrival") to remind them if they haven't.
  const PAYMENT_REMINDER_THRESHOLD_PERCENT = 65;
  const PAYMENT_REMINDER_WINDOW_DAYS = 14;
  const isCustomerShortfall =
    order.buyerKind === "customer" && order.payment.percent < PAYMENT_REMINDER_THRESHOLD_PERCENT;
  const isSalesRepShortfall = order.buyerKind === "salesRepSelf" && order.payment.percent < 100;
  const needsPaymentReminder = wasFirstReceivedConfirmation && (isCustomerShortfall || isSalesRepShortfall);

  if (needsPaymentReminder) {
    setClauses.push(`payment_due_at = now() + ($${values.length + 1} || ' days')::interval`);
    values.push(PAYMENT_REMINDER_WINDOW_DAYS);
  }

  const result = await db.query(
    `UPDATE orders SET ${setClauses.join(", ")} WHERE id = $1 RETURNING *`,
    values
  );
  if (result.rows.length === 0) throw new ApiError(404, "Order not found");

  if (needsPaymentReminder) {
    const remaining = Number(order.total_amount) - order.payment.totalPaid;
    const message = isSalesRepShortfall
      ? `Your Lumine order ${order.order_number} has arrived! Sales rep orders require 100% payment upfront — ` +
        `please pay the remaining ₦${remaining.toLocaleString()} as soon as possible from your order page. ` +
        `You won't be able to place another order until this one is fully paid.`
      : `Your Lumine order ${order.order_number} has arrived! You've paid ${order.payment.percent.toFixed(0)}% so far — ` +
        `at least ${PAYMENT_REMINDER_THRESHOLD_PERCENT}% is required upon arrival. Please pay the remaining balance ` +
        `of ₦${remaining.toLocaleString()} within the next ${PAYMENT_REMINDER_WINDOW_DAYS} days, in up to two installments, ` +
        `from your order page.`;
    notify({
      userId: order.customer_id,
      type: "payment_reminder",
      channel: "email",
      message,
    }).catch(() => {});
  }

  return getOrderById(orderId);
}

// Every order with an active expiry countdown, scoped by role:
// - admin sees everything
// - customer sees their own orders
// - sales rep sees orders they're assigned to deliver
// - true distributor sees their own orders (they're the buyer)
// Each row is enriched with customer/product names for the popup/tab display.
async function listExpiringOrders(user) {
  const conditions = ["o.expiry_date IS NOT NULL"];
  const values = [];
  let i = 1;

  if (user.role === "customer") {
    conditions.push(`o.customer_id = $${i++}`);
    values.push(user.id);
  } else if (user.role === "distributor") {
    const distResult = await db.query(
      "SELECT id, distributor_type FROM distributors WHERE user_id = $1",
      [user.id]
    );
    if (distResult.rows.length === 0) throw new ApiError(404, "Distributor profile not found");
    const dist = distResult.rows[0];
    if (dist.distributor_type === "distributor") {
      conditions.push(`o.customer_id = $${i++}`);
      values.push(user.id);
    } else {
      conditions.push(`o.distributor_id = $${i++}`);
      values.push(dist.id);
    }
  }
  // admin: no filter

  const result = await db.query(
    `SELECT o.id, o.order_number, o.expiry_date, u.full_name AS customer_name,
            (SELECT string_agg(DISTINCT p.name, ', ') FROM order_items oi
             JOIN products p ON p.id = oi.product_id WHERE oi.order_id = o.id) AS product_names
     FROM orders o
     JOIN users u ON u.id = o.customer_id
     WHERE ${conditions.join(" AND ")}
     ORDER BY o.expiry_date ASC`,
    values
  );

  return result.rows.map((row) => ({ ...row, ...getExpiryInfo(row.expiry_date) }));
}

// Meant to be called once a month by an external scheduler (Render Cron
// Job), same pattern as runDailyBatchCreation in product.service.js.
// Moves every order that has reached 100% paid out of the working
// admin/sales-rep Orders tab and into Target Overview, by stamping
// moved_to_target_overview_at. Naturally idempotent -- nothing left to
// update on a re-run, no separate guard table needed like the daily batch
// job has (there's no "only once per day" race here, just "sweep whatever
// is currently eligible").
async function runMonthlyTargetSweep() {
  const result = await db.query(
    `UPDATE orders SET moved_to_target_overview_at = now()
     WHERE paid_in_full_at IS NOT NULL AND moved_to_target_overview_at IS NULL AND deleted_at IS NULL
     RETURNING id`
  );
  return { moved: result.rows.length };
}

module.exports = {
  createOrder,
  getOrderById,
  assertCanAccessOrder,
  assertCanAccessOrderById,
  listOrders,
  updateStatus,
  cancelOrder,
  editOrderItems,
  recordOrderShortfall,
  deleteOrder,
  restoreOrder,
  listDeletedOrders,
  assignDistributor,
  logPayment,
  reversePayment,
  markPaidInFull,
  runMonthlyTargetSweep,
  confirmTransport,
  confirmReceived,
  listExpiringOrders,
  validatePaymentAmount,
  bottlesInNaira,
  VALID_TRANSITIONS,
};
