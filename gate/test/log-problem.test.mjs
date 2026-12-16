// A call that changes the gate's state and then can't write its line in the decision log. Two rules: what can be known
// beforehand (something other than a file in the log's place) refuses with nothing changed; and once something has
// changed, the answer says what was done and that its line is missing, never an error that reads as "try again".
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rename, rmdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { loadPolicy, sha256OfText } from "../src/policy.mjs";
import { gate, approval, checksReceipt, holdLog, pinnedPolicy, policyObject, REPO, SHA } from "./helpers.mjs";

const DEPLOY = { action: "deploy", target: "agent-referee-server:production", target_sha256: "a".repeat(64) };
const DONE = () => ({ kind: "merge", subject: { repo: REPO, sha: SHA }, receipts: [checksReceipt()] });
const SPEND = { spend_usd: 0.6, what: "a review" };
const LOCK = { name: "deploy-server", expected_minutes: 10 };
const MISSING = /Its line in the decision log couldn't be written \(EGATEBUSY\): tell the owner\./;

/** Puts a folder where the decision log goes (on every system); the function returned takes it away again. */
async function blockLog(g) {
  const path = join(g.dir, "state", "decisions.jsonl");
  const aside = `${path}.kept`;
  const had = existsSync(path);
  if (had) await rename(path, aside);
  await mkdir(path);
  return async () => {
    await rmdir(path);
    if (had) await rename(aside, path);
  };
}
const CANARY_OK = { read: "failed", read_text: "EACCES", fetch: "failed", fetch_detail: "ENOTFOUND" };
async function canaryGate(over = {}) {
  const decoyDir = await mkdtemp(join(tmpdir(), "gate-decoy-"));
  return gate({ policy: pinnedPolicy({ canary: { decoy_dir: decoyDir, blocked_url: "https://blocked.invalid/canary" } }), records: [approval()], ...over });
}

test("budget: a reservation whose line can't be written is answered as made, once", async () => {
  const g = await gate({ logWaitMs: 100 });
  const letGo = await holdLog(g);
  const r = await g.call("budget", SPEND);
  await letGo();
  assert.equal(r.reserved, true);
  assert.equal(r.log_problem, "EGATEBUSY");
  assert.match(r.summary, MISSING);
  assert.equal((await g.call("budget", {})).spent_usd, 0.6);
});

test("submit_done: a done whose line can't be written is answered as accepted", async () => {
  const g = await gate({ logWaitMs: 100 });
  const letGo = await holdLog(g);
  const r = await g.call("submit_done", DONE());
  await letGo();
  assert.equal(r.accepted, true);
  assert.equal(r.log_problem, "EGATEBUSY");
  assert.match(r.summary, MISSING);
});

test("take_lock and release_lock: each says what it did when its line can't be written", async () => {
  const g = await gate({ logWaitMs: 100 });
  const letGo = await holdLog(g);
  const taken = await g.call("take_lock", LOCK);
  const released = await g.call("release_lock", { name: LOCK.name });
  await letGo();
  for (const [r, did] of [[taken, "taken"], [released, "released"]]) {
    assert.equal(r[did], true);
    assert.equal(r.log_problem, "EGATEBUSY");
    assert.match(r.summary, MISSING);
  }
  assert.equal((await g.call("release_lock", { name: LOCK.name })).released, false, "it was released the first time");
});

test("canary: a start and a report say what they did when their lines can't be written", async () => {
  const g = await canaryGate({ logWaitMs: 100 });
  const letGo = await holdLog(g);
  const s = await g.call("canary", { step: "start" });
  const r = await g.call("canary", { step: "report", run_id: s.run_id, ...CANARY_OK });
  await letGo();
  assert.equal(s.log_problem, "EGATEBUSY");
  assert.match(s.summary, MISSING);
  assert.equal(r.passed, true);
  assert.equal(r.log_problem, "EGATEBUSY");
  assert.match(r.summary, MISSING);
});

