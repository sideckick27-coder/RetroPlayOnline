const { WebSocketServer } = require("ws");
const http = require("http");
const crypto = require("crypto");
const db = require("./db");
const { checkSupabase } = require("./supabase");
const auth = require("./auth");
const game = require("./game");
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
  "general", "peliculas", "series", "novelas", "doramas", "anime",
  "caricaturas", "videojuegos", "musica", "mundo", "ayuda",
  "anime_dragon_ball", "pokemon", "anime_naruto", "anime_one_piece", "anime_demon_slayer", "anime_jujutsu_kaisen", "anime_sailor_moon", "anime_caballeros_zodiaco", "peliculas_accion", "peliculas_terror", "peliculas_comedia", "peliculas_romance", "peliculas_ciencia_ficcion", "peliculas_animacion", "peliculas_fantasia", "series_ciencia_ficcion", "series_policiales", "series_misterio", "series_drama", "series_comedia", "series_fantasia", "novelas_turcas", "novelas_mexicanas", "novelas_argentinas", "novelas_colombianas", "novelas_brasilenas", "novelas_clasicas", "doramas_romance", "doramas_escolares", "doramas_historicos", "doramas_fantasia", "doramas_accion", "doramas_coreanos", "doramas_japoneses", "doramas_chinos", "caricaturas_el_chavo", "caricaturas_simpson", "caricaturas_bob_esponja", "caricaturas_tom_jerry", "caricaturas_disney", "caricaturas_cartoon_network", "caricaturas_clasicos", "videojuegos_playstation", "videojuegos_xbox", "videojuegos_nintendo", "videojuegos_pc", "videojuegos_retro", "videojuegos_moviles", "videojuegos_emuladores", "musica_pop", "musica_rock", "musica_cumbia", "musica_regueton", "musica_electronica", "musica_romanticas", "musica_80_90", "mundo_misterios", "mundo_animales", "mundo_espacio", "mundo_historia", "mundo_tecnologia", "mundo_leyendas", "general_presentaciones", "general_amistades", "general_conversaciones", "general_conocer_personas", "general_eventos", "ayuda_problemas_tecnicos", "ayuda_consultas", "ayuda_sugerencias"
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


function createTelegramMediaUrl(objectPath, userId, messageId, expiresAt) {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  if (!token || !objectPath || !userId || !messageId || !expiresAt) return null;

  const exp = Math.floor(new Date(expiresAt).getTime() / 1000);
  if (!Number.isFinite(exp)) return null;

  const payload = `${objectPath}\n${userId}\n${messageId}\n${exp}`;
  const secret = crypto.createHmac("sha256", token)
    .update("amigoverso-media-url")
    .digest();

  const signature = crypto.createHmac("sha256", secret)
    .update(payload)
    .digest("hex");

  const base = (process.env.RENDER_EXTERNAL_URL ||
    "https://retroplay-online-server.onrender.com").replace(/\/$/, "");

  return `${base}/api/media/telegram?path=${encodeURIComponent(objectPath)}&uid=${userId}&mid=${messageId}&exp=${exp}&sig=${signature}`;
}


async function refreshChatSession(ws) {
  const user = await auth.authenticate(ws.authToken);
  if (!user) {
    ws.authUser = null;
    ws.authToken = null;
    ws.chatRoomId = null;
    ws.chatUsername = null;
    send(ws, { type: "error", message: "Tu sesión venció o fue revocada. Volvé a iniciar sesión." });
    return null;
  }
  ws.authUser = user;
  return user;
}


function canAccessChatRoom(user, roomId) {
  if (chatRooms.has(roomId)) return true;
  if (roomId === "admin") {
    return user?.role === "owner" || auth.canAdmin(user, "access_admin_room");
  }
  return false;
}

async function broadcastChatRoom(roomId, data) {
  const clients = [...wss.clients].filter(
    client => client.readyState === 1 && client.chatRoomId === roomId
  );

  for (const client of clients) {
    if (roomId === "admin") {
      try {
        const recipient = await auth.authenticate(client.authToken);
        if (!recipient || !canAccessChatRoom(recipient, roomId)) {
          client.authUser = null;
          client.authToken = null;
          client.chatRoomId = null;
          client.chatUsername = null;
          send(client, {
            type: "error",
            message: "Tu permiso para acceder a esta sala fue revocado."
          });
          continue;
        }
        client.authUser = recipient;
      } catch (err) {
        client.chatRoomId = null;
        client.chatUsername = null;
        send(client, {
          type: "error",
          message: "No se pudo verificar tu permiso para la sala privada."
        });
        continue;
      }
    }

    let outgoing = data;

    if (
      data.type === "chat-message" &&
      data.message &&
      ["video", "document", "audio"].includes(data.message.media_kind) &&
      data.message.media_path
    ) {
      const recipient = client.authUser;
      if (!recipient || !recipient.id) {
        send(client, {
          type: "error",
          message: "No se pudo verificar tu sesión para acceder al archivo."
        });
        continue;
      }

      outgoing = {
        ...data,
        message: {
          ...data.message,
          media_url: createTelegramMediaUrl(
            data.message.media_path,
            recipient.id,
            data.message.id,
            data.message.media_expires_at
          )
        }
      };
    }

    send(client, outgoing);
  }
}


