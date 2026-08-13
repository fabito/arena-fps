// ---------------------------------------------------------------------------
// net.js
//
// Thin WebSocket wrapper: connect, dispatch typed messages to handlers, and
// throttle our own state uploads to the tick rate.
//
// Deliberately dumb. It knows nothing about the game, only about frames on the
// wire. Everything game-shaped lives in main.js.
// ---------------------------------------------------------------------------

import { MSG, PROTOCOL_VERSION, TICK_MS } from './shared.js';

export class Net {
  constructor() {
    /** @type {WebSocket|null} */
    this.ws = null;
    /** @type {Map<string, Set<(data:any)=>void>>} */
    this.handlers = new Map();

    this.id = null;
    this.connected = false;

    this._lastStateSent = 0;
    this._lastPingSent = 0;
    this.ping = 0;

    // Track the newest server timestamp so snapshots can be ordered even if
    // the transport ever delivers them out of order.
    this._latestSnapshotTime = 0;
  }

  /** Same host and port that served the page — so LAN play just works. */
  static url() {
    const protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
    return `${protocol}//${location.host}`;
  }

  connect() {
    return new Promise((resolve, reject) => {
      let settled = false;
      const ws = new WebSocket(Net.url());
      this.ws = ws;

      const timeout = setTimeout(() => {
        if (!settled) { settled = true; ws.close(); reject(new Error('Connection timed out')); }
      }, 8000);

      ws.onopen = () => {
        clearTimeout(timeout);
        this.connected = true;
        this._startKeepalive();
        if (!settled) { settled = true; resolve(); }
      };

      ws.onerror = () => {
        clearTimeout(timeout);
        if (!settled) { settled = true; reject(new Error('Could not reach the server')); }
      };

      ws.onclose = (e) => {
        this.connected = false;
        this._stopKeepalive();
        this._emit('disconnected', { code: e.code, reason: e.reason });
      };

      ws.onmessage = (event) => {
        let msg;
        try {
          msg = JSON.parse(event.data);
        } catch {
          return;
        }
        if (!msg?.type) return;

        // Drop stale snapshots outright; a late one would jerk everyone back.
        if (msg.type === MSG.SNAPSHOT) {
          if (msg.t < this._latestSnapshotTime) return;
          this._latestSnapshotTime = msg.t;
        }
        if (msg.type === MSG.INIT) this.id = msg.id;

        this._emit(msg.type, msg);
      };
    });
  }

  /**
   * Keepalive on a timer, deliberately NOT tied to the frame loop.
   *
   * State uploads ride on requestAnimationFrame, which browsers stop completely
   * for background tabs. Without this, alt-tabbing for 15 seconds tripped the
   * server's idle timeout and silently killed the session. Timers are throttled
   * in background tabs but not stopped, so a 4s interval comfortably beats a
   * 15s timeout.
   */
  _startKeepalive() {
    this._stopKeepalive();
    this._keepalive = setInterval(() => {
      if (this.ws?.readyState === WebSocket.OPEN) this.send(MSG.PING);
    }, 4000);
  }

  _stopKeepalive() {
    if (this._keepalive) {
      clearInterval(this._keepalive);
      this._keepalive = null;
    }
  }

  /** @param {string} type @param {(data:any)=>void} fn */
  on(type, fn) {
    if (!this.handlers.has(type)) this.handlers.set(type, new Set());
    this.handlers.get(type).add(fn);
    return this;
  }

  _emit(type, data) {
    const set = this.handlers.get(type);
    if (!set) return;
    for (const fn of set) {
      try {
        fn(data);
      } catch (err) {
        console.error(`[net] handler for "${type}" threw:`, err);
      }
    }
  }

  send(type, data = {}) {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    this.ws.send(JSON.stringify({ type, ...data }));
  }

  hello(name) {
    this.send(MSG.HELLO, { name, protocol: PROTOCOL_VERSION });
  }

  /**
   * Upload our position at most once per tick. Called every frame; the rate
   * limit lives here so callers don't have to think about it.
   */
  sendState(player, flags, now = performance.now(), weaponSlot = 1) {
    if (now - this._lastStateSent < TICK_MS) return;
    this._lastStateSent = now;

    this.send(MSG.STATE, {
      w: weaponSlot,
      // Two decimals is ~1cm of precision. Nobody can see the difference and
      // it roughly halves the payload versus full float precision.
      p: [r2(player.position.x), r2(player.position.y), r2(player.position.z)],
      y: r3(player.yaw),
      pt: r3(player.pitch),
      f: flags,
    });
  }

  /**
   * @param {THREE.Vector3} from
   * @param {THREE.Vector3[]} tos one endpoint per pellet
   * @param {string} weaponId
   */
  shoot(from, tos, weaponId) {
    this.send(MSG.SHOOT, {
      from: [r2(from.x), r2(from.y), r2(from.z)],
      tos: tos.map((t) => [r2(t.x), r2(t.y), r2(t.z)]),
      w: weaponId,
    });
  }

  reportHit(targetId, amount, headshot, push = null) {
    this.send(MSG.HIT, {
      target: targetId, amount, headshot,
      push: push ? push.map(r2) : undefined,
    });
  }

  reportDeath(killerId, headshot) {
    this.send(MSG.DIED, { by: killerId, headshot });
  }

  close() {
    this._stopKeepalive();
    this.ws?.close(1000, 'client left');
  }
}

const r2 = (n) => Math.round(n * 100) / 100;
const r3 = (n) => Math.round(n * 1000) / 1000;
