const { Pool } = require("pg");
require("dotenv").config();

// On Vercel every function instance has its own pool, so keep it tiny and let
// the database's pooler (Supabase/Supavisor) fan the connections in.
const onServerless = !!process.env.VERCEL;

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  max: onServerless ? 3 : 10,
  idleTimeoutMillis: onServerless ? 10000 : 30000,
  ssl:
    process.env.NODE_ENV === "production"
      ? { rejectUnauthorized: false }
      : false,
  // Keep connections warm. The default (10 s idle) meant almost every login
  // after a quiet moment paid for a brand-new TLS connection to the database.
  idleTimeoutMillis: 10 * 60 * 1000,
  keepAlive: true,
  max: 10,
});

pool.on("error", (err) => {
  console.error("Unexpected database error:", err);
  // A long-running server restarts cleanly; a serverless function must not
  // kill itself over one dropped idle connection.
  if (!onServerless) process.exit(1);
});

module.exports = {
  query: (text, params) => pool.query(text, params),
  pool,
};
