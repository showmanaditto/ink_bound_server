/* =====================================================================
 * Ink-Bound — Multiplayer Relay Server
 * ---------------------------------------------------------------------
 * A lightweight authoritative-relay WebSocket server for the Ink-Bound
 * HTML5 game. It supports:
 *
 *   • Host a match  -> get a 6-char ALL-CAPS room code (e.g. "K7QMXB")
 *   • Join by code  -> type the code another player shared
 *   • Quick Join    -> drop into a random open PUBLIC room ("from global")
 *   • 2 to 10 players per room
 *   • Co-op now, PvP-ready (room carries a `mode` field for later)
 *
 * The server itself does NOT simulate the game. The room HOST runs the
 * authoritative simulation (enemies / waves) and broadcasts snapshots;
 * every client broadcasts its own player transform. The server's job is
 * to validate, route, and keep the room roster + matchmaking registry.
 *
 * Transport: JSON text frames over ws.  See PROTOCOL.md for the schema.
 * ===================================================================== */

'use strict';

const http = require('http');
const { WebSocketServer } = require('ws');

// ── Config ───────────────────────────────────────────────────────────
const PORT = process.env.PORT || 8080;            // cloud hosts inject PORT
const MAX_PLAYERS = 10;
const MIN_PLAYERS = 2;                              // informational (start gate)
const CODE_LEN = 6;
// Unambiguous uppercase alphabet (no I/O/0/1 to avoid "is that an I or 1?")
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const HEARTBEAT_MS = 30000;                         // ping clients every 30s
const EMPTY_ROOM_GRACE_MS = 60000;                  // keep empty rooms 60s

// ── State ────────────────────────────────────────────────────────────
/** @type {Map<string, Room>} code -> room */
const rooms = new Map();
let nextClientId = 1;

// ── Helpers ──────────────────────────────────────────────────────────
function makeCode() {
  let code;
  do {
    code = '';
    for (let i = 0; i < CODE_LEN; i++) {
      code += CODE_ALPHABET[(Math.random() * CODE_ALPHABET.length) | 0];
    }
  } while (rooms.has(code));
  return code;
}

function send(ws, obj) {
  if (ws.readyState === ws.OPEN) {
    try { ws.send(JSON.stringify(obj)); } catch (_) { /* socket dying */ }
  }
}

function roster(room) {
  return [...room.players.values()].map(p => ({
    id: p.id, name: p.name, host: p.id === room.hostId,
  }));
}

function broadcast(room, obj, exceptId = null) {
  const msg = JSON.stringify(obj);
  for (const p of room.players.values()) {
    if (p.id === exceptId) continue;
    if (p.ws.readyState === p.ws.OPEN) {
      try { p.ws.send(msg); } catch (_) {}
    }
  }
}

function sendRoster(room) {
  broadcast(room, { t: 'roster', players: roster(room), hostId: room.hostId, code: room.code });
}

function leaveRoom(client) {
  const room = client.room;
  if (!room) return;
  room.players.delete(client.id);
  client.room = null;

  if (room.players.size === 0) {
    // Don't nuke instantly — small grace window in case of a quick reconnect.
    room.emptySince = Date.now();
    return;
  }

  // Host migration: if the host left, promote the oldest remaining player.
  if (room.hostId === client.id) {
    const next = [...room.players.values()][0];
    room.hostId = next.id;
    broadcast(room, { t: 'host_changed', hostId: next.id });
  }
  broadcast(room, { t: 'peer_leave', id: client.id });
  sendRoster(room);
}

function reapEmptyRooms() {
  const now = Date.now();
  for (const [code, room] of rooms) {
    if (room.players.size === 0 && room.emptySince && now - room.emptySince > EMPTY_ROOM_GRACE_MS) {
      rooms.delete(code);
    }
  }
}
setInterval(reapEmptyRooms, 15000);

// Find a joinable public room for Quick Join ("random from global").
function findPublicRoom() {
  let best = null;
  for (const room of rooms.values()) {
    if (!room.isPublic) continue;
    if (room.started) continue;                 // don't drop into a running match
    if (room.players.size >= MAX_PLAYERS) continue;
    if (room.players.size === 0) continue;
    // Prefer the fullest joinable room so lobbies fill up rather than fragment.
    if (!best || room.players.size > best.players.size) best = room;
  }
  return best;
}

