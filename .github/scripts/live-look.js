// Opens each address in a real browser, on a phone and on a computer, and does
// what a shopper does: look at the fridge, tap a bottle, fill a cart, and try
// to sign in and open a password link for an account that doesn't exist. It never
// places an order.
// Pictures go in live-look/. Used by the "Live check" workflow.
//   node live-look.js https://address-one https://address-two
const fs = require("fs");
const { chromium } = require("playwright");

const SCREENS = {
  phone: { viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true },
  computer: { viewport: { width: 1366, height: 800 } },
};

async function visit(browser, site, screen, say) {
  const context = await browser.newContext(SCREENS[screen]);
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  page.on("console", (m) => m.type() === "error" && errors.push(m.text()));
  const name = `live-look/${new URL(site).hostname.split(".")[0]}-${screen}`;
  const picture = (part) => page.screenshot({ path: `${name}-${part}.jpg`, type: "jpeg", quality: 70 });

  const started = Date.now();
  await page.goto(site);
  const bottles = page.getByRole("button", { name: /₦[\d,]+, pack of|Not available/ });
  await bottles.first().waitFor({ timeout: 90000 });
  say("the fridge fills with bottles", (await bottles.count()) === 9, `${await bottles.count()} of 9, after ${((Date.now() - started) / 1000).toFixed(1)}s`);
  await page.getByRole("button", { name: /^(Decline|No thanks|Reject)/ }).click({ timeout: 2500 }).catch(() => {});
  await picture("home");

  const label = await page.getByRole("button", { name: /₦[\d,]+, pack of/ }).first().getAttribute("aria-label");
  await page.getByRole("button", { name: label }).click();
  const sheet = page.getByRole("dialog");
  await sheet.getByRole("button", { name: /Add to cart/ }).waitFor();
  await page.waitForTimeout(700);
  await picture("bottle");
  await sheet.getByRole("button", { name: /Add to cart/ }).click();
  await page.goto(`${site}/cart`);
  const price = label.match(/₦\d[\d,]*\d/)[0];
  const inCart = await page.waitForFunction((text) => document.querySelector("main")?.innerText.includes(text), `${price} a pack`, { timeout: 20000 }).catch(() => null);
  say("the bottle goes in the cart at its price", Boolean(inCart), `${price} a pack`);
  await picture("cart");

  await page.goto(`${site}/login`);
  const before = errors.length;
  await page.getByLabel("Email or phone number").fill("nobody@example.invalid");
  await page.getByLabel("Password", { exact: true }).fill("not-a-real-password");
  await page.locator("form").getByRole("button", { name: "Sign in" }).click();
  const answer = page.getByText("Incorrect email/phone or password");
  await answer.waitFor({ timeout: 60000 }).catch(() => {});
  say("signing in gets an answer from the server", await answer.isVisible());
  await picture("sign-in");
  errors.splice(before, errors.length, ...errors.slice(before).filter((e) => !/status of 401/.test(e))); // the refusal we asked for

  // The link an admin sends on WhatsApp to somebody who has no email.
  const toGoogle = [];
  page.on("request", (r) => /google/.test(new URL(r.url()).hostname) && toGoogle.push(`${r.url()} ${r.postData() || ""}`));
  const counted = page.waitForRequest(/\/g\/collect/, { timeout: 8000 }).catch(() => {});
  const refusals = errors.length;
  await page.goto(`${site}/verify-reset-code#to=08000000000&code=482913`);
  const refused = page.getByText("This code doesn't work any more");
  await refused.waitFor({ timeout: 60000 }).catch(() => {});
  say("a password link opens and gets an answer from the server", await refused.isVisible());
  await counted;
  say("the number and code stay out of the address and away from Google", !/#|482913/.test(page.url()) && !toGoogle.some((sent) => /08000000000|482913/.test(sent)), `${toGoogle.length} requests to Google`);
  await picture("password-link");
  errors.splice(refusals, errors.length, ...errors.slice(refusals).filter((e) => !/status of 400/.test(e))); // the refusal we asked for

  const sideways = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  say("nothing runs off the screen", sideways <= 0, sideways > 0 ? `${sideways}px` : "");
  const real = [...new Set(errors)].filter((e) => !/status of 401/.test(e));
  say("no errors in the browser", real.length === 0, real.join(" | ").slice(0, 600));
  await context.close();
}

(async () => {
  fs.mkdirSync("live-look", { recursive: true });
  const browser = await chromium.launch({ channel: process.env.BROWSER_CHANNEL || undefined });
  let failed = false;
  // The addresses are visited side by side, so each visit is written out when it ends.
  await Promise.all(process.argv.slice(2).map(async (site) => {
    for (const screen of Object.keys(SCREENS)) {
      const lines = [`\n${site} on a ${screen}`];
      const say = (what, pass, note = "") => {
        if (!pass) failed = true;
        lines.push(`${pass ? "ok     " : "WRONG  "} ${what}${note ? ` (${note})` : ""}`);
      };
      await visit(browser, site, screen, say).catch((e) => say("the visit finished", false, e.message.split("\n")[0]));
      console.log(lines.join("\n"));
    }
  }));
  await browser.close();
  process.exit(failed ? 1 : 0);
})();
