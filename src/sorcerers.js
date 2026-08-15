// ---------------------------------------------------------------------------
// sorcerers.js
//
// The six playable sorcerers, as PURE DATA — no three.js, no DOM, nothing
// imported from the game. Same rule as src/maps/: this module is loaded by the
// browser AND by the Node server, so the server can validate what a client
// claims its technique did.
//
// Read this file as the balance sheet. `cursed.js` is the engine that executes
// it, and it has no per-character branches: a technique is a `type` plus
// numbers, exactly like WEAPONS in shared.js is a `kind` plus numbers.
//
// ---------------------------------------------------------------------------
// THE THREE THINGS A SORCERER HAS
//
//   stats      always-on passive multipliers. Applied once, at spawn.
//   technique  the E key. Cheap, short cooldown, used constantly.
//   domain     the F key. Costs the WHOLE meter, so opening one is a decision
//              about the next thirty seconds, not a button you mash.
//
// Because both spend the same meter, spamming E delays your domain. That
// tension is the whole design; keep it if you retune anything.
//
// ---------------------------------------------------------------------------
// TECHNIQUE TYPES  (implemented in cursed.js)
//
//   'blast'      fires a projectile from PROJECTILES. `projectile` names it.
//   'shikigami'  fires `count` HOMING projectiles that seek their own targets.
//   'cleave'     instant cone: everyone inside range+angle takes damage now.
//                Deterministic, unlike a shotgun's pellets — a slash either
//                caught you or it didn't.
//   'sweep'      a cleave with knockback and a much shorter reach: melee.
//   'swap'       trade places with whoever you're aiming at.
//
// DOMAIN FIELDS  (all optional; a domain is whichever of these it sets)
//
//   radius       metres of effect. 0 means "only me" (a self buff).
//   follow       true = the domain tracks you; false = it stays where it opened.
//                A `sealed` domain must NOT follow — see below.
//   sealed       true = it is a real barrier. An opaque black dome that nobody
//                outside can see into, nobody outside can walk into, and nobody
//                caught inside can walk out of — including the caster. This is
//                the whole point of a Domain Expansion: it is a closed space you
//                and your target are now both stuck in.
//
//                Sealed domains are fixed where they open. A moving barrier
//                would drag everyone it caught around the map behind the caster,
//                which is neither the fiction nor playable; validate-sorcerers.js
//                rejects `sealed` together with `follow`.
//   sureHit      true = walls don't save anyone inside it. This is the actual
//                JJK rule for a completed domain, and it is also the single
//                strongest thing in this file — spend it carefully.
//   tickMs       how often the domain resolves. Everything below is per tick.
//   tickDamage   damage per tick to each enemy inside.
//   afflict      status pushed to those enemies: { blind, slow, ms }.
//                `ms` is short and re-applied every tick, so the effect fades
//                on its own the moment someone escapes the radius. Never make
//                this longer than the domain: that's how you write a stun that
//                outlives its cause.
//   buff         multipliers applied to the CASTER for `durationMs`.
//   markedOnly   true = affects only enemies you personally damaged inside
//                CURSED.markWindowMs. A domain that finishes what you started.
//   spawn        { projectile, everyMs } — keeps summoning while it's open.
//   requireDamage how much damage you must have DEALT since your last domain
//                before this one can be opened. A full meter is not enough: an
//                ultimate is something you earn during the fight, not something
//                that arrives on a timer while you hide. Roughly, 100 damage is
//                one kill.
//
// `label` exists because not every ultimate here is a Domain Expansion. Maki
// has no cursed energy at all, and Black Flash is a state, not a domain. The
// HUD prints the label, so the fiction stays straight.
// ---------------------------------------------------------------------------

/** Shared cursed-energy economy. One meter pays for both E and F. */
export const CURSED = {
  maxEnergy: 100,
  /** Energy per second. Sorcerers scale this with `stats.regen`. */
  baseRegen: 8,
  /** Every domain costs the full meter. */
  domainCost: 100,
  /** How long one of Nobara's marks stays on a victim. */
  markWindowMs: 6000,
  /**
   * Default for `domain.requireDamage`: the damage you must deal before an
   * ultimate unlocks. Reset every time you open one, and every time you die — so
   * it is always "what have you done in THIS fight".
   */
  domainDamage: 240,
  /**
   * A sealed domain's radius is capped at this fraction of the active map's
   * size, so no domain can ever seal an entire level.
   *
   * Unlimited Void's 22m is right on a 60m ARENA and absurd on 44m FOUNDRY,
   * where it would trap every player on the server in one dome with nowhere to
   * stand. Rather than shrink it to the smallest map and lose the difference
   * between the three domains, the barrier adapts: 0.3 gives a dome at most 60%
   * as wide as the level. Every client computes it from the same two numbers —
   * the sorcerer's radius and the server-owned map — so they cannot disagree
   * about where the wall is.
   *
   * Only SEALED domains are clamped. Resonance is 400m on purpose.
   */
  maxDomainSpan: 0.3,
  /**
   * Hard ceiling on any blind/slow duration, enforced by the SERVER.
   *
   * Without a cap, a modified client could send `slow: 0, ms: 999999` and
   * simply switch someone off. It's deliberately barely longer than the
   * longest legitimate tick window.
   */
  maxAfflictMs: 2000,
  /** How long the "DOMAIN EXPANSION" announcement stays on screen. */
  announceMs: 2600,
};

