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
  MSG, COLORS, TICK_MS, TICK_HZ, RESPAWN_MS, PROTOCOL_VERSION, MATCH,
  MAX_HIT_DAMAGE, MIN_SHOT_INTERVAL_MS, MAX_WEAPON_RANGE, MAX_CURSE_DISTANCE,
  maxHitDamageFor, weaponCode,
  MAP_ORDER, DEFAULT_MAP_ID, isMapId, getMap,
  voteCandidates, pickSpawn, assignSpawns,
  SORCERER_ORDER, DEFAULT_SORCERER_ID, isSorcererId, getSorcerer, CURSED,
} from './src/shared.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT) || 3000;
const HOST = process.env.HOST || '0.0.0.0';

/**
 * Match tuning, overridable per server without editing code:
 *   MAP=spire SCORE_LIMIT=15 ROUND_MINUTES=5 npm start
 *
 * INTERMISSION_SECONDS mostly exists so the rotation can be exercised in
 * seconds instead of minutes when testing.
 */
const RULES = {
  scoreLimit: positive(process.env.SCORE_LIMIT) ?? MATCH.scoreLimit,
  roundMs: (positive(process.env.ROUND_MINUTES) ?? MATCH.roundMs / 60_000) * 60_000,
  intermissionMs: (positive(process.env.INTERMISSION_SECONDS) ?? MATCH.intermissionMs / 1000) * 1000,
  voteOptions: MATCH.voteOptions,
};

function positive(raw) {
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : undefined;
}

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
 * @property {string} sorc    - sorcerer id (see src/sorcerers.js)
 * @property {boolean} ready   - has sent HELLO
 * @property {number} lastSeen
 */

/** @type {Map<number, Client>} */
const clients = new Map();
let nextId = 1;
let colorCursor = 0;

// ---------------------------------------------------------------------------
// Round and map state
//
// The server owns the active map, the clock and the ballot. It has to: everyone
// must be standing on the same geometry at the same moment, and a client that
// picked its own map would be shooting at people who aren't where it thinks.
//
// Two ways the map changes:
//   1. A round ends (score limit or clock) -> intermission -> the vote winner,
//      or the next map in rotation if nobody voted.
//   2. Rock the vote: mid-round, if a MAJORITY of connected players vote for
//      the same map, it switches immediately.
// ---------------------------------------------------------------------------

let activeMapId = isMapId(process.env.MAP) ? process.env.MAP : DEFAULT_MAP_ID;
/** @type {'live'|'intermission'} */
let phase = 'live';
let phaseEndsAt = Date.now() + RULES.roundMs;
let candidates = voteCandidates(activeMapId, RULES.voteOptions);
/** @type {Map<number, string>} clientId -> map id */
const votes = new Map();
/**
 * Incremented on every round start. Pending respawn timers capture it, so a
 * timer from the previous map can tell that its round is gone and do nothing.
 */
let roundSerial = 0;

const activeMap = () => getMap(activeMapId);

/** Players whose vote counts, and who a spawn should avoid. */
function readyClients() {
  return [...clients.values()].filter((c) => c.ready);
}

/** Majority of everyone connected. With one player that's one vote — useful. */
function votesNeeded() {
  return Math.floor(readyClients().length / 2) + 1;
}

function tallyVotes() {
  const tally = {};
  for (const id of candidates) tally[id] = 0;
  for (const mapId of votes.values()) {
    if (mapId in tally) tally[mapId]++;
  }
  return tally;
}

/**
 * Everything the client needs to render the match state, as one blob. Sent
 * whole rather than as separate fields so the map, the clock and the ballot can
 * never disagree on a client.
 *
 * `endsIn` is a duration, not a timestamp: no clock sync required.
 */
function matchState() {
  return {
    phase,
    map: activeMapId,
    endsIn: Math.max(0, phaseEndsAt - Date.now()),
    scoreLimit: RULES.scoreLimit,
    candidates: candidates.map((id) => {
      const m = getMap(id);
      return { id: m.id, name: m.name, tagline: m.tagline, blurb: m.blurb };
    }),
    tally: tallyVotes(),
    needed: votesNeeded(),
  };
}

function broadcastVotes() {
  broadcast(MSG.VOTES, { tally: tallyVotes(), needed: votesNeeded() });
}

/** Feet positions of everyone still alive — used to spawn away from trouble. */
function livingPositions(exceptId = null) {
  return readyClients()
    .filter((c) => !c.dead && c.id !== exceptId)
    .map((c) => c.pos);
}

