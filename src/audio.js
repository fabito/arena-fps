// ---------------------------------------------------------------------------
// audio.js
//
// All game sound, synthesised at runtime with the Web Audio API. There are no
// .mp3 or .wav files anywhere in this project.
//
// Why synthesise instead of shipping samples?
//   - Nothing to download, nothing to license, nothing to 404.
//   - A gunshot is genuinely easy to fake: a noise burst through a filter with
//     a fast decay, plus a low sine sweep for the thump. Ears are forgiving.
//   - Every sound can be varied per shot (pitch, filter, level), which avoids
//     the "machine gun of one identical sample" effect you get from naive
//     sample playback.
//
// Two browser rules shape the design:
//
//   1. AUTOPLAY POLICY. An AudioContext created before a user gesture starts
//      suspended and stays silent. So we don't create one until `unlock()` is
//      called from a real click. Every sound method no-ops until then.
//
//   2. NODES ARE ONE-SHOT. An AudioBufferSourceNode or Oscillator can only be
//      started once, so every sound builds a tiny fresh graph and lets it get
//      garbage collected. This sounds wasteful and isn't — these nodes are
//      cheap, and it's the intended usage pattern.
// ---------------------------------------------------------------------------

const SPEED_OF_SOUND = 343; // m/s — used to delay distant gunshots

export class Audio {
  constructor() {
    /** @type {AudioContext|null} Created lazily on the first user gesture. */
    this.ctx = null;
    this.master = null;
    this._noiseBuffer = null;

    this.volume = clamp01(Number(localStorage.getItem('arena.volume') ?? 0.7));
    this.muted = localStorage.getItem('arena.muted') === '1';

    this._footToggle = 0;
  }

  // -------------------------------------------------------------------------
  // Lifecycle
  // -------------------------------------------------------------------------

  /**
   * Must be called from a user gesture (the DEPLOY click). Safe to call again.
   *
   * @param {BaseAudioContext} [existingContext] Inject a context instead of
   *   creating one. Pass an OfflineAudioContext to render and inspect the
   *   synthesis without a gesture, an audio device, or realtime playback — that
   *   is the only practical way to test any of this automatically.
   */
  unlock(existingContext = null) {
    if (this.ctx) {
      // Browsers suspend the context when the tab is backgrounded.
      if (this.ctx.state === 'suspended') this.ctx.resume?.().catch?.(() => {});
      return;
    }

    if (existingContext) {
      this.ctx = existingContext;
    } else {
      const Ctx = window.AudioContext || window.webkitAudioContext;
      if (!Ctx) return; // no Web Audio: game still runs, just silent
      try {
        this.ctx = new Ctx();
      } catch {
        return;
      }
    }

    this.master = this.ctx.createGain();
    this.master.gain.value = this.muted ? 0 : this.volume;

    // A compressor on the master bus stops six overlapping gunshots from
    // clipping into digital distortion. Cheap insurance.
    //
    // Keep the threshold high. Set it low (say -14dB) and it squashes every
    // single sound, which costs you all the dynamic range between a footstep
    // and a rifle — the exact contrast that makes a shooter readable.
    const comp = this.ctx.createDynamicsCompressor();
    comp.threshold.value = -6;
    comp.knee.value = 8;
    comp.ratio.value = 4;
    comp.attack.value = 0.003;
    comp.release.value = 0.2;

    // Makeup gain, after the compressor. The individual sound levels are tuned
    // relative to each other, which leaves the summed mix peaking around 0.15 —
    // most of the available headroom unused and the whole game too quiet. Rather
    // than re-tune every sound, recover the level once here, where changing it
    // can't disturb the balance between sounds.
    const makeup = this.ctx.createGain();
    makeup.gain.value = 2.5;

    // Final safety net: a soft-clipping waveshaper.
    //
    // The compressor alone cannot stop this. Its 3ms attack is slower than a
    // gunshot transient, so with eight overlapping shots (several players plus
    // your own rifle) the sum sailed past 1.0 and clipped into harsh digital
    // crackle. A waveshaper is instantaneous, and because the curve is exactly
    // linear below 0.6 it saturates only the loud pile-ups — the level balance
    // between individual sounds is left completely untouched.
    const limiter = this.ctx.createWaveShaper();
    limiter.curve = makeSoftClipCurve();
    limiter.oversample = '4x'; // reduces aliasing from the nonlinearity

    // True-peak headroom. The soft-clip curve tops out at ~0.9, yet 4x
    // oversampling can still overshoot past 1.0 because the resampling filter
    // rings around the sharp bend in the curve. A little trim on the output
    // absorbs that, which is why mastering engineers leave headroom too.
    const trim = this.ctx.createGain();
    trim.gain.value = 0.88;

    this.master.connect(comp);
    comp.connect(makeup);
    makeup.connect(limiter);
    limiter.connect(trim);
    trim.connect(this.ctx.destination);

    this._noiseBuffer = makeNoiseBuffer(this.ctx, 2);
  }

