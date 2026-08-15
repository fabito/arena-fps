// ---------------------------------------------------------------------------
// tools/bot.js   —   node tools/bot.js   (npm run bot)
//
// A scripted opponent, so the arena isn't empty when you're testing alone.
//
//   npm run bot                        one bot on localhost:3000
//   npm run bot -- -n 3                three of them
//   npm run bot -- --sorcerer sukuna   pick who they play
//   npm run bot -- --passive           a moving target that never fights back
//   npm run bot -- --port 3123 --name Dummy
//
// It is an ORDINARY CLIENT. It speaks the same protocol as the browser, gets no
// special treatment from the server, and is subject to the same validation — the
// damage it claims is capped against the sorcerer it picked, exactly like yours.
// If a change breaks the bot, it has broken real clients too, which is most of
// why this is worth having.
//
// ---------------------------------------------------------------------------
// IT HAS TO COLLIDE PROPERLY
//
// The obvious shortcut is to lerp between spawn points and let the bot walk
// through walls. Don't: half of what you use a bot for is watching it from across
// the map, and one that strolls through a pillar is useless for judging whether
// anything looks right.
//
// So it runs a cut-down version of player.js against the same map data the
// browser renders — `map.obstacles` is plain numbers, no three.js in sight, which
// is the same property that lets validate-maps.js check geometry outside a
// browser. It walks, it steps up stairs, it stops at walls, and it stays inside
// the boundary.
//
// What it deliberately cannot do: jump. So it reaches anything with stairs or a
// step under PLAYER.stepHeight and nothing else, which is honest — a bot that
// hopped onto crates would need real pathfinding to know when to bother.
// ---------------------------------------------------------------------------

import { WebSocket } from 'ws';
import {
  MSG, PROTOCOL_VERSION, PLAYER, TICK_MS, WEAPONS, PROJECTILES,
  SORCERER_ORDER, getSorcerer, getMap, DEFAULT_MAP_ID, isSorcererId,
  falloffMultiplier, shotInterval, weaponCode, CURSED,
} from '../src/shared.js';

// ---------------------------------------------------------------------------
// Arguments
// ---------------------------------------------------------------------------

/**
 * Parse the command line into options and positionals.
 *
 * Written out rather than done with `indexOf` because the shortcut version had
 * two bugs at once: `-n 3` wasn't matched at all (it looked for `--n`), and the
 * loose "first bare number is the port" rule then grabbed the `3` that belonged
 * to `-n` and tried to connect to localhost:3.
 *
 * Options take a value unless they're in `FLAGS`; anything left over is a
 * positional, so `node tools/bot.js 3123` still works.
 */
const FLAGS = new Set(['passive', 'verbose', 'help']);

function parseArgs(argv) {
  const opts = {};
  const positional = [];

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (!arg.startsWith('-')) { positional.push(arg); continue; }

    const key = arg.replace(/^--?/, '');
    if (FLAGS.has(key)) { opts[key] = true; continue; }

    const next = argv[i + 1];
    if (next === undefined || next.startsWith('--')) {
      console.error(`option --${key} needs a value`);
      process.exit(1);
    }
    opts[key] = next;
    i++; // consumed
  }
  return { opts, positional };
}

const { opts, positional } = parseArgs(process.argv.slice(2));

if (opts.help) {
  console.log(`
usage: npm run bot [-- options]

  --port N        server port                       (default 3000)
  -n N            how many bots                     (default 1)
  --name NAME     name them, numbered if more than one
  --sorcerer ID   ${SORCERER_ORDER.join(' | ')}
                  (default: one of each, in order)
  --passive       a moving target that never fights back
  --verbose       log every technique and domain
`);
  process.exit(0);
}

const PORT = Number(opts.port ?? positional[0] ?? 3000);
const COUNT = Math.max(1, Number(opts.n ?? 1));
const PASSIVE = !!opts.passive;
const BASE_NAME = opts.name ?? null;
const SORCERER = opts.sorcerer ?? null;
const VERBOSE = !!opts.verbose;

if (!Number.isFinite(PORT) || PORT <= 0 || !Number.isFinite(COUNT)) {
  console.error('--port and -n must be positive numbers');
  process.exit(1);
}

