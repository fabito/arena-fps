// ---------------------------------------------------------------------------
// player.js
//
// The local player: mouse-look, WASD movement, gravity, jumping, and AABB
// collision against the world.
//
// Two conventions worth knowing before reading on:
//
//   * `position` is the player's FEET, not their centre. Ground checks and
//     step-ups get much simpler when y=0 means "standing on the floor".
//
//   * Rotation is split. Yaw (left/right) lives on `this.yaw` and is applied to
//     movement; pitch (up/down) lives only on the camera. Never put pitch into
//     the movement basis or looking at the sky will slow you down.
// ---------------------------------------------------------------------------

import * as THREE from 'three';
import { PLAYER } from './shared.js';

const MAX_PITCH = Math.PI / 2 - 0.02; // just shy of straight up/down

/**
 * Contact tolerance.
 *
 * THREE.Box3.intersectsBox() reports exact touching as an intersection. That is
 * mathematically defensible and completely wrong for collision response: the
 * instant the horizontal push-out places you flush against a wall, every later
 * test says you are inside it, and the resolver "corrects" you by snapping to
 * one of its faces — which is how touching a 2.5m wall used to launch you onto
 * its roof.
 *
 * `overlaps()` below requires genuine interpenetration on all three axes, so
 * resting against a surface is contact, not collision.
 */
const EPS = 1e-3;

function overlaps(box, c) {
  return box.min.x < c.max.x - EPS && box.max.x > c.min.x + EPS
      && box.min.y < c.max.y - EPS && box.max.y > c.min.y + EPS
      && box.min.z < c.max.z - EPS && box.max.z > c.min.z + EPS;
}

// Scratch objects reused every frame. Allocating vectors inside a 60Hz loop is
// how you hand the garbage collector a reason to stutter your game.
const _box = new THREE.Box3();
const _probe = new THREE.Box3();
const _min = new THREE.Vector3();
const _max = new THREE.Vector3();

export class Player {
  /**
   * @param {THREE.PerspectiveCamera} camera
   * @param {import('./input.js').Input} input
   * @param {THREE.Box3[]} colliders
   */
  constructor(camera, input, colliders) {
    this.camera = camera;
    this.input = input;
    this.colliders = colliders;

    this.position = new THREE.Vector3(0, 0, 0);
    this.velocity = new THREE.Vector3(0, 0, 0);
    this.yaw = 0;
    this.pitch = 0;

    this.onGround = false;
    /**
     * Max health is per-sorcerer (Todo has 115), so it's an instance field, not
     * the constant. `setMaxHealth` is called when a character is chosen.
     */
    this.maxHealth = PLAYER.maxHealth;
    this.health = this.maxHealth;
    this.dead = false;

    /** Extra pitch/yaw from weapon recoil, decayed back toward zero. */
    this.recoilPitch = 0;
    this.recoilYaw = 0;

    /** Small vertical bob so walking feels like movement, not sliding. */
    this._bobPhase = 0;
    this._bobAmount = 0;

    /**
     * External multipliers, driven by the scope. Kept as plain fields rather
     * than the player reaching into the weapon, so movement code stays unaware
     * that scoping exists.
     */
    this.lookScale = 1;
    this.moveScale = 1;

    /**
     * Sorcerer multipliers, written by main.js every frame from cursed.js.
     *
     * Deliberately separate from `moveScale`: that one is the scope, and two
     * unrelated systems sharing one field is how you get a bug where unscoping
     * cancels a slow. They multiply.
     */
    this.speedScale = 1;
    this.jumpScale = 1;
    /** Passive incoming-damage multiplier (Gojo's Infinity, Maki's toughness). */
    this.damageTakenScale = 1;

    /**
     * A sealed domain's barrier, written by main.js from cursed.js. See
     * `_applyBarrier` at the bottom of the movement code.
     * @type {{x:number, z:number, radius:number, inside:boolean}|null}
     */
    this.barrier = null;

    this._coyoteTimer = 0; // grace period for jumping just after leaving ground
    this._jumpBuffer = 0;  // grace period for pressing jump just before landing

    // One-frame event flags for whoever wants to react (audio, effects).
    // Reset at the top of every _move(), so read them after update().
    this.justJumped = false;
    this.justLanded = false;
    this.landSpeed = 0;
    /** Horizontal metres travelled on the ground, for footstep pacing. */
    this.groundDistance = 0;
  }

  teleport(pos, yaw = this.yaw) {
    this.position.set(pos[0], pos[1], pos[2]);
    this.velocity.set(0, 0, 0);
    this.yaw = yaw;
    this.pitch = 0;
    this.recoilPitch = this.recoilYaw = 0;
    this.onGround = true;
  }

