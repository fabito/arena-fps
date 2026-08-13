// ---------------------------------------------------------------------------
// world.js
//
// Builds the arena from the OBSTACLES data in shared.js, plus floor, walls,
// lighting and sky. Also produces the `colliders` array (THREE.Box3[]) that the
// player controller and the weapon raycast both use.
//
// Geometry here is deliberately primitive. Swap it for a .glb level by loading
// a model in `assets.js` and keeping the collider boxes as an invisible
// collision proxy — that's how most shipped games do it anyway, because
// colliding against render geometry is slow and full of tiny cracks.
// ---------------------------------------------------------------------------

import * as THREE from 'three';
import { ARENA, OBSTACLES } from './shared.js';

const KIND_STYLE = {
  concrete: { color: 0x8e9aab, roughness: 0.9, metalness: 0.05 },
  platform: { color: 0x7a89a0, roughness: 0.8, metalness: 0.1 },
  pillar:   { color: 0x6e7a8d, roughness: 0.85, metalness: 0.08 },
  wall:     { color: 0x828ea1, roughness: 0.9, metalness: 0.05 },
  crate:    { color: 0xb8894a, roughness: 0.95, metalness: 0.0 },
};

export function createWorld() {
  const scene = new THREE.Scene();
  scene.background = new THREE.Color(0x243a4e);
  // Fog fades the far wall into the sky and gives depth cues for judging
  // distance. Match the fog colour to the background or you get a hard seam.
  scene.fog = new THREE.Fog(0x243a4e, 55, 135);

  /** @type {THREE.Box3[]} Everything the player and bullets collide with. */
  const colliders = [];

  const half = ARENA.size / 2;

  // ---- lighting -----------------------------------------------------------
  // Hemisphere light for cheap ambient bounce, one directional for shadows.
  scene.add(new THREE.HemisphereLight(0xa9c8e0, 0x4a4230, 2.0));

  const sun = new THREE.DirectionalLight(0xfff2d8, 2.9);
  sun.position.set(28, 44, 18);
  sun.castShadow = true;
  sun.shadow.mapSize.set(2048, 2048);
  sun.shadow.camera.near = 1;
  sun.shadow.camera.far = 140;
  sun.shadow.camera.left = -half - 6;
  sun.shadow.camera.right = half + 6;
  sun.shadow.camera.top = half + 6;
  sun.shadow.camera.bottom = -half - 6;
  sun.shadow.bias = -0.0006;
  scene.add(sun);

  // ---- floor --------------------------------------------------------------
  const floorMat = new THREE.MeshStandardMaterial({
    color: 0x5b6678, roughness: 0.95, metalness: 0.0,
  });
  const floor = new THREE.Mesh(new THREE.PlaneGeometry(ARENA.size, ARENA.size), floorMat);
  floor.rotation.x = -Math.PI / 2;
  floor.receiveShadow = true;
  scene.add(floor);

  // A grid makes motion and distance legible without any textures.
  const grid = new THREE.GridHelper(ARENA.size, ARENA.size / 2, 0x8fa8c0, 0x6d7d90);
  grid.position.y = 0.02;
  grid.material.opacity = 0.28;
  grid.material.transparent = true;
  scene.add(grid);

  // ---- boundary walls ----------------------------------------------------
  const t = ARENA.wallThickness;
  const h = ARENA.wallHeight;
  const wallDefs = [
    [0, h / 2, -half - t / 2, ARENA.size + t * 2, h, t],
    [0, h / 2, half + t / 2, ARENA.size + t * 2, h, t],
    [-half - t / 2, h / 2, 0, t, h, ARENA.size + t * 2],
    [half + t / 2, h / 2, 0, t, h, ARENA.size + t * 2],
  ];
  const wallMat = new THREE.MeshStandardMaterial({
    color: 0x6a7688, roughness: 0.9, metalness: 0.05,
  });
  for (const [x, y, z, w, hh, d] of wallDefs) {
    const mesh = new THREE.Mesh(new THREE.BoxGeometry(w, hh, d), wallMat);
    mesh.position.set(x, y, z);
    mesh.receiveShadow = true;
    scene.add(mesh);
    colliders.push(new THREE.Box3().setFromObject(mesh));
  }

  // ---- obstacles from shared map data ------------------------------------
  // One material per kind, shared across meshes — far fewer draw call state
  // changes than a unique material per box.
  const materials = new Map();
  for (const [kind, style] of Object.entries(KIND_STYLE)) {
    materials.set(kind, new THREE.MeshStandardMaterial(style));
  }

  for (const o of OBSTACLES) {
    const mat = materials.get(o.kind) ?? materials.get('concrete');
    const mesh = new THREE.Mesh(new THREE.BoxGeometry(o.w, o.h, o.d), mat);
    // Map data uses y = bottom; three.js positions from the centre.
    mesh.position.set(o.x, o.y + o.h / 2, o.z);
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    scene.add(mesh);

    colliders.push(new THREE.Box3(
      new THREE.Vector3(o.x - o.w / 2, o.y, o.z - o.d / 2),
      new THREE.Vector3(o.x + o.w / 2, o.y + o.h, o.z + o.d / 2),
    ));
  }

  // Meshes that hitscan rays should test against (world geometry only —
  // players are added separately by the weapon).
  const hitMeshes = [];
  scene.traverse((obj) => {
    if (obj.isMesh && obj !== grid) hitMeshes.push(obj);
  });

  return { scene, colliders, hitMeshes, sun };
}