async function broadcastChatPresence(roomId) {
  const clients = [...wss.clients].filter(
    client => client.readyState === 1 && client.chatRoomId === roomId
  );
  const allowed = [];

  for (const client of clients) {
    if (roomId === "admin") {
      try {
        const recipient = await auth.authenticate(client.authToken);
        if (!recipient || !canAccessChatRoom(recipient, roomId)) {
          client.authUser = null;
          client.authToken = null;
          client.chatRoomId = null;
          client.chatUsername = null;
          send(client, {
            type: "error",
            message: "Tu permiso para acceder a esta sala fue revocado."
          });
          continue;
        }
        client.authUser = recipient;
      } catch (err) {
        client.chatRoomId = null;
        client.chatUsername = null;
        continue;
      }
    }

    if (client.authUser?.id) allowed.push(client);
  }

  const users = new Map();
  for (const client of allowed) {
    const id = String(client.authUser.id);
    if (!users.has(id)) {
      users.set(id, client.chatUsername || client.authUser.username || "Usuario");
    }
  }

  const data = {
    type: "chat-presence",
    roomId,
    count: users.size,
    users: [...users.values()]
  };

  for (const client of allowed) send(client, data);
}


const automaticChatPrompts = {
  general: [
    "¿Qué momento divertido de esta comunidad te gustaría que se repitiera?",
    "Si pudieras organizar un evento para todos, ¿qué actividad elegirías?",
    "¿Qué personaje de ficción sería el mejor compañero para una aventura?",
    "Contá una situación cotidiana que siempre te haga reír."
  ],
  pokemon: [
    "¿Qué Pokémon elegirías como compañero para recorrer una región desconocida?",
    "Si pudieras evolucionar a cualquier Pokémon de una forma nueva, ¿cuál sería?",
    "¿Qué equipo de seis Pokémon llevarías a un torneo y por qué?",
    "¿Qué recuerdo de los primeros juegos o episodios de Pokémon nunca olvidaste?"
  ],
  anime_dragon_ball: [
    "¿Qué entrenamiento de Dragon Ball elegirías para mejorar tus habilidades?",
    "¿Qué personaje de Dragon Ball merece una nueva oportunidad para demostrar su fuerza?",
    "¿Qué habría pasado si Goku hubiera tomado otra decisión durante una batalla importante?",
    "¿Qué transformación de Dragon Ball te sorprendió más?"
  ],
  anime_naruto: [
    "¿Qué aldea de Naruto elegirías para vivir?",
    "¿Qué personaje de Naruto tuvo la evolución más interesante?",
    "¿Qué habría pasado si Naruto y Sasuke hubieran intercambiado sus caminos?",
    "¿Qué técnica ninja te gustaría poder aprender?"
  ],
  anime_one_piece: [
    "¿Qué fruta del diablo elegirías y cómo la usarías?",
    "¿A qué tripulación de One Piece te unirías?",
    "¿Qué isla de One Piece te gustaría visitar?",
    "¿Qué personaje merece tener más protagonismo?"
  ],
  anime_demon_slayer: [
    "¿Qué respiración de Demon Slayer elegirías dominar?",
    "¿Qué personaje te dejó una impresión más fuerte?",
    "¿Qué habría pasado si dos personajes hubieran intercambiado sus maestros?",
    "¿Qué combate te gustaría volver a ver?"
  ],
  anime_jujutsu_kaisen: [
    "¿Qué técnica maldita de Jujutsu Kaisen elegirías?",
    "¿Qué personaje te gustaría ver en una misión en equipo?",
    "¿Qué enfrentamiento habría sido diferente con otra estrategia?",
    "¿Qué dominio te parece más interesante?"
  ],
  anime_sailor_moon: [
    "¿Qué guardiana de Sailor Moon elegirías como compañera?",
    "¿Qué poder de las Sailor te gustaría tener?",
    "¿Qué transformación recordás con más cariño?",
    "¿Qué personaje merecía más momentos de protagonismo?"
  ],
  anime_caballeros_zodiaco: [
    "¿Qué armadura de los Caballeros del Zodiaco elegirías?",
    "¿Qué caballero dorado te parece más memorable?",
    "¿Qué batalla de la serie volverías a mirar?",
    "¿Qué signo tendría la historia más interesante como protagonista?"
  ],
  anime: [
    "¿Qué anime recomendarías a alguien que recién empieza a mirar anime?",
    "¿Qué escena de anime te hizo reír, llorar o sorprenderte?",
    "¿Qué personaje de distintos animes formarían un equipo increíble?",
    "¿Qué anime merece una continuación?"
  ],
  peliculas: [
    "¿Qué película volverías a mirar como si fuera la primera vez?",
    "¿Qué final de película cambiarías y cómo lo harías?",
    "¿Qué dos personajes de películas distintas protagonizarían una gran aventura?",
    "¿Qué escena cinematográfica nunca olvidaste?"
  ],
  peliculas_accion: [
    "¿Qué protagonista de acción elegirías para una misión imposible?",
    "¿Qué persecución de una película te pareció inolvidable?",
    "¿Qué héroe de acción formaría el mejor equipo con otro personaje?"
  ],
  peliculas_terror: [
    "¿Qué película de terror te dio más miedo?",
    "Si fueras protagonista de una película de terror, ¿qué regla jamás romperías?",
    "¿Qué monstruo del cine sería el más difícil de enfrentar?"
  ],
  peliculas_comedia: [
    "¿Qué comedia podés mirar muchas veces sin aburrirte?",
    "¿Qué personaje de comedia causaría más problemas en una reunión?",
    "¿Qué escena de una película te hizo reír sin parar?"
  ],
  peliculas_romance: [
    "¿Qué pareja de película tuvo la historia más linda?",
    "¿Qué final romántico cambiarías?",
    "¿Qué película romántica recomendarías para una noche tranquila?"
  ],
  peliculas_ciencia_ficcion: [
    "¿Viajarías al futuro o al pasado si pudieras elegir?",
    "¿Qué película de ciencia ficción imaginó mejor el futuro?",
    "¿Aceptarías vivir en una colonia espacial?"
  ],
  peliculas_animacion: [
    "¿Qué película animada te acompañó durante tu infancia?",
    "¿Qué personaje animado sería un gran amigo?",
    "¿Qué película animada merece una segunda parte?"
  ],
  peliculas_fantasia: [
    "¿En qué mundo de fantasía te gustaría vivir?",
    "¿Qué criatura fantástica elegirías como compañera?",
    "¿Qué objeto mágico sería más útil en la vida cotidiana?"
  ],
  series: [
    "¿Qué serie te enganchó desde el primer capítulo?",
    "¿Qué personaje de una serie merecía otro destino?",
    "¿Qué episodio volverías a ver hoy mismo?",
    "¿Qué serie recomendarías sin revelar ningún spoiler?",
    "¿Qué serie te atrapó desde su primera temporada?",
    "¿Qué personaje de una serie merecía un destino diferente?",
    "¿Qué teoría sobre una serie te gustaría que se confirmara?",
    "¿Qué episodio volverías a mirar?"
  ],
  novelas: [
    "¿Qué giro inesperado de una novela te sorprendió más?",
    "¿Qué personaje de novela merecía un final diferente?",
    "¿Qué novela volverías a mirar desde el primer capítulo?",
    "¿Qué secreto cambiaría toda la historia si se descubriera antes?",
    "¿Qué protagonista de novela tuvo la historia más emocionante?",
    "¿Qué giro de una novela te dejó sin palabras?",
    "¿Qué villano de novela terminó siendo inolvidable?",
    "¿Qué novela merece una nueva versión?"
  ],
  doramas: [
    "¿Qué dorama recomendarías para empezar a conocer el género?",
    "¿Qué escena romántica de un dorama recordás especialmente?",
    "¿Qué pareja de dorama tuvo la mejor química?",
    "¿Qué final de dorama cambiarías?",
    "¿Qué dorama te hizo reír o emocionarte más?",
    "¿Qué pareja de dorama tuvo la mejor historia?",
    "¿Qué actor o actriz de doramas recomendarías?",
    "¿Qué dorama merece una segunda temporada?"
  ],
  caricaturas: [
    "¿Qué caricatura de tu infancia volverías a ver?",
    "¿Qué personajes de caricaturas formarían el equipo más divertido?",
    "¿Qué capítulo clásico nunca te cansás de recordar?",
    "¿Qué personaje animado sería el peor compañero de habitación?"
  ],
  videojuegos: [
    "¿Qué videojuego podrías jugar durante horas sin aburrirte?",
    "¿Qué jefe de videojuego te costó más superar?",
    "¿Qué mundo de videojuego te gustaría explorar en persona?",
    "¿Qué juego antiguo merece una nueva versión?"
  ],
  musica: [
    "¿Qué canción te trae un recuerdo especial?",
    "¿Qué artista te gustaría ver en un concierto?",
    "¿Qué canción nunca falta en tu lista de reproducción?",
    "¿Qué música escuchabas mucho hace algunos años?"
  ],
  mundo: [
    "¿Qué misterio del mundo te gustaría que algún día se resolviera?",
    "¿Qué lugar del planeta te gustaría conocer?",
    "Si pudieras explorar el espacio, ¿qué destino elegirías?",
    "¿Qué descubrimiento científico te parece más fascinante?"
  ],
  ayuda: [
    "¿Qué función de Amigoverso te gustaría que mejoremos?",
    "¿Qué sugerencia ayudaría a que la comunidad sea más cómoda para todos?",
    "¿Qué consejo le darías a alguien que recién llega a esta sala?",
    "¿Qué tema te gustaría encontrar en las próximas actividades de la comunidad?"
  ]
};

