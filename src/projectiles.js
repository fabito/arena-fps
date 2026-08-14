// ---------------------------------------------------------------------------
// projectiles.js
//
// Rockets and grenades: things that exist in the world for a while before they
// hurt anyone. Hitscan weapons resolve instantly, so they need none of this.
//
// NETWORK MODEL
//
// Every client simulates every projectile, but only the OWNER's simulation
// counts. That split matters:
//
//   - Owner:      simulates, detonates, computes splash damage, reports it.
//   - Non-owners: simulate purely so there is something to look at and hear.
//                 When the owner's EXPLOSION message arrives, they discard
//                 their own copy and play the effect at the owner's position.
//
// Why not have the server own it? Because the rest of the game is
// client-authoritative, and a server-owned projectile would need lag
// compensation and reconciliation to feel right — exactly the work we deferred.
// The visible cost is that two players can briefly see a rocket in slightly
// different places, which nobody notices at 40m/s.
//
// The physics is deliberately cheap: a sphere swept against the same Box3
// colliders the player uses, plus a distance check against player capsules.
// ---------------------------------------------------------------------------

import * as THREE from 'three';
import { PROJECTILES, PLAYER } from './shared.js';

let nextLocalId = 1;

export class ProjectileSystem {
  /**
   * @param {THREE.Scene} scene
   * @param {THREE.Box3[]} colliders world geometry
   * @param {THREE.Mesh[]} worldMeshes for line-of-sight raycasts
   */
  constructor(scene, colliders, worldMeshes) {
    this.scene = scene;
    this.colliders = colliders;
    this.worldMeshes = worldMeshes;

    /** @type {Map<string, object>} keyed by projectile id */
    this.live = new Map();
    this.effects = [];

    this._ray = new THREE.Raycaster();
    this._shared = buildSharedAssets();
  }

  /** Globally unique enough: owner id plus a local counter. */
  static makeId(ownerId) {
    return `${ownerId}:${nextLocalId++}`;
  }

  /**
   * @param {object} opts
   * @param {string} opts.pid
   * @param {string} opts.type 'rocket' | 'grenade'
   * @param {THREE.Vector3|number[]} opts.origin
   * @param {THREE.Vector3|number[]} opts.velocity
   * @param {number} opts.owner player id
   * @param {boolean} opts.mine true if we fired it (we own detonation)
   */
  spawn({ pid, type, origin, velocity, owner, mine }) {
    const def = PROJECTILES[type];
    if (!def || this.live.has(pid)) return null;

    const mesh = this._buildMesh(type);
    const pos = toVec(origin);
    mesh.position.copy(pos);
    this.scene.add(mesh);

    const proj = {
      pid, type, def, owner, mine, mesh,
      position: pos,
      velocity: toVec(velocity),
      bornAt: performance.now(),
      dead: false,
      light: null,
      trail: [],
    };

    if (def.trail) {
      // A rocket needs to be visible coming at you. A point light does more for
      // that than any particle system.
      proj.light = new THREE.PointLight(0xffa040, 6, 12, 2);
      mesh.add(proj.light);
    }

    this.live.set(pid, proj);
    return proj;
  }

