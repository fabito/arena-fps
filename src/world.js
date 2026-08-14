// ---------------------------------------------------------------------------
// world.js
//
// Builds a map (from src/maps/) into meshes, lights and colliders, and can tear
// it down again to build a different one.
//
// The one design rule here: `scene`, `colliders` and `hitMeshes` keep their
// OBJECT IDENTITY across map loads. player.js, weapon.js and projectiles.js all
// captured those references at construction time, so `load()` empties and
// refills them in place rather than handing back new ones. Return new arrays
// instead and every subsystem silently keeps colliding against the old level.
//
// Geometry is deliberately primitive. Swap it for a .glb level by loading a
// model in `assets.js` and keeping the collider boxes as an invisible collision
// proxy — that's how most shipped games do it anyway, because colliding against
// render geometry is slow and full of tiny cracks.
// ---------------------------------------------------------------------------

import * as THREE from 'three';
import { getMap } from './shared.js';

/**
 * Base material per obstacle kind. A map's `theme.kinds` is merged over this,
 * so a map can restyle crates without redefining every kind.
 */
const KIND_STYLE = {
  concrete: { color: 0x8e9aab, roughness: 0.9, metalness: 0.05 },
  platform: { color: 0x7a89a0, roughness: 0.8, metalness: 0.1 },
  pillar:   { color: 0x6e7a8d, roughness: 0.85, metalness: 0.08 },
  wall:     { color: 0x828ea1, roughness: 0.9, metalness: 0.05 },
  crate:    { color: 0xb8894a, roughness: 0.95, metalness: 0.0 },
  rock:     { color: 0x9c8560, roughness: 0.98, metalness: 0.0 },
  metal:    { color: 0x6b7481, roughness: 0.45, metalness: 0.5 },
};

export class World {
  /** @param {object} map a map from src/maps/ */
  constructor(map) {
    this.scene = new THREE.Scene();

    /** @type {THREE.Box3[]} Everything the player and bullets collide with. */
    this.colliders = [];
    /**
     * @type {THREE.Mesh[]} Meshes hitscan rays test against (world geometry
     * only — player hitboxes are added separately by the weapon).
     */
    this.hitMeshes = [];

    /** @type {THREE.Group|null} Everything belonging to the current map. */
    this._group = null;
    /** @type {object|null} */
    this.map = null;
    /** @type {THREE.DirectionalLight|null} */
    this.sun = null;

    this.load(map);
  }

  /** @returns {string} id of the map currently built. */
  get mapId() {
    return this.map?.id ?? null;
  }

