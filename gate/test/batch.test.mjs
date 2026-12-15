// active_batch (0.8.4): the owner activates a rules batch for a seat by approving a rule_change for
// "rules-batch:<version>" with the manifest's sha256; the gate records it when the approval is spent, and a read-only
// tool says which batch is active. A lower version, or the same version with other bytes, is refused and spends nothing.
import { test } from "node:test";
import assert from "node:assert/strict";
import { gate, approval } from "./helpers.mjs";
import { canonBatch, compareBatch } from "../src/tools.mjs";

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
  const a = batchApproval("v0.4", H1);
  const g = await gate({ records: [a] });
  const r = await activate(g, "v0.4", H1);
  assert.equal(r.allowed, true, JSON.stringify(r));
  assert.equal(r.active_batch.version, "0.4");
  assert.match(r.summary, /Rules batch 0.4 is now active for 3.0/);
  const b = await g.call("active_batch", {});
  assert.equal(b.active.version, "0.4");
  assert.equal(b.active.sha256, H1);
  assert.equal(b.active.target, "rules-batch:v0.4");
  assert.equal(b.active.approval_nonce, a.payload.nonce);
  assert.equal(b.active.member, "3.0");
  assert.equal(b.active.policy_version, "test-1");
  const log = (await g.call("decision_log", {})).lines.map((l) => JSON.parse(l));
  assert.ok(log.some((l) => l.active_batch === "0.4" && l.allowed === true));
});

test("a dry run activates nothing", async () => {
  const g = await gate({ records: [batchApproval("0.4", H1)] });
  const r = await g.call("check_action", { action: "rule_change", target: "rules-batch:0.4", target_sha256: H1, dry_run: true });
  assert.equal(r.allowed, true);
  assert.equal((await g.call("active_batch", {})).active, null);
});

test("a lower version is refused before its approval is looked at, so it spends nothing", async () => {
  const older = batchApproval("0.4", H2);
  const g = await gate({ records: [batchApproval("0.5", H1), older] });
  assert.equal((await activate(g, "0.5", H1)).allowed, true);
  const r = await activate(g, "0.4", H2);
  assert.equal(r.allowed, false);
  assert.match(r.summary, /older than the active batch 0.5/);
  assert.equal(await usesOf(g, older), 0, "the older batch's approval is still unused");
  assert.equal((await g.call("active_batch", {})).active.version, "0.5");
});

test("the same version with other bytes is refused; the same bytes again are allowed and change nothing", async () => {
  const other = batchApproval("0.5", H2);
  const again = batchApproval("v0.5.0", H1);
  const g = await gate({ records: [batchApproval("0.5", H1), other, again] });
  assert.equal((await activate(g, "0.5", H1)).allowed, true);
  const r = await activate(g, "0.5", H2);
  assert.equal(r.allowed, false);
  assert.match(r.summary, /already active for 3.0 with other bytes/);
  assert.equal(await usesOf(g, other), 0);
  const same = await activate(g, "v0.5.0", H1);
  assert.equal(same.allowed, true, JSON.stringify(same));
  const b = await g.call("active_batch", {});
  assert.equal(b.active.version, "0.5");
  assert.equal(b.active.sha256, H1);
});

test("a newer version replaces the active one", async () => {
  const g = await gate({ records: [batchApproval("0.9", H1), batchApproval("0.10", H2)] });
  assert.equal((await activate(g, "0.9", H1)).allowed, true);
  assert.equal((await activate(g, "0.10", H2)).allowed, true);
  const b = await g.call("active_batch", {});
  assert.equal(b.active.version, "0.10");
  assert.equal(b.active.sha256, H2);
});

test("a batch target without a version in numbers, or without a sha256, is refused and spends nothing", async () => {
  const bad = batchApproval("latest", H1);
  const noSha = approval({ action: "rule_change", target: "rules-batch:0.6", target_sha256: null });
  const g = await gate({ records: [bad, noSha] });
  for (const target of ["rules-batch:latest", "rules-batch:", "rules-batch:0.4-rc1", "rules-batch:v", "rules-batch:1.2.3.4.5"]) {
    const r = await g.call("check_action", { action: "rule_change", target, target_sha256: H1 });
    assert.equal(r.allowed, false, target);
    assert.match(r.summary, /version in numbers/, target);
  }
  const r = await g.call("check_action", { action: "rule_change", target: "rules-batch:0.6" });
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
  const g3 = await gate({ records: [batchApproval("0.4", H1)] });
  assert.equal((await activate(g3, "0.4", H1)).allowed, true);
  const g5 = await gate({ member: "5.0", dir: g3.dir, approvalsFile: g3.file });
  assert.equal((await g5.call("active_batch", {})).active, null, "3.0's approval activates nothing for 5.0");
  const r = await activate(g5, "0.4", H1);
  assert.equal(r.allowed, false, "3.0's approval doesn't fit 5.0");
  assert.equal((await g3.call("active_batch", {})).active.version, "0.4");
});

test("when the gate can't read its own records, active_batch says unreadable and a batch is refused", async () => {
  const a = batchApproval("0.4", H1);
  const g = await gate({ records: [a] });
  g.state.list = async () => {
    throw Object.assign(new Error("denied"), { code: "EACCES" });
  };
  const b = await g.call("active_batch", {});
  assert.equal(b.state, "unreadable");
  assert.equal(b.active, null);
  assert.match(b.summary, /Stop/);
  const r = await activate(g, "0.4", H1);
  assert.equal(r.allowed, false);
  assert.match(r.summary, /can't read its own records/);
});

test("versions: numbers compare part by part; a leading v and trailing .0 parts change nothing", () => {
  assert.equal(compareBatch("0.10", "0.9"), 1);
  assert.equal(compareBatch("1", "0.99"), 1);
  assert.equal(compareBatch(canonBatch("0.4.0"), "0.4"), 0);
  assert.equal(canonBatch("1.0.0"), "1");
  assert.equal(canonBatch("0.0"), "0");
  assert.equal(compareBatch("0.4", "0.4.1"), -1);
});
