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

import { PLAYER, WEAPONS, WEAPON_ORDER } from './shared.js';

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
    };

    this._hitmarkerTimer = null;
    this._flashTimer = null;
    this._lastHealth = PLAYER.maxHealth;
    this._lastAmmoKey = '';
    this._lastSlotKey = '';
    this._lastReloading = null;
    this._lastScoped = null;

    this._buildSlots();
  }

  // -------------------------------------------------------------------------
  // Weapons
  // -------------------------------------------------------------------------

  /** One row per weapon, built once; only classes and counts change later. */
  _buildSlots() {
    this.el.slots.innerHTML = WEAPON_ORDER.map((id) => {
      const def = WEAPONS[id];
      return `<div class="slot" data-id="${id}">
        <span class="k">${def.slot}</span>
        <span class="nm">${def.name}</span>
        <span class="amt"></span>
      </div>`;
    }).join('');
    this._slotEls = new Map(
      [...this.el.slots.querySelectorAll('.slot')].map((el) => [el.dataset.id, el]),
    );
  }

  /**
   * @param {string} currentId
   * @param {Record<string,{mag:number,reserve:number}>} ammo
   */
  setSlots(currentId, ammo) {
    // Cheap change detection: rebuilding this every frame would thrash layout.
    const key = currentId + '|' + WEAPON_ORDER.map((id) => `${ammo[id].mag},${ammo[id].reserve}`).join(';');
    if (key === this._lastSlotKey) return;
    this._lastSlotKey = key;

    for (const id of WEAPON_ORDER) {
      const el = this._slotEls.get(id);
      const a = ammo[id];
      el.classList.toggle('active', id === currentId);
      el.classList.toggle('dry', a.mag === 0 && a.reserve === 0);
      el.querySelector('.amt').textContent = `${a.mag}/${a.reserve}`;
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
  setHealth(health) {
    if (health === this._lastHealth) return; // avoid needless layout thrash
    this._lastHealth = health;

    const pct = Math.max(0, Math.min(100, (health / PLAYER.maxHealth) * 100));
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
        `${mag}<span style="opacity:.4;font-size:22px">/${reserve}</span>`;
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
