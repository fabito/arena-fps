// ---------------------------------------------------------------------------
// tools/validate-sorcerers.js   —   node tools/validate-sorcerers.js
//                                  (runs as part of npm run validate)
//
// sorcerers.js is pure data with no three.js in it, which puts it in the same
// category as the maps: trivially checkable outside a browser. These are the
// checks that catch the mistakes this table actually invites.
//
//   * a loadout naming a weapon that doesn't exist (you spawn holding nothing)
//   * more weapons in a loadout than there are number keys to select them
//   * a technique that costs more than the meter holds (a button that can never
//     be pressed)
//   * a status effect lasting longer than the domain that applies it, which is
//     how you write a stun that outlives its cause
//   * a domain whose ticks add up to more than a full health bar's worth of
//     unavoidable damage, when the domain is sure-hit and cannot be escaped
//   * a SEALED domain that also follows its caster, which would drag everyone it
//     trapped around the map behind them
//   * a sealed domain too small to fight inside, which is a coffin, not a domain
//   * an ultimate that can't be earned, or is gated so high nobody ever sees it
//   * the server's damage cap drifting below what an honest client can deal,
//     which is the exact failure mode the README already describes: a cap that
//     hadn't heard of the shotgun rejected every shotgun blast as cheating
//
// Exit code is nonzero on any error, so it works as a CI gate.
// ---------------------------------------------------------------------------

import {
  SORCERERS, SORCERER_ORDER, DEFAULT_SORCERER_ID, CURSED,
  WEAPONS, PROJECTILES, PLAYER, MAX_HIT_DAMAGE, maxHitDamageFor,
  energyRules, MAPS, MAP_ORDER,
} from '../src/shared.js';

const errors = [];
const warnings = [];
const err = (who, msg) => errors.push(`${who}: ${msg}`);
const warn = (who, msg) => warnings.push(`${who}: ${msg}`);

/** How many number keys the client binds to weapon slots. */
const SLOT_KEYS = SORCERER_ORDER.length;

/** The technique types cursed.js knows how to execute. */
const KNOWN_TYPES = new Set(['blast', 'shikigami', 'cleave', 'sweep', 'swap']);

/** Below this, a sealed domain is a coffin rather than a space to fight in. */
const MIN_SEALED_RADIUS = 8;

// ---------------------------------------------------------------------------
// The sealed-domain clamp, checked once rather than per sorcerer.
//
// cursed.js caps a sealed radius at `maxDomainSpan` x the active map's size so no
// dome can ever seal a whole level. That constant has to leave a domain worth
// having on the SMALLEST map, or FOUNDRY silently turns every Domain Expansion
// into a phone box.
// ---------------------------------------------------------------------------

const smallestMap = Math.min(...MAP_ORDER.map((id) => MAPS[id].arena.size));
const clampedOnSmallest = smallestMap * CURSED.maxDomainSpan;

if (clampedOnSmallest < MIN_SEALED_RADIUS) {
  errors.push(
    `CURSED.maxDomainSpan (${CURSED.maxDomainSpan}) clamps sealed domains to `
    + `${clampedOnSmallest.toFixed(1)}m on the smallest map (${smallestMap}m), under the `
    + `${MIN_SEALED_RADIUS}m a domain needs to be fightable`,
  );
}
if (clampedOnSmallest * 2 >= smallestMap) {
  errors.push(
    `CURSED.maxDomainSpan (${CURSED.maxDomainSpan}) lets a sealed domain cover `
    + `${(clampedOnSmallest * 2).toFixed(0)}m of a ${smallestMap}m map — it would trap everyone on it`,
  );
}

if (!SORCERERS[DEFAULT_SORCERER_ID]) {
  errors.push(`DEFAULT_SORCERER_ID "${DEFAULT_SORCERER_ID}" is not in SORCERERS`);
}

