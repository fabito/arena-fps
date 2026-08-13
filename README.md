# Arena FPS

A browser multiplayer first-person shooter. Free-for-all deathmatch, WASD +
mouse look, hitscan rifle, respawns and a live scoreboard.

![screenshot](shots/screenshot.png)

Built with **plain JavaScript modules and no build step**. Three.js is loaded
straight from a CDN via an importmap, so every file in `src/` is the code that
actually runs in the browser — no bundler, no transpiler, no source maps.

## Running it

```bash
npm install     # one dependency: ws
npm start       # or: npm run dev  (restarts on file change)
```

Open <http://localhost:3000>. To test multiplayer, open a second tab — or use
the "Network" URL the server prints to play from another machine on the same
wifi.

## What's implemented

- **Movement** — WASD, sprint, jump with coyote time and input buffering,
  gravity, AABB collision, and a small step-up for stairs (no wall climbing)
- **Mouse look** — Pointer Lock with raw (unaccelerated) input where available
- **Weapon** — hitscan rifle, 480rpm, spread cone, recoil, 30-round magazine,
  reload, tracers, impact decals, muzzle flash
- **Damage model** — 22 per body shot, 2× headshots via a separate head mesh
- **Netcode** — 20Hz snapshots, remote players interpolated 100ms in the past
- **Match flow** — FFA scoring, kill feed, server-owned 3s respawn timer
- **HUD** — health, ammo, scoreboard, hit markers, damage vignette
- **Sound** — fully synthesised: gunshots, positional enemy fire, footsteps,
  reload, hit confirms, death, kill chime, jump/land, impacts (`M` to mute)

## Architecture

```
index.html      importmap + HUD markup + all CSS
server.js       static file server + WebSocket relay (one port)
src/
  shared.js     constants and map data used by BOTH client and server
  world.js      builds the arena from shared.js, returns collision boxes
  input.js      keyboard, mouse, pointer lock
  player.js     your movement, collision, camera
  weapon.js     firing, hitscan raycast, first-person view model
  remote.js     other players + snapshot interpolation
  net.js        the WebSocket, and nothing else
  hud.js        all DOM manipulation
  audio.js      all sound, synthesised at runtime (no audio files)
  main.js       wiring + the frame loop
  assets.js     glTF loader — the swap-in point for real 3D models
```

Read them in that order; `shared.js` first and `main.js` last.

Two boundaries are worth preserving as this grows: the renderer never touches
the HUD, and `net.js` knows nothing about the game.

### Collision, and why touching isn't colliding

`THREE.Box3.intersectsBox()` reports **exact touching as an intersection**. That
is defensible geometry and completely wrong for collision response, because the
moment the horizontal push-out leaves you flush against a wall, every subsequent
test says you are inside it — and the resolver then "corrects" you by snapping to
one of that box's faces.

That one detail caused two bugs that looked unrelated:

- **Touching a wall launched you onto its roof.** The vertical resolver saw the
  flush contact, treated the wall as a floor, and snapped your feet to its top.
- **Jumping on a crate dropped you to the ground.** Same test, opposite face: it
  resolved against the crate's *bottom*, putting you at y = -1.8.

The fix has two parts, both in `player.js`:

1. `overlaps()` requires genuine interpenetration on all three axes, so resting
   against a surface is contact, not collision.
2. The vertical resolver only lands you on tops your feet were **above** before
   the move, and only bonks ceilings your head was **below**. A 2.5m wall can
   never grab you at ground level, because your feet were never above 2.5.

If you write your own collision code, expect to rediscover this.

### Getting on top of things

There is no climbing. `PLAYER.stepHeight` (0.35m) exists only so stairs and
minor lips don't stop you dead — it is not a way up. Everything else you either
jump onto or route around:

| Height | How you get up |
| --- | --- |
| 0.3m stairs | walk |
| 1.0m low crates | jump |
| 1.5m centre platform | jump, or the stairs |
| 2.0m crates | out of reach — cover, not a route |
| 2.5m+ walls, pillars | never |

Jump apex is `v²/(2g)` = **1.80m**, and that single number decides the table
above. Change `jumpVelocity` or `gravity` and you silently change which map
geometry is mountable, so re-check it afterwards. Likewise, every stair rise must
stay under `stepHeight` — a rise even slightly over turns a staircase into a
wall.

### The map is data

`OBSTACLES` in `src/shared.js` is a list of boxes. `world.js` turns each one
into both a mesh and a collider, so editing that array is all it takes to change
the level — and because the server imports the same file, it can eventually
validate movement against the same geometry the client draws.

### Two render passes

The world is drawn, the depth buffer is cleared, then the weapon is drawn by a
second camera with a narrower FOV. That's why your gun never clips into walls.
See `render()` in `main.js`.

### Sound is synthesised, not sampled

There are no `.mp3` or `.wav` files in this project. `audio.js` builds every
sound from noise bursts, filters and oscillators via the Web Audio API. A
gunshot is a filtered noise burst with a fast decay plus a low sine sweep for
the thump — ears are forgiving. The upside beyond zero downloads: each shot can
be varied slightly, which avoids the "machine gun of one identical sample"
effect.

Three things about it are worth knowing before you edit it:

