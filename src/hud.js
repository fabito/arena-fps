// ---------------------------------------------------------------------------
// hud.js
//
// All DOM manipulation lives here. The renderer never touches the HUD and the
// HUD never touches the scene.
//
// The HUD is plain DOM rather than drawn into the canvas because text layout,
// fonts, and transitions are things the browser is already extremely good at,
// and none of it costs you WebGL draw calls.
// ---------------------------------------------------------------------------

import {
  WEAPONS, SORCERERS, SORCERER_ORDER, getSorcerer, CURSED,
} from './shared.js';

const $ = (id) => document.getElementById(id);

export class Hud {
  constructor() {
    this.el = {
      netinfo: $('netinfo'),
      healthNum: $('health-num'),
      healthFill: $('health-fill'),
      ammoCount: $('ammo-count'),
      reloading: $('reloading'),
      scoreRows: $('score-rows'),
      killfeed: $('killfeed'),
      hitmarker: $('hitmarker'),
      damageFlash: $('damage-flash'),
      death: $('death'),
      deathBy: $('death-by'),
      respawnTimer: $('respawn-timer'),
      ammoName: $('ammo-name'),
      slots: $('slots'),
      scope: $('scope'),
      matchMap: $('match-map'),
      matchTagline: $('match-tagline'),
      matchTimer: $('match-timer'),
      matchGoal: $('match-goal'),
      vote: $('vote'),
      voteTitle: $('vote-title'),
      voteList: $('vote-list'),
      voteHint: $('vote-hint'),
      // --- cursed energy ---
      cursedName: $('cursed-name'),
      cursedLabel: $('cursed-label'),
      cursedFill: $('cursed-fill'),
      abilityE: $('ability-e'),
      abilityF: $('ability-f'),
      blind: $('blind'),
      domainBanner: $('domain-banner'),
      domainLabel: $('domain-label'),
      domainName: $('domain-name'),
      picker: $('picker'),
      pickerList: $('picker-list'),
      // --- character select, on the deploy menu ---
      select: $('select'),
      selectDetail: $('select-detail'),
    };

    this._hitmarkerTimer = null;
    this._flashTimer = null;
    // -1, not the default max: health and its ceiling are per-sorcerer now, so
    // there is no sensible starting value and the first paint must always run.
    this._lastHealth = -1;
    this._lastMax = 100;
    this._lastAmmoKey = '';
    this._lastSlotKey = '';
    this._lastReloading = null;
    this._lastScoped = null;
    this._lastClock = '';
    this._lastVoteKey = '';
    this._lastCursedKey = '';
    this._lastPickerKey = '';
    this._lastBlind = -1;
    this._domainTimer = null;

    /** Rebuilt whenever the sorcerer changes, so slots follow the loadout. */
    this._slotIds = [];
    this._slotEls = new Map();

    this._buildSelect();
    this._buildPicker();
  }

  // -------------------------------------------------------------------------
  // Weapons
  // -------------------------------------------------------------------------

  /**
   * One row per weapon THIS CHARACTER carries. Rebuilt when the loadout changes
   * — once per character choice — and never per frame.
   *
   * @param {string[]} ids the sorcerer's loadout, in key order
   */
  setLoadout(ids) {
    if (ids.join(',') === this._slotIds.join(',')) return;
    this._slotIds = [...ids];

    this.el.slots.innerHTML = ids.map((id, i) => {
      const def = WEAPONS[id];
      return `<div class="slot" data-id="${id}">
        <span class="k">${i + 1}</span>
        <span class="nm">${def.name}</span>
        <span class="amt"></span>
      </div>`;
    }).join('');
    this._slotEls = new Map(
      [...this.el.slots.querySelectorAll('.slot')].map((el) => [el.dataset.id, el]),
    );
    this._lastSlotKey = ''; // force the next setSlots to paint
  }

