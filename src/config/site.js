// The addresses Lumine is served from. Both run the same site on the same
// accounts and orders. The first opens on networks that block the second, so
// links we send out point to it.
const LIVE_SITES = [
  "https://lumine-dms-frontend-vert.vercel.app",
  "https://lumine-web-of44.onrender.com",
];

const clientUrl = (process.env.CLIENT_URL || "http://localhost:5173").replace(/\/+$/, "");

// Where links in emails and phone alerts go. When CLIENT_URL is set to any
// other address, such as a domain of our own, links follow it.
const linkUrl = LIVE_SITES.includes(clientUrl) ? LIVE_SITES[0] : clientUrl;

// The www / non-www twin of CLIENT_URL, so the site works whichever one
// somebody types.
function twinOf(address) {
  try {
    const u = new URL(address);
    if (u.hostname === "localhost") return null;
    const twin = u.hostname.startsWith("www.") ? u.hostname.slice(4) : `www.${u.hostname}`;
    return `${u.protocol}//${twin}${u.port ? `:${u.port}` : ""}`;
  } catch {
    return null; // not a valid URL: fall back to the plain value only
  }
}

// Every address the site may call this server from. localhost:5173 is Vite's
// dev server, so local work can use the same server without changing this.
// EXTRA_ORIGINS adds more, separated by commas.
const allowedOrigins = [
  "http://localhost:5173",
  clientUrl,
  twinOf(clientUrl),
  ...LIVE_SITES,
  ...(process.env.EXTRA_ORIGINS || "").split(",").map((o) => o.trim()),
].filter(Boolean);

// The address this person is using right now, so that paying brings them back
// to the site they're signed in on.
function siteFor(origin) {
  return allowedOrigins.includes(origin) ? origin : clientUrl;
}

module.exports = { LIVE_SITES, clientUrl, linkUrl, allowedOrigins, siteFor };
