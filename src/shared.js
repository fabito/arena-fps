// ---------------------------------------------------------------------------
// shared.js
//
// The ONLY module imported by both the browser client and the Node server.
// Keep it dependency-free (no `three`, no `ws`) so both runtimes can load it.
//
// Rule of thumb: anything both sides must agree on lives here. Spawn points,
// map layout, damage numbers, network message names, tick rates.
// ---------------------------------------------------------------------------

export const PROTOCOL_VERSION = 1;

/** How often clients push their state, and the server rebroadcasts snapshots. */
export const TICK_HZ = 20;
export const TICK_MS = 1000 / TICK_HZ;

/**
 * Remote players are rendered this far in the past. Because we always have two
 * real snapshots bracketing the render time, we can interpolate instead of
 * extrapolate — no rubber-banding. Cost: you see everyone 100ms late.
 */
export const INTERP_DELAY_MS = 100;

export const PLAYER = {
  radius: 0.4,
  height: 1.8,
  eyeHeight: 1.62,
  walkSpeed: 7.2,
  sprintMultiplier: 1.45,
  airControl: 0.35,
  // Jump apex is v^2 / (2g) = 1.81m, which is the number that actually matters:
  // it decides what you can mount. Deliberately tuned so the 1.5 platform is
  // comfortably reachable with ~0.3m to spare, while the 2.0 crates stay out of
  // reach so they read as cover and you route via the stairs instead.
  // At the old value of 9 the apex was 1.62 — only 8cm over the platform, which
  // meant mounting it needed near-perfect timing.
  jumpVelocity: 9.5,
  gravity: 25,
  // Maximum ledge you can walk over without jumping.
  //
  // Keep this SMALL. It exists so stairs and minor lips don't stop you dead,
  // not as a way to climb. Anything taller than this must be jumped onto, or
  // reached via the stairs. Raise it much past ~0.4 and walking into scenery
  // starts to feel like auto-climbing.
  stepHeight: 0.35,
  maxHealth: 100,
};

export const WEAPON = {
  name: 'Rifle',
  damage: 22, // 5 body shots to kill
  headshotMultiplier: 2,
  roundsPerMinute: 480,
  magazine: 30,
  reloadMs: 1500,
  range: 200,
  spread: 0.008, // radians of random cone
  recoilKick: 0.014,
};

export const RESPAWN_MS = 3000;

export const ARENA = {
  size: 60, // spans -30..30 on X and Z
  wallHeight: 8,
  wallThickness: 1,
};

/** Player colours, assigned round-robin by the server. */
export const COLORS = [
  '#4cc9f0', '#f72585', '#ffd60a', '#70e000',
  '#ff8500', '#b5179e', '#00f5d4', '#e63946',
];

// ---------------------------------------------------------------------------
// Map layout
//
// Data-driven so the server could later validate movement against the same
// geometry the client renders. `y` is the BOTTOM of the box; w/h/d are full
// extents (not half-extents).
// ---------------------------------------------------------------------------

const box = (x, y, z, w, h, d, kind = 'concrete') => ({ x, y, z, w, h, d, kind });

export const OBSTACLES = [
  // --- central raised platform, the contested high ground ---
  box(0, 0, 0, 14, 1.5, 14, 'platform'),

  // Stairs up to it from +Z and -Z.
  //
  // Five 0.3 rises reach the 1.5 platform, every one of them within
  // PLAYER.stepHeight so you can walk up without jumping. If you change
  // stepHeight, re-check these: a rise even slightly over the limit turns the
  // staircase into a wall.
  box(0, 0, 7.3, 6, 1.2, 0.6),
  box(0, 0, 7.9, 6, 0.9, 0.6),
  box(0, 0, 8.5, 6, 0.6, 0.6),
  box(0, 0, 9.1, 6, 0.3, 0.6),
  box(0, 0, -7.3, 6, 1.2, 0.6),
  box(0, 0, -7.9, 6, 0.9, 0.6),
  box(0, 0, -8.5, 6, 0.6, 0.6),
  box(0, 0, -9.1, 6, 0.3, 0.6),

  // --- corner pillars: sightline breakers ---
  box(-20, 0, -20, 3, 5, 3, 'pillar'),
  box(20, 0, -20, 3, 5, 3, 'pillar'),
  box(-20, 0, 20, 3, 5, 3, 'pillar'),
  box(20, 0, 20, 3, 5, 3, 'pillar'),

  // --- long cover walls flanking the middle ---
  box(-14, 0, 0, 1, 2.5, 14, 'wall'),
  box(14, 0, 0, 1, 2.5, 14, 'wall'),

  // --- crates, some stacked to make jumpable routes ---
  box(-8, 0, -18, 2, 2, 2, 'crate'),
  box(-6, 0, -18, 2, 2, 2, 'crate'),
  box(-7, 2, -18, 2, 2, 2, 'crate'),
  box(9, 0, 17, 2, 2, 2, 'crate'),
  box(11, 0, 17, 2, 2, 2, 'crate'),
  box(10, 2, 17, 2, 2, 2, 'crate'),
  box(-22, 0, 4, 2, 2, 2, 'crate'),
  box(22, 0, -4, 2, 2, 2, 'crate'),
  box(0, 0, 22, 4, 1, 4, 'crate'),
  box(0, 0, -22, 4, 1, 4, 'crate'),
];

/** Feet positions. Yaw is derived so you always spawn looking at the middle. */
const SPAWN_POINTS = [
  [-25, 0, -25], [25, 0, -25], [-25, 0, 25], [25, 0, 25],
  [0, 0, -26], [0, 0, 26], [-26, 0, 0], [26, 0, 0],
];

export const SPAWNS = SPAWN_POINTS.map((p) => ({
  pos: p,
  // In three.js, yaw 0 looks down -Z. Facing the origin from (x,z) means
  // direction (-x,-z), which solves to yaw = atan2(x, z).
  yaw: Math.atan2(p[0], p[2]),
}));

export function randomSpawn() {
  return SPAWNS[(Math.random() * SPAWNS.length) | 0];
}

// ---------------------------------------------------------------------------
// Network message types
//
// Wire format is JSON. Readable in devtools, plenty fast at 20Hz for a LAN
// deathmatch. Swap for a binary encoding only once you can measure a problem.
// ---------------------------------------------------------------------------

export const MSG = {
  // server -> client
  INIT: 'init',           // { id, tickHz, you, players }
  JOIN: 'join',           // { player }
  LEAVE: 'leave',         // { id }
  SNAPSHOT: 'snapshot',   // { t, players: [[id,x,y,z,yaw,pitch,flags], ...] }
  TRACER: 'tracer',       // { from:[x,y,z], to:[x,y,z], by }
  DAMAGED: 'damaged',     // { by, amount, headshot }
  KILL: 'kill',           // { victim, killer, headshot }
  SPAWNED: 'spawned',     // { id, pos, yaw }
  SCORES: 'scores',       // { scores: [{id,name,color,kills,deaths}] }

  // client -> server
  HELLO: 'hello',         // { name, protocol }
  STATE: 'state',         // { p:[x,y,z], y:yaw, pt:pitch, f:flags }
  SHOOT: 'shoot',         // { from:[x,y,z], to:[x,y,z] }
  HIT: 'hit',             // { target, amount, headshot }
  DIED: 'died',           // { by, headshot }
  RESPAWN: 'respawn',     // {}
};

/** Bitfield packed into snapshot `flags`. */
export const FLAG = {
  DEAD: 1 << 0,
  FIRING: 1 << 1,
  GROUNDED: 1 << 2,
};
