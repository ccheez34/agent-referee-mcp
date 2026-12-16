// The gate's decision log is chained like the timelines (each line's prev = sha256 of the line before), so a removed,
// changed or added line shows. decision_log reads it back a page at a time for the audit export.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile, writeFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { GENESIS, checkChain, chainedLines, mayBePreChain, isChainPrev, appendRegular } from "../src/state.mjs";
import { gate } from "./helpers.mjs";

const sha256 = (s) => createHash("sha256").update(s).digest("hex");
const logPath = (g) => join(g.dir, "state", "decisions.jsonl");

async function gateWithLines(n = 4) {
  const g = await gate();
  for (let i = 0; i < n; i++) await g.call("take_lock", { name: `lock-${i}`, expected_minutes: 5 });
  return g;
}

test("each decision line carries the sha256 of the line before; the first carries GENESIS", async () => {
  const g = await gateWithLines(3);
  const lines = (await readFile(logPath(g), "utf8")).trimEnd().split("\n");
  assert.equal(lines.length, 3);
  assert.equal(JSON.parse(lines[0]).prev, GENESIS);
  assert.equal(JSON.parse(lines[1]).prev, sha256(lines[0]));
  assert.equal(JSON.parse(lines[2]).prev, sha256(lines[1]));
  const r = await g.call("decision_log", {});
  assert.deepEqual(r.chain, { whole: true });
  assert.equal(r.lines_total, 3);
  assert.deepEqual(r.lines, lines);
  assert.equal(r.sha256, sha256(await readFile(logPath(g), "utf8")));
});

test("planted: a line removed from the middle breaks the chain there", async () => {
  const g = await gateWithLines(4);
  const lines = (await readFile(logPath(g), "utf8")).trimEnd().split("\n");
  await writeFile(logPath(g), [lines[0], lines[2], lines[3]].join("\n") + "\n");
  const r = await g.call("decision_log", {});
  assert.equal(r.chain.whole, false);
  assert.equal(r.chain.broken_total, 1);
  assert.deepEqual(r.chain.broken_at, [2]);
});

test("planted: a line edited (its holder changed) breaks the chain at the next line", async () => {
  const g = await gateWithLines(3);
  const lines = (await readFile(logPath(g), "utf8")).trimEnd().split("\n");
  const edited = lines[1].replace('"holder":"3.0"', '"holder":"9.0"');
  assert.notEqual(edited, lines[1]);
  lines[1] = edited;
  await writeFile(logPath(g), lines.join("\n") + "\n");
  assert.deepEqual((await g.call("decision_log", {})).chain.broken_at, [3]);
});

test("planted: a line added in the middle breaks the chain", async () => {
  const g = await gateWithLines(3);
  const lines = (await readFile(logPath(g), "utf8")).trimEnd().split("\n");
  lines.splice(1, 0, JSON.stringify({ at: "2026-10-31T17:00:00.000Z", tool: "check_action", allowed: true, prev: sha256(lines[0]) }));
  await writeFile(logPath(g), lines.join("\n") + "\n");
  assert.deepEqual((await g.call("decision_log", {})).chain.broken_at, [3]);
});

test("a log from before the chain is kept aside whole, and a new chain starts at GENESIS", async () => {
  const g = await gate();
  const old = '{"at":"2026-11-01T00:00:00.000Z","tool":"budget"}\n{"at":"2026-11-02T00:00:00.000Z","tool":"take_lock"}\n';
  await writeFile(logPath(g), old);
  await g.call("take_lock", { name: "after", expected_minutes: 5 });
  const kept = (await readdir(join(g.dir, "state"))).filter((n) => n.startsWith("decisions-unchained-"));
  assert.equal(kept.length, 1);
  assert.equal(await readFile(join(g.dir, "state", kept[0]), "utf8"), old);
  const r = await g.call("decision_log", {});
  assert.deepEqual(r.chain, { whole: true });
  assert.equal(r.lines_total, 1);
  assert.equal(JSON.parse(r.lines[0]).prev, GENESIS);
  assert.deepEqual(r.unchained_logs, [{ name: kept[0], sha256: sha256(old), lines: 2 }]);
});

