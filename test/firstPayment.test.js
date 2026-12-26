const { test } = require("node:test");
const assert = require("node:assert/strict");

const db = require("../src/config/db");
const { validatePaymentAmount } = require("../src/modules/orders/order.service");

const order = (buyerKind, totalPaid = 0) => ({ buyerKind, customer_id: "buyer-1", total_amount: "100000", payment: { totalPaid } });

// Stands in for the database's "is this an approved distributor" lookup.
let approved = true;
db.query = async () => ({ rows: approved ? [{}] : [] });

test("a distributor who isn't approved starts at 60% like anyone else", async () => {
  approved = false;
  await assert.rejects(validatePaymentAmount(order("distributor"), 40000), { statusCode: 400 });
  approved = true;
});

test("a distributor's first payment has to be at least 40%", async () => {
  await assert.rejects(validatePaymentAmount(order("distributor"), 39999), { statusCode: 400 });
  await validatePaymentAmount(order("distributor"), 40000);
  await validatePaymentAmount(order("distributor", 40000), 500);
});

test("a distributor still can't pay nothing or more than is owed", async () => {
  await assert.rejects(validatePaymentAmount(order("distributor"), 0), { statusCode: 400 });
  await assert.rejects(validatePaymentAmount(order("distributor"), 100001), { statusCode: 400 });
});

test("a customer's first payment still has to be at least 60%", async () => {
  await assert.rejects(validatePaymentAmount(order("customer"), 59999), { statusCode: 400 });
  await validatePaymentAmount(order("customer"), 60000);
  await validatePaymentAmount(order("customer", 60000), 500);
});

test("a sales rep's own order is still paid in full", async () => {
  await assert.rejects(validatePaymentAmount(order("salesRepSelf"), 99999), { statusCode: 400 });
  await validatePaymentAmount(order("salesRepSelf"), 100000);
});
