const db = require("./db");

async function initAmicoins() {
  await db.query(`
    CREATE TABLE IF NOT EXISTS user_wallets (
      user_id BIGINT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
      balance BIGINT NOT NULL DEFAULT 0 CHECK (balance >= 0),
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS amicoins_transactions (
      id BIGSERIAL PRIMARY KEY,
      user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      amount BIGINT NOT NULL CHECK (amount <> 0),
      type VARCHAR(30) NOT NULL,
      reference VARCHAR(100),
      idempotency_key VARCHAR(120) UNIQUE,
      metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );

    CREATE INDEX IF NOT EXISTS idx_amicoins_transactions_user
      ON amicoins_transactions(user_id, created_at DESC);
  `);

  await db.query(`
    DO $$
    BEGIN
      IF EXISTS (
        SELECT 1
        FROM amicoins_transactions
        WHERE idempotency_key IS NOT NULL
        GROUP BY idempotency_key
        HAVING COUNT(*) > 1
      ) THEN
        RAISE EXCEPTION 'Hay claves de idempotencia duplicadas en Amicoins. Se requiere revisión manual.';
      END IF;

      CREATE UNIQUE INDEX IF NOT EXISTS
        idx_amicoins_transactions_idempotency_key_unique
      ON amicoins_transactions (idempotency_key);
    END
    $$;
  `);

  await db.query(`
    INSERT INTO user_wallets (user_id, balance)
    SELECT id, 0 FROM users
    ON CONFLICT (user_id) DO NOTHING
  `);

  console.log("Billeteras e historial de Amicoins preparados");
}

async function getBalance(userId) {
  const result = await db.query(
    "SELECT balance FROM user_wallets WHERE user_id = $1",
    [userId]
  );

  if (!result.rows[0]) {
    throw new Error("No se encontró la billetera de esta cuenta.");
  }

  return Number(result.rows[0].balance);
}

async function getHistory(userId, limit = 30) {
  const safeLimit = Math.max(1, Math.min(100, Number(limit) || 30));

  const result = await db.query(
    `SELECT id, amount, type, reference, metadata, created_at
     FROM amicoins_transactions
     WHERE user_id = $1
     ORDER BY created_at DESC, id DESC
     LIMIT $2`,
    [userId, safeLimit]
  );

  return result.rows;
}

async function applyMovement({
  userId,
  amount,
  type,
  reference = null,
  idempotencyKey,
  metadata = {}
}) {
  const value = Number(amount);

  if (!Number.isSafeInteger(value) || value === 0) {
    throw new Error("Cantidad de Amicoins no válida.");
  }

  if (!Number.isSafeInteger(Number(userId)) || Number(userId) <= 0) {
    throw new Error("Usuario no válido.");
  }

  const allowedTypes = new Set([
    "welcome_bonus",
    "game_win",
    "game_bet",
    "gift_received",
    "gift_sent",
    "mission_reward",
    "shop_purchase",
    "ad_reward"
  ]);

  if (typeof type !== "string" || !allowedTypes.has(type)) {
    throw new Error("Tipo de movimiento no permitido.");
  }

  if (
    metadata === null ||
    typeof metadata !== "object" ||
    Array.isArray(metadata)
  ) {
    throw new Error("Metadatos de movimiento no válidos.");
  }

  if (
    reference !== null &&
    (typeof reference !== "string" || reference.length > 100)
  ) {
    throw new Error("Referencia de movimiento no válida.");
  }

  let metadataJson;
  try {
    metadataJson = JSON.stringify(metadata);
    if (typeof metadataJson !== "string") {
      throw new Error("Metadatos no serializables.");
    }
  } catch {
    throw new Error("Los metadatos no se pueden convertir a JSON.");
  }

  if (
    typeof idempotencyKey !== "string" ||
    idempotencyKey.length < 8 ||
    idempotencyKey.length > 120
  ) {
    throw new Error("Falta una clave de operación válida.");
  }

  const client = await db.connect();

  try {
    await client.query("BEGIN");

    const account = await client.query(
      "SELECT id FROM users WHERE id = $1 FOR KEY SHARE",
      [userId]
    );

    if (!account.rows.length) {
      throw new Error("La cuenta indicada no existe.");
    }

    await client.query(
      "SELECT pg_advisory_xact_lock(hashtext($1))",
      [idempotencyKey]
    );

    const previous = await client.query(
      `SELECT id FROM amicoins_transactions
       WHERE idempotency_key = $1`,
      [idempotencyKey]
    );

    if (previous.rows.length) {
      throw new Error("Esta operación ya fue procesada.");
    }

    await client.query(
      `INSERT INTO user_wallets (user_id, balance)
       VALUES ($1, 0)
       ON CONFLICT (user_id) DO NOTHING`,
      [userId]
    );

    const wallet = await client.query(
      `SELECT balance FROM user_wallets
       WHERE user_id = $1 FOR UPDATE`,
      [userId]
    );

    const balance = Number(wallet.rows[0].balance);
    const nextBalance = balance + value;

    if (!Number.isSafeInteger(balance) || !Number.isSafeInteger(nextBalance) || nextBalance < 0) {
      throw new Error("Saldo de Amicoins insuficiente.");
    }

    await client.query(
      `UPDATE user_wallets
       SET balance = $2, updated_at = NOW()
       WHERE user_id = $1`,
      [userId, nextBalance]
    );

    const movement = await client.query(
      `INSERT INTO amicoins_transactions
       (user_id, amount, type, reference, idempotency_key, metadata)
       VALUES ($1, $2, $3, $4, $5, $6::jsonb)
       RETURNING id, user_id, amount, type, reference, created_at`,
      [
        userId,
        value,
        type,
        reference,
        idempotencyKey,
        metadataJson
      ]
    );

    await client.query("COMMIT");

    return {
      movement: movement.rows[0],
      balance: nextBalance
    };
  } catch (err) {
    try {
      await client.query("ROLLBACK");
    } catch (rollbackErr) {
      console.error("Error al revertir movimiento de Amicoins:", rollbackErr.message);
    }
    throw err;
  } finally {
    client.release();
  }
}

module.exports = {
  initAmicoins,
  getBalance,
  getHistory,
  applyMovement
};
