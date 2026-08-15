# Arena FPS

A browser multiplayer first-person shooter. Free-for-all deathmatch, WASD +
mouse look, hitscan rifle, respawns, a live scoreboard, and four maps in
rotation with an in-game vote.

Six playable sorcerers from **Jujutsu Kaisen**, each with a passive, a cursed
technique on <kbd>E</kbd>, a domain expansion on <kbd>F</kbd>, and their own
two-weapon loadout.

![the roster](shots/select.png)

![Malevolent Shrine](shots/domain-shrine.png)

![screenshot](shots/screenshot.png)

![sniper scope](shots/weapons-scope.png)

![spire](shots/map-spire.png)

Built with **plain JavaScript modules and no build step**. Three.js is loaded
straight from a CDN via an importmap, so every file in `src/` is the code that
actually runs in the browser — no bundler, no transpiler, no source maps.

## Running it

```bash
npm install     # one dependency: ws
npm start       # or: npm run dev  (restarts on file change)
npm run validate  # sanity-check the map data (no browser needed)
```

Open <http://localhost:3000>. To test multiplayer, open a second tab — or use
the "Network" URL the server prints to play from another machine on the same
wifi.

Press <kbd>V</kbd> in game to vote for the next map. Alone on the server your
vote is a majority, so it switches straight away.

### Hosting it: compose, one service each

`npm start` dies with your ssh session. For a box that should keep serving,
there are two services — the game, and a Cloudflare tunnel in front of it:

```bash
cp .env.example .env      # paste your tunnel token
docker compose up -d      # npm run up
docker compose logs -f    # npm run logs
docker compose down
```

The token comes from the environment, so it lives in `.env` (gitignored) and
never in the image, the compose file or your shell history. Compose picks up
`./.env` automatically; `docker compose --env-file /run/secrets/arena.env up -d`
works too, and there's a commented `secrets:` block in `docker-compose.yml` if
you'd rather use `TUNNEL_TOKEN_FILE` and keep it out of `docker inspect`.

**Point the tunnel's public hostname at `http://arena:3000`** — not
`localhost`. `arena` is the compose service name, resolved by compose's DNS on
the shared network. That's the one thing people get wrong here.

Just the game, no tunnel (LAN play):

```bash
docker compose up -d arena   # npm run up:lan
```

Leave `CLOUDFLARED_TUNNEL_TOKEN` empty for that, but do keep the line in
`.env`: compose interpolates the whole file before it works out which services
you asked for, so naming one service can't dodge a missing variable. An unset
token is a config error that tells you this; an empty one is allowed.

Why split it in two:

- Each side has its own restart loop and its own logs. `docker compose logs
  cloudflared` is just the tunnel, and a flapping connector doesn't take the
  game down with it — players keep playing while it reconnects.
- Upgrading the connector is `docker compose pull cloudflared && docker compose
  up -d cloudflared`, and nobody gets dropped. Pin it with `CLOUDFLARED_TAG`
  if you'd rather not track `latest`.
- Cloudflare's image runs unmodified: no baked-in binary to keep current.
- `depends_on: condition: service_healthy` holds the tunnel back until the game
  answers its healthcheck, so the hostname doesn't 502 on a cold start.
- Publishing the game's port is optional — it's only there for LAN play and
  debugging, since the tunnel reaches the game over the compose network. Set
  `BIND_ADDR=127.0.0.1` and the box exposes nothing at all.
- The connector's metrics are on `127.0.0.1:2000`; `curl -s localhost:2000/ready`
  reports connection status when you're wondering whether it's the tunnel or
  the game.

The game image itself is small and boring: multi-stage build, deps via
`npm ci --omit=dev`, non-root `node` user, a `HEALTHCHECK` using Node's
built-in `fetch` (no curl needed), and tini as PID 1 — Node installs no
`SIGTERM` handler and PID 1 gets no default disposition from the kernel, so
without tini `docker stop` would hang for the full 10s grace period.

Match tuning works the same as locally, via `.env` or `-e`: `MAP`,
`SCORE_LIMIT`, `ROUND_MINUTES`, `INTERMISSION_SECONDS`.

