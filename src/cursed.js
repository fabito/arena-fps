// ---------------------------------------------------------------------------
// cursed.js
//
// Cursed energy: the meter, the technique on E, the domain on F, the status
// effects other people put on you, and every visual effect for all of it.
//
// This file is to sorcerers.js what weapon.js is to WEAPONS: an engine with no
// per-character branches. It switches on `technique.type` and on which fields a
// domain happens to set, and everything else is numbers. Adding a seventh
// sorcerer should not require touching this file at all unless it needs a
// genuinely new *kind* of effect.
//
// ---------------------------------------------------------------------------
// WHO DECIDES WHAT
//
// Same client-authoritative model as the rest of the game, deliberately:
//
//   * We decide that our Dismantle hit you, and send the damage.
//   * You decide that it killed you.
//   * A domain is OURS: we run its ticks, pick who is inside, and report each
//     tick as a normal damage message. Everyone else just draws the dome.
//   * Blind and slow are effects the VICTIM applies to itself, because in this
//     model we cannot reach into another client and move its camera. Same
//     reason explosion knockback is sent rather than applied.
//
// The one thing that is NOT client-authoritative is a Boogie Woogie swap: we
// tell the server "swap me with #4", and the SERVER fills in the position it
// last saw us at. Otherwise the message would be a free teleport-anyone-
// anywhere primitive, which is a much worse cheat than the ones we already
// accept.
//
// ---------------------------------------------------------------------------
// HOW IT TALKS TO THE REST OF THE GAME
//
// It doesn't. Like projectiles.js, this class never touches the network or the
// HUD: it emits action objects and main.js decides what to put on the wire.
// That keeps the two boundaries the README asks for — the renderer never
// touches the HUD, and net.js knows nothing about the game.
// ---------------------------------------------------------------------------

import * as THREE from 'three';
import {
  CURSED, PLAYER, PROJECTILES, getSorcerer, energyRules, DEFAULT_SORCERER_ID,
} from './shared.js';

/** Reusable scratch vectors — no allocation in the per-frame path. */
const _a = new THREE.Vector3();
const _b = new THREE.Vector3();
const _c = new THREE.Vector3();

export class CursedEnergy {
  /**
   * @param {object} opts
   * @param {THREE.Scene} opts.scene world scene, for domes and slashes
   * @param {THREE.Mesh[]} opts.hitMeshes static geometry, for line of sight
   * @param {object} opts.audio
   */
  constructor({ scene, hitMeshes, audio }) {
    this.scene = scene;
    this.hitMeshes = hitMeshes;
    this.audio = audio;

    this.sorcererId = DEFAULT_SORCERER_ID;
    this.sorcerer = getSorcerer(this.sorcererId);
    this.rules = energyRules(this.sorcerer);

    /**
     * Size of the active map, written by main.js on every map load. A sealed
     * domain is capped against it so no dome can ever swallow a whole level —
     * see `domainRadius` below.
     */
    this.mapSize = null;

    /** Spend it on E, save it for F. One meter, two buttons. */
    this.energy = CURSED.maxEnergy * 0.45;

    this._techReadyAt = 0;
    this._domainReadyAt = 0;

    /** Our own domain / ultimate, while it lasts. */
    this.domain = null;

    /**
     * Damage we have dealt since our last domain (or since we last died).
     *
     * An ultimate is earned, not waited for: a full meter alone won't open one.
     * Without this you could sit in a corner for fifteen seconds and open a
     * Domain Expansion having contributed nothing to the fight, which is both
     * bad play and bad Jujutsu Kaisen.
     */
    this.damageDealt = 0;

    /**
     * The sealed barrier we are currently subject to, if any — ours or somebody
     * else's. `player.js` reads this and refuses to let us cross it.
     *
     * `inside` is decided ONCE, at the moment the domain opens, from where we
     * were standing. That is the whole mechanic: if it caught you, you are stuck
     * in it, and if it didn't, you cannot get in to help.
     *
     * @type {{owner:number, x:number, z:number, radius:number, inside:boolean,
     *   endsAt:number}|null}
     */
    this.barrier = null;

    /** Buff multipliers from an ultimate, and when they lapse. */
    this._buff = null;
    this._buffUntil = 0;

    // Status effects OTHER people put on us. Kept as deadlines rather than
    // countdowns so a re-application from the next domain tick simply extends
    // them, and walking out of a domain lets them expire on their own.
    this._blind = 0;
    this._blindUntil = 0;
    this._blindTone = 'void';
    this._slow = 1;
    this._slowUntil = 0;

    /** Gojo's free negation. A deadline, so being hit pushes it back. */
    this._negateReadyAt = 0;

    /** Nobara's marks: victim id -> when we last hurt them. */
    this._marks = new Map();

    /** Domes and auras belonging to anyone, keyed by owner id. */
    this._domes = new Map();
    /** Slashes, rings and flashes, all short-lived. */
    this._fx = [];

    this._ray = new THREE.Raycaster();
    this._shared = buildSharedAssets();
  }

  // -------------------------------------------------------------------------
  // Identity
  // -------------------------------------------------------------------------

  /**
   * Pick a sorcerer. Safe at any time; main.js only calls it between lives so
   * you can't swap mid-fight to dodge a cooldown.
   */
  setSorcerer(id) {
    this.sorcererId = getSorcerer(id).id;
    this.sorcerer = getSorcerer(id);
    this.rules = energyRules(this.sorcerer);
    this.resetForSpawn();
    return this.sorcerer;
  }

