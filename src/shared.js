// ---------------------------------------------------------------------------
// shared.js
//
// The ONLY module imported by both the browser client and the Node server.
// Keep it dependency-free (no `three`, no `ws`) so both runtimes can load it.
//
// Rule of thumb: anything both sides must agree on lives here. Spawn points,
// map layout, damage numbers, network message names, tick rates.
// ---------------------------------------------------------------------------

import {
  MAX_DAMAGE_SCALE, MAX_TECHNIQUE_DAMAGE, MAX_CURSE_RANGE,
  honestDamageScale, getSorcerer as _getSorcerer,
} from './sorcerers.js';

// Bump this whenever the wire format changes; the server refuses mismatched
// clients so nobody plays half a protocol. v2 added maps, rounds and voting.
// v3 added sorcerers: cursed techniques, domains and status effects.
export const PROTOCOL_VERSION = 3;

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

// ---------------------------------------------------------------------------
// Weapons
//
// One table, used by client and server. Adding a weapon means adding an entry
// here and (optionally) a view model in weapon.js — no other file needs to know
// it exists.
//
// `kind` picks the firing path:
//   'hitscan'    - instant ray, optionally several pellets
//   'projectile' - spawns a simulated object that explodes (see PROJECTILES)
//
// `falloff` is what makes this feel grounded rather than arena-y: full damage
// out to `start`, ramping down to `min` of it by `end`, flat after that. A
// shotgun that does 99 damage across the map is not a shotgun.
// ---------------------------------------------------------------------------

const falloff = (start, end, min) => ({ start, end, min });

export const WEAPONS = {
  // A cursed tool. Hitscan with a 3.4m range is how you write melee without a
  // second code path: the ray simply can't reach anything far away.
  //
  // `melee: true` means "no ammunition anywhere" — no magazine, no reserve, no
  // reload. Every place that counts rounds checks this flag first.
  cursedtool: {
    id: 'cursedtool', name: 'CURSED TOOL', slot: 1, kind: 'hitscan',
    melee: true,
    damage: 62, pellets: 1, headshotMultiplier: 1.6,
    roundsPerMinute: 130, automatic: true,
    magazine: 0, reserve: 0, reloadMs: 0,
    range: 3.4, spread: 0.02, recoilKick: 0.03,
    switchMs: 280,
    falloff: falloff(3.4, 3.4, 1), // nothing to fall off over
    sound: { level: 0.5, body: 2400, thump: [260, 90], dur: 0.06, crack: 0.12 },
  },

  rifle: {
    id: 'rifle', name: 'RIFLE', slot: 1, kind: 'hitscan',
    damage: 22, pellets: 1, headshotMultiplier: 2,
    roundsPerMinute: 480, automatic: true,
    magazine: 30, reserve: 150, reloadMs: 1500,
    range: 200, spread: 0.008, recoilKick: 0.014,
    switchMs: 380,
    falloff: falloff(35, 75, 0.65),
    // Synth parameters, consumed by audio.js.
    sound: { level: 1.0, body: 780, thump: [190, 55], dur: 0.085, crack: 0.34 },
  },

  smg: {
    id: 'smg', name: 'SMG', slot: 2, kind: 'hitscan',
    damage: 14, pellets: 1, headshotMultiplier: 1.8,
    roundsPerMinute: 900, automatic: true,
    magazine: 35, reserve: 210, reloadMs: 1250,
    range: 120, spread: 0.019, recoilKick: 0.010,
    switchMs: 300,
    falloff: falloff(15, 42, 0.45),
    sound: { level: 0.8, body: 1050, thump: [150, 60], dur: 0.055, crack: 0.3 },
  },

  shotgun: {
    id: 'shotgun', name: 'SHOTGUN', slot: 3, kind: 'hitscan',
    // 9 pellets x 12 = 108 at point blank, so one shell kills inside ~8m and
    // becomes a nuisance past 25m.
    damage: 12, pellets: 9, headshotMultiplier: 1.4,
    roundsPerMinute: 75, automatic: false,
    magazine: 6, reserve: 36, reloadMs: 2700,
    range: 60, spread: 0.075, recoilKick: 0.055,
    switchMs: 480,
    falloff: falloff(8, 26, 0.22),
    sound: { level: 1.35, body: 480, thump: [150, 42], dur: 0.13, crack: 0.42 },
  },

  sniper: {
    id: 'sniper', name: 'SNIPER', slot: 4, kind: 'hitscan',
    // 90 body is a two-shot; 90 * 2.2 = 198 is a guaranteed headshot kill.
    damage: 90, pellets: 1, headshotMultiplier: 2.2,
    roundsPerMinute: 48, automatic: false,
    magazine: 5, reserve: 25, reloadMs: 3000,
    range: 300, spread: 0.03, recoilKick: 0.06,
    switchMs: 550,
    falloff: falloff(300, 300, 1), // no falloff: that's the point of a rifle
    // Right-click scope. Hipfire spread above is deliberately terrible.
    scope: { fov: 20, spread: 0.0004, sensitivity: 0.34, moveMultiplier: 0.45 },
    sound: { level: 1.5, body: 620, thump: [210, 48], dur: 0.16, crack: 0.5 },
  },

  rocket: {
    id: 'rocket', name: 'ROCKET', slot: 5, kind: 'projectile',
    projectile: 'rocket',
    roundsPerMinute: 50, automatic: false,
    magazine: 1, reserve: 7, reloadMs: 2300,
    recoilKick: 0.05, switchMs: 620,
    sound: { level: 1.4, body: 300, thump: [140, 40], dur: 0.22, crack: 0.3 },
  },

  grenade: {
    id: 'grenade', name: 'GRENADE', slot: 6, kind: 'projectile',
    projectile: 'grenade',
    roundsPerMinute: 70, automatic: false,
    // "magazine 1" = the one in your hand; reloadMs is pulling the next one.
    magazine: 1, reserve: 4, reloadMs: 950,
    recoilKick: 0.012, switchMs: 380,
    sound: { level: 0.35, body: 900, thump: [200, 120], dur: 0.05, crack: 0.15 },
  },
};

