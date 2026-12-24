const test = require("node:test");
const assert = require("node:assert/strict");
const { buildHtml, buildText, niceName } = require("../src/modules/notifications/newLook");

const both = (person) => buildText(person) + buildHtml(person);

test("names are tidied for the greeting", () => {
  assert.equal(niceName("  ADA   OBI "), "Ada Obi");
  assert.equal(niceName("musa bala-yusuf"), "Musa Bala-Yusuf");
  assert.equal(niceName("Ngozi McCarthy"), "Ngozi McCarthy");
  assert.equal(niceName(null), "");
  assert.match(buildText({ name: null, kind: "customer" }), /^Hello,\n/);
});

test("a name can't add anything to the page", () => {
  assert.ok(!buildHtml({ name: "<img src=x onerror=alert(1)>", kind: "customer" }).includes("<img src=x"));
});

test("customers are never told about distributor prices", () => {
  for (const registeredByRep of [false, true]) {
    assert.doesNotMatch(both({ name: "Ada", kind: "customer", registeredByRep }), /distributor|price drop/i);
  }
});

test("a customer their rep registered isn't sent to a sign-in they don't have", () => {
  const letter = both({ name: "Ada", kind: "customer", registeredByRep: true });
  assert.match(letter, /they place your orders for you/);
  assert.doesNotMatch(letter, /password|bell|cancel/i);
});

test("distributors get the button to add their bank account, reps don't", () => {
  assert.match(buildHtml({ name: "Ada", kind: "distributor" }), /\/distributor\?tab=payout-account"/);
  assert.doesNotMatch(buildHtml({ name: "Ada", kind: "sales_rep" }), /payout-account/);
});

test("every version builds, with nothing missing, and is short enough for Gmail to show whole", () => {
  for (const kind of ["admin", "distributor", "sales_rep", "customer"]) {
    const html = buildHtml({ name: "Ada Obi", kind });
    assert.ok(Buffer.byteLength(html) < 100_000);
    assert.doesNotMatch(html + buildText({ name: "Ada Obi", kind }), /undefined|null|NaN|\[object/);
  }
});