function automaticPromptForRoom(roomId, cycle) {
  let prompts = automaticChatPrompts[roomId];

  if (!prompts) {
    const category = roomId.split("_")[0];
    prompts = automaticChatPrompts[category] || automaticChatPrompts.general;
  }

  const hash = [...roomId].reduce((sum, char) => sum + char.charCodeAt(0), 0);
  return prompts[(cycle + hash) % prompts.length];
}

async function publishAutomaticChatMessages() {
  let client;
  let lockAcquired = false;

  try {
    client = await db.connect();

    const lock = await client.query(
      "SELECT pg_try_advisory_lock(hashtext($1)) AS locked",
      ["amigoverso-automatic-chat-messages"]
    );

    if (!lock.rows[0]?.locked) return;
    lockAcquired = true;

    const cycle = Math.floor(Date.now() / (6 * 60 * 60 * 1000));
    let published = 0;

    for (const roomId of chatRooms) {
      const recent = await client.query(
        `SELECT id
         FROM chat_messages
         WHERE room_id = $1
           AND username = 'Amigoverso'
           AND user_id IS NULL
           AND message LIKE '❄️ MENSAJE OFICIAL DE AMIGOVERSO%'
           AND created_at > NOW() - INTERVAL '6 hours'
         ORDER BY created_at DESC
         LIMIT 1`,
        [roomId]
      );

      if (recent.rows.length) continue;

      const messageText =
        "❄️ MENSAJE OFICIAL DE AMIGOVERSO\n" +
        automaticPromptForRoom(roomId, cycle);

      const result = await client.query(
        `INSERT INTO chat_messages (
          room_id, username, message, user_id, reply_to_id,
          media_path, media_mime, media_kind, media_name, media_expires_at
        )
         VALUES ($1, 'Amigoverso', $2, NULL, NULL, NULL, NULL, NULL, NULL, NULL)
         RETURNING id, room_id, username, message, created_at,
                   user_id, deleted_at, reply_to_id, media_path,
                   media_mime, media_kind, media_name, media_expires_at`,
        [roomId, messageText]
      );

      const savedMessage = {
        ...result.rows[0],
        media_url: null,
        reply_username: null,
        reply_message: null,
        reactions: [],
        my_reaction: null
      };

      await broadcastChatRoom(roomId, {
        type: "chat-message",
        message: savedMessage
      });

      published++;
    }

    if (published) {
      console.log(`Mensajes oficiales de Amigoverso publicados: ${published}`);
    }
  } catch (err) {
    console.error("Error publicando mensajes automáticos:", err.message);
  } finally {
    if (client) {
      if (lockAcquired) {
        try {
          await client.query(
            "SELECT pg_advisory_unlock(hashtext($1))",
            ["amigoverso-automatic-chat-messages"]
          );
        } catch (err) {
          console.error("Error liberando bloqueo de mensajes:", err.message);
        }
      }
      client.release();
    }
  }
}