const NAMES = ['Yuji', 'Nanami', 'Panda', 'Inumaki', 'Toge', 'Nobara', 'Mei', 'Choso'];

// ---------------------------------------------------------------------------
// Geometry — the same rules player.js uses, in plain numbers
// ---------------------------------------------------------------------------

/**
 * Contact tolerance. Identical in purpose to the EPS in player.js: touching a
 * surface is contact, not collision, and without this the bot gets stuck the
 * instant it comes to rest flush against a wall.
 */
const EPS = 1e-3;

/** An obstacle's bounds. `y` is the BOTTOM; w/h/d are full extents. */
function bounds(o) {
  return {
    minX: o.x - o.w / 2, maxX: o.x + o.w / 2,
    minY: o.y, maxY: o.y + o.h,
    minZ: o.z - o.d / 2, maxZ: o.z + o.d / 2,
  };
}

function overlaps(a, b) {
  return a.minX < b.maxX - EPS && a.maxX > b.minX + EPS
      && a.minY < b.maxY - EPS && a.maxY > b.minY + EPS
      && a.minZ < b.maxZ - EPS && a.maxZ > b.minZ + EPS;
}

/** The bot's own box, feet-anchored, exactly as player.js builds it. */
function botBox(x, y, z) {
  const r = PLAYER.radius;
  return {
    minX: x - r, maxX: x + r,
    minY: y, maxY: y + PLAYER.height,
    minZ: z - r, maxZ: z + r,
  };
}

/**
 * Ray vs axis-aligned box, the slab method. Used for line of sight: without it
 * the bot happily shoots you through the middle of a building.
 *
 * @returns {number|null} distance along the ray, or null for a miss
 */
function rayBox(ox, oy, oz, dx, dy, dz, b) {
  let near = 0;
  let far = Infinity;

  for (const [o, d, min, max] of [
    [ox, dx, b.minX, b.maxX],
    [oy, dy, b.minY, b.maxY],
    [oz, dz, b.minZ, b.maxZ],
  ]) {
    if (Math.abs(d) < 1e-8) {
      if (o < min || o > max) return null; // parallel and outside this slab
      continue;
    }
    let t1 = (min - o) / d;
    let t2 = (max - o) / d;
    if (t1 > t2) [t1, t2] = [t2, t1];
    near = Math.max(near, t1);
    far = Math.min(far, t2);
    if (near > far) return null;
  }
  return near;
}

// ---------------------------------------------------------------------------
// The bot
// ---------------------------------------------------------------------------

class Bot {
  /**
   * @param {object} opts
   * @param {string} opts.name
   * @param {string} opts.sorcerer
   */
  constructor({ name, sorcerer }) {
    this.name = name;
    this.sorcererId = sorcerer;
    this.sorcerer = getSorcerer(sorcerer);

    this.id = null;
    this.map = getMap(DEFAULT_MAP_ID);
    this.colliders = [];

    this.pos = [0, 0, 0];
    this.yaw = 0;
    this.pitch = 0;
    this.velY = 0;
    this.dead = false;

    this.health = this.sorcerer.stats.maxHealth;
    this.weapon = this.sorcerer.loadout[0];

    /** Everyone else, from snapshots. id -> { pos, dead } */
    this.others = new Map();

    /** Where we're walking. Re-picked on arrival, on a block, or on a timeout. */
    this.waypoint = null;
    this.waypointAt = 0;

    this.lastShotAt = 0;
    this.lastTechAt = 0;
    this.domainReadyAt = 0;
    this.damageDealt = 0;
    /** Our own domain, while it's open. */
    this.domain = null;

    this.ws = new WebSocket(`ws://localhost:${PORT}`);
    this.ws.on('open', () => this._hello());
    this.ws.on('message', (raw) => this._onMessage(raw));
    this.ws.on('close', () => {
      clearInterval(this._timer);
      console.log(`[bot] ${this.name} disconnected`);
    });
    this.ws.on('error', (err) => console.error(`[bot] ${this.name}: ${err.message}`));
  }

