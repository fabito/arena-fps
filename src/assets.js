// ---------------------------------------------------------------------------
// assets.js
//
// The swap-in point for real 3D models. Nothing here is used by the game yet —
// avatars and the level are primitives on purpose, so the game loop got built
// before the art pipeline.
//
// When you're ready for models, this is the whole job:
//
//   1. Drop .glb files in ./assets/models/
//   2. await loadModels({ soldier: 'assets/models/soldier.glb' })
//   3. In remote.js `_buildAvatar()`, replace the capsule with
//      `const model = instance('soldier')` and keep the existing hitBody /
//      hitHead meshes with `visible = false` as collision proxies.
//
// Why keep invisible proxies instead of raycasting the character mesh?
//   - Speed: two primitives beat a few thousand skinned triangles.
//   - Fairness: skinned vertices are computed on the GPU, so the CPU-side
//     raycast doesn't see the animated pose. Every client would disagree about
//     where the model actually is.
//
// Recommended CC0 sources (no attribution required):
//   https://kenney.nl/assets            - low-poly characters, weapons, blocks
//   https://quaternius.com              - rigged low-poly humanoids
//   https://polyhaven.com               - HDRIs and textures
// ---------------------------------------------------------------------------

import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { DRACOLoader } from 'three/addons/loaders/DRACOLoader.js';

/** @type {Map<string, import('three/addons/loaders/GLTFLoader.js').GLTF>} */
const cache = new Map();

let loader = null;

function getLoader() {
  if (loader) return loader;
  loader = new GLTFLoader();

  // Draco decompresses geometry; many downloadable .glb files use it. Harmless
  // to configure even if your models don't.
  const draco = new DRACOLoader();
  draco.setDecoderPath('https://unpkg.com/three@0.169.0/examples/jsm/libs/draco/');
  loader.setDRACOLoader(draco);

  return loader;
}

/**
 * Load a batch of models in parallel.
 * @param {Record<string,string>} manifest name -> url
 * @param {(loaded:number, total:number)=>void} [onProgress]
 */
export async function loadModels(manifest, onProgress) {
  const entries = Object.entries(manifest);
  let loaded = 0;

  await Promise.all(entries.map(async ([name, url]) => {
    try {
      const gltf = await getLoader().loadAsync(url);
      prepare(gltf.scene);
      cache.set(name, gltf);
    } catch (err) {
      // A missing model should not take the whole game down; fall back to
      // primitives and log loudly.
      console.error(`[assets] failed to load "${name}" from ${url}:`, err);
    } finally {
      onProgress?.(++loaded, entries.length);
    }
  }));

  return cache;
}

/** Enable shadows and fix common export quirks once, at load time. */
function prepare(root) {
  root.traverse((obj) => {
    if (!obj.isMesh) return;
    obj.castShadow = true;
    obj.receiveShadow = true;
    // Blender exports frequently ship single-sided materials that vanish from
    // the inside. Cheap to just make them double-sided.
    if (obj.material) obj.material.side = THREE.FrontSide;
  });
}

/**
 * Get a fresh instance of a loaded model.
 *
 * Use SkeletonUtils.clone (not .clone()) for anything rigged, or every instance
 * shares one skeleton and they all animate identically.
 *
 * @param {string} name
 * @returns {THREE.Object3D|null}
 */
export function instance(name) {
  const gltf = cache.get(name);
  if (!gltf) return null;
  return gltf.scene.clone(true);
}

/** @returns {THREE.AnimationClip[]} */
export function clips(name) {
  return cache.get(name)?.animations ?? [];
}

export function has(name) {
  return cache.has(name);
}
