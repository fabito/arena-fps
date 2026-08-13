// ---------------------------------------------------------------------------
// weapon.js
//
// Hitscan rifle: fire rate, magazine, reload, recoil, and the raycast that
// decides what you hit.
//
// "Hitscan" means the bullet has no travel time — we cast a ray from the camera
// and whatever it touches first is hit, this frame. That's how most rifles in
// most shooters work. Projectiles with travel time are a different (harder)
// problem because they need their own network sync.
// ---------------------------------------------------------------------------

import * as THREE from 'three';
import { WEAPON } from './shared.js';

const SHOT_INTERVAL_MS = 60_000 / WEAPON.roundsPerMinute;

export class Weapon {
  /**
   * @param {THREE.PerspectiveCamera} camera
   * @param {THREE.Scene} scene
   * @param {THREE.Mesh[]} worldMeshes  static geometry for bullet stops
   */
  constructor(camera, scene, worldMeshes) {
    this.camera = camera;
    this.scene = scene;
    this.worldMeshes = worldMeshes;

    this.ammo = WEAPON.magazine;
    this.reloading = false;
    this.reloadEndsAt = 0;
    this._lastShotAt = 0;

    this.raycaster = new THREE.Raycaster();
    this.raycaster.far = WEAPON.range;

    this._tracers = [];
    this._impacts = [];

    this._buildViewModel();
  }

  // -------------------------------------------------------------------------
  // View model: the gun you see in first person.
  //
  // Parented to the camera, so it inherits look rotation for free. Rendered by
  // a SECOND camera with a narrow FOV in main.js — that's the standard trick
  // that stops your own weapon from clipping through walls.
  // -------------------------------------------------------------------------
  _buildViewModel() {
    this.viewModel = new THREE.Group();

    // Keep metalness low. A metallic PBR material reflects its environment, and
    // with no environment map to reflect there is nothing to see — the mesh
    // renders almost black no matter how many lights you add. Either ship an
    // env map (see PMREMGenerator) or stay mostly dielectric, as here.
    const metal = new THREE.MeshStandardMaterial({ color: 0x7c8794, roughness: 0.5, metalness: 0.25 });
    const grip = new THREE.MeshStandardMaterial({ color: 0x41474f, roughness: 0.85, metalness: 0.08 });

    const receiver = new THREE.Mesh(new THREE.BoxGeometry(0.09, 0.1, 0.42), metal);
    receiver.position.set(0, 0, -0.2);
    this.viewModel.add(receiver);

    const barrel = new THREE.Mesh(new THREE.CylinderGeometry(0.017, 0.017, 0.34, 10), metal);
    barrel.rotation.x = Math.PI / 2;
    barrel.position.set(0, 0.012, -0.55);
    this.viewModel.add(barrel);

    const mag = new THREE.Mesh(new THREE.BoxGeometry(0.06, 0.17, 0.09), grip);
    mag.position.set(0, -0.12, -0.16);
    this.viewModel.add(mag);

    const stock = new THREE.Mesh(new THREE.BoxGeometry(0.055, 0.085, 0.22), grip);
    stock.position.set(0, -0.015, 0.1);
    this.viewModel.add(stock);

    const sight = new THREE.Mesh(new THREE.BoxGeometry(0.02, 0.045, 0.02), grip);
    sight.position.set(0, 0.075, -0.34);
    this.viewModel.add(sight);

    // Muzzle flash light + sprite, both off until a shot fires.
    this.muzzleLight = new THREE.PointLight(0xffcc66, 0, 5, 2);
    this.muzzleLight.position.set(0, 0.012, -0.74);
    this.viewModel.add(this.muzzleLight);

    this.muzzleFlash = new THREE.Sprite(new THREE.SpriteMaterial({
      color: 0xffd88a, transparent: true, opacity: 0,
      blending: THREE.AdditiveBlending, depthWrite: false,
    }));
    this.muzzleFlash.position.set(0, 0.012, -0.76);
    this.muzzleFlash.scale.setScalar(0.15);
    this.viewModel.add(this.muzzleFlash);

    // Resting pose, lower-right of the screen.
    //
    // The number that matters is the distance from the camera to the NEAREST
    // point of the model, not the model's size. This mesh is ~0.9 deep, so at
    // z=-1.0 its back end sits ~0.7 from the eye; combined with the 45deg view
    // FOV that puts it at roughly 40% of screen height, which is the normal
    // range for an FPS view model. Park it any closer and perspective blows it
    // up into a wall of grey no matter how small you scale it.
    this._restPosition = new THREE.Vector3(0.26, -0.2, -1.0);
    this.viewModel.position.copy(this._restPosition);
    this.viewModel.scale.setScalar(0.7);

    // Animation state, all decayed back to zero every frame.
    this._kick = 0;      // backward push along +Z
    this._climb = 0;     // muzzle rise
    this._swayX = 0;
    this._swayY = 0;
    this._reloadTilt = 0;
  }