  /** Called by the weapon on each shot. */
  addRecoil(pitch, yaw) {
    this.recoilPitch -= pitch;
    this.recoilYaw += yaw;
  }

  /**
   * Explosion knockback. Added to velocity rather than assigned, so a blast
   * while already moving compounds — that's what makes rocket jumping work.
   *
   * @param {number[]} push [x,y,z] impulse in m/s
   */
  applyPush(push) {
    if (!push) return;
    this.velocity.x += push[0];
    this.velocity.y += push[1];
    this.velocity.z += push[2];
    // Any upward shove must leave the ground, or the next frame's ground check
    // would immediately cancel it.
    if (push[1] > 0.5) this.onGround = false;
  }

  /** @returns {THREE.Vector3} world-space eye position (camera position). */
  get eyePosition() {
    return this.camera.position;
  }

  update(dt) {
    if (!this.dead) {
      this._look(dt);
      this._move(dt);
    }
    this._syncCamera(dt);
  }

  // -------------------------------------------------------------------------
  // Looking
  // -------------------------------------------------------------------------
  _look(dt) {
    const look = this.input.consumeLook(this.lookScale);
    this.yaw -= look.x;
    this.pitch -= look.y;

    // Keep yaw in a sane range so it stays precise and serialises small.
    if (this.yaw > Math.PI) this.yaw -= Math.PI * 2;
    else if (this.yaw < -Math.PI) this.yaw += Math.PI * 2;

    this.pitch = THREE.MathUtils.clamp(this.pitch, -MAX_PITCH, MAX_PITCH);

    // Recoil springs back to centre. Exponential decay is frame-rate
    // independent, unlike multiplying by a constant each frame.
    const decay = Math.exp(-12 * dt);
    this.recoilPitch *= decay;
    this.recoilYaw *= decay;
  }

  // -------------------------------------------------------------------------
  // Movement
  // -------------------------------------------------------------------------
  _move(dt) {
    this.justJumped = false;
    this.justLanded = false;
    const wasOnGround = this.onGround;

    const axis = this.input.moveAxis();
    const speed = PLAYER.walkSpeed
      * (this.input.sprinting ? PLAYER.sprintMultiplier : 1)
      * this.moveScale
      * this.speedScale;

    // Build the horizontal basis from yaw only. Yaw 0 faces -Z in three.js.
    const sin = Math.sin(this.yaw);
    const cos = Math.cos(this.yaw);
    const wishX = (-sin * axis.z) + (cos * axis.x);
    const wishZ = (-cos * axis.z) + (-sin * axis.x);

    const targetVX = wishX * speed;
    const targetVZ = wishZ * speed;

    // Snappy on the ground, floaty in the air. This one number is most of
    // what makes an FPS feel "tight" versus "sluggish".
    const control = this.onGround ? 1 : PLAYER.airControl;
    const blend = 1 - Math.exp(-(this.onGround ? 22 : 6) * control * dt);
    this.velocity.x += (targetVX - this.velocity.x) * blend;
    this.velocity.z += (targetVZ - this.velocity.z) * blend;

    // --- jumping, with coyote time + input buffering -----------------------
    this._coyoteTimer = this.onGround ? 0.1 : Math.max(0, this._coyoteTimer - dt);
    this._jumpBuffer = this.input.jumping ? 0.12 : Math.max(0, this._jumpBuffer - dt);

    if (this._jumpBuffer > 0 && this._coyoteTimer > 0) {
      // Jump apex is v^2/(2g), and that number decides which geometry is
      // mountable on EVERY map (see the height table in the README). This is why
      // no sorcerer's passive touches `jumpScale`: only Maki's 8-second ultimate
      // does, and it is meant to open routes that are normally closed.
      this.velocity.y = PLAYER.jumpVelocity * this.jumpScale;
      this.onGround = false;
      this._coyoteTimer = 0;
      this._jumpBuffer = 0;
      this.justJumped = true;
    }

    // --- gravity ------------------------------------------------------------
    this.velocity.y -= PLAYER.gravity * dt;
    // Terminal velocity stops tunnelling through thin floors at high speed.
    if (this.velocity.y < -60) this.velocity.y = -60;

    // --- integrate + collide, one axis at a time ---------------------------
    // Resolving axes separately is what lets you slide along a wall instead of
    // stopping dead when you graze it.
    this._moveAxis('x', this.velocity.x * dt);
    this._moveAxis('z', this.velocity.z * dt);

    // Capture the fall speed before collision zeroes it, so the landing sound
    // can scale with impact.
    const fallSpeed = Math.max(0, -this.velocity.y);
    this._moveAxisY(this.velocity.y * dt);

    // Never leave the arena floor.
    if (this.position.y < 0) {
      this.position.y = 0;
      this.velocity.y = 0;
      this.onGround = true;
    }

    // A domain barrier is resolved AFTER the world, not before. Geometry and a
    // barrier can disagree — a crate against the rim, a staircase crossing it —
    // and when they do, the barrier has to be the constraint that survives,
    // because a domain you can leave by standing on a box is not sealed.
    this._applyBarrier();

    // --- landing event ------------------------------------------------------
    // A jump takes several frames to leave the ground, so ignore the frame we
    // jumped on or you get a land sound every time you press space.
    if (!wasOnGround && this.onGround && !this.justJumped) {
      this.justLanded = true;
      this.landSpeed = fallSpeed;
    }

    // --- view bob -----------------------------------------------------------
    const horizontalSpeed = Math.hypot(this.velocity.x, this.velocity.z);
    if (this.onGround) this.groundDistance += horizontalSpeed * dt;
    const targetBob = this.onGround ? Math.min(horizontalSpeed / PLAYER.walkSpeed, 1.3) : 0;
    this._bobAmount += (targetBob - this._bobAmount) * (1 - Math.exp(-9 * dt));
    this._bobPhase += horizontalSpeed * dt * 1.7;
  }