## What's implemented

- **Six sorcerers** — Gojo, Sukuna, Megumi, Nobara, Maki, Todo. A passive, a
  cursed technique (`E`), a domain expansion (`F`) and a restricted loadout each;
  chosen on the deploy menu and swappable at respawn with `1`–`6`
- **Cursed energy** — one meter pays for both buttons, so spamming your technique
  delays your domain. Maki has no cursed energy at all: her meter is momentum,
  and it only fills by fighting
- **Domains** — sure-hit damage through walls, blindness, slows, self-buffs,
  summons, and a map-wide delayed strike; announced to the whole server
- **Movement** — WASD, sprint, jump with coyote time and input buffering,
  gravity, AABB collision, and a small step-up for stairs (no wall climbing)
- **Mouse look** — Pointer Lock with raw (unaccelerated) input where available
- **Seven weapons** — cursed tool (melee), rifle, SMG, shotgun, sniper, rocket
  launcher, grenades. You carry two: your sorcerer's, on slots `1`–`2`, mouse
  wheel to cycle, `Q` for last used
- **Range falloff** — per-weapon damage curves, so a shotgun is lethal up close
  and useless far away
- **Sniper scope** — right-click to zoom (FOV 85→20), 75× tighter spread, slower
  aim and movement while scoped
- **Projectiles** — rockets and bouncing grenades with fused detonation, splash
  damage, knockback, self-damage and rocket jumping
- **Damage model** — headshots via a separate head mesh, shotgun pellets
  aggregated into one damage message per victim
- **Four maps** — ARENA (open), FOUNDRY (close quarters), SPIRE (vertical),
  DUNES (long range); each owns its own geometry, spawns and lighting
- **Rotation + voting** — rounds end on a score or time limit, then everyone
  votes on the next map; a mid-round majority switches immediately (`V`)
- **Netcode** — 20Hz snapshots, remote players interpolated 100ms in the past
- **Match flow** — FFA scoring, kill feed, server-owned 3s respawn timer
- **HUD** — health, ammo, scoreboard, hit markers, damage vignette
- **Sound** — fully synthesised: gunshots, positional enemy fire, footsteps,
  reload, hit confirms, death, kill chime, jump/land, impacts (`M` to mute)

## Architecture