/**
 * Every weapon in the game, in a stable order.
 *
 * This is NOT what you spawn carrying any more — each sorcerer has its own
 * short `loadout` (see sorcerers.js) and the number keys map to that, not to
 * this list. What this order still owns is the WIRE CODE for a weapon: index
 * plus one. Two players holding "slot 1" are holding different weapons, so the
 * snapshot has to carry something global.
 */
export const WEAPON_ORDER = [
  'cursedtool', 'rifle', 'smg', 'shotgun', 'sniper', 'rocket', 'grenade',
];

/** Weapon -> small integer for the snapshot. */
export function weaponCode(id) {
  const i = WEAPON_ORDER.indexOf(id);
  return i < 0 ? 1 : i + 1;
}

/** ...and back. Unknown codes fall back to the rifle rather than throwing. */
export function weaponFromCode(code) {
  return WEAPON_ORDER[(code | 0) - 1] ?? 'rifle';
}

/** Milliseconds between shots for a weapon. */
export function shotInterval(def) {
  return 60_000 / def.roundsPerMinute;
}

/**
 * Range damage multiplier in [min, 1].
 * @param {object} def a WEAPONS entry
 * @param {number} distance metres
 */
export function falloffMultiplier(def, distance) {
  const f = def.falloff;
  if (!f || distance <= f.start) return 1;
  if (distance >= f.end) return f.min;
  const t = (distance - f.start) / (f.end - f.start);
  return 1 + (f.min - 1) * t;
}

// ---------------------------------------------------------------------------
// Projectiles
//
// Simulated on every client for visuals, but only the OWNER decides where a
// projectile detonates and who it damaged. See projectiles.js.
// ---------------------------------------------------------------------------

export const PROJECTILES = {
  /**
   * Gojo's Red. `selfMultiplier: 0` is not a balance shortcut — Infinity is the
   * in-fiction reason he can fire a repulsion blast at his own feet, and it
   * makes Red his mobility tool as well as his gun.
   */
  red: {
    speed: 52, gravity: 0, radius: 0.3, fuseMs: null,
    trail: true, glow: 0x66d9ff, scale: 1.5,
    explosion: {
      damage: 78, minDamage: 22, radius: 6.4,
      selfMultiplier: 0, knockback: 18, upBias: 0.5,
    },
  },

  /**
   * A Divine Dog. `homing` is the only genuinely new physics in this table: it
   * steers toward whoever is nearest at `turn` radians per second, which is
   * slow enough that strafing behind cover actually works.
   */
  divinedog: {
    speed: 27, gravity: 0, radius: 0.22, fuseMs: 4200,
    trail: true, glow: 0x8a76ff, scale: 1.1,
    homing: { turn: 3.4, range: 55 },
    explosion: {
      damage: 56, minDamage: 18, radius: 3.4,
      selfMultiplier: 0, knockback: 6, upBias: 0.35,
    },
  },

  /** Nobara's hairpin. Fast, flat, and a tiny blast so near-misses still bite. */
  nail: {
    speed: 62, gravity: 2, radius: 0.12, fuseMs: null,
    trail: false, glow: 0xffb703, scale: 0.8,
    explosion: {
      damage: 66, minDamage: 24, radius: 2.6,
      selfMultiplier: 0.15, knockback: 5, upBias: 0.3,
    },
  },

  rocket: {
    speed: 40, gravity: 0, radius: 0.16, fuseMs: null,
    trail: true,
    explosion: {
      damage: 105, minDamage: 20, radius: 5.5,
      selfMultiplier: 0.45, knockback: 12, upBias: 0.45,
    },
  },
  grenade: {
    speed: 19, gravity: 22, radius: 0.13, fuseMs: 2400,
    bounce: 0.4, friction: 0.68, throwLift: 2.6,
    explosion: {
      damage: 115, minDamage: 22, radius: 5.0,
      selfMultiplier: 0.55, knockback: 10, upBias: 0.5,
    },
  },
};