  /** Fresh life: full-ish meter, no cooldowns, no leftover status. */
  resetForSpawn() {
    this.energy = CURSED.maxEnergy * 0.45;
    this.damageDealt = 0;
    // Never carry a barrier through a death. The server can respawn you inside
    // somebody's live domain, and being sealed into a fight you were teleported
    // into is not a mechanic, it's a punishment for bad luck.
    this.barrier = null;
    this._techReadyAt = 0;
    this._domainReadyAt = 0;
    this._buff = null;
    this._buffUntil = 0;
    this._blind = 0;
    this._blindUntil = 0;
    this._slow = 1;
    this._slowUntil = 0;
    this._negateReadyAt = 0;
    this._marks.clear();
    if (this.domain) this._closeDome(this.domain.owner);
    this.domain = null;
  }

  // -------------------------------------------------------------------------
  // Readouts, all for the HUD and for main.js's per-frame multipliers
  // -------------------------------------------------------------------------

  get energyPct() { return this.energy / CURSED.maxEnergy; }
  get technique() { return this.sorcerer.technique; }
  get domainDef() { return this.sorcerer.domain; }

  /**
   * The radius a domain actually gets on this map.
   *
   * Sealed domains are clamped to a fraction of the level, so a 22m Unlimited
   * Void doesn't seal all 44m of FOUNDRY. Deterministic from the sorcerer plus
   * the server-owned map, which is what lets the caster and every observer draw
   * the same wall and enforce the same barrier without exchanging a number.
   *
   * @param {object} def a `domain` entry
   */
  domainRadius(def) {
    if (!def.sealed || !(def.radius > 0) || !this.mapSize) return def.radius;
    return Math.min(def.radius, this.mapSize * CURSED.maxDomainSpan);
  }

  /** 0 = ready, 1 = just used. Drives the sweep on the ability chip. */
  techniqueCooldown(now = performance.now()) {
    const def = this.technique;
    return clamp01((this._techReadyAt - now) / def.cooldownMs);
  }

  domainCooldown(now = performance.now()) {
    const def = this.domainDef;
    return clamp01((this._domainReadyAt - now) / def.cooldownMs);
  }

  techniqueReady(now = performance.now()) {
    return now >= this._techReadyAt && this.energy >= this.technique.cost;
  }

  /** How much damage this sorcerer must deal to unlock their ultimate. */
  get domainDamageNeeded() {
    return this.domainDef.requireDamage ?? CURSED.domainDamage;
  }

  /** 0..1 toward that requirement, for the HUD. */
  get domainProgress() {
    return clamp01(this.damageDealt / this.domainDamageNeeded);
  }

  get domainEarned() {
    return this.damageDealt >= this.domainDamageNeeded;
  }

  domainReady(now = performance.now()) {
    return now >= this._domainReadyAt
      && this.energy >= this.domainDef.cost
      && this.domainEarned
      && !this.domain;
  }

  /** 0..1 blindness, for the HUD overlay. */
  get blind() {
    return performance.now() < this._blindUntil ? this._blind : 0;
  }

  get blindTone() { return this._blindTone; }

  /** Our movement multiplier: passive, times any buff, times any slow. */
  get speedScale() {
    const slow = performance.now() < this._slowUntil ? this._slow : 1;
    return this.sorcerer.stats.speed * (this._buff?.speed ?? 1) * slow;
  }

  get jumpScale() {
    return this.sorcerer.stats.jump * (this._buff?.jump ?? 1);
  }

  /** What every weapon and technique of ours is multiplied by. */
  get damageScale() {
    return this.sorcerer.stats.damage * (this._buff?.damage ?? 1);
  }

  get headshotScale() { return this.sorcerer.stats.headshot; }
  get damageTakenScale() { return this.sorcerer.stats.damageTaken; }

  /** True while an ultimate buff is running — the HUD says so, loudly. */
  get empowered() { return !!this._buff; }

  /** Gojo only: is a free negation banked right now? */
  get negateReady() {
    return !!this.sorcerer.passive?.negate && performance.now() >= this._negateReadyAt;
  }

  // -------------------------------------------------------------------------
  // The meter
  // -------------------------------------------------------------------------

  /**
   * Every damage number we deal, so Maki's momentum can fill from it and
   * Nobara's marks can be recorded. Called by main.js from the one place that
   * knows a hit landed.
   *
   * @param {number} amount
   * @param {number} [victimId] present for anything aimed at a player
   */
  onDamageDealt(amount, victimId = null) {
    this.energy = Math.min(
      CURSED.maxEnergy, this.energy + this.rules.perDamageDealt * amount,
    );
    this.damageDealt += amount;
    if (victimId != null) this._marks.set(victimId, performance.now());
  }

  onDamageTaken(amount) {
    this.energy = Math.min(
      CURSED.maxEnergy, this.energy + this.rules.perDamageTaken * amount,
    );
    // Being hit at all resets Infinity's timer, negated or not — that's what
    // makes it a reward for disengaging rather than a permanent 1-hit shield.
    if (this.sorcerer.passive?.negate) {
      this._negateReadyAt = performance.now() + this.sorcerer.passive.negate.rechargeMs;
    }
  }

  /**
   * Gojo's Infinity. Spend the banked negation, if there is one.
   * @returns {boolean} true if the incoming hit should be discarded entirely
   */
  absorbHit() {
    if (!this.negateReady) return false;
    const p = this.sorcerer.passive.negate;
    this._negateReadyAt = performance.now() + p.rechargeMs;
    this._spawnShell(null, 1.6, 0x7fe7ff, 0.5);
    this.audio?.negate();
    return true;
  }