  get ready() {
    return !!this.ctx && this.ctx.state === 'running';
  }

  setVolume(v) {
    this.volume = clamp01(v);
    localStorage.setItem('arena.volume', String(this.volume));
    if (this.master) this.master.gain.value = this.muted ? 0 : this.volume;
  }

  toggleMute() {
    this.muted = !this.muted;
    localStorage.setItem('arena.muted', this.muted ? '1' : '0');
    if (this.master) this.master.gain.value = this.muted ? 0 : this.volume;
    return this.muted;
  }

  /**
   * Point the Web Audio listener at wherever the camera is looking, so
   * positional sounds pan correctly. Call once per frame.
   * @param {import('three').Camera} camera
   */
  updateListener(camera) {
    if (!this.ctx) return;
    const l = this.ctx.listener;

    const p = camera.position;
    // Forward is -Z in three.js; up is +Y. Both rotated by the camera.
    const m = camera.matrixWorld.elements;
    const fx = -m[8]; const fy = -m[9]; const fz = -m[10];
    const ux = m[4]; const uy = m[5]; const uz = m[6];

    // The modern AudioParam API and the deprecated setter API both exist in the
    // wild; Firefox only got the former relatively recently.
    if (l.positionX) {
      const t = this.ctx.currentTime;
      l.positionX.setValueAtTime(p.x, t);
      l.positionY.setValueAtTime(p.y, t);
      l.positionZ.setValueAtTime(p.z, t);
      l.forwardX.setValueAtTime(fx, t);
      l.forwardY.setValueAtTime(fy, t);
      l.forwardZ.setValueAtTime(fz, t);
      l.upX.setValueAtTime(ux, t);
      l.upY.setValueAtTime(uy, t);
      l.upZ.setValueAtTime(uz, t);
    } else {
      l.setPosition(p.x, p.y, p.z);
      l.setOrientation(fx, fy, fz, ux, uy, uz);
    }
  }

  // -------------------------------------------------------------------------
  // Graph helpers
  // -------------------------------------------------------------------------

  /** A panner for a world-space sound, or the master bus for a 2D sound. */
  _dest(position) {
    if (!position) return this.master;

    const panner = this.ctx.createPanner();
    panner.panningModel = 'equalpower'; // HRTF sounds better but costs much more CPU
    panner.distanceModel = 'inverse';
    panner.refDistance = 5;
    panner.rolloffFactor = 1.1;
    panner.maxDistance = 100;

    if (panner.positionX) {
      const t = this.ctx.currentTime;
      panner.positionX.setValueAtTime(position[0], t);
      panner.positionY.setValueAtTime(position[1], t);
      panner.positionZ.setValueAtTime(position[2], t);
    } else {
      panner.setPosition(position[0], position[1], position[2]);
    }

    panner.connect(this.master);
    return panner;
  }