test("decisions logged in parallel still make one whole chain", async () => {
  const g = await gate();
  await Promise.all(Array.from({ length: 12 }, (_, i) => g.call("take_lock", { name: `p-${i}`, expected_minutes: 5 })));
  const r = await g.call("decision_log", {});
  assert.equal(r.lines_total, 12);
  assert.deepEqual(r.chain, { whole: true });
});

test("pages: from_line and max_lines; the pages together are the whole file", async () => {
  const g = await gateWithLines(5);
  const a = await g.call("decision_log", { max_lines: 2 });
  assert.equal(a.next_from_line, 3);
  const b = await g.call("decision_log", { from_line: 3, max_lines: 2 });
  const c = await g.call("decision_log", { from_line: 5, max_lines: 2 });
  assert.equal(c.next_from_line, null);
  const text = [...a.lines, ...b.lines, ...c.lines].join("\n") + "\n";
  assert.equal(sha256(text), a.sha256);
  await assert.rejects(g.call("decision_log", { max_lines: 5000 }));
  await assert.rejects(g.call("decision_log", { path: "../x" }));
});

test("no log yet: empty and whole", async () => {
  const g = await gate();
  const r = await g.call("decision_log", {});
  assert.equal(r.lines_total, 0);
  assert.deepEqual(r.chain, { whole: true });
  assert.equal(checkChain("").broken.length, 0);
});

test("a chained log's cut-off last line (a crash mid-write) stays, gets its newline, and is named as broken", async () => {
  const g = await gateWithLines(3);
  const before = await readFile(logPath(g), "utf8");
  const partial = '{"at":"2026-12-01T00:00:00.000Z","tool":"check_act';
  await writeFile(logPath(g), before + partial);
  await g.call("take_lock", { name: "after", expected_minutes: 5 });
  const after = await readFile(logPath(g), "utf8");
  assert.ok(after.startsWith(before + partial + "\n"));
  const r = await g.call("decision_log", {});
  assert.deepEqual(r.chain.broken_at, [4]);
  assert.equal(JSON.parse(r.lines[4]).prev, sha256(partial));
  assert.deepEqual(r.unchained_logs, []);
});

test("a chained log's odd last line (blank, or JSON with no prev) is never moved aside; it's named as broken", async () => {
  for (const odd of ["", '{"tool":"stray"}']) {
    const g = await gateWithLines(2);
    await writeFile(logPath(g), (await readFile(logPath(g), "utf8")) + odd + "\n");
    await g.call("take_lock", { name: "after", expected_minutes: 5 });
    const r = await g.call("decision_log", {});
    assert.equal(r.lines_total, 4);
    assert.deepEqual(r.chain.broken_at, [3]);
    assert.deepEqual(r.unchained_logs, []);
  }
});

test("two logs from before the chain are both kept aside whole; no kept log is ever replaced", async () => {
  const g = await gate();
  const oldA = '{"tool":"a"}\n', oldB = '{"tool":"b"}\n';
  await writeFile(logPath(g), oldA);
  await g.call("take_lock", { name: "x", expected_minutes: 5 });
  await writeFile(logPath(g), oldB);
  await g.call("take_lock", { name: "y", expected_minutes: 5 });
  const kept = (await g.call("decision_log", {})).unchained_logs;
  assert.equal(kept.length, 2);
  assert.deepEqual(kept.map((k) => k.sha256).sort(), [sha256(oldA), sha256(oldB)].sort());
});

test("gate processes writing at once (4 processes, 10 decisions each) make one whole chain", async () => {
  const g = await gate();
  const dir = join(g.dir, "state");
  const stateUrl = new URL("../src/state.mjs", import.meta.url).href;
  const script = `const { GateState } = await import(${JSON.stringify(stateUrl)}); const s = new GateState(process.argv[1]); for (let i = 0; i < 10; i++) await s.log({ tool: "test", i, pid: process.pid });`;
  await Promise.all(Array.from({ length: 4 }, () => new Promise((resolve, reject) => {
    const c = spawn(process.execPath, ["--input-type=module", "-e", script, dir], { stdio: "inherit" });
    c.on("exit", (code) => (code === 0 ? resolve() : reject(new Error(`exit ${code}`))));
  })));
  const r = await g.call("decision_log", { max_lines: 2000 });
  assert.equal(r.lines_total, 40);
  assert.deepEqual(r.chain, { whole: true });
});