  get canFire() {
    return !this.reloading && this.ammo > 0;
  }

  get isEmpty() {
    return this.ammo === 0;
  }

  /**
   * Attempt to fire.
   * @param {import('./player.js').Player} player
   * @param {import('./remote.js').RemotePlayer[]} remotes
   * @returns {null | {from:THREE.Vector3, to:THREE.Vector3, hitPlayer:{id:number,headshot:boolean,damage:number}|null}}
   */
  tryFire(player, remotes, now = performance.now()) {
    if (this.reloading) return null;
    if (this.ammo <= 0) return null;
    if (now - this._lastShotAt < SHOT_INTERVAL_MS) return null;

    this._lastShotAt = now;
    this.ammo--;

    // --- build the ray ------------------------------------------------------
    const origin = this.camera.position.clone();
    const direction = new THREE.Vector3(0, 0, -1).applyQuaternion(this.camera.quaternion);

    // Spread: nudge the direction inside a small random cone. Without this,
    // full-auto is a laser beam and there's no reason to burst-fire.
    if (WEAPON.spread > 0) {
      const angle = Math.random() * Math.PI * 2;
      // sqrt gives a uniform disc; without it shots cluster at the centre.
      const radius = Math.sqrt(Math.random()) * WEAPON.spread;
      const right = new THREE.Vector3(1, 0, 0).applyQuaternion(this.camera.quaternion);
      const up = new THREE.Vector3(0, 1, 0).applyQuaternion(this.camera.quaternion);
      direction
        .addScaledVector(right, Math.cos(angle) * radius)
        .addScaledVector(up, Math.sin(angle) * radius)
        .normalize();
    }

    this.raycaster.set(origin, direction);

    // --- collect candidate targets -----------------------------------------
    const playerMeshes = [];
    for (const r of remotes) playerMeshes.push(...r.hitTargets());

    const hits = this.raycaster.intersectObjects([...playerMeshes, ...this.worldMeshes], false);

    let endPoint = origin.clone().addScaledVector(direction, WEAPON.range);
    let hitPlayer = null;
    let impactNormal = null;

    if (hits.length > 0) {
      // intersectObjects returns hits sorted by distance, so [0] is the first
      // thing the bullet meets — this is what makes walls block shots.
      const hit = hits[0];
      endPoint = hit.point.clone();
      impactNormal = hit.face?.normal ?? null;

      const targetId = hit.object.userData.playerId;
      if (targetId !== undefined) {
        const headshot = hit.object.userData.hitZone === 'head';
        hitPlayer = {
          id: targetId,
          headshot,
          damage: Math.round(WEAPON.damage * (headshot ? WEAPON.headshotMultiplier : 1)),
        };
      }
    }

    // --- feedback -----------------------------------------------------------
    this._spawnTracer(origin, endPoint, direction);
    if (!hitPlayer && impactNormal) this._spawnImpact(endPoint, impactNormal);

    this._kick = 0.055;
    this._climb = 0.05;
    this.muzzleLight.intensity = 6;
    this.muzzleFlash.material.opacity = 0.9;
    this.muzzleFlash.material.rotation = Math.random() * Math.PI;
    this.muzzleFlash.scale.setScalar(0.26 + Math.random() * 0.1);

    player.addRecoil(
      WEAPON.recoilKick,
      (Math.random() - 0.5) * WEAPON.recoilKick * 0.7,
    );

    return { from: origin, to: endPoint, hitPlayer };
  }

  startReload(now = performance.now()) {
    if (this.reloading || this.ammo === WEAPON.magazine) return false;
    this.reloading = true;
    this.reloadEndsAt = now + WEAPON.reloadMs;
    return true;
  }