```
index.html      importmap + HUD markup + all CSS
server.js       static file server + WebSocket relay + round/map ownership
src/
  shared.js     constants used by BOTH client and server; re-exports maps/
                and sorcerers/
  sorcerers.js  the six characters as pure data: passives, techniques, domains
  cursed.js     the engine that executes them: meter, cooldowns, domains, VFX
  maps/
    common.js   the authoring vocabulary: box, wallX/Z, stairs, quad, defineMap
    arena.js    \
    foundry.js   |  one module per map: geometry, spawns, lighting theme
    spire.js     |
    dunes.js    /
    index.js    the registry: MAPS, MAP_ORDER, ballots, spawn picking
  world.js      builds a map into meshes + colliders, and rebuilds on change
  input.js      keyboard, mouse, pointer lock
  player.js     your movement, collision, camera
  weapon.js     firing, hitscan raycast, first-person view model
  remote.js     other players + snapshot interpolation
  net.js        the WebSocket, and nothing else
  hud.js        all DOM manipulation
  audio.js      all sound, synthesised at runtime (no audio files)
  main.js       wiring + the frame loop
  assets.js     glTF loader — the swap-in point for real 3D models
tools/
  validate-maps.js       static checks on map data      (npm run validate)
  validate-sorcerers.js  static checks on the roster    (npm run validate)
  test-rotation.js       drives a live server with two scripted clients
  test-cursed.js         ...and asserts what the server refuses to trust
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

### Weapons are a table, not code

`WEAPONS` in `src/shared.js` is the single source of truth. The firing code has
no per-weapon branches — `kind` selects hitscan or projectile, and everything
else is numbers. Adding a seventh weapon means adding a table entry and a shape
in `_buildViewModel`, nothing more.

Several things derive from the table rather than being hardcoded, and this
matters: the server's damage cap (`MAX_HIT_DAMAGE`) and fire-rate limiter
(`MIN_SHOT_INTERVAL_MS`) are both computed from it. The old hardcoded values
(44 damage, 480rpm) would have silently rejected every shotgun blast and every
SMG burst as "cheating".

Measured body damage by range:

| | 3m | 8m | 15m | 25m | 40m |
| --- | --- | --- | --- | --- | --- |
| Rifle | 22 | 22 | 22 | 22 | 21 |
| SMG | 14 | 14 | 14 | 11 | — |
| Shotgun | 108 | 75 | 15 | 3 | 2 |
| Sniper | 90 | 90 | 90 | 90 | 90 |

The sniper has no falloff on purpose — that's what a sniper is for. Its balance
lever is hipfire spread instead. Measured hit rate on a stationary target:

| | 15m | 30m | 50m |
| --- | --- | --- | --- |
| Hipfire | 83% | 25% | 0% |
| Scoped | 100% | 100% | 100% |

### Projectiles, and who owns the truth

Every client simulates every projectile, but only the **owner's** simulation
counts. The owner detonates, computes splash damage, and reports it; everyone
else runs a copy purely so there's something to see and hear, then discards it
when the owner's `EXPLOSION` message arrives.

That keeps projectiles consistent with the rest of the client-authoritative
model. The visible cost is that two players can briefly see a rocket in slightly
different places, which nobody notices at 40m/s.

Two details that are easy to get wrong:

- **Fast movers must substep.** A rocket at 40m/s covers 0.66m per 60fps frame,
  which is wider than a thin wall — a single position update per frame tunnels
  straight through it.
- **Blasts respect line of sight.** Without a raycast from the explosion to each
  target you can kill people through the floor, which feels broken the first
  time it happens to you.

Knockback is sent to victims and applied locally by them, because in a
client-authoritative model you cannot move another client directly.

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
above — on every map, not just this one. Change `jumpVelocity` or `gravity` and
you silently change which geometry is mountable across all four levels, so
re-check them afterwards. `npm run validate` asserts the apex still matches the
value the maps were designed against, so at least it can't drift unnoticed.

Likewise, every stair rise must stay under `stepHeight` — a rise even slightly
over turns a staircase into a wall. That's why `stairs()` generates them and
throws if you ask for a rise it can't walk.

The same reasoning is what makes SPIRE's heights legal: the ziggurat steps 1.5m
per tier (one jump), the 3.0m towers are unreachable without their staircases,
and the bridges are flush with the tower tops so you walk across the seam
instead of catching on it.

## Maps

| | Size | Character | Why it plays differently |
| --- | --- | --- | --- |
| ARENA | 60m | Open ground, one high ground | The baseline fight |
| FOUNDRY | 44m | Nine rooms, three doorways each | Everything is inside 15m, so the shotgun and SMG rule and the sniper is a liability |
| SPIRE | 56m | Ziggurat + towers + bridges | Three standable heights (0 / 3.0 / 4.5); falling is a real cost |
| DUNES | 76m | Wide and sparse, two rock towers | The sniper's lack of range falloff finally matters; the SMG is dead weight |

![foundry](shots/map-foundry.png)

A map is **pure data**: a list of boxes, a list of spawn points, and a lighting
theme. No three.js, no DOM, nothing imported from the game. That is what lets
the server load the same file the client renders — it picks the map, assigns
spawns from it, and could eventually validate movement against the same
geometry the client draws.

```js
// src/maps/yours.js
import { defineMap, box, stairs, wallZ, quad } from './common.js';

