// ---------------------------------------------------------------------------
// remote.js
//
// Everyone who isn't you: their avatar mesh, nameplate, and — the interesting
// part — snapshot interpolation.
//
// Why interpolate at all?
//   The server sends 20 snapshots/sec. You render at 60-144fps. If you snapped
//   avatars to the newest snapshot they'd move in visible 50ms steps.
//
// How this works:
//   Every snapshot goes into a small buffer tagged with its arrival time. We
//   render the world INTERP_DELAY_MS in the past, which means there are almost
//   always two snapshots bracketing "now minus delay", so we can lerp between
//   two real observed positions instead of guessing at a future one.
//   The cost is a fixed ~100ms of visual latency on other players. That's the
//   standard trade, and it's why hit registration feels different from
//   single-player.
// ---------------------------------------------------------------------------

import * as THREE from 'three';
import {
  PLAYER, INTERP_DELAY_MS, FLAG, weaponFromCode, getSorcerer,
} from './shared.js';

/**
 * Rough silhouette per weapon: [length, thickness]. Enough for you to tell at a
 * glance whether the player across the arena is holding a sniper or a shotgun,
 * which is real tactical information.
 */
const GUN_SHAPE = {
  cursedtool: [0.62, 0.07],
  rifle:   [0.72, 0.09],
  smg:     [0.46, 0.085],
  shotgun: [0.8, 0.11],
  sniper:  [1.15, 0.075],
  rocket:  [1.0, 0.15],
  grenade: [0.16, 0.14],
};

const MAX_BUFFER = 20; // ~1s of history at 20Hz; plenty

/** Reference for keeping sprite sizes constant as the camera FOV changes. */
const BASE_FOV_TAN = Math.tan(THREE.MathUtils.degToRad(85) / 2);

export class RemotePlayer {
  /**
   * @param {{id:number,name:string,color:string}} info
   * @param {THREE.Scene} scene
   */
  constructor(info, scene) {
    this.id = info.id;
    this.name = info.name;
    this.color = new THREE.Color(info.color);
    this.scene = scene;

    /**
     * Which sorcerer they're playing. Never in the 20Hz snapshot: it changes
     * once per life at most, so it rides on JOIN / INIT / SORCERER instead.
     */
    this.sorcerer = getSorcerer(info.sorc);

    this.dead = false;
    /** @type {{t:number,x:number,y:number,z:number,yaw:number,pitch:number,flags:number}[]} */
    this.buffer = [];

    this.group = new THREE.Group();
    this._buildAvatar();
    scene.add(this.group);
  }

