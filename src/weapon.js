// ---------------------------------------------------------------------------
// weapon.js
//
// The player's loadout: switching, per-weapon ammo, reloads, scoping, and the
// firing logic for both hitscan and projectile weapons.
//
// SLOTS BELONG TO THE SORCERER, NOT TO THE WEAPON.
//
// Each sorcerer carries two of the seven weapons (see `loadout` in
// sorcerers.js), so "slot 1" is Maki's cursed tool and Nobara's sniper. That is
// why nothing here reads `WEAPONS[id].slot` any more: a slot is a position in
// `this.slots`, and WEAPON_ORDER survives only as the WIRE CODE for a weapon,
// which still has to be global because two players' slot 1 differ.
//
// Everything here is driven by the WEAPONS table in shared.js. There are no
// per-weapon branches in the firing code — only in `_buildViewModel`, where the
// shapes genuinely differ. Adding a seventh weapon should mean adding a table
// entry and nothing else.
//
// "Hitscan" means the bullet has no travel time: cast a ray, whatever it touches
// first is hit, this frame. Projectile weapons hand off to projectiles.js.
// ---------------------------------------------------------------------------

import * as THREE from 'three';
import {
  WEAPONS, WEAPON_ORDER, PROJECTILES, shotInterval, falloffMultiplier,
} from './shared.js';

export class Loadout {
  /**
   * @param {THREE.PerspectiveCamera} camera
   * @param {THREE.Scene} scene world scene, for tracers and decals
   * @param {THREE.Mesh[]} worldMeshes static geometry that stops bullets
   * @param {string[]} [slots] the weapons this character carries, in key order
   */
  constructor(camera, scene, worldMeshes, slots = ['rifle', 'smg']) {
    this.camera = camera;
    this.scene = scene;
    this.worldMeshes = worldMeshes;

    /** @type {string[]} what we carry; index + 1 is the number key. */
    this.slots = slots.filter((id) => WEAPONS[id]);

    /**
     * Damage multipliers from the sorcerer's passive and ultimate. Plain fields,
     * written by main.js each frame, so the firing code below stays unaware that
     * cursed energy exists at all.
     */
    this.damageScale = 1;
    this.headshotScale = 1;

    /** @type {Record<string,{mag:number,reserve:number}>} */
    this.ammo = {};
    for (const id of WEAPON_ORDER) this.ammo[id] = freshAmmo(id);

    this.currentId = this.slots[0];
    this.previousId = this.slots[1] ?? this.slots[0];

    this.reloading = false;
    this.reloadEndsAt = 0;
    this.scoped = false;

    // Switching runs in two halves: lower the old weapon, raise the new one.
    this.switching = false;
    this._switchEndsAt = 0;
    this._switchSwapAt = 0;
    this._pendingId = null;

    this._lastShotAt = -Infinity;
    this._triggerDown = false;
    this._freshPress = false;

    this.raycaster = new THREE.Raycaster();

    this._tracers = [];
    this._impacts = [];

    // --- view models ------------------------------------------------------
    this.viewGroup = new THREE.Group();
    /** @type {Record<string, THREE.Group>} */
    this.viewModels = {};
    for (const id of WEAPON_ORDER) {
      const vm = this._buildViewModel(id);
      vm.visible = id === this.currentId;
      this.viewModels[id] = vm;
      this.viewGroup.add(vm);
    }

    // Animation state, all decayed toward zero every frame.
    this._kick = 0;
    this._climb = 0;
    this._swayX = 0;
    this._swayY = 0;
    this._reloadTilt = 0;
    this._lowered = 0; // 0 = up, 1 = fully out of frame
  }

  // -------------------------------------------------------------------------
  // Queries
  // -------------------------------------------------------------------------

  /** @returns {object} the active WEAPONS entry */
  get def() { return WEAPONS[this.currentId]; }
  get mag() { return this.ammo[this.currentId].mag; }
  get reserve() { return this.ammo[this.currentId].reserve; }
  get isEmpty() { return !this.def.melee && this.mag === 0; }
  get canScope() { return !!this.def.scope; }
  get busy() { return this.switching || this.reloading; }

  /** True if this weapon has nothing left anywhere. Melee never runs out. */
  get isDry() { return !this.def.melee && this.mag === 0 && this.reserve === 0; }

  /** Current spread in radians, accounting for the scope. */
  get spread() {
    const def = this.def;
    if (this.scoped && def.scope) return def.scope.spread;
    return def.spread ?? 0;
  }

