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

  await db.query(`
    ALTER TABLE users
    ADD COLUMN IF NOT EXISTS admin_permissions JSONB NOT NULL DEFAULT '{}'::jsonb;
      ALTER TABLE users
      ADD COLUMN IF NOT EXISTS display_name VARCHAR(40),
      ADD COLUMN IF NOT EXISTS bio VARCHAR(250),
      ADD COLUMN IF NOT EXISTS avatar_path TEXT,
      ADD COLUMN IF NOT EXISTS profile_background VARCHAR(30) NOT NULL DEFAULT 'village';

    UPDATE users
    SET role = 'admin'
    WHERE role = 'owner'
      AND username_normalized <> 'nahuel';

    UPDATE users
    SET role = 'owner'
    WHERE username_normalized = 'nahuel';

    CREATE UNIQUE INDEX IF NOT EXISTS idx_users_single_owner
    ON users (role) WHERE role = 'owner';
  `);
  console.log("Cuentas y permisos administrativos preparados");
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
    `SELECT id, username, password_hash, role, status, admin_permissions, display_name, bio, avatar_path, profile_background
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
      role: user.role,
      permissions: user.admin_permissions || {},
      display_name: user.display_name,
      bio: user.bio,
      avatar_path: user.avatar_path,
      profile_background: user.profile_background
    }
  };
}

async function authenticate(token) {
  if (!token || typeof token !== "string") return null;

  const result = await db.query(
    `SELECT u.id, u.username, u.role, u.status, u.admin_permissions, u.display_name, u.bio, u.avatar_path, u.profile_background
     FROM user_sessions s
     JOIN users u ON u.id = s.user_id
     WHERE s.token_hash = $1
       AND s.expires_at > NOW()`,
    [hashToken(token)]
  );

  const user = result.rows[0];

  if (!user || user.status !== "approved") return null;
  return { ...user, permissions: user.admin_permissions || {} };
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
     WHERE id = $1 AND role NOT IN ('admin', 'owner') AND status = 'banned'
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
     WHERE id = $1 AND role NOT IN ('admin', 'owner')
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
    "SELECT id FROM users WHERE role IN ('owner', 'admin') LIMIT 1"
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
     VALUES ('Nahuel', 'nahuel', $1, 'owner', 'approved', NOW())`,
    [hash]
  );

  return { message: "Administrador Nahuel creado correctamente." };
}


const ADMIN_PERMISSIONS = Object.freeze([
  "manage_members",
  "moderate_messages",
  "manage_reports",
  "manage_events",
  "manage_announcements",
  "access_admin_room"
]);

function canAdmin(user, permission) {
  if (!user) return false;
  if (user.role === "owner") return true;
  if (user.role !== "admin") return false;
  return user.permissions?.[permission] === true;
}

async function listAdmins() {
  const result = await db.query(`
    SELECT id, username, role, status, admin_permissions, created_at
    FROM users
    WHERE role IN ('owner', 'admin')
    ORDER BY CASE WHEN role = 'owner' THEN 0 ELSE 1 END, username
  `);
  return result.rows.map(user => ({
    ...user,
    permissions: user.admin_permissions || {}
  }));
}

async function promoteAdmin(actor, id) {
  if (!actor || actor.role !== "owner") {
    throw new Error("Solo el administrador principal puede nombrar administradores.");
  }

  const result = await db.query(`
    UPDATE users
    SET role = 'admin', admin_permissions = '{}'::jsonb
    WHERE id = $1 AND role = 'member' AND status = 'approved'
    RETURNING id, username, role, status, admin_permissions
  `, [id]);

  if (!result.rows.length) {
    throw new Error("No se encontró un miembro aprobado que pueda ser administrador.");
  }

  await db.query("DELETE FROM user_sessions WHERE user_id = $1", [id]);

  return {
    ...result.rows[0],
    permissions: result.rows[0].admin_permissions || {}
  };
}

async function removeAdmin(actor, id) {
  if (!actor || actor.role !== 'owner') {
    throw new Error("Solo el administrador principal puede quitar cargos administrativos.");
  }

  const result = await db.query(`
    UPDATE users
    SET role = 'member', admin_permissions = '{}'::jsonb
    WHERE id = $1 AND role = 'admin'
    RETURNING id, username, role, status
  `, [id]);

  if (!result.rows.length) {
    throw new Error("No se encontró un administrador secundario modificable.");
  }

  await db.query("DELETE FROM user_sessions WHERE user_id = $1", [id]);

  return result.rows[0];
}

async function setAdminPermissions(actor, id, permissions) {
  if (!actor || actor.role !== 'owner') {
    throw new Error("Solo el administrador principal puede modificar permisos.");
  }
  if (!permissions || typeof permissions !== 'object' || Array.isArray(permissions)) {
    throw new Error("La lista de permisos no es válida.");
  }

  const unknown = Object.keys(permissions).filter(
    key => !ADMIN_PERMISSIONS.includes(key)
  );
  if (unknown.length) {
    throw new Error("Se intentó asignar un permiso no autorizado.");
  }

  const clean = {};
  for (const permission of ADMIN_PERMISSIONS) {
    if (permissions[permission] !== undefined &&
        typeof permissions[permission] !== 'boolean') {
      throw new Error("Los permisos deben ser valores verdadero o falso.");
    }
    clean[permission] = permissions[permission] === true;
  }

  const result = await db.query(`
    UPDATE users
    SET admin_permissions = $2::jsonb
    WHERE id = $1 AND role = 'admin'
    RETURNING id, username, role, admin_permissions
  `, [id, JSON.stringify(clean)]);

  if (!result.rows.length) {
    throw new Error("No se encontró un administrador secundario.");
  }

  await db.query("DELETE FROM user_sessions WHERE user_id = $1", [id]);

  return {
    ...result.rows[0],
    permissions: result.rows[0].admin_permissions || {}
  };
}


async function setSecondaryAdminStatus(actor, id, status, reason = null) {
  if (!actor || actor.role !== "owner") {
    throw new Error("Solo el administrador principal puede bloquear o desbloquear administradores.");
  }

  if (!["approved", "banned"].includes(status)) {
    throw new Error("Estado no válido para un administrador secundario.");
  }

  const result = await db.query(`
    UPDATE users
    SET status = $2,
        banned_at = CASE WHEN $2 = 'banned' THEN NOW() ELSE NULL END,
        ban_reason = CASE WHEN $2 = 'banned' THEN $3 ELSE NULL END,
        approved_at = CASE WHEN $2 = 'approved' THEN COALESCE(approved_at, NOW()) ELSE approved_at END
    WHERE id = $1 AND role = 'admin'
    RETURNING id, username, role, status, admin_permissions
  `, [id, status, reason]);

  if (!result.rows.length) {
    throw new Error("No se encontró un administrador secundario.");
  }

  await db.query("DELETE FROM user_sessions WHERE user_id = $1", [id]);

  return {
    ...result.rows[0],
    permissions: result.rows[0].admin_permissions || {}
  };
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
  bootstrapAdmin,
  ADMIN_PERMISSIONS,
  canAdmin,
  listAdmins,
  promoteAdmin,
  removeAdmin,
  setAdminPermissions,
  setSecondaryAdminStatus
};