/**
 * Fill in the defaults, so an entry only has to state what's unusual about it.
 *
 * `...def` comes FIRST and the merged stats second. The other order looks
 * identical and silently drops every default: `def.stats` overwrites the whole
 * merged object, and Gojo ends up with `maxHealth: undefined`.
 */
const sorcerer = (def) => Object.freeze({
  ...def,
  stats: Object.freeze({
    maxHealth: 100, speed: 1, jump: 1, damage: 1, headshot: 1,
    damageTaken: 1, regen: 1,
    ...def.stats,
  }),
});

export const SORCERERS = Object.freeze({
  // -------------------------------------------------------------------------
  gojo: sorcerer({
    id: 'gojo',
    name: 'GOJO',
    title: 'THE HONORED ONE',
    color: '#7fe7ff',
    blurb: 'INFINITY',

    // 22% off everything, plus a free negation that recharges if you can stay
    // untouched for six seconds. Rewards disengaging, which is very Gojo.
    stats: { damageTaken: 0.78, speed: 1.06 },
    passive: {
      name: 'INFINITY',
      text: 'incoming damage −22%; one hit negated outright every 6s you go untouched',
      /** Consumed by cursed.js: the free negation and how it comes back. */
      negate: { rechargeMs: 6000 },
    },

    loadout: ['cursedtool', 'rifle'],

    technique: {
      name: 'RED',
      label: 'CURSED TECHNIQUE REVERSAL',
      type: 'blast',
      projectile: 'red',
      cost: 38,
      cooldownMs: 6500,
      text: 'a repelling blast — enormous knockback, and Infinity means it cannot hurt you',
    },

    domain: {
      name: 'UNLIMITED VOID',
      label: 'DOMAIN EXPANSION',
      cost: CURSED.domainCost,
      requireDamage: 260,
      cooldownMs: 48_000,
      durationMs: 5000,
      // Big, because everyone it catches is sealed in with Gojo and the point is
      // that they cannot do anything about it. A small Unlimited Void would be a
      // coffin rather than a domain.
      radius: 22,
      sealed: true,
      sureHit: true,   // the canonical one. Walls do not help you.
      tickMs: 500,
      tickDamage: 6,
      // Total information overload: they cannot see and can barely move.
      afflict: { blind: 1, slow: 0.4, ms: 700 },
      text: 'a sealed 22m barrier: everyone trapped inside is blinded and crippled for 5s',
    },
  }),

  // -------------------------------------------------------------------------
  sukuna: sorcerer({
    id: 'sukuna',
    name: 'SUKUNA',
    title: 'KING OF CURSES',
    color: '#ff4d5a',
    blurb: 'DISMANTLE',

    stats: { damage: 1.18, damageTaken: 1.08 },
    passive: {
      name: 'HEAVENLY VESSEL',
      text: 'all damage you deal +18%, all damage you take +8%',
    },

    loadout: ['cursedtool', 'shotgun'],

    technique: {
      name: 'DISMANTLE',
      label: 'CURSED TECHNIQUE',
      type: 'cleave',
      cost: 34,
      cooldownMs: 5200,
      range: 15,
      angle: 0.55,      // radians, half-angle of the cone
      damage: 78,
      falloff: 0.5,     // damage at maximum range, as a fraction
      slashes: 5,       // purely cosmetic: how many blades are drawn
      text: 'an instant slashing cone, 15m — hits everything in front of you at once',
    },

    domain: {
      name: 'MALEVOLENT SHRINE',
      label: 'DOMAIN EXPANSION',
      cost: CURSED.domainCost,
      requireDamage: 280,
      cooldownMs: 52_000,
      durationMs: 5200,
      radius: 14,
      sealed: true,
      sureHit: true,
      tickMs: 420,
      // 12 ticks x 9 x his 1.18 passive = ~127. Deliberately more than a health
      // bar, because it is Sukuna's domain and standing in it should kill you —
      // but not so much more that leaving early stops mattering. It is sure-hit,
      // so the radius is the ONLY way out; validate-sorcerers.js enforces that
      // ceiling, and it caught this number at 13.
      tickDamage: 9,
      afflict: { slow: 0.85, ms: 500 },
      text: 'a sealed 14m shrine that cleaves everything trapped in it — including you',
    },
  }),

  // -------------------------------------------------------------------------
  megumi: sorcerer({
    id: 'megumi',
    name: 'MEGUMI',
    title: 'TEN SHADOWS',
    color: '#8a76ff',
    blurb: 'SHIKIGAMI',

    stats: { regen: 1.4, speed: 1.03 },
    passive: {
      name: 'WISDOM',
      text: 'cursed energy regenerates 40% faster — you get to a domain first',
    },

    loadout: ['rifle', 'grenade'],

    technique: {
      name: 'DIVINE DOGS',
      label: 'TEN SHADOWS TECHNIQUE',
      type: 'shikigami',
      projectile: 'divinedog',
      count: 2,
      spreadAngle: 0.22,  // they fan out before turning onto their target
      cost: 36,
      cooldownMs: 7000,
      text: 'two shadow hounds that hunt down whoever is nearest on their own',
    },

    domain: {
      name: 'CHIMERA SHADOW GARDEN',
      label: 'DOMAIN EXPANSION',
      cost: CURSED.domainCost,
      requireDamage: 220,
      cooldownMs: 46_000,
      durationMs: 6000,
      radius: 20,
      sealed: true,
      // Incomplete on purpose — his is, in the manga, and it gives the domain a
      // real weakness: break line of sight and the shadows can't reach you.
      // Inside a sealed 20m dome that still leaves cover to use, which is what
      // makes his the only escapable-ish one of the three.
      sureHit: false,
      tickMs: 600,
      tickDamage: 4,
      afflict: { blind: 0.72, slow: 0.7, ms: 800 },
      buff: { speed: 1.25 },
      spawn: { projectile: 'divinedog', everyMs: 1400 },
      text: 'a sealed 20m dome flooded with shadow: they are blind, you are fast, dogs keep coming',
    },
  }),

  // -------------------------------------------------------------------------
  nobara: sorcerer({
    id: 'nobara',
    name: 'NOBARA',
    title: 'STRAW DOLL',
    color: '#ffb703',
    blurb: 'RESONANCE',

    stats: { headshot: 1.25, speed: 1.04 },
    passive: {
      name: 'HAIRPIN PRECISION',
      text: 'headshot multipliers +25%',
    },

    loadout: ['sniper', 'smg'],

    technique: {
      name: 'HAIRPIN',
      label: 'STRAW DOLL TECHNIQUE',
      type: 'blast',
      projectile: 'nail',
      cost: 30,
      cooldownMs: 4200,
      text: 'a nail driven straight through them — and anything you hurt is MARKED',
    },

    domain: {
      name: 'RESONANCE',
      label: 'MAXIMUM TECHNIQUE',
      cost: CURSED.domainCost,
      requireDamage: 200,
      cooldownMs: 44_000,
      durationMs: 4500,
      // Map-wide, because that is the entire point: a nail in a straw doll
      // reaches its owner wherever they ran to.
      radius: 400,
      follow: true,
      // NOT a domain and therefore not a barrier — it is a Maximum Technique, and
      // sealing a 400m sphere would seal the entire map.
      sealed: false,
      sureHit: true,
      markedOnly: true,
      tickMs: 500,
      tickDamage: 9,
      afflict: { slow: 0.9, ms: 600 },
      text: 'every enemy you damaged in the last 6s takes damage anywhere on the map',
    },
  }),

  // -------------------------------------------------------------------------
  maki: sorcerer({
    id: 'maki',
    name: 'MAKI',
    title: 'HEAVENLY RESTRICTION',
    color: '#2fbf71',
    blurb: 'CURSED TOOLS',

    stats: { speed: 1.14, damage: 1.2, damageTaken: 0.92, regen: 0 },
    passive: {
      name: 'HEAVENLY RESTRICTION',
      text: 'no cursed energy at all: +14% speed, +20% damage, −8% damage taken',
    },

    /**
     * Maki has NO cursed energy, so her meter is momentum: it fills only by
     * fighting. She cannot stand in a corner and wait for an ultimate, which is
     * exactly the character.
     */
    energy: {
      label: 'MOMENTUM',
      perDamageDealt: 0.7,
      perDamageTaken: 0.5,
    },

    loadout: ['cursedtool', 'smg'],

    technique: {
      name: 'PLAYFUL CLOUD',
      label: 'CURSED TOOL',
      type: 'sweep',
      cost: 30,
      cooldownMs: 3800,
      range: 6.5,
      angle: 1.1,
      damage: 96,
      falloff: 0.7,
      knockback: 14,
      upBias: 0.55,
      slashes: 3,
      text: 'a three-section staff to the head at 6m, and they leave the ground',
    },

    domain: {
      name: 'SPLIT SOUL',
      label: 'MAXIMUM OUTPUT',
      cost: CURSED.domainCost,
      // Lower than a real domain: her meter only fills by fighting in the first
      // place, so the damage gate is already most of the way paid.
      requireDamage: 180,
      cooldownMs: 40_000,
      durationMs: 8000,
      radius: 0,   // self only: no dome, no barrier, no sure hit, just her
      buff: { speed: 1.45, damage: 1.6, jump: 1.15 },
      text: 'eight seconds of +45% speed and +60% damage. No domain. Just her.',
    },
  }),

  // -------------------------------------------------------------------------
  todo: sorcerer({
    id: 'todo',
    name: 'TODO',
    title: 'BOOGIE WOOGIE',
    color: '#ff5cd6',
    blurb: 'BLACK FLASH',

    stats: { maxHealth: 115, speed: 1.12, damage: 1.1 },
    passive: {
      name: 'BRAWLER',
      text: '115 health, +12% speed, +10% damage',
    },

    loadout: ['shotgun', 'rocket'],

    technique: {
      name: 'BOOGIE WOOGIE',
      label: 'CURSED TECHNIQUE',
      type: 'swap',
      cost: 26,
      cooldownMs: 4500,
      range: 45,        // swapping with a player
      blinkRange: 18,   // clapping at empty ground: you go there
      text: 'clap — trade places with whoever you are aiming at, or blink to open ground',
    },

    domain: {
      name: 'BLACK FLASH',
      label: 'MAXIMUM OUTPUT',
      cost: CURSED.domainCost,
      requireDamage: 240,
      cooldownMs: 42_000,
      durationMs: 7000,
      radius: 0,
      buff: { damage: 2.4, speed: 1.1 },
      text: 'seven seconds where every hit lands as a Black Flash: 2.4x damage',
    },
  }),
});