  /**
   * Tear down whatever is loaded and build `map` instead.
   *
   * Safe to call with the map that's already loaded (used on reconnect), and
   * safe to call mid-frame: nothing here touches the render loop.
   *
   * @param {object|string} mapOrId
   */
  load(mapOrId) {
    const map = typeof mapOrId === 'string' ? getMap(mapOrId) : mapOrId;
    this._teardown();
    this.map = map;

    const group = new THREE.Group();
    group.name = `map:${map.id}`;
    this._group = group;
    this.scene.add(group);

    const { theme, arena } = map;
    const half = arena.size / 2;

    // Fog colour must match the background or you get a hard seam where the
    // far geometry ends and the sky begins.
    this.scene.background = new THREE.Color(theme.sky);
    this.scene.fog = new THREE.Fog(theme.sky, theme.fog.near, theme.fog.far);

    // ---- lighting ---------------------------------------------------------
    // Per-map, because "same arena, different colour grade" is not a different
    // map. Hemisphere light for cheap ambient bounce, one directional for
    // shadows.
    group.add(new THREE.HemisphereLight(theme.hemi.sky, theme.hemi.ground, theme.hemi.intensity));

    const sun = new THREE.DirectionalLight(theme.sun.color, theme.sun.intensity);
    sun.position.set(...theme.sun.position);
    sun.castShadow = true;
    sun.shadow.mapSize.set(2048, 2048);
    sun.shadow.camera.near = 1;
    sun.shadow.camera.far = arena.size * 2.5;
    // The shadow frustum has to cover the whole map or half of it loses its
    // shadows — which is why this is derived from arena.size and not a
    // hardcoded 60.
    sun.shadow.camera.left = -half - 6;
    sun.shadow.camera.right = half + 6;
    sun.shadow.camera.top = half + 6;
    sun.shadow.camera.bottom = -half - 6;
    sun.shadow.bias = -0.0006;
    sun.shadow.camera.updateProjectionMatrix();
    group.add(sun);
    this.sun = sun;

    // ---- floor ------------------------------------------------------------
    const floor = new THREE.Mesh(
      new THREE.PlaneGeometry(arena.size, arena.size),
      new THREE.MeshStandardMaterial({ color: theme.floor, roughness: 0.95, metalness: 0.0 }),
    );
    floor.rotation.x = -Math.PI / 2;
    floor.receiveShadow = true;
    group.add(floor);
    this.hitMeshes.push(floor);

    // A grid makes motion and distance legible without any textures. Excluded
    // from hitMeshes: bullets must not stop on a helper.
    const grid = new THREE.GridHelper(
      arena.size, Math.round(arena.size / 2), theme.grid.major, theme.grid.minor,
    );
    grid.position.y = 0.02;
    grid.material.opacity = theme.grid.opacity;
    grid.material.transparent = true;
    group.add(grid);

    // ---- boundary walls ---------------------------------------------------
    const t = arena.wallThickness;
    const h = arena.wallHeight;
    const wallMat = new THREE.MeshStandardMaterial({
      color: theme.boundary, roughness: 0.9, metalness: 0.05,
    });
    const wallDefs = [
      [0, h / 2, -half - t / 2, arena.size + t * 2, h, t],
      [0, h / 2, half + t / 2, arena.size + t * 2, h, t],
      [-half - t / 2, h / 2, 0, t, h, arena.size + t * 2],
      [half + t / 2, h / 2, 0, t, h, arena.size + t * 2],
    ];
    for (const [x, y, z, w, hh, d] of wallDefs) {
      const mesh = new THREE.Mesh(new THREE.BoxGeometry(w, hh, d), wallMat);
      mesh.position.set(x, y, z);
      mesh.receiveShadow = true;
      group.add(mesh);
      this.hitMeshes.push(mesh);
      this.colliders.push(new THREE.Box3().setFromObject(mesh));
    }

    // ---- obstacles from map data ------------------------------------------
    // One material per kind, shared across meshes — far fewer draw call state
    // changes than a unique material per box.
    const materials = new Map();
    for (const [kind, style] of Object.entries(KIND_STYLE)) {
      materials.set(kind, new THREE.MeshStandardMaterial({ ...style, ...theme.kinds[kind] }));
    }

    for (const o of map.obstacles) {
      const mat = materials.get(o.kind) ?? materials.get('concrete');
      const mesh = new THREE.Mesh(new THREE.BoxGeometry(o.w, o.h, o.d), mat);
      // Map data uses y = bottom; three.js positions from the centre.
      mesh.position.set(o.x, o.y + o.h / 2, o.z);
      mesh.castShadow = true;
      mesh.receiveShadow = true;
      group.add(mesh);
      this.hitMeshes.push(mesh);

      this.colliders.push(new THREE.Box3(
        new THREE.Vector3(o.x - o.w / 2, o.y, o.z - o.d / 2),
        new THREE.Vector3(o.x + o.w / 2, o.y + o.h, o.z + o.d / 2),
      ));
    }

    return this;
  }

  /**
   * Remove the current map and free its GPU resources.
   *
   * Geometries and materials are NOT garbage collected — they hold WebGL
   * buffers and must be disposed by hand. Skip this and a few map changes leak
   * enough VRAM to matter.
   */
  _teardown() {
    // Empty in place; see the note at the top of the file about identity.
    this.colliders.length = 0;
    this.hitMeshes.length = 0;

    if (!this._group) return;
    const group = this._group;
    this.scene.remove(group);

    const seen = new Set();
    group.traverse((obj) => {
      obj.geometry?.dispose?.();
      const mats = Array.isArray(obj.material) ? obj.material : [obj.material];
      for (const m of mats) {
        if (m && !seen.has(m)) {
          seen.add(m);
          m.dispose();
        }
      }
      obj.dispose?.(); // lights, shadow maps
    });

    this._group = null;
    this.sun = null;
  }
}

/**
 * @param {object|string} map
 * @returns {World}
 */
export function createWorld(map) {
  return new World(map);
}
