const { test, beforeEach } = require("node:test");
const assert = require("node:assert/strict");

const db = require("../src/config/db");
const { assertCanAccessOrder, cancelOrder, updateStatus } = require("../src/modules/orders/order.service");

// Stands in for the database: `related` says whether the "does this person
// look after that customer" lookup finds a link.
let related = false;
let lookups = [];
beforeEach(() => {
  related = false;
  lookups = [];
  db.query = async (sql, params) => {
    lookups.push(params);
    return { rows: related ? [{ found: 1 }] : [] };
  };
});

const order = {
  id: "order-1",
  customer_id: "customer-1",
  placed_by_user_id: "customer-1",
  distributor_id: "rep-row-1",
  registered_under_distributor_id: null,
};
const refused = { statusCode: 403 };

test("admins and the person the order belongs to can open it", async () => {
  await assertCanAccessOrder(order, { id: "admin-1", role: "admin" });
  await assertCanAccessOrder(order, { id: "customer-1", role: "customer" });
  assert.equal(lookups.length, 0);
});

test("another customer can't open it", async () => {
  await assert.rejects(assertCanAccessOrder(order, { id: "customer-2", role: "customer" }), refused);
});

test("a sales rep or distributor who doesn't look after the customer can't open it", async () => {
  await assert.rejects(assertCanAccessOrder(order, { id: "rep-2", role: "distributor" }), refused);
  assert.deepEqual(lookups[0], ["rep-2", "customer-1", "rep-row-1", null]);
});

test("the sales rep or distributor who looks after the customer can open it", async () => {
  related = true;
  await assertCanAccessOrder(order, { id: "rep-1", role: "distributor" });
});

test("whoever placed the order can open it, even after the customer moves to somebody else", async () => {
  await assertCanAccessOrder({ ...order, placed_by_user_id: "rep-1" }, { id: "rep-1", role: "distributor" });
});

test("sales reps and distributors can't cancel any order, not even their own", async () => {
  related = true;
  await assert.rejects(cancelOrder("order-1", { id: "rep-1", role: "distributor" }), refused);
  assert.equal(lookups.length, 0, "refused before the order is even read");
});

test("only admins can set an order's status, which is another way to cancel one", async () => {
  related = true;
  for (const role of ["distributor", "customer"]) {
    await assert.rejects(updateStatus("order-1", "cancelled", { id: "x", role }), refused);
  }
});