  // -------------------------------------------------------------------------
  // Using the technique (E)
  // -------------------------------------------------------------------------

  /**
   * @param {object} ctx { player, remotes, camera, myId, now }
   * @param {(action:object)=>void} emit
   * @returns {boolean} whether anything happened
   */
  useTechnique(ctx, emit) {
    const def = this.technique;
    const now = ctx.now;
    if (!this.techniqueReady(now)) return false;

    const origin = this._muzzle(ctx.camera);
    const dir = forwardOf(ctx.camera);

    // Anything a technique needs to tell other clients beyond origin+direction.
    // Only the swap uses it: without its destination, everyone else sees a
    // sorcerer clap and vanish with no indication of where they went.
    const extra = {};

    let fired = false;
    switch (def.type) {
      case 'blast': fired = this._blast(def, origin, dir, emit); break;
      case 'shikigami': fired = this._shikigami(def, ctx, origin, dir, emit); break;
      case 'cleave':
      case 'sweep': fired = this._cone(def, ctx, origin, dir, emit); break;
      case 'swap': fired = this._swap(def, ctx, origin, dir, emit, extra); break;
      default: fired = false;
    }
    if (!fired) return false;

    this.energy -= def.cost;
    this._techReadyAt = now + def.cooldownMs;

    // Every technique gets a flash where it was cast, on every screen. Without
    // one, the projectile techniques have no author: a Divine Dog comes at you
    // out of nowhere and you never learn which direction Megumi is in.
    this._spawnCast(origin, this.sorcerer.color);

    // Relayed purely so other clients can draw and hear it. Projectile-based
    // techniques already replicate through the PROJECTILE message, but the cast
    // itself — the flash, the sound, the slash arcs — only exists here.
    emit({
      type: 'technique',
      sorc: this.sorcererId,
      tech: def.type,
      origin: origin.toArray(),
      dir: dir.toArray(),
      ...extra,
    });
    return true;
  }

  /**
   * One projectile, straight ahead. Red and Hairpin are both this.
   *
   * The velocity is finished here rather than in main.js: whoever spawns a
   * projectile owes it a real velocity, and PROJECTILES is the only place that
   * knows how fast a Divine Dog runs.
   */
  _blast(def, origin, dir, emit) {
    const speed = PROJECTILES[def.projectile].speed;
    emit({
      type: 'projectiles',
      spawns: [{
        type: def.projectile, origin, velocity: dir.clone().multiplyScalar(speed),
      }],
    });
    this.audio?.curseCast();
    return true;
  }

  /**
   * Homing summons. They fan out so two dogs don't fly as one object, then
   * steer onto their own targets — see the `homing` branch in projectiles.js.
   */
  _shikigami(def, ctx, origin, dir, emit) {
    const spawns = [];
    const n = def.count ?? 1;
    const speed = PROJECTILES[def.projectile].speed;
    for (let i = 0; i < n; i++) {
      // Symmetric fan: -1, +1 for two, and -1, 0, +1 for three.
      const t = n === 1 ? 0 : (i / (n - 1)) * 2 - 1;
      const v = dir.clone();
      v.applyAxisAngle(new THREE.Vector3(0, 1, 0), t * (def.spreadAngle ?? 0.2));
      spawns.push({
        type: def.projectile, origin: origin.clone(),
        velocity: v.multiplyScalar(speed),
      });
    }
    emit({ type: 'projectiles', spawns });
    this.audio?.curseCast();
    return true;
  }

  /**
   * An instant cone: Dismantle and Playful Cloud.
   *
   * Deterministic on purpose. A shotgun's randomness is part of its character;
   * a slash that sometimes missed a man standing in front of you would just read
   * as a bug.
   */
  _cone(def, ctx, origin, dir, emit) {
    const victims = [];
    const scale = this.damageScale;

    for (const r of ctx.remotes) {
      if (r.dead) continue;
      _a.copy(r.group.position);
      _a.y += PLAYER.height * 0.55;

      _b.subVectors(_a, origin);
      const dist = _b.length();
      if (dist > def.range || dist < 0.001) continue;
      if (_b.normalize().dot(dir) < Math.cos(def.angle)) continue;
      if (this._occluded(origin, _a, dist)) continue;

      const t = dist / def.range;
      const falloff = 1 - (1 - (def.falloff ?? 1)) * t;
      const damage = Math.max(1, Math.round(def.damage * falloff * scale));

      const victim = { id: r.id, amount: damage };
      if (def.knockback) {
        _c.copy(_b);           // already normalised, origin -> victim
        _c.y += def.upBias ?? 0.4;
        _c.normalize().multiplyScalar(def.knockback);
        victim.push = [round2(_c.x), round2(_c.y), round2(_c.z)];
      }
      victims.push(victim);
    }

    this._spawnSlashes(origin, dir, def);
    this.audio?.slash();
    if (victims.length > 0) emit({ type: 'curse', victims, marks: true });
    // A whiffed slash still costs you: it is a commitment, not a probe.
    return true;
  }

