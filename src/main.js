// ---------------------------------------------------------------------------
// main.js
//
// Wires everything together and owns the frame loop.
//
// Read order for the rest of the codebase:
//   shared.js  - constants and map data both sides agree on
//   world.js   - builds the arena, returns collision boxes
//   input.js   - keyboard, mouse, pointer lock
//   player.js  - your movement and collision
//   weapon.js  - firing, hitscan raycast, view model
//   remote.js  - other players + snapshot interpolation
//   net.js     - the WebSocket
//   hud.js     - all DOM
// ---------------------------------------------------------------------------

import * as THREE from 'three';

import {
  MSG, FLAG, WEAPONS, WEAPON_ORDER, RESPAWN_MS, MATCH,
  getMap, DEFAULT_MAP_ID,
} from './shared.js';
import { createWorld } from './world.js';
import { Input } from './input.js';
import { Player } from './player.js';
import { Loadout } from './weapon.js';
import { ProjectileSystem } from './projectiles.js';
import { RemotePlayer } from './remote.js';
import { Net } from './net.js';
import { Hud } from './hud.js';
import { Audio } from './audio.js';

// ---------------------------------------------------------------------------
// Renderer
// ---------------------------------------------------------------------------

const canvas = document.createElement('canvas');
document.body.appendChild(canvas);

const renderer = new THREE.WebGLRenderer({
  canvas,
  antialias: true,
  powerPreference: 'high-performance',
});
// Cap at 2x. On a 3x phone screen you'd be rendering 9x the pixels for a
// difference nobody can see.
renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
renderer.setSize(innerWidth, innerHeight);
renderer.shadowMap.enabled = true;
renderer.shadowMap.type = THREE.PCFSoftShadowMap;
renderer.toneMapping = THREE.ACESFilmicToneMapping;
renderer.toneMappingExposure = 1.05;
// We render two passes (world, then weapon) and clear the depth buffer between
// them, so we must drive clearing manually.
renderer.autoClear = false;

// The world can rebuild itself into a different map in place. `scene`,
// `colliders` and `hitMeshes` keep their identity across a map change, which is
// the only reason the player, weapon and projectile systems below can capture
// them once at construction and never think about maps again.
//
// We boot on the default map so there's something to look at behind the menu;
// the server tells us the real one in its INIT.
const world = createWorld(getMap(DEFAULT_MAP_ID));
const { scene, colliders, hitMeshes } = world;

const BASE_FOV = 85;
const camera = new THREE.PerspectiveCamera(BASE_FOV, innerWidth / innerHeight, 0.08, 400);

// --- second pass for the first-person weapon --------------------------------
// The weapon lives in its own scene with its own camera. This is why your gun
// never pokes through walls: the world pass finishes, the depth buffer is
// cleared, and the weapon is drawn on top of everything with a narrower FOV so
// it doesn't look distorted at the screen edge.
const viewScene = new THREE.Scene();
// A narrower FOV than the world camera on purpose: it keeps the weapon from
// being stretched and distorted at the edge of the frame.
const viewCamera = new THREE.PerspectiveCamera(45, innerWidth / innerHeight, 0.01, 10);
viewScene.add(new THREE.HemisphereLight(0xcfe0ee, 0x50463a, 2.2));
const viewKey = new THREE.DirectionalLight(0xffffff, 2.4);
viewKey.position.set(1.4, 2.4, 1.8);
viewScene.add(viewKey);
// Rim light from behind-left so the weapon silhouette separates from the world
// instead of reading as one black blob in the corner of the screen.
const viewRim = new THREE.DirectionalLight(0x9fc4e8, 1.1);
viewRim.position.set(-1.6, 0.6, -1.2);
viewScene.add(viewRim);

// ---------------------------------------------------------------------------
// Game objects
// ---------------------------------------------------------------------------

const input = new Input(canvas);
const player = new Player(camera, input, colliders);
const weapon = new Loadout(camera, scene, hitMeshes);
const projectiles = new ProjectileSystem(scene, colliders, hitMeshes);
const hud = new Hud();
const net = new Net();
const audio = new Audio();

viewScene.add(weapon.viewGroup);

/** @type {Map<number, RemotePlayer>} */
const remotes = new Map();
/** Everyone's name/colour, including ourselves — used by the kill feed. */
const roster = new Map();

