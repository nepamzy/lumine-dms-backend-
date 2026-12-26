const { test } = require("node:test");
const assert = require("node:assert/strict");

const { salesRepMaxPacks } = require("../src/modules/orders/order.service");

const CHRISTIANA = "fdd72fc6-5185-44ae-a945-9c5087ad7fca";
const client = (largeOrders) => ({ query: async () => ({ rows: largeOrders }) });

test("sales reps are capped at 5 packs", async () => {
  assert.equal(await salesRepMaxPacks(client([]), "someone-else"), 5);
});

test("the one-time allowance is 15 packs until it has been used", async () => {
  assert.equal(await salesRepMaxPacks(client([]), CHRISTIANA), 15);
  assert.equal(await salesRepMaxPacks(client([{ id: "large-order" }]), CHRISTIANA), 5);
});