export default defineMap({
  id: 'yours', name: 'YOURS', tagline: 'SOMETHING',
  arena: { size: 50, wallHeight: 8, wallThickness: 1 },
  obstacles: [
    box(0, 0, 0, 10, 1.5, 10, 'platform'),   // y is the BOTTOM; w/h/d are full extents
    ...stairs('z', 0, 5, 1, { width: 4 }),   // generated, so no rise can exceed stepHeight
    ...quad(15, 0, 15, 2, 2, 2, 'crate'),    // mirrored into all four quadrants
  ],
  spawnPoints: [[-20, 0, -20], [20, 0, 20], /* ... */],
  theme: { sky: 0x102030, fog: { near: 30, far: 90 } },
});
```

Add it to `MAPS` and `MAP_ORDER` in `src/maps/index.js` and you're done — no
other file needs to know it exists. Then run `npm run validate`.

### Prefer the generators to hand-typed boxes

`stairs()` exists because hand-typed staircases are exactly where one rise
creeps over `PLAYER.stepHeight` and the staircase silently becomes a wall.
`wallX`/`wallZ` take a span rather than a centre and a width, because a wall
with doorways is naturally described as the segments you keep. `quad()` mirrors
into four quadrants, which is most of what symmetric map building is.

### Themes belong to maps

Sky, fog distances, floor colour, both lights, tone mapping exposure and
per-kind material overrides all live in the map's `theme`. Two maps that look
identical are two maps nobody can tell apart, and fog range is a *gameplay*
lever: FOUNDRY pulls it in to 22-62m so you cannot see across the level, DUNES
pushes it out to 70-190m because a map about sightlines cannot have its
sightlines hidden.

### Rebuilding the world without re-wiring the game

`world.js` is a `World` that can `load()` a different map at runtime. The one
rule it has to obey: **`scene`, `colliders` and `hitMeshes` keep their object
identity across a load.** `player.js`, `weapon.js` and `projectiles.js` all
capture those references when they're constructed, so `load()` empties and
refills the arrays in place. Return fresh arrays instead and every subsystem
keeps colliding against a level nobody is playing — the player walking through
walls while bullets stop in mid-air.

Two things must also be cleaned up on a map change, both easy to forget:

- **Bullet decals and tracers** (`weapon.clearWorldEffects()`), which are
  positioned in world space against geometry that no longer exists — without
  this you get bullet holes hanging in the air over the new level.
- **Geometries and materials** (`World._teardown()`). They hold WebGL buffers
  and are *not* garbage collected; you have to `dispose()` them by hand. Cycling
  all four maps and returning to ARENA gets you back to exactly the same
  geometry count, which is how you know this works.

## Rounds, rotation and voting

The server owns the active map, the clock and the ballot. It has to: everyone
must be standing on the same geometry at the same moment, and a client that
chose its own map would be shooting at people who aren't where it thinks.

A round ends when someone reaches the score limit or the clock runs out. Then a
15s intermission opens a three-map ballot; the plurality wins and ties fall
through to rotation order, so a server where nobody votes still cycles. Mid
round, `V` opens the same ballot as a **rock the vote**: a majority of everyone
connected switches map immediately. Alone on a server that majority is one, which
is exactly what you want while testing.

![the ballot](shots/map-vote.png)

Tuning is per-server, no code edit needed:

```bash
MAP=spire SCORE_LIMIT=15 ROUND_MINUTES=5 npm start
INTERMISSION_SECONDS=3 npm start   # mostly for exercising rotation quickly
```

Three details worth keeping if you touch this:

**The match state travels as one blob.** `matchState()` sends phase, map, clock,
ballot and tally together, so a client can never end up with a new map and a
stale ballot.

**`endsIn` is a duration, not a timestamp.** Durations need no clock
synchronisation between machines; the client adds it to its own
`performance.now()`. Send an absolute time and every countdown is wrong by the
clock skew between the two computers.

**Pending respawn timers capture the round they belong to.** A player who died
200ms before a map change has a 3s `setTimeout` in flight. Without the
`roundSerial` check it fires on the new map and drags them back to the *old*
map's spawn point.

The clock also freezes while nobody is connected, so an idle server doesn't
churn through the rotation with no one watching.

![intermission](shots/map-intermission.png)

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

1. Raycast server-side against the active map's `obstacles` to verify line of
   sight (the server already imports the same map data the client renders)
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

- Per-map weapon sets — DUNES wants the sniper, FOUNDRY wants it gone. The
  weapons table and the maps are both data; nothing stands in the way
- Map-specific spawn logic for team modes (the ballot and rotation already work)
- Weapon pickups on the map instead of spawning with everything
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

There are two scripts. Neither needs a browser:

```bash
npm run validate                     # static checks on all map data