const state = {
  started: false,
  myId: null,
  myName: '',
  lastFiredAt: 0,
  deathAt: 0,
  killerId: null,
  scores: [],
  netBase: 'connecting\u2026',
  lastFootstepAt: 0,
  lastDryFireAt: 0,
  lastEmptyClickAt: 0,
  /** Smoothly animated FOV, so scoping isn't an instant snap. */
  fov: BASE_FOV,

  /**
   * Mirror of the server's match state. The server owns all of it; we only
   * convert its `endsIn` duration into a local deadline so the countdown needs
   * no clock synchronisation.
   */
  match: {
    phase: 'live',
    endsAt: 0,
    scoreLimit: MATCH.scoreLimit,
    /** @type {{id:string,name:string,tagline:string,blurb:string}[]} */
    candidates: [],
    tally: {},
    needed: 1,
    /** @type {string|null} */
    myVote: null,
    /** @type {{name:string,kills:number}|null} */
    winner: null,
    voteOpen: false,
  },
};

/** Set the persistent net readout, remembering it so we can flash over it. */
function setNetBase(text, bad = false) {
  state.netBase = text;
  hud.setNetInfo(text, bad);
}

let netFlashTimer = null;
function flashNetInfo(text) {
  hud.setNetInfo(text);
  clearTimeout(netFlashTimer);
  netFlashTimer = setTimeout(() => hud.setNetInfo(state.netBase), 1200);
}

// ---------------------------------------------------------------------------
// Menu / connection
// ---------------------------------------------------------------------------

const menu = document.getElementById('menu');
const paused = document.getElementById('paused');
const pausedBody = document.getElementById('paused-body');
const lockHint = document.getElementById('lockhint');
const nameInput = document.getElementById('name-input');
const playBtn = document.getElementById('play-btn');
const menuStatus = document.getElementById('menu-status');

nameInput.value = localStorage.getItem('arena.name') || '';

function setMenuStatus(text, isError = false) {
  menuStatus.textContent = text;
  menuStatus.classList.toggle('error', isError);
}

(async function bootstrap() {
  try {
    await net.connect();
    playBtn.disabled = false;
    playBtn.textContent = 'DEPLOY';
    setNetBase('connected');
    nameInput.focus();
  } catch (err) {
    playBtn.textContent = 'OFFLINE';
    setMenuStatus(`${err.message}. Is the server running? (npm start)`, true);
    setNetBase('disconnected', true);
  }
})();

function startGame() {
  if (state.started || playBtn.disabled) return;

  // This call has to happen inside the click handler. An AudioContext created
  // outside a user gesture is born suspended and never makes a sound.
  audio.unlock();
  audio.uiClick();

  const name = (nameInput.value || '').trim().slice(0, 16);
  localStorage.setItem('arena.name', name);

  playBtn.disabled = true;
  setMenuStatus('joining…');
  net.hello(name || 'Anon');
}

playBtn.addEventListener('click', startGame);
nameInput.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') startGame();
});

// Clicking the pause overlay re-acquires pointer lock. Pointer lock can only be
// requested from a user gesture, which is exactly what this click is.
paused.addEventListener('click', () => {
  if (!state.started) return;
  // Browsers suspend audio for background tabs, so resume on the way back in.
  audio.unlock();
  input.requestLock();
});

// ---------------------------------------------------------------------------
// Cursor lock toggle ("shift lock")
//
// Shift is already sprint, so the toggle lives on ` and L. Both are registered
// as GLOBAL keys — ordinary key handlers only run while we hold the cursor,
// which would make a toggle a one-way trip.
//
// The match keeps running while your cursor is free. This is multiplayer: there
// is nothing to pause, and you are standing still in the open. The overlay says
// so rather than pretending otherwise.
// ---------------------------------------------------------------------------

function toggleCursorLock() {
  if (!state.started) return;
  audio.unlock();
  audio.uiClick();
  input.toggleLock();
}

input.onGlobalPress('Backquote', toggleCursorLock);
input.onGlobalPress('KeyL', toggleCursorLock);