  /**
   * Advance every projectile.
   *
   * @param {number} dt
   * @param {import('./remote.js').RemotePlayer[]} remotes
   * @param {import('./player.js').Player} localPlayer
   * @param {number} localId
   * @param {(info:object)=>void} onDetonate called only for projectiles we own
   * @param {object} audio
   */
  update(dt, remotes, localPlayer, localId, onDetonate, audio) {
    const now = performance.now();

    for (const proj of [...this.live.values()]) {
      if (proj.dead) continue;
      const { def } = proj;

      // --- integrate ------------------------------------------------------
      if (def.gravity) proj.velocity.y -= def.gravity * dt;

      const step = proj.velocity.clone().multiplyScalar(dt);
      const travel = step.length();

      // Substep fast movers. A rocket at 40m/s covers 0.66m in one 60fps frame,
      // which is wider than a thin wall — it would tunnel straight through.
      const substeps = Math.max(1, Math.ceil(travel / (def.radius * 2)));
      let hit = null;

      for (let s = 0; s < substeps && !hit; s++) {
        proj.position.addScaledVector(step, 1 / substeps);

        const surface = this._hitWorld(proj.position, def.radius);
        if (surface) {
          if (def.fuseMs) {
            // Grenades bounce and keep their fuse running.
            this._bounce(proj, surface);
            if (audio && proj.velocity.length() > 2.5) {
              audio.bounce(proj.position.toArray(), proj.position.distanceTo(localPlayer.eyePosition));
            }
          } else {
            hit = { reason: 'world' };
          }
        }

        // Direct player impact (rockets only — grenades bounce off people too,
        // but treating them as solid adds little and costs consistency).
        if (!hit && !def.fuseMs) {
          const target = this._hitPlayer(proj.position, def.radius, remotes, localPlayer, localId, proj.owner);
          if (target) hit = { reason: 'player', target };
        }
      }

      proj.mesh.position.copy(proj.position);
      if (proj.type === 'grenade') {
        // Tumble, so a bouncing grenade reads as a physical object.
        proj.mesh.rotation.x += dt * 9;
        proj.mesh.rotation.z += dt * 6;
      }

      // --- fuse -----------------------------------------------------------
      const age = now - proj.bornAt;
      if (!hit && def.fuseMs && age >= def.fuseMs) hit = { reason: 'fuse' };
      // Hard lifetime cap so a stray rocket can't live forever.
      if (!hit && age > 12_000) hit = { reason: 'expired' };

      if (hit) this._detonate(proj, onDetonate, remotes, localPlayer, localId, audio);
    }

    this._updateEffects(dt);
  }

  /** Sphere vs the world AABBs. Returns a contact normal, or null. */
  _hitWorld(pos, radius) {
    if (pos.y - radius <= 0) return new THREE.Vector3(0, 1, 0); // floor
    for (const c of this.colliders) {
      if (pos.x + radius < c.min.x || pos.x - radius > c.max.x) continue;
      if (pos.y + radius < c.min.y || pos.y - radius > c.max.y) continue;
      if (pos.z + radius < c.min.z || pos.z - radius > c.max.z) continue;

      // Push out along whichever axis is least penetrated — that's the face we
      // actually struck.
      const dxMin = pos.x + radius - c.min.x;
      const dxMax = c.max.x - (pos.x - radius);
      const dyMin = pos.y + radius - c.min.y;
      const dyMax = c.max.y - (pos.y - radius);
      const dzMin = pos.z + radius - c.min.z;
      const dzMax = c.max.z - (pos.z - radius);
      const m = Math.min(dxMin, dxMax, dyMin, dyMax, dzMin, dzMax);

      if (m === dxMin) return new THREE.Vector3(-1, 0, 0);
      if (m === dxMax) return new THREE.Vector3(1, 0, 0);
      if (m === dyMin) return new THREE.Vector3(0, -1, 0);
      if (m === dyMax) return new THREE.Vector3(0, 1, 0);
      if (m === dzMin) return new THREE.Vector3(0, 0, -1);
      return new THREE.Vector3(0, 0, 1);
    }
    return null;
  }

  _hitPlayer(pos, radius, remotes, localPlayer, localId, ownerId) {
    const reach = radius + PLAYER.radius;
    for (const r of remotes) {
      if (r.dead || r.id === ownerId) continue;
      const c = r.group.position;
      const dy = pos.y - (c.y + PLAYER.height / 2);
      if (Math.abs(dy) > PLAYER.height / 2 + radius) continue;
      if (Math.hypot(pos.x - c.x, pos.z - c.z) <= reach) return r.id;
    }
    // Your own rocket can hit you if you shoot a wall at your feet.
    if (ownerId === localId && !localPlayer.dead) {
      const p = localPlayer.position;
      const dy = pos.y - (p.y + PLAYER.height / 2);
      if (Math.abs(dy) <= PLAYER.height / 2 + radius
        && Math.hypot(pos.x - p.x, pos.z - p.z) <= reach) return localId;
    }
    return null;
  }

