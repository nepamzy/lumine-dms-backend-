const { test } = require("node:test");
const assert = require("node:assert/strict");

const db = require("../src/config/db");
const { maySeeDistributorPrices } = require("../src/modules/products/product.service");
const { authenticateIfSent } = require("../src/middleware/auth.middleware");

let approved = false;
db.query = async () => ({ rows: approved ? [{}] : [] });

test("only admin and approved distributors are sent distributor prices", async () => {
  assert.equal(await maySeeDistributorPrices(undefined), false);
  assert.equal(await maySeeDistributorPrices({ id: "c", role: "customer" }), false);
  assert.equal(await maySeeDistributorPrices({ id: "a", role: "admin" }), true);
  assert.equal(await maySeeDistributorPrices({ id: "d", role: "distributor" }), false);
  approved = true;
  assert.equal(await maySeeDistributorPrices({ id: "d", role: "distributor" }), true);
});

test("a visitor passes, a bad sign-in is refused", () => {
  let seen = "not called";
  authenticateIfSent({ headers: {} }, {}, (err) => (seen = err));
  assert.equal(seen, undefined);
  authenticateIfSent({ headers: { authorization: "Bearer nonsense" } }, {}, (err) => (seen = err));
  assert.equal(seen.statusCode, 401);
});