input.onLockChange((locked, reason) => {
  if (!state.started) return;

  paused.classList.toggle('show', !locked);
  lockHint.style.display = locked ? '' : 'none';

  if (locked) return;

  // Two different situations, two different instructions.
  const freedOnPurpose = reason === 'toggle' && !input.lockFailed;
  paused.classList.toggle('free', freedOnPurpose);

  pausedBody.innerHTML = freedOnPurpose
    ? `<strong>CURSOR FREE</strong>
       press <kbd>\`</kbd> or <kbd>L</kbd> to recapture — or click
       <span class="warn">you are still in the match</span>`
    : `<strong>PAUSED</strong>
       click to resume
       ${input.lockFailed ? '<span class="warn">the browser blocked recapture — a click is required</span>' : ''}`;
});

// ---------------------------------------------------------------------------
// Maps and the round
//
// The server owns the active map: everyone has to be standing on the same
// geometry at the same moment, and a client that chose its own would be shooting
// at people who aren't where it thinks they are.
// ---------------------------------------------------------------------------

/** Rebuild the world into `mapId` and clear anything tied to the old level. */
function loadMap(mapId) {
  const map = getMap(mapId);
  world.load(map);

  // Tone mapping is part of the map's look, not a global constant — DUNES needs
  // less exposure than SPIRE's night sky.
  renderer.toneMappingExposure = map.theme.exposure;

  // Decals and tracers are positioned against geometry that no longer exists,
  // and a rocket in flight belongs to a level nobody is on any more.
  weapon.clearWorldEffects();
  projectiles.clearAll();

  hud.setMap(map);
  return map;
}

/**
 * Apply a MatchState blob from the server. Sent whole rather than as separate
 * fields so the map, the clock and the ballot can never disagree.
 *
 * @param {object} match
 * @param {boolean} [forceReload] rebuild even if the map id is unchanged
 */
function applyMatch(match, forceReload = false) {
  if (!match) return;
  const m = state.match;

  const changedMap = forceReload || world.mapId !== match.map;
  const changedPhase = m.phase !== match.phase;

  m.phase = match.phase;
  // A duration, converted to a local deadline. No clock sync needed.
  m.endsAt = performance.now() + match.endsIn;
  m.scoreLimit = match.scoreLimit;
  m.candidates = match.candidates ?? [];
  m.tally = match.tally ?? {};
  m.needed = match.needed ?? 1;

  if (changedMap) loadMap(match.map);

  if (changedPhase || changedMap) {
    // A new round means a new ballot: our old vote is gone from the server's
    // tally, so it must go from the UI too.
    m.myVote = null;
    // The intermission panel is not optional — that's the whole intermission.
    m.voteOpen = match.phase === 'intermission';
    if (match.phase === 'live') m.winner = null;
  }
}

function castVote(index) {
  const candidate = state.match.candidates[index];
  if (!candidate) return false;
  state.match.myVote = candidate.id;
  net.send(MSG.VOTE, { map: candidate.id });
  audio.uiClick();
  return true;
}

function toggleVotePanel() {
  if (!state.started) return;
  // During the intermission the panel stays up: closing it would hide the only
  // thing happening.
  if (state.match.phase === 'intermission') return;
  state.match.voteOpen = !state.match.voteOpen;
  audio.uiClick();
}

input.onGlobalPress('KeyV', toggleVotePanel);

// ---------------------------------------------------------------------------
// Network handlers
// ---------------------------------------------------------------------------

net.on(MSG.INIT, (msg) => {
  state.myId = msg.id;
  state.myName = msg.you.name;
  roster.set(msg.you.id, { id: msg.you.id, name: msg.you.name, color: msg.you.color });

  // Do this BEFORE placing the player: the spawn we were given is a position on
  // the server's map, which may not be the one we booted with.
  applyMatch(msg.match);

  player.respawn(msg.you.pos, msg.you.yaw);
  weapon.resetForSpawn();

  for (const p of msg.players) {
    roster.set(p.id, { id: p.id, name: p.name, color: p.color });
    addRemote(p);
  }

  state.started = true;
  state.lastFootstepAt = player.groundDistance;
  menu.classList.add('hidden');
  input.requestLock();
  hud.setHealth(player.health);
  setNetBase(`#${msg.id} · ${msg.tickHz}Hz`);
});

net.on(MSG.JOIN, (msg) => {
  roster.set(msg.player.id, {
    id: msg.player.id, name: msg.player.name, color: msg.player.color,
  });
  addRemote(msg.player);
  audio.notify(true);
});

