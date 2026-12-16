const { Pool } = require("pg");

console.log("DIAGNOSTICO DATABASE_URL:", Boolean(process.env.DATABASE_URL));
if (!process.env.DATABASE_URL) {
  throw new Error("Falta la variable DATABASE_URL");
}

const connection = new URL(process.env.DATABASE_URL);
connection.searchParams.set("sslmode", "verify-full");

const pool = new Pool({
  connectionString: connection.toString(),
  max: 5,
  idleTimeoutMillis: 30000,
  connectionTimeoutMillis: 15000
});

pool.on("error", err => {
  console.error("Error inesperado en PostgreSQL:", err.message);
});

module.exports = pool;
