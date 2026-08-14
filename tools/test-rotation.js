// ---------------------------------------------------------------------------
// tools/test-rotation.js
//
// Drives a live server with two scripted WebSocket clients and asserts the map
// rotation actually works end to end: INIT carries a map, a majority vote
// switches it mid-round, the score limit ends the round, and the intermission
// resolves the ballot into the next map.
//
//   INTERMISSION_SECONDS=3 SCORE_LIMIT=2 PORT=3111 node server.js &
//   node tools/test-rotation.js 3111
// ---------------------------------------------------------------------------

import { WebSocket } from 'ws';
import { MSG, PROTOCOL_VERSION } from '../src/shared.js';

const PORT = Number(process.argv[2]) || 3000;
const failures = [];

function check(ok, label) {
  console.log(`  ${ok ? 'ok  ' : 'FAIL'}  ${label}`);
  if (!ok) failures.push(label);
}

/** A scripted client that records everything the server sent it. */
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

  /** Most recent message of a type, or undefined. */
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

a.send(MSG.HELLO, { name: 'Alpha', protocol: PROTOCOL_VERSION });
b.send(MSG.HELLO, { name: 'Bravo', protocol: PROTOCOL_VERSION });
await wait(300);

console.log('\nINIT');
const init = a.last(MSG.INIT);
check(!!init?.match, 'INIT carries a match state');
check(typeof init?.match?.map === 'string', `active map is "${init?.match?.map}"`);
check(init?.match?.phase === 'live', 'phase is live');
check(init?.match?.candidates?.length === 3, `ballot has ${init?.match?.candidates?.length} candidates`);
check(!init.match.candidates.some((c) => c.id === init.match.map),
  'ballot never offers the map already being played');
// INIT's `needed` is a snapshot of the moment THAT client joined, so for the
// first client it says 1. The server re-broadcasts the threshold whenever
// somebody joins or leaves, which is what clients actually display.
check(typeof init?.match?.needed === 'number', 'INIT carries a vote threshold');
check(a.last(MSG.VOTES)?.needed === 2,
  `a join rebroadcasts the threshold (now ${a.last(MSG.VOTES)?.needed} with two players)`);

const startMap = init.match.map;
const target = init.match.candidates[1].id; // deliberately not the rotation default

console.log('\nvoting');
a.clear(); b.clear();
a.send(MSG.VOTE, { map: target });
await wait(200);
check(a.last(MSG.VOTES)?.tally[target] === 1, 'one vote is tallied and broadcast');
check(a.count(MSG.MAP) === 0, 'one vote out of two does NOT switch the map');

a.send(MSG.VOTE, { map: 'not-a-real-map' });
await wait(150);
check(a.count(MSG.MAP) === 0, 'a vote for a map not on the ballot is ignored');

b.send(MSG.VOTE, { map: target });
await wait(250);
const mapMsg = a.last(MSG.MAP);
check(!!mapMsg, 'a majority switches the map immediately');
check(mapMsg?.match?.map === target, `switched to the voted map (${target}, was ${startMap})`);
check(mapMsg?.players?.length === 2, 'MAP carries a spawn for every player');
const [p1, p2] = mapMsg?.players ?? [];
check(!!p1 && !!p2 && (p1[1] !== p2[1] || p1[3] !== p2[3]),
  'the two players get different spawn points');
check(mapMsg?.match?.tally?.[target] === undefined || mapMsg.match.tally[target] === 0,
  'votes are cleared when the new round starts');
check(!mapMsg.match.candidates.some((c) => c.id === target),
  'the new ballot no longer offers the map now being played');

console.log('\nscore limit (SCORE_LIMIT=2 expected)');
a.clear(); b.clear();
// Bravo dies twice to Alpha. The victim reports its own death; that's the
// client-authoritative model.
b.send(MSG.DIED, { by: a.id, headshot: false });
await wait(120);
b.send(MSG.SPAWNED === undefined ? MSG.RESPAWN : MSG.RESPAWN, {});
// The server owns the respawn timer, so just wait it out.
await wait(3200);
b.send(MSG.DIED, { by: a.id, headshot: true });
await wait(300);

const round = a.last(MSG.ROUND);
check(round?.match?.phase === 'intermission', 'reaching the score limit ends the round');
check(round?.winner?.name === 'Alpha', `winner reported (${round?.winner?.name} with ${round?.winner?.kills})`);

console.log('\nintermission (INTERMISSION_SECONDS=3 expected)');
a.clear(); b.clear();
const ballot = round.match.candidates.map((c) => c.id);
const pick = ballot[2]; // not the rotation default, so a real choice is visible
a.send(MSG.VOTE, { map: pick });
await wait(200);
check(a.count(MSG.MAP) === 0, 'a mid-intermission majority does not skip the timer');

await wait(3500);
const next = a.last(MSG.MAP);
check(!!next, 'the intermission resolves into a new round');
check(next?.match?.map === pick, `the plurality winner was loaded (${next?.match?.map}, wanted ${pick})`);
check(next?.match?.phase === 'live', 'back to live');
const scores = a.last(MSG.SCORES)?.scores ?? [];
check(scores.every((s) => s.kills === 0 && s.deaths === 0), 'scores reset for the new round');

console.log('\ndisconnect');
b.close();
await wait(250);
check(a.last(MSG.VOTES) !== undefined, 'the remaining player gets a fresh threshold when someone leaves');
check(a.last(MSG.VOTES)?.needed === 1, `one player left, so needed dropped to ${a.last(MSG.VOTES)?.needed}`);

a.clear();
const solo = a.last(MSG.MAP)?.match?.map ?? next.match.map;
const soloBallot = (a.last(MSG.ROUND)?.match?.candidates ?? next.match.candidates).map((c) => c.id);
a.send(MSG.VOTE, { map: soloBallot[0] });
await wait(250);
check(a.last(MSG.MAP)?.match?.map === soloBallot[0],
  `alone on the server, one vote switches the map (${solo} -> ${soloBallot[0]})`);

a.close();

console.log(failures.length === 0
  ? '\nall rotation checks passed\n'
  : `\n${failures.length} FAILED:\n${failures.map((f) => `  - ${f}`).join('\n')}\n`);
process.exit(failures.length === 0 ? 0 : 1);