  // -------------------------------------------------------------------------
  // Switching
  // -------------------------------------------------------------------------

  /**
   * Replace what we're carrying. Called when a sorcerer is chosen, which is
   * always between lives — never mid-fight.
   * @param {string[]} slots
   */
  setSlots(slots) {
    const next = slots.filter((id) => WEAPONS[id]);
    if (next.length === 0) return;
    this.slots = next;
    this.resetForSpawn();
  }

  /** @returns {boolean} whether a switch actually started */
  switchTo(id, now = performance.now()) {
    if (!this.slots.includes(id) || id === this.currentId || this.switching) return false;

    this.previousId = this.currentId;
    this._pendingId = id;
    this.switching = true;
    this.reloading = false; // switching cancels a reload, as it should
    this.setScoped(false);

    // Lower for 45% of the time, swap at the bottom, raise for the rest.
    const ms = WEAPONS[id].switchMs ?? 350;
    this._switchSwapAt = now + ms * 0.45;
    this._switchEndsAt = now + ms;
    return true;
  }

  /** @param {number} slot 1-based, and within THIS character's kit. */
  selectSlot(slot, now) {
    const id = this.slots[slot - 1];
    return id ? this.switchTo(id, now) : false;
  }

  /** Mouse wheel. Skips nothing — empty weapons are still selectable. */
  cycle(direction, now) {
    const i = this.slots.indexOf(this.currentId);
    const n = this.slots.length;
    const next = this.slots[(i + (direction > 0 ? 1 : -1) + n) % n];
    return this.switchTo(next, now);
  }

  selectLast(now) {
    return this.switchTo(this.previousId, now);
  }

  // -------------------------------------------------------------------------
  // Scope
  // -------------------------------------------------------------------------

  /** @returns {boolean} whether the scope state changed */
  setScoped(want) {
    const can = want && this.canScope && !this.switching && !this.reloading;
    const next = !!can;
    if (next === this.scoped) return false;
    this.scoped = next;
    return true;
  }

  // -------------------------------------------------------------------------
  // Trigger
  // -------------------------------------------------------------------------

  /**
   * Semi-automatic weapons need to know about the *edge*, not the held state,
   * or the shotgun and sniper would fire as fast as their RPM allows while you
   * hold the button.
   */
  setTrigger(down) {
    if (down && !this._triggerDown) this._freshPress = true;
    this._triggerDown = down;
  }

  // -------------------------------------------------------------------------
  // Firing
  // -------------------------------------------------------------------------

  /**
   * @param {import('./player.js').Player} player
   * @param {import('./remote.js').RemotePlayer[]} remotes
   * @returns {null | object} a shot descriptor, see the two branches below
   */
  tryFire(player, remotes, now = performance.now()) {
    const def = this.def;

    if (this.switching || this.reloading) { this._freshPress = false; return null; }
    if (!def.melee && this.mag <= 0) { this._freshPress = false; return null; }
    if (now - this._lastShotAt < shotInterval(def)) return null;

    // Semi-auto requires a fresh click; full-auto fires while held.
    if (!def.automatic) {
      if (!this._freshPress) return null;
      this._freshPress = false;
    }

    this._lastShotAt = now;
    if (!def.melee) this.ammo[this.currentId].mag--;

    this._kick = def.kind === 'projectile' ? 0.1 : 0.045 + def.recoilKick;
    this._climb = 0.035 + def.recoilKick;
    player.addRecoil(def.recoilKick, (Math.random() - 0.5) * def.recoilKick * 0.7);

    return def.kind === 'projectile'
      ? this._fireProjectile(def)
      : this._fireHitscan(def, remotes);
  }

  /**
   * Projectile weapons don't resolve anything here — they just describe the
   * object to spawn. projectiles.js owns everything after that.
   */
  _fireProjectile(def) {
    const pdef = PROJECTILES[def.projectile];
    const forward = new THREE.Vector3(0, 0, -1).applyQuaternion(this.camera.quaternion);

    // Spawn slightly ahead of the eye so the projectile isn't born inside our
    // own collision volume (which would detonate a rocket in your face).
    const origin = this.camera.position.clone().addScaledVector(forward, 0.6);
    const velocity = forward.clone().multiplyScalar(pdef.speed);

    // Grenades get an upward lift so a level throw arcs instead of drilling
    // straight into the floor.
    if (pdef.throwLift) velocity.y += pdef.throwLift;

    this._flash(def);

    return {
      kind: 'projectile',
      weaponId: def.id,
      type: def.projectile,
      origin,
      velocity,
    };
  }