  // -------------------------------------------------------------------------
  // Avatar
  //
  // Primitives for now. To swap in a .glb, replace the body of this method with
  // a clone of a preloaded model and keep `this.hitBody` / `this.hitHead` as
  // invisible collision proxies — hitscan against a rigged character mesh is
  // both slow and inconsistent between clients.
  // -------------------------------------------------------------------------
  _buildAvatar() {
    const bodyMat = new THREE.MeshStandardMaterial({
      color: this.color, roughness: 0.55, metalness: 0.15,
    });
    const darkMat = new THREE.MeshStandardMaterial({
      color: 0x1b2028, roughness: 0.7, metalness: 0.2,
    });

    // --- body: capsule from knees to shoulders ---
    const bodyHeight = PLAYER.height - 0.55;
    const body = new THREE.Mesh(
      new THREE.CapsuleGeometry(PLAYER.radius * 0.82, bodyHeight - PLAYER.radius * 1.64, 6, 12),
      bodyMat,
    );
    body.position.y = bodyHeight / 2 + 0.1;
    body.castShadow = true;
    body.userData.playerId = this.id;
    body.userData.hitZone = 'body';
    this.group.add(body);
    this.hitBody = body;

    // --- head: separate mesh so headshots are a real thing ---
    const head = new THREE.Mesh(new THREE.SphereGeometry(0.19, 14, 12), bodyMat);
    head.position.y = PLAYER.height - 0.18;
    head.castShadow = true;
    head.userData.playerId = this.id;
    head.userData.hitZone = 'head';
    this.group.add(head);
    this.hitHead = head;

    // --- yaw pivot: everything that should face where they're looking ---
    this.yawPivot = new THREE.Group();
    this.yawPivot.position.y = PLAYER.height - 0.35;
    this.group.add(this.yawPivot);

    // visor, so you can tell front from back at a glance
    const visor = new THREE.Mesh(new THREE.BoxGeometry(0.26, 0.07, 0.06), darkMat);
    visor.position.set(0, 0.17, -0.16);
    this.yawPivot.add(visor);

    // Held weapon. One box, rescaled per weapon rather than six meshes — at the
    // distances you see other players, silhouette is all that reads.
    const gun = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), darkMat);
    gun.castShadow = true;
    this.yawPivot.add(gun);
    this.gun = gun;
    this.weaponSlot = -1; // sized below, once the muzzle light exists too

    // muzzle flash, toggled by the FIRING flag
    this.muzzle = new THREE.PointLight(0xffcc66, 0, 6, 2);
    this.muzzle.position.set(0.24, -0.16, -0.75);
    this.yawPivot.add(this.muzzle);

    // Now that both gun and muzzle exist, size them for the default weapon.
    this.setWeaponSlot(1);

    // --- cursed energy aura ---
    // Off until a snapshot flag says their domain is open or an ultimate is
    // running. It's the tell that the person in front of you is about to be much
    // more dangerous than they were a second ago, so it has to be visible from
    // across the map.
    this.aura = new THREE.Sprite(new THREE.SpriteMaterial({
      color: this.sorcerer.color,
      transparent: true, opacity: 0,
      blending: THREE.AdditiveBlending, depthWrite: false,
    }));
    this.aura.position.y = PLAYER.height * 0.55;
    this.aura.scale.setScalar(2.6);
    this.group.add(this.aura);
    this._auraTarget = 0;

    this.nameplate = makeNameplate(this.name, this.color, this.sorcerer);
    this.nameplate.position.y = PLAYER.height + 0.42;
    this.group.add(this.nameplate);

    /** Hidden behind a sealed domain wall we are outside of. */
    this.concealed = false;
  }

  /**
   * Inside a sealed domain we are not in.
   *
   * Their body is already occluded by the opaque barrier, but the nameplate draws
   * with `depthTest: false` so it never clips into level geometry — which means it
   * also never clips into a domain wall, and would happily float on top of one
   * telling you who is behind it.
   */
  setConcealed(concealed) {
    if (concealed === this.concealed) return;
    this.concealed = concealed;
    this.nameplate.visible = !concealed;
  }

  /**
   * They picked (or re-picked) a character. Rebuilds the nameplate, because the
   * sorcerer's name is drawn into its canvas texture.
   */
  setSorcerer(id) {
    const next = getSorcerer(id);
    if (next === this.sorcerer) return;
    this.sorcerer = next;

    this.aura.material.color.set(next.color);

    this.group.remove(this.nameplate);
    this.nameplate.material.map.dispose();
    this.nameplate.material.dispose();
    this.nameplate = makeNameplate(this.name, this.color, next);
    this.nameplate.position.y = PLAYER.height + 0.42;
    this.nameplate.visible = !this.concealed;
    this.group.add(this.nameplate);
  }

  /** @param {any[]} row [id,x,y,z,yaw,pitch,flags] */
  pushSnapshot(row, receivedAt) {
    this.buffer.push({
      t: receivedAt,
      x: row[1], y: row[2], z: row[3],
      yaw: row[4], pitch: row[5], flags: row[6],
      weapon: row[7] ?? 1,
    });
    if (this.buffer.length > MAX_BUFFER) this.buffer.shift();
  }

  /**
   * @param {number} code 1-based index into WEAPON_ORDER, from the snapshot.
   *
   * A global code rather than the shooter's slot number, because slots are
   * per-sorcerer now: their "1" and our "1" are different weapons.
   */
  setWeaponSlot(code) {
    if (code === this.weaponSlot) return;
    this.weaponSlot = code;
    const id = weaponFromCode(code);
    const [len, thick] = GUN_SHAPE[id] ?? GUN_SHAPE.rifle;
    this.gun.scale.set(thick, thick * 1.4, len);
    this.gun.position.set(0.24, -0.16, -len / 2 - 0.02);
    if (this.muzzle) this.muzzle.position.set(0.24, -0.16, -len - 0.05);
  }

  /** Jump straight to a position with no interpolation (spawn / teleport). */
  snapTo(pos, yaw) {
    this.buffer.length = 0;
    this.group.position.set(pos[0], pos[1], pos[2]);
    this.yawPivot.rotation.y = yaw;
  }

  /** @param {number} now performance.now() */
  update(now, dt) {
    const renderTime = now - INTERP_DELAY_MS;
    const buf = this.buffer;

    if (buf.length === 0) return;

    // Find the two snapshots bracketing renderTime.
    let older = null;
    let newer = null;
    for (let i = buf.length - 1; i >= 0; i--) {
      if (buf[i].t <= renderTime) {
        older = buf[i];
        newer = buf[i + 1] ?? null;
        break;
      }
    }

    let state;
    if (older && newer) {
      // The good case: interpolate between two real observations.
      const span = newer.t - older.t;
      const alpha = span > 0 ? (renderTime - older.t) / span : 0;
      state = {
        x: lerp(older.x, newer.x, alpha),
        y: lerp(older.y, newer.y, alpha),
        z: lerp(older.z, newer.z, alpha),
        yaw: lerpAngle(older.yaw, newer.yaw, alpha),
        pitch: lerp(older.pitch, newer.pitch, alpha),
        flags: newer.flags,
        weapon: newer.weapon,
      };
    } else {
      // Not enough history yet (just joined), or we've run dry because their
      // packets stopped arriving. Hold on the closest known state rather than
      // extrapolating — a frozen player reads better than a sliding ghost.
      state = older ?? buf[0];
    }

    this.group.position.set(state.x, state.y, state.z);
    this.yawPivot.rotation.y = state.yaw;
    this.gun.rotation.x = THREE.MathUtils.clamp(state.pitch, -1.2, 1.2);
    this.setWeaponSlot(state.weapon);

    const isDead = !!(state.flags & FLAG.DEAD);
    if (isDead !== this.dead) {
      this.dead = isDead;
      this.group.visible = !isDead;
    }

    // Muzzle flash decay — the flag is only set for the frames they fired.
    const firing = !!(state.flags & FLAG.FIRING);
    this.muzzle.intensity = firing ? 7 : Math.max(0, this.muzzle.intensity - dt * 40);

    // Aura: fade in and out rather than snapping, and pulse while it's up.
    const lit = !!(state.flags & (FLAG.DOMAIN | FLAG.EMPOWERED));
    this._auraTarget = lit ? 0.55 : 0;
    const m = this.aura.material;
    m.opacity += (this._auraTarget - m.opacity) * (1 - Math.exp(-7 * dt));
    if (m.opacity > 0.01) {
      const pulse = 1 + Math.sin(now * 0.007) * 0.09;
      this.aura.scale.setScalar(2.6 * pulse);
    }

    // Nameplates always face the viewer. Sprites do this for free.
    // Fade distant ones so a crowded arena doesn't turn into a wall of text.
  }

  /** Called once per frame from main with the camera, for nameplate fading. */
  updateNameplate(camera) {
    if (this.concealed) return;
    const dist = this.group.position.distanceTo(camera.position);
    this.nameplate.material.opacity = THREE.MathUtils.clamp(1.6 - dist / 45, 0.15, 1);

    // Keep apparent size roughly constant with distance, but clamp so far-away
    // plates don't become unreadably tiny or absurdly huge up close.
    let scale = THREE.MathUtils.clamp(dist * 0.055, 0.5, 2.2);

    // ...and correct for zoom. Sprites are sized in WORLD units, so narrowing
    // the FOV magnifies them along with everything else. Without this a
    // nameplate fills half the sniper scope.
    scale *= Math.tan(THREE.MathUtils.degToRad(camera.fov) / 2) / BASE_FOV_TAN;

    this.nameplate.scale.set(scale * 1.9, scale * 0.6, 1);
  }

  /** Meshes hitscan rays should test against. */
  hitTargets() {
    return this.dead ? [] : [this.hitBody, this.hitHead];
  }

  dispose() {
    this.scene.remove(this.group);
    this.group.traverse((obj) => {
      obj.geometry?.dispose();
      if (obj.material) {
        if (obj.material.map) obj.material.map.dispose();
        obj.material.dispose();
      }
    });
  }
}

