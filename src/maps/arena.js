// ---------------------------------------------------------------------------
// maps/arena.js
//
// The original map. Open ground with one piece of contested high ground in the
// middle, symmetric so no spawn is better than another.
//
// Mountability, which is the thing to keep in mind when editing any map:
//   0.3 stairs   walk
//   1.0 crates   jump
//   1.5 platform jump, or the stairs
//   2.0 crates   out of reach — cover, not a route
//   2.5+ walls   never
// Jump apex is 1.80m (see JUMP_APEX), and that number decides the whole table.
// ---------------------------------------------------------------------------

import { defineMap, box, stairs } from './common.js';

export default defineMap({
  id: 'arena',
  name: 'ARENA',
  tagline: 'OPEN GROUND',
  blurb: 'Symmetric, one high ground. The default fight.',

  arena: { size: 60, wallHeight: 8, wallThickness: 1 },

  obstacles: [
    // --- central raised platform, the contested high ground ---
    box(0, 0, 0, 14, 1.5, 14, 'platform'),

    // Stairs up to it from +Z and -Z. Generated, so every rise is guaranteed
    // to be inside stepHeight.
    ...stairs('z', 0, 7, 1),
    ...stairs('z', 0, -7, -1),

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
  ],

  spawnPoints: [
    [-25, 0, -25], [25, 0, -25], [-25, 0, 25], [25, 0, 25],
    [0, 0, -26], [0, 0, 26], [-26, 0, 0], [26, 0, 0],
  ],
});
