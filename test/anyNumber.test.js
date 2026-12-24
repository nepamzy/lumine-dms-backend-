process.env.JWT_ACCESS_SECRET ||= "test-a";
process.env.JWT_REFRESH_SECRET ||= "test-b";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const bcrypt = require("bcrypt");

const db = require("../src/config/db");
const accountOf = require("../src/utils/accountOf");
const { phoneKey } = require("../src/utils/phone");
const { login } = require("../src/modules/auth/auth.service");

const WAYS = ["08030000015", "0803 000 0015 ", "+234 803 000 0015", "2348030000015", "+234 0803 000 0015", "8030000015", "0803-000-0015"];

test("one number, however it's written", () => {
  for (const way of WAYS) assert.equal(phoneKey(way), "8030000015", way);
  assert.notEqual(phoneKey("08030000016"), "8030000015");
});

test("a number from another country isn't mistaken for a Nigerian one", () => {
  assert.equal(phoneKey("+1 803 000 0015"), "18030000015");
  assert.equal(phoneKey("+44 7700 900123"), "447700900123");
});

test("wrong passwords are counted per person, not per way of writing the number", () => {
  assert.deepEqual([...new Set(WAYS.map((email) => accountOf({ body: { email } })))], ["8030000015"]);
  assert.equal(accountOf({ body: { email: " 08030000015@Example.test " } }), "08030000015@example.test");
  assert.equal(accountOf({ body: {} }), "");
});

test("two older accounts with one number: the password says which", async () => {
  const account = (id, password) => ({ id, role: "customer", status: "active", password_hash: bcrypt.hashSync(password, 4) });
  const accounts = [account("first", "first-password"), account("second", "second-password")];
  db.query = async (sql) => ({ rows: sql.includes("FROM users u") ? accounts.map((a) => ({ ...a })) : [] });

  assert.equal((await login({ email: "08030000015", password: "first-password" })).user.id, "first");
  assert.equal((await login({ email: "08030000015", password: "second-password" })).user.id, "second");
  await assert.rejects(login({ email: "08030000015", password: "neither" }), { statusCode: 401 });
});