  _fireHitscan(def, remotes) {
    const origin = this.camera.position.clone();
    const baseDir = new THREE.Vector3(0, 0, -1).applyQuaternion(this.camera.quaternion);
    const right = new THREE.Vector3(1, 0, 0).applyQuaternion(this.camera.quaternion);
    const up = new THREE.Vector3(0, 1, 0).applyQuaternion(this.camera.quaternion);

    const playerMeshes = [];
    for (const r of remotes) playerMeshes.push(...r.hitTargets());
    const targets = [...playerMeshes, ...this.worldMeshes];

    this.raycaster.far = def.range;

    const tos = [];
    const impacts = [];
    /** @type {Map<number,{id:number,damage:number,headshot:boolean}>} */
    const perTarget = new Map();

    const spread = this.spread;

    for (let i = 0; i < def.pellets; i++) {
      const dir = baseDir.clone();
      if (spread > 0) {
        const angle = Math.random() * Math.PI * 2;
        // sqrt gives a uniform disc; without it pellets bunch at the centre.
        const radius = Math.sqrt(Math.random()) * spread;
        dir.addScaledVector(right, Math.cos(angle) * radius)
          .addScaledVector(up, Math.sin(angle) * radius)
          .normalize();
      }

      this.raycaster.set(origin, dir);
      const hits = this.raycaster.intersectObjects(targets, false);

      let end = origin.clone().addScaledVector(dir, def.range);
      if (hits.length > 0) {
        // Sorted by distance, so [0] is the first thing the pellet meets. This
        // is what makes walls block shots.
        const hit = hits[0];
        end = hit.point.clone();

        const targetId = hit.object.userData.playerId;
        if (targetId !== undefined) {
          const headshot = hit.object.userData.hitZone === 'head';
          const mult = falloffMultiplier(def, hit.distance);
          // The sorcerer's multipliers land here and nowhere else, so every
          // weapon inherits them without knowing they exist.
          const dmg = def.damage
            * (headshot ? def.headshotMultiplier * this.headshotScale : 1)
            * mult * this.damageScale;

          // Aggregate per victim: one shotgun blast should be ONE damage
          // message, not nine.
          const prev = perTarget.get(targetId);
          if (prev) {
            prev.damage += dmg;
            prev.headshot = prev.headshot || headshot;
          } else {
            perTarget.set(targetId, { id: targetId, damage: dmg, headshot });
          }
        } else if (hit.face) {
          impacts.push({ point: end.clone(), normal: hit.face.normal.clone() });
        }
      }
      tos.push(end);
      this._spawnTracer(origin, end, dir, def);
    }

    for (const h of perTarget.values()) h.damage = Math.max(1, Math.round(h.damage));

    this._flash(def);

    return {
      kind: 'hitscan',
      weaponId: def.id,
      from: origin,
      tos,
      hits: [...perTarget.values()],
      impacts,
    };
  }

  _flash(def) {
    const scale = def.kind === 'projectile' ? 1.6 : (def.sound?.level ?? 1);
    const vm = this.viewModels[this.currentId];
    if (vm.userData.muzzleLight) vm.userData.muzzleLight.intensity = 6 * scale;
    if (vm.userData.muzzleFlash) {
      const m = vm.userData.muzzleFlash;
      m.material.opacity = 0.9;
      m.material.rotation = Math.random() * Math.PI;
      m.scale.setScalar((0.24 + Math.random() * 0.1) * scale);
    }
  }

  // -------------------------------------------------------------------------
  // Reloading
  // -------------------------------------------------------------------------

  startReload(now = performance.now()) {
    if (this.reloading || this.switching || this.def.melee) return false;
    const a = this.ammo[this.currentId];
    if (a.mag >= this.def.magazine) return false;
    if (a.reserve <= 0) return false;

    this.reloading = true;
    this.setScoped(false);
    this.reloadEndsAt = now + this.def.reloadMs;
    return true;
  }

  _finishReload() {
    const a = this.ammo[this.currentId];
    const need = this.def.magazine - a.mag;
    const take = Math.min(need, a.reserve);
    a.mag += take;
    a.reserve -= take;
    this.reloading = false;
  }

  // -------------------------------------------------------------------------
  // Per-frame
  // -------------------------------------------------------------------------

