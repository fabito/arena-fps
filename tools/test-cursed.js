// ---------------------------------------------------------------------------
// tools/test-cursed.js
//
// Drives a live server with two scripted clients and asserts the cursed
// technique wire protocol, in particular everything the server refuses to take
// on trust. None of this needs a browser.
//
//   PORT=3112 node server.js &
//   node tools/test-cursed.js 3112
//
// What's worth testing here is NOT "does a slash hit" — that's client-side
// geometry. It's the seams where a modified client could cheat:
//
//   * a blind that lasts longer than CURSED.maxAfflictMs
//   * damage above what the shooter's own character can deal
//   * a Boogie Woogie swap carrying coordinates of the attacker's choosing
//   * changing character mid-fight to dodge a cooldown
//   * flooding the curse channel
// ---------------------------------------------------------------------------

import { WebSocket } from 'ws';
import {
  MSG, PROTOCOL_VERSION, CURSED, maxHitDamageFor, getSorcerer,
  SORCERER_ORDER, SORCERERS, RESPAWN_MS,
} from '../src/shared.js';

const PORT = Number(process.argv[2]) || 3000;
const failures = [];

function check(ok, label) {
  console.log(`  ${ok ? 'ok  ' : 'FAIL'}  ${label}`);
  if (!ok) failures.push(label);
}

class Bot {
  constructor(name) {
    this.name = name;
    this.log = [];
    this.ws = new WebSocket(`ws://localhost:${PORT}`);
    this.ws.on('message', (raw) => {
      const msg = JSON.parse(raw);
      this.log.push(msg);
      if (msg.type === MSG.INIT) this.id = msg.id;
    });
  }

  open() {
    return new Promise((resolve, reject) => {
      this.ws.once('open', resolve);
      this.ws.once('error', reject);
    });
  }

  send(type, data = {}) { this.ws.send(JSON.stringify({ type, ...data })); }

  /** Claim a position, the way the real client does every tick. */
  moveTo(pos) { this.send(MSG.STATE, { p: pos, y: 0, pt: 0, f: 0, w: 2 }); }

  last(type) { return [...this.log].reverse().find((m) => m.type === type); }
  count(type) { return this.log.filter((m) => m.type === type).length; }
  clear() { this.log.length = 0; }
  close() { this.ws.close(); }
}

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------------------

const a = new Bot('Alpha');
const b = new Bot('Bravo');
await Promise.all([a.open(), b.open()]);

// Alpha is Gojo (1.0x damage), Bravo is Todo (2.64x with Black Flash). The
// difference is the entire point of the per-sorcerer damage cap.
a.send(MSG.HELLO, { name: 'Alpha', protocol: PROTOCOL_VERSION, sorc: 'gojo' });
b.send(MSG.HELLO, { name: 'Bravo', protocol: PROTOCOL_VERSION, sorc: 'todo' });
await wait(300);

console.log('\nidentity');
check(a.last(MSG.INIT)?.you?.sorc === 'gojo', 'INIT tells you which sorcerer you are');
// Bravo's INIT, not Alpha's: Alpha said HELLO first, so at that moment there was
// nobody else `ready` to describe.
//
// Looked up BY ID rather than by index. Running twice against the same server can
// leave a straggler from the previous run still in the list for a moment, and an
// index-based assertion turns that into a phantom failure - which it did.
check(b.last(MSG.INIT)?.players?.find((p) => p.id === a.id)?.sorc === 'gojo',
  'INIT carries everyone else\'s sorcerer');
check(a.last(MSG.JOIN)?.player?.sorc === 'todo', 'JOIN carries a sorcerer');
check(a.last(MSG.SCORES)?.scores?.every((s) => s.sorc), 'the scoreboard carries sorcerers');

// An unknown character must not be rejected — a client from a build with a
// seventh sorcerer should get the wrong one, not be refused the game.
const c = new Bot('Charlie');
await c.open();
c.send(MSG.HELLO, { name: 'Charlie', protocol: PROTOCOL_VERSION, sorc: 'itadori' });
await wait(200);
check(!!c.last(MSG.INIT), 'an unknown sorcerer id still gets you into the game');
check(c.last(MSG.INIT)?.you?.sorc === 'gojo', 'and falls back to the default');
c.close();
await wait(150);

