// ---------------------------------------------------------------------------
// input.js
//
// Owns the keyboard, the mouse buttons, and the Pointer Lock API.
//
// Pointer Lock is what makes mouse-look work: it hides the cursor and gives us
// raw `movementX/movementY` deltas with no screen edges to hit. Two rules the
// browser enforces:
//   1. It can only be requested from a real user gesture (a click).
//   2. The user can always escape it, and you get no say in that.
// So the game must handle "lock lost" as a normal state, not an error.
// ---------------------------------------------------------------------------

export class Input {
  constructor(canvas) {
    this.canvas = canvas;

    /** Physical key state, keyed by KeyboardEvent.code (layout-independent). */
    this.keys = new Set();
    this.mouseDown = false;
    /** Right mouse button — aim down sights / scope. */
    this.rightDown = false;
    this.locked = false;

    /** Accumulated wheel notches, drained once per frame. */
    this.wheelDelta = 0;

    /** Accumulated mouse movement, drained once per frame by the player. */
    this.deltaX = 0;
    this.deltaY = 0;

    this.sensitivity = 0.0022;

    /** @type {Set<(locked:boolean)=>void>} */
    this._lockListeners = new Set();
    /** @type {Map<string, Set<()=>void>>} */
    this._keyPressListeners = new Map();

    this._bind();
  }

  _bind() {
    // --- keyboard ---
    window.addEventListener('keydown', (e) => {
      // Only capture keys while we own the mouse, so typing in the menu works.
      if (!this.locked) return;

      // Stop Space scrolling the page and Ctrl/Cmd combos leaking through.
      if (e.code === 'Space' || e.code === 'Tab') e.preventDefault();

      if (!this.keys.has(e.code)) {
        // Fire "pressed" listeners only on the initial press, not on repeats.
        this._keyPressListeners.get(e.code)?.forEach((fn) => fn());
      }
      this.keys.add(e.code);
    });

    window.addEventListener('keyup', (e) => this.keys.delete(e.code));

    // Losing window focus must clear held keys, or you keep walking forever.
    window.addEventListener('blur', () => {
      this.keys.clear();
      this.mouseDown = false;
      this.rightDown = false;
    });

    // --- mouse buttons ---
    this.canvas.addEventListener('mousedown', (e) => {
      if (!this.locked) return;
      if (e.button === 0) this.mouseDown = true;
      if (e.button === 2) this.rightDown = true;
    });
    window.addEventListener('mouseup', (e) => {
      if (e.button === 0) this.mouseDown = false;
      if (e.button === 2) this.rightDown = false;
    });

    // --- wheel: weapon switching ---
    // passive:false because we must preventDefault to stop the page zooming.
    window.addEventListener('wheel', (e) => {
      if (!this.locked) return;
      e.preventDefault();
      // Normalise: trackpads emit many tiny deltas, wheels emit few large ones.
      this.wheelDelta += Math.sign(e.deltaY);
    }, { passive: false });

    // Right-click menu inside a shooter is never what you want.
    this.canvas.addEventListener('contextmenu', (e) => e.preventDefault());

    // --- mouse look ---
    document.addEventListener('mousemove', (e) => {
      if (!this.locked) return;
      // Accumulate rather than apply immediately: a 240Hz mouse can emit
      // several events per rendered frame and we want all of that motion.
      this.deltaX += e.movementX;
      this.deltaY += e.movementY;
    });

    // --- pointer lock lifecycle ---
    document.addEventListener('pointerlockchange', () => {
      this.locked = document.pointerLockElement === this.canvas;
      if (!this.locked) {
        this.keys.clear();
        this.mouseDown = false;
        this.rightDown = false;
        this.wheelDelta = 0;
        this.deltaX = this.deltaY = 0;
      }
      this._lockListeners.forEach((fn) => fn(this.locked));
    });

    document.addEventListener('pointerlockerror', () => {
      console.warn('[input] pointer lock request failed');
      this._lockListeners.forEach((fn) => fn(false));
    });
  }

  /**
   * Must be called from inside a user gesture handler.
   *
   * Every path here has to swallow its own rejection. The browser refuses lock
   * for reasons that are none of our business (user pressed Esc a moment ago,
   * document not focused, automation), and an unhandled rejection in the middle
   * of a game loop is just noise in the console.
   */
  requestLock() {
    if (!this.canvas.requestPointerLock) return;

    // Chrome 111+ returns a promise; older browsers return undefined.
    // unadjustedMovement asks for raw input with no OS mouse acceleration,
    // which is what you want for aiming — but it isn't universally supported.
    let result;
    try {
      result = this.canvas.requestPointerLock({ unadjustedMovement: true });
    } catch {
      result = undefined;
    }

    if (!result?.catch) return;

    result.catch(() => {
      // Retry without the option, and swallow that failure too.
      try {
        this.canvas.requestPointerLock()?.catch?.(() => {});
      } catch { /* nothing more we can do */ }
    });
  }

  releaseLock() {
    document.exitPointerLock?.();
  }

  onLockChange(fn) { this._lockListeners.add(fn); }

  /** Register a callback for a single key-down edge (no auto-repeat). */
  onPress(code, fn) {
    if (!this._keyPressListeners.has(code)) this._keyPressListeners.set(code, new Set());
    this._keyPressListeners.get(code).add(fn);
  }

  isDown(code) { return this.keys.has(code); }

  /**
   * Read and reset the mouse delta for this frame, already scaled to radians.
   * Call exactly once per frame.
   *
   * @param {number} [scale] multiplier, used to slow the aim while scoped
   */
  consumeLook(scale = 1) {
    const x = this.deltaX * this.sensitivity * scale;
    const y = this.deltaY * this.sensitivity * scale;
    this.deltaX = this.deltaY = 0;
    return { x, y };
  }

  /** Read and reset accumulated wheel notches. */
  consumeWheel() {
    const d = this.wheelDelta;
    this.wheelDelta = 0;
    return d;
  }

  /** Movement intent in local space: x = strafe right, z = forward. */
  moveAxis() {
    let x = 0;
    let z = 0;
    if (this.isDown('KeyW') || this.isDown('ArrowUp')) z += 1;
    if (this.isDown('KeyS') || this.isDown('ArrowDown')) z -= 1;
    if (this.isDown('KeyD') || this.isDown('ArrowRight')) x += 1;
    if (this.isDown('KeyA') || this.isDown('ArrowLeft')) x -= 1;

    // Normalise so diagonal movement isn't 1.41x faster than straight.
    const len = Math.hypot(x, z);
    if (len > 1) { x /= len; z /= len; }
    return { x, z };
  }

  get sprinting() { return this.isDown('ShiftLeft') || this.isDown('ShiftRight'); }
  get jumping() { return this.isDown('Space'); }
}
