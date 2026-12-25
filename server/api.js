const auth = require("./auth");
const game = require("./game");
const db = require("./db");
const fs = require("fs");
const https = require("https");
const pathModule = require("path");
const yauzl = require("yauzl");

async function sendAmigoversoFileToTelegram(buffer, mime, filename, kind) {
  const config = getAmigoversoTelegramConfig();
  if (!config) throw new Error("El almacenamiento privado no está configurado.");

  const method = kind === "video" && mime === "video/mp4" ? "sendVideo" : "sendDocument";
  const field = method === "sendVideo" ? "video" : "document";
  const boundary = "----Amigoverso" + require("crypto").randomBytes(16).toString("hex");
  const crlf = String.fromCharCode(13, 10);
  const safeFilename = String(filename).replaceAll('"', "_").replace(/[\r\n]/g, "_");

  const header1 = "--" + boundary + crlf +
    'Content-Disposition: form-data; name="chat_id"' + crlf + crlf +
    config.channelId + crlf;

  const header2 = "--" + boundary + crlf +
    'Content-Disposition: form-data; name="' + field + '"; filename="' + safeFilename + '"' + crlf +
    "Content-Type: " + mime + crlf + crlf;

  const footer = crlf + "--" + boundary + "--" + crlf;
  const header1Buffer = Buffer.from(header1);
  const header2Buffer = Buffer.from(header2);
  const footerBuffer = Buffer.from(footer);
  const contentLength =
    header1Buffer.length + header2Buffer.length +
    buffer.length + footerBuffer.length;

  const result = await new Promise((resolve, reject) => {
    const request = https.request(
      "https://api.telegram.org/bot" + config.token + "/" + method,
      {
        method: "POST",
        headers: {
          "Content-Type": "multipart/form-data; boundary=" + boundary,
          "Content-Length": contentLength
        }
      },
      response => {
        const chunks = [];
        response.on("data", chunk => chunks.push(chunk));
        response.on("end", () => {
          try {
            resolve({
              status: response.statusCode,
              data: JSON.parse(Buffer.concat(chunks).toString("utf8"))
            });
          } catch {
            reject(new Error("Telegram devolvió una respuesta no válida."));
          }
        });
        response.on("error", reject);
      }
    );

    request.setTimeout(120000, () => {
      request.destroy(new Error("Tiempo de espera agotado al conectar con Telegram."));
    });
    request.on("error", reject);
    request.write(header1Buffer);
    request.write(header2Buffer);
    request.write(buffer);
    request.end(footerBuffer);
  });

  if (result.status < 200 || result.status >= 300 ||
      !result.data.ok || !result.data.result?.message_id) {
    console.error("Telegram rechazó la subida:", result.data.description || result.status);
    throw new Error("Telegram no pudo guardar el archivo.");
  }

  const sent = result.data.result.video || result.data.result.document;
  if (!sent?.file_id) throw new Error("Telegram no devolvió el identificador del archivo.");

  return {
    messageId: result.data.result.message_id,
    fileId: sent.file_id,
    fileUniqueId: sent.file_unique_id || null
  };
}

function getAmigoversoTelegramConfig() {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  const channelId = process.env.AMIGOVERSO_STORAGE_CHANNEL_ID;

  if (!token || !channelId) return null;
  return { token, channelId };
}


function send(res, status, data) {
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Headers": "Content-Type, Authorization, X-File-Name",
    "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS"
  });
  res.end(JSON.stringify(data));
}

async function createProfileAvatarUrl(objectPath) {
  if (!objectPath) return null;
  const baseUrl = process.env.SUPABASE_URL;
  const secret = process.env.SUPABASE_SECRET_KEY;
  if (!baseUrl || !secret) return null;

  const encodedPath = objectPath.split("/").map(encodeURIComponent).join("/");
  const storageUrl = `${baseUrl.replace(/\/$/, "")}/storage/v1/object/sign/Amigoverso-media/${encodedPath}`;
  const response = await fetch(storageUrl, {
    method: "POST",
    headers: {
      apikey: secret,
      Authorization: `Bearer ${secret}`,
      "Content-Type": "application/json"
    },
    body: JSON.stringify({ expiresIn: 3600 })
  });
  if (!response.ok) {
    console.error("No se pudo generar URL de foto de perfil:", response.status);
    return null;
  }
  const signed = await response.json();
  const url = signed.signedURL || signed.signedUrl;
  return url ? (url.startsWith("http") ? url : `${baseUrl.replace(/\/$/, "")}/storage/v1${url}`) : null;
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


async function readImageBody(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 20 * 1024 * 1024) {
      throw new Error("La imagen supera el límite de 20 MB.");
    }
    chunks.push(chunk);
  }
  if (!size) throw new Error("No se recibió ninguna imagen.");
  return Buffer.concat(chunks);
}


async function readProfileImageBody(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 2 * 1024 * 1024) {
      throw new Error("La foto de perfil supera el límite de 2 MB.");
    }
    chunks.push(chunk);
  }
  if (!size) throw new Error("No se recibió ninguna foto.");
  return Buffer.concat(chunks);
}

async function readChatFileBody(req, maxSize) {
  const chunks = [];
  let size = 0;

  for await (const chunk of req) {
    size += chunk.length;
    if (size > maxSize) {
      throw new Error("El archivo supera el límite permitido.");
    }
    chunks.push(chunk);
  }

  if (!size) throw new Error("No se recibió ningún archivo.");
  return Buffer.concat(chunks);
}

function detectChatFileType(buffer, requestedMime) {
  if (requestedMime === "audio/mpeg" &&
      buffer.length >= 4 &&
      (buffer.toString("ascii", 0, 3) === "ID3" ||
       (buffer[0] === 0xff && (buffer[1] & 0xe0) === 0xe0))) {
    return { mime: "audio/mpeg", ext: "mp3", kind: "audio" };
  }
  if (requestedMime === "audio/mp4" &&
      buffer.length >= 12 &&
      buffer.toString("ascii", 4, 8) === "ftyp") {
    return { mime: "audio/mp4", ext: "m4a", kind: "audio" };
  }
  if (requestedMime === "audio/aac" &&
      buffer.length >= 2 &&
      buffer[0] === 0xff && (buffer[1] & 0xf6) === 0xf0) {
    return { mime: "audio/aac", ext: "aac", kind: "audio" };
  }
  if (requestedMime === "audio/ogg" &&
      buffer.length >= 4 &&
      buffer.toString("ascii", 0, 4) === "OggS") {
    return { mime: "audio/ogg", ext: "ogg", kind: "audio" };
  }
  if (["audio/wav", "audio/x-wav"].includes(requestedMime) &&
      buffer.length >= 12 &&
      buffer.toString("ascii", 0, 4) === "RIFF" &&
      buffer.toString("ascii", 8, 12) === "WAVE") {
    return { mime: "audio/wav", ext: "wav", kind: "audio" };
  }
  return null;
}