  /**
   * Filtered noise burst with an exponential decay — the backbone of gunshots,
   * footsteps and impacts.
   */
  _noise({ at, dur, type = 'bandpass', freq = 1000, q = 1, gain = 1, out }) {
    const src = this.ctx.createBufferSource();
    src.buffer = this._noiseBuffer;
    // Random offset into the noise buffer so repeated shots aren't identical.
    const offset = Math.random() * (this._noiseBuffer.duration - dur - 0.01);

    const filter = this.ctx.createBiquadFilter();
    filter.type = type;
    filter.frequency.value = freq;
    filter.Q.value = q;

    const env = this.ctx.createGain();
    // Ramps must target a positive number; 0 is illegal for an exponential.
    env.gain.setValueAtTime(gain, at);
    env.gain.exponentialRampToValueAtTime(0.0001, at + dur);

    src.connect(filter).connect(env).connect(out);
    src.start(at, Math.max(0, offset), dur + 0.02);
    src.stop(at + dur + 0.02);
  }

  /** Pitched tone, optionally sweeping between two frequencies. */
  _tone({ at, dur, type = 'sine', from, to = from, gain = 0.4, out }) {
    const osc = this.ctx.createOscillator();
    osc.type = type;
    osc.frequency.setValueAtTime(from, at);
    if (to !== from) osc.frequency.exponentialRampToValueAtTime(Math.max(1, to), at + dur);

    const env = this.ctx.createGain();
    // Tiny attack, because a hard start on a sine is an audible click.
    env.gain.setValueAtTime(0.0001, at);
    env.gain.exponentialRampToValueAtTime(gain, at + Math.min(0.008, dur * 0.2));
    env.gain.exponentialRampToValueAtTime(0.0001, at + dur);

    osc.connect(env).connect(out);
    osc.start(at);
    osc.stop(at + dur + 0.02);
  }

  // -------------------------------------------------------------------------
  // Weapon
  // -------------------------------------------------------------------------

  /**
   * @param {object|null} voice a WEAPONS entry's `sound` block; defaults to the
   *   rifle-ish profile. Shape: { level, body, thump:[from,to], dur, crack }
   * @param {number[]|null} position world position, or null for your own gun
   * @param {number} distance metres from the listener (for travel delay)
   */
  shoot(voice = null, position = null, distance = 0) {
    if (!this.ctx) return;
    const v = {
      level: 1, body: 780, thump: [190, 55], dur: 0.085, crack: 0.34, ...(voice || {}),
    };
    const out = this._dest(position);

    // Sound travels. Across a 60m arena that's up to ~175ms, and hearing a
    // distant shot land late is a surprisingly strong cue for "far away".
    const at = this.ctx.currentTime + (position ? distance / SPEED_OF_SOUND : 0);
    // Panners attenuate, so pre-boost remote shots to compensate.
    const level = (position ? 1.6 : 1) * v.level;

    // Note the gains below look wildly inconsistent with each other. They are
    // tuned by measured output level, not by intent: a bandpass with a low Q
    // throws away most of the noise energy, while a highpass passes nearly all
    // of it, so the same `gain` produces very different loudness per filter.

    // Crack: the supersonic transient. Mostly high frequency, very short.
    this._noise({ at, dur: 0.028, type: 'highpass', freq: 2600, gain: v.crack * level, out });
    // Body: the bulk of the report. Weapon character mostly lives here.
    this._noise({
      at, dur: v.dur, type: 'bandpass',
      freq: v.body * (0.9 + Math.random() * 0.2), q: 0.7, gain: 2.6 * level, out,
    });
    // Thump: low sweep that gives it weight.
    this._tone({
      at, dur: v.dur * 1.3, type: 'sine',
      from: v.thump[0], to: v.thump[1], gain: 0.42 * level, out,
    });
    // Tail: crude room reflection so it isn't bone dry.
    this._noise({ at: at + 0.025, dur: 0.3, type: 'lowpass', freq: 1100, gain: 0.5 * level, out });
  }

