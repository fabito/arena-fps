// ---------------------------------------------------------------------------
// tools/validate-maps.js   —   node tools/validate-maps.js   (npm run validate)
//
// Map data is pure JS with no three.js in it, which makes it the one part of
// this codebase that is trivially testable outside a browser. These checks are
// the ones that catch real, shipped bugs:
//
//   * a spawn point inside an obstacle (you spawn stuck, and shooting your way
//     out is not an option)
//   * geometry outside the boundary walls (visible from inside, unreachable)
//   * a staircase with one rise over PLAYER.stepHeight (a staircase that is
//     silently a wall)
//   * a platform you can see but not reach, and never could
//   * the duplicated constants in maps/common.js drifting from shared.js
//
// Exit code is nonzero on any error, so it works as a pre-commit / CI gate.
// ---------------------------------------------------------------------------

import { MAPS, MAP_ORDER, PLAYER, COLORS } from '../src/shared.js';
import { MAX_STEP_RISE, JUMP_APEX } from '../src/maps/common.js';

const errors = [];
const warnings = [];

const err = (map, msg) => errors.push(`${map}: ${msg}`);
const warn = (map, msg) => warnings.push(`${map}: ${msg}`);

// ---------------------------------------------------------------------------
// The constants maps/common.js duplicates to stay cycle-free.
// ---------------------------------------------------------------------------

if (MAX_STEP_RISE !== PLAYER.stepHeight) {
  errors.push(`maps/common.js MAX_STEP_RISE (${MAX_STEP_RISE}) != PLAYER.stepHeight (${PLAYER.stepHeight})`);
}

const apex = PLAYER.jumpVelocity ** 2 / (2 * PLAYER.gravity);
if (Math.abs(apex - JUMP_APEX) > 0.05) {
  errors.push(`maps/common.js JUMP_APEX (${JUMP_APEX}) != actual apex v^2/2g (${apex.toFixed(2)}) — every map's mountability just changed`);
}

// ---------------------------------------------------------------------------
// Geometry helpers. `y` is the bottom of a box; w/h/d are full extents.
// ---------------------------------------------------------------------------

const aabb = (o) => ({
  minX: o.x - o.w / 2, maxX: o.x + o.w / 2,
  minY: o.y, maxY: o.y + o.h,
  minZ: o.z - o.d / 2, maxZ: o.z + o.d / 2,
});

/**
 * True interpenetration, not touching — the same rule player.js uses, because
 * flush contact is legitimate map construction (stacked crates, a bridge
 * meeting a tower) and must not be reported as an overlap.
 */
const EPS = 1e-3;
function intersects(a, b) {
  return a.minX < b.maxX - EPS && a.maxX > b.minX + EPS
      && a.minY < b.maxY - EPS && a.maxY > b.minY + EPS
      && a.minZ < b.maxZ - EPS && a.maxZ > b.minZ + EPS;
}

/** The player's own box, feet-anchored, exactly as player.js builds it. */
function playerBox([x, y, z], pad = 0) {
  const r = PLAYER.radius + pad;
  return {
    minX: x - r, maxX: x + r,
    minY: y, maxY: y + PLAYER.height,
    minZ: z - r, maxZ: z + r,
  };
}

// ---------------------------------------------------------------------------

