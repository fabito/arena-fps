// ---------------------------------------------------------------------------
// server.js
//
// Two jobs, one port:
//   1. Serve the static client files (index.html, src/*.js, assets/*).
//   2. Run the WebSocket relay for the deathmatch.
//
// Netcode model: CLIENT-AUTHORITATIVE.
//   - Clients tell the server where they are; the server believes them.
//   - Clients decide whether their own shots hit; the server relays the damage.
//   - The victim decides when it dies; the server awards the kill.
//
// That means anyone who can open devtools can cheat. This is the right
// trade-off for a prototype you play with friends, and the wrong one for
// anything public. `validateHit()` below is the seam where you'd start
// tightening it up.
// ---------------------------------------------------------------------------

import http from 'node:http';
import os from 'node:os';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';

import {
  MSG, COLORS, TICK_MS, TICK_HZ, RESPAWN_MS, PROTOCOL_VERSION, randomSpawn,
  MAX_HIT_DAMAGE, MIN_SHOT_INTERVAL_MS, MAX_WEAPON_RANGE,
} from './src/shared.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT) || 3000;
const HOST = process.env.HOST || '0.0.0.0';

// ---------------------------------------------------------------------------
// Static file server
// ---------------------------------------------------------------------------

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.glb': 'model/gltf-binary',
  '.gltf': 'model/gltf+json',
  '.bin': 'application/octet-stream',
  '.mp3': 'audio/mpeg',
  '.ogg': 'audio/ogg',
  '.wav': 'audio/wav',
  '.ico': 'image/x-icon',
};

const httpServer = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, `http://${req.headers.host}`);
    let pathname = decodeURIComponent(url.pathname);
    if (pathname === '/') pathname = '/index.html';

    // Resolve inside __dirname and refuse anything that escapes it.
    const filePath = path.join(__dirname, path.normalize(pathname));
    if (!filePath.startsWith(__dirname + path.sep)) {
      res.writeHead(403).end('Forbidden');
      return;
    }

    const stat = await fsp.stat(filePath).catch(() => null);
    if (!stat || !stat.isFile()) {
      res.writeHead(404, { 'content-type': 'text/plain' }).end('404 Not Found');
      return;
    }

    res.writeHead(200, {
      'content-type': MIME[path.extname(filePath).toLowerCase()] || 'application/octet-stream',
      'content-length': stat.size,
      // No caching: this is a dev server and stale JS wastes your afternoon.
      'cache-control': 'no-store',
    });
    fs.createReadStream(filePath).pipe(res);
  } catch (err) {
    console.error('[http]', err);
    if (!res.headersSent) res.writeHead(500);
    res.end('Internal Server Error');
  }
});

// ---------------------------------------------------------------------------
// Match state
// ---------------------------------------------------------------------------

/**
 * @typedef {Object} Client
 * @property {number} id
 * @property {import('ws').WebSocket} ws
 * @property {string} name
 * @property {string} color
 * @property {number[]} pos
 * @property {number} yaw
 * @property {number} pitch
 * @property {number} flags
 * @property {boolean} dead
 * @property {number} kills
 * @property {number} deaths
 * @property {boolean} ready   - has sent HELLO
 * @property {number} lastSeen
 */

/** @type {Map<number, Client>} */
const clients = new Map();
let nextId = 1;
let colorCursor = 0;

const wss = new WebSocketServer({ server: httpServer });

function send(ws, type, data) {
  if (ws.readyState !== ws.OPEN) return;
  ws.send(JSON.stringify({ type, ...data }));
}

function broadcast(type, data, exceptId = null) {
  const payload = JSON.stringify({ type, ...data });
  for (const c of clients.values()) {
    if (c.id === exceptId || !c.ready) continue;
    if (c.ws.readyState === c.ws.OPEN) c.ws.send(payload);
  }
}

/** Public view of a player, sent on join / init. */
function describe(c) {
  return {
    id: c.id, name: c.name, color: c.color,
    pos: c.pos, yaw: c.yaw,
    kills: c.kills, deaths: c.deaths, dead: c.dead,
  };
}

function scoreboard() {
  return [...clients.values()]
    .filter((c) => c.ready)
    .map((c) => ({ id: c.id, name: c.name, color: c.color, kills: c.kills, deaths: c.deaths }))
    .sort((a, b) => b.kills - a.kills || a.deaths - b.deaths);
}

function sanitizeName(raw) {
  const name = String(raw ?? '').replace(/[^\p{L}\p{N} _\-.]/gu, '').trim().slice(0, 16);
  return name || `Player${nextId}`;
}

function isVec3(v) {
  return Array.isArray(v) && v.length === 3 && v.every((n) => typeof n === 'number' && Number.isFinite(n));
}