// ── Message handlers ─────────────────────────────────────────────────
function handleHost(client, msg) {
  if (client.room) leaveRoom(client);
  const code = makeCode();
  const room = {
    code,
    hostId: client.id,
    players: new Map(),
    isPublic: msg.public !== false,             // default public => discoverable
    mode: msg.mode === 'pvp' ? 'pvp' : 'coop',  // PvP-ready
    map: typeof msg.map === 'string' ? msg.map : 'space',
    started: false,
    emptySince: null,
    createdAt: Date.now(),
  };
  rooms.set(code, room);
  client.room = room;
  client.name = (msg.name || 'Host').slice(0, 16);
  room.players.set(client.id, client);

  send(client.ws, {
    t: 'hosted', code, you: client.id, host: true,
    mode: room.mode, map: room.map, max: MAX_PLAYERS, min: MIN_PLAYERS,
  });
  sendRoster(room);
}

function handleJoin(client, code, name) {
  code = (code || '').toUpperCase().trim();
  const room = rooms.get(code);
  if (!room) return send(client.ws, { t: 'error', code: 'NO_ROOM', msg: 'No match with that code.' });
  if (room.started) return send(client.ws, { t: 'error', code: 'STARTED', msg: 'That match already started.' });
  if (room.players.size >= MAX_PLAYERS) return send(client.ws, { t: 'error', code: 'FULL', msg: 'That match is full (10/10).' });

  if (client.room) leaveRoom(client);
  client.room = room;
  client.name = (name || 'Player').slice(0, 16);
  room.emptySince = null;
  room.players.set(client.id, client);

  send(client.ws, {
    t: 'joined', code: room.code, you: client.id, host: client.id === room.hostId,
    mode: room.mode, map: room.map, max: MAX_PLAYERS, min: MIN_PLAYERS,
    players: roster(room),
  });
  broadcast(room, { t: 'peer_join', id: client.id, name: client.name }, client.id);
  sendRoster(room);
}

function handleQuick(client, name) {
  const room = findPublicRoom();
  if (room) return handleJoin(client, room.code, name);
  // Nothing open globally -> become a public host so the next quick-joiner lands here.
  handleHost(client, { name, public: true, mode: 'coop' });
}

function handleStart(client) {
  const room = client.room;
  if (!room || room.hostId !== client.id) return;   // only host starts
  room.started = true;
  broadcast(room, { t: 'start', map: room.map, mode: room.mode, seed: (Math.random() * 0xffffffff) >>> 0 });
}

// Generic relay: forward a message to peers in the room, stamped with sender id.
function relay(client, msg, includeSelf = false) {
  const room = client.room;
  if (!room) return;
  msg.id = client.id;
  broadcast(room, msg, includeSelf ? null : client.id);
}

// ── HTTP server (health check + landing) ─────────────────────────────
const server = http.createServer((req, res) => {
  if (req.url === '/health' || req.url === '/healthz') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ ok: true, rooms: rooms.size, uptime: process.uptime() }));
  }
  res.writeHead(200, { 'Content-Type': 'text/plain' });
  res.end('Ink-Bound multiplayer server is running. Connect a WebSocket client to play.\n');
});

// ── WebSocket server ─────────────────────────────────────────────────
const wss = new WebSocketServer({ server, maxPayload: 256 * 1024 });

wss.on('connection', (ws) => {
  const client = { id: nextClientId++, ws, room: null, name: 'Player' };
  ws._inkAlive = true;
  ws.on('pong', () => { ws._inkAlive = true; });

  send(ws, { t: 'welcome', you: client.id, max: MAX_PLAYERS, min: MIN_PLAYERS });

  ws.on('message', (data) => {
    let msg;
    try { msg = JSON.parse(data.toString()); } catch (_) { return; }
    if (!msg || typeof msg.t !== 'string') return;

    switch (msg.t) {
      case 'host':  return handleHost(client, msg);
      case 'join':  return handleJoin(client, msg.code, msg.name);
      case 'quick': return handleQuick(client, msg.name);
      case 'start': return handleStart(client);
      case 'leave': return leaveRoom(client);

      // High-frequency gameplay messages -> relayed to peers.
      case 'pstate': return relay(client, msg);   // a player's transform
      case 'snap':   return relay(client, msg);   // host's enemy/wave snapshot
      case 'hit':    return relay(client, msg);   // client -> host: I hit enemy nid
      case 'ev':     return relay(client, msg);   // misc events (shots, deaths, chat)
      case 'ping':   return send(ws, { t: 'pong', ts: msg.ts });

      default: return;
    }
  });

  ws.on('close', () => leaveRoom(client));
  ws.on('error', () => { try { ws.terminate(); } catch (_) {} });
});

// Heartbeat: drop dead sockets so empty rooms clean up.
setInterval(() => {
  wss.clients.forEach((ws) => {
    if (ws._inkAlive === false) return ws.terminate();
    ws._inkAlive = false;
    try { ws.ping(); } catch (_) {}
  });
}, HEARTBEAT_MS);

server.listen(PORT, () => {
  console.log(`Ink-Bound MP server listening on :${PORT}`);
});