  /**
   * @param {string} currentId
   * @param {Record<string,{mag:number,reserve:number}>} ammo
   */
  setSlots(currentId, ammo) {
    // Cheap change detection: rebuilding this every frame would thrash layout.
    const key = currentId + '|' + this._slotIds.map((id) => `${ammo[id].mag},${ammo[id].reserve}`).join(';');
    if (key === this._lastSlotKey) return;
    this._lastSlotKey = key;

    for (const id of this._slotIds) {
      const el = this._slotEls.get(id);
      if (!el) continue;
      const a = ammo[id];
      el.classList.toggle('active', id === currentId);
      el.classList.toggle('dry', a.mag === 0 && a.reserve === 0);
      el.querySelector('.amt').textContent = `${count(a.mag)}/${count(a.reserve)}`;
    }
  }

  setScoped(scoped) {
    if (scoped === this._lastScoped) return;
    this._lastScoped = scoped;
    this.el.scope.classList.toggle('show', scoped);
    // The normal crosshair would sit on top of the scope reticle.
    document.getElementById('crosshair').style.opacity = scoped ? '0' : '0.9';
  }

  // -------------------------------------------------------------------------
  // Vitals
  // -------------------------------------------------------------------------
  /**
   * @param {number} health
   * @param {number} [max] per-sorcerer, so the bar reads as a fraction of THEIR
   *   pool — Todo's 115 and Gojo's 100 both fill the same bar.
   */
  setHealth(health, max = this._lastMax ?? 100) {
    if (health === this._lastHealth && max === this._lastMax) return;
    this._lastHealth = health;
    this._lastMax = max;

    const pct = Math.max(0, Math.min(100, (health / max) * 100));
    this.el.healthNum.textContent = String(Math.ceil(health));
    this.el.healthFill.style.width = `${pct}%`;
    this.el.healthFill.style.background =
      pct > 60 ? 'var(--accent)' : pct > 25 ? '#ffd60a' : 'var(--danger)';
  }

  /**
   * @param {string} weaponId
   * @param {number} mag rounds in the magazine
   * @param {number} reserve rounds in reserve
   * @param {boolean} reloading
   */
  setAmmo(weaponId, mag, reserve, reloading) {
    const key = `${weaponId}:${mag}:${reserve}`;
    if (key !== this._lastAmmoKey) {
      this._lastAmmoKey = key;
      this.el.ammoCount.innerHTML =
        `${count(mag)}<span style="opacity:.4;font-size:22px">/${count(reserve)}</span>`;
      this.el.ammoCount.classList.toggle('empty', mag === 0);
      this.el.ammoName.textContent = WEAPONS[weaponId].name;
    }
    if (reloading !== this._lastReloading) {
      this._lastReloading = reloading;
      this.el.reloading.classList.toggle('show', reloading);
    }
  }

  // -------------------------------------------------------------------------
  // Feedback
  // -------------------------------------------------------------------------
  /** Flash the X over the crosshair. The single most important game feel cue. */
  showHitmarker(headshot = false) {
    const el = this.el.hitmarker;
    el.classList.add('show');
    el.style.filter = headshot ? 'drop-shadow(0 0 4px #ffd60a) brightness(1.5)' : '';
    clearTimeout(this._hitmarkerTimer);
    this._hitmarkerTimer = setTimeout(() => el.classList.remove('show'), headshot ? 160 : 110);
  }

  /** Red vignette when you take damage. */
  showDamage() {
    const el = this.el.damageFlash;
    el.classList.add('show');
    clearTimeout(this._flashTimer);
    // Two frames of "on" before removing the class, so the CSS transition on
    // the way out actually has something to animate from.
    this._flashTimer = setTimeout(() => el.classList.remove('show'), 60);
  }

  // -------------------------------------------------------------------------
  // Death / respawn
  // -------------------------------------------------------------------------
  showDeath(killerName, headshot) {
    this.el.deathBy.textContent = killerName
      ? `killed by ${killerName}${headshot ? ' — headshot' : ''}`
      : 'you died';
    this.el.death.classList.add('show');
  }