  /**
   * Boogie Woogie. Whoever is under the crosshair changes places with us; if
   * that's nobody, we blink to the ground we're looking at instead, so the
   * button is never dead.
   */
  _swap(def, ctx, origin, dir, emit, extra = {}) {
    const target = this._aimedPlayer(ctx, dir, origin, def.range);

    if (target) {
      const to = target.group.position.clone();
      this._spawnRing(ctx.player.position, this.sorcerer.color);
      this._spawnRing(to, this.sorcerer.color);
      extra.to = to.toArray().map(round2);
      // We move ourselves; the server moves them, using the position it last
      // saw us in rather than anything we claim.
      ctx.player.teleport([to.x, to.y, to.z], ctx.player.yaw);
      emit({ type: 'curse', victims: [{ id: target.id, swap: true }] });
      this.audio?.teleport();
      return true;
    }

    // No target: blink along the aim, stopping at whatever is in the way.
    this._ray.set(origin, dir);
    this._ray.near = 0;
    this._ray.far = def.blinkRange;
    const hit = this._ray.intersectObjects(this.hitMeshes, false)[0];
    const distance = hit ? Math.max(0, hit.distance - PLAYER.radius * 2) : def.blinkRange;
    if (distance < 1) return false;

    const to = origin.clone().addScaledVector(dir, distance);
    // Feet, not eyes — and never below the floor.
    to.y = Math.max(0, to.y - PLAYER.eyeHeight);
    this._spawnRing(ctx.player.position, this.sorcerer.color);
    ctx.player.teleport([to.x, to.y, to.z], ctx.player.yaw);
    this._spawnRing(to, this.sorcerer.color);
    extra.to = to.toArray().map(round2);
    this.audio?.teleport();
    return true;
  }

  // -------------------------------------------------------------------------
  // Opening a domain (F)
  // -------------------------------------------------------------------------

  useDomain(ctx, emit) {
    const def = this.domainDef;
    const now = ctx.now;
    if (!this.domainReady(now)) return false;

    this.energy -= def.cost;
    // Earned, and spent. You have to earn the next one all over again.
    this.damageDealt = 0;
    this._domainReadyAt = now + def.cooldownMs;

    const at = ctx.player.position.clone();
    at.y += PLAYER.height * 0.5;

    this.domain = {
      def,
      owner: ctx.myId,
      centre: at,
      endsAt: now + def.durationMs,
      nextTickAt: now + (def.tickMs ?? 400),
      nextSpawnAt: def.spawn ? now + def.spawn.everyMs : Infinity,
    };

    if (def.buff) {
      this._buff = def.buff;
      this._buffUntil = now + def.durationMs;
    }

    this._openDome(ctx.myId, def, at, this.sorcerer.color);
    // The caster is sealed in too. That is not an oversight: a domain you can
    // walk out of while your victim can't is not a domain, it's a trap.
    this._seal(ctx.myId, def, at, ctx.player, now);
    this.audio?.domainOpen();

    emit({
      type: 'domain',
      open: true,
      sorc: this.sorcererId,
      at: at.toArray().map(round2),
      // For the announcement banner on everyone's screen.
      name: def.name,
      label: def.label,
    });
    return true;
  }

  // -------------------------------------------------------------------------
  // Per-frame
  // -------------------------------------------------------------------------

  /**
   * @param {number} dt
   * @param {object} ctx { player, remotes, camera, myId, now }
   * @param {(action:object)=>void} emit
   */
  update(dt, ctx, emit) {
    const now = ctx.now;

    // --- meter -------------------------------------------------------------
    // Maki's regen is 0: her meter only moves when she fights. Everyone else
    // refills on a clock.
    if (this.rules.regen > 0 && !ctx.player.dead) {
      this.energy = Math.min(CURSED.maxEnergy, this.energy + this.rules.regen * dt);
    }

    // --- buff expiry -------------------------------------------------------
    if (this._buff && now >= this._buffUntil) this._buff = null;

    // --- our own domain ----------------------------------------------------
    if (this.domain) {
      const d = this.domain;
      if (ctx.player.dead || now >= d.endsAt) {
        this._closeDome(d.owner);
        this._unseal(d.owner);
        this.domain = null;
        emit({ type: 'domain', open: false, sorc: this.sorcererId });
        this.audio?.domainClose();
      } else {
        if (d.def.follow) {
          d.centre.copy(ctx.player.position);
          d.centre.y += PLAYER.height * 0.5;
        }
        // Keep OUR dome alive as long as the domain itself. The dome's own
        // deadline is a safety net for domes we don't own — if a close message
        // is ever dropped, they expire instead of hanging over the map forever
        // — and our own domain has a better source of truth right here.
        const dome = this._domes.get(d.owner);
        if (dome) dome.expiresAt = d.endsAt + 500;
        if (now >= d.nextTickAt) {
          d.nextTickAt = now + (d.def.tickMs ?? 400);
          this._resolveDomainTick(d, ctx, emit);
        }
        if (now >= d.nextSpawnAt) {
          d.nextSpawnAt = now + d.def.spawn.everyMs;
          this._domainSpawn(d, ctx, emit);
        }
      }
    }

    // --- barrier expiry ----------------------------------------------------
    // A barrier can outlive its close message (dropped packet, owner
    // disconnected mid-domain), and being permanently sealed into a circle of
    // empty map is the worst possible failure here. So it carries its own
    // deadline, exactly like the domes do.
    if (this.barrier && now >= this.barrier.endsAt) this.barrier = null;

    // --- marks decay -------------------------------------------------------
    for (const [id, at] of this._marks) {
      if (now - at > CURSED.markWindowMs) this._marks.delete(id);
    }

    this._updateDomes(dt, ctx);
    this._updateFx(dt, ctx);
  }