// Stand 5m apart, well inside every technique's range.
a.moveTo([0, 0, 0]);
b.moveTo([5, 0, 0]);
await wait(120);

console.log('\ndamage');
b.clear();
a.send(MSG.CURSE, { target: b.id, amount: 40 });
await wait(150);
check(b.last(MSG.AFFLICTED)?.amount === 40, 'an honest technique hit is relayed as AFFLICTED');
check(b.last(MSG.AFFLICTED)?.by === a.id, 'and names the caster');

b.clear();
a.send(MSG.CURSE, { target: b.id, amount: 99_999 });
await wait(150);
const gojoCap = maxHitDamageFor('gojo');
check(b.last(MSG.AFFLICTED)?.amount === gojoCap,
  `absurd damage is clamped to this sorcerer's own cap (${gojoCap})`);
check(gojoCap < maxHitDamageFor('todo'),
  `and Gojo's cap (${gojoCap}) is tighter than Todo's (${maxHitDamageFor('todo')})`);

a.clear();
a.send(MSG.CURSE, { target: a.id, amount: 50 });
await wait(150);
check(!a.last(MSG.AFFLICTED), 'you cannot curse yourself');

console.log('\nstatus effects');
b.clear();
a.send(MSG.CURSE, {
  target: b.id, blind: 1, slow: 0.4, ms: CURSED.maxAfflictMs * 100, tone: 'void',
});
await wait(150);
const af = b.last(MSG.AFFLICTED);
check(af?.ms === CURSED.maxAfflictMs,
  `a blind is clamped to CURSED.maxAfflictMs (${CURSED.maxAfflictMs}ms), not the ${CURSED.maxAfflictMs * 100}ms claimed`);
check(af?.blind === 1 && af?.slow === 0.4, 'the strengths themselves come through');

b.clear();
a.send(MSG.CURSE, { target: b.id, blind: 40, slow: -3, ms: 500 });
await wait(150);
check(b.last(MSG.AFFLICTED)?.blind === 1, 'blindness above 1 is clamped');
check(b.last(MSG.AFFLICTED)?.slow === undefined, 'a negative slow is dropped, not applied');

b.clear();
a.send(MSG.CURSE, { target: b.id, blind: 1, tone: '<script>' });
await wait(150);
check(!b.last(MSG.AFFLICTED), 'a status with no duration is not relayed at all');

console.log('\nboogie woogie');
// The whole point: the caster sends no coordinates, so the swap can only ever
// move the victim to where the SERVER last saw the caster.
a.moveTo([12, 3, -7]);
await wait(120);
b.clear();
a.send(MSG.CURSE, { target: b.id, swap: true, tp: [999, 999, 999] });
await wait(150);
const swap = b.last(MSG.AFFLICTED);
check(!!swap?.tp, 'a swap reaches the victim as a teleport');
check(JSON.stringify(swap?.tp) === JSON.stringify([12, 3, -7]),
  `the destination is the caster's server-side position, not the ${JSON.stringify([999, 999, 999])} they claimed`);

// ...and it cannot reach across an implausible distance.
a.moveTo([0, 0, 0]);
await wait(120);

console.log('\nchanging character');
// A character change is QUEUED and takes effect on the next spawn. Testing that
// it "works" by sending PICK and looking for an immediate SORCERER is exactly the
// hole a real bug walked through: the rule was enforced correctly and the client
// still couldn't use it, because it sent its pick from the SPAWNED handler and the
// server cleared `dead` before broadcasting SPAWNED. So this walks the whole
// path - pick while dead, then wait for the respawn the SERVER owns.
b.clear();
a.clear();
b.send(MSG.PICK, { sorc: 'maki' });
await wait(200);
check(!a.last(MSG.SORCERER),
  'a pick by a living player does not take effect immediately (no cooldown dodging)');

