const crypto = require("crypto");
const bcrypt = require("bcryptjs");
const db = require("./db");

const SESSION_DAYS = 30;

async function initAuth() {
  await db.query(`
    CREATE TABLE IF NOT EXISTS users (
      id BIGSERIAL PRIMARY KEY,
      username VARCHAR(40) NOT NULL,
      username_normalized VARCHAR(40) NOT NULL UNIQUE,
      password_hash TEXT NOT NULL,
      role VARCHAR(10) NOT NULL DEFAULT 'member',
      status VARCHAR(12) NOT NULL DEFAULT 'pending',
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      approved_at TIMESTAMPTZ,
      banned_at TIMESTAMPTZ,
      ban_reason TEXT
    );

    CREATE TABLE IF NOT EXISTS user_sessions (
      id BIGSERIAL PRIMARY KEY,
      user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      token_hash TEXT NOT NULL UNIQUE,
      expires_at TIMESTAMPTZ NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );

    CREATE INDEX IF NOT EXISTS idx_sessions_user
    ON user_sessions(user_id);
  `);
  console.log("Tablas de cuentas preparadas");
}

function hashToken(token) {
  return crypto.createHash("sha256").update(token).digest("hex");
}

function normalizeUsername(username) {
  return String(username || "").trim().toLowerCase();
}

async function register(username, password) {
  const name = String(username || "").trim();
  const normalized = normalizeUsername(name);

  if (!/^[a-zA-Z0-9_áéíóúÁÉÍÓÚñÑ ]{3,40}$/.test(name)) {
    throw new Error("El nombre debe tener entre 3 y 40 caracteres.");
  }

  if (typeof password !== "string" || password.length < 8 || password.length > 72) {
    throw new Error("La contraseña debe tener entre 8 y 72 caracteres.");
  }

  const passwordHash = await bcrypt.hash(password, 12);

  try {
    await db.query(
      `INSERT INTO users
       (username, username_normalized, password_hash)
       VALUES ($1, $2, $3)`,
      [name, normalized, passwordHash]
    );
  } catch (err) {
    if (err.code === "23505") {
      throw new Error("Ese nombre de usuario ya está registrado.");
    }
    throw err;
  }

  return { message: "Registro recibido. Esperá la aprobación del administrador." };
}

async function login(username, password) {
  const normalized = normalizeUsername(username);

  const result = await db.query(
    `SELECT id, username, password_hash, role, status
     FROM users WHERE username_normalized = $1`,
    [normalized]
  );

  const user = result.rows[0];

  if (!user || !(await bcrypt.compare(String(password || ""), user.password_hash))) {
    throw new Error("Usuario o contraseña incorrectos.");
  }

  if (user.status === "pending") {
    throw new Error("Tu cuenta todavía espera aprobación.");
  }

  if (user.status !== "approved") {
    throw new Error("Esta cuenta no tiene acceso a Amigoverso.");
  }

  const token = crypto.randomBytes(32).toString("hex");
  const tokenHash = hashToken(token);

  await db.query(
    `INSERT INTO user_sessions (user_id, token_hash, expires_at)
     VALUES ($1, $2, NOW() + ($3 * INTERVAL '1 day'))`,
    [user.id, tokenHash, SESSION_DAYS]
  );

  return {
    token,
    user: {
      id: user.id,
      username: user.username,
      role: user.role
    }
  };
}

async function authenticate(token) {
  if (!token || typeof token !== "string") return null;

  const result = await db.query(
    `SELECT u.id, u.username, u.role, u.status
     FROM user_sessions s
     JOIN users u ON u.id = s.user_id
     WHERE s.token_hash = $1
       AND s.expires_at > NOW()`,
    [hashToken(token)]
  );

  const user = result.rows[0];

  if (!user || user.status !== "approved") return null;
  return user;
}

async function logout(token) {
  if (!token) return;
  await db.query(
    "DELETE FROM user_sessions WHERE token_hash = $1",
    [hashToken(token)]
  );
}

async function listPending() {
  const result = await db.query(
    `SELECT id, username, created_at
     FROM users WHERE status = 'pending'
     ORDER BY created_at ASC`
  );
  return result.rows;
}

async function listUsers() {
  const result = await db.query(
    `SELECT id, username, role, status, created_at,
            approved_at, banned_at, ban_reason
     FROM users
     ORDER BY created_at DESC`
  );
  return result.rows;
}

async function unbanUser(id) {
  const result = await db.query(
    `UPDATE users
     SET status = 'approved',
         banned_at = NULL,
         ban_reason = NULL,
         approved_at = COALESCE(approved_at, NOW())
     WHERE id = $1 AND role <> 'admin' AND status = 'banned'
     RETURNING id, username, status`,
    [id]
  );

  if (!result.rows.length) {
    throw new Error("No se encontró una cuenta bloqueada.");
  }

  return result.rows[0];
}

async function changeStatus(id, status, reason = null) {
  if (!["approved", "rejected", "banned"].includes(status)) {
    throw new Error("Estado no válido.");
  }

  const result = await db.query(
    `UPDATE users
     SET status = $2::text,
         approved_at = CASE WHEN $2::text = 'approved' THEN NOW() ELSE approved_at END,
         banned_at = CASE WHEN $2::text = 'banned' THEN NOW() ELSE NULL END,
         ban_reason = CASE WHEN $2::text = 'banned' THEN $3::text ELSE NULL END
     WHERE id = $1 AND role <> 'admin'
     RETURNING id, username, status`,
    [id, status, reason]
  );

  if (!result.rows.length) {
    throw new Error("No se encontró una cuenta modificable.");
  }

  if (status !== "approved") {
    await db.query(
      "DELETE FROM user_sessions WHERE user_id = $1",
      [id]
    );
  }

  return result.rows[0];
}

async function bootstrapAdmin(username, password, secret) {
  const expected = Buffer.from(String(process.env.BOOTSTRAP_SECRET || ""));
  const supplied = Buffer.from(String(secret || ""));
  if (!process.env.BOOTSTRAP_SECRET ||
      !secret ||
      expected.length !== supplied.length ||
      !crypto.timingSafeEqual(supplied, expected)) {
    throw new Error("Clave de configuración incorrecta.");
  }

  const existing = await db.query(
    "SELECT id FROM users WHERE role = 'admin' LIMIT 1"
  );

  if (existing.rows.length) {
    throw new Error("El administrador inicial ya fue creado.");
  }

  if (String(username).trim().toLowerCase() !== "nahuel") {
    throw new Error("El primer administrador debe llamarse Nahuel.");
  }

  if (typeof password !== "string" || password.length < 8 || password.length > 72) {
    throw new Error("La contraseña debe tener entre 8 y 72 caracteres.");
  }

  const hash = await bcrypt.hash(password, 12);

  await db.query(
    `INSERT INTO users
     (username, username_normalized, password_hash, role, status, approved_at)
     VALUES ('Nahuel', 'nahuel', $1, 'admin', 'approved', NOW())`,
    [hash]
  );

  return { message: "Administrador Nahuel creado correctamente." };
}

module.exports = {
  initAuth,
  register,
  login,
  authenticate,
  logout,
  listPending,
  listUsers,
  unbanUser,
  changeStatus,
  bootstrapAdmin
};