net.on(MSG.LEAVE, (msg) => {
  remotes.get(msg.id)?.dispose();
  remotes.delete(msg.id);
  audio.notify(false);
});

net.on(MSG.SNAPSHOT, (msg) => {
  const now = performance.now();
  for (const row of msg.players) {
    if (row[0] === state.myId) continue; // never let the server move us
    remotes.get(row[0])?.pushSnapshot(row, now);
  }
});

net.on(MSG.TRACER, (msg) => {
  weapon.spawnRemoteTracer(msg.from, msg.tos ?? [], msg.w);

  // Positional gunshot, delayed by how long the sound takes to reach us, and
  // voiced by whichever weapon actually fired.
  const dx = msg.from[0] - camera.position.x;
  const dy = msg.from[1] - camera.position.y;
  const dz = msg.from[2] - camera.position.z;
  audio.shoot(WEAPONS[msg.w]?.sound, msg.from, Math.hypot(dx, dy, dz));
});

// --- projectiles ----------------------------------------------------------
// Someone else fired a rocket or threw a grenade. We simulate a local copy for
// visuals and sound only; their client owns the detonation.
net.on(MSG.PROJECTILE, (msg) => {
  if (msg.by === state.myId) return;
  projectiles.spawn({
    pid: msg.pid, type: msg.type,
    origin: msg.o, velocity: msg.v,
    owner: msg.by, mine: false,
  });
});

net.on(MSG.EXPLOSION, (msg) => {
  if (msg.by === state.myId) return;
  // Discard our predicted copy and show the blast where the owner says it was.
  projectiles.detonateRemote(msg.pid, msg.p, msg.type);
  const d = Math.hypot(
    msg.p[0] - camera.position.x,
    msg.p[1] - camera.position.y,
    msg.p[2] - camera.position.z,
  );
  audio.explosion(msg.p, d);
});

net.on(MSG.DAMAGED, (msg) => {
  if (player.dead) return;

  const fatal = player.applyDamage(msg.amount);
  hud.setHealth(player.health);
  hud.showDamage();
  audio.damaged();
  // Explosion knockback: the shooter computed it, we apply it to ourselves.
  player.applyPush(msg.push);

  if (fatal) {
    audio.death();
    state.deathAt = performance.now();
    state.killerId = msg.by;
    net.reportDeath(msg.by, msg.headshot);
    hud.showDeath(roster.get(msg.by)?.name ?? null, msg.headshot);
    input.releaseLock();
  }
});

net.on(MSG.KILL, (msg) => {
  const victim = roster.get(msg.victim);
  const killer = msg.killer != null ? roster.get(msg.killer) : null;
  if (victim) hud.addKillFeed(killer, victim, msg.headshot, state.myId);

  // Confirm chime only when WE got the kill (and didn't kill ourselves).
  if (msg.killer === state.myId && msg.victim !== state.myId) audio.kill();

  // Hide the victim's avatar immediately rather than waiting for the DEAD flag
  // in the next snapshot — 50ms of a corpse standing there looks broken.
  const remote = remotes.get(msg.victim);
  if (remote) {
    remote.dead = true;
    remote.group.visible = false;
  }
});

net.on(MSG.SPAWNED, (msg) => {
  if (msg.id === state.myId) {
    player.respawn(msg.pos, msg.yaw);
    weapon.resetForSpawn();
    projectiles.clearMine(state.myId);
    hud.setHealth(player.health);
    hud.hideDeath();
    state.killerId = null;
    state.lastFootstepAt = player.groundDistance;
    audio.respawn();
    input.requestLock();
    return;
  }
  const remote = remotes.get(msg.id);
  if (remote) {
    remote.dead = false;
    remote.group.visible = true;
    remote.snapTo(msg.pos, msg.yaw);
  }
});

// --- map changes ----------------------------------------------------------
// Sent when a round starts on a new map: rebuild the level, then place everyone
// on the spawn the server assigned them. Scores were reset server-side and
// arrive in the SCORES that follows.
net.on(MSG.MAP, (msg) => {
  applyMatch(msg.match, true);

  for (const [id, x, y, z, yaw] of msg.players ?? []) {
    if (id === state.myId) {
      player.respawn([x, y, z], yaw);
      weapon.resetForSpawn();
      projectiles.clearMine(state.myId);
      hud.setHealth(player.health);
      hud.hideDeath();
      state.killerId = null;
      state.lastFootstepAt = player.groundDistance;
      // We may have been dead, which released the cursor.
      if (!input.locked) input.requestLock();
      continue;
    }
    const remote = remotes.get(id);
    if (remote) {
      remote.dead = false;
      remote.group.visible = true;
      remote.snapTo([x, y, z], yaw);
    }
  }

  audio.respawn();
});