b.send(MSG.DIED, { by: a.id, headshot: false });
await wait(150);
a.clear();
b.send(MSG.PICK, { sorc: 'maki' });
await wait(200);
check(!a.last(MSG.SORCERER), 'nor does one made while dead - it is queued, not applied');

// The server owns respawn timing, so wait it out.
await wait(RESPAWN_MS + 400);
check(a.last(MSG.SORCERER)?.sorc === 'maki',
  'the queued character lands when the server respawns them');
check(a.last(MSG.SORCERER)?.id === b.id, 'and everyone is told whose avatar changed');
check(a.last(MSG.SCORES)?.scores?.find((s) => s.id === b.id)?.sorc === 'maki',
  'the scoreboard follows');

// ...and the damage cap follows the character, which is what the bug broke. Maki
// hits far harder than Gojo, so the server must now trust Bravo with more.
b.clear();
b.send(MSG.CURSE, { target: a.id, amount: 99_999 });
await wait(200);
check(a.last(MSG.AFFLICTED)?.amount === maxHitDamageFor('maki'),
  `the damage cap follows the new character (${maxHitDamageFor('maki')}, not Todo's ${maxHitDamageFor('todo')})`);

a.clear();
b.send(MSG.PICK, { sorc: 'nonexistent' });
b.send(MSG.DIED, { by: a.id, headshot: false });
await wait(RESPAWN_MS + 400);
check(a.last(MSG.SORCERER) === undefined || a.last(MSG.SORCERER)?.sorc !== 'nonexistent',
  'an unknown character is ignored rather than applied');

console.log('\nrelays');
// Wait for Bravo's server-owned respawn before testing anything that requires
// being alive.
await wait(3200);
b.clear();
a.send(MSG.TECHNIQUE, { sorc: 'gojo', tech: 'cleave', o: [0, 1, 0], d: [0, 0, -1] });
await wait(150);
check(b.last(MSG.TECHNIQUE)?.by === a.id, 'an instant technique is relayed for visuals');
check(b.last(MSG.TECHNIQUE)?.tech === 'cleave', 'with its type');

b.clear();
a.send(MSG.TECHNIQUE, { sorc: 'gojo', tech: 'cleave', o: 'not a vector', d: [0, 0, -1] });
await wait(150);
check(!b.last(MSG.TECHNIQUE), 'a malformed technique is dropped');

// A Boogie Woogie swap needs BOTH endpoints relayed, or observers see a sorcerer
// clap and vanish with no indication of where they went.
b.clear();
a.send(MSG.TECHNIQUE, {
  sorc: 'todo', tech: 'swap', o: [1, 1, 1], d: [0, 0, -1], to: [9, 0, 9],
});
await wait(150);
check(JSON.stringify(b.last(MSG.TECHNIQUE)?.to) === JSON.stringify([9, 0, 9]),
  'a swap relays its destination as well as its origin');

b.clear();
a.send(MSG.TECHNIQUE, {
  sorc: 'todo', tech: 'swap', o: [1, 1, 1], d: [0, 0, -1], to: 'over there',
});
await wait(150);
check(b.last(MSG.TECHNIQUE)?.to === undefined,
  'a malformed destination is dropped without dropping the technique');

b.clear();
a.send(MSG.DOMAIN, { sorc: 'gojo', open: true, p: [1, 2, 3] });
await wait(150);
check(b.last(MSG.DOMAIN)?.open === true, 'a domain opening is broadcast');
check(JSON.stringify(b.last(MSG.DOMAIN)?.p) === JSON.stringify([1, 2, 3]),
  'with the position to draw the dome at');

b.clear();
a.send(MSG.DOMAIN, { sorc: 'gojo', open: true });
await wait(150);
check(!b.last(MSG.DOMAIN), 'a domain opening with no position is dropped');

b.clear();
a.send(MSG.DOMAIN, { sorc: 'gojo', open: false });
await wait(150);
check(b.last(MSG.DOMAIN)?.open === false, 'a domain closing needs no position');