/** Order in the picker, and the digit that selects each one. */
export const SORCERER_ORDER = Object.freeze([
  'gojo', 'sukuna', 'megumi', 'nobara', 'maki', 'todo',
]);

export const DEFAULT_SORCERER_ID = 'gojo';

export function isSorcererId(id) {
  return typeof id === 'string' && Object.hasOwn(SORCERERS, id);
}

/**
 * Never throws, never returns undefined — an unknown id falls back to the
 * default, same as getMap(). A client asking for a sorcerer this build doesn't
 * have should play the wrong character, not crash.
 */
export function getSorcerer(id) {
  return isSorcererId(id) ? SORCERERS[id] : SORCERERS[DEFAULT_SORCERER_ID];
}

/** The energy economy for a sorcerer, with Maki's momentum as the exception. */
export function energyRules(sorc) {
  return {
    label: 'CURSED ENERGY',
    perDamageDealt: 0,
    perDamageTaken: 0,
    regen: CURSED.baseRegen * (sorc.stats.regen ?? 1),
    ...(sorc.energy ?? {}),
  };
}

/**
 * The most any given sorcerer's damage can legitimately be multiplied by:
 * passive times ultimate.
 *
 * The server uses this PER CLIENT to size its damage cap, which is the whole
 * reason it's a function and not a constant. Todo's Black Flash is 2.4x, so a
 * single global cap would have to be generous enough to let everyone hit like
 * Todo; knowing who the shooter picked buys back most of that slack.
 */
