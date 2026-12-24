const bcrypt = require("bcrypt");
const crypto = require("crypto");
const db = require("../../config/db");
const ApiError = require("../../utils/ApiError");
const {
  signAccessToken,
  signRefreshToken,
  verifyRefreshToken,
  signPasswordResetToken,
  verifyPasswordResetToken,
} = require("../../utils/jwt");
const { generateUniqueReferralCode } = require("../../utils/referralCode");
const { phoneKey, phoneKeyOf } = require("../../utils/phone");
const notificationService = require("../notifications/notification.service");

// Finds the best distributor to auto-assign a new customer to, when they
// didn't sign up through a specific referral link. Prefers a distributor in
// the exact same LGA; falls back to same state if none found there. Among
// candidates, picks whoever currently has the fewest assigned customers, to
// spread new signups out rather than always picking the same distributor.
async function findClosestDistributor(client, { state, localGovernment }) {
  if (localGovernment) {
    const sameLga = await client.query(
      `SELECT d.id
       FROM distributors d
       JOIN users u ON u.id = d.user_id
       LEFT JOIN customer_profiles cp ON cp.assigned_distributor_id = d.id
       WHERE d.approval_status = 'approved' AND u.status = 'active' AND d.distributor_type = 'sales_rep'
         AND u.state = $1 AND u.local_government = $2
       GROUP BY d.id
       ORDER BY COUNT(cp.id) ASC
       LIMIT 1`,
      [state, localGovernment]
    );
    if (sameLga.rows.length > 0) return sameLga.rows[0].id;
  }

  const sameState = await client.query(
    `SELECT d.id
     FROM distributors d
     JOIN users u ON u.id = d.user_id
     LEFT JOIN customer_profiles cp ON cp.assigned_distributor_id = d.id
     WHERE d.approval_status = 'approved' AND u.status = 'active' AND d.distributor_type = 'sales_rep'
       AND u.state = $1
     GROUP BY d.id
     ORDER BY COUNT(cp.id) ASC
     LIMIT 1`,
    [state]
  );
  return sameState.rows.length > 0 ? sameState.rows[0].id : null;
}

const SALT_ROUNDS = 10;
const LOGIN_HASH_ROUNDS = 10;

// login() and resetPassword() both SELECT u.* to get the full row, which
// picks up internal-only columns (password_hash, and the OTP/reset-session
// bookkeeping below) that must never reach the client.
function sanitizeUser(user) {
  delete user.password_hash;
  delete user.reset_otp_hash;
  delete user.reset_otp_expires_at;
  delete user.reset_otp_attempts;
  delete user.reset_session_id;
  return user;
}

// Temporary "upgrade" mode: while the platform's data is being moved to its
// new home, only admin accounts may sign in and nobody can register — so
// nobody ends up with a duplicate account in the not-yet-restored system.
// Turn it off by removing the ADMIN_ONLY_MODE env var.
const ADMIN_ONLY_MODE = process.env.ADMIN_ONLY_MODE === "true";
const UPGRADE_MESSAGE =
  "Lumine is being upgraded and will be back very soon. Your account and orders are safe — please try again shortly.";

