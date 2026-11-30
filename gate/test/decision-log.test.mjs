// The gate's decision log is chained like the timelines (each line's prev = sha256 of the line before), so a removed,
// changed or added line shows. decision_log reads it back a page at a time for the audit export.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile, writeFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { GENESIS, checkChain } from "../src/state.mjs";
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
  assert.deepEqual(r.chain.broken_at, [2]);
});

test("planted: a line edited (allowed false made true) breaks the chain at the next line", async () => {
  const g = await gateWithLines(3);
  const lines = (await readFile(logPath(g), "utf8")).trimEnd().split("\n");
  lines[1] = lines[1].replace('"holder":"3.0"', '"holder":"9.0"');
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
  assert.deepEqual(r.unchained_logs, kept);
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