  setRespawnCountdown(secondsLeft) {
    this.el.respawnTimer.textContent = secondsLeft > 0
      ? `respawning in ${secondsLeft.toFixed(1)}s`
      : 'respawning…';
  }

  hideDeath() {
    this.el.death.classList.remove('show');
  }

  // -------------------------------------------------------------------------
  // Scoreboard
  // -------------------------------------------------------------------------
  /** @param {{id:number,name:string,color:string,kills:number,deaths:number}[]} scores */
  setScores(scores, myId) {
    // Rebuilding the whole list is fine at this size and avoids diffing bugs.
    // If you ever run 32-player servers, switch to keyed row updates.
    this.el.scoreRows.innerHTML = scores.map((s) => `
      <div class="score-row${s.id === myId ? ' me' : ''}">
        <div class="score-dot" style="background:${escapeAttr(s.color)}"></div>
        <div class="score-name">${escapeHtml(s.name)}</div>
        <div class="score-k">${s.kills}</div>
        <div class="score-d">${s.deaths}</div>
      </div>
    `).join('');
  }

  // -------------------------------------------------------------------------
  // Kill feed
  // -------------------------------------------------------------------------
  addKillFeed(killer, victim, headshot, myId) {
    const row = document.createElement('div');
    row.className = 'kf';

    const killerHtml = killer
      ? `<span style="color:${escapeAttr(killer.color)}${killer.id === myId ? ';font-weight:700' : ''}">${escapeHtml(killer.name)}</span>`
      : '<span style="opacity:.6">the world</span>';
    const victimHtml =
      `<span style="color:${escapeAttr(victim.color)}${victim.id === myId ? ';font-weight:700' : ''}">${escapeHtml(victim.name)}</span>`;

    row.innerHTML = `${killerHtml}<span class="arrow">${headshot ? '⊙' : '→'}</span>${victimHtml}`;
    this.el.killfeed.appendChild(row);

    setTimeout(() => {
      row.style.transition = 'opacity 300ms';
      row.style.opacity = '0';
      setTimeout(() => row.remove(), 320);
    }, 4500);

    // Keep the feed short.
    while (this.el.killfeed.children.length > 5) {
      this.el.killfeed.firstChild.remove();
    }
  }

  // -------------------------------------------------------------------------
  // Match: map name and round clock
  // -------------------------------------------------------------------------

  /** @param {{name:string,tagline:string}} map */
  setMap(map) {
    this.el.matchMap.textContent = map.name;
    this.el.matchTagline.textContent = map.tagline;
    // Force the clock to redraw: the phase text may not have changed but the
    // row it lives in just did.
    this._lastClock = '';
  }

