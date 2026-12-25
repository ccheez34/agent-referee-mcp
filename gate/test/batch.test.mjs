// active_batch (0.8.4): the owner activates a rules batch for a seat by approving a rule_change for
// "rules-batch:<version>" with the manifest's sha256; the gate records it when the approval is spent, and a read-only
// tool says which batch is active. A lower version, or the same version with other bytes, is refused and spends nothing.
import { test } from "node:test";
import assert from "node:assert/strict";
import { gate, approval, forger } from "./helpers.mjs";
import { createHash } from "node:crypto";
import { canonBatch, compareBatch } from "../src/tools.mjs";
import { lockFileName } from "../src/state.mjs";

const H1 = "1".repeat(64);
const H2 = "2".repeat(64);
const batchApproval = (version, sha, over = {}) => approval({ action: "rule_change", target: `rules-batch:${version}`, target_sha256: sha, ...over });
const activate = (g, version, sha) => g.call("check_action", { action: "rule_change", target: `rules-batch:${version}`, target_sha256: sha });
const usesOf = async (g, a) => (await g.state.list(`use-${a.payload.nonce}-`)).length;

test("before any batch, active_batch says none", async () => {
  const g = await gate();
  const r = await g.call("active_batch", {});
  assert.equal(r.state, "readable");
  assert.equal(r.active, null);
  assert.match(r.summary, /No rules batch/);
});

test("spending a rule_change approval for rules-batch:<version> activates it, and active_batch says so", async () => {
  const a = batchApproval("4", H1);
  const g = await gate({ records: [a] });
  const r = await activate(g, "4", H1);
  assert.equal(r.allowed, true, JSON.stringify(r));
  assert.equal(r.active_batch.version, "4");
  assert.match(r.summary, /Rules batch 4 is now active for 3.0/);
  const b = await g.call("active_batch", {});
  assert.equal(b.active.version, "4");
  assert.equal(b.active.sha256, H1);
  assert.equal(b.active.target, "rules-batch:4");
  assert.equal(b.active.approval_nonce, a.payload.nonce);
  assert.equal(b.active.member, "3.0");
  assert.equal(b.active.policy_version, "test-1");
  const log = (await g.call("decision_log", {})).lines.map((l) => JSON.parse(l));
  assert.ok(log.some((l) => l.active_batch === "4" && l.allowed === true));
});

test("a dry run activates nothing", async () => {
  const g = await gate({ records: [batchApproval("4", H1)] });
  const r = await g.call("check_action", { action: "rule_change", target: "rules-batch:4", target_sha256: H1, dry_run: true });
  assert.equal(r.allowed, true);
  assert.equal((await g.call("active_batch", {})).active, null);
});

test("a lower version is refused before its approval is looked at, so it spends nothing", async () => {
  const older = batchApproval("4", H2);
  const g = await gate({ records: [batchApproval("5", H1), older] });
  assert.equal((await activate(g, "5", H1)).allowed, true);
  const r = await activate(g, "4", H2);
  assert.equal(r.allowed, false);
  assert.match(r.summary, /older than the active batch 5/);
  assert.equal(await usesOf(g, older), 0, "the older batch's approval is still unused");
  assert.equal((await g.call("active_batch", {})).active.version, "5");
});

test("the same version with other bytes is refused; the same bytes again are allowed and change nothing", async () => {
  const other = batchApproval("5", H2);
  const again = batchApproval("5", H1);
  const g = await gate({ records: [batchApproval("5", H1), other, again] });
  assert.equal((await activate(g, "5", H1)).allowed, true);
  const r = await activate(g, "5", H2);
  assert.equal(r.allowed, false);
  assert.match(r.summary, /already active for 3.0 with other bytes/);
  assert.equal(await usesOf(g, other), 0);
  const same = await activate(g, "5", H1);
  assert.equal(same.allowed, true, JSON.stringify(same));
  const b = await g.call("active_batch", {});
  assert.equal(b.active.version, "5");
  assert.equal(b.active.sha256, H1);
});

test("a newer version replaces the active one", async () => {
  const g = await gate({ records: [batchApproval("9", H1), batchApproval("10", H2)] });
  assert.equal((await activate(g, "9", H1)).allowed, true);
  assert.equal((await activate(g, "10", H2)).allowed, true);
  const b = await g.call("active_batch", {});
  assert.equal(b.active.version, "10");
  assert.equal(b.active.sha256, H2);
});

