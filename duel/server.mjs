import { randomInt } from "node:crypto";
import { WebSocket, WebSocketServer } from "ws";
import { compareInk, MAX_STROKES, packInk, rasterize, unpackInk, validStroke } from "./ink.mjs";
import { references } from "./references.mjs";

const ROOM_ALPHABET = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ";
const MAX_ROOMS = 200;
const MIN_PREVIEW_INTERVAL_MS = 75;
const EMPTY_INK = packInk(rasterize([]));

function newCode(rooms) {
  let code;
  do {
    code = Array.from({ length: 5 }, () => ROOM_ALPHABET[randomInt(ROOM_ALPHABET.length)]).join("");
  } while (rooms.has(code));
  return code;
}

function send(socket, message) {
  if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(message));
}

function broadcast(room, message) {
  for (const player of room.players) send(player.socket, message);
}

function sendOpponentDrawing(room, player, ink) {
  if (room.rules.mode === "memory") return;
  const opponent = room.players.find(member => member !== player);
  if (opponent) send(opponent.socket, { type: "opponent-drawing", round: room.round.id, ink });
}

function sendStatus(room, notice = "") {
  const players = room.players.map(({ id, ready, lockedAt }) => ({
    id, ready, locked: lockedAt !== null,
  }));
  broadcast(room, { type: "status", phase: room.phase, players, notice });
}

function finishRound(room, round) {
  if (room.phase !== "playing" || room.round !== round) return;
  clearTimeout(round.timer);
  room.phase = "results";
  const reference = round.reference.ink ? unpackInk(round.reference.ink) : rasterize(round.reference.strokes);
  const results = room.players.map(({ id, strokes, ink, lockedAt }) => ({
    id, strokes, ink, ...compareInk(reference, ink === undefined ? rasterize(strokes) : unpackInk(ink)),
    time: lockedAt ?? round.deadline,
  }));
  const [first, second] = results;
  const difference = second.score - first.score || first.time - second.time;
  const winner = difference === 0 ? null : difference > 0 ? second.id : first.id;
  broadcast(room, { type: "results", winner, results });
  sendStatus(room);
}

function startRound(room, duration, studyDuration) {
  const reference = room.customReference ?? references[room.nextReference];
  room.nextReference = (room.nextReference + 1) % references.length;
  const id = ++room.roundNumber;
  const round = { id, reference, deadline: 0, timer: null };
  room.round = round;
  for (const player of room.players) {
    player.ready = false;
    player.strokes = [];
    player.ink = undefined;
    player.lockedAt = null;
    player.lastPreviewAt = -Infinity;
  }
  const memory = room.rules.mode === "memory";
  function beginDrawing() {
    room.phase = "playing";
    round.deadline = performance.now() + duration;
    round.timer = setTimeout(() => finishRound(room, round), duration);
    broadcast(room, { type: "round", id, reference: memory ? undefined : reference,
      remainingMs: round.deadline - performance.now() });
    sendStatus(room);
  }

  if (!memory) {
    beginDrawing();
    return;
  }
  room.phase = "study";
  round.timer = setTimeout(beginDrawing, studyDuration);
  broadcast(room, { type: "study", id, reference, remainingMs: studyDuration });
  sendStatus(room);
}