  _bounce(proj, normal) {
    const def = proj.def;
    // Reflect, then bleed energy: v' = (v - 2(v.n)n) * bounce
    const vn = proj.velocity.dot(normal);
    if (vn < 0) proj.velocity.addScaledVector(normal, -2 * vn);
    proj.velocity.multiplyScalar(def.bounce ?? 0.4);

    // Tangential friction, so grenades come to rest instead of sliding forever.
    const along = normal.clone().multiplyScalar(proj.velocity.dot(normal));
    const tangent = proj.velocity.clone().sub(along).multiplyScalar(def.friction ?? 0.7);
    proj.velocity.copy(along).add(tangent);

    // Nudge clear of the surface so the next substep isn't still inside it.
    proj.position.addScaledVector(normal, def.radius * 1.05);
  }

  /**
   * Blow up. Non-owners only do visuals; the owner also computes damage and
   * hands it back through `onDetonate`.
   */
  _detonate(proj, onDetonate, remotes, localPlayer, localId, audio) {
    if (proj.dead) return;
    proj.dead = true;
    this.live.delete(proj.pid);
    this.scene.remove(proj.mesh);
    disposeTree(proj.mesh);

    const ex = proj.def.explosion;
    const at = proj.position.clone();

    this.spawnExplosionEffect(at, ex.radius);
    if (audio) {
      audio.explosion(at.toArray(), at.distanceTo(localPlayer.eyePosition));
    }

    if (!proj.mine) return;

    // --- splash damage (owner only) ---------------------------------------
    const victims = [];
    for (const r of remotes) {
      if (r.dead) continue;
      const centre = r.group.position.clone();
      centre.y += PLAYER.height * 0.55;
      const info = this._splash(at, centre, ex);
      if (info) victims.push({ id: r.id, ...info });
    }

    // Self-damage. Reduced, but present — it's what makes firing a rocket at
    // your own feet a decision rather than a free option.
    let self = null;
    if (!localPlayer.dead) {
      const centre = localPlayer.position.clone();
      centre.y += PLAYER.height * 0.55;
      const info = this._splash(at, centre, ex);
      if (info) {
        self = {
          damage: Math.max(1, Math.round(info.damage * ex.selfMultiplier)),
          push: info.push,
        };
      }
    }

    onDetonate?.({ pid: proj.pid, type: proj.type, at, victims, self });
  }

  /**
   * @returns {{damage:number, push:number[]}|null}
   */
  _splash(at, targetCentre, ex) {
    const delta = targetCentre.clone().sub(at);
    const dist = delta.length();
    if (dist > ex.radius) return null;

    // Walls block blasts. Without this you can kill people through the floor,
    // which feels broken the first time it happens to you.
    if (dist > 0.4 && this._occluded(at, targetCentre, dist)) return null;

    const t = 1 - dist / ex.radius;
    const damage = Math.round(ex.minDamage + (ex.damage - ex.minDamage) * t);

    const dir = dist > 0.001
      ? delta.normalize()
      : new THREE.Vector3(0, 1, 0);
    dir.y += ex.upBias; // launch people up as well as away
    dir.normalize();

    const force = ex.knockback * t;
    return {
      damage,
      push: [dir.x * force, dir.y * force, dir.z * force],
    };
  }

  _occluded(from, to, dist) {
    const dir = to.clone().sub(from).normalize();
    this._ray.set(from, dir);
    this._ray.near = 0;
    this._ray.far = dist - 0.3;
    return this._ray.intersectObjects(this.worldMeshes, false).length > 0;
  }

  /** Remote clients call this when the owner reports a detonation. */
  detonateRemote(pid, at, type, audioInfo) {
    const proj = this.live.get(pid);
    if (proj) {
      proj.dead = true;
      this.live.delete(pid);
      this.scene.remove(proj.mesh);
      disposeTree(proj.mesh);
    }
    const def = PROJECTILES[type] ?? PROJECTILES.rocket;
    this.spawnExplosionEffect(toVec(at), def.explosion.radius);
    return def;
  }

  // -------------------------------------------------------------------------
  // Visuals
  // -------------------------------------------------------------------------

