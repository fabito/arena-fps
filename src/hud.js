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
      matchMap: $('match-map'),
      matchTagline: $('match-tagline'),
      matchTimer: $('match-timer'),
      matchGoal: $('match-goal'),
      vote: $('vote'),
      voteTitle: $('vote-title'),
      voteList: $('vote-list'),
      voteHint: $('vote-hint'),
    };

    this._hitmarkerTimer = null;
    this._flashTimer = null;
    this._lastHealth = PLAYER.maxHealth;
    this._lastAmmoKey = '';
    this._lastSlotKey = '';
    this._lastReloading = null;
    this._lastScoped = null;
    this._lastClock = '';
    this._lastVoteKey = '';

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
