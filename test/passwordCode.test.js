process.env.JWT_ACCESS_SECRET ||= "test-a";
process.env.JWT_REFRESH_SECRET ||= "test-b";

const { test, beforeEach } = require("node:test");
const assert = require("node:assert/strict");

const db = require("../src/config/db");
const { makePasswordCode, passwordCodeUntil, forgotPassword, verifyResetOtp, resetPassword } = require("../src/modules/auth/auth.service");

const PHONE = "08030000015";
const HOUR = 60 * 60 * 1000;

// Stands in for the database: one customer with no email, and the history.
let customer;
let history;
beforeEach(() => {
  customer = { id: "customer-1", role: "customer", status: "active", phone: PHONE, email: null, reset_otp_attempts: 0 };
  history = [];
  db.query = async (sql, params) => {
    if (sql.includes("INSERT INTO audit_logs")) history.push({ sql, params });
    const changes = sql.match(/UPDATE users SET ([\s\S]+?) WHERE/)?.[1].split(", ") || [];
    for (const change of changes) {
      const [column, value] = change.split(" = ");
      if (value.startsWith("$")) customer[column] = params[value.slice(1) - 1];
      else customer[column] = value === "NULL" ? null : value === "0" ? 0 : customer[column] + 1;
    }
    const hidden = !customer || (sql.includes("reset_otp_hash IS NOT NULL") && (!customer.reset_otp_hash || customer.reset_otp_attempts >= params[1]));
    return { rows: !hidden && sql.includes("FROM users u") ? [{ ...customer }] : [] };
  };
});

test("a code from an admin lasts a day and goes in the history, without the code", async () => {
  const { code, expiresAt } = await makePasswordCode("customer-1", "admin-1");
  assert.match(code, /^\d{6}$/);
  assert.ok(Math.abs(expiresAt - Date.now() - 24 * HOUR) < 5000);
  assert.notEqual(customer.reset_otp_hash, code);
  assert.equal(history.length, 1);
  assert.deepEqual(history[0].params, ["admin-1", "customer-1"]);
});

test("it works again until a new password is saved, and never after", async () => {
  const { code } = await makePasswordCode("customer-1", "admin-1");
  const closedThePage = await verifyResetOtp(PHONE, code);
  const cameBack = await verifyResetOtp("+234 803 000 0015", code);

  await assert.rejects(resetPassword(closedThePage, "Password123"), { statusCode: 401 });
  assert.equal((await resetPassword(cameBack, "Password123")).user.id, "customer-1");
  await assert.rejects(resetPassword(cameBack, "Password123"), { statusCode: 401 });
  await assert.rejects(verifyResetOtp(PHONE, code), { statusCode: 400 });
});

test("asking the site for a code doesn't stop the one an admin gave", async () => {
  const { code } = await makePasswordCode("customer-1", "admin-1");
  await forgotPassword(PHONE);
  assert.ok(await verifyResetOtp(PHONE, code));
});

test("somebody with an email gets a new code each time they ask", async () => {
  customer.email = "buyer@example.test";
  await forgotPassword(PHONE);
  const first = customer.reset_otp_hash;
  await forgotPassword(PHONE);
  assert.ok(first && customer.reset_otp_hash !== first);
  assert.ok(customer.reset_otp_expires_at - Date.now() <= 10 * 60 * 1000);
});

test("an admin sees whether the code they made is still waiting", async () => {
  assert.equal(await passwordCodeUntil("customer-1"), null);
  await forgotPassword(PHONE); // one they asked for themselves
  assert.equal(await passwordCodeUntil("customer-1"), null);

  const { code, expiresAt } = await makePasswordCode("customer-1", "admin-1");
  assert.equal(await passwordCodeUntil("customer-1"), expiresAt);
  await resetPassword(await verifyResetOtp(PHONE, code), "Password123");
  assert.equal(await passwordCodeUntil("customer-1"), null);
});

test("five wrong tries end it", async () => {
  const { code } = await makePasswordCode("customer-1", "admin-1");
  const wrong = code === "000000" ? "111111" : "000000";
  for (let i = 0; i < 5; i++) await assert.rejects(verifyResetOtp(PHONE, wrong), { statusCode: 400 });
  await assert.rejects(verifyResetOtp(PHONE, code), { statusCode: 429 });
  assert.equal(await passwordCodeUntil("customer-1"), null);
});

test("only for a customer who can sign in and has no email we can use", async () => {
  const refused = async (change, statusCode) => {
    const before = customer;
    customer = change && { ...customer, ...change };
    await assert.rejects(makePasswordCode("customer-1", "admin-1"), { statusCode });
    customer = before;
  };
  await refused({ email: "buyer@example.test" }, 400);
  await refused({ registered_by_distributor_id: "rep-1" }, 403);
  await refused({ status: "suspended" }, 403);
  await refused(null, 404);
  assert.equal(customer.reset_otp_hash, undefined);
  assert.deepEqual(history, []);

  customer.email = "buyer@gmail"; // a typing mistake no email can reach
  assert.ok((await makePasswordCode("customer-1", "admin-1")).code);
});