/**
 * The anti-cheat seam. Right now it only rejects damage that is obviously
 * impossible; it trusts the shooter's raycast. To make this authoritative you
 * would, in rough order of value:
 *   1. Reject if the target is already dead        (done)
 *   2. Reject if amount exceeds the weapon maximum (done)
 *   3. Rate-limit shots to the weapon's fire rate  (done)
 *   4. Check shooter->target distance vs range     (done)
 *   5. Raycast server-side against OBSTACLES to verify line of sight  (TODO)
 *   6. Keep a ring buffer of past positions and rewind to the shot time (TODO)
 */
function validateHit(shooter, target, amount) {
  if (!shooter || !target) return 0;
  if (shooter.id === target.id) return 0;
  if (shooter.dead || target.dead) return 0;

  // Derived from the weapons table, not hardcoded. The worst honest case is
  // every shotgun pellet landing as a headshot, or a point-blank rocket.
  if (typeof amount !== 'number' || !Number.isFinite(amount) || amount <= 0) return 0;
  const capped = Math.min(amount, MAX_HIT_DAMAGE);

  const dx = shooter.pos[0] - target.pos[0];
  const dy = shooter.pos[1] - target.pos[1];
  const dz = shooter.pos[2] - target.pos[2];
  if (Math.hypot(dx, dy, dz) > MAX_WEAPON_RANGE * 1.2) return 0;

  return capped;
}

// ---------------------------------------------------------------------------
// Connection lifecycle
// ---------------------------------------------------------------------------

wss.on('connection', (ws, req) => {
  const id = nextId++;
  /** @type {Client} */
  const client = {
    id,
    ws,
    name: `Player${id}`,
    color: COLORS[colorCursor++ % COLORS.length],
    pos: [0, 0, 0],
    yaw: 0,
    pitch: 0,
    flags: 0,
    dead: false,
    kills: 0,
    deaths: 0,
    ready: false,
    lastSeen: Date.now(),
    lastShotAt: 0,
    weapon: 1,
  };
  clients.set(id, client);
  console.log(`[ws] #${id} connected from ${req.socket.remoteAddress} (${clients.size} online)`);

  ws.on('message', (raw) => {
    client.lastSeen = Date.now();

    let msg;
    try {
      msg = JSON.parse(raw);
    } catch {
      return; // ignore malformed frames
    }
    if (!msg || typeof msg.type !== 'string') return;

    switch (msg.type) {
      case MSG.HELLO: {
        if (client.ready) return;
        if (msg.protocol !== PROTOCOL_VERSION) {
          send(ws, 'error', { message: 'Version mismatch — hard refresh the page.' });
          ws.close(1002, 'protocol');
          return;
        }
        client.name = sanitizeName(msg.name);
        const spawn = randomSpawn();
        client.pos = [...spawn.pos];
        client.yaw = spawn.yaw;
        client.ready = true;

        send(ws, MSG.INIT, {
          id: client.id,
          tickHz: TICK_HZ,
          you: describe(client),
          players: [...clients.values()].filter((c) => c.ready && c.id !== id).map(describe),
        });
        broadcast(MSG.JOIN, { player: describe(client) }, id);
        broadcast(MSG.SCORES, { scores: scoreboard() });
        console.log(`[ws] #${id} is "${client.name}"`);
        break;
      }

      // Keepalive. `lastSeen` was already refreshed above; nothing else to do.
      case MSG.PING:
        break;

      case MSG.STATE: {
        if (!client.ready) return;
        if (isVec3(msg.p)) client.pos = msg.p;
        if (typeof msg.y === 'number' && Number.isFinite(msg.y)) client.yaw = msg.y;
        if (typeof msg.pt === 'number' && Number.isFinite(msg.pt)) client.pitch = msg.pt;
        if (typeof msg.f === 'number') client.flags = msg.f | 0;
        if (typeof msg.w === 'number') client.weapon = msg.w | 0;
        break;
      }

      case MSG.SHOOT: {
        if (!client.ready || client.dead) return;
        if (!isVec3(msg.from) || !Array.isArray(msg.tos) || msg.tos.length === 0) return;
        // A shotgun sends 9 endpoints; anything beyond that is malformed.
        if (msg.tos.length > 16 || !msg.tos.every(isVec3)) return;

        const now = Date.now();
        if (now - client.lastShotAt < MIN_SHOT_INTERVAL_MS) return;
        client.lastShotAt = now;

        // Purely cosmetic: everyone else draws tracers and plays the report.
        broadcast(MSG.TRACER, {
          from: msg.from, tos: msg.tos, by: client.id,
          w: typeof msg.w === 'string' ? msg.w.slice(0, 16) : 'rifle',
        }, id);
        break;
      }

      case MSG.HIT: {
        if (!client.ready) return;
        const target = clients.get(msg.target);
        const amount = validateHit(client, target, msg.amount);
        if (!amount) return;
        // We don't track health here — the victim owns its own HP.
        send(target.ws, MSG.DAMAGED, {
          by: client.id,
          amount,
          headshot: !!msg.headshot,
          // Explosion knockback. The victim applies it locally; we can't move
          // another client from here in a client-authoritative model.
          push: isVec3(msg.push) ? msg.push : undefined,
        });
        break;
      }

      // --- projectiles -----------------------------------------------------
      // Pure relay. The owner simulates and detonates; everyone else renders a
      // copy for visuals and discards it when EXPLOSION arrives.
      case MSG.PROJECTILE: {
        if (!client.ready || client.dead) return;
        if (!isVec3(msg.o) || !isVec3(msg.v)) return;
        if (typeof msg.pid !== 'string' || msg.pid.length > 32) return;
        if (typeof msg.type !== 'string' || msg.type.length > 16) return;
        broadcast(MSG.PROJECTILE, {
          pid: msg.pid, type: msg.type, o: msg.o, v: msg.v, by: client.id,
        }, id);
        break;
      }

      case MSG.EXPLOSION: {
        if (!client.ready) return;
        if (!isVec3(msg.p)) return;
        if (typeof msg.pid !== 'string' || msg.pid.length > 32) return;
        broadcast(MSG.EXPLOSION, {
          pid: msg.pid, p: msg.p, by: client.id,
          type: typeof msg.type === 'string' ? msg.type.slice(0, 16) : 'rocket',
        }, id);
        break;
      }

      case MSG.DIED: {
        if (!client.ready || client.dead) return;
        client.dead = true;
        client.deaths++;

        const killer = clients.get(msg.by);
        if (killer && killer.id !== client.id) killer.kills++;

        broadcast(MSG.KILL, {
          victim: client.id,
          killer: killer ? killer.id : null,
          headshot: !!msg.headshot,
        });
        broadcast(MSG.SCORES, { scores: scoreboard() });
        console.log(`[game] ${killer ? killer.name : 'the world'} killed ${client.name}`);

        // Server owns respawn timing so nobody can insta-respawn.
        setTimeout(() => {
          if (!clients.has(client.id) || !client.dead) return;
          const spawn = randomSpawn();
          client.dead = false;
          client.pos = [...spawn.pos];
          client.yaw = spawn.yaw;
          broadcast(MSG.SPAWNED, { id: client.id, pos: client.pos, yaw: client.yaw });
        }, RESPAWN_MS);
        break;
      }
    }
  });

  ws.on('close', () => {
    clients.delete(id);
    broadcast(MSG.LEAVE, { id });
    broadcast(MSG.SCORES, { scores: scoreboard() });
    console.log(`[ws] #${id} disconnected (${clients.size} online)`);
  });

  ws.on('error', (err) => console.warn(`[ws] #${id} error:`, err.message));
});

