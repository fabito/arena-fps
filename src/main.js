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
  MSG, FLAG, WEAPONS, RESPAWN_MS, MATCH,
  getMap, DEFAULT_MAP_ID,
  SORCERER_ORDER, DEFAULT_SORCERER_ID, getSorcerer, isSorcererId, energyRules,
} from './shared.js';
import { createWorld } from './world.js';
import { Input } from './input.js';
import { Player } from './player.js';
import { Loadout } from './weapon.js';
import { ProjectileSystem } from './projectiles.js';
import { CursedEnergy } from './cursed.js';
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
const hud = new Hud();
const net = new Net();
const audio = new Audio();

// The sorcerer we booted with, remembered across sessions. The loadout comes
// from the character, so it has to be resolved before the Loadout is built.
const savedSorcerer = localStorage.getItem('arena.sorcerer');
const startSorcerer = getSorcerer(isSorcererId(savedSorcerer) ? savedSorcerer : DEFAULT_SORCERER_ID);

const weapon = new Loadout(camera, scene, hitMeshes, startSorcerer.loadout);
const projectiles = new ProjectileSystem(scene, colliders, hitMeshes);
const cursed = new CursedEnergy({ scene, hitMeshes, audio });
// Boot value; loadMap() keeps it current from then on.
cursed.mapSize = getMap(DEFAULT_MAP_ID).arena.size;

viewScene.add(weapon.viewGroup);

/** @type {Map<number, RemotePlayer>} */
const remotes = new Map();
/** Everyone's name/colour, including ourselves — used by the kill feed. */
const roster = new Map();

const state = {
  started: false,
  myId: null,
  myName: '',
  /** Who we are now, and who we come back as. They differ only while dead. */
  sorcererId: startSorcerer.id,
  pendingSorcererId: startSorcerer.id,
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

// ---------------------------------------------------------------------------
// Sorcerers
//
// Choosing a character rewires three things: the cursed technique engine, the
// loadout (slots are per-character now), and the health pool. It happens on the
// menu and between lives — never mid-fight, so nothing here has to survive being
// called while a domain is open.
// ---------------------------------------------------------------------------

/**
 * Rewire the client for a character. Purely local — telling the server is
 * `queueSorcerer`'s job, and it does it while we're still dead so the server can
 * apply the change on the same spawn we do.
 *
 * @param {string} id
 */
function applySorcerer(id) {
  const sorc = cursed.setSorcerer(id);
  state.sorcererId = sorc.id;
  state.pendingSorcererId = sorc.id;
  localStorage.setItem('arena.sorcerer', sorc.id);

  weapon.setSlots(sorc.loadout);
  player.setMaxHealth(sorc.stats.maxHealth);

  hud.setLoadout(weapon.slots);
  hud.setSelect(sorc.id);
  hud.setHealth(player.health, player.maxHealth);
  return sorc;
}

/**
 * Queue a character for our next life.
 *
 * Only offered while dead: swapping mid-fight would let you dodge a cooldown by
 * changing character, and would mean the avatar everyone else is shooting at
 * changed weapons underneath them.
 *
 * The server is told NOW, while we're still dead — not when we respawn. It holds
 * the choice and applies it at the spawn itself. Sending it from the SPAWNED
 * handler instead is a race the client always loses: the server clears `dead`
 * before it broadcasts SPAWNED, so the pick arrived a moment too late and was
 * silently discarded. The client changed character and the server didn't.
 */
function queueSorcerer(id) {
  if (!isSorcererId(id) || !player.dead) return false;
  state.pendingSorcererId = id;
  net.pick(id);
  audio.uiClick();
  return true;
}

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

// --- character select on the menu -----------------------------------------
// One delegated listener rather than six, so the HUD can rebuild the grid
// without anybody having to re-bind anything.
document.getElementById('select').addEventListener('click', (e) => {
  const card = e.target.closest('.card');
  if (!card) return;
  applySorcerer(card.dataset.id);
  audio.uiClick();
});

applySorcerer(startSorcerer.id);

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
  net.hello(name || 'Anon', state.sorcererId);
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

  // A sealed domain's radius is capped against the size of the level, so no dome
  // can ever seal a whole map. Every client derives it from the same two numbers,
  // so nobody has to agree about it over the wire.
  cursed.mapSize = map.arena.size;

  // Tone mapping is part of the map's look, not a global constant — DUNES needs
  // less exposure than SPIRE's night sky.
  renderer.toneMappingExposure = map.theme.exposure;

  // Decals and tracers are positioned against geometry that no longer exists,
  // and a rocket in flight belongs to a level nobody is on any more. So does a
  // domain: it is a 20m dome sitting at coordinates from the previous level.
  weapon.clearWorldEffects();
  projectiles.clearAll();
  cursed.clearWorldEffects();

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
  roster.set(msg.you.id, {
    id: msg.you.id, name: msg.you.name, color: msg.you.color, sorc: msg.you.sorc,
  });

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
  hud.setHealth(player.health, player.maxHealth);
  setNetBase(`#${msg.id} · ${msg.tickHz}Hz`);
});

