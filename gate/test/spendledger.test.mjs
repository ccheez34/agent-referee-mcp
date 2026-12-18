// The spend cap's ledger: holds and settles under one lock that every gate shares, both caps, calls in flight, the kill
// switch, a closed door, failing closed, and a record counted again from its calls' log. Two processes appear too, as two
// gates on one folder.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, readFile, readdir, unlink, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { spawn } from "node:child_process";
import { SpendLedger, recordName, logName, doorName, KILL_SWITCH, IN_FLIGHT_MS, heldMicro, dayOf } from "../src/spendledger.mjs";
import { GateState, checkChain } from "../src/state.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const ledgerUrl = pathToFileURL(join(here, "..", "src", "spendledger.mjs")).href;
const folder = () => mkdtemp(join(tmpdir(), "gate-ledger-"));
const T0 = Date.parse("2026-12-18T12:00:00.000Z");
const DAY = "2026-12-18";
const CAPS = { member_micro: 1_000_000, total_micro: 2_000_000, in_flight: 4, in_flight_search: 1 };
/** A clock the test moves. */
function clock(start = T0) {
  let t = start;
  const now = () => t;
  now.set = (v) => (t = v);
  now.add = (ms) => (t += ms);
  return now;
}
const ask = (o) => ({ member: "m1", gate: "g1", model: "claude-haiku-5-5", micro: 100_000, caps: CAPS, ...o });
const readRec = async (dir, day = DAY) => JSON.parse(await readFile(join(dir, recordName(day)), "utf8"));
const readLines = async (dir, day = DAY) => (await readFile(join(dir, logName(day)), "utf8")).split("\n").filter(Boolean).map((l) => JSON.parse(l));
const chainWhole = async (dir, day = DAY) => assert.deepEqual(checkChain(await readFile(join(dir, logName(day)), "utf8")).broken, []);

test("a hold within both caps is taken; a settle spends the real cost and frees the hold", async () => {
  const dir = await folder();
  const L = new SpendLedger(dir, { now: clock() });
  const h = await L.hold(ask({ micro: 300_000 }));
  assert.equal(h.ok, true);
  assert.equal(h.day, DAY);
  assert.match(h.hold_id, /^[0-9a-f]{16}$/);
  assert.deepEqual([h.member_left_micro, h.total_left_micro], [700_000, 1_700_000]);
  let rec = await readRec(dir);
  assert.deepEqual([rec.members.m1.spent_micro, heldMicro(rec.members.m1)], [0, 300_000]);
  const s = await L.settle({ hold_id: h.hold_id, day: h.day, member: "m1", outcome: "settled", cost_micro: 120_000, tokens: { input_tokens: 10, output_tokens: 5 } });
  assert.deepEqual([s.ok, s.spent_micro, s.alarms, s.door_closed, s.log_problem], [true, 120_000, [], false, null]);
  rec = await readRec(dir);
  assert.deepEqual([rec.members.m1.spent_micro, heldMicro(rec.members.m1)], [120_000, 0]);
  const lines = await readLines(dir);
  assert.deepEqual(lines.map((l) => l.ev), ["hold", "settled"]);
  assert.deepEqual([lines[1].hold_micro, lines[1].cost_micro, lines[1].spent_micro], [300_000, 120_000, 120_000]);
  assert.deepEqual(lines[1].tokens, { input_tokens: 10, output_tokens: 5 });
  await chainWhole(dir);
});

test("a hold that would pass the member's cap or the day's total is refused, and nothing is written for it", async () => {
  const dir = await folder();
  const L = new SpendLedger(dir, { now: clock() });
  const caps = { ...CAPS, member_micro: 1_000, total_micro: 1_500 };
  assert.equal((await L.hold(ask({ micro: 600, caps }))).ok, true);
  const over = await L.hold(ask({ micro: 401, caps }));
  assert.deepEqual([over.ok, over.code, over.refused], [false, "member_cap", "not allowed: over today's cap"]);
  assert.equal((await L.hold(ask({ micro: 400, caps }))).ok, true, "a hold that reaches the cap exactly is taken");
  assert.equal((await L.hold(ask({ member: "m2", micro: 500, caps }))).ok, true, "the day's total reached exactly");
  const total = await L.hold(ask({ member: "m3", micro: 1, caps }));
  assert.deepEqual([total.ok, total.code], [false, "total_cap"]);
  assert.deepEqual(Object.keys((await readRec(dir)).members).sort(), ["m1", "m2"]);
  assert.equal((await readLines(dir)).length, 3);
});

