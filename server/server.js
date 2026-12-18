const { WebSocketServer } = require("ws");
const http = require("http");
const crypto = require("crypto");
const db = require("./db");
const { checkSupabase } = require("./supabase");
const auth = require("./auth");
const { handleApi } = require("./api");

const PORT = Number(process.env.PORT || 8080);
const httpServer = http.createServer(async (req, res) => {
  try {
    const handled = await handleApi(req, res);
    if (handled !== false) return;
    res.writeHead(200, { "Content-Type": "text/plain" });
    res.end("Amigoverso server OK");
  } catch (err) {
    console.error("Error HTTP:", err.message);
    if (!res.headersSent) res.writeHead(500);
    res.end("Error interno");
  }
});

const wss = new WebSocketServer({ server: httpServer });
const rooms = new Map();

const chatRooms = new Set([
  "general", "peliculas", "series", "novelas",
  "doramas", "anime", "caricaturas", "pokemon",
  "videojuegos", "musica", "mundo", "ayuda"
]);

function send(ws, data) {
  if (ws.readyState === 1) ws.send(JSON.stringify(data));
}

function makeCode() {
  const chars = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  let code;
  do {
    code = Array.from(
      crypto.randomBytes(6),
      b => chars[b % chars.length]
    ).join("");
  } while (rooms.has(code));
  return code;
}

function leave(ws) {
  const code = ws.roomCode;
  if (!code) return;
  const room = rooms.get(code);
  ws.roomCode = null;
  if (!room) return;
  room.players = room.players.filter(p => p !== ws);
  for (const p of room.players) {
    send(p, { type: "peer-left" });
  }
  if (room.players.length === 0) rooms.delete(code);
}