  update(dt, player, now = performance.now()) {
    // --- switching --------------------------------------------------------
    if (this.switching) {
      if (this._pendingId && now >= this._switchSwapAt) {
        this.viewModels[this.currentId].visible = false;
        this.currentId = this._pendingId;
        this.viewModels[this.currentId].visible = true;
        this._pendingId = null;
      }
      if (now >= this._switchEndsAt) this.switching = false;
    }

    // --- reload completion ------------------------------------------------
    if (this.reloading && now >= this.reloadEndsAt) this._finishReload();

    // --- animation --------------------------------------------------------
    const decay = Math.exp(-14 * dt);
    this._kick *= decay;
    this._climb *= decay;

    const vm = this.viewModels[this.currentId];
    if (vm.userData.muzzleLight) vm.userData.muzzleLight.intensity *= Math.exp(-30 * dt);
    if (vm.userData.muzzleFlash) {
      vm.userData.muzzleFlash.material.opacity *= Math.exp(-34 * dt);
    }

    // Sway lags the camera, which is most of what gives a weapon weight.
    const speed = Math.hypot(player.velocity.x, player.velocity.z);
    const targetSwayX = THREE.MathUtils.clamp(-player.recoilYaw * 1.4, -0.05, 0.05);
    const targetSwayY = THREE.MathUtils.clamp(player.recoilPitch * 1.4, -0.05, 0.05);
    const swayBlend = 1 - Math.exp(-10 * dt);
    this._swayX += (targetSwayX - this._swayX) * swayBlend;
    this._swayY += (targetSwayY - this._swayY) * swayBlend;

    const targetTilt = this.reloading ? 1 : 0;
    this._reloadTilt += (targetTilt - this._reloadTilt) * (1 - Math.exp(-11 * dt));

    // Lower the weapon out of frame mid-switch, and hide it entirely when
    // scoped (the scope overlay replaces it).
    let targetLower = 0;
    if (this.switching) {
      const half = (this._switchEndsAt - this._switchSwapAt) || 1;
      targetLower = now < this._switchSwapAt
        ? 1 - Math.max(0, (this._switchSwapAt - now) / half)
        : Math.max(0, (this._switchEndsAt - now) / half);
      targetLower = THREE.MathUtils.clamp(targetLower, 0, 1);
    }
    this._lowered += (targetLower - this._lowered) * (1 - Math.exp(-22 * dt));

    const bobT = now * 0.006;
    const bobScale = player.onGround ? Math.min(speed / 7.2, 1) : 0;
    const bobX = Math.cos(bobT) * 0.012 * bobScale;
    const bobY = Math.abs(Math.sin(bobT)) * 0.01 * bobScale;

    const rest = vm.userData.rest;
    this.viewGroup.visible = !this.scoped;
    this.viewGroup.position.set(
      rest.x + this._swayX + bobX,
      rest.y + this._swayY - bobY - this._reloadTilt * 0.14 - this._lowered * 0.55,
      rest.z + this._kick,
    );
    this.viewGroup.rotation.set(
      this._climb * 3 + this._reloadTilt * 0.5 + this._lowered * 0.8,
      -0.08 + this._swayX * 2,
      this._reloadTilt * 0.35,
    );

    this._updateTracers(dt);
    this._updateImpacts(dt);
  }

  resetForSpawn() {
    for (const id of WEAPON_ORDER) this.ammo[id] = freshAmmo(id);
    this.viewModels[this.currentId].visible = false;
    this.currentId = this.slots[0];
    this.previousId = this.slots[1] ?? this.slots[0];
    this.viewModels[this.currentId].visible = true;
    this.reloading = false;
    this.switching = false;
    this._pendingId = null;
    this.scoped = false;
    this._kick = this._climb = 0;
    this._lastShotAt = -Infinity;
    this._freshPress = false;
  }

  // -------------------------------------------------------------------------
  // Tracers and decals
  // -------------------------------------------------------------------------

  _spawnTracer(from, to, direction, def) {
    const length = from.distanceTo(to);
    if (length < 0.5) return;

    const thickness = def?.id === 'sniper' ? 0.02 : def?.pellets > 1 ? 0.008 : 0.012;
    const geometry = new THREE.CylinderGeometry(thickness, thickness, length, 5, 1, true);
    const material = new THREE.MeshBasicMaterial({
      color: 0xffe6a0, transparent: true, opacity: 0.75,
      blending: THREE.AdditiveBlending, depthWrite: false,
    });
    const mesh = new THREE.Mesh(geometry, material);
    // Cylinders are built along +Y: aim it, then shift to the midpoint.
    mesh.position.copy(from).addScaledVector(direction, length / 2);
    mesh.quaternion.setFromUnitVectors(new THREE.Vector3(0, 1, 0), direction);

    this.scene.add(mesh);
    const life = def?.id === 'sniper' ? 0.11 : 0.06;
    this._tracers.push({ mesh, life, maxLife: life });
  }