  /**
   * One domain tick: everyone inside takes damage and gets the status.
   *
   * Note what `sureHit` costs the victim — the line-of-sight test is the only
   * defence against a domain, and a completed one removes it. That is the JJK
   * rule and it is also why domains are on a 45 second cooldown.
   */
  _resolveDomainTick(d, ctx, emit) {
    const def = d.def;
    if (!def.radius) return; // a self-buff ultimate has nobody to affect

    // The damage radius is the barrier radius. If these ever disagreed you would
    // get a domain that hurts people standing outside a wall they can see, or one
    // that seals people in and then can't reach them.
    const radius = this.domainRadius(def);

    const victims = [];
    for (const r of ctx.remotes) {
      if (r.dead) continue;
      if (def.markedOnly && !this._marks.has(r.id)) continue;

      _a.copy(r.group.position);
      _a.y += PLAYER.height * 0.55;
      const dist = _a.distanceTo(d.centre);
      if (dist > radius) continue;
      if (!def.sureHit && dist > 0.5 && this._occluded(d.centre, _a, dist)) continue;

      const victim = { id: r.id };
      if (def.tickDamage) {
        victim.amount = Math.max(1, Math.round(def.tickDamage * this.damageScale));
      }
      if (def.afflict) {
        const a = def.afflict;
        if (a.blind) victim.blind = a.blind;
        if (a.slow) victim.slow = a.slow;
        victim.ms = Math.min(a.ms ?? 600, CURSED.maxAfflictMs);
        victim.tone = a.tone ?? (def.sureHit ? 'void' : 'shadow');
      }
      victims.push(victim);
    }

    if (victims.length > 0) emit({ type: 'curse', victims, marks: true });
  }

  /** Chimera Shadow Garden: keep sending dogs while it's open. */
  _domainSpawn(d, ctx, emit) {
    const near = this._nearestEnemy(ctx, this.domainRadius(d.def));
    const origin = ctx.player.position.clone();
    origin.y += PLAYER.height * 0.6;

    const dir = near
      ? _a.copy(near.group.position).setY(origin.y).sub(origin).normalize().clone()
      : forwardOf(ctx.camera);

    const speed = PROJECTILES[d.def.spawn.projectile].speed;
    emit({
      type: 'projectiles',
      spawns: [{
        type: d.def.spawn.projectile, origin,
        velocity: dir.multiplyScalar(speed),
      }],
    });
  }

  // -------------------------------------------------------------------------
  // Being on the receiving end
  // -------------------------------------------------------------------------

  /**
   * Apply a status effect somebody else's technique put on us. Damage is NOT
   * handled here — main.js pushes that through the same path as bullet damage,
   * so death, the kill feed and the scoreboard all keep working the one way.
   *
   * @param {object} msg an AFFLICTED payload
   * @param {import('./player.js').Player} player
   */
  applyAfflicted(msg, player) {
    const now = performance.now();
    const ms = Math.min(Number(msg.ms) || 0, CURSED.maxAfflictMs);

    if (msg.blind && ms > 0) {
      this._blind = clamp01(Number(msg.blind));
      this._blindUntil = Math.max(this._blindUntil, now + ms);
      this._blindTone = msg.tone === 'shadow' ? 'shadow' : 'void';
    }
    if (msg.slow && ms > 0) {
      this._slow = Math.min(this._slow, clamp01(Number(msg.slow)) || 1);
      // Refreshed every tick while you're inside, so it lapses on its own once
      // you leave. Reset the strength when it does, or the first weak slow of
      // the match would follow you around for the rest of it.
      if (now >= this._slowUntil) this._slow = clamp01(Number(msg.slow));
      this._slowUntil = Math.max(this._slowUntil, now + ms);
    }
    // A Boogie Woogie swap. The server chose this position, not the caster.
    if (Array.isArray(msg.tp) && msg.tp.length === 3) {
      this._spawnRing(player.position, '#ffffff');
      player.teleport(msg.tp, player.yaw);
      this._spawnRing(player.position, '#ffffff');
      this.audio?.teleport();
    }
  }

  /** Somebody else used an instant technique: draw and play it. */
  remoteTechnique(msg, listenerPos) {
    const origin = new THREE.Vector3(...(msg.o ?? [0, 0, 0]));
    const dir = new THREE.Vector3(...(msg.d ?? [0, 0, -1])).normalize();
    const sorc = getSorcerer(msg.sorc);
    const dist = listenerPos ? origin.distanceTo(listenerPos) : 0;

    // Every technique, whatever kind it is, flashes where it was cast. This is
    // the line that makes all six of them visible to everyone rather than just
    // the three that happen to draw something of their own.
    this._spawnCast(origin, sorc.color);

    if (msg.tech === 'cleave' || msg.tech === 'sweep') {
      this._spawnSlashes(origin, dir, sorc.technique, sorc.color);
      this.audio?.slash(origin.toArray(), dist);
    } else if (msg.tech === 'swap') {
      // BOTH ends. A swap you only see one half of reads as somebody vanishing.
      this._spawnRing(origin, sorc.color);
      if (Array.isArray(msg.to) && msg.to.length === 3) {
        this._spawnRing(msg.to, sorc.color);
      }
      this.audio?.teleport(origin.toArray(), dist);
    } else {
      this.audio?.curseCast(origin.toArray(), dist);
    }
  }

  /**
   * Somebody else's domain opened or closed.
   *
   * The dome also expires on its own after the domain's duration, so a dropped
   * close message can't leave a permanent dome hanging over the map.
   */
  remoteDomain(msg, listenerPos, player = null) {
    const sorc = getSorcerer(msg.sorc);
    const def = sorc.domain;

    if (!msg.open) {
      this._closeDome(msg.by);
      this._unseal(msg.by);
      return null;
    }

    const at = new THREE.Vector3(...(msg.p ?? [0, 0, 0]));
    this._openDome(msg.by, def, at, sorc.color);
    // Whether it caught us is decided HERE, on our own machine, from where we
    // are standing right now — the same client-authoritative split as everything
    // else. The caster tells us where the barrier is; we work out which side of
    // it we're on.
    const sealed = player ? this._seal(msg.by, def, at, player, performance.now()) : false;
    this.audio?.domainOpen(at.toArray(), listenerPos ? at.distanceTo(listenerPos) : 0);
    return { sorc, def, trapped: sealed && this.barrier?.inside === true };
  }

