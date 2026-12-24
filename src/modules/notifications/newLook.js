const { LIVE_SITES, linkUrl } = require("../../config/site");

// The email that tells everybody about the new look (December 2026), with
// what's in it for their role. announcement.js decides who gets it and sends it.
const SUBJECT = "Lumine has a new look";

const MAIN = linkUrl;
const BACKUP = LIVE_SITES.find((site) => site !== MAIN);
const shown = (url) => url.replace(/^https?:\/\//, "");

const NAVY = "#0A2357";
const GOLD = "#FFC42E";
const FONT = "Asap,'Segoe UI',Roboto,'Helvetica Neue',Arial,sans-serif";

const CANCELLING = {
  title: "One change: cancelling",
  text: `Sales reps and distributors can't cancel orders any more. You can still change an order you placed, for 48 hours. To cancel one, the customer can do it from their own order page, or you can tap "ask Lumine" on the order and we'll do it.`,
};

// Everything listed here is something the site does today. If a feature
// changes before this is sent, change the line too.
const ROLES = {
  customer: {
    preview: "Order from the fridge, order again in one tap and follow every order.",
    picture: { file: "customer.jpg", alt: "Filling a crate of Lumine yoghurt, a quarter pack at a time", caption: "Filling a crate, a quarter pack at a time." },
    items: [
      ["Order from the fridge", "Every bottle stands on a shelf with its price. Tap one, pick a size and fill the crate. The total follows as you go."],
      ["Order everything at once", "In the shop, tap Quick order. Set your packs for every bottle on one list and add them to the cart together."],
      ["Order again", "One tap puts an earlier order back in your cart."],
      ["See what you'd make", "Type the price you sell a bottle for, and see what each bottle and each pack would earn you."],
      ["Pay it all, or start with 60%", "Pay the rest later, in any amounts you like. Your receipts are on the order page."],
      ["Follow it, change it, cancel it", "Each order has its own page: placed, in production, on the way, received. For 48 hours you can change it or cancel it yourself."],
    ],
  },
  // Customers a sales rep opened an account for. They have no sign-in of their
  // own: the rep places and pays for their orders.
  registered: {
    preview: "See every bottle, what a pack costs and what you'd make selling it.",
    about: "We've rebuilt the Lumine shop. Your account and your orders are just as they were, and prices haven't changed.",
    picture: { file: "customer.jpg", alt: "Filling a crate of Lumine yoghurt, a quarter pack at a time", caption: "Filling a crate, a quarter pack at a time." },
    items: [
      ["See every bottle and its price", "They stand on the shelves of a fridge, with the price of a full pack under each one."],
      ["See what you'd make", "Tap a bottle, type the price you sell it for, and see what each bottle and each pack would earn you."],
    ],
    noSignIn: true,
  },
  sales_rep: {
    preview: "See who still owes, remind them on WhatsApp and order for a customer in a few taps.",
    picture: { file: "sales-rep.jpg", alt: "The list of customers who still owe, each with a Remind button", caption: "Who still owes, oldest order first. The people in this picture are made up." },
    items: [
      ["See who still owes", "Your overview starts with the customers who haven't finished paying, and how much each one has left."],
      ["Remind them on WhatsApp", "Tap Remind. The message is already written, with the amount and a link to pay. Change it if you like, then send it."],
      ["Know who can order", "Under Place an order, anyone who still has to finish paying is marked in red, with the amount."],
      ["Register, then order", "When you've registered a customer, tap \"Order for them now\" to place their first order."],
      ["Pay for a customer", "For customers you registered yourself, open their order and pay for it online."],
      ["Share your sign-up link", "Send it on WhatsApp from Referral link. Everyone who signs up with it becomes your customer."],
    ],
    change: CANCELLING,
  },
  distributor: {
    preview: "Add your bank account so your customers can pay you, and see your next price drop.",
    first: {
      title: "Please add your bank account",
      text: "Payments from your customers and sales reps go straight to your own bank account, so they can't pay online until you add it. Choose your bank, type the number, check the name that comes up and save it.",
      button: "Add your bank account",
      path: "/distributor?tab=payout-account",
    },
    picture: { file: "distributor.jpg", alt: "8 packs in this order. Add 3 packs to reach the 11-pack price", caption: "The shop shows how close you are to the next price." },
    items: [
      ["See your next price drop", "The shop counts the packs in your order and says how many more would bring the price down."],
      ["Order everything at once", "Tap Quick order, set your packs for every bottle on one list and add them to the cart together."],
      ["All your people in one place", "See your sales reps and customers, look at their orders, and call or WhatsApp them with one tap."],
      ["Order for a customer", "Register a customer or a sales rep yourself, and place orders for your own customers."],
      ["Bring in other distributors", "Your own sign-up link is on your overview, ready to share on WhatsApp."],
    ],
    change: CANCELLING,
  },
  admin: {
    preview: "What needs you first, one page for every person, and prices you can change yourself.",
    picture: { file: "admin.jpg", alt: "The jobs waiting at the top of the admin overview", caption: "The top of your overview. The names in this picture are made up." },
    items: [
      ["Start with what needs you", "The overview opens with the jobs that are waiting: people to approve, paid orders that haven't left and money still to come."],
      ["Change prices yourself", "Under Products, tap Prices to change what a pack costs, for shoppers and for each distributor step. Orders already placed keep their price."],
      ["Switch a size off", "Turn a size off when it runs out. Shoppers see Not available and can ask when it's back."],
      ["Find anything", "Search for a name, a phone number or an order number from any admin page."],
      ["One page for each person", "Orders, money, details and call buttons are together. You can move a customer or sales rep to somebody else from there."],
      ["Look twice before you authorise", "When you authorise a payment you see the customer and the order before it counts. Deauthorise is beside each payment."],
      ["Undo", "Removing somebody gives you an Undo button, and Trash brings back people and orders later."],
    ],
    change: {
      title: "Who can cancel, and who can look",
      text: "Sales reps and distributors can't cancel orders any more. Only the customer can, within 48 hours, or you. Each of them can open orders from their own customers only.",
    },
  },
};

const EVERYONE = [
  ["It opens on a bad network", "After your first visit, Lumine opens even when the network is down, and tells you how old the prices are."],
  ["Put it on your home screen", "Android: open the link in Chrome, tap the three dots, then Install app. iPhone: open it in Safari, tap Share, then Add to Home Screen. If you have the Lumine app already, it updates by itself."],
];

const ALERTS = ["Get alerts", "Sign in and tap the bell at the top to hear about your orders on your phone. On an iPhone, put Lumine on the home screen first."];

const SIGNING_IN = {
  title: "Signing in",
  text: `Use the same email or phone number and the same password as before. You may have to sign in once more, even if you were signed in already. If you've forgotten your password, tap "I forgot my password" and we'll email you a code.`,
};
const NO_SIGN_IN = {
  title: "How to order",
  text: "Your sales rep opened your account, so they place your orders for you and there's nothing to sign in to. Pick what you'd like in the shop and tell them.",
};

function letterFor({ name, kind, registeredByRep }) {
  const role = ROLES[registeredByRep ? "registered" : kind];
  const greeting = niceName(name);
  return {
    role,
    hello: `Hello${greeting ? ` ${greeting}` : ""},`,
    about: role.about || "We've rebuilt Lumine from the front page to your dashboard. Your account, your orders and your payments are all where you left them, and prices haven't changed.",
    everyone: role.noSignIn ? EVERYONE : [...EVERYONE, ALERTS],
    last: role.noSignIn ? NO_SIGN_IN : SIGNING_IN,
  };
}

const escapeHtml = (text) => String(text).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

// "ADA  OBI " and "ada obi" -> "Ada Obi". Names typed properly stay as they are.
function niceName(name) {
  const clean = String(name || "").replace(/\s+/g, " ").trim();
  if (clean !== clean.toUpperCase() && clean !== clean.toLowerCase()) return clean;
  return clean.toLowerCase().replace(/(^|[\s'-])(\p{L})/gu, (m, before, letter) => before + letter.toUpperCase());
}

function buildText(person) {
  const { role, hello, about, everyone, last } = letterFor(person);
  const list = (items) => items.map(([title, text]) => `- ${title}: ${text}`).join("\n");
  return [
    hello,
    about,
    `Open Lumine: ${MAIN}`,
    role.first && `${role.first.title}\n${role.first.text}\n${MAIN}${role.first.path}`,
    `What you can do\n${list(role.items)}`,
    role.change && `${role.change.title}\n${role.change.text}`,
    `For everybody\n${list(everyone)}`,
    `${last.title}\n${last.text}`,
    BACKUP && `If the link won't open on your network, use ${BACKUP}. It's the same Lumine, with the same account.`,
    "Questions? Call +234 703 110 2978 or write to bonchrissupport@gmail.com.",
    "Bonchris Industry Nig. Ltd, Kaduna. You're getting this because you have a Lumine account.",
  ]
    .filter(Boolean)
    .join("\n\n");
}

function buildHtml(person) {
  const { role, hello, about, everyone, last } = letterFor(person);
  const h2 = (text) => `<h2 style="margin:0;font-family:${FONT};font-size:21px;line-height:1.25;font-weight:800;color:${NAVY};">${escapeHtml(text)}</h2>`;
  const p = (text, style = "") => `<p style="margin:0;font-family:${FONT};font-size:16px;line-height:1.55;color:#22335C;${style}">${text}</p>`;
  const link = (url, label) => `<a href="${url}" style="color:#1B4FC4;font-weight:600;text-decoration:underline;">${escapeHtml(label)}</a>`;
  const button = (url, label, back, ink) =>
    `<table role="presentation" cellpadding="0" cellspacing="0" border="0"><tr><td bgcolor="${back}" style="border-radius:11px;background-color:${back};"><a href="${url}" style="display:inline-block;padding:15px 28px;font-family:${FONT};font-size:17px;line-height:1.2;font-weight:700;color:${ink};text-decoration:none;border-radius:11px;">${escapeHtml(label)}</a></td></tr></table>`;
  const row = (inner, top = 32) => `<tr><td class="pad" style="padding:${top}px 36px 0 36px;">${inner}</td></tr>`;
  const list = (items) =>
    `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin-top:8px;">${items
      .map(
        ([title, text], i) =>
          `<tr><td style="padding:13px 0;${i ? "border-top:1px solid #DCE7F6;" : ""}"><p style="margin:0 0 3px 0;font-family:${FONT};font-size:17px;line-height:1.35;font-weight:700;color:${NAVY};">${escapeHtml(title)}</p>${p(escapeHtml(text))}</td></tr>`
      )
      .join("")}</table>`;
  const box = (back, inner) => `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0"><tr><td class="box" bgcolor="${back}" style="background-color:${back};border-radius:14px;padding:22px 24px;">${inner}</td></tr></table>`;

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="color-scheme" content="light">
<meta name="supported-color-schemes" content="light">
<title>${SUBJECT}</title>
<style>
@media (max-width:600px){.pad{padding-left:22px !important;padding-right:22px !important}.box{padding:20px !important}.sheet{border-radius:0 !important}.edge{padding:0 !important}}
</style>
</head>
<body style="margin:0;padding:0;background-color:#EAF1FA;">
<div style="display:none;max-height:0;overflow:hidden;opacity:0;">${escapeHtml(role.preview)}</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="#EAF1FA" style="background-color:#EAF1FA;">
<tr><td align="center" class="edge" style="padding:28px 12px;">
<table role="presentation" class="sheet" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="#FFFFFF" style="max-width:600px;background-color:#FFFFFF;border-radius:18px;overflow:hidden;">
<tr><td bgcolor="${NAVY}" style="background-color:${NAVY};"><a href="${MAIN}" style="text-decoration:none;"><img src="${MAIN}/email/new-look.jpg" width="600" alt="A new look for Lumine" style="display:block;width:100%;max-width:600px;height:auto;border:0;font-family:${FONT};font-size:32px;line-height:3;font-weight:800;color:#FFFFFF;text-align:center;"></a></td></tr>
${row(`${p(escapeHtml(hello), "font-weight:700;margin-bottom:10px;")}${p(escapeHtml(about))}`)}
${row(button(MAIN, "Open Lumine", GOLD, NAVY), 22)}
${row(p(link(MAIN, shown(MAIN)), "font-size:15px;"), 12)}
${role.first ? row(box("#FFF3CF", `${h2(role.first.title)}${p(escapeHtml(role.first.text), "margin:8px 0 18px 0;")}${button(`${MAIN}${role.first.path}`, role.first.button, NAVY, "#FFFFFF")}`)) : ""}
${row(h2("What you can do"), 36)}
${row(`<img src="${MAIN}/email/${role.picture.file}" width="528" alt="${escapeHtml(role.picture.alt)}" style="display:block;box-sizing:border-box;width:100%;max-width:528px;height:auto;border:1px solid #DCE7F6;border-radius:14px;font-family:${FONT};font-size:15px;color:#22335C;">${p(escapeHtml(role.picture.caption), "font-size:14px;margin-top:8px;color:#4A5B84;")}`, 14)}
${row(list(role.items), 6)}
${role.change ? row(box("#EDF3FC", `${h2(role.change.title)}${p(escapeHtml(role.change.text), "margin-top:8px;")}`), 22) : ""}
${row(h2("For everybody"), 36)}
${row(list(everyone), 0)}
${row(h2(last.title), 28)}
${row(p(escapeHtml(last.text)), 8)}
${BACKUP ? row(p(`If the link won't open on your network, use ${link(BACKUP, shown(BACKUP))}. It's the same Lumine, with the same account.`), 12) : ""}
<tr><td class="pad" style="padding:38px 36px 0 36px;font-size:0;line-height:0;">&nbsp;</td></tr>
<tr><td class="pad" bgcolor="${NAVY}" style="background-color:${NAVY};padding:26px 36px;">
${p(`Questions? Call <a href="tel:+2347031102978" style="color:${GOLD};font-weight:700;text-decoration:none;white-space:nowrap;">+234 703 110 2978</a> or write to <a href="mailto:bonchrissupport@gmail.com" style="color:${GOLD};font-weight:700;text-decoration:none;">bonchrissupport@gmail.com</a>.`, "color:#FFFFFF;")}
${p("Bonchris Industry Nig. Ltd, Kaduna. You're getting this because you have a Lumine account.", "color:#C9D6EF;font-size:14px;margin-top:10px;")}
</td></tr>
</table>
</td></tr>
</table>
</body>
</html>`;
}

module.exports = { SUBJECT, niceName, buildText, buildHtml };
