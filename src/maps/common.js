// ---------------------------------------------------------------------------
// maps/common.js
//
// The authoring vocabulary for maps. Every map module imports from here and
// exports one `defineMap({...})` call, so a map is DATA — no three.js, no DOM,
// no imports from the game. That's what lets the server load the same map file
// the client renders.
//
// Deliberately dependency-free (not even shared.js). shared.js imports the map
// registry, so a map importing shared.js back would be a cycle.
// ---------------------------------------------------------------------------

/**
 * Must match PLAYER.stepHeight in shared.js.
 *
 * Duplicated rather than imported, to keep this file cycle-free. `npm run
 * validate` asserts the two agree, so the duplication can't silently rot.
 */
export const MAX_STEP_RISE = 0.35;

/**
 * Jump apex, = jumpVelocity^2 / (2 * gravity) with the values in shared.js.
 * The single number that decides what geometry is mountable. Also asserted by
 * the validator.
 */
export const JUMP_APEX = 1.8;

/**
 * One box. `y` is the BOTTOM of the box; w/h/d are full extents, not
 * half-extents. Same convention the collider builder expects.
 */
export const box = (x, y, z, w, h, d, kind = 'concrete') => ({ x, y, z, w, h, d, kind });

/** A wall running along Z at a fixed X, from z0 to z1. */
export function wallZ(x, z0, z1, { h = 3, t = 0.8, kind = 'wall' } = {}) {
  return box(x, 0, (z0 + z1) / 2, t, h, Math.abs(z1 - z0), kind);
}

/** A wall running along X at a fixed Z, from x0 to x1. */
export function wallX(z, x0, x1, { h = 3, t = 0.8, kind = 'wall' } = {}) {
  return box((x0 + x1) / 2, 0, z, Math.abs(x1 - x0), h, t, kind);
}

/**
 * A walkable staircase, generated rather than hand-typed — hand-typed stairs
 * are where a single rise creeps over `stepHeight` and quietly becomes a wall.
 *
 * Steps descend outward from a platform: the first step sits flush against the
 * platform edge at `start` and each subsequent one is `rise` lower.
 *
 * @param {'x'|'z'} axis the axis the steps march along
 * @param {number} cross centre on the other horizontal axis
 * @param {number} start edge of the platform the stairs attach to
 * @param {1|-1} dir which way they march away from it
 */
export function stairs(axis, cross, start, dir, {
  width = 6, top = 1.5, rise = 0.3, run = 0.6, kind = 'concrete',
} = {}) {
  if (rise > MAX_STEP_RISE) {
    throw new Error(`stairs(): rise ${rise} exceeds MAX_STEP_RISE ${MAX_STEP_RISE} — that's a wall, not a staircase`);
  }
  const steps = [];
  const count = Math.round(top / rise) - 1;
  for (let i = 0; i < count; i++) {
    const h = top - rise * (i + 1);
    const along = start + dir * (run / 2 + i * run);
    steps.push(axis === 'z'
      ? box(cross, 0, along, width, h, run, kind)
      : box(along, 0, cross, run, h, width, kind));
  }
  return steps;
}

/** Four copies of one box, mirrored into every quadrant. */
export function quad(x, y, z, w, h, d, kind) {
  return [
    box(x, y, z, w, h, d, kind),
    box(-x, y, z, w, h, d, kind),
    box(x, y, -z, w, h, d, kind),
    box(-x, y, -z, w, h, d, kind),
  ];
}

// ---------------------------------------------------------------------------
// Theme
//
// Lighting and colour live with the map, not in world.js. Two maps that look
// identical are two maps nobody can tell apart on the scoreboard.
// ---------------------------------------------------------------------------

const DEFAULT_THEME = {
  sky: 0x243a4e,
  fog: { near: 55, far: 135 },
  floor: 0x5b6678,
  grid: { major: 0x8fa8c0, minor: 0x6d7d90, opacity: 0.28 },
  boundary: 0x6a7688,
  hemi: { sky: 0xa9c8e0, ground: 0x4a4230, intensity: 2.0 },
  sun: { color: 0xfff2d8, intensity: 2.9, position: [28, 44, 18] },
  exposure: 1.05,
  /** Per-kind material overrides, merged over KIND_STYLE in world.js. */
  kinds: {},
};

/**
 * Normalise a map definition: fill in theme defaults, flatten the obstacle
 * list (so `...stairs()` and `...quad()` can be spread in), and derive spawn
 * yaws so you always spawn looking at the action.
 */
export function defineMap(def) {
  if (!def.id || !def.name) throw new Error('defineMap(): id and name are required');

  const arena = Object.freeze({
    size: 60, wallHeight: 8, wallThickness: 1, ...def.arena,
  });

  const t = def.theme ?? {};
  const theme = Object.freeze({
    ...DEFAULT_THEME,
    ...t,
    fog: { ...DEFAULT_THEME.fog, ...t.fog },
    grid: { ...DEFAULT_THEME.grid, ...t.grid },
    hemi: { ...DEFAULT_THEME.hemi, ...t.hemi },
    sun: { ...DEFAULT_THEME.sun, ...t.sun },
    kinds: { ...DEFAULT_THEME.kinds, ...t.kinds },
  });

  const obstacles = Object.freeze(
    (def.obstacles ?? []).flat(Infinity).map((o) => Object.freeze({ ...o })),
  );

  // Spawn yaw points at whatever the map considers its centre of gravity.
  // In three.js yaw 0 looks down -Z, so facing F from P solves to
  // atan2(Px - Fx, Pz - Fz).
  const [fx, , fz] = def.spawnFocus ?? [0, 0, 0];
  const spawns = Object.freeze((def.spawnPoints ?? []).map((p) => Object.freeze({
    pos: Object.freeze([...p]),
    yaw: Math.atan2(p[0] - fx, p[2] - fz),
  })));

  return Object.freeze({
    id: def.id,
    name: def.name,
    tagline: def.tagline ?? '',
    /** One-line description of the intended play pattern, shown in the vote UI. */
    blurb: def.blurb ?? '',
    arena,
    theme,
    obstacles,
    spawns,
  });
}
