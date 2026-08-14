// ---------------------------------------------------------------------------
// maps/index.js
//
// The map registry. Imported by shared.js, so both the client and the server
// see exactly the same geometry — the server picks the active map and validates
// spawns against it, the client renders it.
//
// Adding a map is: write `src/maps/yours.js`, import it here, add it to
// MAP_ORDER. Nothing else in the codebase needs to know it exists.
// ---------------------------------------------------------------------------

import arena from './arena.js';
import foundry from './foundry.js';
import spire from './spire.js';
import dunes from './dunes.js';

/** @type {Record<string, ReturnType<import('./common.js').defineMap>>} */
export const MAPS = Object.freeze({
  [arena.id]: arena,
  [foundry.id]: foundry,
  [spire.id]: spire,
  [dunes.id]: dunes,
});

/** Rotation order. */
export const MAP_ORDER = Object.freeze([arena.id, foundry.id, spire.id, dunes.id]);

export const DEFAULT_MAP_ID = arena.id;

export function isMapId(id) {
  return typeof id === 'string' && Object.hasOwn(MAPS, id);
}

/**
 * Never throws and never returns undefined: an unknown id falls back to the
 * default. A client that asks for a map it doesn't have should see the wrong
 * level, not a black screen.
 */
export function getMap(id) {
  return isMapId(id) ? MAPS[id] : MAPS[DEFAULT_MAP_ID];
}

/** The next map in rotation order. */
export function nextMapId(id) {
  const i = MAP_ORDER.indexOf(id);
  return MAP_ORDER[(i + 1) % MAP_ORDER.length];
}

/**
 * Ballot for the next round: the next map in rotation first (so a server with
 * nobody voting still cycles), then others, never the current one.
 *
 * @param {string} currentId
 * @param {number} count
 */
export function voteCandidates(currentId, count = 3) {
  const rest = MAP_ORDER.filter((id) => id !== currentId && id !== nextMapId(currentId));
  // Shuffle the remainder so the ballot isn't identical every single round.
  for (let i = rest.length - 1; i > 0; i--) {
    const j = (Math.random() * (i + 1)) | 0;
    [rest[i], rest[j]] = [rest[j], rest[i]];
  }
  const ballot = [nextMapId(currentId), ...rest].filter(Boolean).slice(0, count);
  return ballot.length > 0 ? ballot : [currentId];
}

/**
 * A spawn point on `map`, preferring the one furthest from everyone alive.
 *
 * Random alone is fine on a 60m map and awful on a 44m one: with four players
 * on FOUNDRY you land in someone's crosshair often enough to notice. `avoid` is
 * a list of [x,y,z] positions to stay away from.
 *
 * @param {object} map
 * @param {number[][]} [avoid]
 */
export function pickSpawn(map, avoid = []) {
  const spawns = map.spawns;
  if (avoid.length === 0) return spawns[(Math.random() * spawns.length) | 0];

  let best = spawns[0];
  let bestScore = -Infinity;
  for (const spawn of spawns) {
    let nearest = Infinity;
    for (const p of avoid) {
      const d = Math.hypot(spawn.pos[0] - p[0], spawn.pos[2] - p[2]);
      if (d < nearest) nearest = d;
    }
    // Tiny random tie-break, so identical geometry doesn't always pick the
    // same corner.
    const score = nearest + Math.random();
    if (score > bestScore) {
      bestScore = score;
      best = spawn;
    }
  }
  return best;
}

/** Distinct spawns for a whole round start, so nobody starts inside anyone. */
export function assignSpawns(map, count) {
  const pool = [...map.spawns];
  for (let i = pool.length - 1; i > 0; i--) {
    const j = (Math.random() * (i + 1)) | 0;
    [pool[i], pool[j]] = [pool[j], pool[i]];
  }
  // More players than spawn points: wrap around rather than fail.
  return Array.from({ length: count }, (_, i) => pool[i % pool.length]);
}