  /**
   * Explosion: a long low-frequency swell rather than a loud click. The low
   * sweep is what sells size — a bright transient just sounds like a bigger gun.
   */
  explosion(position = null, distance = 0) {
    if (!this.ctx) return;
    const out = this._dest(position);
    const at = this.ctx.currentTime + (position ? distance / SPEED_OF_SOUND : 0);
    const level = position ? 1.6 : 1;

    // Initial crack.
    this._noise({ at, dur: 0.05, type: 'highpass', freq: 1800, gain: 0.5 * level, out });
    // Body: broad, loud, medium length.
    this._noise({ at, dur: 0.4, type: 'lowpass', freq: 700, gain: 2.2 * level, out });
    // Sub: the part you feel more than hear.
    this._tone({ at, dur: 0.55, type: 'sine', from: 120, to: 28, gain: 0.75 * level, out });
    this._tone({ at, dur: 0.35, type: 'sawtooth', from: 90, to: 34, gain: 0.22 * level, out });
    // Debris tail.
    this._noise({ at: at + 0.05, dur: 0.7, type: 'lowpass', freq: 1500, gain: 0.5 * level, out });
  }

  // -------------------------------------------------------------------------
  // Cursed techniques
  //
  // These have to sound like nothing else in the game, because the game's other
  // sounds are all mechanical: impacts, springs, powder. So none of them start
  // with a transient. They all open on a filter sweep or a detuned pair of
  // oscillators, which is what makes a noise read as "energy" rather than as an
  // object being struck.
  // -------------------------------------------------------------------------

  /** Casting a technique: a rising, slightly detuned swell. */
  curseCast(position = null, distance = 0) {
    if (!this.ctx) return;
    const out = this._dest(position);
    const at = this.ctx.currentTime + (position ? distance / SPEED_OF_SOUND : 0);
    const level = position ? 1.5 : 1;

    // Two oscillators a few Hz apart beat against each other. One alone sounds
    // like a test tone; the pair sounds alive.
    this._tone({ at, dur: 0.3, type: 'triangle', from: 180, to: 760, gain: 0.16 * level, out });
    this._tone({ at, dur: 0.3, type: 'sawtooth', from: 174, to: 742, gain: 0.07 * level, out });
    this._noise({ at, dur: 0.22, type: 'bandpass', freq: 1600, q: 0.8, gain: 0.7 * level, out });
  }

  /** A slash: a fast bright sweep DOWN, which is what a blade does. */
  slash(position = null, distance = 0) {
    if (!this.ctx) return;
    const out = this._dest(position);
    const at = this.ctx.currentTime + (position ? distance / SPEED_OF_SOUND : 0);
    const level = position ? 1.5 : 1;

    this._noise({ at, dur: 0.13, type: 'bandpass', freq: 3200, q: 1.1, gain: 1.5 * level, out });
    this._tone({ at, dur: 0.16, type: 'sawtooth', from: 1400, to: 220, gain: 0.1 * level, out });
    this._tone({ at: at + 0.02, dur: 0.2, type: 'sine', from: 220, to: 70, gain: 0.3 * level, out });
  }

  /**
   * A domain opening. The biggest sound in the game, and the only one built as a
   * chord: three tones a fifth apart, swept up under a long noise wash. A domain
   * has to be audible from across the map, so it is loud and it is LONG — the
   * compressor on the master bus is what keeps it from burying everything else.
   */
  domainOpen(position = null, distance = 0) {
    if (!this.ctx) return;
    const out = this._dest(position);
    const at = this.ctx.currentTime + (position ? distance / SPEED_OF_SOUND : 0);
    const level = position ? 1.5 : 1;

    for (const [mult, gain] of [[1, 0.2], [1.5, 0.13], [2, 0.08]]) {
      this._tone({
        at, dur: 1.1, type: 'sine',
        from: 70 * mult, to: 140 * mult, gain: gain * level, out,
      });
    }
    // The wash: a slow filtered swell, no transient at all.
    this._noise({ at, dur: 1.2, type: 'lowpass', freq: 900, gain: 1.1 * level, out });
    this._noise({ at: at + 0.1, dur: 0.9, type: 'highpass', freq: 4200, gain: 0.16 * level, out });
    // The bottom drops out at the end: that's the barrier snapping shut.
    this._tone({ at: at + 0.55, dur: 0.7, type: 'sine', from: 120, to: 24, gain: 0.6 * level, out });
  }

