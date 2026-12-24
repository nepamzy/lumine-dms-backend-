const db = require("../../config/db");
const ApiError = require("../../utils/ApiError");
const { sendEmail } = require("./providers/email.provider");
const newLook = require("./newLook");

// Emails an announcement to one group at a time: admin, distributor, sales_rep
// or customer. Every delivery to the mail service is logged as a
// notifications row of type CAMPAIGN, and anyone who has one is skipped, so a
// second run never emails the same person twice.
//
// The answers hold counts only, never names or addresses: this is run from a
// workflow whose log anybody can read.
const CAMPAIGN = "announcement_new_look";
const GROUPS = ["admin", "distributor", "sales_rep", "customer"];
const CONFIRM = "SEND_IT";
const looksRight = (email) => /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email);

async function peopleWaiting() {
  // Two accounts can share an inbox. An inbox gets one email, whichever run
  // each account comes up in.
  const written = await db.query(
    `SELECT DISTINCT lower(trim(u.email)) AS inbox FROM notifications n JOIN users u ON u.id = n.user_id WHERE n.type = $1 AND u.email IS NOT NULL`,
    [CAMPAIGN]
  );
  const result = await db.query(
    `SELECT u.id, u.full_name, trim(u.email) AS email,
            CASE WHEN u.role = 'distributor' THEN d.distributor_type ELSE u.role END AS kind,
            cp.registered_by_distributor_id IS NOT NULL AS registered_by_rep
     FROM users u
     LEFT JOIN distributors d ON d.user_id = u.id
     LEFT JOIN customer_profiles cp ON cp.user_id = u.id
     WHERE u.deleted_at IS NULL
       AND u.status = 'active'
       AND (u.role <> 'distributor' OR d.approval_status = 'approved')
       AND NOT EXISTS (SELECT 1 FROM notifications n WHERE n.user_id = u.id AND n.type = $1)
     ORDER BY u.created_at`,
    [CAMPAIGN]
  );
  const seen = new Set(written.rows.map((row) => row.inbox));
  const ready = [];
  const count = { noEmail: 0, wrongEmail: 0, sharedEmail: 0 };
  for (const person of result.rows) {
    const key = (person.email || "").toLowerCase();
    if (!key) count.noEmail += 1;
    else if (!looksRight(key)) count.wrongEmail += 1;
    else if (seen.has(key)) count.sharedEmail += 1;
    else {
      seen.add(key);
      ready.push(person);
    }
  }
  return { ready, count };
}

let sending = false;

async function runAnnouncement({ mode = "preview", to, confirm, limit = 60 } = {}) {
  const { ready, count } = await peopleWaiting();
  const waiting = Object.fromEntries(GROUPS.map((group) => [group, ready.filter((p) => p.kind === group).length]));
  if (mode === "preview") return { mode, subject: newLook.SUBJECT, waiting, cannotBeReached: count };
  if (mode !== "send") throw new ApiError(400, "mode must be preview or send");

  if (!GROUPS.includes(to)) throw new ApiError(400, `to must be one of ${GROUPS.join(", ")}`);
  if (confirm !== CONFIRM) throw new ApiError(400, `Set confirm to ${CONFIRM} to send`);
  if (!process.env.BREVO_API_KEY || !process.env.BREVO_SENDER_EMAIL) throw new ApiError(503, "The email service isn't set up on this server");
  if (sending) throw new ApiError(409, "It's already being sent. Wait for that to finish");

  sending = true;
  try {
    const batch = ready.filter((p) => p.kind === to).slice(0, Math.max(1, Math.min(Number(limit) || 60, 100)));
    let sent = 0;
    let failed = 0;
    for (const person of batch) {
      const letter = { name: person.full_name, kind: to, registeredByRep: person.registered_by_rep };
      try {
        await sendEmail({ to: person.email, subject: newLook.SUBJECT, message: newLook.buildText(letter), html: newLook.buildHtml(letter) });
        await db.query(`INSERT INTO notifications (user_id, type, channel, message, sent_at) VALUES ($1, $2, 'email', $3, now())`, [person.id, CAMPAIGN, newLook.SUBJECT]);
        sent += 1;
      } catch (err) {
        failed += 1;
        console.error(`Announcement not sent to user ${person.id}:`, err.response?.data?.message || err.message);
      }
    }
    return { mode, to, sent, failed, stillWaiting: waiting[to] - sent };
  } finally {
    sending = false;
  }
}

module.exports = { runAnnouncement };
