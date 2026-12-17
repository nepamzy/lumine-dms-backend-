const { Pool } = require("pg");
require("dotenv").config();

// On Vercel every function instance has its own pool, so keep it tiny and let
// the database's pooler (Supabase/Supavisor) fan the connections in.
const onServerless = !!process.env.VERCEL;

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  max: onServerless ? 3 : 10,
  // Keep connections warm on the long-running server: a login after a quiet
  // moment otherwise pays for a brand-new TLS connection to the database.
  idleTimeoutMillis: onServerless ? 10000 : 10 * 60 * 1000,
  keepAlive: true,
  ssl:
    process.env.NODE_ENV === "production"
      ? { rejectUnauthorized: false }
      : false,
});

pool.on("error", (err) => {
  // An idle connection was dropped (the database pooler restarts or recycles
  // connections now and then). The pool discards that one connection and
  // opens a fresh one on the next query, so the server must keep running.
  // Exiting here used to crash the whole API and cause minutes of
  // "can't reach Lumine" until Render restarted it.
  console.error("Idle database connection dropped:", err && err.message);
});

module.exports = {
  query: (text, params) => pool.query(text, params),
  pool,
};
