const { test } = require("node:test");
const assert = require("node:assert/strict");

const { resolveTierPrice } = require("../src/modules/products/product.service");
const { bottlesInNaira } = require("../src/modules/orders/order.service");

// As Postgres returns them: numbers come back as strings.
const steps = [
  { min_qty: "5.0", max_qty: "10.5", price: "24500.00" },
  { min_qty: "11.0", max_qty: "30.5", price: "23000.00" },
  { min_qty: "31.0", max_qty: "75.5", price: "22000.00" },
  { min_qty: "76.0", max_qty: "150.5", price: "21000.00" },
  { min_qty: "151.0", max_qty: null, price: "19000.00" },
];

test("every quarter pack from 5 up has a distributor price, with no gap between steps", () => {
  let last = Infinity;
  for (let packs = 5; packs <= 400; packs += 0.25) {
    const price = resolveTierPrice(steps, packs);
    assert.ok(price > 0, `no price at ${packs} packs`);
    assert.ok(price <= last, `the price went up at ${packs} packs`);
    last = price;
  }
});

test("a quarter pack above a step keeps that step's price", () => {
  assert.equal(resolveTierPrice(steps, 10.75), 24500);
  assert.equal(resolveTierPrice(steps, 30.75), 23000);
  assert.equal(resolveTierPrice(steps, 75.75), 22000);
  assert.equal(resolveTierPrice(steps, 150.75), 21000);
});

test("each step starts at its own minimum", () => {
  assert.equal(resolveTierPrice(steps, 5), 24500);
  assert.equal(resolveTierPrice(steps, 11), 23000);
  assert.equal(resolveTierPrice(steps, 31), 22000);
  assert.equal(resolveTierPrice(steps, 76), 21000);
  assert.equal(resolveTierPrice(steps, 151), 19000);
});

test("below 5 packs, or with no steps, there is no distributor price", () => {
  assert.equal(resolveTierPrice(steps, 4.75), null);
  assert.equal(resolveTierPrice([], 20), null);
});

test("the order the steps come in doesn't matter", () => {
  assert.equal(resolveTierPrice([...steps].reverse(), 40), 22000);
});

test("bottles add up to whole naira, though one bottle's price is kept to the kobo", () => {
  assert.equal(bottlesInNaira("916.67", "35cl", 24), 22000); // Lite 35cl, ₦22,000 a pack
  assert.equal(bottlesInNaira("916.67", "35cl", 6), 5500);
  assert.equal(bottlesInNaira("1166.67", "50cl", 18), 21000); // Lite 50cl, ₦28,000 a pack
  assert.equal(bottlesInNaira("2333.33", "1L", 3), 7000); // Lite 1L, ₦28,000 a pack
  assert.equal(bottlesInNaira("1125.00", "35cl", 24), 27000);
});