async function joinChat(ws, msg) {
  const user = await refreshChatSession(ws);
  if (!user) return;

  const roomId = String(msg.roomId || "");
  const username = user.username;

  if (!ws.authUser) {
    return send(ws, { type: "error", message: "Iniciá sesión para entrar al chat." });
  }

  if (!canAccessChatRoom(user, roomId)) {
    ws.chatRoomId = null;
    ws.chatUsername = null;
    return send(ws, { type: "error", message: "No tenés permiso para acceder a esta sala." });
  }
  if (!username) {
    return send(ws, { type: "error", message: "Escribí un nombre." });
  }

  const previousRoomId = ws.chatRoomId;
  ws.chatRoomId = roomId;
  ws.chatUsername = username;

  broadcastChatPresence(roomId).catch(err =>
    console.error("Error actualizando presencia:", err.message)
  );

  if (previousRoomId && previousRoomId !== roomId) {
    broadcastChatPresence(previousRoomId).catch(err =>
      console.error("Error actualizando presencia:", err.message)
    );
  }

  try {
    const result = await db.query(
      `SELECT m.id, m.room_id, m.username, m.message, m.created_at,
              m.user_id,
              (SELECT u.role FROM users u WHERE u.id = m.user_id) AS sender_role,
              m.deleted_at, m.reply_to_id,
              m.media_path, m.media_mime, m.media_kind, m.media_name, m.media_expires_at,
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

    const currentUser = await refreshChatSession(ws);
    if (!currentUser) return;
    if (ws.chatRoomId !== roomId) return;

    if (!canAccessChatRoom(currentUser, roomId)) {
      ws.chatRoomId = null;
      ws.chatUsername = null;
      return send(ws, { type: "error", message: "Tu permiso para acceder a esta sala fue revocado." });
    }

    send(ws, {
      type: "chat-history",
      roomId,
      messages: await Promise.all(result.rows.reverse().map(async item => ({
        ...item,
        media_url: item.media_path
          ? (["video", "document", "audio"].includes(item.media_kind)
              ? (item.media_expires_at && new Date(item.media_expires_at).getTime() > Date.now()
                  ? createTelegramMediaUrl(item.media_path, currentUser.id, item.id, item.media_expires_at)
                  : null)
              : await createSignedMediaUrl(item.media_path))
          : null
      })))
    });

    broadcastChatPresence(roomId).catch(err =>
      console.error("Error actualizando presencia:", err.message)
    );
  } catch (err) {
    console.error("Error cargando mensajes:", err.message);
    send(ws, {
      type: "error",
      message: "No se pudo cargar el historial."
    });
  }
}

async function sendChat(ws, msg) {
  const clientMessageId =
    typeof msg.clientMessageId === "string" &&
    /^[a-zA-Z0-9_-]{1,80}$/.test(msg.clientMessageId)
      ? msg.clientMessageId
      : null;
  const fail = message => send(ws, {
    type: "error",
    message,
    clientMessageId
  });

  const user = await refreshChatSession(ws);
  if (!user) return;

  const roomId = ws.chatRoomId;
  if (!roomId || !canAccessChatRoom(user, roomId)) {
    ws.chatRoomId = null;
    ws.chatUsername = null;
    return fail("No tenés permiso para enviar mensajes en esta sala.");
  }

  const message = String(msg.message || "").trim();
  const mediaPath = String(msg.mediaPath || "").trim();

  if ((!message && !mediaPath) || message.length > 1000) {
    return fail("Escribí un mensaje o adjuntá una imagen.");
  }

  let mediaKind = null;
  let mediaMime = null;
  let mediaName = null;

  if (mediaPath) {
    const match = mediaPath.match(/^([0-9]+)\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.(jpg|png|webp|mp3|m4a|aac|ogg|wav)$/i);
    if (!match) {
      return fail("El archivo adjunto no es válido.");
    }

    const extension = match[3].toLowerCase();
    const types = {
      jpg: ["image", "image/jpeg"],
      png: ["image", "image/png"],
      webp: ["image", "image/webp"],
      mp3: ["audio", "audio/mpeg"],
      m4a: ["audio", "audio/mp4"],
      aac: ["audio", "audio/aac"],
      ogg: ["audio", "audio/ogg"],
      wav: ["audio", "audio/wav"]
    };

    if (msg.mediaKind === "sticker") {
      if (!["jpg", "png", "webp"].includes(extension)) {
        return fail("El formato del sticker no es válido.");
      }

      const owned = await db.query(
        "SELECT id FROM user_stickers WHERE user_id = $1 AND media_path = $2",
        [ws.authUser.id, mediaPath]
      );
      if (!owned.rows.length) {
        return fail("Ese sticker no está en tu colección.");
      }
      mediaKind = "sticker";
    } else {
      if (match[1] !== String(ws.authUser.id)) {
        return fail("El archivo adjunto no te pertenece.");
      }
      [mediaKind, mediaMime] = types[extension];
    }

    const suppliedName = String(msg.mediaName || "").replace(/[\u0000-\u001f\u007f]/g, "").trim();
    if (mediaKind === "video" || mediaKind === "document" || mediaKind === "audio") {
      mediaName = suppliedName.slice(0, 120) || ("archivo." + extension);
    }
  }

  try {
    let reply = null;
    const replyToId = msg.replyToId;

    if (replyToId !== undefined && replyToId !== null) {
      if (!/^\d+$/.test(String(replyToId)) || Number(replyToId) <= 0) {
        return fail("Mensaje citado no válido.");
      }

      const parent = await db.query(
        `SELECT id, username, message, deleted_at
         FROM chat_messages
         WHERE id = $1 AND room_id = $2`,
        [replyToId, roomId]
      );

      if (!parent.rows.length) {
        return fail("El mensaje citado ya no existe en esta sala.");
      }

      reply = parent.rows[0];
    }

    const result = await db.query(
      `INSERT INTO chat_messages
       (room_id, username, message, user_id, reply_to_id, media_path, media_mime, media_kind, media_name, media_expires_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9,
         $10)
       RETURNING id, room_id, username, message, created_at,
                 user_id, deleted_at, reply_to_id, media_path, media_mime, media_kind, media_name, media_expires_at`,
      [roomId, ws.chatUsername, message, ws.authUser.id,
       reply ? reply.id : null, mediaPath || null, mediaMime, mediaKind, mediaName, ["video", "document", "audio"].includes(mediaKind) ? new Date(Date.now() + 15 * 24 * 60 * 60 * 1000) : null]
    );

    const savedMessage = result.rows[0];
    savedMessage.sender_role = ws.authUser.role;

    if (savedMessage.media_path && ["video", "document", "audio"].includes(savedMessage.media_kind)) {
      try {
        await db.query(
          `UPDATE chat_telegram_files
           SET expires_at = $1
           WHERE media_path = $2 AND user_id = $3 AND expires_at IS NULL`,
          [savedMessage.media_expires_at, savedMessage.media_path, ws.authUser.id]
        );
      } catch (expiryError) {
        console.error("No se pudo actualizar el vencimiento; se usará la fecha del mensaje:", expiryError.message);
      }
    }

    savedMessage.media_url = savedMessage.media_path
      ? (["video", "document", "audio"].includes(savedMessage.media_kind)
          ? createTelegramMediaUrl(
              savedMessage.media_path,
              savedMessage.user_id,
              savedMessage.id,
              savedMessage.media_expires_at
            )
          : await createSignedMediaUrl(savedMessage.media_path))
      : null;
    savedMessage.reply_username = reply ? reply.username : null;
    savedMessage.reply_message = reply
      ? (reply.deleted_at ? "Este mensaje fue eliminado" : reply.message)
      : null;

    if (roomId !== "admin" && chatRooms.has(roomId)) {
      const notificationRecipients = await db.query(
        `INSERT INTO user_notifications
          (user_id, type, title, body, room_id, message_id)
         SELECT u.id, 'room_message', $2, $3, $4::varchar(40), $5
         FROM users u
         WHERE u.status = 'approved'
           AND u.id <> $1
       AND EXISTS (
         SELECT 1 FROM user_room_notification_preferences p
         WHERE p.user_id = u.id
           AND p.room_id = $4::varchar(40)
           AND p.enabled = TRUE
       )
           AND NOT EXISTS (
             SELECT 1 FROM chat_room_clears c
             WHERE c.user_id = u.id AND c.room_id = $4::varchar(40)
               AND c.last_message_id >= $5
           )
           AND NOT EXISTS (
             SELECT 1 FROM chat_message_hidden h
             WHERE h.message_id = $5 AND h.user_id = u.id
           )
           AND NOT EXISTS (
             SELECT 1 FROM user_notifications n
             WHERE n.user_id = u.id AND n.message_id = $5
           )
         RETURNING user_id`,
        [user.id, "Nuevo mensaje en " + roomId, ws.chatUsername + ": " + (message || "Envió un archivo"), roomId, savedMessage.id]
      );

      const activeReaders = [...wss.clients]
        .filter(c => c.readyState === 1 && c.chatRoomId === roomId && c.authUser?.id)
        .map(c => c.authUser.id);

      if (activeReaders.length) {
        await db.query(
          `DELETE FROM user_notifications
           WHERE message_id = $1 AND user_id = ANY($2::bigint[])`,
          [savedMessage.id, activeReaders]
        );
      }

      const recipientIds = new Set(notificationRecipients.rows.map(r => String(r.user_id)));
      for (const client of wss.clients) {
        if (client.readyState === 1 && recipientIds.has(String(client.authUser?.id))) {
          send(client, { type: "notifications-updated" });
        }
      }
    }

    const data = {
      type: "chat-message",
      message: savedMessage,
      clientMessageId
    };

    await broadcastChatRoom(roomId, data);
  } catch (err) {
    console.error("Error guardando mensaje:", err.message);
    fail("No se pudo enviar el mensaje.");
  }
}

async function reactToChatMessage(ws, msg) {
  const user = await refreshChatSession(ws);
  if (!user) return;

  const roomId = ws.chatRoomId;
  const messageId = String(msg.messageId || "");
  const emoji = String(msg.emoji || "");

  const allowed = ["❤️", "😂", "😮", "😢", "👍", "🔥"];

  if (!user || !roomId || !canAccessChatRoom(user, roomId)) {
    ws.chatRoomId = null;
    ws.chatUsername = null;
    return send(ws, { type: "error", message: "No tenés permiso para acceder a esta sala." });
  }

  if (!/^\d+$/.test(messageId) || !allowed.includes(emoji)) {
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

    await broadcastChatRoom(roomId, data);
  } catch (err) {
    console.error("Error guardando reacción:", err.message);
    send(ws, { type: "error", message: "No se pudo guardar la reacción." });
  }
}

async function clearChatConversation(ws, msg) {
  const user = await refreshChatSession(ws);
  if (!user) return;
  const roomId = ws.chatRoomId;

  if (!user || !roomId || !canAccessChatRoom(user, roomId)) {
    ws.chatRoomId = null;
    ws.chatUsername = null;
    return send(ws, { type: "error", message: "No tenés permiso para limpiar esta sala." });
  }

  if (msg.roomId !== roomId) {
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
  let user = ws.authUser;
  const roomId = ws.chatRoomId;
  const messageId = String(msg.messageId || "").trim();
  const mode = msg.mode;

  if (!user || !roomId || !/^\d+$/.test(messageId)) {
    return send(ws, { type: "error", message: "Solicitud de eliminación inválida." });
  }

  try {
    user = await auth.authenticate(ws.authToken);
    if (!user) {
      ws.authUser = null;
      ws.authToken = null;
      return send(ws, { type: "error", message: "Tu sesión venció. Volvé a iniciar sesión." });
    }
    ws.authUser = user;

    if (!canAccessChatRoom(user, roomId)) {
      ws.chatRoomId = null;
      ws.chatUsername = null;
      return send(ws, { type: "error", message: "No tenés permiso para eliminar mensajes en esta sala." });
    }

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
      `SELECT id, user_id, media_path FROM chat_messages
       WHERE id = $1 AND room_id = $2`,
      [messageId, roomId]
    );

    if (!found.rows.length) {
      return send(ws, { type: "error", message: "El mensaje ya no existe." });
    }

    const canModerate = auth.canAdmin(user, "moderate_messages");
    const isAuthor = String(found.rows[0].user_id) === String(user.id);

    if (!canModerate && !isAuthor) {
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

    if (found.rows[0].media_path) {
      const stored = await db.query(
        `SELECT telegram_message_id
         FROM chat_telegram_files
         WHERE media_path = $1`,
        [found.rows[0].media_path]
      );

      if (stored.rows.length) {
        const token = process.env.TELEGRAM_BOT_TOKEN;
        const channelId = process.env.AMIGOVERSO_STORAGE_CHANNEL_ID;

        if (token && channelId) {
          try {
            const response = await fetch(
              `https://api.telegram.org/bot${token}/deleteMessage`,
              {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                  chat_id: channelId,
                  message_id: stored.rows[0].telegram_message_id
                })
              }
            );
            const answer = await response.json();

            if (response.ok && answer.ok) {
              await db.query(
                "DELETE FROM chat_telegram_files WHERE media_path = $1",
                [found.rows[0].media_path]
              );
            } else {
              await db.query(
                "UPDATE chat_telegram_files SET expires_at = NOW() WHERE media_path = $1",
                [found.rows[0].media_path]
              );
              console.error("La eliminación del archivo se reintentará automáticamente.");
            }
          } catch (err) {
            await db.query(
              "UPDATE chat_telegram_files SET expires_at = NOW() WHERE media_path = $1",
              [found.rows[0].media_path]
            );
            console.error("Error eliminando archivo privado:", err.message);
          }
        }
      }
    }

    const data = { type: "chat-message-updated", message: result.rows[0] };
    await broadcastChatRoom(roomId, data);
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
      // Limpiar cualquier autenticación o sala anterior antes de validar el nuevo token.
      ws.authUser = null;
      ws.authToken = null;
      ws.chatRoomId = null;
      ws.chatUsername = null;

      const token = typeof msg.token === "string" ? msg.token : "";

      auth.authenticate(token)
        .then(user => {
          if (!user) {
            ws.authUser = null;
            ws.authToken = null;
            ws.chatRoomId = null;
            ws.chatUsername = null;
            return send(ws, { type: "error", message: "Sesión inválida. Volvé a iniciar sesión." });
          }

          ws.authUser = user;
          ws.authToken = token;
          send(ws, { type: "chat-auth-ok", id: user.id, username: user.username, role: user.role, permissions: user.permissions || {} });
        })
        .catch(() => {
          ws.authUser = null;
          ws.authToken = null;
          ws.chatRoomId = null;
          ws.chatUsername = null;
          send(ws, { type: "error", message: "No se pudo validar la sesión." });
        });

      return;
    }

    // CHAT ONLINE
    if (msg.type === "chat-join") {
      refreshChatSession(ws).then(user => {
        if (user) joinChat(ws, msg);
      }).catch(() => send(ws, { type: "error", message: "No se pudo validar la sesión." }));
      return;
    }

    if (msg.type === "chat-send") {
      refreshChatSession(ws).then(user => {
        if (user) sendChat(ws, msg);
      }).catch(() => send(ws, { type: "error", message: "No se pudo validar la sesión." }));
      return;
    }
    if (msg.type === "chat-typing") {
      refreshChatSession(ws).then(user => {
        const roomId = ws.chatRoomId;
        if (!user || !roomId || !canAccessChatRoom(user, roomId)) return;
        broadcastChatRoom(roomId, {
          type: "chat-typing",
          roomId,
          username: ws.chatUsername || user.username,
          isTyping: msg.isTyping === true
        }).catch(err => console.error("Error enviando indicador de escritura:", err.message));
      }).catch(() => send(ws, { type: "error", message: "No se pudo validar la sesión." }));
      return;
    }

    if (msg.type === "chat-delete") {
      refreshChatSession(ws).then(user => {
        if (user) deleteChatMessage(ws, msg);
      }).catch(() => send(ws, { type: "error", message: "No se pudo validar la sesión." }));
      return;
    }

    if (msg.type === "chat-clear") {
      refreshChatSession(ws).then(user => {
        if (user) clearChatConversation(ws, msg);
      }).catch(() => send(ws, { type: "error", message: "No se pudo validar la sesión." }));
      return;
    }

    if (msg.type === "chat-react") {
      refreshChatSession(ws).then(user => {
        if (user) reactToChatMessage(ws, msg);
      }).catch(() => send(ws, { type: "error", message: "No se pudo validar la sesión." }));
      return;
    }

    if (msg.type === "chat-leave") {
      const previousRoomId = ws.chatRoomId;
      ws.chatRoomId = null;
      ws.chatUsername = null;
      if (previousRoomId) {
        broadcastChatPresence(previousRoomId).catch(err =>
          console.error("Error actualizando presencia:", err.message)
        );
      }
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
    const previousRoomId = ws.chatRoomId;
    ws.chatRoomId = null;
    ws.chatUsername = null;
    if (previousRoomId) {
      broadcastChatPresence(previousRoomId).catch(err =>
        console.error("Error actualizando presencia:", err.message)
      );
    }
  });

  ws.on("error", () => {
    leave(ws);
    const previousRoomId = ws.chatRoomId;
    ws.chatRoomId = null;
    ws.chatUsername = null;
    if (previousRoomId) {
      broadcastChatPresence(previousRoomId).catch(err =>
        console.error("Error actualizando presencia:", err.message)
      );
    }
  });
});