  /**
   * Frame the message.
   *
   * `type` is spread LAST, deliberately, for the same reason net.js does it: a
   * payload carrying its own `type` field would otherwise replace the message
   * type, which is exactly the bug that stopped projectiles being relayed for so
   * long. A bot that got this wrong would silently fire invisible rockets.
   */
  send(type, data = {}) {
    if (this.ws.readyState !== WebSocket.OPEN) return;
    this.ws.send(JSON.stringify({ ...data, type }));
  }

  _hello() {
    this.send(MSG.HELLO, {
      name: this.name,
      protocol: PROTOCOL_VERSION,
      sorc: this.sorcererId,
    });
  }

  _onMessage(raw) {
    let msg;
    try {
      msg = JSON.parse(raw);
    } catch {
      return;
    }

    switch (msg.type) {
      case MSG.INIT:
        this.id = msg.id;
        this._loadMap(msg.match?.map);
        this._spawnAt(msg.you.pos, msg.you.yaw);
        for (const p of msg.players) this.others.set(p.id, { pos: p.pos, dead: !!p.dead });
        console.log(
          `[bot] ${this.name} joined as #${this.id} playing ${this.sorcerer.name}`
          + ` on ${this.map.name}`,
        );
        // Only start simulating once we know where we are.
        this._timer = setInterval(() => this._tick(), TICK_MS);
        break;

      case MSG.SNAPSHOT:
        for (const row of msg.players) {
          if (row[0] === this.id) continue;
          this.others.set(row[0], { pos: [row[1], row[2], row[3]], dead: !!(row[6] & 1) });
        }
        break;

      case MSG.MAP:
        this._loadMap(msg.match?.map);
        for (const [id, x, y, z, yaw] of msg.players ?? []) {
          if (id === this.id) this._spawnAt([x, y, z], yaw);
        }
        break;

      case MSG.ROUND:
        this._loadMap(msg.match?.map);
        break;

      case MSG.SPAWNED:
        if (msg.id === this.id) this._spawnAt(msg.pos, msg.yaw);
        else if (this.others.has(msg.id)) this.others.get(msg.id).dead = false;
        break;

      case MSG.LEAVE:
        this.others.delete(msg.id);
        break;

      case MSG.DAMAGED:
        this._takeDamage(msg.amount, msg.by);
        break;

      // A cursed technique landed on us. Status effects are ignored (a bot has
      // no screen to blind and no aim to slow), but the damage is real and a
      // Boogie Woogie swap MUST be honoured — otherwise the bot appears to snap
      // straight back and Todo's technique looks broken.
      case MSG.AFFLICTED:
        if (Array.isArray(msg.tp) && msg.tp.length === 3) {
          this.pos = [...msg.tp];
          this.velY = 0;
          if (VERBOSE) console.log(`[bot] ${this.name} was swapped to ${msg.tp}`);
        }
        if (msg.amount) this._takeDamage(msg.amount, msg.by);
        break;

      case 'error':
        console.error(`[bot] ${this.name}: server said "${msg.message}"`);
        break;
    }
  }

  _loadMap(mapId) {
    const map = getMap(mapId);
    if (map === this.map && this.colliders.length > 0) return;
    this.map = map;

    this.colliders = map.obstacles.map(bounds);
    // The four boundary walls are added by world.js on the client, not stored in
    // the map, so the bot has to know its own cage or it walks out of the level.
    const half = map.arena.size / 2 - map.arena.wallThickness / 2;
    this.limit = half - PLAYER.radius - 0.1;

    this.waypoint = null;
    this.domain = null;
  }

  _spawnAt(pos, yaw) {
    this.pos = [...pos];
    this.yaw = yaw ?? 0;
    this.velY = 0;
    this.dead = false;
    this.health = this.sorcerer.stats.maxHealth;
    this.damageDealt = 0;
    this.domain = null;
    this.waypoint = null;
  }

  _takeDamage(amount, by) {
    if (this.dead) return;
    const taken = Math.max(1, Math.round(amount * this.sorcerer.stats.damageTaken));
    this.health -= taken;
    if (this.health > 0) return;

    // The victim decides when it dies, same as any client.
    this.dead = true;
    this.health = 0;
    this.domain = null;
    this.send(MSG.DIED, { by, headshot: false });
    if (VERBOSE) console.log(`[bot] ${this.name} died to #${by}`);
  }