INTERMISSION_SECONDS=3 SCORE_LIMIT=2 PORT=3111 node server.js &
node tools/test-rotation.js 3111     # two scripted clients drive a live server
```

`validate-maps.js` exists because map data is the one part of this codebase that
is trivially testable outside a browser — it's pure JS with no three.js in it. It
checks that no spawn point is inside geometry (you'd spawn stuck, and shooting
your way out is not an option), that nothing pokes outside the boundary walls,
that every platform is reachable, that no surface has less than 1.8m of headroom,
and that the constants `maps/common.js` duplicates to stay import-cycle-free
still match `shared.js`.

**The headroom check found a real bug.** SPIRE's tower staircases originally ran
directly under its bridges, so your head hit the slab at the fourth step and the
towers — and therefore the whole 3.0m ring — were unreachable. Every box was
individually fine; the bug was the 0.9m gap between two of them. It's checked by
sampling the surface rather than comparing box overlaps, because a staircase is a
run of 0.6m-deep boxes: no single step overlaps the slab above it by enough to
look significant, while the run as a whole is completely blocked. Ask "can you
stand at this point", not "do these two boxes overlap a lot".

`test-rotation.js` asserts the round flow against a real server: INIT carries a
map, a ballot never offers the map already being played, one vote out of two does
nothing, a vote for a map not on the ballot is ignored, a majority switches
immediately, everyone gets a distinct spawn, the score limit ends the round and
names a winner, the intermission resolves the plurality, scores reset, and a
disconnect lowers the threshold enough to pass a vote that was one short.

Verified via the Chrome DevTools Protocol against a live server: module loading,
25 colliders built, WebSocket handshake, 20-snapshot interpolation buffers,
remote avatar rendering and nameplates, hitscan damage (22 body / 44 head),
walls blocking shots, server-side rejection of self-damage and unknown targets,
and the full damage → death → score → respawn cycle between two clients.

Map switching was verified the same way. Cycling FOUNDRY → SPIRE → DUNES → ARENA
→ FOUNDRY keeps `scene`, `colliders` and `hitMeshes` identical objects on every
load, builds the right collider count each time (obstacles + 4 boundary walls),
clears in-flight projectiles and stale decals, and returns to *exactly* the boot
geometry count when it comes back to ARENA — which is the only real proof the
disposal isn't leaking VRAM. The new geometry was then walked: FOUNDRY's centre
stairs reach 1.5, its catwalks take one jump, SPIRE's tower stairs reach 3.0 and
continue flush onto a bridge, its ziggurat jumps 1.5 → 3.0 → 4.5, DUNES' mesa
walks to 1.5 and jumps to 3.0 — while 3m towers and 2.5m boulders correctly
refuse to be climbed from the ground. Every spawn on every map can be walked out
of in at least one direction (worst case 5.3m of clearance in 0.8s).

The vote UI was driven with synthetic keyboard events rather than by poking
state, so the real handlers ran: `V` opens the ballot, `1`-`3` cast, the tally and
threshold arrive from the server, a second player agreeing flips the map for
both, and the intermission announces the winner and resets the scoreboard.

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

Weapons were verified against a stationary bot: per-weapon damage, pellet counts,
the full range-falloff matrix above, headshot multipliers, scoped versus hipfire
hit rates, semi-auto firing exactly once per click while full-auto matches its
RPM, rocket flight speed and detonation, grenade arc/bounce/fuse timing (2427ms
against a 2400ms fuse), splash damage with knockback, rocket jumping (46
self-damage, 8.5m/s launch), and line-of-sight blocking through walls.

The remaining gap is the collision and weapon work above, which is still driven
by hand through devtools rather than by a script. It's the clearest candidate to
automate next — it's just "put the player here, hold a key, assert the height",
and it would have caught the wall-climbing bug immediately. The offline audio
measurement is equally testable. The two scripts that do exist are the pattern to
follow: one that needs nothing but `node`, one that talks to a real server.