/**
 * Largest damage any single HIT message can legitimately carry. The server uses
 * this to reject nonsense, so it must account for the worst honest case: every
 * shotgun pellet landing as a headshot, or a point-blank explosion — and then
 * the biggest damage multiplier a sorcerer can be running.
 *
 * That last factor makes the cap loose (Todo's Black Flash alone is 2.4x). It is
 * still worth deriving rather than hardcoding: the old hardcoded 44 rejected
 * every shotgun blast as cheating, and a cap that hasn't heard of ultimates
 * would reject Maki's entirely. Tightening this means validating per shooter
 * against the sorcerer they actually picked — see validateHit() in server.js,
 * which now knows each client's character and is where that belongs.
 */
const BASE_MAX_HIT = Math.max(
  ...Object.values(WEAPONS)
    .filter((w) => w.kind === 'hitscan')
    .map((w) => w.damage * w.pellets * w.headshotMultiplier),
  ...Object.values(PROJECTILES).map((p) => p.explosion.damage),
  MAX_TECHNIQUE_DAMAGE,
);

export const MAX_HIT_DAMAGE = Math.ceil(BASE_MAX_HIT * MAX_DAMAGE_SCALE);

/**
 * The same cap, for a shooter whose character we know — which the server does.
 * Much tighter than MAX_HIT_DAMAGE: only Todo can legitimately be running 2.4x,
 * so only Todo gets to be trusted with it.
 */
export function maxHitDamageFor(sorcererId) {
  return Math.ceil(BASE_MAX_HIT * honestDamageScale(_getSorcerer(sorcererId)));
}

/**
 * Fastest legitimate fire rate across all weapons, with slack for network
 * jitter. The server rate-limits against this; hardcoding one weapon's rate
 * silently blocks anything faster.
 */
export const MIN_SHOT_INTERVAL_MS = Math.min(
  ...Object.values(WEAPONS).map(shotInterval),
) * 0.65;

/** Longest reach of any weapon, used for server-side sanity checks. */
export const MAX_WEAPON_RANGE = Math.max(
  ...Object.values(WEAPONS).map((w) => w.range ?? 0),
);

export const RESPAWN_MS = 3000;

/**
 * Furthest a cursed technique can reach, with slack. Note how large this is:
 * Nobara's Resonance is deliberately map-wide, so this check can only catch
 * absurdity, not cheating. It is here so the number is derived from the table
 * instead of guessed.
 */
export const MAX_CURSE_DISTANCE = MAX_CURSE_RANGE * 1.25;

// ---------------------------------------------------------------------------
// Match flow
//
// A round ends when someone hits the score limit or the clock runs out,
// whichever comes first. Then there's an intermission where everyone votes on
// the next map. The SERVER owns all of this — see server.js — because everyone
// must be playing the same geometry at the same time.
// ---------------------------------------------------------------------------

export const MATCH = {
  /** Kills that end a round. */
  scoreLimit: 25,
  /** Hard time limit, so an empty or stalemated round still rotates. */
  roundMs: 10 * 60_000,
  /** Voting window between rounds. */
  intermissionMs: 15_000,
  /** How many maps appear on the ballot. */
  voteOptions: 3,
};

/** Player colours, assigned round-robin by the server. */
export const COLORS = [
  '#4cc9f0', '#f72585', '#ffd60a', '#70e000',
  '#ff8500', '#b5179e', '#00f5d4', '#e63946',
];

// ---------------------------------------------------------------------------
// Maps
//
// Map geometry lives in src/maps/, one module per map, and is re-exported here
// so both runtimes keep importing a single shared module. A map is pure data:
// boxes, spawn points and a lighting theme. `world.js` turns it into meshes and
// colliders; the server only needs the spawns.
//
// There is no longer any single global OBSTACLES / ARENA — whatever you're
// doing, do it against `map.obstacles` and `map.arena` for the ACTIVE map, or
// you'll be colliding against a level nobody is playing.
// ---------------------------------------------------------------------------

export {
  MAPS, MAP_ORDER, DEFAULT_MAP_ID, isMapId, getMap, nextMapId,
  voteCandidates, pickSpawn, assignSpawns,
} from './maps/index.js';

// ---------------------------------------------------------------------------
// Sorcerers
//
// Characters and their cursed techniques live in src/sorcerers.js, re-exported
// here for the same reason maps are: one shared module, two runtimes. The
// server needs the numbers to size its damage cap and range checks; the client
// needs all of it.
// ---------------------------------------------------------------------------

