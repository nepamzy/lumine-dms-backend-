const db = require("../../config/db");
const ApiError = require("../../utils/ApiError");
const { sendEmail } = require("./providers/email.provider");

// One-off "sorry for the break, welcome to the new Lumine" email, personalised
// with each person's name and role. Sent through the normal company sender
// (BREVO_SENDER_EMAIL / BREVO_SENDER_NAME). Idempotent: every successful send
// is logged as a notifications row of type CAMPAIGN, and anyone who already
// has one is skipped, so a re-run or retry never double-sends.
const CAMPAIGN = "broadcast_welcome_v3";
const SUBJECT = "Lumine has a new link — please use it (and we're sorry for the break)";
const APP_URL = process.env.CLIENT_URL || "https://lummine.site";
const LOGIN_URL = `${APP_URL}/login`;

function cleanName(name) {
  return String(name || "").replace(/\s+/g, " ").trim();
}

function roleLine(kind) {
  if (kind === "distributor") {
    return "Your sales reps, customers, orders and payout setup are all there, ready for you to carry on from your dashboard.";
  }
  if (kind === "sales_rep") {
    return "Your customers, orders and targets are all there, and you can book orders for your customers and follow their payments right from your dashboard.";
  }
  return "You can place new orders, pay securely online and track every delivery from your dashboard, just like before.";
}

function buildMessage(name, kind) {
  return (
    `Dear ${name},\n\n` +
    `First, our sincere apology. Lumine was unavailable for a few days recently, and we know that disrupted your orders, payments and deliveries. ` +
    `We're truly sorry for the inconvenience, and thank you for your patience and your loyalty to Bonchris Industry Nig. Ltd.\n\n` +
    `We're back, and Lumine now runs on a stronger platform. Everything you had is exactly where you left it — your account, orders, payment history and receipts.\n\n` +
    `IMPORTANT — please use our new link from now on:\n${APP_URL}\n\n` +
    `Please also install the new Lumine app on your phone so it is always one tap away, and to get all the latest features:\n` +
    `• Android (Chrome): open the link, tap the ⋮ menu, then "Install app" or "Add to Home screen".\n` +
    `• iPhone (Safari): open the link, tap the Share button, then "Add to Home Screen".\n` +
    `If you installed the old Lumine app before, please delete it and install the new one. ` +
    `Also save the link somewhere safe (bookmark it, or send it to yourself on WhatsApp) so you can always find it.\n\n` +
    `${roleLine(kind)}\n\n` +
    `Sign in with the same email and password as before. If you can't remember your password, tap "Forgot password" on the login page and we'll send you a reset code.\n\n` +
    `Thank you for staying with us — welcome to the new Lumine.\n\n` +
    `With appreciation,\nThe Bonchris Team`
  );
}

async function sendOne({ to, name, kind }) {
  await sendEmail({
    to,
    subject: SUBJECT,
    title: "Lumine has a new link 🎉",
    accent: "green",
    message: buildMessage(name, kind),
    ctaLabel: "Open the new Lumine",
    ctaUrl: LOGIN_URL,
  });
}

async function listRecipients() {
  const result = await db.query(
    `SELECT u.id, u.full_name, u.email, u.role, d.distributor_type
     FROM users u
     LEFT JOIN distributors d ON d.user_id = u.id
     WHERE u.deleted_at IS NULL
       AND u.status = 'active'
       AND u.role IN ('customer', 'distributor')
       AND u.email IS NOT NULL AND u.email <> ''
       AND NOT EXISTS (SELECT 1 FROM notifications n WHERE n.user_id = u.id AND n.type = $1)
     ORDER BY u.full_name`,
    [CAMPAIGN]
  );
  const seen = new Set();
  const rows = [];
  for (const r of result.rows) {
    const key = r.email.trim().toLowerCase();
    if (seen.has(key)) continue; // same inbox on two accounts -> one email
    seen.add(key);
    rows.push({
      id: r.id,
      name: cleanName(r.full_name) || "there",
      email: r.email.trim(),
      kind: r.role === "customer" ? "customer" : r.distributor_type === "distributor" ? "distributor" : "sales_rep",
    });
  }
  return rows;
}

// mode: "preview" (default, sends nothing) | "test" (one email to testEmail)
// | "send" (everyone not yet emailed; requires confirm === "SEND_TO_EVERYONE";
// `limit` caps one call so a serverless run stays well inside its time limit).
async function runWelcomeBroadcast({ mode = "preview", testEmail, testName, confirm, limit = 40 } = {}) {
  const recipients = await listRecipients();
  const byKind = recipients.reduce((acc, r) => ({ ...acc, [r.kind]: (acc[r.kind] || 0) + 1 }), {});

  if (mode === "preview") {
    const sample = recipients[0];
    return {
      mode,
      subject: SUBJECT,
      recipients: recipients.length,
      byKind,
      names: recipients.map((r) => `${r.name} (${r.kind})`),
      sample: sample ? buildMessage(sample.name, sample.kind) : null,
    };
  }

  if (mode === "test") {
    if (!testEmail) throw new ApiError(400, "testEmail is required for a test send");
    await sendOne({ to: testEmail, name: cleanName(testName) || "Test Customer", kind: "customer" });
    return { mode, sentTo: testEmail };
  }

  if (mode === "send") {
    if (confirm !== "SEND_TO_EVERYONE") throw new ApiError(400, 'Set confirm to "SEND_TO_EVERYONE" to send');
    const batch = recipients.slice(0, Math.max(1, Math.min(Number(limit) || 40, 80)));
    let sent = 0;
    const failed = [];
    for (const r of batch) {
      try {
        await sendOne({ to: r.email, name: r.name, kind: r.kind });
        await db.query(
          `INSERT INTO notifications (user_id, type, channel, message, sent_at) VALUES ($1, $2, 'email', $3, now())`,
          [r.id, CAMPAIGN, SUBJECT]
        );
        sent += 1;
      } catch (err) {
        failed.push({ name: r.name, error: err.response?.data?.message || err.message });
      }
    }
    return { mode, sent, failed, remaining: recipients.length - batch.length + failed.length };
  }

  throw new ApiError(400, "mode must be preview, test or send");
}

module.exports = { runWelcomeBroadcast };