/**
 * Load a map and start a fresh round: scores reset, everyone alive, everyone
 * placed on a distinct spawn.
 */
function startRound(mapId) {
  roundSerial++;
  activeMapId = isMapId(mapId) ? mapId : DEFAULT_MAP_ID;
  phase = 'live';
  phaseEndsAt = Date.now() + RULES.roundMs;
  votes.clear();
  candidates = voteCandidates(activeMapId, RULES.voteOptions);

  const players = readyClients();
  const spawns = assignSpawns(activeMap(), players.length);
  players.forEach((c, i) => {
    c.pos = [...spawns[i].pos];
    c.yaw = spawns[i].yaw;
    c.dead = false;
    c.kills = 0;
    c.deaths = 0;
    c.flags = 0;
    // A new round is a spawn, so a queued character change lands here too.
    applyPendingSorcerer(c);
  });

  broadcast(MSG.MAP, {
    match: matchState(),
    players: players.map((c) => [c.id, c.pos[0], c.pos[1], c.pos[2], round(c.yaw, 3)]),
  });
  broadcast(MSG.SCORES, { scores: scoreboard() });
  console.log(`[game] round start on ${activeMap().name} (${players.length} playing)`);
}

/** End the round and open the ballot. */
function endRound(reason) {
  if (phase !== 'live') return;
  phase = 'intermission';
  phaseEndsAt = Date.now() + RULES.intermissionMs;
  votes.clear();

  const top = scoreboard()[0];
  const winner = top && top.kills > 0 ? { name: top.name, kills: top.kills } : null;
  broadcast(MSG.ROUND, { match: matchState(), winner });
  console.log(`[game] round over (${reason}) — winner: ${winner?.name ?? 'nobody'}`);
}

/** Plurality wins; ties and an empty ballot fall back to rotation order. */
function resolveVote() {
  const tally = tallyVotes();
  let best = null;
  let bestCount = 0;
  for (const id of candidates) {
    if (tally[id] > bestCount) {
      bestCount = tally[id];
      best = id;
    }
  }
  // candidates[0] is the next map in rotation, which is exactly the right
  // default when nobody could be bothered.
  return best ?? candidates[0] ?? activeMapId;
}

const wss = new WebSocketServer({ server: httpServer });

// `type` is spread LAST in both of these, so a payload field of the same name
// can never replace the message type. See the long note on send() in net.js:
// getting this order wrong is what stopped rockets and grenades from ever being
// relayed to other clients.
function send(ws, type, data) {
  if (ws.readyState !== ws.OPEN) return;
  ws.send(JSON.stringify({ ...data, type }));
}

function broadcast(type, data, exceptId = null) {
  const payload = JSON.stringify({ ...data, type });
  for (const c of clients.values()) {
    if (c.id === exceptId || !c.ready) continue;
    if (c.ws.readyState === c.ws.OPEN) c.ws.send(payload);
  }
}

/**
 * Public view of a player, sent on join / init.
 *
 * `sorc` rides here and on the SORCERER message rather than in the 20Hz
 * snapshot: it changes at most once per life, and as a string it would cost more
 * than everything else in a snapshot row put together.
 */
function describe(c) {
  return {
    id: c.id, name: c.name, color: c.color, sorc: c.sorc,
    pos: c.pos, yaw: c.yaw,
    kills: c.kills, deaths: c.deaths, dead: c.dead,
  };
}

function scoreboard() {
  return [...clients.values()]
    .filter((c) => c.ready)
    .map((c) => ({
      id: c.id, name: c.name, color: c.color, sorc: c.sorc,
      kills: c.kills, deaths: c.deaths,
    }))
    .sort((a, b) => b.kills - a.kills || a.deaths - b.deaths);
}

/**
 * Apply a queued character choice. Called at the only moment a change is legal:
 * the instant the player spawns.
 *
 * Broadcasting from here rather than from the PICK handler is what keeps the
 * server's view and the client's view in step — both change the character at
 * spawn, so they cannot disagree about who is playing whom.
 *
 * @returns {boolean} whether anything changed
 */