  // -------------------------------------------------------------------------
  // The barrier
  // -------------------------------------------------------------------------

  /**
   * Seal a domain, if it is the kind that seals.
   *
   * The barrier is a CYLINDER, not the sphere it is drawn as. A sphere has a
   * fatal edge case: at 13.9m out of a 14m sphere the surface is only 1.67m
   * overhead, which is under the 1.80m jump apex — so you could hop out at the
   * rim, and the one thing a sealed domain must never be is escapable by
   * accident. A cylinder is also what players read a dome on the ground as.
   *
   * @returns {boolean} whether a barrier is now in force
   */
  _seal(ownerId, def, centre, player, now) {
    if (!def.sealed || !(def.radius > 0)) return false;

    const radius = this.domainRadius(def);
    const dx = player.position.x - centre.x;
    const dz = player.position.z - centre.z;
    const inside = Math.hypot(dx, dz) < radius;

    // One barrier at a time. Two overlapping domains is rare enough that the
    // newest simply wins; the alternative is a list, and being subject to two
    // contradictory constraints at once has no correct resolution anyway.
    this.barrier = {
      owner: ownerId,
      x: centre.x, z: centre.z,
      radius,
      inside,
      endsAt: now + def.durationMs,
    };
    return true;
  }

  _unseal(ownerId) {
    if (this.barrier?.owner === ownerId) this.barrier = null;
  }

  /**
   * Is this world point hidden inside a sealed dome we are not in?
   *
   * Used to conceal nameplates. The dome is opaque, so bodies are occluded for
   * free — but nameplates draw with `depthTest: false` so they can never clip
   * into walls, which means they would float on top of a barrier you cannot see
   * through and announce exactly who is inside it.
   *
   * @param {THREE.Vector3} point
   */
  concealsPoint(point) {
    for (const dome of this._domes.values()) {
      if (!dome.sealed) continue;
      // If we're inside this dome ourselves, we can see everyone in it with us.
      if (this.barrier?.owner === dome.owner && this.barrier.inside) continue;
      const d = Math.hypot(point.x - dome.group.position.x, point.z - dome.group.position.z);
      if (d < dome.radius) return true;
    }
    return false;
  }

  // -------------------------------------------------------------------------
  // Visuals
  //
  // Everything is additive and unlit: a domain should look like it is emitting
  // light, not being lit by the map's sun. Two nested spheres plus a wireframe
  // read as a barrier far better than anything with a texture.
  // -------------------------------------------------------------------------

  /**
   * Build a dome.
   *
   * A SEALED domain is two nested shells, and the split is the whole trick:
   *
   *   outer  FrontSide, opaque, near-black, and NOT fogged. From outside it is a
   *          solid black wall. You cannot see who is in there, what they are
   *          doing, or how much health they have left. Being unable to see in is
   *          most of what makes a domain frightening from the outside.
   *   inner  BackSide, faintly tinted. Whoever is trapped inside can still see
   *          the fight they are trapped in — an opaque interior would just be a
   *          black screen, and "you now cannot play for five seconds" is not a
   *          mechanic. The blindness in `afflict` is what punishes them, and it
   *          is on a timer they can walk out of.
   *
   * `fog: false` on both, so a domain across the map reads at any distance. Fog
   * range is a per-map gameplay lever (FOUNDRY pulls it to 22m) and a domain
   * fading into it would hide the single most important thing on the level.
   */
  _openDome(ownerId, def, at, color) {
    this._closeDome(ownerId);

    const group = new THREE.Group();
    group.position.copy(at);

    // A self-buff ultimate has no dome — it gets a tight aura instead, so Maki
    // switching on Split Soul is still legible to the person she's about to hit.
    const sealed = !!def.sealed && def.radius > 0;
    // The same clamp the barrier uses, so the black wall you can see is exactly
    // the wall you cannot walk through. The 26m ceiling covers the unsealed case
    // (Resonance is 400m and has no business being drawn at that size).
    const radius = def.radius > 0
      ? (sealed ? this.domainRadius(def) : Math.min(def.radius, 26))
      : 1.6;
    const tint = new THREE.Color(color);

    const parts = [];

    if (sealed) {
      const outer = new THREE.Mesh(this._shared.domeGeo, new THREE.MeshBasicMaterial({
        color: 0x05040b, side: THREE.FrontSide, fog: false,
      }));
      outer.scale.setScalar(radius);
      group.add(outer);
      parts.push(outer);

      // A rim in the sorcerer's colour, drawn over the black, so you can tell
      // whose domain you are standing outside of.
      const rim = new THREE.Mesh(this._shared.cageGeo, new THREE.MeshBasicMaterial({
        color: tint, transparent: true, opacity: 0.5, wireframe: true,
        blending: THREE.AdditiveBlending, depthWrite: false, fog: false,
      }));
      rim.scale.setScalar(radius * 1.002);
      group.add(rim);
      parts.push(rim);
    }

    const shell = new THREE.Mesh(this._shared.domeGeo, new THREE.MeshBasicMaterial({
      color: tint, transparent: true, opacity: sealed ? 0.16 : 0.1,
      blending: THREE.AdditiveBlending, depthWrite: false, fog: false,
      side: THREE.BackSide, // seen from inside, which is where the victims are
    }));
    shell.scale.setScalar(radius * (sealed ? 0.99 : 1));
    group.add(shell);
    parts.push(shell);

    const cage = new THREE.Mesh(this._shared.cageGeo, new THREE.MeshBasicMaterial({
      color: tint, transparent: true, opacity: 0.22, wireframe: true,
      blending: THREE.AdditiveBlending, depthWrite: false, fog: false,
      side: THREE.BackSide,
    }));
    cage.scale.setScalar(radius * 0.97);
    group.add(cage);
    parts.push(cage);

    const core = new THREE.PointLight(tint, def.radius > 0 ? 12 : 5, radius * 2.2, 2);
    group.add(core);

    this.scene.add(group);
    this._domes.set(ownerId, {
      group, shell, cage, core, radius, parts, sealed,
      born: performance.now(),
      // Self-healing: even if the close message never arrives, this expires.
      expiresAt: performance.now() + def.durationMs + 500,
      // A sealed domain never follows its caster: everyone it trapped would be
      // dragged around behind them. sorcerers.js forbids the combination.
      follow: !def.sealed && def.follow !== false,
      owner: ownerId,
    });
  }