  /** A domain collapsing. The same idea, downward and much shorter. */
  domainClose(position = null, distance = 0) {
    if (!this.ctx) return;
    const out = this._dest(position);
    const at = this.ctx.currentTime + (position ? distance / SPEED_OF_SOUND : 0);
    this._tone({ at, dur: 0.45, type: 'sine', from: 180, to: 50, gain: 0.22, out });
    this._noise({ at, dur: 0.4, type: 'lowpass', freq: 600, gain: 0.5, out });
  }

  /** Boogie Woogie: the clap, then the displacement. */
  teleport(position = null, distance = 0) {
    if (!this.ctx) return;
    const out = this._dest(position);
    const at = this.ctx.currentTime + (position ? distance / SPEED_OF_SOUND : 0);
    const level = position ? 1.5 : 1;

    // The clap is the one percussive cursed sound, because it IS a clap.
    this._noise({ at, dur: 0.04, type: 'bandpass', freq: 2000, q: 1.2, gain: 1.6 * level, out });
    this._tone({ at: at + 0.01, dur: 0.18, type: 'sine', from: 900, to: 300, gain: 0.12 * level, out });
    this._tone({ at: at + 0.01, dur: 0.18, type: 'sine', from: 300, to: 900, gain: 0.09 * level, out });
  }

  /** Infinity refusing a bullet: the sound of nothing arriving. */
  negate() {
    if (!this.ctx) return;
    const t = this.ctx.currentTime;
    const out = this.master;
    this._tone({ at: t, dur: 0.22, type: 'sine', from: 1200, to: 300, gain: 0.14, out });
    this._noise({ at: t, dur: 0.1, type: 'bandpass', freq: 5200, q: 2.5, gain: 0.5, out });
  }

  /** Grenade striking a surface. */
  bounce(position = null, distance = 0) {
    if (!this.ctx) return;
    const out = this._dest(position);
    const at = this.ctx.currentTime + (position ? distance / SPEED_OF_SOUND : 0);
    const level = position ? 1.6 : 1;
    this._noise({ at, dur: 0.05, type: 'bandpass', freq: 1500 * (0.8 + Math.random() * 0.4), q: 2, gain: 1.1 * level, out });
    this._tone({ at, dur: 0.06, type: 'triangle', from: 340, to: 190, gain: 0.14 * level, out });
  }

  /** Weapon swap: a soft mechanical shuffle, deliberately understated. */
  weaponSwitch() {
    if (!this.ctx) return;
    const t = this.ctx.currentTime;
    const out = this.master;
    this._noise({ at: t, dur: 0.05, type: 'bandpass', freq: 1100, q: 1.6, gain: 0.3, out });
    this._noise({ at: t + 0.09, dur: 0.06, type: 'bandpass', freq: 1700, q: 2, gain: 0.24, out });
  }

  /** Scope in / out. A short filtered click, pitched up for in, down for out. */
  scope(inward = true) {
    if (!this.ctx) return;
    const t = this.ctx.currentTime;
    const out = this.master;
    this._tone({
      at: t, dur: 0.09, type: 'sine',
      from: inward ? 380 : 520, to: inward ? 520 : 340, gain: 0.1, out,
    });
    this._noise({ at: t, dur: 0.04, type: 'bandpass', freq: 2200, q: 3, gain: 0.5, out });
  }