async function readStickerZipBody(req) {
  const chunks = [];
  let size = 0;
  const maxSize = 20 * 1024 * 1024;

  for await (const chunk of req) {
    size += chunk.length;
    if (size > maxSize) {
      throw new Error("El paquete ZIP supera el límite de 20 MB.");
    }
    chunks.push(chunk);
  }

  if (!size) throw new Error("No se recibió ningún paquete ZIP.");
  return Buffer.concat(chunks);
}


function extractStickerZip(buffer) {
  return new Promise((resolve, reject) => {
    let zip = null;
    let finished = false;
    const images = [];
    let fileCount = 0;
    let totalSize = 0;

    const fail = error => {
      if (finished) return;
      finished = true;
      try { if (zip) zip.close(); } catch {}
      reject(error);
    };

    yauzl.fromBuffer(buffer, {
      lazyEntries: true,
      validateEntrySizes: true,
      strictFileNames: true
    }, (error, openedZip) => {
      if (error) return fail(new Error("El archivo ZIP está dañado o no es válido."));
      zip = openedZip;

      zip.on("error", fail);
      zip.on("end", () => {
        if (!finished) {
          finished = true;
          resolve(images);
        }
      });

      zip.on("entry", entry => {
        if (finished) return;

        if (entry.fileName.endsWith("/")) {
          zip.readEntry();
          return;
        }

        fileCount++;
        totalSize += Number(entry.uncompressedSize || 0);

        if (fileCount > 150) {
          return fail(new Error("El ZIP contiene demasiados archivos."));
        }
        if (totalSize > 20 * 1024 * 1024) {
          return fail(new Error("El contenido descomprimido supera 20 MB."));
        }

        const ext = pathModule.extname(entry.fileName).toLowerCase();
        if (![".jpg", ".jpeg", ".png", ".webp"].includes(ext)) {
          zip.readEntry();
          return;
        }

        if (Number(entry.uncompressedSize) > 2 * 1024 * 1024) {
          return fail(new Error("Una imagen del paquete supera los 2 MB."));
        }

        zip.openReadStream(entry, (streamError, stream) => {
          if (streamError) return fail(streamError);

          const chunks = [];
          let size = 0;

          stream.on("data", chunk => {
            size += chunk.length;
            if (size > 2 * 1024 * 1024) {
              stream.destroy(new Error("Una imagen supera los 2 MB."));
              return;
            }
            chunks.push(chunk);
          });

          stream.on("error", fail);

          stream.on("end", () => {
            if (finished) return;

            const image = Buffer.concat(chunks);
            const detected = detectImageType(image);
            const expected = {
              ".jpg": "jpg",
              ".jpeg": "jpg",
              ".png": "png",
              ".webp": "webp"
            }[ext];

            if (!detected || detected.ext !== expected) {
              return fail(new Error("El ZIP contiene un archivo de imagen inválido."));
            }
            if (images.length >= 100) {
              return fail(new Error("El paquete supera el máximo de 100 stickers."));
            }
            images.push({ buffer: image, mime: detected.mime, ext: detected.ext });

            zip.readEntry();
          });
        });
      });

      zip.readEntry();
    });
  });
}

function detectImageType(buffer) {
  if (buffer.length >= 3 &&
      buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff)
    return { mime: "image/jpeg", ext: "jpg" };

  if (buffer.length >= 8 &&
      buffer.subarray(0, 8).equals(Buffer.from([137,80,78,71,13,10,26,10])))
    return { mime: "image/png", ext: "png" };

  if (buffer.length >= 12 &&
      buffer.toString("ascii", 0, 4) === "RIFF" &&
      buffer.toString("ascii", 8, 12) === "WEBP")
    return { mime: "image/webp", ext: "webp" };

  return null;
}

function getToken(req) {
  const header = req.headers.authorization || "";
  return header.startsWith("Bearer ") ? header.slice(7) : "";
}

async function requireAdmin(req) {
  const user = await auth.authenticate(getToken(req));
  if (!user || !["owner", "admin"].includes(user.role)) {
    throw new Error("Se requiere una cuenta administradora.");
  }
  return user;
}

async function requireOwner(req) {
  const user = await auth.authenticate(getToken(req));
  if (!user || user.role !== "owner") {
    throw new Error("Solo el administrador principal puede realizar esta acción.");
  }
  return user;
}