test("planted: keeping a log aside never replaces a file already holding the name it tries", async () => {
  const g = await gate();
  const dir = join(g.dir, "state");
  const taken = "decisions-unchained-taken.jsonl", free = "decisions-unchained-free.jsonl";
  await writeFile(join(dir, taken), "an earlier kept log\n");
  const names = [taken, free];
  g.state.keptName = () => names.shift();
  const old = '{"tool":"old"}\n';
  await writeFile(logPath(g), old);
  await g.call("take_lock", { name: "z", expected_minutes: 5 });
  assert.equal(await readFile(join(dir, taken), "utf8"), "an earlier kept log\n");
  assert.equal(await readFile(join(dir, free), "utf8"), old);
  assert.equal(names.length, 0);
});

// 0.8.1: the chain's first line, and the planted cases after it.
test("planted (GL3): a chained log whose first line lost its prev is chained onto, not moved aside; line 1 is named", async () => {
  const g = await gateWithLines(3);
  const lines = (await readFile(logPath(g), "utf8")).trimEnd().split("\n");
  const first = JSON.parse(lines[0]);
  delete first.prev;
  lines[0] = JSON.stringify(first);
  await writeFile(logPath(g), lines.join("\n") + "\n");
  await g.call("take_lock", { name: "after", expected_minutes: 5 });
  const r = await g.call("decision_log", {});
  assert.equal(r.lines_total, 4, "nothing was moved aside");
  assert.equal(r.chain.whole, false);
  assert.equal(r.chain.broken_at[0], 1);
  assert.deepEqual(r.unchained_logs, []);
  // Build 4's review: no second start record is written when such a log is chained onto, and a broken line is shown in
  // chain, not as an alarm.
  assert.equal(r.chain_starts, 1);
  assert.deepEqual(r.alarms, []);
});

test("the first move-aside of a true pre-chain log raises no alarm, and the anchor names the head", async () => {
  const g = await gate();
  await writeFile(logPath(g), '{"tool":"old-a"}\n{"tool":"old-b"}\n');
  await g.call("take_lock", { name: "x", expected_minutes: 5 });
  await g.call("take_lock", { name: "y", expected_minutes: 5 });
  const r = await g.call("decision_log", {});
  assert.deepEqual(r.alarms, []);
  const text = await readFile(logPath(g), "utf8");
  const last = text.trimEnd().split("\n").at(-1);
  assert.deepEqual(r.anchor, { lines: 2, last_line_sha256: sha256(last), file_sha256: sha256(text), chain_starts: 1 });
  assert.match(r.summary, new RegExp(`record the anchor \\(2 lines, last line sha256 ${sha256(last)}, chain starts 1\\)`));
  assert.doesNotMatch(r.summary, /ALARM/);
});