  // -------------------------------------------------------------------------
  // Per tick
  // -------------------------------------------------------------------------

  _tick() {
    const now = Date.now();

    if (!this.dead) {
      this._move();
      if (!PASSIVE) {
        this._fight(now);
        this._runDomain(now);
      }
    }

    let flags = 0;
    if (this.dead) flags |= 1;                 // FLAG.DEAD
    if (this.velY === 0) flags |= 1 << 2;      // FLAG.GROUNDED
    if (this.domain) flags |= 1 << 4;          // FLAG.DOMAIN

    this.send(MSG.STATE, {
      p: this.pos.map(r2),
      y: r3(this.yaw),
      pt: r3(this.pitch),
      f: flags,
      w: weaponCode(this.weapon),
    });
  }

  // -------------------------------------------------------------------------
  // Movement
  // -------------------------------------------------------------------------

  /** The highest surface we could stand on at (x, z), given where our feet are. */
  _support(x, z, feetY) {
    let top = 0; // the arena floor
    const foot = { minX: x - PLAYER.radius, maxX: x + PLAYER.radius, minZ: z - PLAYER.radius, maxZ: z + PLAYER.radius };
    for (const c of this.colliders) {
      if (foot.minX >= c.maxX || foot.maxX <= c.minX) continue;
      if (foot.minZ >= c.maxZ || foot.maxZ <= c.minZ) continue;
      // Only surfaces we could step onto, or are already above. A 2.5m wall is
      // not a floor — the same rule that stops the player climbing by walking.
      if (c.maxY > feetY + PLAYER.stepHeight) continue;
      if (c.maxY > top) top = c.maxY;
    }
    return top;
  }

  _blocked(x, y, z) {
    const box = botBox(x, y, z);
    for (const c of this.colliders) if (overlaps(box, c)) return true;
    return false;
  }

  _move() {
    const now = Date.now();

    // Pick somewhere to go: a spawn point, which the map guarantees is a legal
    // place to stand and (per validate-maps) has room to walk out of.
    if (!this.waypoint || now - this.waypointAt > 12_000) this._repick();

    const [wx, , wz] = this.waypoint;
    let dx = wx - this.pos[0];
    let dz = wz - this.pos[2];
    const dist = Math.hypot(dx, dz);
    if (dist < 1.2) { this._repick(); return; }

    dx /= dist;
    dz /= dist;

    // Face where we're going. Yaw 0 faces -Z, as in player.js.
    this.yaw = Math.atan2(-dx, -dz);

    const speed = PLAYER.walkSpeed * 0.62 * this.sorcerer.stats.speed;
    const step = speed * (TICK_MS / 1000);

    // Try the full move, then each axis alone, so we slide along walls instead of
    // stopping dead against them.
    const tries = [[dx * step, dz * step], [dx * step, 0], [0, dz * step]];
    let moved = false;

    for (const [mx, mz] of tries) {
      const nx = this.pos[0] + mx;
      const nz = this.pos[2] + mz;
      if (Math.abs(nx) > this.limit || Math.abs(nz) > this.limit) continue;

      // Stand on whatever is there, then check we actually fit. Resolving in
      // that order is what lets the bot walk up stairs: the step becomes its
      // floor rather than a wall in its way.
      const support = this._support(nx, nz, this.pos[1]);
      if (this._blocked(nx, support, nz)) continue;

      this.pos[0] = nx;
      this.pos[2] = nz;
      this.pos[1] = support;
      moved = true;
      break;
    }

    // Wedged in a corner the waypoint is on the far side of. Pick another.
    if (!moved) this._repick();
  }

  _repick() {
    const spawns = this.map.spawns;
    let choice = spawns[(Math.random() * spawns.length) | 0].pos;

    // Two thirds of the time, head for whoever is alive instead, so the bot
    // actually turns up rather than orbiting the map on its own.
    const living = [...this.others.values()].filter((o) => !o.dead);
    if (living.length > 0 && Math.random() < 0.66) {
      choice = living[(Math.random() * living.length) | 0].pos;
    }

    this.waypoint = choice;
    this.waypointAt = Date.now();
  }