async function register({ fullName, email, phone, password, role, state, latitude, longitude, localGovernment, extra = {}, registeredByDistributorId } = {}) {
  if (ADMIN_ONLY_MODE) throw new ApiError(503, UPGRADE_MESSAGE);
  if (!["customer", "distributor"].includes(role)) {
    // Admins are created directly in the database / by another admin, never via public signup
    throw new ApiError(400, "Invalid role for self-registration");
  }

  // Location is requested at signup for Customers, Sales Reps, and
  // Distributors via the browser's own permission prompt, but it's
  // optional — declining or dismissing it doesn't block account creation.
  // Coordinates are simply stored as null if not provided.

  // Business name is mandatory for Customers, but stays optional for
  // Sales Reps (and true Distributors) — a sales rep may not run their
  // own registered business, but every customer account represents one.
  if (role === "customer" && !String(extra.businessName || "").trim()) {
    throw new ApiError(400, "Business name is required to sign up as a customer");
  }

  // Sales Reps and Distributors previously had no street-address field at
  // all — now mandatory for both at signup (Customers already have their
  // own "delivery address" field, so this doesn't apply to them).
  if (!registeredByDistributorId && role === "distributor" && !String(extra.address || "").trim()) {
    throw new ApiError(400, "Address is required to sign up as a sales rep or distributor");
  }

  const isTaken = async (what, value) => {
    const { rows } = await db.query(`SELECT 1 FROM users WHERE ${what} = $1 AND deleted_at IS NULL`, [value]);
    return rows.length > 0;
  };
  email = String(email || "").trim().toLowerCase() || null;
  if (email && (await isTaken("lower(email)", email))) {
    throw new ApiError(409, "Cannot sign up with this email — an account with it already exists.");
  }
  if (await isTaken(phoneKeyOf("phone"), phoneKey(phone))) {
    throw new ApiError(409, "That phone number already has an account.");
  }

  const passwordHash = await bcrypt.hash(password, SALT_ROUNDS);

  const client = await db.pool.connect();
  try {
    await client.query("BEGIN");

   const userResult = await client.query(
      `INSERT INTO users (full_name, email, phone, password_hash, role, state, local_government, status, latitude, longitude, location_captured_at, address)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
       RETURNING id, full_name, email, phone, role, state, local_government, status, created_at`,
      [
        fullName,
        email,
        phone,
        passwordHash,
        role,
        state,
        localGovernment || null,
        // Distributors need approval — except a sales rep directly onboarded
        // by a distributor (registeredByDistributorId set on a distributor
        // role), who goes straight to active: the registering distributor is
        // vouching for them, same reasoning as a sales rep's own customer
        // registrations never needing separate approval.
        role === "distributor" && !registeredByDistributorId ? "pending" : "active",
        latitude || null,
        longitude || null,
        latitude && longitude ? new Date() : null,
        extra.address || null,
      ]
    );
    const user = userResult.rows[0];

    if (role === "distributor") {
      const distributorType = extra.distributorType === "distributor" ? "distributor" : "sales_rep";
      const referralCode = await generateUniqueReferralCode(client, extra.businessName || fullName);
      // A sales rep onboarded directly by a distributor is auto-approved
      // (matches the account status set above) and gets that distributor
      // recorded as who onboarded them, for the admin Orders split view and
      // per-distributor drilldown.
      const approvalStatus = registeredByDistributorId ? "approved" : "pending";
      // approved_at anchors this rep's Target Overview cycles (see
      // distributor.service.js) — set it here too, not just in
      // approveDistributor, since an auto-approved rep never goes through
      // that path at all.
      const approvedAt = approvalStatus === "approved" ? new Date() : null;
      await client.query(
        `INSERT INTO distributors (user_id, territory_id, business_name, approval_status, referral_code, distributor_type, registered_by_distributor_id, approved_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
        [user.id, extra.territoryId || null, extra.businessName || null, approvalStatus, referralCode, distributorType, registeredByDistributorId || null, approvedAt]
      );
    } else if (role === "customer") {
      // Referral link (?ref=CODE) — from a sales rep OR a true distributor —
      // takes priority. If the customer didn't come
      // through one, try to auto-assign the closest distributor by LGA/state.
      // A sales rep registering the customer directly (no-phone provision)
      // always wins over both — they're assigned straight to that rep.
      let assignedDistributorId = null;
      let referredByDistributorId = null;

      if (registeredByDistributorId) {
        assignedDistributorId = registeredByDistributorId;
      } else if (extra.referralCode) {
        const referrer = await client.query(
          `SELECT d.id
           FROM distributors d
           JOIN users u ON u.id = d.user_id
           WHERE d.referral_code = $1 AND d.approval_status = 'approved' AND u.status = 'active' AND d.distributor_type IN ('sales_rep', 'distributor')`,
          [extra.referralCode]
        );
        if (referrer.rows.length > 0) {
          assignedDistributorId = referrer.rows[0].id;
          referredByDistributorId = referrer.rows[0].id;
        }
      }

      if (!assignedDistributorId) {
        assignedDistributorId = await findClosestDistributor(client, { state, localGovernment });
      }

      await client.query(
        `INSERT INTO customer_profiles (user_id, business_name, customer_type, delivery_address, assigned_distributor_id, referred_by_distributor_id, registered_by_distributor_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [
          user.id,
          extra.businessName || null,
          extra.customerType,
          extra.deliveryAddress,
          assignedDistributorId,
          referredByDistributorId,
          registeredByDistributorId || null,
        ]
      );
    }

    await client.query("COMMIT");

    // Fire-and-forget — admin gets an FYI/approval-needed email for every
    // new signup, regardless of role. Never allowed to affect the response
    // (notify() already swallows its own errors; this catch covers the
    // lookup query above it too).
    (async () => {
      let registeredByName = null;
      if (registeredByDistributorId) {
        const r = await db.query(
          `SELECT bu.full_name FROM distributors bd JOIN users bu ON bu.id = bd.user_id WHERE bd.id = $1`,
          [registeredByDistributorId]
        );
        registeredByName = r.rows[0]?.full_name || null;
      }
      await notificationService.notifyAdminNewSignup({
        role,
        distributorType: role === "distributor" ? (extra.distributorType === "distributor" ? "distributor" : "sales_rep") : undefined,
        fullName,
        autoApproved: Boolean(registeredByDistributorId),
        registeredByName,
      });
      // And a welcome email to the person who actually signed up — separate
      // audience/copy from the admin FYI just above.
      await notificationService.notifyWelcome({
        userId: user.id,
        role,
        distributorType: role === "distributor" ? (extra.distributorType === "distributor" ? "distributor" : "sales_rep") : undefined,
        fullName,
        autoApproved: Boolean(registeredByDistributorId) || role === "customer",
      });
    })().catch((err) => console.error("Signup notification failed:", err.message));

    return user;
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
}

// Who may be signed in, for both ways in: the sign-in form, and choosing a new
// password with a code.
function assertMaySignIn(user) {
  // Customers a sales rep registered directly (no-Android-phone provision)
  // are contact records only — they never get a real functioning account.
  // The sales rep places and pays for their own orders on these
  // customers' behalf entirely outside the login system.
  if (user.registered_by_distributor_id) {
    throw new ApiError(
      403,
      "This account was registered by a sales rep and doesn't have its own login — orders for it are placed by that sales rep."
    );
  }

  if (user.status === "suspended") {
    throw new ApiError(403, "This account has been suspended. Contact support.");
  }
  if (user.status === "pending") {
    throw new ApiError(403, "Your account is pending approval.");
  }
}

// The accounts somebody can mean by what they typed: their email address, or
// their phone number however they write it now and however they wrote it when
// they signed up. Customer email is optional at signup (see migration 024), so
// for some people the number is the only way in.
// A number typed exactly as it was saved comes first.
async function accountsFor(typed) {
  const id = String(typed).trim();
  const phone = id.includes("@") ? "" : phoneKey(id);
  const result = await db.query(
    `SELECT u.*, cp.registered_by_distributor_id
     FROM users u
     LEFT JOIN customer_profiles cp ON cp.user_id = u.id
     WHERE u.deleted_at IS NULL
       AND (lower(u.email) = $1 OR ($2 <> '' AND ${phoneKeyOf("u.phone")} = $2))
     ORDER BY u.phone = $3 DESC, u.created_at`,
    [id.toLowerCase(), phone, id]
  );
  return result.rows;
}

async function login({ email, password }) {
  let accounts = await accountsFor(email);

  // In upgrade mode anyone who isn't an admin gets the friendly notice
  // instead of a misleading "incorrect password".
  if (ADMIN_ONLY_MODE) {
    accounts = accounts.filter((account) => account.role === "admin");
    if (accounts.length === 0) throw new ApiError(503, UPGRADE_MESSAGE);
  }

  // Older accounts can share a number written in two ways. The password says
  // which of them this is.
  let user;
  for (const account of accounts) {
    if (await bcrypt.compare(password, account.password_hash)) {
      user = account;
      break;
    }
  }
  if (!user) {
    throw new ApiError(401, "Incorrect email/phone or password");
  }

  assertMaySignIn(user);

  // Older hashes were made at cost 12, which is slow on the small free
  // server. Quietly re-save at cost 10 (still a sound setting) so later
  // logins are about 4x faster. Done in the background, never blocks login.
  if (bcrypt.getRounds(user.password_hash) > LOGIN_HASH_ROUNDS) {
    bcrypt
      .hash(password, LOGIN_HASH_ROUNDS)
      .then((h) => db.query("UPDATE users SET password_hash = $1 WHERE id = $2", [h, user.id]))
      .catch(() => {});
  }

  const tokenPayload = { id: user.id, role: user.role };
  const accessToken = signAccessToken(tokenPayload);
  const refreshToken = signRefreshToken(tokenPayload);

  const expiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000); // 7 days
  await db.query(
    `INSERT INTO sessions (user_id, refresh_token, expires_at) VALUES ($1, $2, $3)`,
    [user.id, refreshToken, expiresAt]
  );

  sanitizeUser(user);
  return { user, accessToken, refreshToken };
}

async function refresh(refreshToken) {
  if (!refreshToken) throw new ApiError(401, "Refresh token required");

  let decoded;
  try {
    decoded = verifyRefreshToken(refreshToken);
  } catch {
    throw new ApiError(401, "Invalid or expired refresh token");
  }

  // Somebody who has been removed or suspended is signed out here, within
  // minutes, instead of when their session runs out days later.
  const sessionResult = await db.query(
    `SELECT 1 FROM sessions s JOIN users u ON u.id = s.user_id
     WHERE s.refresh_token = $1 AND s.user_id = $2
       AND u.deleted_at IS NULL AND u.status <> 'suspended'`,
    [refreshToken, decoded.id]
  );
  if (sessionResult.rows.length === 0) {
    throw new ApiError(401, "Session not found. Please log in again.");
  }

  const accessToken = signAccessToken({ id: decoded.id, role: decoded.role });
  return { accessToken };
}

async function logout(refreshToken) {
  if (refreshToken) {
    await db.query("DELETE FROM sessions WHERE refresh_token = $1", [refreshToken]);
  }
}

async function getCurrentUser(userId) {
  const result = await db.query(
    `SELECT u.id, u.full_name, u.email, u.phone, u.role, u.state, u.local_government, u.status, u.created_at,
            u.location_captured_at, u.address, u.is_owner,
            d.id AS distributor_id, d.referral_code, d.business_name AS distributor_business_name,
            d.distributor_type,
            d.approval_status,
            cp.business_name AS customer_business_name, cp.customer_type, cp.delivery_address,
            cp.acknowledged_payment_notice,
            cp.assigned_distributor_id, cp.referred_by_distributor_id
     FROM users u
     LEFT JOIN distributors d ON d.user_id = u.id
     LEFT JOIN customer_profiles cp ON cp.user_id = u.id
     WHERE u.id = $1 AND u.deleted_at IS NULL`,
    [userId]
  );
  if (result.rows.length === 0) throw new ApiError(404, "User not found");
  const user = result.rows[0];

  // Customers, Sales Reps, and Distributors are prompted (dismissibly) to
  // share their location if we don't have it on file — encouraged, not
  // required. Declining or dismissing doesn't affect account status.
  user.needsLocationConsent = !user.location_captured_at && user.role !== "admin";

  // Sales Reps and Distributors are prompted (dismissibly) to fill in a
  // street address if they don't have one on file yet.
  user.needsAddressPrompt = user.role === "distributor" && !user.address;

  return user;
}

// Lets an authenticated user submit their current GPS position — used both
// by the dismissible re-prompt for accounts with no location on file, and
// available for anyone to refresh their location later.
async function updateLocation(userId, { latitude, longitude }) {
  if (latitude == null || longitude == null) {
    throw new ApiError(400, "latitude and longitude are required");
  }
  await db.query(
    `UPDATE users SET latitude = $1, longitude = $2, location_captured_at = now() WHERE id = $3`,
    [latitude, longitude, userId]
  );
  return getCurrentUser(userId);
}
async function updateProfile(userId, updates) {
  const allowedUserFields = ["full_name", "phone", "state", "local_government", "address"];
  const fields = [];
  const values = [];
  let i = 1;

  for (const [key, value] of Object.entries(updates)) {
    const column = key.replace(/[A-Z]/g, (m) => "_" + m.toLowerCase());
    if (allowedUserFields.includes(column) && value !== undefined) {
      fields.push(`${column} = $${i}`);
      values.push(value);
      i++;
    }
  }

  if (fields.length > 0) {
    values.push(userId);
    await db.query(`UPDATE users SET ${fields.join(", ")} WHERE id = $${i}`, values);
  }

  // Business-specific fields live in customer_profiles / distributors,
  // update those too if provided.
  if (updates.businessName !== undefined || updates.deliveryAddress !== undefined || updates.customerType !== undefined) {
    const cpFields = [];
    const cpValues = [];
    let j = 1;
    if (updates.businessName !== undefined) {
      cpFields.push(`business_name = $${j++}`);
      cpValues.push(updates.businessName);
    }
    if (updates.deliveryAddress !== undefined) {
      cpFields.push(`delivery_address = $${j++}`);
      cpValues.push(updates.deliveryAddress);
    }
    if (updates.customerType !== undefined) {
      cpFields.push(`customer_type = $${j++}`);
      cpValues.push(updates.customerType);
    }
    if (cpFields.length > 0) {
      cpValues.push(userId);
      await db.query(
        `UPDATE customer_profiles SET ${cpFields.join(", ")} WHERE user_id = $${j}`,
        cpValues
      );
    }
  }

  if (updates.businessName !== undefined) {
    await db.query(
      `UPDATE distributors SET business_name = $1 WHERE user_id = $2`,
      [updates.businessName, userId]
    );
  }

  return getCurrentUser(userId);
}

async function changePassword(userId, currentPassword, newPassword) {
  if (!newPassword || newPassword.length < 8) {
    throw new ApiError(400, "New password must be at least 8 characters");
  }

  const result = await db.query("SELECT password_hash FROM users WHERE id = $1", [userId]);
  if (result.rows.length === 0) throw new ApiError(404, "User not found");

  const matches = await bcrypt.compare(currentPassword, result.rows[0].password_hash);
  if (!matches) throw new ApiError(401, "Current password is incorrect");

  const newHash = await bcrypt.hash(newPassword, SALT_ROUNDS);
  await db.query(
    "UPDATE users SET password_hash = $1, reset_session_id = NULL, reset_otp_hash = NULL, reset_otp_expires_at = NULL WHERE id = $2",
    [newHash, userId]
  );
}

const OTP_LENGTH = 6;
const OTP_TTL_MINUTES = 10;
// One an admin passes on, on WhatsApp or a call, may be read hours later.
const ADMIN_OTP_TTL_MINUTES = 24 * 60;
const MAX_OTP_ATTEMPTS = 5;

function generateOtp() {
  return crypto.randomInt(0, 10 ** OTP_LENGTH).toString().padStart(OTP_LENGTH, "0");
}

// Replaces whatever code this person had.
async function saveNewCode(userId, minutes) {
  const code = generateOtp();
  const expiresAt = new Date(Date.now() + minutes * 60 * 1000);
  await db.query(
    `UPDATE users SET reset_otp_hash = $1, reset_otp_expires_at = $2, reset_otp_attempts = 0 WHERE id = $3`,
    [await bcrypt.hash(code, SALT_ROUNDS), expiresAt, userId]
  );
  return { code, expiresAt };
}

const canEmail = (user) => /^[^\s@]+@[^\s@]+\.[a-z]{2,}$/i.test(user.email || "");

// Codes people ask for themselves last ten minutes, so one with longer than
// that to go came from an admin.
const isFromAdmin = (expiresAt) => new Date(expiresAt) - Date.now() > OTP_TTL_MINUTES * 60 * 1000;

// For a customer we can't email, who has no other way to get a code: an admin
// makes one and passes it on. The code page takes it like any other. Every one
// is written to audit_logs, without the code.
async function makePasswordCode(customerId, adminId) {
  const result = await db.query(
    `SELECT u.id, u.email, u.status, cp.registered_by_distributor_id
     FROM users u
     LEFT JOIN customer_profiles cp ON cp.user_id = u.id
     WHERE u.id = $1 AND u.role = 'customer' AND u.deleted_at IS NULL`,
    [customerId]
  );
  const customer = result.rows[0];
  if (!customer) throw new ApiError(404, "Customer not found");
  assertMaySignIn(customer);
  if (canEmail(customer)) {
    throw new ApiError(400, "This customer has an email, so they can get a code themselves from the sign-in page.");
  }

  await db.query(
    `INSERT INTO audit_logs (user_id, action, entity, entity_id) VALUES ($1, 'password_code_made', 'customer', $2)`,
    [adminId, customer.id]
  );
  return saveNewCode(customer.id, ADMIN_OTP_TTL_MINUTES);
}

// Until when the code an admin made still works. Null once it's used up, so
// the admin can see that the customer is back in.
async function passwordCodeUntil(customerId) {
  const result = await db.query(
    `SELECT u.reset_otp_expires_at FROM users u
     WHERE u.id = $1 AND u.reset_otp_hash IS NOT NULL AND u.reset_otp_attempts < $2`,
    [customerId, MAX_OTP_ATTEMPTS]
  );
  const until = result.rows[0]?.reset_otp_expires_at;
  return until && isFromAdmin(until) ? until : null;
}

// Deliberately silent about whether the identifier has an account — the
// response is identical either way, so this never doubles as an
// email/phone-enumeration probe. `email` here can be either, same as login():
// a customer's email is optional and phone is always present, so they need to
// be able to reset a forgotten password using just their phone.
async function forgotPassword(email) {
  if (!email) throw new ApiError(400, "Email or phone is required");

  const [user] = await accountsFor(email);
  if (!user) return;

  // An admin gave this person a code that still works. A new one would replace
  // it, and we have no email to send it to.
  if (!canEmail(user) && isFromAdmin(user.reset_otp_expires_at)) return;

  const { code } = await saveNewCode(user.id, OTP_TTL_MINUTES);

  const message = `Your Lumine password reset code is ${code}. It expires in ${OTP_TTL_MINUTES} minutes. If you didn't request this, you can ignore this message.`;

  // Sent to every contact method on file — email and SMS both, if the
  // account has both — always the same code either way.
  if (user.email) {
    await notificationService.notify({
      userId: user.id,
      type: "password_reset",
      channel: "email",
      title: "🔐 Your password reset code",
      message,
      highlight: { label: "Reset Code", value: code },
    });
  }
  if (user.phone) {
    await notificationService.notify({ userId: user.id, type: "password_reset", channel: "sms", message });
  }
}

// Returns a short-lived reset token on success — proof of identity for the
// next step, but not a login session. The code stays good until a new password
// is saved with it, so somebody who closes the page half way can come back.
async function verifyResetOtp(email, code) {
  if (!email || !code) throw new ApiError(400, "Email/phone and code are required");

  const [user] = await accountsFor(email);
  if (!user || !user.reset_otp_hash) {
    throw new ApiError(400, "This code doesn't work any more. Ask for a new one.");
  }

  if (user.reset_otp_attempts >= MAX_OTP_ATTEMPTS) {
    throw new ApiError(429, "Too many incorrect attempts. Request a new code.");
  }

  if (!user.reset_otp_expires_at || new Date(user.reset_otp_expires_at) < new Date()) {
    throw new ApiError(400, "This code has expired. Request a new one.");
  }

  const matches = await bcrypt.compare(code, user.reset_otp_hash);
  if (!matches) {
    await db.query("UPDATE users SET reset_otp_attempts = reset_otp_attempts + 1 WHERE id = $1", [user.id]);
    throw new ApiError(400, "Incorrect code");
  }

  const sessionId = crypto.randomUUID();
  await db.query("UPDATE users SET reset_session_id = $1 WHERE id = $2", [sessionId, user.id]);

  return signPasswordResetToken({ id: user.id, sid: sessionId });
}

// Sets the new password and signs the user straight in — OTP verification
// already proved who they are, so this is the one place a password change
// deliberately skips asking for the current password. Existing sessions
// are invalidated first, same reasoning as a normal password change should
// arguably get too: a reset means any session issued before it shouldn't
// be trusted to continue on the old credential.
async function resetPassword(resetToken, newPassword) {
  if (!newPassword || newPassword.length < 8) {
    throw new ApiError(400, "New password must be at least 8 characters");
  }

  let decoded;
  try {
    decoded = verifyPasswordResetToken(resetToken);
  } catch {
    throw new ApiError(401, "This reset session has expired. Start the forgot-password process again.");
  }

  const result = await db.query(
    `SELECT u.*, cp.registered_by_distributor_id
     FROM users u
     LEFT JOIN customer_profiles cp ON cp.user_id = u.id
     WHERE u.id = $1 AND u.deleted_at IS NULL`,
    [decoded.id]
  );
  const user = result.rows[0];
  if (!user) throw new ApiError(404, "User not found");
  assertMaySignIn(user);

  // The JWT signature only proves we issued this token, not that it hasn't
  // already been redeemed — reset_session_id is the actual single-use check,
  // cleared in the same statement that applies the new password so neither a
  // replayed token nor the code can ever land twice.
  if (!decoded.sid || decoded.sid !== user.reset_session_id) {
    throw new ApiError(401, "This reset link has already been used. Start the forgot-password process again.");
  }

  const newHash = await bcrypt.hash(newPassword, SALT_ROUNDS);
  await db.query(
    "UPDATE users SET password_hash = $1, reset_session_id = NULL, reset_otp_hash = NULL, reset_otp_expires_at = NULL WHERE id = $2",
    [newHash, user.id]
  );
  await db.query("DELETE FROM sessions WHERE user_id = $1", [user.id]);

  const tokenPayload = { id: user.id, role: user.role };
  const accessToken = signAccessToken(tokenPayload);
  const refreshToken = signRefreshToken(tokenPayload);
  const expiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);
  await db.query(
    "INSERT INTO sessions (user_id, refresh_token, expires_at) VALUES ($1, $2, $3)",
    [user.id, refreshToken, expiresAt]
  );

  sanitizeUser(user);
  return { user, accessToken, refreshToken };
}

async function acknowledgePaymentNotice(userId) {
  const result = await db.query(
    `UPDATE customer_profiles SET acknowledged_payment_notice = true WHERE user_id = $1 RETURNING *`,
    [userId]
  );
  if (result.rows.length === 0) throw new ApiError(404, "Customer profile not found");
  return result.rows[0];
}

module.exports = {
  register,
  login,
  refresh,
  logout,
  getCurrentUser,
  updateProfile,
  changePassword,
  acknowledgePaymentNotice,
  updateLocation,
  makePasswordCode,
  passwordCodeUntil,
  forgotPassword,
  verifyResetOtp,
  resetPassword,
};