test("N callers at once with room for N-1: exactly one is refused, and what is held never passes the cap", async () => {
  const dir = await folder();
  const caps = { ...CAPS, member_micro: 800, in_flight: 10 };
  const rs = await Promise.all(Array.from({ length: 5 }, () => new SpendLedger(dir, { now: clock() }).hold(ask({ micro: 200, caps }))));
  assert.equal(rs.filter((r) => r.ok).length, 4);
  assert.deepEqual(rs.filter((r) => !r.ok).map((r) => r.code), ["member_cap"]);
  assert.equal(heldMicro((await readRec(dir)).members.m1), 800);
  await chainWhole(dir);
});

/** Holds taken at once by a gate in another process; resolves to each hold's code ("ok" for one taken). */
async function holdsInAnotherProcess(dir, n, micro, caps) {
  const code = `import(${JSON.stringify(ledgerUrl)}).then(async ({ SpendLedger }) => {
    const L = new SpendLedger(${JSON.stringify(dir)}, { lockTimeoutMs: 30000 });
    const rs = await Promise.all(Array.from({ length: ${n} }, () => L.hold({ member: "runner", gate: "g2", model: "claude-haiku-5-5", micro: ${micro}, caps: ${JSON.stringify(caps)} })));
    process.stdout.write(JSON.stringify(rs.map((r) => (r.ok ? "ok" : r.code))) + "\\n");
  });`;
  const child = spawn(process.execPath, ["--input-type=module", "-e", code], { stdio: ["ignore", "pipe", "inherit"] });
  let out = "";
  child.stdout.on("data", (d) => (out += d));
  const exit = await new Promise((r) => child.once("exit", r));
  assert.equal(exit, 0);
  return JSON.parse(out);
}

test("two gates in two processes on one ledger: with room for five of six holds, exactly one is refused", async () => {
  const dir = await folder();
  const caps = { ...CAPS, member_micro: 1_000, in_flight: 10 };
  const [a, b] = await Promise.all([holdsInAnotherProcess(dir, 3, 200, caps), holdsInAnotherProcess(dir, 3, 200, caps)]);
  const all = [...a, ...b];
  assert.equal(all.filter((c) => c === "ok").length, 5);
  assert.deepEqual(all.filter((c) => c !== "ok"), ["member_cap"]);
  const day = dayOf(Date.now());
  const rec = await new SpendLedger(dir).look(day);
  assert.equal(heldMicro(rec.members.runner), 1_000);
  await chainWhole(dir, day);
});

test("calls in flight: four at once for a member, one of them searching; after eleven minutes a hold no longer counts in flight, but still counts in full", async () => {
  const dir = await folder();
  const now = clock();
  const L = new SpendLedger(dir, { now });
  assert.equal((await L.hold(ask({ search: true }))).ok, true);
  const second = await L.hold(ask({ search: true }));
  assert.deepEqual([second.ok, second.code], [false, "in_flight_search"]);
  for (let i = 0; i < 3; i++) assert.equal((await L.hold(ask())).ok, true);
  const fifth = await L.hold(ask());
  assert.deepEqual([fifth.ok, fifth.code], [false, "in_flight"]);
  assert.equal((await L.hold(ask({ member: "m2" }))).ok, true, "another member's calls are its own");
  now.add(IN_FLIGHT_MS - 1);
  assert.equal((await L.hold(ask())).code, "in_flight");
  now.add(1);
  assert.equal((await L.hold(ask({ search: true }))).ok, true, "the four are no longer in flight");
  assert.equal(heldMicro((await readRec(dir)).members.m1), 500_000, "but they are all still held");
});