  // -------------------------------------------------------------------------
  // Fighting
  // -------------------------------------------------------------------------

  /** Eye position, for shots and sight lines. */
  get eye() {
    return [this.pos[0], this.pos[1] + PLAYER.eyeHeight, this.pos[2]];
  }

  /** Can we see this point? */
  _canSee(from, to) {
    const dx = to[0] - from[0];
    const dy = to[1] - from[1];
    const dz = to[2] - from[2];
    const dist = Math.hypot(dx, dy, dz) || 1;
    const [ux, uy, uz] = [dx / dist, dy / dist, dz / dist];

    for (const c of this.colliders) {
      const t = rayBox(from[0], from[1], from[2], ux, uy, uz, c);
      if (t !== null && t < dist - 0.3) return false;
    }
    return true;
  }

  /** Nearest living player we can see, with the distance to their chest. */
  _target() {
    let best = null;
    let bestDist = Infinity;
    for (const [id, o] of this.others) {
      if (o.dead) continue;
      const chest = [o.pos[0], o.pos[1] + PLAYER.height * 0.55, o.pos[2]];
      const d = Math.hypot(chest[0] - this.eye[0], chest[1] - this.eye[1], chest[2] - this.eye[2]);
      if (d >= bestDist) continue;
      if (!this._canSee(this.eye, chest)) continue;
      best = { id, chest, dist: d };
      bestDist = d;
    }
    return best;
  }

  _fight(now) {
    const target = this._target();
    if (!target) return;

    // Look at them. This is what makes the avatar read as paying attention.
    const dx = target.chest[0] - this.eye[0];
    const dy = target.chest[1] - this.eye[1];
    const dz = target.chest[2] - this.eye[2];
    this.yaw = Math.atan2(-dx, -dz);
    this.pitch = Math.atan2(dy, Math.hypot(dx, dz));

    this._maybeShoot(now, target);
    this._maybeTechnique(now, target);
    this._maybeDomain(now, target);
  }

  _maybeShoot(now, target) {
    const def = WEAPONS[this.weapon];
    if (def.kind !== 'hitscan') return;
    if (target.dist > def.range * 0.7) return;
    // Slower than the weapon's real rate: a bot firing at a rifle's full 480rpm
    // with perfect tracking is not a test, it's a wall of damage.
    if (now - this.lastShotAt < shotInterval(def) * 2.4) return;
    this.lastShotAt = now;

    // Deliberately imperfect. It has to be possible to lose a fight to this and
    // possible to win one, so it lands roughly a third of what it fires.
    const hits = Math.random() < 0.34;
    const spread = hits ? 0 : 0.06;
    const end = [
      target.chest[0] + (Math.random() - 0.5) * spread * target.dist,
      target.chest[1] + (Math.random() - 0.5) * spread * target.dist,
      target.chest[2] + (Math.random() - 0.5) * spread * target.dist,
    ];

    // Tracers and the report, so you can see and hear where it came from.
    this.send(MSG.SHOOT, { from: this.eye.map(r2), tos: [end.map(r2)], w: this.weapon });

    if (!hits) return;
    const damage = Math.max(1, Math.round(
      def.damage * def.pellets * falloffMultiplier(def, target.dist)
      * this.sorcerer.stats.damage,
    ));
    this.send(MSG.HIT, { target: target.id, amount: damage, headshot: false });
    this.damageDealt += damage;
  }