  /** Draw tracers for someone else's shot, from a network message. */
  spawnRemoteTracer(fromArr, tosArr, weaponId) {
    const def = WEAPONS[weaponId];
    const from = new THREE.Vector3(...fromArr);
    for (const toArr of tosArr) {
      const to = new THREE.Vector3(...toArr);
      const dir = to.clone().sub(from).normalize();
      this._spawnTracer(from, to, dir, def);
    }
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

  spawnImpact(point, normal) {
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

    // Hard cap: a long match shouldn't accumulate thousands of decals.
    if (this._impacts.length > 80) {
      const oldest = this._impacts.shift();
      this.scene.remove(oldest.mesh);
      oldest.mesh.geometry.dispose();
      oldest.mesh.material.dispose();
    }
  }

  /**
   * Drop every tracer and bullet decal.
   *
   * Called on a map change: decals are positioned in world space against
   * geometry that no longer exists, so without this you get bullet holes
   * hanging in mid-air over the new level.
   */
  clearWorldEffects() {
    for (const list of [this._tracers, this._impacts]) {
      for (const item of list) {
        this.scene.remove(item.mesh);
        item.mesh.geometry.dispose();
        item.mesh.material.dispose();
      }
      list.length = 0;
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

  // -------------------------------------------------------------------------
  // View models
  //
  // Distances matter more than sizes here: the model's nearest face must sit
  // far enough from the camera that perspective doesn't blow it up. See the
  // comment on `rest` positions below.
  // -------------------------------------------------------------------------

  _buildViewModel(id) {
    const g = new THREE.Group();
    const metal = new THREE.MeshStandardMaterial({ color: 0x7c8794, roughness: 0.5, metalness: 0.25 });
    const dark = new THREE.MeshStandardMaterial({ color: 0x41474f, roughness: 0.85, metalness: 0.08 });
    const wood = new THREE.MeshStandardMaterial({ color: 0x6d5137, roughness: 0.8, metalness: 0.05 });

    const add = (geo, mat, x, y, z, rx = 0) => {
      const m = new THREE.Mesh(geo, mat);
      m.position.set(x, y, z);
      m.rotation.x = rx;
      g.add(m);
      return m;
    };
    const box = (w, h, d) => new THREE.BoxGeometry(w, h, d);
    const cyl = (r, len, seg = 10) => new THREE.CylinderGeometry(r, r, len, seg);

    let muzzleZ = -0.74;

    switch (id) {
      // A cursed tool: a dark three-section staff held across the view. It has
      // no barrel, so its "muzzle" flash sits at the head of the weapon, where
      // it reads as an impact rather than as a shot.
      case 'cursedtool': {
        const shaft = new THREE.MeshStandardMaterial({
          color: 0x2b2f36, roughness: 0.55, metalness: 0.45,
        });
        const band = new THREE.MeshStandardMaterial({
          color: 0xb9c2cc, roughness: 0.3, metalness: 0.8,
        });
        add(cyl(0.035, 0.5, 8), shaft, 0, -0.02, -0.1, Math.PI / 2);
        add(cyl(0.042, 0.05, 8), band, 0, -0.02, -0.3, Math.PI / 2);
        add(cyl(0.03, 0.34, 8), shaft, 0.02, 0.04, -0.5, Math.PI / 2.4);
        add(cyl(0.05, 0.04, 8), band, 0, -0.02, 0.13, Math.PI / 2);
        muzzleZ = -0.62;
        break;
      }

      case 'rifle':
        add(box(0.09, 0.1, 0.42), metal, 0, 0, -0.2);
        add(cyl(0.017, 0.34), metal, 0, 0.012, -0.55, Math.PI / 2);
        add(box(0.06, 0.17, 0.09), dark, 0, -0.12, -0.16);
        add(box(0.055, 0.085, 0.22), dark, 0, -0.015, 0.1);
        add(box(0.02, 0.045, 0.02), dark, 0, 0.075, -0.34);
        break;

      case 'smg':
        add(box(0.085, 0.11, 0.3), metal, 0, 0, -0.16);
        add(cyl(0.015, 0.16), metal, 0, 0.01, -0.38, Math.PI / 2);
        add(box(0.05, 0.2, 0.075), dark, 0, -0.14, -0.1);
        add(box(0.05, 0.07, 0.14), dark, 0, -0.01, 0.08);
        muzzleZ = -0.5;
        break;

      case 'shotgun':
        add(box(0.1, 0.11, 0.34), metal, 0, 0, -0.18);
        add(cyl(0.026, 0.46), metal, 0, 0.014, -0.6, Math.PI / 2);
        // pump
        add(box(0.075, 0.075, 0.14), wood, 0, -0.035, -0.46);
        add(box(0.06, 0.1, 0.24), wood, 0, -0.02, 0.11);
        muzzleZ = -0.86;
        break;

      case 'sniper':
        add(box(0.08, 0.1, 0.5), metal, 0, 0, -0.24);
        add(cyl(0.016, 0.62), metal, 0, 0.01, -0.8, Math.PI / 2);
        // scope body + rings
        add(cyl(0.032, 0.28, 12), dark, 0, 0.085, -0.34, Math.PI / 2);
        add(cyl(0.042, 0.03, 12), dark, 0, 0.085, -0.22, Math.PI / 2);
        add(box(0.06, 0.11, 0.26), wood, 0, -0.02, 0.14);
        add(box(0.05, 0.16, 0.08), dark, 0, -0.11, -0.14);
        muzzleZ = -1.12;
        break;

      case 'rocket':
        add(cyl(0.075, 0.9, 12), dark, 0, 0.01, -0.36, Math.PI / 2);
        add(cyl(0.095, 0.1, 12), metal, 0, 0.01, 0.06, Math.PI / 2);
        add(box(0.05, 0.14, 0.1), dark, 0, -0.1, -0.16);
        add(box(0.03, 0.06, 0.12), metal, 0.06, 0.08, -0.3);
        muzzleZ = -0.84;
        break;

      case 'grenade':
        add(new THREE.IcosahedronGeometry(0.075, 0), new THREE.MeshStandardMaterial({
          color: 0x3f4a35, roughness: 0.75, metalness: 0.2,
        }), 0.02, -0.02, -0.1);
        add(cyl(0.012, 0.05, 6), metal, 0.02, 0.05, -0.1);
        muzzleZ = -0.2;
        break;
    }

    // Muzzle flash light + sprite, tucked into userData so update() can find
    // them without knowing which weapon is active.
    const muzzleLight = new THREE.PointLight(0xffcc66, 0, 5, 2);
    muzzleLight.position.set(0, 0.012, muzzleZ);
    g.add(muzzleLight);

    const muzzleFlash = new THREE.Sprite(new THREE.SpriteMaterial({
      color: 0xffd88a, transparent: true, opacity: 0,
      blending: THREE.AdditiveBlending, depthWrite: false,
    }));
    muzzleFlash.position.set(0, 0.012, muzzleZ - 0.02);
    muzzleFlash.scale.setScalar(0.28);
    g.add(muzzleFlash);

    g.userData.muzzleLight = muzzleLight;
    g.userData.muzzleFlash = muzzleFlash;

    // Rest pose. What matters is the distance from the camera to the model's
    // NEAREST face, not the model's size: park it too close and perspective
    // turns it into a wall of grey however small you scale it. Longer weapons
    // therefore sit further back.
    const rest = id === 'sniper' || id === 'rocket'
      ? new THREE.Vector3(0.22, -0.2, -0.85)
      : id === 'grenade'
        ? new THREE.Vector3(0.26, -0.24, -0.6)
        : id === 'cursedtool'
          ? new THREE.Vector3(0.3, -0.26, -0.8)
          : new THREE.Vector3(0.26, -0.2, -1.0);
    g.userData.rest = rest;
    g.scale.setScalar(0.7);
    return g;
  }
}

/**
 * A full load for one weapon.
 *
 * Melee gets Infinity rather than a large number, so that every existing check
 * (`mag === 0`, `mag >= magazine`, `reserve <= 0`) reaches the right answer with
 * no extra branches. The HUD is the only place that has to render it, and it
 * prints an infinity sign.
 */
function freshAmmo(id) {
  const def = WEAPONS[id];
  return def.melee
    ? { mag: Infinity, reserve: Infinity }
    : { mag: def.magazine, reserve: def.reserve };
}