  /** Fired an empty weapon that has no reserve left either. */
  emptyClick() {
    if (!this.ctx) return;
    const t = this.ctx.currentTime;
    this._noise({ at: t, dur: 0.03, type: 'bandpass', freq: 2800, q: 4, gain: 1.4, out: this.master });
  }

  /** Three mechanical clicks spread across the reload duration. */
  reload(durationMs) {
    if (!this.ctx) return;
    const t = this.ctx.currentTime;
    const d = durationMs / 1000;
    const out = this.master;

    // mag out, mag in, bolt release — all well below the gunshot.
    this._noise({ at: t + 0.02, dur: 0.05, type: 'bandpass', freq: 2000, q: 2, gain: 0.26, out });
    this._noise({ at: t + d * 0.5, dur: 0.06, type: 'bandpass', freq: 1400, q: 1.5, gain: 0.3, out });
    this._tone({ at: t + d * 0.5, dur: 0.05, type: 'square', from: 150, to: 90, gain: 0.05, out });
    this._noise({ at: t + d * 0.85, dur: 0.045, type: 'highpass', freq: 3000, gain: 0.075, out });
    this._tone({ at: t + d * 0.85, dur: 0.04, type: 'square', from: 220, to: 140, gain: 0.04, out });
  }

  /** Dry click when you pull the trigger on an empty chamber. */
  dryFire() {
    if (!this.ctx) return;
    const t = this.ctx.currentTime;
    this._noise({ at: t, dur: 0.035, type: 'bandpass', freq: 2400, q: 3, gain: 1.6, out: this.master });
  }

  // -------------------------------------------------------------------------
  // Feedback
  // -------------------------------------------------------------------------

  /** The confirm blip when your shot lands. Higher and doubled for headshots. */
  hitConfirm(headshot = false) {
    if (!this.ctx) return;
    const t = this.ctx.currentTime;
    const out = this.master;
    if (headshot) {
      this._tone({ at: t, dur: 0.06, type: 'triangle', from: 1500, gain: 0.22, out });
      this._tone({ at: t + 0.05, dur: 0.09, type: 'triangle', from: 2100, gain: 0.2, out });
    } else {
      this._tone({ at: t, dur: 0.07, type: 'triangle', from: 1250, gain: 0.3, out });
    }
  }

  /** You took a hit: low impact plus a short breath of noise. */
  damaged() {
    if (!this.ctx) return;
    const t = this.ctx.currentTime;
    const out = this.master;
    this._tone({ at: t, dur: 0.16, type: 'sine', from: 160, to: 60, gain: 0.55, out });
    this._noise({ at: t, dur: 0.11, type: 'lowpass', freq: 800, gain: 0.7, out });
  }

  /** Your death: a descending, deflating tone. */
  death() {
    if (!this.ctx) return;
    const t = this.ctx.currentTime;
    const out = this.master;
    this._tone({ at: t, dur: 0.5, type: 'sawtooth', from: 420, to: 70, gain: 0.28, out });
    this._tone({ at: t, dur: 0.6, type: 'sine', from: 200, to: 45, gain: 0.35, out });
    this._noise({ at: t, dur: 0.35, type: 'lowpass', freq: 500, gain: 0.25, out });
  }

  /** You killed someone: a rising two-note confirm. */
  kill() {
    if (!this.ctx) return;
    const t = this.ctx.currentTime;
    const out = this.master;
    this._tone({ at: t, dur: 0.1, type: 'triangle', from: 700, gain: 0.22, out });
    this._tone({ at: t + 0.085, dur: 0.18, type: 'triangle', from: 1050, gain: 0.22, out });
  }

  respawn() {
    if (!this.ctx) return;
    const t = this.ctx.currentTime;
    const out = this.master;
    this._tone({ at: t, dur: 0.14, type: 'sine', from: 320, to: 640, gain: 0.26, out });
    this._tone({ at: t + 0.1, dur: 0.2, type: 'sine', from: 640, to: 860, gain: 0.2, out });
  }