  /** Write the player's AABB (feet-anchored) into `target`. */
  _boundsInto(target) {
    const r = PLAYER.radius;
    _min.set(this.position.x - r, this.position.y, this.position.z - r);
    _max.set(this.position.x + r, this.position.y + PLAYER.height, this.position.z + r);
    return target.set(_min, _max);
  }

  /**
   * Move on a horizontal axis, then either step up over a small ledge or stop
   * flush against whatever is in the way.
   *
   * Step-up exists ONLY to make stairs and small lips walkable. It is capped at
   * `PLAYER.stepHeight`, so walls, crates and platform edges cannot be climbed
   * by walking into them — you have to jump, or take the stairs.
   */
  _moveAxis(axis, amount) {
    if (amount === 0) return;
    const startY = this.position.y;
    this.position[axis] += amount;
    this._boundsInto(_box);

    // Find what we ran into, and the highest surface among those blockers.
    let blocked = false;
    let stepTop = -Infinity;
    for (const c of this.colliders) {
      if (!overlaps(_box, c)) continue;
      blocked = true;
      if (c.max.y > stepTop) stepTop = c.max.y;
    }
    if (!blocked) return;

    // --- step up over a small ledge ----------------------------------------
    // The height is checked BEFORE we move, against the real surface we would
    // stand on. The old code instead probed a fixed distance up and then
    // searched for any surface to drop onto, which is how a 2.5m wall could
    // pass the test.
    const rise = stepTop - startY;
    if (this.onGround && rise > EPS && rise <= PLAYER.stepHeight) {
      const savedY = this.position.y;
      this.position.y = stepTop;
      this._boundsInto(_probe);

      // Is there room to stand at the top? The step's own surface is exactly
      // under our feet, so `overlaps` correctly ignores it.
      let clear = true;
      for (const c of this.colliders) {
        if (overlaps(_probe, c)) { clear = false; break; }
      }

      if (clear) {
        this.onGround = true;
        return; // keep the horizontal move: we stepped up
      }
      this.position.y = savedY;
    }

    // --- otherwise stop flush against it -----------------------------------
    this._boundsInto(_box);
    for (const c of this.colliders) {
      if (!overlaps(_box, c)) continue;
      if (amount > 0) this.position[axis] -= _box.max[axis] - c.min[axis];
      else this.position[axis] += c.max[axis] - _box.min[axis];
      this._boundsInto(_box); // re-derive after moving; order matters
    }
    this.velocity[axis] = 0;
  }