net.on(MSG.JOIN, (msg) => {
  roster.set(msg.player.id, {
    id: msg.player.id, name: msg.player.name, color: msg.player.color,
    sorc: msg.player.sorc,
  });
  addRemote(msg.player);
  audio.notify(true);
});

// Somebody respawned as a different character. Their avatar's nameplate and
// aura colour change; their loadout is already carried by the snapshot.
net.on(MSG.SORCERER, (msg) => {
  const entry = roster.get(msg.id);
  if (entry) entry.sorc = msg.sorc;
  remotes.get(msg.id)?.setSorcerer(msg.sorc);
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
    pid: msg.pid, type: msg.k,
    origin: msg.o, velocity: msg.v,
    owner: msg.by, mine: false,
  });
});

net.on(MSG.EXPLOSION, (msg) => {
  if (msg.by === state.myId) return;
  // Discard our predicted copy and show the blast where the owner says it was.
  projectiles.detonateRemote(msg.pid, msg.p, msg.k);
  const d = Math.hypot(
    msg.p[0] - camera.position.x,
    msg.p[1] - camera.position.y,
    msg.p[2] - camera.position.z,
  );
  audio.explosion(msg.p, d);
});

/**
 * Take damage from anything: a bullet, a blast, a domain tick.
 *
 * Every route into our health pool goes through here, which is why Gojo's
 * Infinity only needed writing once.
 *
 * @param {number} amount
 * @param {number|null} by attacker id
 * @param {boolean} headshot
 * @param {number[]} [push] knockback the attacker computed for us
 */
function takeDamage(amount, by, headshot, push) {
  if (player.dead) return;

  // Infinity: the hit simply does not arrive. It still counts as being attacked,
  // so the negation's recharge timer restarts either way.
  const negated = cursed.absorbHit();
  cursed.onDamageTaken(negated ? 0 : amount);
  if (negated) {
    player.applyPush(push); // you still get shoved; you just don't get hurt
    return;
  }

  player.applyDamage(amount);
  hud.setHealth(player.health, player.maxHealth);
  hud.showDamage();
  audio.damaged();
  // Explosion knockback: the shooter computed it, we apply it to ourselves.
  player.applyPush(push);

  if (player.dead) {
    audio.death();
    state.deathAt = performance.now();
    state.killerId = by;
    net.reportDeath(by, headshot);
    hud.showDeath(roster.get(by)?.name ?? null, headshot);
    input.releaseLock();
  }
}

net.on(MSG.DAMAGED, (msg) => {
  takeDamage(msg.amount, msg.by, msg.headshot, msg.push);
});

// --- on the receiving end of a technique ------------------------------------
// Damage takes the same path as a bullet, so death, the kill feed and the
// scoreboard all keep working exactly one way. The status effects are the only
// new thing, and the victim applies them to itself.
net.on(MSG.AFFLICTED, (msg) => {
  cursed.applyAfflicted(msg, player);
  if (msg.amount) takeDamage(msg.amount, msg.by, false, msg.push);
});

net.on(MSG.TECHNIQUE, (msg) => {
  if (msg.by === state.myId) return;
  cursed.remoteTechnique(msg, camera.position);
});