  _closeDome(ownerId) {
    const dome = this._domes.get(ownerId);
    if (!dome) return;
    this._domes.delete(ownerId);
    this.scene.remove(dome.group);
    for (const part of dome.parts) part.material.dispose();
  }

  /** Keep domes on their owners, and animate the open/close. */
  _updateDomes(dt, ctx) {
    const now = performance.now();
    for (const dome of [...this._domes.values()]) {
      if (now >= dome.expiresAt) { this._closeDome(dome.owner); continue; }

      if (dome.follow) {
        const src = dome.owner === ctx.myId
          ? ctx.player.position
          : ctx.remotes.find?.((r) => r.id === dome.owner)?.group.position;
        if (src) dome.group.position.set(src.x, src.y + PLAYER.height * 0.5, src.z);
      }

      // Snap open over 220ms, then breathe. The snap is most of what sells it.
      //
      // The whole group is scaled rather than each shell, so the black outer wall
      // and the barrier it represents stay exactly the same size as each other.
      // Scaling them independently is how you get a visible dome that people can
      // walk through, or an invisible wall a metre outside the one they can see.
      const age = now - dome.born;
      const open = clamp01(age / 220);
      const breathe = 1 + Math.sin(age * 0.004) * 0.012;
      dome.group.scale.setScalar(open * breathe);
      dome.cage.rotation.y += dt * 0.16;
      dome.cage.material.opacity = (0.14 + 0.1 * Math.sin(age * 0.006)) * open;
    }
  }

  /**
   * The blades of a cleave: thin additive planes fanned across the cone, which
   * is both cheap and exactly the shape of the hitbox we just tested.
   */
  _spawnSlashes(origin, dir, def, color = null) {
    const n = def.slashes ?? 4;
    const tint = new THREE.Color(color ?? this.sorcerer.color);
    const reach = def.range ?? 10;

    for (let i = 0; i < n; i++) {
      const geo = new THREE.PlaneGeometry(reach * 0.9, 0.16);
      const mat = new THREE.MeshBasicMaterial({
        color: tint, transparent: true, opacity: 0.95,
        blending: THREE.AdditiveBlending, depthWrite: false,
        side: THREE.DoubleSide,
      });
      const mesh = new THREE.Mesh(geo, mat);

      // Fan the blades across the cone, then roll each one so they cross.
      const t = n === 1 ? 0 : (i / (n - 1)) * 2 - 1;
      const d = dir.clone().applyAxisAngle(
        new THREE.Vector3(0, 1, 0), t * (def.angle ?? 0.5) * 0.8,
      );
      mesh.position.copy(origin).addScaledVector(d, reach * 0.45);
      mesh.lookAt(mesh.position.clone().add(_a.copy(d).cross(new THREE.Vector3(0, 1, 0))));
      mesh.rotateZ(t * 0.9 + (Math.random() - 0.5) * 0.5);

      this.scene.add(mesh);
      this._fx.push({ mesh, life: 0.22, maxLife: 0.22, kind: 'slash', grow: 1.06 });
    }
  }

  /**
   * A brief flare at the point a technique was cast.
   *
   * Small, quick, and the same for every technique on purpose — it is not the
   * effect, it is the attribution: somebody over there just used something.
   */
  _spawnCast(at, color) {
    const mesh = new THREE.Sprite(new THREE.SpriteMaterial({
      color: new THREE.Color(color), transparent: true, opacity: 0.95,
      blending: THREE.AdditiveBlending, depthWrite: false, fog: false,
    }));
    mesh.position.copy(at);
    mesh.scale.setScalar(0.9);
    this.scene.add(mesh);
    this._fx.push({ mesh, life: 0.24, maxLife: 0.24, kind: 'cast', grow: 3.2 });
  }

  /** A flat expanding ring: teleports, at both ends. */
  _spawnRing(at, color) {
    const mat = new THREE.MeshBasicMaterial({
      color: new THREE.Color(color), transparent: true, opacity: 0.9,
      blending: THREE.AdditiveBlending, depthWrite: false,
      side: THREE.DoubleSide,
    });
    const mesh = new THREE.Mesh(this._shared.ringGeo, mat);
    mesh.position.set(at.x ?? at[0], (at.y ?? at[1]) + 0.05, at.z ?? at[2]);
    mesh.rotation.x = -Math.PI / 2;
    this.scene.add(mesh);
    this._fx.push({ mesh, life: 0.35, maxLife: 0.35, kind: 'ring', grow: 9 });
  }