  /**
   * Use the sorcerer's technique. Every type is supported, because the point of
   * the bot is to let you stand in front of each one and see what it looks like.
   */
  _maybeTechnique(now, target) {
    const t = this.sorcerer.technique;
    if (now - this.lastTechAt < t.cooldownMs) return;

    const dir = unit(this.eye, target.chest);

    if (t.type === 'cleave' || t.type === 'sweep') {
      if (target.dist > t.range) return;
      this.lastTechAt = now;
      this.send(MSG.TECHNIQUE, {
        sorc: this.sorcererId, tech: t.type,
        o: this.eye.map(r2), d: dir.map(r3),
      });
      const falloff = 1 - (1 - (t.falloff ?? 1)) * (target.dist / t.range);
      const damage = Math.max(1, Math.round(t.damage * falloff * this.sorcerer.stats.damage));
      const push = t.knockback
        ? [dir[0] * t.knockback, (dir[1] + (t.upBias ?? 0.4)) * t.knockback, dir[2] * t.knockback]
        : undefined;
      this.send(MSG.CURSE, { target: target.id, amount: damage, push: push?.map(r2) });
      this.damageDealt += damage;
      this._say(`used ${t.name} on #${target.id} for ${damage}`);
      return;
    }

    if (t.type === 'swap') {
      if (target.dist > t.range) return;
      this.lastTechAt = now;
      const to = [...this.others.get(target.id).pos];
      this.send(MSG.TECHNIQUE, {
        sorc: this.sorcererId, tech: 'swap',
        o: this.eye.map(r2), d: dir.map(r3), to: to.map(r2),
      });
      // We claim nothing about where THEY go: the server substitutes our own
      // position. We move ourselves, exactly as the browser client does.
      this.send(MSG.CURSE, { target: target.id, swap: true });
      this.pos = to;
      this._say(`swapped places with #${target.id}`);
      return;
    }

    // Projectiles: Red, Hairpin, Divine Dogs. Fired for real, then detonated at
    // whatever they would have reached, so you see the thing coming and hear it
    // land in roughly the right place.
    if (t.type === 'blast' || t.type === 'shikigami') {
      const pdef = PROJECTILES[t.projectile];
      if (target.dist > 60) return;
      this.lastTechAt = now;

      const count = t.count ?? 1;
      for (let i = 0; i < count; i++) {
        const pid = `${this.id}:${Math.random().toString(36).slice(2, 8)}`;
        const v = [dir[0] * pdef.speed, dir[1] * pdef.speed, dir[2] * pdef.speed];
        const origin = [
          this.eye[0] + dir[0] * 0.6, this.eye[1] + dir[1] * 0.6, this.eye[2] + dir[2] * 0.6,
        ];
        this.send(MSG.PROJECTILE, { pid, k: t.projectile, o: origin.map(r2), v: v.map(r2) });

        // Detonate when it would have arrived. The owner decides this, and we
        // are the owner.
        const flightMs = (target.dist / pdef.speed) * 1000;
        setTimeout(() => {
          if (this.dead) return;
          const at = this.others.get(target.id)?.pos;
          const p = at ? [at[0], at[1] + 0.9, at[2]] : target.chest;
          this.send(MSG.EXPLOSION, { pid, k: t.projectile, p: p.map(r2) });
          const ex = pdef.explosion;
          const damage = Math.round(ex.damage * 0.8 * this.sorcerer.stats.damage);
          this.send(MSG.HIT, {
            target: target.id, amount: damage, headshot: false,
            push: [dir[0] * ex.knockback * 0.5, ex.knockback * ex.upBias, dir[2] * ex.knockback * 0.5].map(r2),
          });
          this.damageDealt += damage;
        }, Math.min(flightMs, 2500));
      }
      this._say(`cast ${t.name} at #${target.id}`);
    }
  }

  /**
   * Open a domain when one is available and somebody is close enough to be
   * caught by it — which is the whole reason you'd want a bot for this feature.
   * You get to be on the receiving end of a sealed barrier without opening a
   * second browser and asking a friend to stand still.
   *
   * The damage gate is honoured. The bot has to earn its domain like anyone else.
   */
  _maybeDomain(now, target) {
    const d = this.sorcerer.domain;
    if (this.domain) return;
    if (now < this.domainReadyAt) return;
    if (this.damageDealt < (d.requireDamage ?? CURSED.domainDamage)) return;

    // Only worth opening if it lands on somebody. Half the radius, so they are
    // properly inside it rather than clipping the rim.
    const reach = d.radius > 0 ? this.domainRadius(d) * 0.5 : 12;
    if (target.dist > reach) return;

    const centre = [this.pos[0], this.pos[1] + PLAYER.height * 0.5, this.pos[2]];
    this.domain = {
      def: d,
      centre,
      endsAt: now + d.durationMs,
      nextTickAt: now + (d.tickMs ?? 400),
    };
    this.damageDealt = 0;
    this.domainReadyAt = now + d.cooldownMs;

    this.send(MSG.DOMAIN, { sorc: this.sorcererId, open: true, p: centre.map(r2) });
    console.log(`[bot] ${this.name} opened ${d.name}${d.sealed ? ' — sealed' : ''}`);
  }