net.on(MSG.DOMAIN, (msg) => {
  if (msg.by === state.myId) return;
  // The player is passed in because a sealed domain has to work out, locally,
  // whether it just caught us — see _seal() in cursed.js.
  const opened = cursed.remoteDomain(msg, camera.position, player);
  if (opened) {
    hud.announceDomain(opened.sorc, opened.def.label, opened.def.name, false, opened.trapped);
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
    // The character we queued while dead takes effect here, and this is the only
    // place it can: it changes our health pool and our weapons. The server was
    // told at queue time and is applying it on this same spawn, so there is
    // nothing to announce.
    if (state.pendingSorcererId !== state.sorcererId) {
      applySorcerer(state.pendingSorcererId);
    }
    player.respawn(msg.pos, msg.yaw);
    weapon.resetForSpawn();
    cursed.resetForSpawn();
    projectiles.clearMine(state.myId);
    hud.setHealth(player.health, player.maxHealth);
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
      if (state.pendingSorcererId !== state.sorcererId) {
        applySorcerer(state.pendingSorcererId);
      }
      player.respawn([x, y, z], yaw);
      weapon.resetForSpawn();
      cursed.resetForSpawn();
      projectiles.clearMine(state.myId);
      hud.setHealth(player.health, player.maxHealth);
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
    if (!roster.has(s.id)) {
      roster.set(s.id, { id: s.id, name: s.name, color: s.color, sorc: s.sorc });
    }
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

// --- the number row now has THREE jobs -------------------------------------
//
// Registered ONCE as a global key and dispatched here, in priority order:
//
//   1. the map ballot, if it's open
//   2. the sorcerer picker, if we're dead — you can only change character
//      between lives, so being dead is exactly when these keys are free
//   3. weapon slots, which are now positions in the character's own loadout
//
// It can't be three separate handlers. Global keys are handled before the
// pointer-lock check and return early, so registering Digit1 globally for votes
// would kill weapon slot 1 entirely; and both the ballot and the picker have to
// work while the cursor is free, which is exactly when ordinary lock-gated key
// handlers don't run.
//
// Digits past the end of one list fall through to the next, so with a 3-map
// ballot open, 4/5/6 still pick a sorcerer while you're dead.
for (let slot = 1; slot <= SORCERER_ORDER.length; slot++) {
  input.onGlobalPress(`Digit${slot}`, () => {
    if (!state.started) return;
    if (state.match.voteOpen && castVote(slot - 1)) return;
    if (player.dead) { queueSorcerer(SORCERER_ORDER[slot - 1]); return; }
    if (!input.locked) return;
    if (weapon.selectSlot(slot)) audio.weaponSwitch();
  });
}

// --- cursed techniques ----------------------------------------------------
// Not global keys: unlike the ballot, these are things you DO, so they should
// only fire while we actually hold the cursor.
input.onPress('KeyE', () => {
  if (player.dead) return;
  cursed.useTechnique(cursedContext(), onCursedAction);
});

input.onPress('KeyF', () => {
  if (player.dead) return;
  if (cursed.useDomain(cursedContext(), onCursedAction)) {
    hud.announceDomain(
      cursed.sorcerer, cursed.domainDef.label, cursed.domainDef.name, true,
    );
  }
});

/** Everything cursed.js needs to resolve a technique this instant. */
function cursedContext(now = performance.now()) {
  return { player, remotes: [...remotes.values()], camera, myId: state.myId, now };
}

/**
 * The one place cursed energy meets the network.
 *
 * cursed.js deliberately knows nothing about net.js — it emits descriptions of
 * what happened and this function decides what goes on the wire, exactly as the
 * weapon and projectile code already does.
 *
 * @param {object} a an action from cursed.js
 */
function onCursedAction(a) {
  switch (a.type) {
    // An instant technique's visuals, for everyone else's screen.
    case 'technique':
      net.technique(a.sorc, a.tech, a.origin, a.dir, a.to);
      break;

    // Damage and status. Same shape as a bullet hit: we claim it, the victim
    // decides what it does to them.
    case 'curse':
      for (const v of a.victims) {
        net.curse(v);
        if (a.marks && v.amount) cursed.onDamageDealt(v.amount, v.id);
      }
      if (a.victims.some((v) => v.amount)) {
        hud.showHitmarker(false);
        audio.hitConfirm(false);
      }
      break;

    // Summons and blasts reuse the projectile system wholesale, which is why
    // Red and the Divine Dogs already replicate, explode and knock people back
    // without a line of new netcode.
    case 'projectiles':
      for (const s of a.spawns) {
        const pid = ProjectileSystem.makeId(state.myId);
        projectiles.spawn({
          pid, type: s.type, origin: s.origin, velocity: s.velocity,
          owner: state.myId, mine: true,
        });
        net.send(MSG.PROJECTILE, {
          pid, k: s.type,
          o: s.origin.toArray().map(r2),
          v: s.velocity.toArray().map(r2),
        });
      }
      break;

    case 'domain':
      net.domain(a.sorc, a.open, a.at);
      break;
  }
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
  // The character picker is only up while dead, which is also the only time the
  // number keys are free to drive it.
  hud.setPicker(player.dead, state.sorcererId, state.pendingSorcererId);

  // --- sorcerer multipliers ------------------------------------------------
  // Written every frame rather than on change, because a domain buff and a
  // domain slow can both start and stop without anything else being touched.
  // player.js and weapon.js never learn that cursed energy exists; they just
  // read their multipliers.
  player.speedScale = cursed.speedScale;
  player.jumpScale = cursed.jumpScale;
  player.damageTakenScale = cursed.damageTakenScale;
  player.barrier = cursed.barrier;
  weapon.damageScale = cursed.damageScale;
  weapon.headshotScale = cursed.headshotScale;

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
          // Fills Maki's momentum, and marks the victim for Nobara's Resonance.
          // Every damage number we deal goes through here.
          cursed.onDamageDealt(hit.damage, hit.id);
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
          pid, k: shot.type,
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
  // Domain ticks, meter regen, buff expiry, dome animation. Emits through the
  // same dispatcher the E and F keys use.
  cursed.update(dt, cursedContext(now), onCursedAction);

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
      pid: boom.pid, k: boom.type, p: boom.at.toArray().map(r2),
    });

    for (const v of boom.victims) {
      net.reportHit(v.id, v.damage, false, v.push);
      cursed.onDamageDealt(v.damage, v.id);
    }
    if (boom.victims.length > 0) {
      hud.showHitmarker(false);
      audio.hitConfirm(false);
    }

    // Self-damage and self-knockback, applied directly: we are authoritative
    // over our own health.
    // The knockback always applies — that's rocket jumping, and Gojo's Red.
    // The damage may legitimately be zero.
    if (boom.self) {
      player.applyPush(boom.self.push);
    }
    if (boom.self && boom.self.damage > 0) {
      player.applyDamage(boom.self.damage);
      hud.setHealth(player.health, player.maxHealth);
      hud.showDamage();
      if (player.dead) {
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
    // A sealed domain is opaque, so bodies inside it are occluded for free — but
    // nameplates deliberately draw through geometry, and would otherwise hover on
    // top of a black wall announcing exactly who is trapped behind it.
    remote.setConcealed(cursed.concealsPoint(remote.group.position));
    remote.updateNameplate(camera);
  }

  // --- upload our state ----------------------------------------------------
  let flags = 0;
  if (player.dead) flags |= FLAG.DEAD;
  if (player.onGround) flags |= FLAG.GROUNDED;
  // Keep FIRING set for ~80ms so a 20Hz snapshot can't miss the muzzle flash.
  if (now - state.lastFiredAt < 80) flags |= FLAG.FIRING;
  if (weapon.scoped) flags |= FLAG.SCOPED;
  if (cursed.domain) flags |= FLAG.DOMAIN;
  if (cursed.empowered) flags |= FLAG.EMPOWERED;
  net.sendState(player, flags, now, weapon.currentId);

  hud.setAmmo(weapon.currentId, weapon.mag, weapon.reserve, weapon.reloading);
  hud.setSlots(weapon.currentId, weapon.ammo);
  hud.setScoped(weapon.scoped);

  // --- cursed energy readout ----------------------------------------------
  hud.setCursed({
    sorcerer: cursed.sorcerer,
    energy: cursed.energy,
    label: energyRules(cursed.sorcerer).label,
    techniqueReady: cursed.techniqueReady(now),
    domainReady: cursed.domainReady(now),
    techniqueCooldown: cursed.techniqueCooldown(now),
    domainCooldown: cursed.domainCooldown(now),
    empowered: cursed.empowered,
    negateReady: cursed.negateReady,
    // An ultimate is earned: until you have dealt this much damage, the F chip
    // shows the debt instead of the price.
    domainProgress: cursed.domainProgress,
    damageDealt: Math.round(cursed.damageDealt),
    damageNeeded: cursed.domainDamageNeeded,
  });
  hud.setBlind(cursed.blind, cursed.blindTone);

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
  audio, hud, projectiles, cursed, applySorcerer, input,
  // Preview any map locally without the server: loadMap('spire'). Everyone else
  // still sees you on the real one, so it's a look, not a cheat.
  loadMap,
  // Fire a technique or open a domain without pointer lock, which is how the
  // cursed energy work was verified: pointer lock can't be acquired in a headless
  // browser, so the E and F key handlers never run there.
  //   cursed.useTechnique(cursedContext(), onCursedAction)
  cursedContext, onCursedAction,
});