  /**
   * A shell centred on us — Infinity refusing a bullet. Positioned every frame
   * rather than parented, because the camera lives in another scene.
   */
  _spawnShell(at, radius, color, life) {
    const mat = new THREE.MeshBasicMaterial({
      color, transparent: true, opacity: 0.5,
      blending: THREE.AdditiveBlending, depthWrite: false,
      side: THREE.DoubleSide, wireframe: true,
    });
    const mesh = new THREE.Mesh(this._shared.cageGeo, mat);
    mesh.scale.setScalar(radius);
    this.scene.add(mesh);
    this._fx.push({
      mesh, life, maxLife: life, kind: 'shell', grow: 1.4,
      followSelf: !at,
      radius,
    });
    if (at) mesh.position.copy(at);
  }

  _updateFx(dt, ctx) {
    for (let i = this._fx.length - 1; i >= 0; i--) {
      const fx = this._fx[i];
      fx.life -= dt;
      if (fx.life <= 0) {
        this.scene.remove(fx.mesh);
        fx.mesh.material.dispose();
        // Ring and cage geometries are shared; slash planes are per-instance.
        if (fx.kind === 'slash') fx.mesh.geometry.dispose();
        this._fx.splice(i, 1);
        continue;
      }
      const t = 1 - fx.life / fx.maxLife;
      fx.mesh.material.opacity = (1 - t) * (fx.kind === 'slash' ? 0.95 : 0.7);
      if (fx.kind === 'ring') fx.mesh.scale.setScalar(0.3 + t * fx.grow);
      if (fx.kind === 'cast') fx.mesh.scale.setScalar(0.9 + t * fx.grow);
      if (fx.kind === 'slash') fx.mesh.scale.setScalar(1 + t * (fx.grow - 1));
      if (fx.kind === 'shell') {
        fx.mesh.scale.setScalar(fx.radius * (1 + t * 0.5));
        if (fx.followSelf) {
          fx.mesh.position.copy(ctx.player.position);
          fx.mesh.position.y += PLAYER.height * 0.5;
        }
      }
    }
  }

  /**
   * Drop every world-space effect, and end our own domain with them.
   *
   * Called on a map change for exactly the reason bullet decals are: a dome is
   * positioned against a level that no longer exists.
   *
   * Ending the DOMAIN and not just its dome is the part that matters. Clearing
   * only the visuals left an invisible domain still running its ticks from a
   * centre on the old map, quietly damaging people who had already been moved
   * somewhere else. No close message goes out from here — there is no dispatcher
   * at this level — but every dome carries its own expiry as a safety net, so
   * other clients drop theirs without being told.
   */
  clearWorldEffects() {
    this.domain = null;
    this._buff = null;
    this.barrier = null;
    for (const id of [...this._domes.keys()]) this._closeDome(id);
    for (const fx of this._fx) {
      this.scene.remove(fx.mesh);
      fx.mesh.material.dispose();
      if (fx.kind === 'slash') fx.mesh.geometry.dispose();
    }
    this._fx.length = 0;
  }

  // -------------------------------------------------------------------------
  // Geometry helpers
  // -------------------------------------------------------------------------

  _muzzle(camera) {
    return camera.position.clone().addScaledVector(forwardOf(camera), 0.6);
  }

  /** Whichever living enemy our aim ray touches first, within `range`. */
  _aimedPlayer(ctx, dir, origin, range) {
    const meshes = [];
    for (const r of ctx.remotes) meshes.push(...r.hitTargets());
    if (meshes.length === 0) return null;

    this._ray.set(origin, dir);
    this._ray.near = 0;
    this._ray.far = range;

    // World geometry is included so you cannot swap with somebody through a
    // wall: whatever the ray meets FIRST wins.
    const hits = this._ray.intersectObjects([...meshes, ...this.hitMeshes], false);
    const first = hits[0];
    const id = first?.object.userData.playerId;
    if (id === undefined) return null;
    return ctx.remotes.find((r) => r.id === id && !r.dead) ?? null;
  }

  _nearestEnemy(ctx, range) {
    let best = null;
    let bestDist = range;
    for (const r of ctx.remotes) {
      if (r.dead) continue;
      const d = r.group.position.distanceTo(ctx.player.position);
      if (d < bestDist) { bestDist = d; best = r; }
    }
    return best;
  }

  /** Same line-of-sight test the splash code uses, for the same reason. */
  _occluded(from, to, dist) {
    _c.subVectors(to, from).normalize();
    this._ray.set(from, _c);
    this._ray.near = 0;
    this._ray.far = dist - 0.3;
    return this._ray.intersectObjects(this.hitMeshes, false).length > 0;
  }
}

// Shared geometry: one sphere and one ring for every dome and every teleport in
// the game. Creating these per effect would churn GPU buffers for nothing.
function buildSharedAssets() {
  return {
    domeGeo: new THREE.SphereGeometry(1, 24, 16),
    cageGeo: new THREE.IcosahedronGeometry(1, 2),
    ringGeo: new THREE.RingGeometry(0.55, 0.75, 28),
  };
}

function forwardOf(camera) {
  return new THREE.Vector3(0, 0, -1).applyQuaternion(camera.quaternion);
}

const clamp01 = (n) => (Number.isFinite(n) ? Math.max(0, Math.min(1, n)) : 0);
const round2 = (n) => Math.round(n * 100) / 100;