  /**
   * @param {'live'|'intermission'} phase
   * @param {number} secondsLeft
   * @param {number} scoreLimit
   */
  setRound(phase, secondsLeft, scoreLimit) {
    const s = Math.max(0, Math.ceil(secondsLeft));
    const clock = phase === 'intermission'
      ? `NEXT MAP IN ${s}s`
      : `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
    const goal = phase === 'intermission' ? '' : `first to ${scoreLimit}`;

    const key = `${phase}|${clock}|${goal}`;
    if (key === this._lastClock) return; // once per second, not once per frame
    this._lastClock = key;

    this.el.matchTimer.textContent = clock;
    this.el.matchTimer.classList.toggle(
      'urgent', phase === 'intermission' || (phase === 'live' && s <= 60),
    );
    this.el.matchGoal.textContent = goal;
  }

  // -------------------------------------------------------------------------
  // Map vote
  // -------------------------------------------------------------------------

  /**
   * @param {Object} v
   * @param {boolean} v.open
   * @param {'live'|'intermission'} v.phase
   * @param {{id:string,name:string,blurb:string}[]} v.candidates
   * @param {Record<string,number>} v.tally
   * @param {number} v.needed votes required to switch mid-round
   * @param {string|null} v.myVote
   * @param {{name:string,kills:number}|null} v.winner
   */
  setVote(v) {
    // Cheap change detection again — this can be called every frame.
    const key = [
      v.open, v.phase, v.myVote, v.needed, v.winner?.name,
      v.candidates.map((c) => `${c.id}:${v.tally[c.id] ?? 0}`).join(','),
    ].join('|');
    if (key === this._lastVoteKey) return;
    this._lastVoteKey = key;

    this.el.vote.classList.toggle('show', v.open);
    if (!v.open) return;

    this.el.voteTitle.innerHTML = v.phase === 'intermission'
      ? `ROUND OVER${v.winner ? ` — <span class="win">${escapeHtml(v.winner.name)}</span> WINS WITH ${v.winner.kills}` : ''} — VOTE NEXT MAP`
      : 'VOTE NEXT MAP';

    this.el.voteList.innerHTML = v.candidates.map((c, i) => {
      const count = v.tally[c.id] ?? 0;
      // During intermission a plurality wins, so "needed" is meaningless there.
      const pct = v.phase === 'intermission'
        ? Math.min(100, count * 40)
        : Math.min(100, (count / Math.max(1, v.needed)) * 100);
      return `<div class="vote-row${v.myVote === c.id ? ' mine' : ''}">
        <div class="fill" style="width:${pct}%"></div>
        <span class="k">${i + 1}</span>
        <span class="nm">${escapeHtml(c.name)}<span class="bl">${escapeHtml(c.blurb)}</span></span>
        <span class="ct">${count}${v.phase === 'live' ? `/${v.needed}` : ''}</span>
      </div>`;
    }).join('');

    this.el.voteHint.textContent = v.phase === 'intermission'
      ? 'press 1-3 to vote — most votes wins, ties go to rotation'
      : `press 1-3 to vote — ${v.needed} vote${v.needed === 1 ? '' : 's'} switches map now · V to close`;
  }

  // -------------------------------------------------------------------------
  // Cursed energy
  //
  // One meter and two chips. The chips are the whole readability problem of this
  // feature: a player has to know, without reading, whether E is available and
  // how far off the domain is. So "can't afford it" and "on cooldown" are shown
  // as two different states, because they need two different responses — wait,
  // or stop spending.
  // -------------------------------------------------------------------------

  /**
   * @param {Object} c
   * @param {object} c.sorcerer the SORCERERS entry being played
   * @param {number} c.energy 0..CURSED.maxEnergy
   * @param {string} c.label meter name (Maki's says MOMENTUM)
   * @param {boolean} c.techniqueReady
   * @param {boolean} c.domainReady
   * @param {number} c.techniqueCooldown 1 = just used, 0 = off cooldown
   * @param {number} c.domainCooldown
   * @param {boolean} c.empowered an ultimate buff is running
   * @param {boolean} c.negateReady Gojo's Infinity has a hit banked
   */
  setCursed(c) {
    const pct = Math.round((c.energy / CURSED.maxEnergy) * 100);
    const key = [
      c.sorcerer.id, pct, c.techniqueReady, c.domainReady, c.empowered,
      c.negateReady, Math.round(c.techniqueCooldown * 20),
      Math.round(c.domainCooldown * 20), c.damageDealt,
    ].join('|');
    if (key === this._lastCursedKey) return;
    this._lastCursedKey = key;

    const s = c.sorcerer;
    this.el.cursedName.textContent = s.name;
    this.el.cursedName.style.color = s.color;
    this.el.cursedLabel.textContent = c.label;
    this.el.cursedFill.style.width = `${pct}%`;
    this.el.cursedFill.style.background = s.color;

    this._paintChip(this.el.abilityE, {
      key: 'E', name: s.technique.name,
      ready: c.techniqueReady, cooldown: c.techniqueCooldown,
      cost: s.technique.cost, energy: c.energy, color: s.color,
    });
    this._paintChip(this.el.abilityF, {
      key: 'F', name: s.domain.name,
      ready: c.domainReady, cooldown: c.domainCooldown,
      cost: s.domain.cost, energy: c.energy, color: s.color,
      // The damage gate outranks the price on the readout. Both can be unmet at
      // once, and "go and fight" is more useful to know than "you need 12 more
      // cursed energy", because only one of the two will pass on its own.
      earned: c.damageDealt >= c.damageNeeded,
      progress: c.domainProgress,
      damageDealt: c.damageDealt,
      damageNeeded: c.damageNeeded,
    });

    // Gojo's banked negation, shown on the meter itself rather than as a fourth
    // widget: it is a property of his energy, and he needs to know at a glance.
    this.el.cursedLabel.classList.toggle('negate', !!c.negateReady);
    this.el.abilityF.classList.toggle('live', !!c.empowered);
  }

  _paintChip(el, a) {
    const unearned = a.earned === false;
    const broke = !a.ready && !unearned && a.energy < a.cost;

    el.classList.toggle('ready', a.ready);
    el.classList.toggle('broke', broke);
    el.classList.toggle('unearned', unearned);
    el.style.setProperty('--chip', a.color);

    // Two independent fills, both bottom-up so "nearly there" is visible
    // peripherally without reading a number: the cooldown, and — for an ultimate
    // you have not earned yet — progress toward the damage you owe.
    el.querySelector('.cd').style.height = `${Math.round(a.cooldown * 100)}%`;
    const earn = el.querySelector('.earn');
    if (earn) earn.style.height = unearned ? `${Math.round(a.progress * 100)}%` : '0';

    el.querySelector('.nm').textContent = a.name;
    el.querySelector('.k').textContent = a.key;
    el.querySelector('.cost').textContent = unearned
      ? `${a.damageDealt}/${a.damageNeeded} DMG`
      : broke ? `${Math.ceil(a.cost - a.energy)} SHORT` : a.cost;
  }

  /** Whiteout (Unlimited Void) or blackout (Chimera Shadow Garden). */
  setBlind(amount, tone = 'void') {
    const a = Math.round(Math.max(0, Math.min(1, amount)) * 100) / 100;
    if (a === this._lastBlind) return;
    this._lastBlind = a;
    this.el.blind.style.opacity = String(a * 0.92);
    this.el.blind.classList.toggle('shadow', tone === 'shadow');
  }

  /**
   * The announcement. Everyone sees it, wherever they are: a domain opening is
   * information the whole server needs, and in the anime it is the entire point
   * of the moment.
   */
  announceDomain(sorcerer, label, name, isMine, trapped = false) {
    this.el.domainLabel.textContent = trapped ? 'SEALED IN — NO WAY OUT' : label;
    this.el.domainName.textContent = name;
    this.el.domainName.style.color = sorcerer.color;
    this.el.domainBanner.classList.toggle('mine', !!isMine);
    this.el.domainBanner.classList.toggle('trapped', !!trapped);
    this.el.domainBanner.classList.add('show');

    clearTimeout(this._domainTimer);
    this._domainTimer = setTimeout(
      () => this.el.domainBanner.classList.remove('show'), CURSED.announceMs,
    );
  }

  // -------------------------------------------------------------------------
  // Character select (menu) and the respawn picker
  //
  // Two surfaces, one list. The menu one is clickable because there's a cursor;
  // the in-game one is keys 1-6 because there isn't.
  // -------------------------------------------------------------------------

  /** The card grid on the deploy menu. Built once. */
  _buildSelect() {
    if (!this.el.select) return;
    this.el.select.innerHTML = SORCERER_ORDER.map((id, i) => {
      const s = SORCERERS[id];
      return `<button class="card" data-id="${id}" type="button"
        style="--card:${escapeAttr(s.color)}">
        <span class="k">${i + 1}</span>
        <span class="nm">${escapeHtml(s.name)}</span>
        <span class="ti">${escapeHtml(s.blurb)}</span>
      </button>`;
    }).join('');
  }

  /**
   * Paint the menu grid and the detail panel under it.
   * @param {string} selectedId
   */
  setSelect(selectedId) {
    if (!this.el.select) return;
    const s = getSorcerer(selectedId);

    for (const el of this.el.select.querySelectorAll('.card')) {
      el.classList.toggle('on', el.dataset.id === s.id);
    }

    this.el.selectDetail.innerHTML = `
      <div class="sd-head" style="color:${escapeAttr(s.color)}">
        ${escapeHtml(s.name)} <span>${escapeHtml(s.title)}</span>
      </div>
      <div class="sd-row">
        <span class="sd-tag">PASSIVE</span>
        <span><b>${escapeHtml(s.passive.name)}</b> ${escapeHtml(s.passive.text)}</span>
      </div>
      <div class="sd-row">
        <span class="sd-tag">E</span>
        <span><b>${escapeHtml(s.technique.name)}</b> ${escapeHtml(s.technique.text)}</span>
      </div>
      <div class="sd-row">
        <span class="sd-tag ult">F</span>
        <span><b>${escapeHtml(s.domain.name)}</b> ${escapeHtml(s.domain.text)}
          <i>${escapeHtml(s.domain.label)}</i></span>
      </div>
      <div class="sd-row">
        <span class="sd-tag">UNLOCK</span>
        <span>deal <b>${s.domain.requireDamage ?? CURSED.domainDamage}</b> damage
          to earn it — a full meter is not enough</span>
      </div>
      <div class="sd-row">
        <span class="sd-tag">KIT</span>
        <span>${s.loadout.map((w, i) => `<b>${i + 1}</b> ${escapeHtml(WEAPONS[w].name)}`).join(' &nbsp; ')}</span>
      </div>`;
  }

  /** The compact list on the death screen. Built once. */
  _buildPicker() {
    if (!this.el.pickerList) return;
    this.el.pickerList.innerHTML = SORCERER_ORDER.map((id, i) => {
      const s = SORCERERS[id];
      return `<div class="pick" data-id="${id}" style="--card:${escapeAttr(s.color)}">
        <span class="k">${i + 1}</span>
        <span class="nm">${escapeHtml(s.name)}</span>
        <span class="bl">${escapeHtml(s.blurb)}</span>
      </div>`;
    }).join('');
  }

  /**
   * @param {boolean} show only while dead — you can't swap character mid-fight
   * @param {string} currentId what you're playing now
   * @param {string} pendingId what you'll respawn as
   */
  setPicker(show, currentId, pendingId) {
    const key = `${show}|${currentId}|${pendingId}`;
    if (key === this._lastPickerKey) return;
    this._lastPickerKey = key;

    this.el.picker.classList.toggle('show', show);
    if (!show) return;
    for (const el of this.el.pickerList.querySelectorAll('.pick')) {
      el.classList.toggle('on', el.dataset.id === pendingId);
      el.classList.toggle('current', el.dataset.id === currentId);
    }
  }

  // -------------------------------------------------------------------------
  // Connection status
  // -------------------------------------------------------------------------
  setNetInfo(text, bad = false) {
    this.el.netinfo.innerHTML = bad
      ? `<span class="bad">${escapeHtml(text)}</span>`
      : escapeHtml(text);
  }
}

// Player names come from other clients. Treat them as hostile input — this is
// exactly where an XSS would live in a game like this.
function escapeHtml(str) {
  return String(str).replace(/[&<>"']/g, (ch) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[ch]));
}

/** Colours are server-assigned, but validate anyway rather than trusting. */
function escapeAttr(color) {
  return /^#[0-9a-f]{3,8}$/i.test(String(color)) ? color : '#888';
}

/**
 * Melee weapons carry Infinity rounds, which is the right value everywhere in
 * the logic and the wrong thing to print.
 */
function count(n) {
  return Number.isFinite(n) ? String(n) : '\u221e';
}