test("the settle: the provider's own error releases the hold; anything else unclean keeps it whole; with an alarm the larger is spent", async () => {
  const dir = await folder();
  const L = new SpendLedger(dir, { now: clock() });
  const [a, b, c] = [await L.hold(ask({ micro: 1_000 })), await L.hold(ask({ micro: 2_000 })), await L.hold(ask({ micro: 3_000 }))];
  const s = (h, o) => L.settle({ hold_id: h.hold_id, day: h.day, member: "m1", ...o });
  assert.equal((await s(a, { outcome: "released" })).spent_micro, 0);
  assert.equal((await s(b, { outcome: "kept" })).spent_micro, 2_000);
  const alarmed = await s(c, { outcome: "settled", cost_micro: 1_500, alarms: ['usage.service_tier is "priority", not "standard"'] });
  assert.deepEqual([alarmed.spent_micro, alarmed.door_closed], [3_000, false]);
  const rec = await readRec(dir);
  assert.deepEqual([rec.members.m1.spent_micro, heldMicro(rec.members.m1)], [5_000, 0]);
  assert.deepEqual((await readLines(dir)).map((l) => l.ev), ["hold", "hold", "hold", "released", "kept", "settled", "alarm"]);
  await chainWhole(dir);
});

test("a settle of a hold that isn't open, or with an outcome or a cost that isn't one, changes nothing", async () => {
  const dir = await folder();
  const L = new SpendLedger(dir, { now: clock() });
  const h = await L.hold(ask({ micro: 1_000 }));
  const s = (o) => L.settle({ hold_id: h.hold_id, day: h.day, member: "m1", ...o });
  assert.equal((await s({ outcome: "settled" })).ok, false, "a settled call needs its cost");
  assert.equal((await s({ outcome: "settled", cost_micro: -1 })).ok, false);
  assert.equal((await s({ outcome: "maybe" })).ok, false);
  assert.equal((await s({ outcome: "kept", member: "m2" })).ok, false, "another member's hold");
  assert.equal((await s({ outcome: "kept", hold_id: "0".repeat(16) })).ok, false, "an id never taken");
  assert.equal((await s({ outcome: "kept", day: "2026-12-17" })).ok, false, "another day");
  assert.equal((await s({ outcome: "kept" })).ok, true);
  assert.equal((await s({ outcome: "kept" })).ok, false, "settled already");
  assert.equal((await readRec(dir)).members.m1.spent_micro, 1_000);
  assert.equal((await readLines(dir)).length, 2);
});

test("a call that costs more than its hold: spent at its real cost, an alarm in the calls' log, the member's door closed; calls in flight still settle; other members go on", async () => {
  const dir = await folder();
  const L = new SpendLedger(dir, { now: clock() });
  const a = await L.hold(ask({ micro: 1_000 }));
  const b = await L.hold(ask({ micro: 1_000 }));
  const s = await L.settle({ hold_id: a.hold_id, day: a.day, member: "m1", outcome: "settled", cost_micro: 1_700 });
  assert.deepEqual([s.spent_micro, s.door_closed, s.log_problem], [1_700, true, null]);
  assert.match(s.alarms.join(" "), /more than its hold/);
  const next = await L.hold(ask());
  assert.deepEqual([next.ok, next.code], [false, "door_closed"]);
  assert.equal((await L.hold(ask({ member: "m2" }))).ok, true);
  assert.equal((await L.settle({ hold_id: b.hold_id, day: b.day, member: "m1", outcome: "settled", cost_micro: 900 })).spent_micro, 900);
  assert.equal((await readLines(dir)).filter((l) => l.ev === "alarm").length, 1);
  assert.equal((await readRec(dir)).members.m1.spent_micro, 2_600);
  await unlink(join(dir, doorName("m1"))); // the owner opens the door again
  assert.equal((await L.hold(ask())).ok, true);
});