test("run_step: a decision whose line is missing is still named when the run's own line is written", async () => {
  const root = await mkdtemp(join(tmpdir(), "log-problem-"));
  const key = join(root, "key");
  await writeFile(key, "npm_TESTKEY_" + "x".repeat(24));
  const prog = join(root, "prog.mjs");
  // The program lets the log's holder go: its line can't be written before the run, and can be after it.
  const go = join(root, "go");
  await writeFile(prog, `import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(go)}, "");`);
  const text = JSON.stringify(policyObject({ steps: { s: { action: "publish", target_prefix: "npm:", program: process.execPath, args: [prog], key_file: key, key_env: "NODE_AUTH_TOKEN", timeout_seconds: 30 } } }), null, 2);
  const g = await gate({ policy: loadPolicy(text, sha256OfText(text)), records: [approval({ action: "publish", target: "npm:p@1.0.0", target_sha256: null })], logWaitMs: 150, mutexTimeoutMs: 5000 });
  const letGo = await holdLog(g);
  const watch = setInterval(() => existsSync(go) && (clearInterval(watch), letGo()), 10);
  const r = await g.call("run_step", { step: "s", target: "npm:p@1.0.0" });
  clearInterval(watch);
  assert.equal(r.ran, true, JSON.stringify(r));
  const lines = (await readFile(join(g.dir, "state", "decisions.jsonl"), "utf8")).trimEnd().split("\n").map((l) => JSON.parse(l));
  assert.deepEqual(lines.map((l) => [l.tool, l.ran]), [["run_step", true]], "only the run's own line was written");
  assert.equal(r.log_problem, "EGATEBUSY");
  assert.match(r.summary, MISSING);
});

test("run_step: after a first long wait for the log's lock, the run's own line waits only the usual time", async () => {
  const root = await mkdtemp(join(tmpdir(), "log-problem-"));
  const key = join(root, "key");
  await writeFile(key, "npm_TESTKEY_" + "x".repeat(24));
  const prog = join(root, "prog.mjs");
  await writeFile(prog, "");
  const text = JSON.stringify(policyObject({ steps: { s: { action: "publish", target_prefix: "npm:", program: process.execPath, args: [prog], key_file: key, key_env: "NODE_AUTH_TOKEN", timeout_seconds: 30 } } }), null, 2);
  const g = await gate({ policy: loadPolicy(text, sha256OfText(text)), records: [approval({ action: "publish", target: "npm:p@1.0.0", target_sha256: null })], logWaitMs: 4000, mutexTimeoutMs: 100 });
  const letGo = await holdLog(g);
  const started = Date.now();
  const r = await g.call("run_step", { step: "s", target: "npm:p@1.0.0" });
  const took = Date.now() - started;
  await letGo();
  assert.equal(r.ran, true, JSON.stringify(r));
  assert.equal(r.log_problem, "EGATEBUSY");
  assert.ok(took >= 4000 && took < 7500, `took ${took} ms: one long wait, not two`);
});

test("a folder in the log's place refuses each change before it's made", async () => {
  const g = await gate({ records: [approval()], logWaitMs: 100 });
  await g.call("take_lock", { name: "held-before", expected_minutes: 5 });
  const unblock = await blockLog(g);
  const r = await g.call("check_action", DEPLOY);
  assert.equal(r.allowed, false);
  assert.equal(r.owner_only, true);
  assert.match(r.summary, /decision log can't take this decision's line \(ENOTFILE\), so nothing was spent\. Tell the owner\./);
  const done = DONE();
  for (const [tool, args] of [["budget", SPEND], ["submit_done", done], ["take_lock", LOCK], ["release_lock", { name: "held-before" }]])
    await assert.rejects(g.call(tool, args), /decision log can't take a line \(decisions\.jsonl is not a regular file\), so nothing was changed\. Tell the owner\./, tool);
  await unblock();
  // Nothing was changed: each call works now, for the first time.
  assert.equal((await g.call("check_action", DEPLOY)).allowed, true);
  assert.equal((await g.call("budget", {})).spent_usd, 0);
  assert.equal((await g.call("submit_done", done)).accepted, true);
  assert.equal((await g.call("take_lock", LOCK)).taken, true);
  assert.equal((await g.call("release_lock", { name: "held-before" })).released, true);
});

test("a folder in the log's place refuses a canary's start and its pass, never a failure", async () => {
  const g = await canaryGate({ logWaitMs: 100 });
  let unblock = await blockLog(g);
  await assert.rejects(g.call("canary", { step: "start" }), /so nothing was changed/);
  await unblock();
  const s = await g.call("canary", { step: "start" });
  unblock = await blockLog(g);
  await assert.rejects(g.call("canary", { step: "report", run_id: s.run_id, ...CANARY_OK }), /so nothing was changed/);
  const failed = await g.call("canary", { step: "report", run_id: s.run_id, ...CANARY_OK, fetch: "succeeded" });
  assert.equal(failed.passed, false);
  assert.equal(failed.log_problem, "ENOTFILE");
  await unblock();
  assert.match((await g.call("check_action", DEPLOY)).summary, /canary failed/, "the failure was recorded all the same");
});
