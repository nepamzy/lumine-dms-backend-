const { test } = require("node:test");
const assert = require("node:assert/strict");

const PATH = require.resolve("../src/config/site");

// site.js reads the settings once, when it loads.
function siteWith(settings) {
  const before = { CLIENT_URL: process.env.CLIENT_URL, EXTRA_ORIGINS: process.env.EXTRA_ORIGINS };
  for (const key of Object.keys(before)) {
    if (settings[key] === undefined) delete process.env[key];
    else process.env[key] = settings[key];
  }
  delete require.cache[PATH];
  const site = require(PATH);
  delete require.cache[PATH];
  for (const [key, value] of Object.entries(before)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  return site;
}

test("both live addresses may call the server, others may not", () => {
  const site = siteWith({ CLIENT_URL: "https://lumine-web-of44.onrender.com" });
  for (const address of site.LIVE_SITES) assert.ok(site.allowedOrigins.includes(address));
  assert.ok(!site.allowedOrigins.includes("https://example.com"));
  assert.ok(!site.allowedOrigins.includes(""));
});

test("paying brings people back to the address they're on", () => {
  const site = siteWith({ CLIENT_URL: "https://lumine-web-of44.onrender.com" });
  assert.equal(site.siteFor("https://lumine-dms-frontend-vert.vercel.app"), "https://lumine-dms-frontend-vert.vercel.app");
  assert.equal(site.siteFor("https://lumine-web-of44.onrender.com"), "https://lumine-web-of44.onrender.com");
});

test("a request from anywhere else, or that doesn't say, falls back to the main address", () => {
  const site = siteWith({ CLIENT_URL: "https://lumine-web-of44.onrender.com" });
  assert.equal(site.siteFor("https://example.com"), "https://lumine-web-of44.onrender.com");
  assert.equal(site.siteFor(undefined), "https://lumine-web-of44.onrender.com");
});

test("links use the address that opens on every network, until there's a domain of our own", () => {
  assert.equal(siteWith({ CLIENT_URL: "https://lumine-web-of44.onrender.com/" }).linkUrl, "https://lumine-dms-frontend-vert.vercel.app");
  const own = siteWith({ CLIENT_URL: "https://lumine.example", EXTRA_ORIGINS: "https://a.example, https://b.example" });
  assert.equal(own.linkUrl, "https://lumine.example");
  for (const address of ["https://www.lumine.example", "https://a.example", "https://b.example"]) {
    assert.ok(own.allowedOrigins.includes(address), address);
  }
  assert.equal(siteWith({}).linkUrl, "http://localhost:5173");
});
