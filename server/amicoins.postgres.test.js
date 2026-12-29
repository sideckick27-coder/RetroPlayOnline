"use strict";

const assert = require("node:assert/strict");
const Module = require("node:module");
const path = require("node:path");
const { Pool } = require("pg");

async function main() {
  if (!process.env.DATABASE_URL) {
    throw new Error("Falta DATABASE_URL para la prueba temporal");
  }

  const pool = new Pool({
    connectionString: process.env.DATABASE_URL,
    ssl: false
  });

  const originalLoad = Module._load;
  const authPath = path.resolve(__dirname, "auth.js");
  const amicoinsPath = path.resolve(__dirname, "amicoins.js");

  Module._load = function (request, parent, isMain) {
    if (
      request === "./db" &&
      parent &&
      [authPath, amicoinsPath].includes(parent.filename)
    ) {
      return pool;
    }
    return originalLoad.call(this, request, parent, isMain);
  };

  try {
    const auth = require("./auth");
    const amicoins = require("./amicoins");

    await auth.initAuth();
    await amicoins.initAmicoins();

    const index = await pool.query(`
      SELECT indexdef
      FROM pg_indexes
      WHERE tablename = 'amicoins_transactions'
        AND indexname = 'idx_amicoins_transactions_idempotency_key_unique'
    `);

    assert.equal(index.rows.length, 1);
    assert.match(index.rows[0].indexdef, /UNIQUE/i);
    console.log("OK: PostgreSQL creó el índice único.");

    await pool.query(`
      ALTER TABLE amicoins_transactions
      DROP CONSTRAINT IF EXISTS amicoins_transactions_idempotency_key_key
    `);
    await pool.query(`
      DROP INDEX IF EXISTS idx_amicoins_transactions_idempotency_key_unique
    `);

    const user = await pool.query(`
      INSERT INTO users (username, username_normalized, password_hash)
      VALUES ('test_amicoins', 'test_amicoins', 'test')
      RETURNING id
    `);

    await pool.query(`
      INSERT INTO amicoins_transactions
        (user_id, amount, type, idempotency_key)
      VALUES
        ($1, 10, 'game_win', 'duplicate-test-key'),
        ($1, 20, 'game_win', 'duplicate-test-key')
    `, [user.rows[0].id]);

    await assert.rejects(
      amicoins.initAmicoins(),
      /claves de idempotencia duplicadas/
    );

    console.log("OK: PostgreSQL detectó duplicados y detuvo la inicialización.");
    console.log("PRUEBA POSTGRESQL COMPLETADA.");
  } finally {
    Module._load = originalLoad;
    await pool.end();
  }
}

main().catch((error) => {
  console.error("FALLO EN PRUEBA POSTGRESQL:", error.message);
  process.exitCode = 1;
});