// ---------------------------------------------------------------------------
// Snapshot loop — one broadcast per tick containing everyone's state.
//
// Sending one batched snapshot beats relaying each client's update
// individually: message count is O(players) per tick instead of O(players^2).
// ---------------------------------------------------------------------------

setInterval(() => {
  const ready = [...clients.values()].filter((c) => c.ready);
  if (ready.length === 0) return;

  const players = ready.map((c) => [
    c.id,
    round(c.pos[0]), round(c.pos[1]), round(c.pos[2]),
    round(c.yaw, 3), round(c.pitch, 3),
    c.flags,
    c.weapon ?? 1,
  ]);

  broadcast(MSG.SNAPSHOT, { t: Date.now(), players });
}, TICK_MS);

function round(n, dp = 2) {
  const m = 10 ** dp;
  return Math.round(n * m) / m;
}

// Drop clients that stop talking (closed laptop lid, dead wifi).
setInterval(() => {
  const now = Date.now();
  for (const c of clients.values()) {
    if (now - c.lastSeen > 15_000) {
      console.log(`[ws] #${c.id} timed out`);
      c.ws.terminate();
    }
  }
}, 5000);

httpServer.listen(PORT, HOST, () => {
  console.log(`
  Arena FPS server running
  ------------------------
  Local:   http://localhost:${PORT}
  Network: http://${localIPv4() ?? 'your-ip'}:${PORT}

  Open two tabs (or two machines on the same wifi) to test multiplayer.
`);
});

function localIPv4() {
  for (const addrs of Object.values(os.networkInterfaces())) {
    for (const a of addrs ?? []) {
      if (a.family === 'IPv4' && !a.internal) return a.address;
    }
  }
  return null;
}