// Phase change (round over / back to live) or a periodic resync.
net.on(MSG.ROUND, (msg) => {
  if (msg.winner !== undefined) state.match.winner = msg.winner;
  applyMatch(msg.match);
  if (msg.match?.phase === 'intermission') audio.notify(true);
});

net.on(MSG.VOTES, (msg) => {
  state.match.tally = msg.tally ?? {};
  state.match.needed = msg.needed ?? state.match.needed;
});

net.on(MSG.SCORES, (msg) => {
  state.scores = msg.scores;
  for (const s of msg.scores) {
    if (!roster.has(s.id)) roster.set(s.id, { id: s.id, name: s.name, color: s.color });
  }
  hud.setScores(msg.scores, state.myId);
});

net.on('disconnected', () => {
  setNetBase('connection lost', true);
  input.releaseLock();
  if (!state.started) {
    playBtn.disabled = true;
    playBtn.textContent = 'OFFLINE';
    setMenuStatus('Lost connection to the server.', true);
  }
});

net.on('error', (msg) => {
  setMenuStatus(msg.message ?? 'Server error', true);
});

function addRemote(info) {
  if (info.id === state.myId || remotes.has(info.id)) return;
  const remote = new RemotePlayer(info, scene);
  if (info.pos) remote.snapTo(info.pos, info.yaw ?? 0);
  remote.dead = !!info.dead;
  remote.group.visible = !remote.dead;
  remotes.set(info.id, remote);
}

// ---------------------------------------------------------------------------
// Input actions
// ---------------------------------------------------------------------------

input.onPress('KeyR', () => {
  if (player.dead) return;
  if (weapon.startReload()) audio.reload(weapon.def.reloadMs);
});

input.onPress('KeyM', () => {
  const muted = audio.toggleMute();
  flashNetInfo(muted ? 'sound off' : 'sound on');
});

// --- weapon selection, and the vote panel's double duty --------------------
//
// The number row does two jobs, so it is registered ONCE as a global key and
// dispatched here. Two reasons it can't be two separate handlers:
//
//   * global keys are handled before the pointer-lock check and return early,
//     so registering Digit1 globally for votes would kill weapon slot 1
//     entirely
//   * the vote panel has to work while the cursor is free, which is exactly
//     when ordinary (lock-gated) key handlers don't run
//
// Digits above the number of candidates fall through to weapon switching, so
// with a 3-map ballot open, 4/5/6 still change weapon.
for (const id of WEAPON_ORDER) {
  const slot = WEAPONS[id].slot;
  input.onGlobalPress(`Digit${slot}`, () => {
    if (!state.started) return;
    if (state.match.voteOpen && castVote(slot - 1)) return;
    if (!input.locked || player.dead) return;
    if (weapon.switchTo(id)) audio.weaponSwitch();
  });
}

input.onPress('KeyQ', () => {
  if (!player.dead && weapon.selectLast()) audio.weaponSwitch();
});

// ---------------------------------------------------------------------------
// Frame loop
// ---------------------------------------------------------------------------

let lastFrame = performance.now();

