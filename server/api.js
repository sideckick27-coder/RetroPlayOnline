const auth = require("./auth");
const db = require("./db");
const fs = require("fs");
const pathModule = require("path");

function send(res, status, data) {
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Headers": "Content-Type, Authorization",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS"
  });
  res.end(JSON.stringify(data));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let body = "";
    req.on("data", chunk => {
      body += chunk;
      if (body.length > 10000) {
        reject(new Error("Solicitud demasiado grande."));
        req.destroy();
      }
    });
    req.on("end", () => {
      try {
        resolve(JSON.parse(body || "{}"));
      } catch {
        reject(new Error("Datos JSON inválidos."));
      }
    });
    req.on("error", reject);
  });
}

function getToken(req) {
  const header = req.headers.authorization || "";
  return header.startsWith("Bearer ") ? header.slice(7) : "";
}

async function requireAdmin(req) {
  const user = await auth.authenticate(getToken(req));
  if (!user || user.role !== "admin") {
    throw new Error("Se requiere una cuenta administradora.");
  }
  return user;
}


async function ensureGlobalEventTables() {
  await db.query(`
    CREATE TABLE IF NOT EXISTS global_event_points (
      user_id BIGINT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
      points INTEGER NOT NULL DEFAULT 0,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);

  await db.query(`
    CREATE TABLE IF NOT EXISTS global_event_daily_claims (
      user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      claim_date DATE NOT NULL,
      points INTEGER NOT NULL,
      PRIMARY KEY (user_id, claim_date)
    )
  `);
}

async function getGlobalEventSnapshot(userId) {
  const result = await db.query(`
    SELECT
      COALESCE((
        SELECT points FROM global_event_points WHERE user_id = $1
      ), 0)::int AS my_points,
      (
        SELECT COALESCE(SUM(points), 0)::int FROM global_event_points
      ) AS global_points,
      EXISTS (
        SELECT 1
        FROM global_event_daily_claims
        WHERE user_id = $1
          AND claim_date = (NOW() AT TIME ZONE 'America/Argentina/Buenos_Aires')::date
      ) AS claimed_today
  `, [userId]);

  return result.rows[0];
}

async function handleApi(req, res) {
  if (req.method === "OPTIONS") {
    res.writeHead(204, {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Headers": "Content-Type, Authorization",
      "Access-Control-Allow-Methods": "GET, POST, OPTIONS"
    });
    return res.end();
  }

  const url = new URL(req.url, "http://localhost");
  const path = url.pathname;

  if (!path.startsWith("/api/")) return false;

  try {
    if (req.method === "POST" && path === "/api/auth/register") {
      const body = await readBody(req);
      const result = await auth.register(body.username, body.password);
      return send(res, 201, result);
    }

    if (req.method === "POST" && path === "/api/auth/login") {
      const body = await readBody(req);
      const result = await auth.login(body.username, body.password);
      return send(res, 200, result);
    }

    if (req.method === "POST" && path === "/api/auth/bootstrap") {
      const body = await readBody(req);
      const result = await auth.bootstrapAdmin(
        body.username,
        body.password,
        body.secret
      );
      return send(res, 201, result);
    }

    if (req.method === "POST" && path === "/api/auth/logout") {
      await auth.logout(getToken(req));
      return send(res, 200, { message: "Sesión cerrada." });
    }

    if (req.method === "GET" && path === "/api/me") {
      const user = await auth.authenticate(getToken(req));
      if (!user) return send(res, 401, { error: "Sesión inválida." });
      return send(res, 200, { user });
    }


    if (path === "/api/event/global" &&
        (req.method === "GET" || req.method === "POST")) {
      const user = await auth.authenticate(getToken(req));
      if (!user) {
        return send(res, 401, { error: "Iniciá sesión con una cuenta aprobada." });
      }

      await ensureGlobalEventTables();

      if (req.method === "GET") {
        const snapshot = await getGlobalEventSnapshot(user.id);
        return send(res, 200, { event: snapshot });
      }

      const claim = await db.query(`
        WITH new_claim AS (
          INSERT INTO global_event_daily_claims (user_id, claim_date, points)
          VALUES (
            $1,
            (NOW() AT TIME ZONE 'America/Argentina/Buenos_Aires')::date,
            10
          )
          ON CONFLICT (user_id, claim_date) DO NOTHING
          RETURNING user_id
        ),
        updated AS (
          INSERT INTO global_event_points (user_id, points)
          SELECT user_id, 10 FROM new_claim
          ON CONFLICT (user_id)
          DO UPDATE SET
            points = global_event_points.points + EXCLUDED.points,
            updated_at = NOW()
          RETURNING points
        )
        SELECT
          EXISTS (SELECT 1 FROM new_claim) AS claimed,
          (SELECT points FROM updated) AS updated_points
      `, [user.id]);

      const snapshot = await getGlobalEventSnapshot(user.id);
      return send(res, 200, {
        claimed: claim.rows[0].claimed,
        event: snapshot,
        message: claim.rows[0].claimed
          ? "¡Reclamaste 10 puntos!"
          : "Ya reclamaste los puntos de hoy."
      });
    }

    if (req.method === "GET" && path === "/api/admin/pending") {
      await requireAdmin(req);
      return send(res, 200, { users: await auth.listPending() });
    }

    if (req.method === "GET" && path === "/api/admin/users") {
      await requireAdmin(req);
      return send(res, 200, { users: await auth.listUsers() });
    }

    const unban = path.match(/^\/api\/admin\/users\/(\d+)\/unban$/);

    if (req.method === "POST" && unban) {
      await requireAdmin(req);
      const result = await auth.unbanUser(unban[1]);
      return send(res, 200, { user: result });
    }

    const action = path.match(/^\/api\/admin\/users\/(\d+)\/(approve|reject|ban)$/);

    if (req.method === "POST" && action) {
      await requireAdmin(req);
      const body = await readBody(req);

      const status = {
        approve: "approved",
        reject: "rejected",
        ban: "banned"
      }[action[2]];

      const result = await auth.changeStatus(
        action[1],
        status,
        body.reason || null
      );

      return send(res, 200, { user: result });
    }


    if (req.method === "GET" && path === "/api/updates/manifest") {
      const file = pathModule.join(__dirname, "updates", "manifest.json");
      const content = await fs.promises.readFile(file);
      res.writeHead(200, {
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": "no-store"
      });
      res.end(content);
      return;
    }

    if (req.method === "GET" && path === "/api/updates/manifest.sig") {
      const file = pathModule.join(__dirname, "updates", "manifest.sig");
      const content = await fs.promises.readFile(file);
      res.writeHead(200, {
        "Content-Type": "application/octet-stream",
        "Cache-Control": "no-store"
      });
      res.end(content);
      return;
    }

    if (req.method === "GET" && path === "/api/updates/amigoverso.html") {
      const file = pathModule.join(__dirname, "updates", "amigoverso.html");
      const content = await fs.promises.readFile(file);
      res.writeHead(200, {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store"
      });
      res.end(content);
      return;
    }

    return send(res, 404, { error: "Ruta no encontrada." });

  } catch (err) {
    const message = err.message || "Error interno.";
    const status = message.includes("contraseña") ||
      message.includes("Usuario") ||
      message.includes("espera aprobación") ||
      message.includes("acceso") ||
      message.includes("administradora") ||
      message.includes("Clave") ||
      message.includes("administrador inicial") ? 403 : 400;

    console.error("Error API:", message);
    return send(res, status, { error: message });
  }
}

module.exports = { handleApi };