test("planted: stripping every prev resets the chain, and decision_log calls the second kept log an alarm", async () => {
  const g = await gate();
  await writeFile(logPath(g), '{"tool":"old"}\n');
  await g.call("take_lock", { name: "a", expected_minutes: 5 });
  await g.call("take_lock", { name: "b", expected_minutes: 5 });
  const stripped = (await readFile(logPath(g), "utf8")).trimEnd().split("\n").map((l) => { const e = JSON.parse(l); delete e.prev; return JSON.stringify(e); });
  await writeFile(logPath(g), stripped.join("\n") + "\n");
  await g.call("take_lock", { name: "c", expected_minutes: 5 });
  const r = await g.call("decision_log", {});
  assert.equal(r.unchained_logs.length, 2);
  assert.ok(r.alarms.some((a) => /2 logs were kept aside/.test(a)));
  assert.ok(r.alarms.some((a) => /started 2 times/.test(a)));
  assert.match(r.summary, /^ALARM \(/);
});

test("planted: a kept-aside log that holds chained lines is an alarm", async () => {
  const g = await gateWithLines(2);
  const chained = await readFile(logPath(g), "utf8");
  const name = "decisions-unchained-2026-01-01T00-00-00-000Z-aaaaaaaa.jsonl";
  await writeFile(join(g.dir, "state", name), chained);
  const r = await g.call("decision_log", {});
  assert.ok(r.alarms.some((a) => /^A kept-aside log \(sha256 [0-9a-f]{12}\) holds 2 chained line\(s\)/.test(a)));
  // A kept log is named by its sha256: words in its file name never reach the alarms or the summary (the team's M4).
  assert.ok(!r.alarms.join(" ").includes("aaaaaaaa") && !r.summary.includes(name));
});

// 0.8.1, the team's attack on build 2 (M1: a deleted or emptied log restarted the chain with no alarm; M3: a strange
// kept-log entry made decision_log throw).
test("a fresh gate's chain starts once: one start record, no alarm", async () => {
  const g = await gateWithLines(3);
  const r = await g.call("decision_log", {});
  assert.equal(r.chain_starts, 1);
  assert.deepEqual(r.alarms, []);
});

test("planted (M1): deleting or emptying the live log restarts the chain, and the second start is an alarm", async () => {
  for (const cut of ["delete", "empty"]) {
    const g = await gateWithLines(3);
    if (cut === "delete") await (await import("node:fs/promises")).unlink(logPath(g));
    else await writeFile(logPath(g), "");
    await g.call("take_lock", { name: "after", expected_minutes: 5 });
    const r = await g.call("decision_log", {});
    assert.equal(r.lines_total, 1);
    assert.deepEqual(r.chain, { whole: true });
    assert.equal(r.chain_starts, 2);
    assert.equal(r.anchor.chain_starts, 2);
    assert.ok(r.alarms.some((a) => /started 2 times/.test(a)), cut);
    assert.match(r.summary, /^ALARM \(/);
  }
});

test("planted (M1): stripping every prev on a gate that never had a pre-chain log is an alarm too", async () => {
  const g = await gateWithLines(3);
  const stripped = (await readFile(logPath(g), "utf8")).trimEnd().split("\n").map((l) => { const e = JSON.parse(l); delete e.prev; return JSON.stringify(e); });
  await writeFile(logPath(g), stripped.join("\n") + "\n");
  await g.call("take_lock", { name: "after", expected_minutes: 5 });
  const r = await g.call("decision_log", {});
  assert.equal(r.unchained_logs.length, 1);
  assert.ok(r.alarms.some((a) => /started 2 times/.test(a)));
});

test("a chain begun under 0.8.0 (no start record) gets one at the next decision, so a later restart still shows", async () => {
  const g = await gateWithLines(2);
  const stateDir = join(g.dir, "state");
  for (const n of (await readdir(stateDir)).filter((n) => n.startsWith("genesis-"))) await (await import("node:fs/promises")).unlink(join(stateDir, n));
  await g.call("take_lock", { name: "upgraded", expected_minutes: 5 });
  let r = await g.call("decision_log", {});
  assert.equal(r.chain_starts, 1);
  assert.deepEqual(r.alarms, []);
  const rec = JSON.parse(await readFile(join(stateDir, (await readdir(stateDir)).find((n) => n.startsWith("genesis-"))), "utf8"));
  assert.equal(rec.kind, "backfill");
  assert.equal(rec.chain_started_at, JSON.parse((await readFile(logPath(g), "utf8")).split("\n")[0]).at);
  await (await import("node:fs/promises")).unlink(logPath(g));
  await g.call("take_lock", { name: "after-delete", expected_minutes: 5 });
  r = await g.call("decision_log", {});
  assert.ok(r.alarms.some((a) => /started 2 times/.test(a)));
});

test("planted (M3): a folder or a refused name among the kept logs is an alarm, and decision_log still answers", async () => {
  const g = await gateWithLines(2);
  const { mkdir } = await import("node:fs/promises");
  await mkdir(join(g.dir, "state", "decisions-unchained-x"));
  await writeFile(join(g.dir, "state", "decisions-unchained- note"), '{"tool":"odd"}\n');
  const r = await g.call("decision_log", {});
  assert.equal(r.lines_total, 2);
  assert.ok(r.alarms.some((a) => /^2 entries named like a kept-aside log can't be read/.test(a)));
  assert.equal(r.anchor.lines, 2);
  assert.ok(!r.summary.includes(" note"));
});

test("planted: a live log that can't be read (a folder in its place) is an alarm, not an empty log that reads whole", async () => {
  const g = await gateWithLines(1);
  const { unlink, mkdir } = await import("node:fs/promises");
  await unlink(logPath(g));
  await mkdir(logPath(g));
  const r = await g.call("decision_log", {});
  assert.ok(r.alarms.some((a) => /^The live log can't be read/.test(a)));
  assert.match(r.summary, /^ALARM \(/);
});

// 0.8.1, the team's probe of build 3 (N2: a crash between a start record and the chain's first line leaves a second
// record, and once that alarm is explained, only a count kept outside shows the next reset; N1: a known limit).
test("the anchor carries chain_starts, so a reset after an explained second start still shows against the recorded count", async () => {
  const g = await gateWithLines(2);
  // A crash between a start record and the first line leaves a record of its own: written here by hand.
  await writeFile(join(g.dir, "state", "genesis-2026-01-01T00-00-00-000Z-cccccccc"), JSON.stringify({ chain_started_at: "2026-01-01T00:00:00.000Z", kind: "start" }));
  let r = await g.call("decision_log", {});
  assert.equal(r.anchor.chain_starts, 2);
  assert.ok(r.alarms.some((a) => /started 2 times/.test(a)));
  const recorded = r.anchor;
  await (await import("node:fs/promises")).unlink(logPath(g));
  await g.call("take_lock", { name: "after-reset", expected_minutes: 5 });
  r = await g.call("decision_log", {});
  assert.equal(r.anchor.chain_starts, 3);
  assert.ok(r.anchor.chain_starts > recorded.chain_starts);
  assert.match(r.summary, /chain starts 3\)/);
});

test("planted (0.8.3, the team's N1): a log written again from a first line the gate didn't write is an alarm", async () => {
  const g = await gateWithLines(3);
  const forged = JSON.stringify({ at: new Date(Date.now() + 1000).toISOString(), tool: "take_lock", name: "forged", prev: GENESIS });
  await writeFile(logPath(g), forged + "\n");
  await g.call("take_lock", { name: "after-forge", expected_minutes: 5 });
  const r = await g.call("decision_log", {});
  assert.deepEqual(r.chain, { whole: true });
  assert.equal(r.anchor.chain_starts, 1);
  assert.ok(r.alarms.some((a) => /first line matches no start record/.test(a)));
  assert.match(r.summary, /^ALARM \(1\): The live log's first line matches no start record/);
});

test("the first line the gate wrote matches its start record: no N1 alarm on a fresh chain, after a kept-aside log or a backfill", async () => {
  const g = await gateWithLines(3);
  assert.deepEqual((await g.call("decision_log", {})).alarms, []);
  const g2 = await gate();
  await writeFile(logPath(g2), '{"tool":"old-a"}\n{"tool":"old-b"}\n');
  await g2.call("take_lock", { name: "x", expected_minutes: 5 });
  assert.deepEqual((await g2.call("decision_log", {})).alarms, []);
  const g3 = await gateWithLines(2);
  const stateDir = join(g3.dir, "state");
  const { unlink } = await import("node:fs/promises");
  for (const n of (await readdir(stateDir)).filter((n) => n.startsWith("genesis-"))) await unlink(join(stateDir, n));
  await g3.call("take_lock", { name: "upgraded", expected_minutes: 5 });
  assert.deepEqual((await g3.call("decision_log", {})).alarms, []);
});

test("known limit (the CHANGELOG's Not covered): a forged first line that copies a start record's time reads whole; only the anchor shows it", async () => {
  const g = await gateWithLines(3);
  const before = (await g.call("decision_log", {})).anchor;
  const startAt = JSON.parse((await readFile(logPath(g), "utf8")).split("\n")[0]).at;
  const forged = JSON.stringify({ at: startAt, tool: "take_lock", name: "forged", prev: GENESIS });
  await writeFile(logPath(g), forged + "\n");
  await g.call("take_lock", { name: "after-forge", expected_minutes: 5 });
  const r = await g.call("decision_log", {});
  assert.deepEqual(r.chain, { whole: true });
  assert.deepEqual(r.alarms, []);
  assert.equal(r.anchor.chain_starts, 1);
  // What shows it: the anchor recorded outside the gate before the rewrite no longer matches the log's history.
  assert.equal(before.lines, 3);
  assert.equal(r.anchor.lines, 2);
  assert.notEqual(JSON.parse((await readFile(logPath(g), "utf8")).split("\n")[1]).prev, before.last_line_sha256);
});

// 0.8.1, the review of build 4 (review-3x3 c10108d8fc69dfe34336ed4a): a pre-chain log is kept aside whatever its first
// line looks like, and a chained log with no start record gets one even when its first line is damaged.
test("planted (build 4's review): a pre-chain log whose first line is garbled or not an object is kept aside too", async () => {
  for (const first of ['{"tool":"cut', "[1,2]", "42", '"text"', ""]) {
    const g = await gate();
    await writeFile(logPath(g), first + '\n{"tool":"old-b"}\n');
    await g.call("take_lock", { name: "x", expected_minutes: 5 });
    const r = await g.call("decision_log", {});
    assert.equal(r.unchained_logs.length, 1, first);
    assert.equal(r.lines_total, 1, first);
    assert.deepEqual(r.chain, { whole: true }, first);
    assert.equal(r.chain_starts, 1, first);
    assert.deepEqual(r.alarms, [], first);
  }
});

test("planted (build 4's review): a chain with no start record whose first line is damaged gets one, so a later restart shows", async () => {
  for (const damage of ["garbled", "no prev"]) {
    const g = await gateWithLines(2);
    const stateDir = join(g.dir, "state");
    const { unlink } = await import("node:fs/promises");
    for (const n of (await readdir(stateDir)).filter((n) => n.startsWith("genesis-"))) await unlink(join(stateDir, n));
    const lines = (await readFile(logPath(g), "utf8")).trimEnd().split("\n");
    const head = JSON.parse(lines[0]);
    if (damage === "garbled") lines[0] = '{"tool":"cut';
    else { delete head.prev; lines[0] = JSON.stringify(head); }
    await writeFile(logPath(g), lines.join("\n") + "\n");
    await g.call("take_lock", { name: "upgraded", expected_minutes: 5 });
    let r = await g.call("decision_log", {});
    assert.equal(r.lines_total, 3, damage);
    assert.deepEqual(r.unchained_logs, [], damage);
    assert.equal(r.chain_starts, 1, damage);
    const rec = JSON.parse(await readFile(join(stateDir, (await readdir(stateDir)).find((n) => n.startsWith("genesis-"))), "utf8"));
    assert.equal(rec.kind, "backfill", damage);
    assert.equal(rec.chain_started_at, damage === "garbled" ? null : head.at, damage);
    await unlink(logPath(g));
    await g.call("take_lock", { name: "after-delete", expected_minutes: 5 });
    r = await g.call("decision_log", {});
    assert.ok(r.alarms.some((a) => /started 2 times/.test(a)), damage);
  }
});

// 0.8.3: O1 and O2 from the review of 0.8.1 (a damaged chained log was read whole on each decision; a prev of null
// counted as chained), and N3 from the team's probe of build 3 (a named pipe under a log's name hung decision_log).
test("O2: only a 64-hex prev counts as chained; a log of null prevs is from before the chain and is kept aside", async () => {
  assert.equal(isChainPrev(GENESIS), true);
  for (const p of [null, undefined, "", "0", 0, "A".repeat(64), "0".repeat(63), "g".repeat(64)]) assert.equal(isChainPrev(p), false, String(p));
  assert.equal(chainedLines('{"prev":null}\n{"prev":"x"}\n{"a":1}\n'), 0);
  assert.equal(chainedLines(`{"prev":"${GENESIS}"}\n{"prev":null}\n`), 1);
  const g = await gate();
  await writeFile(logPath(g), '{"tool":"old","prev":null}\n{"tool":"old2","prev":null}\n');
  await g.call("take_lock", { name: "x", expected_minutes: 5 });
  const r = await g.call("decision_log", {});
  assert.equal(r.unchained_logs.length, 1);
  assert.equal(r.lines_total, 1);
  assert.deepEqual(r.alarms, []);
});

test("O1: the whole log is read only when neither its first nor its last line carries a chain prev", () => {
  const chained = JSON.stringify({ tool: "t", prev: GENESIS });
  assert.equal(mayBePreChain('{"tool":"cut', chained), false); // a damaged first line on a chained log: not read whole
  assert.equal(mayBePreChain(chained, '{"tool":"cut'), false);
  assert.equal(mayBePreChain('{"tool":"a"}', '{"tool":"b"}'), true);
  assert.equal(mayBePreChain('{"tool":"a","prev":null}', "garbled"), true);
});

test("O1: a chained log whose first line is damaged is chained onto, line 1 named, and stays live", async () => {
  const g = await gateWithLines(3);
  const lines = (await readFile(logPath(g), "utf8")).trimEnd().split("\n");
  lines[0] = '{"tool":"cut';
  await writeFile(logPath(g), lines.join("\n") + "\n");
  for (let i = 0; i < 3; i++) await g.call("take_lock", { name: `after-${i}`, expected_minutes: 5 });
  const r = await g.call("decision_log", {});
  assert.equal(r.lines_total, 6);
  assert.deepEqual(r.unchained_logs, []);
  assert.deepEqual(r.chain.broken_at, [1, 2]); // line 1 itself, and line 2, whose prev was the old line 1's sha256
  assert.equal(r.chain_starts, 1);
});

test("N3 (Linux and macOS): a named pipe under a kept log's name or a start record's name is an alarm, never a hang", { skip: process.platform === "win32" }, async () => {
  const { execFileSync } = await import("node:child_process");
  const g = await gateWithLines(2);
  const stateDir = join(g.dir, "state");
  execFileSync("mkfifo", [join(stateDir, "decisions-unchained-2026-01-01T00-00-00-000Z-pipe.jsonl")]);
  execFileSync("mkfifo", [join(stateDir, "genesis-2026-01-01T00-00-00-000Z-pipe")]);
  const r = await Promise.race([g.call("decision_log", {}), new Promise((_, no) => setTimeout(() => no(new Error("decision_log hung")), 3000))]);
  assert.ok(r.alarms.some((a) => /kept-aside log can't be read/.test(a)));
  assert.ok(r.alarms.some((a) => /start record\(s\) can't be read/.test(a)));
});

test("N3 (Linux and macOS): a named pipe in the live log's place: decisions fail closed and decision_log says so, without hanging", { skip: process.platform === "win32" }, async () => {
  const { execFileSync } = await import("node:child_process");
  const { unlink } = await import("node:fs/promises");
  const g = await gateWithLines(1);
  await unlink(logPath(g));
  execFileSync("mkfifo", [logPath(g)]);
  const timeout = () => new Promise((_, no) => setTimeout(() => no(new Error("hung")), 3000));
  await assert.rejects(Promise.race([g.call("take_lock", { name: "x", expected_minutes: 5 }), timeout()]), /not a regular file/);
  assert.equal(await g.state.exists("lock-x"), false, "the refused call took no lock");
  const r = await Promise.race([g.call("decision_log", {}), timeout()]);
  assert.ok(r.alarms.some((a) => /^The live log can't be read \(ENOTFILE\)/.test(a)));
});

// 0.8.3 build 4, after the review-3x3 of build 3 (0e3d5d135033): N1 also when the first line has no time or no start
// record exists; a start record of the wrong shape is an alarm; a link in the log's place isn't followed.
test("N1 (build 4): a hand-written first line with no time is an alarm too", async () => {
  const g = await gateWithLines(2);
  await writeFile(logPath(g), JSON.stringify({ tool: "take_lock", name: "forged", prev: GENESIS }) + "\n");
  await g.call("take_lock", { name: "after", expected_minutes: 5 });
  const r = await g.call("decision_log", {});
  assert.deepEqual(r.chain, { whole: true });
  assert.ok(r.alarms.some((a) => /first line matches no start record/.test(a)), JSON.stringify(r.alarms));
});

test("N1 (build 4): a log with lines and no start record is an alarm until the next decision backfills one", async () => {
  const g = await gateWithLines(2);
  const stateDir = join(g.dir, "state");
  const { unlink } = await import("node:fs/promises");
  for (const n of (await readdir(stateDir)).filter((n) => n.startsWith("genesis-"))) await unlink(join(stateDir, n));
  const r = await g.call("decision_log", {});
  assert.equal(r.chain_starts, 0);
  assert.ok(r.alarms.some((a) => /2 line\(s\) but no start record/.test(a)), JSON.stringify(r.alarms));
  assert.deepEqual((await (await gate()).call("decision_log", {})).alarms, [], "an empty new gate has no alarm");
});

test("a start record that isn't the gate's own shape is an alarm (build 4)", async () => {
  for (const body of ["null", "[]", '{"chain_started_at":5}', '{"kind":"start"}', "not json"]) {
    const g = await gateWithLines(1);
    await writeFile(join(g.dir, "state", "genesis-2026-01-01T00-00-00-000Z-zzzzzzzz"), body);
    const r = await g.call("decision_log", {});
    assert.ok(r.alarms.some((a) => /start record\(s\) can't be read/.test(a)), `${body}: ${JSON.stringify(r.alarms)}`);
  }
  const ok = await gateWithLines(1);
  await writeFile(join(ok.dir, "state", "genesis-2026-01-01T00-00-00-000Z-zzzzzzzy"), '{"chain_started_at":null,"kind":"backfill"}');
  assert.ok(!(await ok.call("decision_log", {})).alarms.some((a) => /can't be read/.test(a)), "a backfill record with a null time is the gate's own");
});

test("a symbolic link in the live log's place isn't followed: decisions fail closed, decision_log says so (build 4)", { skip: process.platform === "win32" }, async () => {
  const { unlink, symlink } = await import("node:fs/promises");
  const g = await gateWithLines(1);
  const elsewhere = join(g.dir, "elsewhere.jsonl");
  await writeFile(elsewhere, (await readFile(logPath(g), "utf8")));
  await unlink(logPath(g));
  await symlink(elsewhere, logPath(g));
  await assert.rejects(g.call("take_lock", { name: "x", expected_minutes: 5 }), /not a regular file/);
  assert.equal(await g.state.exists("lock-x"), false, "the refused call took no lock");
  const r = await g.call("decision_log", {});
  assert.ok(r.alarms.some((a) => /^The live log can't be read/.test(a)), JSON.stringify(r.alarms));
  assert.equal((await readFile(elsewhere, "utf8")).trimEnd().split("\n").length, 1, "nothing was written through the link");
});

test("appendRegular (build 5): appends to a regular file or creates one; a pipe or a link fails closed, never hangs", { skip: process.platform === "win32" }, async () => {
  const { execFileSync } = await import("node:child_process");
  const { mkdtemp, symlink } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const dir = await mkdtemp(join(tmpdir(), "append-"));
  await appendRegular(join(dir, "new.jsonl"), "a\n");
  await appendRegular(join(dir, "new.jsonl"), "b\n");
  assert.equal(await readFile(join(dir, "new.jsonl"), "utf8"), "a\nb\n");
  execFileSync("mkfifo", [join(dir, "pipe.jsonl")]);
  const timeout = () => new Promise((_, no) => setTimeout(() => no(new Error("hung")), 3000));
  await assert.rejects(Promise.race([appendRegular(join(dir, "pipe.jsonl"), "x\n"), timeout()]), (e) => e.code === "ENOTFILE" || e.code === "ENXIO");
  await symlink(join(dir, "new.jsonl"), join(dir, "link.jsonl"));
  await assert.rejects(appendRegular(join(dir, "link.jsonl"), "x\n"), (e) => e.code === "ELOOP");
  assert.equal(await readFile(join(dir, "new.jsonl"), "utf8"), "a\nb\n", "nothing written through the link");
});