  /**
   * The same map-relative clamp cursed.js applies. It has to be the same, or the
   * bot would damage people standing outside a wall they can see.
   */
  domainRadius(def) {
    if (!def.sealed || !(def.radius > 0)) return def.radius;
    return Math.min(def.radius, this.map.arena.size * CURSED.maxDomainSpan);
  }

  /** Run our open domain: tick damage and status at everyone inside it. */
  _runDomain(now) {
    const dom = this.domain;
    if (!dom) return;

    if (now >= dom.endsAt) {
      this.domain = null;
      this.send(MSG.DOMAIN, { sorc: this.sorcererId, open: false });
      return;
    }
    if (now < dom.nextTickAt) return;
    dom.nextTickAt = now + (dom.def.tickMs ?? 400);

    const def = dom.def;
    if (!def.radius) return;
    const radius = this.domainRadius(def);

    for (const [id, o] of this.others) {
      if (o.dead) continue;
      const chest = [o.pos[0], o.pos[1] + PLAYER.height * 0.55, o.pos[2]];
      const dist = Math.hypot(
        chest[0] - dom.centre[0], chest[1] - dom.centre[1], chest[2] - dom.centre[2],
      );
      if (dist > radius) continue;
      // A completed domain ignores cover; an incomplete one doesn't.
      if (!def.sureHit && !this._canSee(dom.centre, chest)) continue;

      const payload = { target: id };
      if (def.tickDamage) {
        payload.amount = Math.max(1, Math.round(def.tickDamage * this.sorcerer.stats.damage));
        this.damageDealt += payload.amount;
      }
      if (def.afflict) {
        const a = def.afflict;
        if (a.blind) payload.blind = a.blind;
        if (a.slow) payload.slow = a.slow;
        payload.ms = Math.min(a.ms ?? 600, CURSED.maxAfflictMs);
        payload.tone = a.tone ?? (def.sureHit ? 'void' : 'shadow');
      }
      this.send(MSG.CURSE, payload);
    }
  }

  _say(what) {
    if (VERBOSE) console.log(`[bot] ${this.name} ${what}`);
  }
}

const r2 = (n) => Math.round(n * 100) / 100;
const r3 = (n) => Math.round(n * 1000) / 1000;

function unit(from, to) {
  const dx = to[0] - from[0];
  const dy = to[1] - from[1];
  const dz = to[2] - from[2];
  const d = Math.hypot(dx, dy, dz) || 1;
  return [dx / d, dy / d, dz / d];
}

// ---------------------------------------------------------------------------
// Go
// ---------------------------------------------------------------------------

if (SORCERER && !isSorcererId(SORCERER)) {
  console.error(
    `unknown sorcerer "${SORCERER}". Pick one of: ${SORCERER_ORDER.join(', ')}`,
  );
  process.exit(1);
}

console.log(
  `\nspawning ${COUNT} bot${COUNT === 1 ? '' : 's'} on localhost:${PORT}`
  + `${PASSIVE ? ' (passive: they will not fight back)' : ''}\n`,
);

const bots = [];
for (let i = 0; i < COUNT; i++) {
  // Stagger the joins. Everyone arriving in the same millisecond is a fine
  // stress test and a poor way to watch anything.
  setTimeout(() => {
    bots.push(new Bot({
      name: BASE_NAME ? (COUNT > 1 ? `${BASE_NAME}${i + 1}` : BASE_NAME) : NAMES[i % NAMES.length],
      // Spread them across the roster unless told otherwise, so you get to see
      // several different techniques used at you.
      sorcerer: SORCERER ?? SORCERER_ORDER[i % SORCERER_ORDER.length],
    }));
  }, i * 400);
}

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    for (const b of bots) b.ws.close(1000, 'bot left');
    setTimeout(() => process.exit(0), 120);
  });
}