test("a batch target without a whole-number version, or without a sha256, is refused and spends nothing", async () => {
  const bad = batchApproval("latest", H1);
  const noSha = approval({ action: "rule_change", target: "rules-batch:6", target_sha256: null });
  const g = await gate({ records: [bad, noSha] });
  for (const target of ["rules-batch:latest", "rules-batch:", "rules-batch:4-rc1", "rules-batch:v", "rules-batch:v4", "rules-batch:04", "rules-batch:4.0", "rules-batch:0", "rules-batch:1234567", "rules-batch:1.2.3.4.5", "rules-batch:0.4"]) {
    const r = await g.call("check_action", { action: "rule_change", target, target_sha256: H1 });
    assert.equal(r.allowed, false, target);
    assert.match(r.summary, /version as a whole number/, target);
  }
  const r = await g.call("check_action", { action: "rule_change", target: "rules-batch:6" });
  assert.equal(r.allowed, false);
  assert.match(r.summary, /needs the sha256 of its manifest/);
  assert.equal(await usesOf(g, bad), 0);
  assert.equal(await usesOf(g, noSha), 0);
  assert.equal((await g.call("active_batch", {})).active, null);
});

test("another rule_change target is unaffected and records no batch", async () => {
  const g = await gate({ records: [approval({ action: "rule_change", target: "RULES.md", target_sha256: H1 })] });
  const r = await g.call("check_action", { action: "rule_change", target: "RULES.md", target_sha256: H1 });
  assert.equal(r.allowed, true);
  assert.equal(r.active_batch, undefined);
  assert.equal((await g.call("active_batch", {})).active, null);
});

test("each seat has its own active batch, from its own approval", async () => {
  const g3 = await gate({ records: [batchApproval("4", H1)] });
  assert.equal((await activate(g3, "4", H1)).allowed, true);
  const g5 = await gate({ member: "5.0", dir: g3.dir, approvalsFile: g3.file });
  assert.equal((await g5.call("active_batch", {})).active, null, "3.0's approval activates nothing for 5.0");
  const r = await activate(g5, "4", H1);
  assert.equal(r.allowed, false, "3.0's approval doesn't fit 5.0");
  assert.equal((await g3.call("active_batch", {})).active.version, "4");
});