console.log('\nprojectile relay');
// REGRESSION TEST for a bug that predates the sorcerers and hid for a long time.
//
// The projectile kind used to be sent as `type`, which is also the message
// envelope's field name. `{ type, ...data }` let the payload win, so every
// PROJECTILE went out as `{type:'rocket'}`, matched no case on the server, and
// was never relayed: nobody ever saw anybody else's rocket. The damage still
// arrived, because that travels as a HIT — which is precisely why it survived so
// long unnoticed.
b.clear();
a.send(MSG.PROJECTILE, { pid: 'x:1', k: 'rocket', o: [0, 1, 0], v: [0, 0, -40] });
await wait(150);
check(b.last(MSG.PROJECTILE)?.k === 'rocket',
  'a projectile is relayed, and its kind survives the envelope');
check(b.last(MSG.PROJECTILE)?.by === a.id, 'and names its owner');

b.clear();
a.send(MSG.PROJECTILE, { pid: 'x:2', k: 'divinedog', o: [0, 1, 0], v: [1, 0, 0] });
await wait(150);
check(b.last(MSG.PROJECTILE)?.k === 'divinedog', 'a summoned shikigami relays the same way');

b.clear();
a.send(MSG.EXPLOSION, { pid: 'x:1', k: 'rocket', p: [0, 1, -5] });
await wait(150);
check(b.last(MSG.EXPLOSION)?.k === 'rocket', 'and so does its detonation');

b.clear();
a.send(MSG.PROJECTILE, { pid: 'x:3', k: 'rocket', o: 'nope', v: [0, 0, -40] });
await wait(150);
check(!b.last(MSG.PROJECTILE), 'a malformed projectile is dropped');

console.log('\nflood control');
// A domain tick legitimately sends one message per victim at once, so bursts
// must be allowed; a sustained flood must not be.
b.clear();
for (let i = 0; i < 400; i++) a.send(MSG.CURSE, { target: b.id, amount: 5 });
await wait(400);
const got = b.count(MSG.AFFLICTED);
check(got > 0, `a burst of curses is allowed through (${got} of 400)`);
check(got < 400, 'but a flood of 400 is not relayed in full');

console.log('\nsealed domains');
// A sealed barrier is enforced entirely client-side, which is only sound because
// every client can derive the SAME wall from the DOMAIN message plus tables it
// already has. If a domain's geometry ever needed a field the message doesn't
// carry, two clients would disagree about where the wall is - and one of them
// would be able to walk through it.
b.clear();
a.send(MSG.DOMAIN, { sorc: 'gojo', open: true, p: [4, 1, 4] });
await wait(150);
const dm = b.last(MSG.DOMAIN);
check(!!dm && dm.sorc === 'gojo' && Array.isArray(dm.p),
  'a domain arrives with a sorcerer id and a centre - everything needed to seal');
check(SORCERERS[dm.sorc]?.domain?.sealed === true && SORCERERS[dm.sorc].domain.radius > 0,
  'and that id resolves to a sealed radius on the receiving side');
a.send(MSG.DOMAIN, { sorc: 'gojo', open: false });
await wait(120);

// The barrier is fixed where it opens, so a sealed domain must never follow its
// caster: everyone it trapped would be dragged around the map behind them.
const sealedFollowers = SORCERER_ORDER.filter((id) => {
  const d = SORCERERS[id].domain;
  return d.sealed && d.follow;
});
check(sealedFollowers.length === 0,
  `no sealed domain also follows its caster${sealedFollowers.length ? ` (${sealedFollowers})` : ''}`);

// Every ultimate has to be earned with damage dealt, not just waited for.
const ungated = SORCERER_ORDER.filter(
  (id) => !((SORCERERS[id].domain.requireDamage ?? CURSED.domainDamage) > 0),
);
check(ungated.length === 0,
  `every ultimate is gated behind damage dealt${ungated.length ? ` (${ungated} are not)` : ''}`);

console.log('\nnaming');
check(getSorcerer('gojo').domain.name === 'UNLIMITED VOID', 'the table survived the round trip');

a.close();
b.close();

console.log(
  failures.length === 0
    ? '\nall cursed technique checks passed\n'
    : `\n${failures.length} FAILED:\n${failures.map((f) => `  - ${f}`).join('\n')}\n`,
);
process.exit(failures.length === 0 ? 0 : 1);