async function createSignedMediaUrl(objectPath) {
  const baseUrl = process.env.SUPABASE_URL;
  const secret = process.env.SUPABASE_SECRET_KEY;
  if (!baseUrl || !secret || !objectPath) return null;

  try {
    const bucket = "Amigoverso-media";
    const encodedPath = objectPath.split("/").map(encodeURIComponent).join("/");
    const endpoint = `${baseUrl.replace(/\/$/, "")}/storage/v1/object/sign/${encodeURIComponent(bucket)}/${encodedPath}`;

    const response = await fetch(endpoint, {
      method: "POST",
      headers: {
        apikey: secret,
        Authorization: `Bearer ${secret}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({ expiresIn: 3600 })
    });

    if (!response.ok) {
      console.error("No se pudo generar enlace de imagen:", response.status);
      return null;
    }

    const data = await response.json();
    const signed = data.signedURL || data.signedUrl;
    if (!signed) return null;
    if (signed.startsWith("https://") || signed.startsWith("http://")) return signed;

    return `${baseUrl.replace(/\/$/, "")}/storage/v1${signed.startsWith("/") ? signed : "/" + signed}`;
  } catch (err) {
    console.error("Error generando enlace de imagen:", err.message);
    return null;
  }
}

async function joinChat(ws, msg) {
  const roomId = String(msg.roomId || "");
  const username = ws.authUser?.username;

  if (!ws.authUser) {
    return send(ws, { type: "error", message: "Iniciá sesión para entrar al chat." });
  }

  if (!chatRooms.has(roomId)) {
    return send(ws, { type: "error", message: "Sala no válida." });
  }
  if (!username) {
    return send(ws, { type: "error", message: "Escribí un nombre." });
  }

  ws.chatRoomId = roomId;
  ws.chatUsername = username;

  try {
    const result = await db.query(
      `SELECT m.id, m.room_id, m.username, m.message, m.created_at,
              m.user_id, m.deleted_at, m.reply_to_id,
              m.media_path, m.media_mime, m.media_kind,
              r.username AS reply_username,
              CASE WHEN r.deleted_at IS NOT NULL
                   THEN 'Este mensaje fue eliminado'
                   ELSE r.message
              END AS reply_message,
              COALESCE(
                (
                  SELECT json_agg(json_build_object('emoji', x.emoji, 'count', x.total, 'user_ids', x.user_ids))
                  FROM (
                    SELECT emoji, COUNT(*)::int AS total, ARRAY_AGG(user_id::text) AS user_ids
                    FROM chat_message_reactions
                    WHERE message_id = m.id
                    GROUP BY emoji
                  ) x
                ),
                '[]'::json
              ) AS reactions,
              (
                SELECT emoji
                FROM chat_message_reactions
                WHERE message_id = m.id AND user_id = $2
              ) AS my_reaction
       FROM chat_messages m
       LEFT JOIN chat_messages r ON r.id = m.reply_to_id
       WHERE m.room_id = $1
         AND m.id > COALESCE((
           SELECT c.last_message_id
           FROM chat_room_clears c
           WHERE c.user_id = $2 AND c.room_id = $1
         ), 0)
         AND NOT EXISTS (
           SELECT 1 FROM chat_message_hidden h
           WHERE h.message_id = m.id
             AND h.user_id = $2
         )
       ORDER BY m.id DESC
       LIMIT 50`,
      [roomId, ws.authUser.id]
    );

    send(ws, {
      type: "chat-history",
      roomId,
      messages: await Promise.all(result.rows.reverse().map(async item => ({
        ...item,
        media_url: item.media_path ? await createSignedMediaUrl(item.media_path) : null
      })))
    });
  } catch (err) {
    console.error("Error cargando mensajes:", err.message);
    send(ws, {
      type: "error",
      message: "No se pudo cargar el historial."
    });
  }
}

async function sendChat(ws, msg) {
  const roomId = ws.chatRoomId;
  if (!roomId || !chatRooms.has(roomId)) return;

  const message = String(msg.message || "").trim();
  const mediaPath = String(msg.mediaPath || "").trim();

  if ((!message && !mediaPath) || message.length > 1000) {
    return send(ws, {
      type: "error",
      message: "Escribí un mensaje o adjuntá una imagen."
    });
  }

  const mediaKind = mediaPath ? (msg.mediaKind === "sticker" ? "sticker" : "image") : null;

  if (mediaPath) {
    const match = mediaPath.match(/^([0-9]+)\/([0-9a-f-]+\.(?:jpg|png|webp))$/i);
    if (!match) {
      return send(ws, { type: "error", message: "La imagen adjunta no es válida." });
    }

    if (mediaKind === "sticker") {
      const owned = await db.query(
        "SELECT id FROM user_stickers WHERE user_id = $1 AND media_path = $2",
        [ws.authUser.id, mediaPath]
      );
      if (!owned.rows.length) {
        return send(ws, { type: "error", message: "Ese sticker no está en tu colección." });
      }
    } else if (match[1] !== String(ws.authUser.id)) {
      return send(ws, { type: "error", message: "La imagen adjunta no te pertenece." });
    }
  }

  const mediaMime = mediaPath
    ? ({ jpg: "image/jpeg", png: "image/png", webp: "image/webp" }[mediaPath.split(".").pop().toLowerCase()])
    : null;

  try {
    let reply = null;
    const replyToId = msg.replyToId;

    if (replyToId !== undefined && replyToId !== null) {
      if (!/^\d+$/.test(String(replyToId)) || Number(replyToId) <= 0) {
        return send(ws, { type: "error", message: "Mensaje citado no válido." });
      }

      const parent = await db.query(
        `SELECT id, username, message, deleted_at
         FROM chat_messages
         WHERE id = $1 AND room_id = $2`,
        [replyToId, roomId]
      );

      if (!parent.rows.length) {
        return send(ws, { type: "error", message: "El mensaje citado ya no existe en esta sala." });
      }

      reply = parent.rows[0];
    }

    const result = await db.query(
      `INSERT INTO chat_messages
       (room_id, username, message, user_id, reply_to_id, media_path, media_mime, media_kind)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
       RETURNING id, room_id, username, message, created_at,
                 user_id, deleted_at, reply_to_id, media_path, media_mime, media_kind`,
      [roomId, ws.chatUsername, message, ws.authUser.id,
       reply ? reply.id : null, mediaPath || null, mediaMime, mediaKind]
    );

    const savedMessage = result.rows[0];
    savedMessage.media_url = savedMessage.media_path
      ? await createSignedMediaUrl(savedMessage.media_path)
      : null;
    savedMessage.reply_username = reply ? reply.username : null;
    savedMessage.reply_message = reply
      ? (reply.deleted_at ? "Este mensaje fue eliminado" : reply.message)
      : null;

    const data = {
      type: "chat-message",
      message: savedMessage
    };

    for (const client of wss.clients) {
      if (client.readyState === 1 && client.chatRoomId === roomId) {
        send(client, data);
      }
    }
  } catch (err) {
    console.error("Error guardando mensaje:", err.message);
    send(ws, {
      type: "error",
      message: "No se pudo enviar el mensaje."
    });
  }
}

async function reactToChatMessage(ws, msg) {
  const roomId = ws.chatRoomId;
  const user = ws.authUser;
  const messageId = String(msg.messageId || "");
  const emoji = String(msg.emoji || "");

  const allowed = ["❤️", "😂", "😮", "😢", "👍", "🔥"];

  if (!user || !roomId || !/^\d+$/.test(messageId) || !allowed.includes(emoji)) {
    return send(ws, { type: "error", message: "Reacción no válida." });
  }

  try {
    const found = await db.query(
      `SELECT id FROM chat_messages
       WHERE id = $1 AND room_id = $2 AND deleted_at IS NULL`,
      [messageId, roomId]
    );

    if (!found.rows.length) {
      return send(ws, { type: "error", message: "El mensaje ya no existe." });
    }

    const existing = await db.query(
      `SELECT emoji FROM chat_message_reactions
       WHERE message_id = $1 AND user_id = $2`,
      [messageId, user.id]
    );

    if (existing.rows.length && existing.rows[0].emoji === emoji) {
      await db.query(
        `DELETE FROM chat_message_reactions
         WHERE message_id = $1 AND user_id = $2`,
        [messageId, user.id]
      );
    } else {
      await db.query(
        `INSERT INTO chat_message_reactions (message_id, user_id, emoji)
         VALUES ($1, $2, $3)
         ON CONFLICT (message_id, user_id)
         DO UPDATE SET emoji = EXCLUDED.emoji, created_at = NOW()`,
        [messageId, user.id, emoji]
      );
    }

    const result = await db.query(
      `SELECT emoji, COUNT(*)::int AS count, ARRAY_AGG(user_id::text) AS user_ids
       FROM chat_message_reactions
       WHERE message_id = $1
       GROUP BY emoji`,
      [messageId]
    );

    const data = {
      type: "chat-reactions-updated",
      messageId,
      reactions: result.rows
    };

    for (const client of wss.clients) {
      if (client.readyState === 1 && client.chatRoomId === roomId) {
        send(client, data);
      }
    }
  } catch (err) {
    console.error("Error guardando reacción:", err.message);
    send(ws, { type: "error", message: "No se pudo guardar la reacción." });
  }
}

async function clearChatConversation(ws, msg) {
  const user = ws.authUser;
  const roomId = ws.chatRoomId;

  if (!user || !roomId || msg.roomId !== roomId) {
    return send(ws, { type: "error", message: "Solicitud de limpieza inválida." });
  }

  try {
    await db.query(
      `INSERT INTO chat_room_clears (user_id, room_id, last_message_id)
       SELECT $1, $2::varchar(40), COALESCE(MAX(id), 0)
       FROM chat_messages
       WHERE room_id::varchar(40) = $2::varchar(40)
       ON CONFLICT (user_id, room_id)
       DO UPDATE SET
         last_message_id = GREATEST(chat_room_clears.last_message_id, EXCLUDED.last_message_id),
         cleared_at = NOW()`,
      [user.id, roomId]
    );

    send(ws, { type: "chat-cleared", roomId });
  } catch (err) {
    console.error("Error limpiando conversación:", err.message);
    send(ws, { type: "error", message: "No se pudo borrar la conversación." });
  }
}

async function deleteChatMessage(ws, msg) {
  const user = ws.authUser;
  const roomId = ws.chatRoomId;
  const messageId = String(msg.messageId || "").trim();
  const mode = msg.mode;

  if (!user || !roomId || !/^\d+$/.test(messageId)) {
    return send(ws, { type: "error", message: "Solicitud de eliminación inválida." });
  }

  try {
    if (mode === "me") {
      await db.query(
        `INSERT INTO chat_message_hidden (message_id, user_id)
         SELECT id, $2 FROM chat_messages
         WHERE id = $1 AND room_id = $3
         ON CONFLICT DO NOTHING`,
        [messageId, user.id, roomId]
      );
      return send(ws, { type: "chat-message-hidden", messageId });
    }

    if (mode !== "everyone") {
      return send(ws, { type: "error", message: "Opción de eliminación inválida." });
    }

    const found = await db.query(
      `SELECT id, user_id FROM chat_messages
       WHERE id = $1 AND room_id = $2`,
      [messageId, roomId]
    );

    if (!found.rows.length) {
      return send(ws, { type: "error", message: "El mensaje ya no existe." });
    }

    const isAdmin = user.role === "admin";
    const isAuthor = String(found.rows[0].user_id) === String(user.id);

    if (!isAdmin && !isAuthor) {
      return send(ws, { type: "error", message: "Solo el autor o un administrador pueden eliminarlo para todos." });
    }

    const result = await db.query(
      `UPDATE chat_messages
       SET message = 'Este mensaje fue eliminado',
           deleted_at = NOW()
       WHERE id = $1 AND room_id = $2
       RETURNING id, room_id, username, message, created_at, user_id, deleted_at`,
      [messageId, roomId]
    );

    const data = { type: "chat-message-updated", message: result.rows[0] };
    for (const client of wss.clients) {
      if (client.readyState === 1 && client.chatRoomId === roomId) {
        send(client, data);
      }
    }
  } catch (err) {
    console.error("Error eliminando mensaje:", err.message);
    send(ws, { type: "error", message: "No se pudo eliminar el mensaje." });
  }
}

wss.on("connection", ws => {
  ws.on("message", raw => {
    let msg;
    try {
      msg = JSON.parse(raw.toString());
    } catch {
      return send(ws, {
        type: "error",
        message: "Mensaje inválido."
      });
    }

    if (!msg || typeof msg.type !== "string") return;

    // AUTENTICACIÓN DEL CHAT
    if (msg.type === "chat-auth") {
      auth.authenticate(msg.token)
        .then(user => {
          if (!user) {
            ws.authUser = null;
            return send(ws, { type: "error", message: "Sesión inválida. Volvé a iniciar sesión." });
          }
          ws.authUser = user;
          send(ws, { type: "chat-auth-ok", id: user.id, username: user.username, role: user.role });
        })
        .catch(() => send(ws, { type: "error", message: "No se pudo validar la sesión." }));
      return;
    }

    // CHAT ONLINE
    if (msg.type === "chat-join") {
      joinChat(ws, msg);
      return;
    }

    if (msg.type === "chat-send") {
      sendChat(ws, msg);
      return;
    }
    if (msg.type === "chat-delete") {
      deleteChatMessage(ws, msg);
      return;
    }

    if (msg.type === "chat-clear") {
      clearChatConversation(ws, msg);
      return;
    }

    if (msg.type === "chat-react") {
      reactToChatMessage(ws, msg);
      return;
    }

    if (msg.type === "chat-leave") {
      ws.chatRoomId = null;
      ws.chatUsername = null;
      return;
    }

    // SALAS PPSSPP
    if (msg.type === "create") {
      if (ws.roomCode) leave(ws);
      const code = makeCode();
      const room = {
        players: [ws],
        console: String(msg.console || "").slice(0, 40),
        game: String(msg.game || "").slice(0, 80)
      };
      rooms.set(code, room);
      ws.roomCode = code;
      return send(ws, { type: "created", code, players: 1 });
    }

    if (msg.type === "join") {
      const code = String(msg.code || "").toUpperCase();
      const room = rooms.get(code);
      if (!room) {
        return send(ws, {
          type: "error",
          message: "No existe esa sala."
        });
      }
      if (room.players.length >= 2) {
        return send(ws, {
          type: "error",
          message: "La sala está llena."
        });
      }
      if (ws.roomCode) leave(ws);
      room.players.push(ws);
      ws.roomCode = code;
      send(ws, { type: "joined", code, players: room.players.length });
      for (const p of room.players) {
        if (p !== ws) {
          send(p, { type: "peer-joined", players: 2 });
        }
      }
      return;
    }

    if (msg.type === "leave") {
      leave(ws);
      return;
    }

    if (msg.type === "input") {
      const room = rooms.get(ws.roomCode);
      if (!room || !room.players.includes(ws)) return;
      if (
        !msg.input ||
        typeof msg.input !== "object" ||
        Array.isArray(msg.input)
      ) return;
      if (JSON.stringify(msg.input).length > 2048) return;
      for (const player of room.players) {
        if (player !== ws) {
          send(player, { type: "peer-input", input: msg.input });
        }
      }
      return;
    }

    if (msg.type === "ping") {
      return send(ws, { type: "pong" });
    }
  });

  ws.on("close", () => {
    leave(ws);
    ws.chatRoomId = null;
  });

  ws.on("error", () => {
    leave(ws);
    ws.chatRoomId = null;
  });
});


async function startServer() {
  await auth.initAuth();
  await db.query(`
    CREATE TABLE IF NOT EXISTS user_preferences (
      user_id BIGINT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
      music_enabled BOOLEAN NOT NULL DEFAULT TRUE,
      effects_enabled BOOLEAN NOT NULL DEFAULT TRUE,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);
  console.log("Preferencias de usuario preparadas");
  console.log("Sistema de cuentas preparado");
  await db.query(`
    ALTER TABLE chat_messages
      ADD COLUMN IF NOT EXISTS user_id BIGINT REFERENCES users(id) ON DELETE SET NULL,
      ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMPTZ,
      ADD COLUMN IF NOT EXISTS reply_to_id BIGINT REFERENCES chat_messages(id) ON DELETE SET NULL,
      ADD COLUMN IF NOT EXISTS media_path TEXT,
      ADD COLUMN IF NOT EXISTS media_mime VARCHAR(50)
  `);
  await db.query(`
    CREATE TABLE IF NOT EXISTS chat_message_hidden (
      message_id BIGINT NOT NULL REFERENCES chat_messages(id) ON DELETE CASCADE,
      user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      PRIMARY KEY (message_id, user_id)
    )
  `);
  await db.query(`
    CREATE TABLE IF NOT EXISTS chat_room_clears (
      user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      room_id VARCHAR(40) NOT NULL,
      last_message_id BIGINT NOT NULL DEFAULT 0,
      cleared_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      PRIMARY KEY (user_id, room_id)
    )
  `);
  await db.query(`
    CREATE TABLE IF NOT EXISTS chat_message_reactions (
      message_id BIGINT NOT NULL REFERENCES chat_messages(id) ON DELETE CASCADE,
      user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      emoji VARCHAR(16) NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      PRIMARY KEY (message_id, user_id)
    )
  `);
  await db.query(`
    CREATE TABLE IF NOT EXISTS user_stickers (
      id BIGSERIAL PRIMARY KEY,
      user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      media_path TEXT NOT NULL,
      media_mime VARCHAR(50) NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      UNIQUE (user_id, media_path)
    )
  `);
  console.log("Colección personal de stickers preparada");
  await db.query("ALTER TABLE user_stickers ADD COLUMN IF NOT EXISTS content_hash TEXT");
  await db.query("CREATE UNIQUE INDEX IF NOT EXISTS user_stickers_user_content_hash_idx ON user_stickers (user_id, content_hash) WHERE content_hash IS NOT NULL");
  await db.query("ALTER TABLE user_stickers ADD COLUMN IF NOT EXISTS is_favorite BOOLEAN NOT NULL DEFAULT FALSE");
  await db.query("ALTER TABLE user_stickers ADD COLUMN IF NOT EXISTS last_used_at TIMESTAMPTZ");

  await db.query("ALTER TABLE chat_messages ADD COLUMN IF NOT EXISTS media_kind VARCHAR(20) DEFAULT 'image'");
  console.log("Tipo de contenido multimedia preparado");
  console.log("Sistema de reacciones preparado");
  console.log("Sistema de eliminación de mensajes preparado");
  await db.query("SELECT 1");
  console.log("PostgreSQL conectado correctamente");
    await checkSupabase();

  httpServer.listen(PORT, "0.0.0.0", () => {
    console.log(`RetroPlay room server listening on port ${PORT}`);
  });
}

startServer().catch(err => {
  console.error("No se pudo iniciar el servidor:", err.message);
  process.exit(1);
});


process.on("SIGTERM", () => {
  wss.close(() => {
    db.end().finally(() => process.exit(0));
  });
});