test("the kill switch stops every member at every gate, read at each call", async () => {
  const dir = await folder();
  const g1 = new SpendLedger(dir, { now: clock() });
  const g2 = new SpendLedger(dir, { now: clock() });
  assert.equal((await g1.hold(ask())).ok, true);
  await writeFile(join(dir, KILL_SWITCH), "");
  for (const [g, member] of [[g1, "m1"], [g2, "m2"], [g2, "runner"]]) assert.equal((await g.hold(ask({ member }))).code, "kill_switch");
  await unlink(join(dir, KILL_SWITCH));
  assert.equal((await g2.hold(ask({ member: "m2" }))).ok, true);
  await mkdir(join(dir, KILL_SWITCH)); // anything there under that name
  assert.equal((await g1.hold(ask())).code, "kill_switch");
});

test("fail closed: a record that can't be read or doesn't check refuses; a log that can't be written refuses and leaves the record as it was", async () => {
  const dir = await folder();
  const L = new SpendLedger(dir, { now: clock() });
  const first = await L.hold(ask());
  assert.equal(first.ok, true);
  const good = await readFile(join(dir, recordName(DAY)), "utf8");
  await writeFile(join(dir, recordName(DAY)), "{not json");
  assert.equal((await L.hold(ask())).code, "ledger");
  const g = JSON.parse(good);
  const bad = [
    { ...g, format: "x" },
    { ...g, day: "2026-12-17" },
    { ...g, members: { m1: { spent_micro: -5, holds: {} } } },
    { ...g, members: { m1: { spent_micro: "0", holds: {} } } },
    { ...g, members: { m1: { spent_micro: 0, holds: { [first.hold_id]: { micro: 0, at: g.members.m1.holds[first.hold_id].at, search: false } } } } },
    { ...g, members: { "../m1": { spent_micro: 0, holds: {} } } },
    [g],
  ];
  for (const b of bad) {
    await writeFile(join(dir, recordName(DAY)), JSON.stringify(b));
    assert.equal((await L.hold(ask())).code, "ledger", JSON.stringify(b).slice(0, 80));
  }
  await writeFile(join(dir, recordName(DAY)), good);
  // The log's place taken by a folder: the hold is refused, and the record is as it was.
  await rm(join(dir, logName(DAY)));
  await mkdir(join(dir, logName(DAY)));
  const r = await L.hold(ask());
  assert.equal(r.code, "log");
  assert.equal(await readFile(join(dir, recordName(DAY)), "utf8"), good);
  // A settle whose line can't be written: the cost stays in the ledger, and the answer says so.
  const s = await L.settle({ hold_id: first.hold_id, day: DAY, member: "m1", outcome: "settled", cost_micro: 50_000 });
  assert.equal(s.ok, true);
  assert.match(s.log_problem, /its cost stays in the ledger/);
  assert.equal((await readRec(dir)).members.m1.spent_micro, 50_000);
});

test("a missing record is counted again from an unbroken log; a broken log refuses; no record and no log is a new day", async () => {
  const dir = await folder();
  const L = new SpendLedger(dir, { now: clock() });
  const caps = { ...CAPS, member_micro: 1_000 };
  const a = await L.hold(ask({ micro: 400, caps }));
  assert.equal((await L.hold(ask({ micro: 300, caps }))).ok, true);
  await L.settle({ hold_id: a.hold_id, day: DAY, member: "m1", outcome: "settled", cost_micro: 350 });
  await unlink(join(dir, recordName(DAY)));
  assert.equal((await L.hold(ask({ micro: 351, caps }))).code, "member_cap", "350 spent and 300 held: 350 left, counted from the log");
  assert.equal((await L.hold(ask({ micro: 350, caps }))).ok, true);
  assert.equal((await readLines(dir)).filter((l) => l.ev === "recounted").length, 1);
  await chainWhole(dir);
  // A log changed by hand, and the record gone again: refused, and nothing written.
  const text = await readFile(join(dir, logName(DAY)), "utf8");
  await writeFile(join(dir, logName(DAY)), text.replace('"hold_micro":400', '"hold_micro":4'));
  await unlink(join(dir, recordName(DAY)));
  const r = await L.hold(ask({ micro: 1, caps }));
  assert.equal(r.code, "ledger");
  assert.match(r.refused, /broken at line/);
  await assert.rejects(readFile(join(dir, recordName(DAY))), { code: "ENOENT" });
  // Another day, with no record and no log: a new day, with the whole cap.
  const L2 = new SpendLedger(dir, { now: clock(Date.parse("2026-12-19T01:00:00Z")) });
  assert.equal((await L2.hold(ask({ micro: 1_000, caps }))).ok, true);
});

