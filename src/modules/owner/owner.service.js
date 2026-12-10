const db = require("../../config/db");
const ApiError = require("../../utils/ApiError");
const { paystackClient } = require("../../config/paystack");
const { listBanks } = require("../distributors/distributor.service");

// Owner revenue share. A fixed percentage (default 10%) of each eligible
// online Paystack payment is routed to the owner's own Paystack subaccount
// via a per-transaction split; the remainder stays with the main account.
// Once the owner's lifetime share reaches the cap (default N50,000) the
// subaccount is deactivated and no further splits are made.
//
// Rules:
//  - Payments on a distributor's customer chain are NOT split (they already
//    use the distributor's own subaccount, and Paystack allows only one
//    subaccount-or-split per transaction).
//  - The share is a FLAT amount (kobo) = min(percent of charge, remaining
//    cap), so the cap is hit exactly and never overshot by a big payment.
//  - Paystack fees are borne by the main (client) account, so the owner
//    receives the full flat share (SPLIT_FEE_BEARER = "account").
const SPLIT_FEE_BEARER = "account";
// Pending attempts older than this stop reserving cap room (abandoned checkouts).
const PENDING_RESERVE_HOURS = 2;

async function requireOwner(req, res, next) {
  try {
    const r = await db.query(
      `SELECT 1 FROM users WHERE id = $1 AND is_owner = true AND role = 'admin' AND deleted_at IS NULL`,
      [req.user.id]
    );
    if (r.rows.length === 0) return next(new ApiError(403, "You don't have permission to do that"));
    next();
  } catch (err) {
    next(err);
  }
}

async function getConfig() {
  const r = await db.query(`SELECT * FROM owner_revenue_share WHERE id = 1`);
  return r.rows[0];
}

async function collectedAmount() {
  const r = await db.query(
    `SELECT COALESCE(SUM(owner_share), 0) AS total FROM order_payments WHERE status = 'successful'`
  );
  return Number(r.rows[0].total);
}

async function reservedAmount() {
  const r = await db.query(
    `SELECT COALESCE(SUM(owner_share), 0) AS total FROM order_payments
     WHERE status = 'pending' AND owner_share > 0
       AND recorded_at > now() - make_interval(hours => $1)`,
    [PENDING_RESERVE_HOURS]
  );
  return Number(r.rows[0].total);
}

async function deactivateOnPaystack(code) {
  await paystackClient().put(`/subaccount/${code}`, { active: false });
  await db.query(`UPDATE owner_revenue_share SET paystack_deactivated = true, updated_at = now() WHERE id = 1`);
}

async function getStatus() {
  const cfg = await getConfig();
  const collected = await collectedAmount();
  // Self-heal: marked disabled locally but Paystack call failed earlier.
  if (cfg.status === "disabled" && cfg.subaccount_code && !cfg.paystack_deactivated && process.env.PAYSTACK_SECRET_KEY) {
    try {
      await deactivateOnPaystack(cfg.subaccount_code);
      cfg.paystack_deactivated = true;
    } catch (err) {
      console.error("Owner subaccount deactivation retry failed:", err.response?.data || err.message);
    }
  }
  const cap = Number(cfg.cap_amount);
  return {
    status: cfg.status,
    sharePercent: Number(cfg.share_percent),
    capAmount: cap,
    collectedAmount: collected,
    remainingAmount: Math.max(0, cap - collected),
    settlementBank: cfg.settlement_bank,
    accountNumber: cfg.account_number,
    accountName: cfg.account_name,
    subaccountCode: cfg.subaccount_code,
    paystackDeactivated: cfg.paystack_deactivated,
    disabledAt: cfg.disabled_at,
  };
}

async function resolveAccount({ bankCode, accountNumber }) {
  if (!process.env.PAYSTACK_SECRET_KEY) throw new ApiError(503, "Paystack isn't configured yet.");
  if (!bankCode || !/^\d{10}$/.test(String(accountNumber || ""))) {
    throw new ApiError(400, "Choose a bank and enter a 10-digit account number");
  }
  try {
    const r = await paystackClient().get("/bank/resolve", {
      params: { account_number: accountNumber, bank_code: bankCode },
    });
    return { accountNumber: r.data.data.account_number, accountName: r.data.data.account_name };
  } catch (err) {
    throw new ApiError(400, err.response?.data?.message || "Couldn't verify that account. Check the details and try again.");
  }
}