test("when the gate can't read its own records, active_batch says unreadable and a batch is refused", async () => {
  const a = batchApproval("4", H1);
  const g = await gate({ records: [a] });
  g.state.list = async () => {
    throw Object.assign(new Error("denied"), { code: "EACCES" });
  };
  const b = await g.call("active_batch", {});
  assert.equal(b.state, "unreadable");
  assert.equal(b.active, null);
  assert.match(b.summary, /Stop/);
  const r = await activate(g, "4", H1);
  assert.equal(r.allowed, false);
  assert.match(r.summary, /can't read its own records/);
});

test("versions: whole numbers in one spelling, compared as numbers", () => {
  assert.equal(compareBatch("10", "9"), 1);
  assert.equal(compareBatch("7", "70"), -1);
  assert.equal(compareBatch("8", "8"), 0);
  assert.equal(canonBatch("7"), "7");
});

test("two activations of one version with different bytes at once: one wins, the other is refused and spends nothing", async () => {
  const a1 = batchApproval("7", H1);
  const a2 = batchApproval("7", H2);
  const g = await gate({ records: [a1, a2] });
  const [r1, r2] = await Promise.all([activate(g, "7", H1), activate(g, "7", H2)]);
  const won = [r1, r2].filter((r) => r.allowed);
  assert.equal(won.length, 1, JSON.stringify([r1.summary, r2.summary]));
  assert.equal(won[0].batch_activated, true);
  const lost = r1.allowed ? r2 : r1;
  assert.match(lost.summary, /already active for 3.0 with other bytes/);
  assert.equal((await usesOf(g, a1)) + (await usesOf(g, a2)), 1, "only the winner's approval was spent");
  const b = await g.call("active_batch", {});
  assert.equal(b.active.sha256, won[0].active_batch.sha256);
});

test("a lower and a higher version at once: the higher one is active at the end, whichever ran first", async () => {
  const g = await gate({ records: [batchApproval("8", H1), batchApproval("9", H2)] });
  const [r8, r9] = await Promise.all([activate(g, "8", H1), activate(g, "9", H2)]);
  assert.equal(r9.allowed, true);
  assert.equal(r9.batch_activated, true);
  if (r8.allowed) assert.equal(r8.batch_activated, true, "8 ran first, and was active until 9");
  else assert.match(r8.summary, /older than the active batch 9/);
  assert.equal((await g.call("active_batch", {})).active.version, "9");
});

test("a busy batch lock is a plain refusal that spends nothing", async () => {
  const a = batchApproval("4", H1);
  const g = await gate({ records: [a], mutexTimeoutMs: 100 });
  // Another holder of this seat's batch lock, alive (this process) and refreshed just now.
  const lock = lockFileName(`batchlock-${createHash("sha256").update("3.0", "utf8").digest("hex").slice(0, 12)}`);
  assert.equal(await g.state.createOnce(lock, { token: "someone else", pid: process.pid, at: Date.now() }), true);
  const r = await activate(g, "4", H1);
  assert.equal(r.allowed, false);
  assert.match(r.summary, /being activated for this seat right now/);
  assert.equal(await usesOf(g, a), 0);
  await g.state.remove(lock);
  assert.equal((await activate(g, "4", H1)).allowed, true);
});

test("every line of a dry run says dry_run, a refusal's too; a real try's never does", async () => {
  const lines = async (g) => (await g.call("decision_log", {})).lines.map((l) => JSON.parse(l)).map((l) => [l.allowed, Array.isArray(l.why) ? "reasons" : l.why ?? null, l.dry_run ?? null]);
  const both = async (g, args) => { for (const dry_run of [true, false]) await g.call("check_action", { ...args, dry_run }); return lines(g); };
  const DEPLOY = { action: "deploy", target: "x:1" }, BATCH = { action: "rule_change", target: "rules-batch:4", target_sha256: H1 };
  assert.deepEqual(await both(await gate(), DEPLOY), [[false, "reasons", true], [false, "reasons", null]], "no approval");
  assert.deepEqual(await both(await gate(), { action: "merge", target: "x:1" }), [[true, "open", true], [true, "open", null]], "an open action");
  assert.deepEqual(await both(await gate({ approvalsUrl: "https://approvals.example/r", fetchImpl: async () => new Response("", { status: 503 }) }), DEPLOY), [[false, "approvals unreachable", true], [false, "approvals unreachable", null]], "no approvals page");
  assert.deepEqual(await both(await gate(), { action: BATCH.action, target: BATCH.target }).then((l) => l.map((x) => [x[0], x[2]])), [[false, true], [false, null]], "a batch without its sha256");
  const g = await gate({ records: [batchApproval("4", H1)], mutexTimeoutMs: 100 });
  const lock = lockFileName(`batchlock-${createHash("sha256").update("3.0", "utf8").digest("hex").slice(0, 12)}`);
  assert.equal(await g.state.createOnce(lock, { token: "someone else", pid: process.pid, at: Date.now() }), true);
  assert.deepEqual(await both(g, BATCH), [[false, "batch busy", true], [false, "batch busy", null]], "a busy batch lock");
});

// ---------- a record must carry the owner's signed approval ----------
const recordName = (member, version) => `batch-${createHash("sha256").update(member, "utf8").digest("hex").slice(0, 12)}-${version}`;

test("a record planted in the gate's folder never becomes the anchor: active_batch says unreadable and a real batch is refused, not ruled older", async () => {
  const real = batchApproval("8", H1);
  const g = await gate({ records: [real] });
  const planted = { member: "3.0", version: "999", target: "rules-batch:999", sha256: H2, approval_nonce: "f".repeat(32), approval_key: "x", activated_at: "2026-12-14T00:00:00.000Z", policy_version: "test-1" };
  assert.equal(await g.state.createOnce(recordName("3.0", "999"), planted), true);
  const b = await g.call("active_batch", {});
  assert.equal(b.state, "unreadable");
  assert.equal(b.active, null);
  const r = await activate(g, "8", H1);
  assert.equal(r.allowed, false);
  assert.match(r.summary, /can't read its own records/);
  assert.doesNotMatch(r.summary, /older than/);
  assert.equal(await usesOf(g, real), 0);
});

test("a record whose signed approval is for another version or other bytes, or signed by a key outside the policy, is refused the same way", async () => {
  const g = await gate({ records: [batchApproval("4", H1)] });
  assert.equal((await activate(g, "4", H1)).allowed, true);
  const good = await g.state.read(recordName("3.0", "4"));
  assert.ok(good.approval?.signature, "the record keeps the signed approval");
  // the same signed approval, claimed for a higher version
  await g.state.createOnce(recordName("3.0", "5"), { ...good, version: "5", target: "rules-batch:5" });
  assert.equal((await g.call("active_batch", {})).state, "unreadable");
  await g.state.remove(recordName("3.0", "5"));
  // other bytes in the real version's own record
  await g.state.remove(recordName("3.0", "4"));
  await g.state.createOnce(recordName("3.0", "4"), { ...good, sha256: H2 });
  assert.equal((await g.call("active_batch", {})).state, "unreadable");
  await g.state.remove(recordName("3.0", "4"));
  await g.state.createOnce(recordName("3.0", "4"), good);
  // an approval signed by a key the policy doesn't list
  const forged = approval({ action: "rule_change", target: "rules-batch:6", target_sha256: H2 }, forger);
  await g.state.createOnce(recordName("3.0", "6"), { member: "3.0", version: "6", target: "rules-batch:6", sha256: H2, approval_nonce: forged.payload.nonce, approval: forged });
  assert.equal((await g.call("active_batch", {})).state, "unreadable");
  await g.state.remove(recordName("3.0", "6"));
  // with the planted ones gone, the real record reads again
  const back = await g.call("active_batch", {});
  assert.equal(back.state, "readable");
  assert.equal(back.active.version, "4");
});

test("a version more than 10 above the active one is refused before its approval is looked at; 10 above is allowed", async () => {
  const far = batchApproval("18", H2);
  const g = await gate({ records: [batchApproval("7", H1), far, batchApproval("17", H2)] });
  assert.equal((await activate(g, "7", H1)).allowed, true);
  const r = await activate(g, "18", H2);
  assert.equal(r.allowed, false);
  assert.match(r.summary, /more than 10 above the active batch 7/);
  assert.equal(await usesOf(g, far), 0);
  assert.equal((await activate(g, "17", H2)).allowed, true);
  assert.equal((await g.call("active_batch", {})).active.version, "17");
});

test("with none active, a first batch above 1000 is refused; 1000 is allowed", async () => {
  const g = await gate({ records: [batchApproval("1001", H1), batchApproval("1000", H1)] });
  const r = await activate(g, "1001", H1);
  assert.equal(r.allowed, false);
  assert.match(r.summary, /above 1000, the highest a first batch may be/);
  assert.equal((await activate(g, "1000", H1)).allowed, true);
});

// ---------- after the review-5s of Dec 15 ----------

test("a planted record carrying a genuine but unspent approval is refused: a record needs the spend's use record", async () => {
  const unspent = batchApproval("9", H2);
  const g = await gate({ records: [unspent] });
  const p = unspent.payload;
  await g.state.createOnce(recordName("3.0", "9"), { member: "3.0", version: "9", target: p.target, sha256: p.target_sha256, approval_nonce: p.nonce, approval: unspent });
  const b = await g.call("active_batch", {});
  assert.equal(b.state, "unreadable");
  assert.match(b.summary, /can't read its own records/);
});

test("answers never carry the signed approval document, and the key shown is the one that verified it", async () => {
  const a = batchApproval("4", H1);
  const g = await gate({ records: [a] });
  const r = await activate(g, "4", H1);
  assert.equal(r.allowed, true);
  assert.equal(r.active_batch.approval, undefined);
  const b = await g.call("active_batch", {});
  assert.equal(b.active.approval, undefined);
  assert.equal(b.active.approval_key, r.approval_key);
});

test("when the record can't be written or read back after the spend, the answer says so instead of failing the call", async () => {
  const a = batchApproval("4", H1);
  const g = await gate({ records: [a] });
  const list = g.state.list.bind(g.state);
  let batchLists = 0;
  g.state.list = async (prefix) => {
    if (prefix.startsWith("batch-") && ++batchLists === 2) throw Object.assign(new Error("denied"), { code: "EACCES" });
    return list(prefix);
  };
  const r = await activate(g, "4", H1);
  assert.equal(r.allowed, true, "the use was spent");
  assert.equal(r.batch_activated, false);
  assert.equal(r.record_problem, "EACCES");
  assert.equal("active_batch" in r, false, "no active_batch that could read as none active");
  assert.match(r.summary, /couldn't be written or read back \(EACCES\)/);
});

test("only the batch lock's own busy answer is a plain refusal; another busy error is passed on", async () => {
  const g = await gate({ records: [batchApproval("4", H1)] });
  g.state.withMutex = async () => {
    throw new Error("The gate's canary record is busy; try again.");
  };
  await assert.rejects(activate(g, "4", H1), /canary record is busy/);
});

// ---------- after the re-check of Dec 15 ----------

test("a planted use file doesn't make a record spent: the use must name this seat, rule_change, and the record's target and sha256", async () => {
  const real = batchApproval("4", H1);
  const unspent = batchApproval("5", H2);
  const g = await gate({ records: [real, unspent] });
  assert.equal((await activate(g, "4", H1)).allowed, true);
  const p = unspent.payload;
  await g.state.createOnce(recordName("3.0", "5"), { member: "3.0", version: "5", target: p.target, sha256: p.target_sha256, approval_nonce: p.nonce, approval: unspent });
  const wrong = [
    { member: "3.0", action: "rule_change", target: "rules-batch:4", target_sha256: H1 },
    { member: "4.0", action: "rule_change", target: p.target, target_sha256: p.target_sha256 },
    { member: "3.0", action: "rule_change", target: p.target, target_sha256: H1 },
    { member: "3.0", action: "publish", target: p.target, target_sha256: p.target_sha256 },
  ];
  for (const [i, use] of wrong.entries()) {
    await g.state.createOnce(`use-${p.nonce}-${i + 1}`, { at: "2026-12-15T00:00:00.000Z", ...use });
    const b = await g.call("active_batch", {});
    assert.equal(b.state, "unreadable", JSON.stringify(use));
    await g.state.remove(`use-${p.nonce}-${i + 1}`);
  }
  await g.state.createOnce(`use-${p.nonce}-1`, { member: "3.0", at: "2026-12-15T00:00:00.000Z", action: "rule_change", target: p.target, target_sha256: p.target_sha256 });
  assert.equal((await g.call("active_batch", {})).active.version, "5", "a use that names it all counts (the control)");
});

test("an error that only reads like the batch lock's busy answer is passed on, not taken as one", async () => {
  const g = await gate({ records: [batchApproval("4", H1)] });
  const lockName = `batchlock-${createHash("sha256").update("3.0", "utf8").digest("hex").slice(0, 12)}`;
  g.state.withMutex = async () => {
    throw new Error(`The gate's ${lockName} record is busy; try again.`);
  };
  await assert.rejects(activate(g, "4", H1), /record is busy/);
});

test("the gate's busy answer carries its code and the lock's name", async () => {
  const g = await gate({});
  assert.equal(await g.state.createOnce(lockFileName("some-lock"), { token: "someone else", pid: process.pid, at: Date.now() }), true);
  await assert.rejects(g.state.withMutex("some-lock", async () => 1, { timeoutMs: 50 }), (e) => e.code === "EGATEBUSY" && e.lock === "some-lock" && /some-lock record is busy/.test(e.message));
});

// ---------- after the third review of Dec 15 ----------

test("a record problem with no code and no message still reads as a problem, never as none active", async () => {
  const g = await gate({ records: [batchApproval("4", H1)] });
  const list = g.state.list.bind(g.state);
  let batchLists = 0;
  g.state.list = async (prefix) => {
    if (prefix.startsWith("batch-") && ++batchLists === 2) throw new Error("");
    return list(prefix);
  };
  const r = await activate(g, "4", H1);
  assert.equal(r.allowed, true);
  assert.equal(r.batch_activated, false);
  assert.ok(typeof r.record_problem === "string" && r.record_problem.length > 0, JSON.stringify(r));
  assert.equal("active_batch" in r, false);
  assert.match(r.summary, /couldn't be written or read back/);
});

test("a second approval for the batch already active says it was already active, and changes nothing", async () => {
  const g = await gate({ records: [batchApproval("4", H1), batchApproval("4", H1)] });
  const first = await activate(g, "4", H1);
  assert.match(first.summary, /Rules batch 4 is now active/);
  const second = await activate(g, "4", H1);
  assert.equal(second.allowed, true);
  assert.equal(second.batch_activated, true);
  assert.match(second.summary, /was already active for 3\.0, with these bytes; nothing changed/);
  assert.equal((await g.call("active_batch", {})).active.version, "4");
});

test("a record filed under another version's name makes the read fail", async () => {
  const g = await gate({ records: [batchApproval("4", H1)] });
  assert.equal((await activate(g, "4", H1)).allowed, true);
  const real = await g.state.read(recordName("3.0", "4"));
  assert.equal(await g.state.createOnce(recordName("3.0", "6"), real), true);
  const b = await g.call("active_batch", {});
  assert.equal(b.state, "unreadable");
});