export {
  SORCERERS, SORCERER_ORDER, DEFAULT_SORCERER_ID, CURSED,
  isSorcererId, getSorcerer, energyRules,
} from './sorcerers.js';

// ---------------------------------------------------------------------------
// Network message types
//
// Wire format is JSON. Readable in devtools, plenty fast at 20Hz for a LAN
// deathmatch. Swap for a binary encoding only once you can measure a problem.
// ---------------------------------------------------------------------------

export const MSG = {
  // server -> client
  INIT: 'init',           // { id, tickHz, you, players }
  AFFLICTED: 'afflicted', // { by, amount?, push?, blind?, slow?, ms?, tp? }
  JOIN: 'join',           // { player }
  LEAVE: 'leave',         // { id }
  SNAPSHOT: 'snapshot',   // { t, players: [[id,x,y,z,yaw,pitch,flags,weaponSlot], ...] }
  TRACER: 'tracer',       // { from:[x,y,z], tos:[[x,y,z],...], by, w }
  DAMAGED: 'damaged',     // { by, amount, headshot, push?:[x,y,z] }
  KILL: 'kill',           // { victim, killer, headshot }
  SPAWNED: 'spawned',     // { id, pos, yaw }
  SCORES: 'scores',       // { scores: [{id,name,color,kills,deaths}] }
  // `k` is the projectile KIND ('rocket', 'divinedog', ...). It is not called
  // `type` because `type` is the message envelope: a payload field of the same
  // name used to overwrite it, and these two messages were silently never
  // delivered. See send() in net.js.
  PROJECTILE: 'proj',     // { pid, k, o:[x,y,z], v:[x,y,z], by }
  EXPLOSION: 'boom',      // { pid, k, p:[x,y,z], by }

  // Round / map flow. The server owns the active map and the clock.
  MAP: 'map',             // { match, players: [[id,x,y,z,yaw], ...] } load + respawn
  ROUND: 'round',         // { match, winner?:{name,kills} } phase change or resync
  VOTES: 'votes',         // { tally: {mapId:count}, needed }

  // Cursed techniques. Both directions: the client says what it did, the
  // server relays it to everyone else for visuals and sound.
  TECHNIQUE: 'tech',      // { by, sorc, tech, o:[x,y,z], d:[x,y,z], to?:[x,y,z] }
  DOMAIN: 'domain',       // { by, sorc, open:boolean, p:[x,y,z] }
  SORCERER: 'sorc',       // { id, sorc } someone (re)picked a character

  // client -> server
  HELLO: 'hello',         // { name, protocol, sorc }
  VOTE: 'vote',           // { map } vote for the next map
  PING: 'ping',           // {} keepalive; the server only needs the traffic
  STATE: 'state',         // { p:[x,y,z], y:yaw, pt:pitch, f:flags, w:slot }
  SHOOT: 'shoot',         // { from:[x,y,z], tos:[[x,y,z],...], w }
  HIT: 'hit',             // { target, amount, headshot, push?:[x,y,z] }
  DIED: 'died',           // { by, headshot }
  RESPAWN: 'respawn',     // {}
  /**
   * A technique's effect on one victim, relayed to them as AFFLICTED.
   *
   * Separate from HIT because it carries status, not just damage: blindness, a
   * slow, or a Boogie Woogie teleport. Damage still lands the same way — the
   * victim owns its own health and decides when it dies.
   */
  CURSE: 'curse',         // { target, amount?, blind?, slow?, ms?, push?, swap? }
  PICK: 'pick',           // { sorc } choose a sorcerer for your next life
};

/**
 * Everything a client needs to draw the match state, sent as one blob so there
 * is no way for the map, the clock and the ballot to disagree.
 *
 * `endsIn` is a DURATION, not a timestamp, on purpose: durations need no clock
 * synchronisation between machines, and the client just adds it to its own
 * `performance.now()`.
 *
 * @typedef {Object} MatchState
 * @property {'live'|'intermission'} phase
 * @property {string} map            active map id
 * @property {number} endsIn         ms until the phase ends
 * @property {number} scoreLimit
 * @property {{id:string,name:string,tagline:string,blurb:string}[]} candidates
 * @property {Record<string, number>} tally  votes per map id
 * @property {number} needed         votes to switch map immediately
 */

/** Bitfield packed into snapshot `flags`. */
export const FLAG = {
  DEAD: 1 << 0,
  FIRING: 1 << 1,
  GROUNDED: 1 << 2,
  SCOPED: 1 << 3,
  /** Their domain is open. Drives the aura on their avatar. */
  DOMAIN: 1 << 4,
  /** Buffed by an ultimate that isn't a domain (Black Flash, Split Soul). */
  EMPOWERED: 1 << 5,
};
