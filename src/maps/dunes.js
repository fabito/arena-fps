// ---------------------------------------------------------------------------
// maps/dunes.js
//
// Long sightlines. 76m across with sparse cover, two 3m rock towers on opposite
// corners and a mesa in the middle — the map where the sniper's lack of range
// falloff finally means something, and where the SMG (120m range, damage down
// to 45% past 42m) is nearly useless.
//
// Cover is deliberately low and long: 1.2m ridges you can jump but not hide
// behind while standing, so crossing the open ground is a decision rather than
// a walk. The 2.5m boulders are the only true safety.
//
// Fog is pushed out to 70-190m because a map about sightlines cannot have its
// sightlines hidden by haze.
// ---------------------------------------------------------------------------

import { defineMap, box, stairs, quad } from './common.js';

const towers = [
  // Two, on a diagonal, so owning one does not deny the other.
  box(-28, 0, 28, 7, 3, 7, 'rock'),
  ...stairs('x', 28, -24.5, 1, { width: 3, top: 3, kind: 'rock' }),
  box(28, 0, -28, 7, 3, 7, 'rock'),
  ...stairs('x', -28, 24.5, -1, { width: 3, top: 3, kind: 'rock' }),
];

export default defineMap({
  id: 'dunes',
  name: 'DUNES',
  tagline: 'LONG RANGE',
  blurb: 'Wide, sparse, two rock towers. Sniper duel.',

  arena: { size: 76, wallHeight: 6, wallThickness: 1 },

  obstacles: [
    // --- central mesa: two tiers, contested from every direction ------------
    box(0, 0, 0, 16, 1.5, 16, 'rock'),
    ...stairs('z', 0, 8, 1, { width: 5, kind: 'rock' }),
    ...stairs('z', 0, -8, -1, { width: 5, kind: 'rock' }),
    box(0, 1.5, 0, 8, 1.5, 8, 'rock'),

    ...towers,

    // --- boulders: the only cover you can stand behind ----------------------
    ...quad(24, 0, 10, 3, 2.5, 3, 'rock'),
    ...quad(10, 0, 24, 3, 2.5, 3, 'rock'),

    // --- low mounds: jumpable, and they only cover you if you crouch behind
    //     them... which you can't, so they break sightlines and nothing more --
    ...quad(18, 0, 18, 4, 1.2, 4, 'rock'),

    // --- long ridges that make a straight sprint across the middle fatal ----
    box(-16, 0, 0, 1, 1.2, 20, 'rock'),
    box(16, 0, 0, 1, 1.2, 20, 'rock'),
    box(0, 0, -16, 20, 1.2, 1, 'rock'),
    box(0, 0, 16, 20, 1.2, 1, 'rock'),

    // --- tall slabs near each wall: something to peek around when spawning --
    box(-33, 0, 0, 1.2, 4, 8, 'rock'),
    box(33, 0, 0, 1.2, 4, 8, 'rock'),
    box(0, 0, -33, 8, 4, 1.2, 'rock'),
    box(0, 0, 33, 8, 4, 1.2, 'rock'),
  ],

  spawnPoints: [
    [-34, 0, -10], [34, 0, 10], [-10, 0, -34], [10, 0, 34],
    [-34, 0, 10], [34, 0, -10], [10, 0, -34], [-10, 0, 34],
  ],

  theme: {
    sky: 0xbfa87e,
    fog: { near: 70, far: 190 },
    floor: 0xc2a878,
    grid: { major: 0xa89066, minor: 0x8f7b58, opacity: 0.14 },
    boundary: 0x9c8560,
    hemi: { sky: 0xffe9c4, ground: 0x8a7346, intensity: 2.6 },
    sun: { color: 0xfff4dd, intensity: 3.4, position: [40, 62, 20] },
    exposure: 0.95,
    kinds: {
      rock: { color: 0xa8916b, roughness: 0.98, metalness: 0.0 },
      crate: { color: 0x8f6f42, roughness: 0.95, metalness: 0.0 },
    },
  },
});
