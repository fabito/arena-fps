// ---------------------------------------------------------------------------
// maps/spire.js
//
// Vertical map. Three layers you can actually stand on:
//
//   ground   0.0   open, and overlooked from everywhere
//   ring     3.0   four bridges linking four corner towers into a full loop
//   spire    4.5   the top of the central ziggurat
//
// Every route up is legal by the jump table: the ziggurat tiers step 1.5m at a
// time (apex is 1.8), and the towers are 3.0m so they need their staircases.
// The bridges are 0.3m-thick slabs at y=2.7, which means you walk on top of
// them AND take cover under them — the cheapest way to get two-level play out
// of one box.
//
// Falling is a real cost here, which is what makes the height worth contesting.
// ---------------------------------------------------------------------------

import { defineMap, box, stairs, quad } from './common.js';

// Ring geometry. The offsets matter and are the reason this is written as named
// constants rather than numbers inline:
//
// The bridges sit OUTBOARD of the tower centre line (21.5, not 20) and the
// staircases INBOARD (19). Put both on the centre line and the bridge slab hangs
// 2.7m above its own staircase — which stops you dead at the fourth step,
// because your head is 1.8m up. That bug shipped once; `npm run validate` now
// has a headroom check that catches it.
const TOWER_C = 20;      // tower centre on both axes -> spans 17..23
const TOWER_TOP = 3;
const BRIDGE_C = 21.5;   // bridge centre: clear of the staircase in cross-axis
const BRIDGE_W = 2;
const STAIR_C = 19;      // staircase centre: open sky above it
const STAIR_W = 3;

const towers = [];
for (const sx of [1, -1]) {
  for (const sz of [1, -1]) {
    // 3.0m tower. Too tall to jump onto, hence the stairs.
    towers.push(box(TOWER_C * sx, 0, TOWER_C * sz, 6, TOWER_TOP, 6, 'pillar'));
    // Stairs march from the tower's inner face toward the middle.
    towers.push(...stairs('x', STAIR_C * sz, 17 * sx, -sx, {
      width: STAIR_W, top: TOWER_TOP, kind: 'platform',
    }));
  }
}

// Bridges span tower to tower, flush against both at exactly the tower height.
// Flush is deliberate: the collision code treats touching as contact rather than
// overlap, so you walk across the seam without catching on it.
const SLAB = 0.3;
const bridges = [
  box(0, TOWER_TOP - SLAB, BRIDGE_C, 34, SLAB, BRIDGE_W, 'metal'),
  box(0, TOWER_TOP - SLAB, -BRIDGE_C, 34, SLAB, BRIDGE_W, 'metal'),
  box(BRIDGE_C, TOWER_TOP - SLAB, 0, BRIDGE_W, SLAB, 34, 'metal'),
  box(-BRIDGE_C, TOWER_TOP - SLAB, 0, BRIDGE_W, SLAB, 34, 'metal'),
];

export default defineMap({
  id: 'spire',
  name: 'SPIRE',
  tagline: 'VERTICAL',
  blurb: 'Ziggurat, towers, bridges. Rockets and falls.',

  arena: { size: 56, wallHeight: 10, wallThickness: 1 },

  obstacles: [
    // --- central ziggurat, 1.5m per tier so each is a single jump ------------
    box(0, 0, 0, 20, 1.5, 20, 'platform'),
    ...stairs('z', 0, 10, 1, { width: 5 }),
    ...stairs('z', 0, -10, -1, { width: 5 }),
    ...stairs('x', 0, 10, 1, { width: 5 }),
    ...stairs('x', 0, -10, -1, { width: 5 }),
    box(0, 1.5, 0, 12, 1.5, 12, 'platform'),
    box(0, 3, 0, 6, 1.5, 6, 'platform'),
    // The crown: cover for whoever owns the top, so holding it isn't just
    // standing in the open being shot from four bridges.
    box(0, 4.5, 0, 2, 2.5, 2, 'pillar'),

    ...towers,
    ...bridges,

    // --- ground-level cover, mostly for people who just fell ----------------
    ...quad(14, 0, 6, 2.4, 1.2, 2.4, 'crate'),
    ...quad(6, 0, 14, 2.4, 1.2, 2.4, 'crate'),
  ],

  // Perimeter, offset from the corners so you never spawn inside a tower's
  // staircase or directly under a bridge end.
  spawnPoints: [
    [-26, 0, -6], [26, 0, 6], [-6, 0, -26], [6, 0, 26],
    [-26, 0, 6], [26, 0, -6], [6, 0, -26], [-6, 0, 26],
  ],

  theme: {
    sky: 0x0d1120,
    fog: { near: 35, far: 105 },
    floor: 0x2f3448,
    grid: { major: 0x6f86c0, minor: 0x3d4763, opacity: 0.22 },
    boundary: 0x272e42,
    hemi: { sky: 0x6a86c8, ground: 0x14161f, intensity: 1.5 },
    sun: { color: 0xcdd8ff, intensity: 1.7, position: [-30, 50, -24] },
    exposure: 1.25,
    kinds: {
      platform: { color: 0x5b678a, roughness: 0.8, metalness: 0.15 },
      pillar: { color: 0x4a5471, roughness: 0.85, metalness: 0.12 },
      metal: { color: 0x707b93, roughness: 0.5, metalness: 0.45 },
      crate: { color: 0x8a6a45, roughness: 0.95, metalness: 0.0 },
    },
  },
});