// ---------------------------------------------------------------------------
// Nameplate: text rendered to a canvas, used as a sprite texture.
// Cheaper and sharper than any 3D text geometry, and always camera-facing.
// ---------------------------------------------------------------------------
function makeNameplate(name, color, sorcerer) {
  const canvas = document.createElement('canvas');
  canvas.width = 256;
  canvas.height = 80;
  const ctx = canvas.getContext('2d');

  ctx.fillStyle = 'rgba(8,12,17,0.62)';
  roundRect(ctx, 6, 8, 244, 60, 9);
  ctx.fill();

  ctx.font = 'bold 28px ui-monospace, Menlo, monospace';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillStyle = `#${color.getHexString()}`;
  ctx.fillText(name.slice(0, 14), 128, 28);

  // Second line: which sorcerer, in the sorcerer's own colour. Knowing you're
  // looking at Sukuna rather than Megumi changes what you do next, so it belongs
  // on the nameplate and not only in the scoreboard.
  if (sorcerer) {
    ctx.font = '600 17px ui-monospace, Menlo, monospace';
    ctx.fillStyle = sorcerer.color;
    ctx.fillText(sorcerer.name, 128, 54);
  }

  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;

  const sprite = new THREE.Sprite(new THREE.SpriteMaterial({
    map: texture,
    transparent: true,
    // Draw on top of geometry so nameplates never clip into walls.
    depthTest: false,
    depthWrite: false,
  }));
  sprite.renderOrder = 999;
  sprite.scale.set(1.9, 0.6, 1);
  return sprite;
}

function roundRect(ctx, x, y, w, h, r) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}

const lerp = (a, b, t) => a + (b - a) * t;

/** Shortest-path angle lerp, so spinning past ±π doesn't whip around. */
function lerpAngle(a, b, t) {
  let diff = b - a;
  while (diff > Math.PI) diff -= Math.PI * 2;
  while (diff < -Math.PI) diff += Math.PI * 2;
  return a + diff * t;
}