function frame() {
  requestAnimationFrame(frame);

  const now = performance.now();
  // Clamp dt. A tab that was backgrounded for 10 seconds would otherwise hand
  // us dt=10 and teleport the player through the entire map.
  const dt = Math.min((now - lastFrame) / 1000, 0.05);
  lastFrame = now;

  if (!state.started) {
    render();
    return;
  }

  // --- respawn countdown ---------------------------------------------------
  if (player.dead) {
    const remaining = (RESPAWN_MS - (now - state.deathAt)) / 1000;
    hud.setRespawnCountdown(Math.max(0, remaining));
  }

  // --- weapon switching by wheel ------------------------------------------
  if (input.locked && !player.dead) {
    const wheel = input.consumeWheel();
    if (wheel !== 0 && weapon.cycle(wheel, now)) audio.weaponSwitch();
  }

  // --- scope --------------------------------------------------------------
  // Only the sniper has a scope; setScoped() refuses on everything else.
  const wantScope = input.locked && !player.dead && input.rightDown;
  if (weapon.setScoped(wantScope)) audio.scope(weapon.scoped);

  const scopeDef = weapon.def.scope;
  const targetFov = weapon.scoped && scopeDef ? scopeDef.fov : BASE_FOV;
  // Lerp the FOV rather than snapping: an instant jump is disorienting.
  state.fov += (targetFov - state.fov) * (1 - Math.exp(-16 * dt));
  if (Math.abs(camera.fov - state.fov) > 0.01) {
    camera.fov = state.fov;
    camera.updateProjectionMatrix();
  }
  // Scale aim sensitivity with the zoom, or scoped aiming is unusable.
  player.lookScale = weapon.scoped && scopeDef ? scopeDef.sensitivity : 1;
  player.moveScale = weapon.scoped && scopeDef ? scopeDef.moveMultiplier : 1;

  // --- firing --------------------------------------------------------------
  if (input.locked && !player.dead) {
    weapon.setTrigger(input.mouseDown);

    if (input.mouseDown) {
      const shot = weapon.tryFire(player, [...remotes.values()], now);

      if (shot && shot.kind === 'hitscan') {
        state.lastFiredAt = now;
        net.shoot(shot.from, shot.tos, shot.weaponId);
        audio.shoot(WEAPONS[shot.weaponId].sound); // 2D: it's our own gun

        for (const hit of shot.hits) {
          // Client-authoritative: we tell the server we hit them and it relays
          // the damage. See validateHit() in server.js.
          net.reportHit(hit.id, hit.damage, hit.headshot);
        }
        if (shot.hits.length > 0) {
          const head = shot.hits.some((h) => h.headshot);
          hud.showHitmarker(head);
          audio.hitConfirm(head);
        }

        // Impact sounds and decals for pellets that hit geometry. Cap them, or
        // one shotgun blast fires nine near-identical sounds at once.
        for (let i = 0; i < Math.min(shot.impacts.length, 3); i++) {
          const imp = shot.impacts[i];
          weapon.spawnImpact(imp.point, imp.normal);
          const dist = shot.from.distanceTo(imp.point);
          if (i === 0 && dist < 60) audio.impact(imp.point.toArray(), dist);
        }
      } else if (shot && shot.kind === 'projectile') {
        state.lastFiredAt = now;
        const pid = ProjectileSystem.makeId(state.myId);
        projectiles.spawn({
          pid, type: shot.type,
          origin: shot.origin, velocity: shot.velocity,
          owner: state.myId, mine: true,
        });
        net.send(MSG.PROJECTILE, {
          pid, type: shot.type,
          o: shot.origin.toArray().map(r2),
          v: shot.velocity.toArray().map(r2),
        });
        audio.shoot(WEAPONS[shot.weaponId].sound);
      } else if (weapon.isDry && !weapon.busy && now - state.lastEmptyClickAt > 350) {
        // Nothing left anywhere: a dead click, not silence.
        state.lastEmptyClickAt = now;
        audio.emptyClick();
      } else if (weapon.reloading && now - state.lastDryFireAt > 400) {
        state.lastDryFireAt = now;
        audio.dryFire();
      }
    }
  } else {
    weapon.setTrigger(false);
  }

  // Auto-reload lives OUTSIDE the pointer-lock check on purpose: if you empty
  // the magazine and then tab away, the reload should still finish rather than
  // leaving you holding an empty rifle when you come back.
  if (!player.dead && weapon.isEmpty && !weapon.busy) {
    if (weapon.startReload(now)) audio.reload(weapon.def.reloadMs);
  }

  // --- simulate ------------------------------------------------------------
  player.update(dt);
  weapon.update(dt, player, now);

  // --- movement audio ------------------------------------------------------
  // Footsteps are paced by DISTANCE TRAVELLED, not by a timer. Tie them to a
  // timer and they desync from your actual speed the moment you sprint, stop
  // against a wall, or get slowed down.
  if (!player.dead) {
    if (player.justJumped) audio.jump();
    if (player.justLanded) audio.land(player.landSpeed);

    if (player.onGround) {
      const stride = input.sprinting ? 2.4 : 1.95;
      if (player.groundDistance - state.lastFootstepAt >= stride) {
        state.lastFootstepAt = player.groundDistance;
        audio.footstep(input.sprinting ? 1.25 : 1);
      }
    } else {
      // Airborne: reset the accumulator so you don't land and immediately
      // trigger a step from distance banked before the jump.
      state.lastFootstepAt = player.groundDistance;
    }
  }

  // --- projectiles ---------------------------------------------------------
  projectiles.update(dt, [...remotes.values()], player, state.myId, (boom) => {
    // Only fires for projectiles WE own. Report the blast so others can render
    // it, then push the damage through the normal hit path.
    net.send(MSG.EXPLOSION, {
      pid: boom.pid, type: boom.type, p: boom.at.toArray().map(r2),
    });

    for (const v of boom.victims) {
      net.reportHit(v.id, v.damage, false, v.push);
    }
    if (boom.victims.length > 0) {
      hud.showHitmarker(false);
      audio.hitConfirm(false);
    }

    // Self-damage and self-knockback, applied directly: we are authoritative
    // over our own health.
    if (boom.self) {
      player.applyPush(boom.self.push);
      const fatal = player.applyDamage(boom.self.damage);
      hud.setHealth(player.health);
      hud.showDamage();
      if (fatal) {
        state.deathAt = performance.now();
        state.killerId = state.myId;
        net.reportDeath(state.myId, false);
        hud.showDeath(null, false);
        audio.death();
        input.releaseLock();
      }
    }
  }, audio);

  // Positional audio needs to know where the ears are and which way they face.
  audio.updateListener(camera);

  for (const remote of remotes.values()) {
    remote.update(now, dt);
    remote.updateNameplate(camera);
  }

  // --- upload our state ----------------------------------------------------
  let flags = 0;
  if (player.dead) flags |= FLAG.DEAD;
  if (player.onGround) flags |= FLAG.GROUNDED;
  // Keep FIRING set for ~80ms so a 20Hz snapshot can't miss the muzzle flash.
  if (now - state.lastFiredAt < 80) flags |= FLAG.FIRING;
  if (weapon.scoped) flags |= FLAG.SCOPED;
  net.sendState(player, flags, now, weapon.def.slot);

  hud.setAmmo(weapon.currentId, weapon.mag, weapon.reserve, weapon.reloading);
  hud.setSlots(weapon.currentId, weapon.ammo);
  hud.setScoped(weapon.scoped);

  // --- round clock and ballot ----------------------------------------------
  // Counted down locally from the deadline the server handed us; both calls
  // change-detect internally, so this is a no-op on most frames.
  hud.setRound(state.match.phase, (state.match.endsAt - now) / 1000, state.match.scoreLimit);
  hud.setVote({
    open: state.match.voteOpen,
    phase: state.match.phase,
    candidates: state.match.candidates,
    tally: state.match.tally,
    needed: state.match.needed,
    myVote: state.match.myVote,
    winner: state.match.winner,
  });

  render();
}