  /**
   * Keep us on our side of a sealed domain.
   *
   * Which side that is was decided when the domain opened (see `_seal` in
   * cursed.js): if it caught you, you cannot get out, and if it didn't, you
   * cannot get in. Both directions matter — a barrier that only held people in
   * would be a wall their friends could walk through to help.
   *
   * It is a cylinder in XZ rather than the sphere it is drawn as, and that is
   * deliberate: on a sphere of radius 14 the surface at 13.9m out is 1.67m
   * overhead, under the 1.80m jump apex, so the rim would be hoppable. The one
   * thing a sealed domain must never be is escapable by accident.
   *
   * The push-out is radial and it zeroes the outward velocity component only, so
   * you slide along the inside of the barrier instead of stopping dead against
   * it — the same reason the world collision resolves one axis at a time.
   */
  _applyBarrier() {
    const b = this.barrier;
    if (!b) return;

    const dx = this.position.x - b.x;
    const dz = this.position.z - b.z;
    const dist = Math.hypot(dx, dz);

    // Our own radius, on the correct side: trapped inside, our body must fit
    // within the wall; kept outside, it must stay clear of it.
    const limit = b.inside ? b.radius - PLAYER.radius : b.radius + PLAYER.radius;

    if (b.inside ? dist <= limit : dist >= limit) return;

    // Dead centre with nowhere to be pushed: pick a direction rather than
    // dividing by zero. Only reachable for the "kept outside" case, and only if
    // somebody opened a domain exactly on top of us.
    const nx = dist > 1e-4 ? dx / dist : 1;
    const nz = dist > 1e-4 ? dz / dist : 0;

    this.position.x = b.x + nx * limit;
    this.position.z = b.z + nz * limit;

    // Kill only the component heading through the wall. Keep the tangential part
    // so movement along the barrier still feels like movement.
    const outward = this.velocity.x * nx + this.velocity.z * nz;
    const crossing = b.inside ? outward > 0 : outward < 0;
    if (crossing) {
      this.velocity.x -= outward * nx;
      this.velocity.z -= outward * nz;
    }
  }

  /** Vertical movement, and the only place `onGround` becomes true. */
  _moveAxisY(amount) {
    if (amount === 0) return;

    // Where we were before this step. Used to decide whether a surface is
    // something we are landing ON versus something we are merely beside.
    const feetBefore = this.position.y;
    const headBefore = feetBefore + PLAYER.height;

    this.position.y += amount;
    this._boundsInto(_box);

    let landed = false;
    for (const c of this.colliders) {
      if (!overlaps(_box, c)) continue;

      if (amount > 0) {
        // Rising into a ceiling. Only bonk on surfaces our head was below;
        // otherwise we're brushing a wall beside us and must not be moved.
        if (headBefore > c.min.y + 0.02) continue;
        this.position.y = c.min.y - PLAYER.height;
        this.velocity.y = 0;
      } else {
        // Falling onto a surface. Only land on tops our feet were above.
        //
        // This single check is what stops a tall wall from acting like a floor:
        // standing at y=0 beside a 2.5m wall, our feet were never above 2.5, so
        // it can't grab us and snap us to its roof.
        if (feetBefore < c.max.y - 0.02) continue;
        this.position.y = c.max.y;
        this.velocity.y = 0;
        landed = true;
      }
      this._boundsInto(_box);
    }

    this.onGround = landed || this.position.y <= 0.0001;
  }

  // -------------------------------------------------------------------------
  // Camera
  // -------------------------------------------------------------------------
  _syncCamera() {
    const bobY = Math.sin(this._bobPhase * 2) * 0.035 * this._bobAmount;
    const bobX = Math.cos(this._bobPhase) * 0.022 * this._bobAmount;

    this.camera.position.set(
      this.position.x + bobX * Math.cos(this.yaw),
      this.position.y + PLAYER.eyeHeight + bobY,
      this.position.z - bobX * Math.sin(this.yaw),
    );

    // YXZ order means: yaw first, then pitch, then roll. That's exactly the
    // FPS convention and it avoids the gimbal weirdness of the default XYZ.
    this.camera.rotation.order = 'YXZ';
    this.camera.rotation.set(
      this.pitch + this.recoilPitch,
      this.yaw + this.recoilYaw,
      0,
    );
  }

  // -------------------------------------------------------------------------
  // Damage
  // -------------------------------------------------------------------------
  /**
   * Set the ceiling, keeping the current health proportional.
   *
   * Only called between lives, so in practice the player is at full health and
   * this is just an assignment; the ratio is kept anyway so that calling it at
   * any other time can't hand out free health.
   */
  setMaxHealth(max) {
    const ratio = this.maxHealth > 0 ? this.health / this.maxHealth : 1;
    this.maxHealth = max;
    this.health = Math.min(max, Math.round(max * ratio));
  }

  /**
   * @param {number} amount raw damage, before passive reduction
   * @returns {number} the damage actually taken (0 if already dead)
   */
  applyDamage(amount) {
    // Zero and nonsense are no-ops, and must not reach the Math.max(1, ...)
    // below: a blast with `selfMultiplier: 0` would otherwise still take a point
    // of health off you.
    if (this.dead || !(amount > 0)) return 0;
    // Passive reduction lives here so it applies to bullets, blasts, domain
    // ticks and self-inflicted rockets alike — there is exactly one door into
    // the health pool and this is it.
    const taken = Math.max(1, Math.round(amount * this.damageTakenScale));
    this.health = Math.max(0, this.health - taken);
    if (this.health === 0) this.dead = true;
    return taken;
  }

  respawn(pos, yaw) {
    this.health = this.maxHealth;
    this.dead = false;
    this.teleport(pos, yaw);
  }
}