export function attachDuel(server, { duration, studyDuration = 5_000, allowedOrigins = [] } = {}) {
  const rooms = new Map();
  const origins = new Set(allowedOrigins);
  const sockets = new WebSocketServer({ noServer: true, maxPayload: 8192 });

  server.on("upgrade", (request, socket, head) => {
    const { origin, host } = request.headers;
    if (request.url !== "/duel/socket" ||
        (origin && !origins.has(origin) && origin !== `http://${host}` && origin !== `https://${host}`)) {
      socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
      return;
    }
    sockets.handleUpgrade(request, socket, head, connection => {
      sockets.emit("connection", connection);
    });
  });

  sockets.on("connection", socket => {
    let room;
    let player;
    socket.isAlive = true;
    socket.on("pong", () => { socket.isAlive = true; });
    socket.on("error", () => socket.terminate());
    socket.on("message", (data, binary) => {
      if (binary) return;
      let message;
      try {
        message = JSON.parse(data.toString());
      } catch {
        return;
      }
      if (!message || typeof message.type !== "string") return;

      if (!room) {
        if (message.type === "create") {
          if (rooms.size >= MAX_ROOMS) {
            send(socket, { type: "error", text: "All rooms are busy. Try again in a moment." });
            return;
          }
          let customReference;
          if (message.reference !== undefined) {
            const ink = message.reference?.ink;
            if (!unpackInk(ink)?.some(Boolean)) {
              send(socket, { type: "error", text: "The Animator drawing has no visible ink." });
              return;
            }
            const name = typeof message.reference.name === "string" ? message.reference.name.trim().slice(0, 80) : "";
            customReference = { name: name || "Animator drawing", ink };
          }
          const settings = message.settings;
          const rules = customReference
            ? { mode: "reference", seconds: settings?.seconds === 30 ? 30 : 60, allowUndo: settings?.allowUndo !== false }
            : message.memoryRounds === true
              ? { mode: "memory", seconds: 30, allowUndo: true }
              : { mode: "reference", seconds: 60, allowUndo: true };
          const code = newCode(rooms);
          room = { code, players: [], phase: "lobby", roundNumber: 0,
            nextReference: randomInt(references.length), customReference, rules };
          rooms.set(code, room);
        } else if (message.type === "join") {
          const candidate = typeof message.code === "string" && rooms.get(message.code.toUpperCase());
          if (!candidate || candidate.players.length >= 2) {
            send(socket, { type: "error", text: candidate ? "This room is full." : "Room not found. Check the code." });
            return;
          }
          if (message.memoryRounds !== true && (candidate.rules.mode === "memory" || !candidate.rules.allowUndo)) {
            send(socket, { type: "error", text: "Refresh Drawing Duel to join a room with these rules." });
            return;
          }
          room = candidate;
        } else return;

        const id = room.players[0]?.id === 1 ? 2 : 1;
        player = { id, socket, ready: false, strokes: [], lockedAt: null };
        room.players.push(player);
        send(socket, { type: "joined", code: room.code, id, freehand: true, rules: room.rules });
        sendStatus(room);
        return;
      }

      if (message.type === "ready" && (room.phase === "lobby" || room.phase === "results") &&
          room.players.length === 2) {
        player.ready = true;
        if (room.players.every(member => member.ready)) {
          startRound(room, duration ?? room.rules.seconds * 1000, studyDuration);
        }
        else sendStatus(room);
        return;
      }

      const round = room.round;
      if (room.phase !== "playing" || message.round !== round.id) return;
      const now = performance.now();
      if (now >= round.deadline) {
        finishRound(room, round);
        return;
      }
      if (player.lockedAt !== null) return;

      switch (message.type) {
        case "preview":
          if (room.rules.mode === "reference" && now - player.lastPreviewAt >= MIN_PREVIEW_INTERVAL_MS &&
              unpackInk(message.ink)) {
            player.lastPreviewAt = now;
            sendOpponentDrawing(room, player, message.ink);
          }
          break;
        case "drawing": {
          const next = unpackInk(message.ink);
          if (!next) break;
          if (!room.rules.allowUndo) {
            const previous = player.ink ? unpackInk(player.ink) : rasterize(player.strokes);
            if (previous.some((cell, i) => cell && !next[i])) break;
          }
          player.ink = message.ink;
          player.strokes = [];
          sendOpponentDrawing(room, player, player.ink);
          break;
        }
        case "stroke":
          if (player.strokes.length < MAX_STROKES && validStroke(message.stroke)) {
            const { tool, points } = message.stroke;
            player.strokes.push({ tool, points });
          }
          break;
        case "undo":
          if (room.rules.allowUndo) player.strokes.pop();
          break;
        case "clear":
          player.strokes = [];
          player.ink = undefined;
          sendOpponentDrawing(room, player, EMPTY_INK);
          break;
        case "lock":
          // Millisecond precision allows a draw when players lock in together.
          player.lockedAt = Math.floor(now);
          if (room.players.every(member => member.lockedAt !== null)) finishRound(room, round);
          else {
            if (room.rules.mode === "reference") {
              sendOpponentDrawing(room, player, player.ink ?? packInk(rasterize(player.strokes)));
            }
            sendStatus(room);
          }
          break;
      }
    });

    socket.on("close", () => {
      if (!room) return;
      room.players = room.players.filter(member => member !== player);
      clearTimeout(room.round?.timer);
      if (!room.players.length) rooms.delete(room.code);
      else {
        room.phase = "lobby";
        room.round = undefined;
        const [remaining] = room.players;
        remaining.ready = false;
        remaining.lockedAt = null;
        remaining.strokes = [];
        remaining.ink = undefined;
        sendStatus(room, "Your opponent left. Share the room code to play again.");
      }
    });
  });

  const heartbeat = setInterval(() => {
    for (const socket of sockets.clients) {
      if (!socket.isAlive) socket.terminate();
      else {
        socket.isAlive = false;
        socket.ping();
      }
    }
  }, 20_000);
  heartbeat.unref();
  server.on("close", () => {
    clearInterval(heartbeat);
    sockets.close();
  });
}