// Verifies the account with Paystack (server-side, never trusting a client
// supplied name), then creates the subaccount — or updates the existing one
// if the owner is correcting the bank details. Not allowed once the cap has
// disabled the share, so the cap can't be sidestepped by re-saving.
async function saveAccount({ bankCode, accountNumber }) {
  const cfg = await getConfig();
  if (cfg.status === "disabled") {
    throw new ApiError(409, "The revenue share has reached its cap and is disabled.");
  }
  const resolved = await resolveAccount({ bankCode, accountNumber });
  const bank = (await listBanks()).find((b) => b.code === bankCode);
  const businessName = `Owner share - ${resolved.accountName}`.slice(0, 100);

  let code = cfg.subaccount_code;
  try {
    let updated = false;
    if (code) {
      try {
        await paystackClient().put(`/subaccount/${code}`, {
          business_name: businessName,
          settlement_bank: bankCode,
          account_number: accountNumber,
          active: true,
        });
        updated = true;
      } catch (putErr) {
        // Code belongs to a different Paystack account (or was deleted):
        // fall through and create a fresh subaccount on the connected one.
        if (![400, 404].includes(putErr.response?.status)) throw putErr;
        code = null;
      }
    }
    if (!updated) {
      const r = await paystackClient().post("/subaccount", {
        business_name: businessName,
        settlement_bank: bankCode,
        account_number: accountNumber,
        percentage_charge: 0,
      });
      code = r.data.data.subaccount_code;
    }
  } catch (err) {
    throw new ApiError(400, err.response?.data?.message || "Couldn't set up the subaccount with Paystack. Try again.");
  }

  await db.query(
    `UPDATE owner_revenue_share
     SET settlement_bank = $1, account_number = $2, account_name = $3, subaccount_code = $4,
         status = 'active', paystack_deactivated = false, updated_at = now()
     WHERE id = 1`,
    [bankCode, accountNumber, resolved.accountName, code]
  );
  return { ...(await getStatus()), bankName: bank?.name || null };
}

// Called when starting a Paystack payment. Returns null (no split) or
// { split, ownerShare } for the Paystack initialize payload.
async function buildSplitForCharge(chargeAmount) {
  const cfg = await getConfig();
  if (!cfg || cfg.status !== "active" || !cfg.subaccount_code) return null;
  const remaining = Number(cfg.cap_amount) - (await collectedAmount()) - (await reservedAmount());
  if (remaining < 1) return null;
  const wanted = (Number(chargeAmount) * Number(cfg.share_percent)) / 100;
  const shareNaira = Math.floor(Math.min(wanted, remaining) * 100) / 100;
  const shareKobo = Math.round(shareNaira * 100);
  if (shareKobo < 100) return null; // under N1 — not worth a split
  return {
    ownerShare: shareNaira,
    split: {
      type: "flat",
      bearer_type: SPLIT_FEE_BEARER,
      subaccounts: [{ subaccount: cfg.subaccount_code, share: shareKobo }],
    },
  };
}

// Called after any payment is confirmed successful. Disables the subaccount
// once the lifetime share reaches the cap.
async function afterPaymentConfirmed() {
  const cfg = await getConfig();
  if (!cfg || cfg.status !== "active") return;
  const collected = await collectedAmount();
  if (collected < Number(cfg.cap_amount)) return;
  // Local flag first, so no new splits start even if Paystack is down.
  const upd = await db.query(
    `UPDATE owner_revenue_share SET status = 'disabled', disabled_at = now(), updated_at = now()
     WHERE id = 1 AND status = 'active'`
  );
  if (upd.rowCount === 0) return;
  try {
    await deactivateOnPaystack(cfg.subaccount_code);
  } catch (err) {
    console.error("Owner subaccount deactivation failed (will retry on next status read):", err.response?.data || err.message);
  }
}

module.exports = {
  requireOwner,
  getStatus,
  resolveAccount,
  saveAccount,
  listBanks,
  buildSplitForCharge,
  afterPaymentConfirmed,
};