  /** Another player joined or left. Deliberately quiet. */
  notify(up = true) {
    if (!this.ctx) return;
    const t = this.ctx.currentTime;
    this._tone({
      at: t, dur: 0.12, type: 'sine',
      from: up ? 520 : 400, to: up ? 700 : 280, gain: 0.13, out: this.master,
    });
  }

  // -------------------------------------------------------------------------
  // Movement
  // -------------------------------------------------------------------------

  /** Alternating left/right footsteps so walking doesn't sound robotic. */
  footstep(intensity = 1) {
    if (!this.ctx) return;
    const t = this.ctx.currentTime;
    this._footToggle ^= 1;
    // Alternate the filter centre slightly between feet.
    const freq = (this._footToggle ? 520 : 430) * (0.92 + Math.random() * 0.16);
    this._noise({
      at: t, dur: 0.075, type: 'lowpass', freq,
      gain: 0.85 * intensity, out: this.master,
    });
    this._tone({ at: t, dur: 0.05, type: 'sine', from: 95, to: 60, gain: 0.09 * intensity, out: this.master });
  }

  jump() {
    if (!this.ctx) return;
    const t = this.ctx.currentTime;
    this._noise({ at: t, dur: 0.06, type: 'lowpass', freq: 700, gain: 0.5, out: this.master });
  }

  /** Landing volume scales with impact speed, so a big drop actually thuds. */
  land(fallSpeed = 5) {
    if (!this.ctx) return;
    const t = this.ctx.currentTime;
    const hard = Math.min(fallSpeed / 14, 1);
    this._noise({ at: t, dur: 0.1, type: 'lowpass', freq: 450, gain: 0.7 + hard * 1.6, out: this.master });
    this._tone({ at: t, dur: 0.1, type: 'sine', from: 120, to: 55, gain: 0.1 + hard * 0.25, out: this.master });
  }

  /** Bullet striking geometry near you. */
  impact(position, distance) {
    if (!this.ctx) return;
    const out = this._dest(position);
    const at = this.ctx.currentTime + distance / SPEED_OF_SOUND;
    this._noise({ at, dur: 0.06, type: 'highpass', freq: 1800, gain: 0.28, out });
    this._tone({ at, dur: 0.05, type: 'triangle', from: 300, to: 140, gain: 0.22, out });
  }

  uiClick() {
    if (!this.ctx) return;
    const t = this.ctx.currentTime;
    this._tone({ at: t, dur: 0.07, type: 'square', from: 600, to: 900, gain: 0.11, out: this.master });
  }
}

// ---------------------------------------------------------------------------
// One reusable buffer of white noise. Generating this once and reading random
// slices out of it is much cheaper than synthesising noise per sound.
// ---------------------------------------------------------------------------
/**
 * Soft-clip transfer curve: identity below `knee`, smoothly saturating above,
 * asymptotic to 1.0 and never exceeding it.
 *
 * A WaveShaper maps the input range [-1,1] across the curve and clamps anything
 * beyond it to the endpoints, so an input of 2.0 lands on the final value
 * (~0.9) instead of clipping. That is the whole point.
 */
function makeSoftClipCurve(samples = 2048, knee = 0.6) {
  const curve = new Float32Array(samples);
  for (let i = 0; i < samples; i++) {
    const x = (i / (samples - 1)) * 2 - 1;
    const a = Math.abs(x);
    const y = a <= knee
      ? a
      : knee + (1 - knee) * Math.tanh((a - knee) / (1 - knee));
    curve[i] = Math.sign(x) * y;
  }
  return curve;
}

function makeNoiseBuffer(ctx, seconds) {
  const length = Math.floor(ctx.sampleRate * seconds);
  const buffer = ctx.createBuffer(1, length, ctx.sampleRate);
  const data = buffer.getChannelData(0);
  for (let i = 0; i < length; i++) data[i] = Math.random() * 2 - 1;
  return buffer;
}

const clamp01 = (n) => (Number.isFinite(n) ? Math.min(1, Math.max(0, n)) : 0.7);