function render() {
  renderer.clear();
  renderer.render(scene, camera);

  // Weapon pass: clear only depth, so the world's colours stay but the weapon
  // can never be occluded by it.
  renderer.clearDepth();
  renderer.render(viewScene, viewCamera);
}

// ---------------------------------------------------------------------------
// Resize
// ---------------------------------------------------------------------------

addEventListener('resize', () => {
  const w = innerWidth;
  const h = innerHeight;
  renderer.setSize(w, h);
  camera.aspect = w / h;
  camera.fov = state.fov; // keep the scoped FOV across a resize
  camera.updateProjectionMatrix();
  viewCamera.aspect = w / h;
  viewCamera.updateProjectionMatrix();
});

// Losing the WebGL context happens on GPU driver resets and tab suspension.
// Without this handler the screen just goes black with no explanation.
canvas.addEventListener('webglcontextlost', (e) => {
  e.preventDefault();
  setNetBase('graphics context lost — reload', true);
});

requestAnimationFrame(frame);

// Expose for poking around in devtools. Remove before you ship anything real.
const r2 = (n) => Math.round(n * 100) / 100;

Object.assign(globalThis, {
  THREE, renderer, scene, world, player, weapon, net, remotes, roster, state,
  audio, hud, projectiles,
  // Preview any map locally without the server: loadMap('spire'). Everyone else
  // still sees you on the real one, so it's a look, not a cheat.
  loadMap,
});