**Gains are tuned by measurement, not intent.** They look wildly inconsistent
because the filter type dominates the output level — a low-Q bandpass throws
away most of the noise energy while a highpass passes nearly all of it. The same
`gain: 0.5` can be four times louder or quieter depending on the filter. If you
change a filter, re-measure.

**The master bus is compressor → makeup → soft-clip → trim.** The compressor's
3ms attack is slower than a gunshot transient, so it cannot stop eight
overlapping shots from clipping; the waveshaper is instantaneous and handles
that. Its curve is exactly linear below 0.6, so it saturates only loud pile-ups
and leaves the balance between individual sounds untouched. The final trim
absorbs overshoot from the waveshaper's 4x oversampling.

**The AudioContext is created inside the DEPLOY click handler.** A context
created outside a user gesture is born suspended and stays silent forever. It's
also resumed when you click the pause overlay, because browsers suspend audio
for background tabs.

Footsteps are paced by **distance travelled**, not by a timer. Tie them to a
timer and they desync from your real speed the instant you sprint or walk into a
wall.

### Interpolation

The server sends 20 snapshots/sec; you render at 60–144fps. Remote players are
drawn `INTERP_DELAY_MS` (100ms) in the past so there are almost always two real
snapshots bracketing the render time to blend between. The cost is that you see
everyone 100ms late — that's the standard trade, and it's why hit registration
in a shooter never feels quite like single-player.

## ⚠️ The netcode is client-authoritative

This was a deliberate choice to get a playable game quickly, and you should
understand exactly what it means:

- Clients tell the server where they are, and the server believes them
- Clients decide whether their own shots hit
- The victim decides when it dies

**Anyone who opens devtools can fly, teleport, or kill everyone instantly.**
That is fine for playing with friends on your wifi. It is not fine for anything
public.

`validateHit()` in `server.js` is the seam where you'd tighten this up. It
already rejects self-damage, unknown targets, damage above the weapon maximum,
shots beyond weapon range, and shots faster than the fire rate. The remaining
steps, in rough order of value:

1. Raycast server-side against `OBSTACLES` to verify line of sight
2. Keep a ring buffer of past positions and rewind to the shot time (lag
   compensation) so the server can check what the shooter could actually see
3. Move health onto the server
4. Validate movement: reject position deltas faster than `PLAYER.walkSpeed`
5. Full server-authoritative simulation with client prediction and reconciliation

Step 5 is a rewrite of `player.js`, not a patch — the movement code has to be
callable on both sides and driven by inputs rather than run once per frame.

## Swapping in 3D models

Avatars and the level are primitives on purpose, so the game loop got built
before the art pipeline. `src/assets.js` has the loader and full instructions;
the short version:

1. Put `.glb` files in `assets/models/`
2. `await loadModels({ soldier: 'assets/models/soldier.glb' })`
3. In `remote.js` `_buildAvatar()`, replace the capsule with
   `instance('soldier')` and keep the existing `hitBody` / `hitHead` meshes as
   invisible collision proxies

Keep the proxies. Raycasting a skinned character mesh is slow, and because
skinning happens on the GPU the CPU-side raycast doesn't see the animated pose —
so every client would disagree about where the model is.

CC0 sources that need no attribution: [Kenney](https://kenney.nl/assets),
[Quaternius](https://quaternius.com), [Poly Haven](https://polyhaven.com).

## Ideas for next

- A volume slider in the menu (the plumbing is there: `audio.setVolume`)
- Reverb — a ConvolverNode with a synthesised impulse response would make the
  arena sound like a space instead of a void
- More weapons — the `WEAPON` object in `shared.js` wants to become a table
- Bots, so the arena isn't empty when you're testing alone
- Team deathmatch — the server already tracks everything needed
- Mobile touch controls
- Deploy: single port already serves both HTTP and WS, so Fly.io or Railway
  need little more than a Dockerfile and `wss://`

## Testing notes

Verified via the Chrome DevTools Protocol against a live server: module loading,
25 colliders built, WebSocket handshake, 20-snapshot interpolation buffers,
remote avatar rendering and nameplates, hitscan damage (22 body / 44 head),
walls blocking shots, server-side rejection of self-damage and unknown targets,
and the full damage → death → score → respawn cycle between two clients.

The audio was verified by rendering each sound through an `OfflineAudioContext`
and measuring peak level and clipping — which is why `unlock()` accepts an
injected context. That process caught three real problems: the reload click was
louder than the rifle, the mix peaked at 0.15 (wasting most of the headroom),
and eight overlapping gunshots clipped hard. Wiring was verified separately by
spying on the audio object while driving live input, confirming sprinting
produces more footsteps than walking and that a jump yields exactly one landing.

Collision was verified by driving the player into every obstacle type and
asserting the resulting height: walls, crates, pillars and platform edges all
block; stairs produce a clean 0 → 0.3 → 0.6 → 0.9 → 1.2 → 1.5 walk-up; jumping
while stood on the platform, a crate and a 4m crate stack all return to the
starting height; and strafing flush along a wall stays grounded.

There are no automated tests. That's the most obvious gap, and the collision
checks above are the clearest candidate — they're just "put the player here, hold
a key, assert the height", and they'd have caught the wall-climbing bug
immediately. `shared.js` and the offline audio measurement are equally testable.