  _buildMesh(type) {
    const s = this._shared;
    if (type === 'rocket') {
      const g = new THREE.Group();
      const body = new THREE.Mesh(s.rocketBody, s.rocketMat);
      body.rotation.x = Math.PI / 2;
      g.add(body);
      const flame = new THREE.Sprite(s.flameMat.clone());
      flame.scale.setScalar(0.55);
      flame.position.z = 0.28;
      g.add(flame);
      return g;
    }
    return new THREE.Mesh(s.grenadeBody, s.grenadeMat);
  }

  spawnExplosionEffect(at, radius) {
    // Expanding additive shell + a bright flash light. Two cheap objects read as
    // an explosion far better than a big particle budget.
    const shell = new THREE.Mesh(this._shared.boomGeo, this._shared.boomMat.clone());
    shell.position.copy(at);
    shell.scale.setScalar(0.4);
    this.scene.add(shell);

    const light = new THREE.PointLight(0xffb050, 40, radius * 4, 2);
    light.position.copy(at);
    this.scene.add(light);

    this.effects.push({ shell, light, life: 0.45, maxLife: 0.45, radius });
  }

  _updateEffects(dt) {
    for (let i = this.effects.length - 1; i >= 0; i--) {
      const e = this.effects[i];
      e.life -= dt;
      if (e.life <= 0) {
        this.scene.remove(e.shell);
        this.scene.remove(e.light);
        e.shell.material.dispose();
        this.effects.splice(i, 1);
        continue;
      }
      const t = 1 - e.life / e.maxLife;
      e.shell.scale.setScalar(0.4 + t * e.radius * 1.15);
      e.shell.material.opacity = (1 - t) * 0.7;
      e.light.intensity = (1 - t) ** 2 * 40;
    }
  }

  /**
   * Remove every projectile and blast effect, everyone's.
   *
   * Used on a map change: a rocket mid-flight belongs to a level that no longer
   * exists, and its owner is about to be teleported somewhere else anyway.
   */
  clearAll() {
    for (const proj of this.live.values()) {
      this.scene.remove(proj.mesh);
      disposeTree(proj.mesh);
    }
    this.live.clear();

    for (const e of this.effects) {
      this.scene.remove(e.shell);
      this.scene.remove(e.light);
      e.shell.material.dispose();
    }
    this.effects.length = 0;
  }

  /** Remove everything, e.g. on respawn. */
  clearMine(ownerId) {
    for (const proj of [...this.live.values()]) {
      if (proj.owner !== ownerId) continue;
      this.live.delete(proj.pid);
      this.scene.remove(proj.mesh);
      disposeTree(proj.mesh);
    }
  }
}

// Geometry and materials shared across every projectile instance. Creating
// these per rocket would churn GPU buffers for no reason.
function buildSharedAssets() {
  return {
    rocketBody: new THREE.CylinderGeometry(0.075, 0.075, 0.42, 8),
    rocketMat: new THREE.MeshStandardMaterial({ color: 0xd8d2c4, roughness: 0.5, metalness: 0.3 }),
    grenadeBody: new THREE.IcosahedronGeometry(0.13, 0),
    grenadeMat: new THREE.MeshStandardMaterial({ color: 0x3f4a35, roughness: 0.75, metalness: 0.2 }),
    flameMat: new THREE.SpriteMaterial({
      color: 0xffb060, transparent: true, opacity: 0.9,
      blending: THREE.AdditiveBlending, depthWrite: false,
    }),
    boomGeo: new THREE.SphereGeometry(1, 16, 12),
    boomMat: new THREE.MeshBasicMaterial({
      color: 0xffa050, transparent: true, opacity: 0.7,
      blending: THREE.AdditiveBlending, depthWrite: false,
    }),
  };
}

function toVec(v) {
  return v?.isVector3 ? v.clone() : new THREE.Vector3(v[0], v[1], v[2]);
}

function disposeTree(root) {
  root.traverse?.((o) => {
    if (o.material && o.material !== undefined && o.material.dispose && o.isSprite) o.material.dispose();
  });
}
