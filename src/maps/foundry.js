// ---------------------------------------------------------------------------
// maps/foundry.js
//
// Close quarters. A 3x3 grid of rooms cut by tall interior walls with three
// doorways each, so almost every fight starts inside 15m — which is the range
// band where the shotgun and SMG win and the sniper is a liability.
//
// The interior walls are 3.2m: unmountable on purpose. Vertical play comes from
// the 1.5m catwalks (jumpable, apex is 1.8) and the centre platform.
//
// Small map, so the arena is 44m rather than 60m and the fog is pulled in to
// 22-62m — you should not be able to see across the whole level.
// ---------------------------------------------------------------------------

import { defineMap, box, stairs, wallX, wallZ, quad } from './common.js';

// Interior wall geometry, shared by all four dividers.
const W = { h: 3.2, t: 0.8, kind: 'wall' };

// Where the dividers are, and where the doorways are cut into them. Written as
// spans rather than gaps because a wall is what you build; the doorway is
// what's left over.
const SEGMENTS = [
  [-22, -13.5], [-10.5, -3], [3, 10.5], [13.5, 22],
];

export default defineMap({
  id: 'foundry',
  name: 'FOUNDRY',
  tagline: 'CLOSE QUARTERS',
  blurb: 'Nine rooms, three doorways each. Shotgun country.',

  arena: { size: 44, wallHeight: 6, wallThickness: 1 },

  obstacles: [
    // --- the four dividers that make nine rooms ------------------------------
    ...SEGMENTS.flatMap(([a, b]) => [
      wallZ(-8, a, b, W), wallZ(8, a, b, W),
      wallX(-8, a, b, W), wallX(8, a, b, W),
    ]),

    // --- centre room: one platform, stairs on both flanks -------------------
    box(0, 0, 0, 9, 1.5, 9, 'platform'),
    ...stairs('x', 0, 4.5, 1, { width: 4 }),
    ...stairs('x', 0, -4.5, -1, { width: 4 }),
    // Waist-high cover on the platform's blind corners.
    ...quad(6.4, 0, 6.4, 1.6, 1, 1.6, 'crate'),

    // --- corner rooms: a catwalk ledge and a crate stack each ---------------
    // 1.5m, so you jump onto it. No stairs needed and none would fit.
    ...quad(19.5, 0, 14, 4, 1.5, 9, 'platform'),
    ...quad(13, 0, 19, 2, 2, 2, 'crate'),
    ...quad(11, 0, 19, 2, 2, 2, 'crate'),
    ...quad(12, 2, 19, 2, 2, 2, 'crate'),
    ...quad(13, 0, 12, 5, 1, 0.8, 'metal'),

    // --- edge rooms: pillars to break the doorway sightlines ----------------
    ...quad(4, 0, 15, 2, 4, 2, 'pillar'),
    ...quad(15, 0, 4, 2, 4, 2, 'pillar'),
    box(0, 0, 13, 6, 1, 0.8, 'metal'),
    box(0, 0, -13, 6, 1, 0.8, 'metal'),
    box(13, 0, 0, 0.8, 1, 6, 'metal'),
    box(-13, 0, 0, 0.8, 1, 6, 'metal'),
  ],

  // One per room except the centre: you never spawn on the high ground.
  spawnPoints: [
    [-14, 0, -14], [14, 0, -14], [-14, 0, 14], [14, 0, 14],
    [0, 0, -18], [0, 0, 18], [-18, 0, 0], [18, 0, 0],
  ],

  theme: {
    sky: 0x1d1712,
    fog: { near: 22, far: 62 },
    floor: 0x4a423a,
    grid: { major: 0x8a7355, minor: 0x5c4c39, opacity: 0.2 },
    boundary: 0x3f3a34,
    hemi: { sky: 0xffd9a8, ground: 0x1a120c, intensity: 1.25 },
    sun: { color: 0xffc98a, intensity: 2.1, position: [18, 38, -10] },
    exposure: 1.18,
    kinds: {
      wall: { color: 0x6b6055, roughness: 0.95, metalness: 0.05 },
      platform: { color: 0x77685a, roughness: 0.85, metalness: 0.12 },
      pillar: { color: 0x5a5048, roughness: 0.9, metalness: 0.1 },
    },
  },
});