function applyPendingSorcerer(client) {
  const next = client.nextSorc;
  client.nextSorc = null;
  if (!next || next === client.sorc) return false;
  client.sorc = next;
  broadcast(MSG.SORCERER, { id: client.id, sorc: client.sorc });
  return true;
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
 *
 * @param {number} [reach] furthest this kind of damage may travel. Techniques
 *   pass a bigger number than bullets: Resonance is map-wide by design.
 */
function validateHit(shooter, target, amount, reach = MAX_WEAPON_RANGE * 1.2) {
  if (!shooter || !target) return 0;
  if (shooter.id === target.id) return 0;
  if (shooter.dead || target.dead) return 0;

  // Derived from the tables, not hardcoded — and narrowed to the character this
  // client actually picked. The worst honest case is every shotgun pellet landing
  // as a headshot, or a point-blank rocket, times that sorcerer's own damage
  // multiplier. So a Gojo claiming Todo's Black Flash numbers gets clamped, and
  // Todo doesn't.
  if (typeof amount !== 'number' || !Number.isFinite(amount) || amount <= 0) return 0;
  const capped = Math.min(amount, maxHitDamageFor(shooter.sorc), MAX_HIT_DAMAGE);

  const dx = shooter.pos[0] - target.pos[0];
  const dy = shooter.pos[1] - target.pos[1];
  const dz = shooter.pos[2] - target.pos[2];
  if (Math.hypot(dx, dy, dz) > reach) return 0;

  return capped;
}

// ---------------------------------------------------------------------------
// Cursed techniques
//
// Relayed, not simulated — same as everything else here. So the job is bounding
// what a message can DO rather than proving it happened:
//
//   - status durations are capped at CURSED.maxAfflictMs. Without that, one
//     modified client could send `blind: 1, ms: 999999` and simply switch
//     somebody off for the rest of the round.
//   - a swap carries NO coordinates. We substitute the position we last saw the
//     caster in, so the message cannot become a teleport-anyone-anywhere
//     primitive — which would be a far worse cheat than the ones this model
//     already accepts.
//   - the channel is rate-limited, because a domain legitimately emits several
//     of these per second and abuse looks like hundreds.
// ---------------------------------------------------------------------------

const CURSE_BUDGET = { perSecond: 60, burst: 90 };

/**
 * Token bucket. It tolerates the burst a domain tick produces — one message per
 * victim, all in the same millisecond — without tolerating a sustained flood.
 */
function allowCurse(client, now) {
  const elapsed = (now - (client.curseStampedAt || now)) / 1000;
  client.curseStampedAt = now;
  client.curseTokens = Math.min(
    CURSE_BUDGET.burst,
    (client.curseTokens ?? CURSE_BUDGET.burst) + elapsed * CURSE_BUDGET.perSecond,
  );
  if (client.curseTokens < 1) return false;
  client.curseTokens -= 1;
  return true;
}

/** A status effect, clamped into the ranges sorcerers.js says are possible. */
function sanitizeAfflict(msg) {
  const out = {};
  const ms = Number(msg.ms);
  if (Number.isFinite(ms) && ms > 0) {
    out.ms = Math.min(ms, CURSED.maxAfflictMs);
    const blind = Number(msg.blind);
    const slow = Number(msg.slow);
    if (Number.isFinite(blind) && blind > 0) out.blind = Math.min(blind, 1);
    if (Number.isFinite(slow) && slow > 0) out.slow = Math.min(slow, 1);
    out.tone = msg.tone === 'shadow' ? 'shadow' : 'void';
  }
  return out;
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
    sorc: DEFAULT_SORCERER_ID,
    pos: [0, 0, 0],
    yaw: 0,
    pitch: 0,
    flags: 0,
    dead: false,
    kills: 0,
    deaths: 0,
    ready: false,
    /** A queued character change, applied the next time they spawn. */
    nextSorc: null,
    lastSeen: Date.now(),
    lastShotAt: 0,
    weapon: weaponCode('rifle'),
    curseTokens: CURSE_BUDGET.burst,
    curseStampedAt: Date.now(),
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
        // An unknown sorcerer id falls back to the default rather than being
        // rejected: a client from a build with a seventh character should get
        // the wrong one, not be refused the game.
        client.sorc = isSorcererId(msg.sorc) ? msg.sorc : DEFAULT_SORCERER_ID;
        const spawn = pickSpawn(activeMap(), livingPositions(client.id));
        client.pos = [...spawn.pos];
        client.yaw = spawn.yaw;
        client.ready = true;

        send(ws, MSG.INIT, {
          id: client.id,
          tickHz: TICK_HZ,
          // The joiner may have to build a different map than it booted with.
          match: matchState(),
          you: describe(client),
          players: [...clients.values()].filter((c) => c.ready && c.id !== id).map(describe),
        });
        broadcast(MSG.JOIN, { player: describe(client) }, id);
        broadcast(MSG.SCORES, { scores: scoreboard() });
        // A join changes the majority threshold, so everyone's ballot is stale.
        broadcastVotes();
        console.log(
          `[ws] #${id} is "${client.name}" as ${getSorcerer(client.sorc).name} on ${activeMap().name}`,
        );
        break;
      }

      /**
       * A character choice for their next life. QUEUED, not applied.
       *
       * The rule being enforced is "a change takes effect when you spawn", and
       * the server is the only thing that knows when that is — so it holds the
       * choice and applies it itself, in `applyPendingSorcerer()` below.
       *
       * This used to apply immediately and reject anything from a client that
       * wasn't currently dead, which looked equivalent and was not: the client
       * sends its pick from the SPAWNED handler, and the server sets
       * `dead = false` *before* broadcasting SPAWNED. So the pick always arrived
       * a moment too late and was silently thrown away. The client changed
       * character and the server didn't, which meant everyone else drew the wrong
       * sorcerer and — worse — validateHit() sized its damage cap against the
       * wrong one, quietly clamping a legitimate 248 Nobara headshot to Gojo's
       * 199. Queueing removes the race instead of trying to win it.
       */
      case MSG.PICK: {
        if (!client.ready) return;
        if (!isSorcererId(msg.sorc)) return;
        client.nextSorc = msg.sorc;
        break;
      }

      // Keepalive. `lastSeen` was already refreshed above; nothing else to do.
      case MSG.PING:
        break;

      case MSG.VOTE: {
        if (!client.ready) return;
        // Only candidates on the current ballot, so a client can't vote a map
        // into existence or spam-switch to one nobody was offered.
        if (!candidates.includes(msg.map)) return;
        if (votes.get(client.id) === msg.map) return; // idempotent
        votes.set(client.id, msg.map);
        broadcastVotes();

        // Rock the vote: a mid-round majority switches map immediately.
        if (phase === 'live') {
          const tally = tallyVotes();
          const needed = votesNeeded();
          for (const id of candidates) {
            if (tally[id] >= needed) {
              console.log(`[game] rock the vote passed: ${getMap(id).name}`);
              startRound(id);
              return;
            }
          }
        }
        break;
      }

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

      /**
       * One victim of a cursed technique: damage, a status effect, a swap, or
       * any combination. The victim applies all of it to itself.
       */
      case MSG.CURSE: {
        if (!client.ready || client.dead) return;
        const target = clients.get(msg.target);
        if (!target || !target.ready || target.dead) return;
        if (!allowCurse(client, Date.now())) return;

        const out = { by: client.id, ...sanitizeAfflict(msg) };

        if (msg.amount !== undefined) {
          // MAX_CURSE_DISTANCE, not weapon range: a domain reaches much further
          // than a bullet, and Resonance reaches across the whole map.
          const amount = validateHit(client, target, msg.amount, MAX_CURSE_DISTANCE);
          if (amount) out.amount = amount;
        }
        if (isVec3(msg.push)) out.push = msg.push;

        // Boogie Woogie. THE CASTER'S POSITION COMES FROM US, not from them.
        if (msg.swap === true) {
          const gap = Math.hypot(
            client.pos[0] - target.pos[0],
            client.pos[1] - target.pos[1],
            client.pos[2] - target.pos[2],
          );
          if (gap <= MAX_CURSE_DISTANCE) out.tp = client.pos;
        }

        // Nothing survived validation: don't spend a frame on an empty message.
        if (out.amount === undefined && out.tp === undefined && out.ms === undefined) return;

        send(target.ws, MSG.AFFLICTED, out);
        break;
      }

      // Cosmetic relay for an instant technique — the slash everyone else sees.
      case MSG.TECHNIQUE: {
        if (!client.ready || client.dead) return;
        if (!isVec3(msg.o) || !isVec3(msg.d)) return;
        if (!allowCurse(client, Date.now())) return;
        broadcast(MSG.TECHNIQUE, {
          by: client.id,
          sorc: isSorcererId(msg.sorc) ? msg.sorc : client.sorc,
          tech: typeof msg.tech === 'string' ? msg.tech.slice(0, 16) : 'cleave',
          o: msg.o, d: msg.d,
          // Optional second endpoint (a swap's destination). Cosmetic only — the
          // authoritative swap position is the one we substitute into MSG.CURSE.
          to: isVec3(msg.to) ? msg.to : undefined,
        }, id);
        break;
      }

      // A domain opening or closing. Everyone needs this: the dome is drawn on
      // every client, and the announcement is half the point of a domain.
      case MSG.DOMAIN: {
        if (!client.ready) return;
        const open = msg.open === true;
        if (open && !isVec3(msg.p)) return;
        broadcast(MSG.DOMAIN, {
          by: client.id,
          sorc: isSorcererId(msg.sorc) ? msg.sorc : client.sorc,
          open,
          p: open ? msg.p : undefined,
        }, id);
        if (open) {
          console.log(`[game] ${client.name} opened ${getSorcerer(client.sorc).domain.name}`);
        }
        break;
      }

      // --- projectiles -----------------------------------------------------
      // Pure relay. The owner simulates and detonates; everyone else renders a
      // copy for visuals and discards it when EXPLOSION arrives.
      case MSG.PROJECTILE: {
        if (!client.ready || client.dead) return;
        if (!isVec3(msg.o) || !isVec3(msg.v)) return;
        if (typeof msg.pid !== 'string' || msg.pid.length > 32) return;
        // `k`, the projectile kind. It used to be called `type`, which collided
        // with the message envelope and meant this case never matched at all.
        if (typeof msg.k !== 'string' || msg.k.length > 16) return;
        broadcast(MSG.PROJECTILE, {
          pid: msg.pid, k: msg.k, o: msg.o, v: msg.v, by: client.id,
        }, id);
        break;
      }

      case MSG.EXPLOSION: {
        if (!client.ready) return;
        if (!isVec3(msg.p)) return;
        if (typeof msg.pid !== 'string' || msg.pid.length > 32) return;
        broadcast(MSG.EXPLOSION, {
          pid: msg.pid, p: msg.p, by: client.id,
          k: typeof msg.k === 'string' ? msg.k.slice(0, 16) : 'rocket',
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
        //
        // The round it belongs to is captured, because a map change during
        // these 3 seconds already respawned everyone somewhere else and this
        // timer must not drag them back onto the old map's spawn point.
        const roundAtDeath = roundSerial;
        setTimeout(() => {
          if (!clients.has(client.id) || !client.dead) return;
          if (roundSerial !== roundAtDeath) return;
          const spawn = pickSpawn(activeMap(), livingPositions(client.id));
          client.dead = false;
          client.pos = [...spawn.pos];
          client.yaw = spawn.yaw;
          // Before SPAWNED, so nobody draws the reappearing avatar as the
          // character it just stopped being.
          if (applyPendingSorcerer(client)) {
            broadcast(MSG.SCORES, { scores: scoreboard() });
          }
          broadcast(MSG.SPAWNED, { id: client.id, pos: client.pos, yaw: client.yaw });
        }, RESPAWN_MS);

        if (killer && killer.kills >= RULES.scoreLimit) endRound('score limit');
        break;
      }
    }
  });

  ws.on('close', () => {
    clients.delete(id);
    votes.delete(id);
    broadcast(MSG.LEAVE, { id });
    broadcast(MSG.SCORES, { scores: scoreboard() });
    // Someone leaving lowers the majority threshold, which can be enough to
    // pass a vote that was one short.
    if (clients.size > 0) {
      broadcastVotes();
      if (phase === 'live') {
        const tally = tallyVotes();
        const needed = votesNeeded();
        for (const mapId of candidates) {
          if (tally[mapId] >= needed) {
            startRound(mapId);
            break;
          }
        }
      }
    }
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

// ---------------------------------------------------------------------------
// Match clock
//
// 1Hz is plenty: the client counts down locally from the `endsIn` duration it
// was given and only needs the server to tell it when a phase actually flips.
// ---------------------------------------------------------------------------

let lastResyncAt = Date.now();

setInterval(() => {
  const now = Date.now();

  // An empty server shouldn't burn through the rotation while nobody watches;
  // it also shouldn't sit on a finished round forever, so the clock is simply
  // frozen while there is nobody to play it.
  if (readyClients().length === 0) {
    phaseEndsAt = now + (phase === 'live' ? RULES.roundMs : RULES.intermissionMs);
    return;
  }

  if (now >= phaseEndsAt) {
    if (phase === 'live') endRound('time limit');
    else startRound(resolveVote());
    lastResyncAt = now;
    return;
  }

  // Periodic resync. Cheap insurance against a client whose tab was suspended
  // (its performance.now() kept running while its countdown didn't).
  if (now - lastResyncAt > 30_000) {
    lastResyncAt = now;
    broadcast(MSG.ROUND, { match: matchState() });
  }
}, 1000);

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

  Map:     ${activeMap().name}  (${MAP_ORDER.length} in rotation: ${MAP_ORDER.join(', ')})
  Cast:    ${SORCERER_ORDER.map((s) => getSorcerer(s).name).join(', ')}
  Rules:   first to ${RULES.scoreLimit} kills, or ${Math.round(RULES.roundMs / 60_000)} min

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