async function startServer() {
  await auth.initAuth();
  await game.initGame();
  await db.query(`
    CREATE TABLE IF NOT EXISTS user_preferences (
      user_id BIGINT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
      music_enabled BOOLEAN NOT NULL DEFAULT TRUE,
      effects_enabled BOOLEAN NOT NULL DEFAULT TRUE,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);
  await db.query(`
    CREATE TABLE IF NOT EXISTS user_room_notification_preferences (
      user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      room_id VARCHAR(40) NOT NULL,
      enabled BOOLEAN NOT NULL DEFAULT FALSE,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      PRIMARY KEY (user_id, room_id)
    )
  `);
  await db.query(`
    CREATE TABLE IF NOT EXISTS user_notifications (
      id BIGSERIAL PRIMARY KEY,
      user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      type VARCHAR(30) NOT NULL DEFAULT 'room_message',
      title VARCHAR(120) NOT NULL,
      body TEXT NOT NULL,
      room_id VARCHAR(40),
      message_id BIGINT REFERENCES chat_messages(id) ON DELETE CASCADE,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      read_at TIMESTAMPTZ
    )
  `);
  await db.query(`
    CREATE INDEX IF NOT EXISTS idx_user_notifications_unread
    ON user_notifications(user_id, created_at DESC)
    WHERE read_at IS NULL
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
    CREATE TABLE IF NOT EXISTS chat_message_reports (
      id BIGSERIAL PRIMARY KEY,
      reporter_user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      message_id BIGINT NOT NULL REFERENCES chat_messages(id) ON DELETE CASCADE,
      room_id VARCHAR(40) NOT NULL,
      reported_user_id BIGINT REFERENCES users(id) ON DELETE SET NULL,
      reason VARCHAR(30) NOT NULL CHECK (reason IN ('spam','harassment','sexual','child_safety','violence','other')),
      details VARCHAR(500),
      status VARCHAR(20) NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','reviewing','resolved','dismissed')),
      reviewed_by BIGINT REFERENCES users(id) ON DELETE SET NULL,
      reviewed_at TIMESTAMPTZ,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      UNIQUE (reporter_user_id, message_id)
    )
  `);
  await db.query(`
    CREATE INDEX IF NOT EXISTS idx_chat_message_reports_status
    ON chat_message_reports(status, created_at DESC)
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
  await db.query("ALTER TABLE chat_messages ADD COLUMN IF NOT EXISTS media_name TEXT");
  await db.query("ALTER TABLE chat_messages ADD COLUMN IF NOT EXISTS media_expires_at TIMESTAMPTZ");
  await db.query(`
    CREATE TABLE IF NOT EXISTS chat_telegram_files (
      media_path TEXT PRIMARY KEY,
      user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      telegram_message_id BIGINT NOT NULL,
      telegram_file_id TEXT NOT NULL,
      file_unique_id TEXT,
      media_mime VARCHAR(50) NOT NULL,
      media_kind VARCHAR(20) NOT NULL,
      media_name TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      expires_at TIMESTAMPTZ
    )
  `);

  console.log("Tipo de contenido multimedia preparado");
  console.log("Sistema de reacciones preparado");
  console.log("Sistema de eliminación de mensajes preparado");
  await db.query("SELECT 1");
  console.log("PostgreSQL conectado correctamente");
    await checkSupabase();
  setInterval(publishAutomaticChatMessages, 60 * 1000);
  publishAutomaticChatMessages();


  let telegramCleanupRunning = false;

  async function cleanupExpiredTelegramFiles() {
    const token = process.env.TELEGRAM_BOT_TOKEN;
    const channelId = process.env.AMIGOVERSO_STORAGE_CHANNEL_ID;
    if (!token || !channelId || telegramCleanupRunning) return;

    telegramCleanupRunning = true;
    try {
      const result = await db.query(
        `SELECT f.media_path, f.telegram_message_id
         FROM chat_telegram_files f
         WHERE f.expires_at <= NOW()
            OR EXISTS (
              SELECT 1 FROM chat_messages m
              WHERE m.media_path = f.media_path
                AND (
                  m.deleted_at IS NOT NULL
                  OR m.media_expires_at <= NOW()
                )
            )
            OR (
              f.expires_at IS NULL
              AND f.created_at <= NOW() - INTERVAL '1 hour'
              AND NOT EXISTS (
                SELECT 1 FROM chat_messages m
                WHERE m.media_path = f.media_path
                  AND m.deleted_at IS NULL
              )
            )
         ORDER BY COALESCE(f.expires_at, f.created_at) ASC
         LIMIT 20`
      );

      for (const file of result.rows) {
        try {
          const response = await fetch(
            `https://api.telegram.org/bot${token}/deleteMessage`,
            {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({
                chat_id: channelId,
                message_id: file.telegram_message_id
              })
            }
          );
          const answer = await response.json();

          const alreadyDeleted =
            answer.description &&
            /message to delete not found|message_id_invalid/i.test(answer.description);

          if (response.ok && answer.ok || alreadyDeleted) {
            await db.query(
              "DELETE FROM chat_telegram_files WHERE media_path = $1",
              [file.media_path]
            );
          } else {
            console.error(
              "No se pudo eliminar un archivo vencido:",
              answer.description || response.status
            );
          }
        } catch (err) {
          console.error("Error limpiando un archivo vencido:", err.message);
        }
      }
    } catch (err) {
      console.error("Error en la limpieza de archivos:", err.message);
    } finally {
      telegramCleanupRunning = false;
    }
  }

  setInterval(cleanupExpiredTelegramFiles, 5 * 60 * 1000);
  cleanupExpiredTelegramFiles();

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