for (const id of MAP_ORDER) {
  const map = MAPS[id];
  if (!map) {
    errors.push(`MAP_ORDER lists "${id}" but MAPS has no such map`);
    continue;
  }
  if (map.id !== id) err(id, `map.id is "${map.id}" but it's registered as "${id}"`);

  const half = map.arena.size / 2;
  const boxes = map.obstacles.map(aabb);

  // --- obstacles inside the arena ------------------------------------------
  map.obstacles.forEach((o, i) => {
    const b = boxes[i];
    if (b.minX < -half - EPS || b.maxX > half + EPS || b.minZ < -half - EPS || b.maxZ > half + EPS) {
      err(id, `obstacle #${i} (${o.kind} at ${o.x},${o.z}) pokes outside the ${map.arena.size}m arena`);
    }
    if (o.w <= 0 || o.h <= 0 || o.d <= 0) err(id, `obstacle #${i} has a non-positive extent`);
    if (b.minY < -EPS) err(id, `obstacle #${i} starts below the floor (y=${o.y})`);
    if (b.maxY > map.arena.wallHeight + EPS) {
      warn(id, `obstacle #${i} (${o.kind}) is ${b.maxY}m tall, above the ${map.arena.wallHeight}m boundary wall — you can see over the edge of the world from it`);
    }
  });

  // --- spawns --------------------------------------------------------------
  if (map.spawns.length < COLORS.length) {
    warn(id, `${map.spawns.length} spawns for up to ${COLORS.length} players — some rounds will double up`);
  }

  map.spawns.forEach((spawn, i) => {
    const [x, y, z] = spawn.pos;
    if (Math.abs(x) + PLAYER.radius > half || Math.abs(z) + PLAYER.radius > half) {
      err(id, `spawn #${i} at (${x},${z}) is inside or outside the boundary wall`);
    }
    if (y !== 0) warn(id, `spawn #${i} has y=${y}; spawns are normally on the floor`);

    // Stuck: the player's own box interpenetrating geometry.
    const body = playerBox(spawn.pos);
    map.obstacles.forEach((o, j) => {
      if (intersects(body, boxes[j])) {
        err(id, `spawn #${i} at (${x},${z}) is INSIDE obstacle #${j} (${o.kind} at ${o.x},${o.z}) — you'd spawn stuck`);
      }
    });

    // Cramped: legal, but you materialise with your nose against a wall.
    const roomy = playerBox(spawn.pos, 0.6);
    const crowding = map.obstacles.filter((_, j) => intersects(roomy, boxes[j])).length;
    if (crowding > 0) warn(id, `spawn #${i} at (${x},${z}) has ${crowding} obstacle(s) within 0.6m`);

    // Two spawns close enough to see each other's muzzle flash on frame one.
    map.spawns.slice(i + 1).forEach((other, k) => {
      const d = Math.hypot(other.pos[0] - x, other.pos[2] - z);
      if (d < 6) warn(id, `spawns #${i} and #${i + 1 + k} are ${d.toFixed(1)}m apart`);
    });
  });

  // --- reachability --------------------------------------------------------
  // Only checked for the kinds that are MEANT to be walked on. An unreachable
  // pillar, crate stack or boulder is not a bug — it's cover, and every map here
  // has some on purpose. An unreachable platform or catwalk always is a bug.
  //
  // A surface is reachable if some neighbouring surface (or the floor) is within
  // one jump below it. This is not a pathfinder and cannot prove a route exists;
  // it catches the specific mistake of building a platform whose nearest
  // neighbour is more than one jump down.
  const WALKABLE_KINDS = new Set(['platform', 'metal']);
  const tops = map.obstacles.map((o, i) => ({ i, o, b: boxes[i], top: boxes[i].maxY }));

  for (const t of tops) {
    if (!WALKABLE_KINDS.has(t.o.kind)) continue;
    if (t.top <= JUMP_APEX) continue; // reachable straight off the floor

    const supported = tops.some((s) => {
      if (s.i === t.i) return false;
      // Horizontal overlap, or adjacency within a stride — you can jump a gap.
      const nearX = s.b.minX - 1.2 < t.b.maxX && s.b.maxX + 1.2 > t.b.minX;
      const nearZ = s.b.minZ - 1.2 < t.b.maxZ && s.b.maxZ + 1.2 > t.b.minZ;
      if (!nearX || !nearZ) return false;
      const rise = t.top - s.top;
      // rise >= 0 rather than > 0: a flush same-height neighbour (a bridge
      // meeting a tower) is how you walk onto it, not an obstacle.
      return rise >= -EPS && rise <= JUMP_APEX;
    });

    if (!supported) {
      warn(id, `obstacle #${t.i} (${t.o.kind}) has a walkable top at ${t.top}m with nothing within one ${JUMP_APEX}m jump of it — unreachable, so it reads as decoration`);
    }
  }

  // --- headroom ------------------------------------------------------------
  // Is there anything hanging low enough over a surface that a 1.8m player
  // can't stand on it? This catches the mistake no other check can see: every
  // box is individually fine, it's the vertical gap between two of them that
  // isn't. A bridge slab 2.7m above its own staircase leaves 0.9m of headroom,
  // which turns the staircase into a wall at the fourth step.
  //
  // Done by SAMPLING the surface rather than comparing box overlaps, because a
  // staircase is a run of 0.6m-deep boxes: no single step overlaps the slab
  // above it by enough to look significant, while the run as a whole is
  // completely blocked. Ask "can you stand at this point", not "do these two
  // boxes overlap a lot".
  for (const t of tops) {
    if (t.top >= map.arena.wallHeight) continue;

    // Cap the sample count: resolution matters less than not being O(huge).
    const stepX = Math.max(0.3, (t.b.maxX - t.b.minX) / 12);
    const stepZ = Math.max(0.3, (t.b.maxZ - t.b.minZ) / 12);
    let standable = 0;
    let blocked = 0;
    let worst = Infinity;

    for (let x = t.b.minX + stepX / 2; x < t.b.maxX; x += stepX) {
      for (let z = t.b.minZ + stepZ / 2; z < t.b.maxZ; z += stepZ) {
        const over = (b) => b.minX < x && b.maxX > x && b.minZ < z && b.maxZ > z;

        // Solid at this point? Then it was never a standing surface — that's a
        // stacked tier or a crate sitting on a platform, not an overhang.
        if (tops.some((s) => s.i !== t.i && over(s.b)
          && s.b.minY <= t.top + 0.05 && s.b.maxY > t.top + 0.05)) continue;

        let ceiling = Infinity;
        for (const s of tops) {
          if (s.i === t.i || !over(s.b)) continue;
          if (s.b.minY > t.top + 0.05 && s.b.minY < ceiling) ceiling = s.b.minY;
        }
        if (ceiling - t.top < PLAYER.height) {
          blocked++;
          worst = Math.min(worst, ceiling - t.top);
        } else {
          standable++;
        }
      }
    }

    // A small overhang over part of a wide platform is cover, not a bug. Most
    // of the surface being unusable is a bug.
    const total = blocked + standable;
    if (total > 0 && blocked / total > 0.4) {
      warn(id, `obstacle #${t.i} (${t.o.kind}, top ${t.top}m) has only ${worst.toFixed(2)}m of headroom over ${Math.round((blocked / total) * 100)}% of its surface — a ${PLAYER.height}m player does not fit`);
    }
  }

  // --- staircases ----------------------------------------------------------
  // Any two boxes that touch horizontally and differ in top height by more than
  // stepHeight but less than a jump are a "step" you have to jump: fine for a
  // ledge, wrong in the middle of a staircase. Report the ones that look like a
  // stair run (same width, sequential) — cheap heuristic: identical footprint
  // depth and adjacent centres.
  for (let a = 0; a < map.obstacles.length; a++) {
    for (let b = a + 1; b < map.obstacles.length; b++) {
      const A = map.obstacles[a];
      const B = map.obstacles[b];
      const sameRun = (A.w === B.w && A.d === B.d && A.kind === B.kind)
        && (Math.abs(A.x - B.x) < EPS ? Math.abs(A.z - B.z) - A.d < EPS : Math.abs(A.z - B.z) < EPS && Math.abs(A.x - B.x) - A.w < EPS);
      if (!sameRun) continue;
      const rise = Math.abs(boxes[a].maxY - boxes[b].maxY);
      if (rise > PLAYER.stepHeight + EPS && rise <= JUMP_APEX) {
        warn(id, `obstacles #${a} and #${b} look like a stair run but rise ${rise.toFixed(2)}m > stepHeight ${PLAYER.stepHeight} — you have to jump that step`);
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Report
// ---------------------------------------------------------------------------

console.log(`\nvalidating ${MAP_ORDER.length} maps: ${MAP_ORDER.join(', ')}\n`);

for (const id of MAP_ORDER) {
  const m = MAPS[id];
  if (!m) continue;
  const maxTop = Math.max(0, ...m.obstacles.map((o) => o.y + o.h));
  console.log(
    `  ${m.name.padEnd(9)} ${String(m.arena.size).padStart(3)}m  `
    + `${String(m.obstacles.length).padStart(3)} boxes  `
    + `${m.spawns.length} spawns  tallest ${maxTop.toFixed(1)}m  "${m.tagline}"`,
  );
}

if (warnings.length) {
  console.log(`\n${warnings.length} warning(s):`);
  for (const w of warnings) console.log(`  ! ${w}`);
}

if (errors.length) {
  console.log(`\n${errors.length} error(s):`);
  for (const e of errors) console.log(`  x ${e}`);
  console.log('');
  process.exit(1);
}

console.log(`\nok — no errors\n`);