test("a call belongs to the day its hold was taken: in flight across midnight, and settled on that day's record", async () => {
  const dir = await folder();
  const now = clock(Date.parse("2026-12-18T23:59:59.500Z"));
  const L = new SpendLedger(dir, { now });
  const h = await L.hold(ask({ micro: 5_000 }));
  assert.equal(h.day, "2026-12-18");
  now.set(Date.parse("2026-12-19T00:00:02Z"));
  assert.equal((await L.hold(ask({ caps: { ...CAPS, in_flight: 1 } }))).code, "in_flight", "yesterday's young hold is still in flight");
  assert.equal((await L.settle({ hold_id: h.hold_id, day: h.day, member: "m1", outcome: "kept" })).spent_micro, 5_000);
  assert.equal((await readRec(dir, "2026-12-18")).members.m1.spent_micro, 5_000);
  await assert.rejects(readFile(join(dir, recordName("2026-12-19"))), { code: "ENOENT" });
  const full = await L.hold(ask({ micro: CAPS.member_micro }));
  assert.deepEqual([full.ok, full.day], [true, "2026-12-19"]);
});

test("a member's name that can't be a file name, a hold of nothing, or caps not set are refused before anything is written", async () => {
  const dir = await folder();
  const L = new SpendLedger(dir, { now: clock() });
  for (const member of ["../m1", "", "a/b", "m 1", "__proto__", "x".repeat(41)]) assert.equal((await L.hold(ask({ member }))).code, "member", member);
  for (const micro of [0, -1, 1.5, "100", Number.MAX_SAFE_INTEGER + 1]) assert.equal((await L.hold(ask({ micro }))).code, "hold", String(micro));
  assert.equal((await L.hold(ask({ caps: undefined }))).code, "caps");
  assert.equal((await L.hold(ask({ caps: { ...CAPS, in_flight: -1 } }))).code, "caps");
  assert.deepEqual(await readdir(dir), []);
});

test("a ledger whose lock can't be had in time refuses, before anything is written", async () => {
  const dir = await folder();
  const other = new GateState(dir);
  let entered;
  const isIn = new Promise((r) => (entered = r));
  let release;
  const done = new Promise((r) => (release = r));
  const holding = other.withMutex("ledger", async () => {
    entered();
    await done;
  });
  await isIn;
  const L = new SpendLedger(dir, { now: clock(), lockTimeoutMs: 100 });
  const r = await L.hold(ask());
  assert.equal(r.code, "ledger");
  assert.match(r.refused, /busy/);
  release();
  await holding;
  assert.equal((await L.hold(ask())).ok, true);
});

test("the calls' log holds amounts, ids and names only, never a prompt or a reply", async () => {
  const dir = await folder();
  const L = new SpendLedger(dir, { now: clock() });
  const h = await L.hold(ask());
  await L.settle({ hold_id: h.hold_id, day: h.day, member: "m1", outcome: "settled", cost_micro: 1, alarms: ["x"], tokens: { input_tokens: 1, prompt: "secret words", output_tokens: "2" } });
  const allowed = new Set(["at", "ev", "member", "gate", "model", "hold_id", "hold_micro", "search", "cost_micro", "spent_micro", "tokens", "alarms", "door_closed", "lines", "prev"]);
  for (const l of await readLines(dir)) for (const k of Object.keys(l)) assert.ok(allowed.has(k), k);
  const text = await readFile(join(dir, logName(DAY)), "utf8");
  assert.doesNotMatch(text, /secret words/);
  assert.deepEqual((await readLines(dir))[1].tokens, { input_tokens: 1 });
});
