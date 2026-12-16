const { WebSocketServer } = require("ws");
const http = require("http");
const crypto = require("crypto");
const db = require("./db");

const PORT = Number(process.env.PORT || 8080);
const httpServer = http.createServer((req, res) => {
  res.writeHead(200, { "Content-Type": "text/plain" });
  res.end("Amigoverso server OK");
});
const wss = new WebSocketServer({ server: httpServer });
const rooms = new Map();

function send(ws, data) {
  if (ws.readyState === 1) ws.send(JSON.stringify(data));
}
function makeCode() {
  const chars = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  let code;
  do {
    code = Array.from(crypto.randomBytes(6), b => chars[b % chars.length]).join("");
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
  for (const p of room.players) send(p, { type: "peer-left" });
  if (room.players.length === 0) rooms.delete(code);
}
wss.on("connection", ws => {
  ws.on("message", raw => {
    let msg;
    try { msg = JSON.parse(raw.toString()); } catch { return send(ws, {type:"error",message:"Mensaje inválido"}); }
    if (!msg || typeof msg.type !== "string") return;

    if (msg.type === "create") {
      if (ws.roomCode) leave(ws);
      const code = makeCode();
      const room = { players: [ws], console: String(msg.console || "").slice(0,40), game: String(msg.game || "").slice(0,80) };
      rooms.set(code, room);
      ws.roomCode = code;
      return send(ws, { type: "created", code, players: 1 });
    }

    if (msg.type === "join") {
      const code = String(msg.code || "").toUpperCase();
      const room = rooms.get(code);
      if (!room) return send(ws, {type:"error",message:"No existe esa sala."});
      if (room.players.length >= 2) return send(ws, {type:"error",message:"La sala está llena."});
      if (ws.roomCode) leave(ws);
      room.players.push(ws);
      ws.roomCode = code;
      send(ws, { type: "joined", code, players: room.players.length });
      for (const p of room.players) if (p !== ws) send(p, { type: "peer-joined", players: 2 });
      return;
    }

    if (msg.type === "leave") { leave(ws); return; }

    if (msg.type === "input") {
      const room = rooms.get(ws.roomCode);
      if (!room || !room.players.includes(ws)) return;
      if (!msg.input || typeof msg.input !== "object" || Array.isArray(msg.input)) return;
      if (JSON.stringify(msg.input).length > 2048) return;
      for (const player of room.players) {
        if (player !== ws) send(player, { type: "peer-input", input: msg.input });
      }
      return;
    }

    if (msg.type === "ping") return send(ws, {type:"pong"});
  });

  ws.on("close", () => leave(ws));
  ws.on("error", () => leave(ws));
});
httpServer.listen(PORT, "0.0.0.0", () => {
  console.log(`RetroPlay room server listening on port ${PORT}`);
});

db.query("SELECT 1")
  .then(() => console.log("PostgreSQL conectado correctamente"))
  .catch(err => console.error("Error conectando con PostgreSQL:", err.message));

process.on("SIGTERM", () => {
  wss.close(() => {
    db.end().finally(() => process.exit(0));
  });
});