async function requirePermission(req, permission) {
  const user = await requireAdmin(req);
  if (!auth.canAdmin(user, permission)) {
    throw new Error("No tenés permiso para realizar esta acción.");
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

async function ensureKrampusBattleTable() {
  await db.query(`
    CREATE TABLE IF NOT EXISTS global_krampus_battle (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      max_hp INTEGER NOT NULL DEFAULT 100000,
      hp INTEGER NOT NULL DEFAULT 100000,
      defeated BOOLEAN NOT NULL DEFAULT FALSE,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);
  await db.query(`
    INSERT INTO global_krampus_battle (id, max_hp, hp)
    VALUES (1, 100000, 100000)
    ON CONFLICT (id) DO NOTHING
  `);
  await db.query(`
    CREATE TABLE IF NOT EXISTS global_krampus_attackers (
      user_id BIGINT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
      last_attack_at TIMESTAMPTZ NOT NULL DEFAULT TO_TIMESTAMP(0),
      total_damage BIGINT NOT NULL DEFAULT 0
    )
  `);
}

async function getKrampusBattleSnapshot() {
  const result = await db.query(`
    SELECT max_hp, hp, defeated, updated_at
    FROM global_krampus_battle WHERE id = 1
  `);
  return result.rows[0];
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
      "Access-Control-Allow-Headers": "Content-Type, Authorization, X-File-Name",
      "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS"
    });
    return res.end();
  }

  const url = new URL(req.url, "http://localhost");
  const path = url.pathname;

  if (!path.startsWith("/api/")) return false;

  try {


    if (req.method === "GET" && path === "/api/media/telegram") {
      const token = process.env.TELEGRAM_BOT_TOKEN;
      if (!token || !process.env.AMIGOVERSO_STORAGE_CHANNEL_ID) {
        return send(res, 503, { error: "Almacenamiento privado no disponible." });
      }

      const objectPath = url.searchParams.get("path") || "";
      const uid = url.searchParams.get("uid") || "";
      const mid = url.searchParams.get("mid") || "";
      const exp = url.searchParams.get("exp") || "";
      const signature = url.searchParams.get("sig") || "";

      if (!/^[0-9]+\/[0-9a-f-]+\.(mp4|webm|pdf|txt|zip|apk|mp3|m4a|aac|ogg|wav)$/i.test(objectPath) ||
          !/^[0-9]+$/.test(uid) || !/^[0-9]+$/.test(mid) ||
          !/^[0-9]+$/.test(exp) || !/^[a-f0-9]{64}$/i.test(signature)) {
        return send(res, 400, { error: "Enlace inválido." });
      }

      const expires = Number(exp);
      if (!Number.isSafeInteger(expires) || expires * 1000 <= Date.now()) {
        return send(res, 410, { error: "El archivo venció." });
      }

      const crypto = require("crypto");
      const payload = `${objectPath}\n${uid}\n${mid}\n${exp}`;
      const secret = crypto.createHmac("sha256", token)
        .update("amigoverso-media-url").digest();
      const expected = crypto.createHmac("sha256", secret)
        .update(payload).digest("hex");

      const actual = Buffer.from(signature, "hex");
      const expectedBuffer = Buffer.from(expected, "hex");
      if (actual.length !== expectedBuffer.length ||
          !crypto.timingSafeEqual(actual, expectedBuffer)) {
        return send(res, 403, { error: "Enlace no autorizado." });
      }

      const stored = await db.query(
        `SELECT f.telegram_file_id, f.media_mime, f.media_kind, f.media_name
         FROM chat_telegram_files f
         JOIN chat_messages m ON m.media_path = f.media_path
         WHERE f.media_path = $1 AND m.id = $2
           AND m.deleted_at IS NULL
           AND m.media_expires_at > NOW()
           AND COALESCE(f.expires_at, m.media_expires_at) > NOW()
           AND NOT EXISTS (
             SELECT 1 FROM chat_message_hidden h
             WHERE h.message_id = m.id AND h.user_id = $3
           )`,
        [objectPath, mid, uid]
      );

      if (!stored.rows.length) {
        return send(res, 404, { error: "El archivo ya no está disponible." });
      }

      const fileInfoResponse = await fetch(
        `https://api.telegram.org/bot${token}/getFile?file_id=${encodeURIComponent(stored.rows[0].telegram_file_id)}`
      );
      const fileInfo = await fileInfoResponse.json();

      if (!fileInfoResponse.ok || !fileInfo.ok || !fileInfo.result?.file_path) {
        return send(res, 502, { error: "No se pudo recuperar el archivo." });
      }

      const downloadResponse = await fetch(
        `https://api.telegram.org/file/bot${token}/${fileInfo.result.file_path}`
      );
      if (!downloadResponse.ok) {
        return send(res, 502, { error: "No se pudo descargar el archivo." });
      }

      const fileBuffer = Buffer.from(await downloadResponse.arrayBuffer());
      if (fileBuffer.length > 20 * 1024 * 1024) {
        return send(res, 502, { error: "El archivo supera el límite de descarga." });
      }

      const file = stored.rows[0];
      const filename = String(file.media_name || "archivo").replace(/[\r\n"]/g, "_");
      const headers = {
        "Content-Type": file.media_mime,
        "Content-Disposition": `${file.media_kind === "video" ? "inline" : "attachment"}; filename*=UTF-8''${encodeURIComponent(filename)}`,
        "Accept-Ranges": "bytes",
        "Cache-Control": "private, no-store",
        "X-Content-Type-Options": "nosniff"
      };

      const range = req.headers.range;
      if (range) {
        const match = range.match(/^bytes=(\d*)-(\d*)$/);
        if (!match || (!match[1] && !match[2])) {
          res.writeHead(416, { "Content-Range": `bytes */${fileBuffer.length}` });
          return res.end();
        }

        let start = match[1] ? Number(match[1]) : Math.max(0, fileBuffer.length - Number(match[2]));
        let end = match[1] && match[2] ? Number(match[2]) : fileBuffer.length - 1;

        if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) ||
            start < 0 || end < start || start >= fileBuffer.length) {
          res.writeHead(416, { "Content-Range": `bytes */${fileBuffer.length}` });
          return res.end();
        }

        end = Math.min(end, fileBuffer.length - 1);
        headers["Content-Range"] = `bytes ${start}-${end}/${fileBuffer.length}`;
        headers["Content-Length"] = end - start + 1;
        res.writeHead(206, headers);
        return res.end(fileBuffer.subarray(start, end + 1));
      }

      headers["Content-Length"] = fileBuffer.length;
      res.writeHead(200, headers);
      return res.end(fileBuffer);
    }

    if (req.method === "GET" && path === "/api/game/progress") {
      const user = await auth.authenticate(getToken(req));
      if (!user) return send(res, 401, { error: "Iniciá sesión con una cuenta aprobada." });
      const progress = await game.getProgress(user.id);
      return send(res, 200, { progress });
    }

    if (req.method === "POST" && path === "/api/game/ice/progress") {
      const user = await auth.authenticate(getToken(req));
      if (!user) return send(res, 401, { error: "Iniciá sesión con una cuenta aprobada." });
      const body = await readBody(req);
      const result = await game.saveIceProgress(user.id, body.scene, body.answerIndex);
      return send(res, 200, result);
    }

    if (req.method === "POST" && path === "/api/game/ice/combat-xp") {
      const user = await auth.authenticate(getToken(req));
      if (!user) return send(res, 401, { error: "Iniciá sesión con una cuenta aprobada." });
      const body = await readBody(req);
      const result = await game.awardIceCombatXp(user.id, body.scene, body.defeated, body.victoryId);
      return send(res, 200, result);
    }

    if (req.method === "POST" && path === "/api/game/forest-level2/combat-xp") {
      const user = await auth.authenticate(getToken(req));
      if (!user) return send(res, 401, { error: "Iniciá sesión con una cuenta aprobada." });
      const body = await readBody(req);
      const result = await game.awardForestLevel2Xp(user.id, body.scene, body.defeated, body.victoryId);
      return send(res, 200, result);
    }

    if (req.method === "POST" && path === "/api/game/forest-level3/combat-xp") {
      const user = await auth.authenticate(getToken(req));
      if (!user) return send(res, 401, { error: "Iniciá sesión con una cuenta aprobada." });
      const body = await readBody(req);
      const result = await game.awardForestLevel3Xp(user.id, body.defeated, body.victoryId);
      return send(res, 200, result);
    }
    if (req.method === "POST" && path === "/api/game/ice/event-code") {
      const user = await auth.authenticate(getToken(req));
      if (!user) return send(res, 401, { error: "Iniciá sesión con una cuenta aprobada." });
      const body = await readBody(req);
      const result = await game.unlockIceNextWithCode(user.id, body.code);
      return send(res, 200, {
        message: "¡Siguiente escenario desbloqueado!",
        progress: result.progress,
        iceUnlockedScene: result.iceUnlockedScene
      });
    }

    if (req.method === "POST" && path === "/api/game/hero") {
      const user = await auth.authenticate(getToken(req));
      if (!user) return send(res, 401, { error: "Iniciá sesión con una cuenta aprobada." });
      const body = await readBody(req);
      const progress = await game.selectHero(user.id, body.hero, body.confirm === true);
      return send(res, 200, { message: "Héroe seleccionado.", progress });
    }

    if (req.method === "POST" && path === "/api/game/level2/unlock") {
      const user = await auth.authenticate(getToken(req));
      if (!user) return send(res, 401, { error: "Iniciá sesión con una cuenta aprobada." });
      const body = await readBody(req);
      const progress = await game.unlockLevel2(user.id, body.code);
      return send(res, 200, { message: "Nivel 2 desbloqueado.", progress });
    }

    if (req.method === "POST" && path === "/api/stickers/import-zip") {
      const user = await auth.authenticate(getToken(req));
      if (!user) {
        return send(res, 401, { error: "Iniciá sesión con una cuenta aprobada." });
      }

      const archive = await readStickerZipBody(req);
      const images = await extractStickerZip(archive);

      if (!images.length) {
        return send(res, 400, {
          error: "El ZIP no contiene imágenes JPG, PNG o WebP compatibles."
        });
      }

      const baseUrl = process.env.SUPABASE_URL;
      const secret = process.env.SUPABASE_SECRET_KEY;
      if (!baseUrl || !secret) {
        return send(res, 503, { error: "El almacenamiento no está configurado." });
      }

      const crypto = require("crypto");
      let imported = 0;
      let duplicates = 0;
      let failed = 0;

      for (const image of images) {
        const contentHash = crypto.createHash("sha256").update(image.buffer).digest("hex");
        const objectPath = `${user.id}/${crypto.randomUUID()}.${image.ext}`;
        const storageUrl = `${baseUrl.replace(/\/$/, "")}/storage/v1/object/Amigoverso-media/${objectPath.split("/").map(encodeURIComponent).join("/")}`;

        try {
          const existingSticker = await db.query(
            "SELECT id FROM user_stickers WHERE user_id = $1 AND content_hash = $2",
            [user.id, contentHash]
          );
          if (existingSticker.rows.length) {
            duplicates++;
            continue;
          }

          const response = await fetch(storageUrl, {
            method: "POST",
            headers: {
              apikey: secret,
              Authorization: `Bearer ${secret}`,
              "Content-Type": image.mime,
              "x-upsert": "false"
            },
            body: image.buffer
          });

          if (!response.ok) {
            failed++;
            console.error("No se pudo subir un sticker importado:", response.status);
            continue;
          }

          const saved = await db.query(
            `INSERT INTO user_stickers (user_id, media_path, media_mime, content_hash)
             VALUES ($1, $2, $3, $4)
             ON CONFLICT (user_id, content_hash)
             WHERE content_hash IS NOT NULL DO NOTHING
             RETURNING id`,
            [user.id, objectPath, image.mime, contentHash]
          );

          if (saved.rows.length) imported++;
          else duplicates++;
        } catch (error) {
          failed++;
          console.error("Error importando un sticker:", error.message);
        }
      }

      return send(res, 200, {
        message: "Importación del paquete finalizada.",
        imported,
        duplicates,
        failed
      });
    }

    if (req.method === "POST" && path === "/api/media/upload") {
      const user = await auth.authenticate(getToken(req));
      if (!user) {
        return send(res, 401, { error: "Iniciá sesión con una cuenta aprobada." });
      }

      const image = await readImageBody(req);
      const detected = detectImageType(image);
      if (!detected) {
        return send(res, 415, { error: "Formato no válido. Usá JPG, PNG o WebP." });
      }

      const baseUrl = process.env.SUPABASE_URL;
      const secret = process.env.SUPABASE_SECRET_KEY;
      if (!baseUrl || !secret) {
        return send(res, 503, { error: "El almacenamiento no está configurado." });
      }

      const crypto = require("crypto");
      const objectPath = `${user.id}/${crypto.randomUUID()}.${detected.ext}`;
      const bucket = "Amigoverso-media";
      const storageUrl = `${baseUrl.replace(/\/$/, "")}/storage/v1/object/${encodeURIComponent(bucket)}/${objectPath.split("/").map(encodeURIComponent).join("/")}`;

      const response = await fetch(storageUrl, {
        method: "POST",
        headers: {
          apikey: secret,
          Authorization: `Bearer ${secret}`,
          "Content-Type": detected.mime,
          "x-upsert": "false"
        },
        body: image
      });

      if (!response.ok) {
        const detail = await response.text();
        console.error("Error subiendo imagen a Supabase:", response.status, detail.slice(0, 300));
        return send(res, 502, { error: "Supabase no pudo guardar la imagen." });
      }

      console.log("Imagen guardada en Supabase para usuario:", user.id);
      return send(res, 201, {
        message: "Imagen subida correctamente.",
        path: objectPath,
        mime: detected.mime
      });
    }

    if (req.method === "POST" && path === "/api/profile/avatar") {
  const user = await auth.authenticate(getToken(req));
  if (!user) {
    return send(res, 401, { error: "Iniciá sesión con una cuenta aprobada." });
  }

  const image = await readProfileImageBody(req);
  const detected = detectImageType(image);
  if (!detected) {
    return send(res, 415, { error: "Formato no válido. Usá JPG, PNG o WebP." });
  }

  const baseUrl = process.env.SUPABASE_URL;
  const secret = process.env.SUPABASE_SECRET_KEY;
  if (!baseUrl || !secret) {
    return send(res, 503, { error: "El almacenamiento no está configurado." });
  }

  const crypto = require("crypto");
  const objectPath = `${user.id}/${crypto.randomUUID()}.${detected.ext}`;
  const storageUrl = `${baseUrl.replace(/\/$/, "")}/storage/v1/object/Amigoverso-media/${objectPath.split("/").map(encodeURIComponent).join("/")}`;
  const response = await fetch(storageUrl, {
    method: "POST",
    headers: {
      apikey: secret,
      Authorization: `Bearer ${secret}`,
      "Content-Type": detected.mime,
      "x-upsert": "false"
    },
    body: image
  });

  if (!response.ok) {
    const detail = await response.text();
    console.error("Error subiendo foto de perfil:", response.status, detail.slice(0, 300));
    return send(res, 502, { error: "No se pudo guardar la foto de perfil." });
  }

  const saved = await db.query(
    `UPDATE users SET avatar_path = $2 WHERE id = $1
     RETURNING id, username, display_name, bio, avatar_path, profile_background`,
    [user.id, objectPath]
  );

  return send(res, 201, {
    message: "Foto de perfil actualizada.",
    user: saved.rows[0],
    path: objectPath,
    mime: detected.mime
  });
}

if (req.method === "POST" && path === "/api/media/upload-file") {
      const user = await auth.authenticate(getToken(req));
      if (!user) {
        return send(res, 401, { error: "Iniciá sesión con una cuenta aprobada." });
      }

      const requestedMime = String(req.headers["content-type"] || "").split(";")[0].trim().toLowerCase();
      const limits = {
        "audio/mpeg": 20 * 1024 * 1024,
        "audio/mp4": 20 * 1024 * 1024,
        "audio/aac": 20 * 1024 * 1024,
        "audio/ogg": 20 * 1024 * 1024,
        "audio/wav": 20 * 1024 * 1024,
        "audio/x-wav": 20 * 1024 * 1024
      };

      if (!limits[requestedMime]) {
        return send(res, 415, { error: "Formato no permitido. Usá MP3, M4A, AAC, OGG o WAV." });
      }

      const fileBuffer = await readChatFileBody(req, limits[requestedMime]);
      const detected = detectChatFileType(fileBuffer, requestedMime);
      if (!detected) {
        return send(res, 415, { error: "El contenido no coincide con el formato declarado." });
      }

      let originalName = "archivo." + detected.ext;
      try {
        const suppliedName = decodeURIComponent(String(req.headers["x-file-name"] || ""));
        const safeName = pathModule.basename(suppliedName)
          .replace(/[^\p{L}\p{N}._ ()-]/gu, "_")
          .replace(/^\.+/, "")
          .trim()
          .slice(0, 120);
        if (safeName) originalName = safeName;
      } catch {
        return send(res, 400, { error: "El nombre del archivo no es válido." });
      }

      const config = getAmigoversoTelegramConfig();
      if (!config) {
        return send(res, 503, { error: "El almacenamiento privado no está configurado." });
      }

      const crypto = require("crypto");
      const objectPath = `${user.id}/${crypto.randomUUID()}.${detected.ext}`;

      let telegram;
      try {
        telegram = await sendAmigoversoFileToTelegram(
          fileBuffer, detected.mime, originalName, detected.kind
        );

        await db.query(
          `INSERT INTO chat_telegram_files
           (media_path, user_id, telegram_message_id, telegram_file_id,
            file_unique_id, media_mime, media_kind, media_name, expires_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, NULL)`,
          [
            objectPath, user.id, telegram.messageId, telegram.fileId,
            telegram.fileUniqueId, detected.mime, detected.kind, originalName
          ]
        );
      } catch (err) {
        if (telegram?.messageId) {
          try {
            await fetch(`https://api.telegram.org/bot${config.token}/deleteMessage`, {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({
                chat_id: config.channelId,
                message_id: telegram.messageId
              })
            });
          } catch {}
        }
        console.error("Error guardando archivo privado:", err.message);
        return send(res, 502, { error: "No se pudo guardar el archivo privado." });
      }

      console.log("Archivo privado guardado para usuario:", user.id, detected.kind);
      return send(res, 201, {
        message: "Archivo subido correctamente.",
        path: objectPath,
        mime: detected.mime,
        kind: detected.kind,
        name: originalName
      });
    }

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

    if (path === "/api/notifications" && ["GET", "POST"].includes(req.method)) {
      const user = await auth.authenticate(getToken(req));
      if (!user) return send(res, 401, { error: "Iniciá sesión con una cuenta aprobada." });

      if (req.method === "GET") {
        const result = await db.query(
          `SELECT n.id, n.type, n.title, n.body, n.room_id,
                  n.message_id, n.created_at, n.read_at
           FROM user_notifications n
           WHERE n.user_id = $1
             AND (n.type <> 'room_message' OR (
               NOT EXISTS (
                 SELECT 1 FROM chat_message_hidden h
                 WHERE h.message_id = n.message_id AND h.user_id = $1
               )
               AND NOT EXISTS (
                 SELECT 1 FROM chat_room_clears c
                 WHERE c.user_id = $1 AND c.room_id = n.room_id
                   AND c.last_message_id >= COALESCE(n.message_id, 0)
               )
             ))
           ORDER BY n.created_at DESC
           LIMIT 100`,
          [user.id]
        );
        const count = await db.query(
          `SELECT COUNT(*)::int AS unread
           FROM user_notifications n
           WHERE n.user_id = $1 AND n.read_at IS NULL
             AND (n.type <> 'room_message' OR (
               NOT EXISTS (
                 SELECT 1 FROM chat_message_hidden h
                 WHERE h.message_id = n.message_id AND h.user_id = $1
               )
               AND NOT EXISTS (
                 SELECT 1 FROM chat_room_clears c
                 WHERE c.user_id = $1 AND c.room_id = n.room_id
                   AND c.last_message_id >= COALESCE(n.message_id, 0)
               )
             ))`,
          [user.id]
        );
        return send(res, 200, {
          notifications: result.rows,
          unread: count.rows[0].unread
          ,roomPreferences: (await db.query(
            `SELECT room_id, enabled
             FROM user_room_notification_preferences
             WHERE user_id = $1`,
            [user.id]
          )).rows
        });
      }

      const body = await readBody(req);
      if (typeof body.room_id === "string" &&
          /^[a-z0-9_]{1,40}$/.test(body.room_id) &&
          body.room_id !== "admin" &&
          typeof body.enabled === "boolean") {
        await db.query(
          `INSERT INTO user_room_notification_preferences
             (user_id, room_id, enabled, updated_at)
           VALUES ($1, $2, $3, NOW())
           ON CONFLICT (user_id, room_id)
           DO UPDATE SET enabled = EXCLUDED.enabled, updated_at = NOW()`,
          [user.id, body.room_id, body.enabled]
        );
        return send(res, 200, { message: "Preferencia actualizada." });
      }
      if (body.all === true) {
        await db.query(
          `UPDATE user_notifications SET read_at = NOW()
           WHERE user_id = $1 AND read_at IS NULL`,
          [user.id]
        );
      } else if (/^[0-9]+$/.test(String(body.id || ""))) {
        await db.query(
          `UPDATE user_notifications SET read_at = NOW()
           WHERE id = $1 AND user_id = $2 AND read_at IS NULL`,
          [body.id, user.id]
        );
      } else {
        return send(res, 400, { error: "Notificación no válida." });
      }
      return send(res, 200, { message: "Notificaciones actualizadas." });
    }

    if (path === "/api/preferences" && ["GET", "POST"].includes(req.method)) {
    const user = await auth.authenticate(getToken(req));
    if (!user) return send(res, 401, { error: "Iniciá sesión con una cuenta aprobada." });

    if (req.method === "GET") {
      const result = await db.query(
        `INSERT INTO user_preferences (user_id)
         VALUES ($1)
         ON CONFLICT (user_id) DO UPDATE SET user_id = EXCLUDED.user_id
         RETURNING music_enabled, effects_enabled`,
        [user.id]
      );
      return send(res, 200, { preferences: result.rows[0] });
    }

    const body = await readBody(req);
    if (typeof body.music_enabled !== "boolean" ||
        typeof body.effects_enabled !== "boolean") {
      return send(res, 400, { error: "Preferencias de sonido no válidas." });
    }
    const result = await db.query(
      `INSERT INTO user_preferences (user_id, music_enabled, effects_enabled)
       VALUES ($1, $2, $3)
       ON CONFLICT (user_id) DO UPDATE
       SET music_enabled = EXCLUDED.music_enabled,
           effects_enabled = EXCLUDED.effects_enabled,
           updated_at = NOW()
       RETURNING music_enabled, effects_enabled`,
      [user.id, body.music_enabled, body.effects_enabled]
    );
    return send(res, 200, { preferences: result.rows[0] });
  }

  const publicProfileMatch = path.match(/^\/api\/profile\/([^/]+)$/);
  if (req.method === "GET" && publicProfileMatch) {
    const viewer = await auth.authenticate(getToken(req));
    if (!viewer) return send(res, 401, { error: "Iniciá sesión nuevamente." });

    let profileId;
    try {
      profileId = decodeURIComponent(publicProfileMatch[1]);
    } catch (_) {
      return send(res, 400, { error: "El perfil solicitado no es válido." });
    }

    const result = await db.query(
      `SELECT id, username, display_name, bio, profile_background, avatar_path, role
       FROM users
       WHERE id = $1 AND status = 'approved'
       LIMIT 1`,
      [profileId]
    );

    if (!result.rows.length) {
      return send(res, 404, { error: "Este perfil no está disponible." });
    }

    const profile = result.rows[0];
    const avatarUrl = await createProfileAvatarUrl(profile.avatar_path);

    return send(res, 200, {
      profile: {
        id: profile.id,
        username: profile.username,
        display_name: profile.display_name,
        bio: profile.bio,
        profile_background: profile.profile_background,
        role: profile.role,
        avatar_url: avatarUrl
      }
    });
  }

  if (req.method === "GET" && path === "/api/me") {
      const user = await auth.authenticate(getToken(req));
      if (!user) return send(res, 401, { error: "Sesión inválida." });
      const avatarUrl = await createProfileAvatarUrl(user.avatar_path);
      return send(res, 200, {
        user: { ...user, avatar_url: avatarUrl }
      });
    }

    if (req.method === "POST" && path === "/api/profile") {
      const user = await auth.authenticate(getToken(req));
      if (!user) return send(res, 401, { error: "Sesión inválida." });

      const body = await readBody(req);
      const displayName = String(body.display_name || "").trim();
      const bio = String(body.bio || "").trim();
      const background = String(body.profile_background || "village");
      const avatarPath = body.avatar_path == null ? null : String(body.avatar_path);

      if (displayName.length > 40 || bio.length > 250) {
        return send(res, 400, { error: "El nombre admite 40 caracteres y la descripción 250." });
      }
      if (!["village", "sky", "ice"].includes(background)) {
        return send(res, 400, { error: "El fondo seleccionado no es válido." });
      }
      if (avatarPath !== null &&
          (!avatarPath.startsWith(`${user.id}/`) ||
           !/^\d+\/[a-f0-9-]+\.(jpg|png|webp)$/i.test(avatarPath))) {
        return send(res, 400, { error: "La foto de perfil no es válida." });
      }

      const result = await db.query(
        `UPDATE users
         SET display_name = $2,
             bio = $3,
             profile_background = $4,
             avatar_path = COALESCE($5, avatar_path)
         WHERE id = $1
         RETURNING id, username, display_name, bio, avatar_path, profile_background`,
        [user.id, displayName || null, bio, background, avatarPath]
      );
      return send(res, 200, { message: "Perfil actualizado.", user: result.rows[0] });
    }

    if (path === "/api/stickers" && ["GET", "POST"].includes(req.method)) {
      const user = await auth.authenticate(getToken(req));
      if (!user) return send(res, 401, { error: "Iniciá sesión con una cuenta aprobada." });

      if (req.method === "POST") {
        const body = await readBody(req);
        const mediaPath = String(body.mediaPath || "");
        const messageId = String(body.messageId || "");
        const parts = mediaPath.match(/^([0-9]+)\/([0-9a-f-]+\.(?:jpg|png|webp))$/i);
        if (!parts) {
          return send(res, 400, { error: "La imagen del sticker no es válida." });
        }

        const filename = parts[2];
        const isOwnImage = parts[1] === String(user.id);

        if (!isOwnImage) {
          if (!/^\d+$/.test(messageId)) {
            return send(res, 403, { error: "No se pudo verificar la imagen recibida." });
          }
          const source = await db.query(
            `SELECT id FROM chat_messages
             WHERE id = $1 AND media_path = $2
               AND media_kind IN ('image', 'sticker')
               AND deleted_at IS NULL`,
            [messageId, mediaPath]
          );
          if (!source.rows.length) {
            return send(res, 403, { error: "La imagen ya no está disponible para guardar." });
          }
        }
        const mime = ({ jpg: "image/jpeg", png: "image/png", webp: "image/webp" })[filename.split(".").pop().toLowerCase()];
        const saved = await db.query(
          `INSERT INTO user_stickers (user_id, media_path, media_mime)
           VALUES ($1, $2, $3)
           ON CONFLICT (user_id, media_path) DO NOTHING
           RETURNING id`,
          [user.id, mediaPath, mime]
        );
        if (saved.rows.length) {
          return send(res, 201, { message: "Sticker guardado.", id: saved.rows[0].id });
        }
        const existing = await db.query(
          "SELECT id FROM user_stickers WHERE user_id = $1 AND media_path = $2",
          [user.id, mediaPath]
        );
        return send(res, 200, { message: "Ese sticker ya está guardado.", id: existing.rows[0].id });
      }

      const result = await db.query(
        "SELECT id, media_path, media_mime, created_at, is_favorite, last_used_at FROM user_stickers WHERE user_id = $1 ORDER BY created_at DESC LIMIT 100",
        [user.id]
      );
      const baseUrl = process.env.SUPABASE_URL;
      const secret = process.env.SUPABASE_SECRET_KEY;
      if (result.rows.length && (!baseUrl || !secret)) {
        return send(res, 503, { error: "El almacenamiento no está configurado." });
      }
      const stickers = [];
      for (const sticker of result.rows) {
        const objectPath = sticker.media_path.split("/").map(encodeURIComponent).join("/");
        const storageUrl = `${baseUrl.replace(/\/$/, "")}/storage/v1/object/sign/Amigoverso-media/${objectPath}`;
        const response = await fetch(storageUrl, {
          method: "POST",
          headers: {
            apikey: secret,
            Authorization: `Bearer ${secret}`,
            "Content-Type": "application/json"
          },
          body: JSON.stringify({ expiresIn: 3600 })
        });
        if (!response.ok) {
          console.error("No se pudo generar URL de sticker:", response.status);
          continue;
        }
        const signed = await response.json();
        const mediaUrl = signed.signedURL || signed.signedUrl;
        if (mediaUrl) {
          stickers.push({
            id: sticker.id,
            media_path: sticker.media_path,
            media_url: mediaUrl.startsWith("http") ? mediaUrl : `${baseUrl.replace(/\/$/, "")}/storage/v1${mediaUrl}`,
            created_at: sticker.created_at,
          is_favorite: sticker.is_favorite,
          last_used_at: sticker.last_used_at
          });
        }
      }
      return send(res, 200, { stickers });
    }

    const favoriteMatch = path.match(/^\/api\/stickers\/(\d+)\/favorite$/);
    if (req.method === "POST" && favoriteMatch) {
      const user = await auth.authenticate(getToken(req));
      if (!user) return send(res, 401, { error: "Iniciá sesión con una cuenta aprobada." });
      const body = await readBody(req);
      const favorite = body.favorite === true;
      const updated = await db.query(
        "UPDATE user_stickers SET is_favorite = $1 WHERE id = $2 AND user_id = $3 RETURNING id, is_favorite",
        [favorite, favoriteMatch[1], user.id]
      );
      if (!updated.rows.length) return send(res, 404, { error: "No se encontró ese sticker en tu colección." });
      return send(res, 200, { message: favorite ? "Agregado a favoritos." : "Quitado de favoritos.", is_favorite: updated.rows[0].is_favorite });
    }

    const recentMatch = path.match(/^\/api\/stickers\/(\d+)\/use$/);
    if (req.method === "POST" && recentMatch) {
      const user = await auth.authenticate(getToken(req));
      if (!user) return send(res, 401, { error: "Iniciá sesión con una cuenta aprobada." });
      const updated = await db.query(
        "UPDATE user_stickers SET last_used_at = NOW() WHERE id = $1 AND user_id = $2 RETURNING id",
        [recentMatch[1], user.id]
      );
      if (!updated.rows.length) return send(res, 404, { error: "No se encontró ese sticker en tu colección." });
      return send(res, 200, { message: "Uso registrado." });
    }

    if (req.method === "DELETE" && /^\/api\/stickers\/\d+$/.test(path)) {
      const user = await auth.authenticate(getToken(req));
      if (!user) return send(res, 401, { error: "Iniciá sesión con una cuenta aprobada." });
      const id = path.split("/").pop();
      const removed = await db.query(
        "DELETE FROM user_stickers WHERE id = $1 AND user_id = $2 RETURNING id",
        [id, user.id]
      );
      if (!removed.rows.length) return send(res, 404, { error: "No se encontró ese sticker en tu colección." });
      return send(res, 200, { message: "Sticker eliminado de tu colección." });
    }


    if (path === "/api/event/krampus-battle" &&
        (req.method === "GET" || req.method === "POST")) {
      const user = await auth.authenticate(getToken(req));
      if (!user) return send(res, 401, { error: "Iniciá sesión con una cuenta aprobada." });

      await ensureKrampusBattleTable();
      const eventOpensAt = Date.parse("2026-12-24T22:00:00Z");
      const eventOpen = user.role === "owner" || Date.now() >= eventOpensAt;

      if (req.method === "GET") {
        return send(res, 200, {
          battle: await getKrampusBattleSnapshot(),
          eventOpen,
          eventOpensAt: "2026-12-24T19:00:00-03:00"
        });
      }
      if (!eventOpen) {
        return send(res, 403, {
          error: "El evento se habilitará el 24 de diciembre a las 19:00 (hora de Argentina).",
          eventOpen: false,
          battle: await getKrampusBattleSnapshot()
        });
      }

      const attack = await db.query(`
        WITH allowed AS (
          INSERT INTO global_krampus_attackers (user_id, last_attack_at, total_damage)
          VALUES ($1, NOW(), 150)
          ON CONFLICT (user_id) DO UPDATE SET
            last_attack_at = NOW(),
            total_damage = global_krampus_attackers.total_damage + 150
          WHERE global_krampus_attackers.last_attack_at <= NOW() - INTERVAL '2 seconds'
          RETURNING user_id
        ), damaged AS (
          UPDATE global_krampus_battle
          SET hp = GREATEST(0, hp - 150),
              defeated = (GREATEST(0, hp - 150) = 0),
              updated_at = NOW()
          WHERE id = 1 AND defeated = FALSE
            AND EXISTS (SELECT 1 FROM allowed)
          RETURNING hp, max_hp, defeated
        )
        SELECT
          EXISTS (SELECT 1 FROM allowed) AS allowed,
          (SELECT hp FROM damaged) AS hp,
          (SELECT max_hp FROM damaged) AS max_hp,
          (SELECT defeated FROM damaged) AS defeated
      `, [user.id]);

      const result = attack.rows[0];
      const battle = await getKrampusBattleSnapshot();

      if (!result.allowed) {
        return send(res, 429, { error: "Esperá un momento antes de volver a atacar.", battle });
      }

      return send(res, 200, {
        damage: result.hp === null ? 0 : 150,
        battle
      });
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

    if (req.method === "POST" && path === "/api/chat/reports") {
      const reporter = await auth.authenticate(getToken(req));
      if (!reporter) return send(res, 401, { error: "Iniciá sesión con una cuenta aprobada." });
      const body = await readBody(req);
      const messageId = Number(body.messageId);
      const roomId = String(body.roomId || "");
      const reason = String(body.reason || "");
      const details = String(body.details || "").trim();
      const validRooms = new Set(["general","peliculas","series","novelas","doramas","anime","caricaturas","pokemon","videojuegos","musica","mundo","ayuda"]);
      const validReasons = new Set(["spam","harassment","sexual","child_safety","violence","other"]);
      if (!Number.isSafeInteger(messageId) || messageId <= 0 || !validRooms.has(roomId) || !validReasons.has(reason) || details.length > 500) {
        return send(res, 400, { error: "Los datos de la denuncia no son válidos." });
      }
      const target = await db.query(
        "SELECT id, user_id FROM chat_messages WHERE id = $1 AND room_id = $2 AND deleted_at IS NULL",
        [messageId, roomId]
      );
      if (!target.rows.length || !target.rows[0].user_id) {
        return send(res, 404, { error: "El mensaje ya no está disponible para denunciar." });
      }
      if (String(target.rows[0].user_id) === String(reporter.id)) {
        return send(res, 400, { error: "No podés denunciar tus propios mensajes." });
      }
      const saved = await db.query(
        `INSERT INTO chat_message_reports
          (reporter_user_id, message_id, room_id, reported_user_id, reason, details)
         VALUES ($1, $2, $3, $4, $5, $6)
         ON CONFLICT (reporter_user_id, message_id) DO NOTHING
         RETURNING id`,
        [reporter.id, messageId, roomId, target.rows[0].user_id, reason, details || null]
      );
      if (!saved.rows.length) return send(res, 409, { error: "Ya denunciaste este mensaje." });
      return send(res, 201, { success: true, message: "Denuncia enviada. Gracias por ayudar a cuidar Amigoverso." });
    }

    if (req.method === "GET" && path === "/api/admin/reports") {
      await requirePermission(req, "manage_reports");
      const requestedStatus = url.searchParams.get("status") || "pending";
      const validStatuses = new Set(["pending","reviewing","resolved","dismissed","all"]);
      if (!validStatuses.has(requestedStatus)) return send(res, 400, { error: "Estado de denuncia inválido." });
      const result = await db.query(
        `SELECT r.id, r.room_id, r.message_id, r.reason, r.details, r.status,
                r.created_at, r.reviewed_at,
                reporter.username AS reporter_username,
                reported.username AS reported_username,
                reviewer.username AS reviewer_username,
                m.message AS message_text, m.deleted_at
         FROM chat_message_reports r
         JOIN users reporter ON reporter.id = r.reporter_user_id
         LEFT JOIN users reported ON reported.id = r.reported_user_id
         LEFT JOIN users reviewer ON reviewer.id = r.reviewed_by
         LEFT JOIN chat_messages m ON m.id = r.message_id
         WHERE ($1 = 'all' OR r.status = $1)
         ORDER BY r.created_at DESC
         LIMIT 100`,
        [requestedStatus]
      );
      return send(res, 200, { reports: result.rows });
    }

    const reportStatus = path.match(/^\/api\/admin\/reports\/(\d+)\/status$/);
    if (req.method === "POST" && reportStatus) {
      const actor = await requirePermission(req, "manage_reports");
      const body = await readBody(req);
      const status = String(body.status || "");
      if (!["reviewing","resolved","dismissed"].includes(status)) {
        return send(res, 400, { error: "Estado de revisión inválido." });
      }
      const result = await db.query(
        `UPDATE chat_message_reports
         SET status = $1, reviewed_by = $2, reviewed_at = NOW()
         WHERE id = $3
         RETURNING id, status, reviewed_at, reporter_user_id`,
        [status, actor.id, reportStatus[1]]
      );
      if (!result.rows.length) return send(res, 404, { error: "No se encontró esa denuncia." });
      const report = result.rows[0];
      const labels = { reviewing: "En revisión", resolved: "Resuelta", dismissed: "Desestimada" };
      await db.query(
        `INSERT INTO user_notifications (user_id, type, title, body)
         VALUES ($1, 'report_status', $2, $3)`,
        [
          report.reporter_user_id,
          "Actualización de tu denuncia",
          `La denuncia #${report.id} ahora figura como: ${labels[status]}. Revisó: ${actor.username || "Administración"}.`
        ]
      );
      return send(res, 200, { report: { id: report.id, status: report.status, reviewed_at: report.reviewed_at } });
    }

    if (req.method === "GET" && path === "/api/admin/pending") {
      await requirePermission(req, "manage_members");
      return send(res, 200, { users: await auth.listPending() });
    }

    if (req.method === "GET" && path === "/api/admin/users") {
      await requirePermission(req, "manage_members");
      return send(res, 200, { users: await auth.listUsers() });
    }

    if (req.method === "GET" && path === "/api/admin/admins") {
      await requireOwner(req);
      return send(res, 200, { admins: await auth.listAdmins() });
    }

    const promote = path.match(/^\/api\/admin\/users\/(\d+)\/promote$/);
    if (req.method === "POST" && promote) {
      const actor = await requireOwner(req);
      const user = await auth.promoteAdmin(actor, promote[1]);
      return send(res, 200, { user });
    }

    const removeAdmin = path.match(/^\/api\/admin\/admins\/(\d+)\/remove$/);
    if (req.method === "POST" && removeAdmin) {
      const actor = await requireOwner(req);
      const user = await auth.removeAdmin(actor, removeAdmin[1]);
      return send(res, 200, { user });
    }

    const permissions = path.match(/^\/api\/admin\/admins\/(\d+)\/permissions$/);
    if (req.method === "POST" && permissions) {
      const actor = await requireOwner(req);
      const body = await readBody(req);
      const user = await auth.setAdminPermissions(actor, permissions[1], body.permissions);
      return send(res, 200, { user });
    }

    const secondaryAdminStatus = path.match(/^\/api\/admin\/admins\/(\d+)\/(ban|unban)$/);
    if (req.method === "POST" && secondaryAdminStatus) {
      const actor = await requireOwner(req);
      const body = await readBody(req);
      const status = secondaryAdminStatus[2] === "ban" ? "banned" : "approved";
      const user = await auth.setSecondaryAdminStatus(
        actor,
        secondaryAdminStatus[1],
        status,
        body.reason || null
      );
      return send(res, 200, { user });
    }

    const unban = path.match(/^\/api\/admin\/users\/(\d+)\/unban$/);

    if (req.method === "POST" && unban) {
      await requirePermission(req, "manage_members");
      const result = await auth.unbanUser(unban[1]);
      return send(res, 200, { user: result });
    }

    const action = path.match(/^\/api\/admin\/users\/(\d+)\/(approve|reject|ban|suspend|remove)$/);

    if (req.method === "POST" && action) {
      await requirePermission(req, "manage_members");
      const body = await readBody(req);

      const status = {
        approve: "approved",
        reject: "rejected",
        ban: "banned",
        suspend: "suspended",
        remove: "removed"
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
      message.includes("No tenés permiso") ||
      message.includes("Solo el administrador principal") ||
      message.includes("Clave") ||
      message.includes("administrador inicial") ? 403 : 400;

    console.error("Error API:", message);
    return send(res, status, { error: message });
  }
}

module.exports = { handleApi };