export function damageScale(sorc) {
  return (sorc.stats.damage ?? 1) * (sorc.domain?.buff?.damage ?? 1);
}

/**
 * The same thing, including the headshot multiplier.
 *
 * Separate from `damageScale` because they answer different questions. Cursed
 * techniques don't have headshots, so the engine only ever wants the first one;
 * a damage CAP has to cover the biggest number an honest client can produce, and
 * for Nobara that is a 1.25x headshot on a sniper.
 */
export function honestDamageScale(sorc) {
  return damageScale(sorc) * (sorc.stats.headshot ?? 1);
}

/** The loosest of those, for the one cap that can't know who is shooting. */
export const MAX_DAMAGE_SCALE = Math.max(
  ...SORCERER_ORDER.map((id) => honestDamageScale(SORCERERS[id])),
);

/** Biggest reach of any technique or domain, for the server's sanity check. */
export const MAX_CURSE_RANGE = Math.max(
  ...SORCERER_ORDER.flatMap((id) => [
    SORCERERS[id].technique?.range ?? 0,
    SORCERERS[id].technique?.blinkRange ?? 0,
    SORCERERS[id].domain?.radius ?? 0,
  ]),
);

/** Largest single hit a technique can land, before damage multipliers. */
export const MAX_TECHNIQUE_DAMAGE = Math.max(
  ...SORCERER_ORDER.flatMap((id) => [
    SORCERERS[id].technique?.damage ?? 0,
    SORCERERS[id].domain?.tickDamage ?? 0,
  ]),
);