if (SORCERER_ORDER.length !== Object.keys(SORCERERS).length) {
  errors.push(
    `SORCERER_ORDER has ${SORCERER_ORDER.length} entries but SORCERERS has `
    + `${Object.keys(SORCERERS).length} — one of them was forgotten`,
  );
}

const seenColors = new Map();

for (const id of SORCERER_ORDER) {
  const s = SORCERERS[id];
  if (!s) { errors.push(`SORCERER_ORDER names "${id}", which doesn't exist`); continue; }
  const who = s.name;

  if (s.id !== id) err(who, `id is "${s.id}" but it is registered as "${id}"`);
  if (!/^#[0-9a-f]{6}$/i.test(s.color)) err(who, `colour "${s.color}" is not #rrggbb`);

  // Two characters the same colour are two characters nobody can tell apart in
  // a firefight — the same argument the README makes about two maps looking
  // alike.
  if (seenColors.has(s.color)) {
    err(who, `shares its colour ${s.color} with ${seenColors.get(s.color)}`);
  }
  seenColors.set(s.color, who);

  // --- loadout -----------------------------------------------------------
  if (!Array.isArray(s.loadout) || s.loadout.length === 0) {
    err(who, 'has no loadout');
  } else {
    for (const w of s.loadout) {
      if (!WEAPONS[w]) err(who, `loadout names unknown weapon "${w}"`);
    }
    if (s.loadout.length > SLOT_KEYS) {
      err(who, `carries ${s.loadout.length} weapons but only ${SLOT_KEYS} number keys exist`);
    }
    if (new Set(s.loadout).size !== s.loadout.length) {
      err(who, 'carries the same weapon twice');
    }
  }

  // --- the meter ---------------------------------------------------------
  const rules = energyRules(s);
  const t = s.technique;
  const d = s.domain;

  if (!t) err(who, 'has no technique');
  if (!d) err(who, 'has no domain');
  if (!t || !d) continue;

  for (const [label, a] of [['technique', t], ['domain', d]]) {
    if (!(a.cost > 0)) err(who, `${label} "${a.name}" costs nothing`);
    if (a.cost > CURSED.maxEnergy) {
      err(who, `${label} "${a.name}" costs ${a.cost} but the meter holds ${CURSED.maxEnergy} — unusable`);
    }
    if (!(a.cooldownMs > 0)) err(who, `${label} "${a.name}" has no cooldown`);
    if (!a.name || !a.text) err(who, `${label} is missing a name or description`);
  }

  if (!KNOWN_TYPES.has(t.type)) {
    err(who, `technique type "${t.type}" is not one cursed.js implements (${[...KNOWN_TYPES].join(', ')})`);
  }

  // A technique nobody can afford twice in a row is fine; one that outruns its
  // own regeneration by a wide margin is a button that spends most of the match
  // greyed out, so it's worth saying out loud.
  if (rules.regen > 0) {
    const refill = t.cost / rules.regen * 1000;
    if (refill > t.cooldownMs * 2.2) {
      warn(who, `${t.name} recharges in ${Math.round(refill)}ms but is off cooldown after ${t.cooldownMs}ms — energy, not the cooldown, is the real limit`);
    }
  } else if (!(rules.perDamageDealt > 0 || rules.perDamageTaken > 0)) {
    err(who, 'has no regeneration AND no way to gain energy from fighting — the meter can never fill');
  }

  // --- projectile-backed techniques --------------------------------------
  if (t.type === 'blast' || t.type === 'shikigami') {
    if (!PROJECTILES[t.projectile]) {
      err(who, `technique fires unknown projectile "${t.projectile}"`);
    } else {
      const p = PROJECTILES[t.projectile];
      // A projectile that bounces AND has no fuse never detonates.
      if (p.bounce && !p.fuseMs) err(who, `projectile "${t.projectile}" bounces but has no fuse — it can never explode`);
      if (!p.explosion) err(who, `projectile "${t.projectile}" has no explosion`);
    }
  }
  if (t.type === 'cleave' || t.type === 'sweep') {
    if (!(t.range > 0) || !(t.angle > 0) || !(t.damage > 0)) {
      err(who, `${t.name} is a cone but is missing range, angle or damage`);
    }
  }
  if (t.type === 'swap' && !(t.range > 0)) err(who, `${t.name} needs a range`);

  // --- the domain --------------------------------------------------------
  if (!(d.durationMs > 0)) err(who, `${d.name} lasts no time at all`);
  if (d.cooldownMs <= d.durationMs) {
    err(who, `${d.name} lasts ${d.durationMs}ms but comes back after ${d.cooldownMs}ms — permanently open`);
  }

  const affectsOthers = d.radius > 0;
  if (!affectsOthers && !d.buff) {
    err(who, `${d.name} has no radius and no buff — it does nothing`);
  }

  // --- the damage you must earn it with ----------------------------------
  const owed = d.requireDamage ?? CURSED.domainDamage;
  if (!(owed > 0)) {
    err(who, `${d.name} can be opened without earning it — requireDamage must be positive`);
  }
  // A kill is roughly a health bar. More than four of them per domain and it is
  // a feature most matches will never show anybody.
  if (owed > PLAYER.maxHealth * 4) {
    warn(who, `${d.name} needs ${owed} damage to unlock — about ${(owed / PLAYER.maxHealth).toFixed(1)} kills, which few rounds will reach`);
  }
  // It must be earnable within one life's worth of fighting, or the cooldown is
  // decorative.
  if (owed < d.tickDamage) {
    warn(who, `${d.name} unlocks for less damage than one of its own ticks deals`);
  }

  // --- sealed barriers ---------------------------------------------------
  if (d.sealed) {
    if (!(d.radius > 0)) {
      err(who, `${d.name} is sealed but has no radius — there is no barrier to seal`);
    }
    // The barrier is fixed where it opens. A moving one would drag everybody it
    // caught across the map behind the caster.
    if (d.follow) {
      err(who, `${d.name} is both sealed and following — a moving barrier drags everyone it trapped`);
    }
    // Two players plus cover need room. Under about 8m a sealed domain is a
    // point-blank execution with no counterplay at all, whatever its damage says.
    if (d.radius < MIN_SEALED_RADIUS) {
      err(who, `${d.name} seals a ${d.radius}m space — too small to fight in, that's a coffin`);
    }
    // The runtime clamp keeps a dome from swallowing a level, so a declared
    // radius only has to be a sane ceiling for the biggest map.
    if (d.radius > 30) {
      err(who, `${d.name} declares a ${d.radius}m radius — larger than any map wants a barrier`);
    }
  }
  if (d.spawn && !PROJECTILES[d.spawn.projectile]) {
    err(who, `${d.name} summons unknown projectile "${d.spawn.projectile}"`);
  }
  if (d.spawn && !(d.spawn.everyMs > 0)) {
    err(who, `${d.name} summons on no interval`);
  }

  if (d.afflict) {
    const ms = d.afflict.ms ?? 0;
    if (ms > CURSED.maxAfflictMs) {
      err(who, `${d.name} afflicts for ${ms}ms but the server clamps at ${CURSED.maxAfflictMs}ms — the excess is a lie`);
    }
    // The point of a short, re-applied window: it lapses on its own the moment
    // you get out of the radius.
    if (ms > d.durationMs) {
      err(who, `${d.name} afflicts for ${ms}ms but only lasts ${d.durationMs}ms — the effect outlives its cause`);
    }
    if (!d.tickMs || ms < d.tickMs) {
      err(who, `${d.name} afflicts for ${ms}ms on a ${d.tickMs}ms tick — the effect flickers between ticks`);
    }
  }

  // --- total damage a domain can do -------------------------------------
  if (d.tickDamage) {
    if (!(d.tickMs > 0)) err(who, `${d.name} deals tick damage with no tick interval`);
    const ticks = Math.floor(d.durationMs / (d.tickMs || 1));
    const total = Math.round(ticks * d.tickDamage * ((s.stats.damage ?? 1)));
    const health = PLAYER.maxHealth;

    // Sure-hit domains cannot be escaped by breaking line of sight, only by
    // running out of the radius. If one of those can kill a full-health player
    // outright, the counterplay is "already be somewhere else".
    if (d.sureHit && total > health * 1.75) {
      err(who, `${d.name} is sure-hit and deals ${total} over ${ticks} ticks vs ${health} health — no counterplay`);
    } else if (total > health) {
      warn(who, `${d.name} deals ${total} over ${ticks} ticks, more than a full ${health} health bar`);
    }
  }

  // --- the server's damage cap ------------------------------------------
  // The failure this guards against is the one in the README: a cap derived
  // from too little of the table silently rejects legitimate damage.
  const cap = maxHitDamageFor(id);
  const biggest = Math.max(
    t.damage ?? 0,
    d.tickDamage ?? 0,
    ...s.loadout.map((w) => {
      const def = WEAPONS[w];
      return def.kind === 'hitscan'
        ? def.damage * def.pellets * def.headshotMultiplier * (s.stats.headshot ?? 1)
        : PROJECTILES[def.projectile].explosion.damage;
    }),
    t.type === 'blast' || t.type === 'shikigami'
      ? PROJECTILES[t.projectile]?.explosion?.damage ?? 0 : 0,
  ) * (s.stats.damage ?? 1) * (d.buff?.damage ?? 1);

  if (biggest > cap) {
    err(who, `can honestly deal ${Math.round(biggest)} but the server caps them at ${cap} — real hits will be silently clamped`);
  }
  if (cap > MAX_HIT_DAMAGE) {
    err(who, `per-sorcerer cap ${cap} exceeds the global MAX_HIT_DAMAGE ${MAX_HIT_DAMAGE}`);
  }
}

// ---------------------------------------------------------------------------
// Report
// ---------------------------------------------------------------------------

console.log(`\nvalidating ${SORCERER_ORDER.length} sorcerers: ${SORCERER_ORDER.join(', ')}\n`);

for (const id of SORCERER_ORDER) {
  const s = SORCERERS[id];
  const rules = energyRules(s);
  const ticks = s.domain.tickMs ? Math.floor(s.domain.durationMs / s.domain.tickMs) : 0;
  const d = s.domain;
  console.log(
    `  ${s.name.padEnd(8)} ${String(s.stats.maxHealth).padStart(3)}hp`
    + `  ${s.loadout.join('+').padEnd(19)}`
    + `  E ${s.technique.name.padEnd(14)} ${String(s.technique.cost).padStart(3)}ce`
    + `  F ${d.name.padEnd(22)} ${String(d.requireDamage ?? CURSED.domainDamage).padStart(3)}dmg`
    + `  ${(d.sealed ? `sealed ${d.radius}m` : d.radius > 0 ? `${d.radius}m open` : 'self').padEnd(11)}`
    + `  ${ticks ? `${ticks} ticks` : 'buff'}`
    + `  ${rules.regen > 0 ? `${rules.regen.toFixed(1)}ce/s` : rules.label.toLowerCase()}`,
  );
}

// What the clamp actually does, per map. This is the line that tells you a
// Domain Expansion is a different size on FOUNDRY than on DUNES, which is a
// gameplay fact worth having in front of you when you retune a radius.
console.log(
  `\n  sealed domains are capped at ${CURSED.maxDomainSpan * 100}% of the map: `
  + MAP_ORDER.map((id) => `${MAPS[id].name} ${(MAPS[id].arena.size * CURSED.maxDomainSpan).toFixed(1)}m`).join(', '),
);

if (warnings.length > 0) {
  console.log(`\n${warnings.length} warning(s):`);
  for (const w of warnings) console.log(`  - ${w}`);
}

if (errors.length > 0) {
  console.log(`\n${errors.length} error(s):`);
  for (const e of errors) console.log(`  ! ${e}`);
  process.exit(1);
}

console.log('\nok — no errors\n');