  update(dt, player, now = performance.now()) {
    // --- reload completion --------------------------------------------------
    if (this.reloading && now >= this.reloadEndsAt) {
      this.reloading = false;
      this.ammo = WEAPON.magazine;
    }

    // --- view model animation ----------------------------------------------
    const decay = Math.exp(-14 * dt);
    this._kick *= decay;
    this._climb *= decay;
    this.muzzleLight.intensity *= Math.exp(-30 * dt);
    this.muzzleFlash.material.opacity *= Math.exp(-34 * dt);

    // Sway: the gun lags behind the camera when you turn. Purely cosmetic, and
    // one of the biggest contributors to a weapon feeling like it has weight.
    const look = { x: player.recoilYaw, y: player.recoilPitch };
    const speed = Math.hypot(player.velocity.x, player.velocity.z);
    const targetSwayX = THREE.MathUtils.clamp(-look.x * 1.4, -0.05, 0.05);
    const targetSwayY = THREE.MathUtils.clamp(look.y * 1.4, -0.05, 0.05);
    const swayBlend = 1 - Math.exp(-10 * dt);
    this._swayX += (targetSwayX - this._swayX) * swayBlend;
    this._swayY += (targetSwayY - this._swayY) * swayBlend;

    // Reload animation: dip the weapon out of view and tilt it.
    const targetTilt = this.reloading ? 1 : 0;
    this._reloadTilt += (targetTilt - this._reloadTilt) * (1 - Math.exp(-11 * dt));

    // Walk bob, in sync-ish with the player's own bob.
    const bobT = now * 0.006;
    const bobScale = player.onGround ? Math.min(speed / 7.2, 1) : 0;
    const bobX = Math.cos(bobT) * 0.012 * bobScale;
    const bobY = Math.abs(Math.sin(bobT)) * 0.01 * bobScale;

    this.viewModel.position.set(
      this._restPosition.x + this._swayX + bobX,
      this._restPosition.y + this._swayY - bobY - this._reloadTilt * 0.14,
      this._restPosition.z + this._kick,
    );
    // Yaw the weapon slightly inward so it reads as held, not floating
    // parallel to the view axis.
    this.viewModel.rotation.set(
      this._climb * 3 + this._reloadTilt * 0.5,
      -0.08 + this._swayX * 2,
      this._reloadTilt * 0.35,
    );

    this._updateTracers(dt);
    this._updateImpacts(dt);
  }

  // -------------------------------------------------------------------------
  // Tracers: a stretched additive line marking the bullet path, alive ~60ms.
  // Without any visual, hitscan weapons feel like nothing is leaving the gun.
  // -------------------------------------------------------------------------
  _spawnTracer(from, to, direction) {
    const length = from.distanceTo(to);
    if (length < 0.5) return;

    const geometry = new THREE.CylinderGeometry(0.012, 0.012, length, 5, 1, true);
    const material = new THREE.MeshBasicMaterial({
      color: 0xffe6a0, transparent: true, opacity: 0.75,
      blending: THREE.AdditiveBlending, depthWrite: false,
    });
    const mesh = new THREE.Mesh(geometry, material);

    // Cylinders are built along +Y, so aim it at the target and shift to the
    // midpoint.
    mesh.position.copy(from).addScaledVector(direction, length / 2);
    mesh.quaternion.setFromUnitVectors(new THREE.Vector3(0, 1, 0), direction);

    this.scene.add(mesh);
    this._tracers.push({ mesh, life: 0.06, maxLife: 0.06 });
  }

  /** Public: draw a tracer for someone ELSE's shot, from a network message. */
  spawnRemoteTracer(fromArr, toArr) {
    const from = new THREE.Vector3(...fromArr);
    const to = new THREE.Vector3(...toArr);
    const direction = to.clone().sub(from).normalize();
    this._spawnTracer(from, to, direction);
  }

  _updateTracers(dt) {
    for (let i = this._tracers.length - 1; i >= 0; i--) {
      const t = this._tracers[i];
      t.life -= dt;
      if (t.life <= 0) {
        this.scene.remove(t.mesh);
        t.mesh.geometry.dispose();
        t.mesh.material.dispose();
        this._tracers.splice(i, 1);
      } else {
        t.mesh.material.opacity = 0.75 * (t.life / t.maxLife);
      }
    }
  }

  // -------------------------------------------------------------------------
  // Impact decals: a small disc on the surface you shot, fading out.
  // -------------------------------------------------------------------------
  _spawnImpact(point, normal) {
    const geometry = new THREE.CircleGeometry(0.06, 8);
    const material = new THREE.MeshBasicMaterial({
      color: 0x1a1410, transparent: true, opacity: 0.85,
      depthWrite: false, side: THREE.DoubleSide,
    });
    const mesh = new THREE.Mesh(geometry, material);
    mesh.position.copy(point).addScaledVector(normal, 0.012); // avoid z-fighting
    mesh.lookAt(point.clone().add(normal));
    this.scene.add(mesh);
    this._impacts.push({ mesh, life: 4, maxLife: 4 });

    // Hard cap so a long match doesn't accumulate thousands of decals.
    if (this._impacts.length > 60) {
      const oldest = this._impacts.shift();
      this.scene.remove(oldest.mesh);
      oldest.mesh.geometry.dispose();
      oldest.mesh.material.dispose();
    }
  }

  _updateImpacts(dt) {
    for (let i = this._impacts.length - 1; i >= 0; i--) {
      const d = this._impacts[i];
      d.life -= dt;
      if (d.life <= 0) {
        this.scene.remove(d.mesh);
        d.mesh.geometry.dispose();
        d.mesh.material.dispose();
        this._impacts.splice(i, 1);
      } else if (d.life < 1) {
        d.mesh.material.opacity = 0.85 * d.life;
      }
    }
  }

  resetForSpawn() {
    this.ammo = WEAPON.magazine;
    this.reloading = false;
    this._kick = this._climb = 0;
  }
}
