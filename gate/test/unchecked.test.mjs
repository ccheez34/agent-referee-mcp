// A computer that can't check an Ed25519 signature opens nothing, and says so in its own words (0.8.7): not "not signed",
// which would send the owner looking for a fault in his approval. Nothing is spent, and the same approval opens the step
// once signatures can be checked again.
import { ed25519 } from "../../test/no-ed25519.mjs"; // first: see there
import { test } from "node:test";
import assert from "node:assert/strict";
import { chmod, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { approval, checksReceipt, forger, gate, hex, pinnedPolicy, revocation, reviewReceipt, stampReceipt, testRoot, DIFF_SHA256, REPO, SHA } from "./helpers.mjs";
import { sortRecords, uncheckable } from "../src/approvals.mjs";

const ask = { action: "deploy", target: "agent-referee-server:production", target_sha256: "a".repeat(64) };
const usesOf = async (g, a) => (await g.state.list(`use-${a.payload.nonce}-`)).length;
const lastLine = async (g) => JSON.parse((await g.call("decision_log", {})).lines.at(-1));
const WORDS = /^Not allowed: the gate can't check the owner's signatures on this computer \(This runtime.*\), so no approval counts here and nothing was spent\. That says nothing against the owner's approval\. Tell the owner\.$/;
const BLAME = /not signed|isn't signed|no approval from the owner fits|doesn't check out|forged/;

test("a fitting approval, where signatures can't be checked: refused in its own words, nothing spent, and it opens the step afterwards", async () => {
  const a = approval(), g = await gate({ records: [a] });
  for (const dry_run of [true, false]) {
    const r = await ed25519.without(() => g.call("check_action", { ...ask, dry_run }));
    assert.deepEqual([r.allowed, r.owner_only, r.approvals], [false, true, "unchecked"], JSON.stringify(r));
    assert.match(r.summary, WORDS);
    assert.doesNotMatch(JSON.stringify(r), BLAME);
    const line = await lastLine(g);
    assert.deepEqual([line.allowed, line.why, line.dry_run ?? false], [false, "signature unchecked", dry_run]);
    assert.equal(await usesOf(g, a), 0);
  }
  const r = await g.call("check_action", ask);
  assert.equal(r.allowed, true, JSON.stringify(r));
  assert.equal(await usesOf(g, a), 1);
});

test("a revocation that can't be checked is never passed over: the approval it ends stays shut", async () => {
  const a = approval(), g = await gate({ records: [a, revocation(a.payload.nonce)] });
  const dark = await ed25519.without(() => g.call("check_action", ask));
  assert.match(dark.summary, WORDS);
  const r = await g.call("check_action", ask);
  assert.deepEqual([r.allowed, /was revoked/.test(r.summary)], [false, true], r.summary);
});

test("an approval that isn't the owner's is still told as not signed, where signatures can be checked", async () => {
  const g = await gate({ records: [approval({}, forger)] }), r = await g.call("check_action", ask);
  assert.deepEqual([r.allowed, "approvals" in r], [false, false]);
  assert.match(r.summary, /not signed by the owner's approval key/);
});

test("an action that isn't owner-only needs no signature, so it stays open", async () => {
  const g = await gate(), r = await ed25519.without(() => g.call("check_action", { action: "merge", target: "x" }));
  assert.equal(r.allowed, true);
});

test("a rules batch, where signatures can't be checked: active_batch can't say, no batch is activated, and nothing is lost", async () => {
  const batch = (v, sha) => approval({ action: "rule_change", target: `rules-batch:${v}`, target_sha256: sha });
  const go = (g, v, sha) => g.call("check_action", { action: "rule_change", target: `rules-batch:${v}`, target_sha256: sha });
  const [H4, H5] = ["4".repeat(64), "5".repeat(64)], next = batch("5", H5), g = await gate({ records: [batch("4", H4), next] });
  assert.equal((await go(g, "4", H4)).allowed, true);
  await ed25519.without(async () => {
    const b = await g.call("active_batch", {});
    assert.deepEqual([b.state, b.active], ["unreadable", null]);
    assert.match(b.summary, /^The gate can't check the owner's signature on its own record on this computer \(This runtime.*\), so it can't say which rules batch is active\. That says nothing against the record\. Stop, and tell the owner\.$/);
    const r = await go(g, "5", H5);
    assert.equal(r.allowed, false);
    assert.match(r.summary, WORDS);
  });
  assert.equal(await usesOf(g, next), 0);
  assert.equal((await g.call("active_batch", {})).active.version, "4");
  assert.equal((await go(g, "5", H5)).active_batch.version, "5");
});

test("run_step, where signatures can't be checked: the program isn't started and the approval isn't spent", async () => {
  const safe = join(testRoot(), `keys-${hex(4)}`), key = join(safe, "k"), mark = join(testRoot(), `ran-${hex(4)}`), prog = join(safe, "go.mjs");
  await mkdir(safe, { mode: 0o700 });
  await writeFile(key, "a-made-up-key-0123456789", { mode: 0o600 });
  await writeFile(prog, `import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(mark)}, "x");`, { mode: 0o600 });
  if (process.platform !== "win32") await chmod(key, 0o600);
  const policy = pinnedPolicy({ steps: { go: { action: "publish", target_prefix: "npm:", program: process.execPath, args: [prog], key_file: key, key_env: "STEP_KEY" } } });
  const a = approval({ action: "publish", target: "npm:p@1.0.0", target_sha256: null }), g = await gate({ records: [a], policy });
  const r = await ed25519.without(() => g.call("run_step", { step: "go", target: "npm:p@1.0.0" }));
  assert.deepEqual([r.allowed, r.ran], [false, false], JSON.stringify(r));
  assert.match(r.summary, /can't check the owner's signatures on this computer/);
  assert.equal(await usesOf(g, a), 0);
  const { existsSync } = await import("node:fs");
  assert.equal(existsSync(mark), false);
});

test("submit_done, where signatures can't be checked: every kind of receipt is refused in its own words, and counts afterwards", async () => {
  const cases = [
    ["merge", { repo: REPO, sha: SHA }, checksReceipt()],
    ["stamped", { sha256: DIFF_SHA256 }, stampReceipt()],
    ["reviewed", { sha256: DIFF_SHA256 }, reviewReceipt()],
  ];
  for (const [kind, subject, receipt] of cases) {
    const g = await gate(), args = { kind, subject, receipts: [receipt] };
    const r = await ed25519.without(() => g.call("submit_done", args));
    assert.equal(r.accepted, false, JSON.stringify(r));
    const text = JSON.stringify(r.unmet);
    assert.match(text, /receipt 1: its signature couldn't be checked on this computer \(This runtime.*\): that says nothing against the receipt, but the gate accepts only what it has checked/);
    assert.doesNotMatch(text, BLAME);
    assert.equal((await g.call("submit_done", args)).accepted, true, kind);
  }
  const g = await gate(), bad = await g.call("submit_done", { kind: "merge", subject: { repo: REPO, sha: SHA }, receipts: [checksReceipt({ key: forger })] });
  assert.match(JSON.stringify(bad.unmet), /the signature doesn't check out against the gate's pinned receipt key/);
});

test("uncheckable: the client's two codes and nothing else; sortRecords passes it on", async () => {
  await assert.rejects(ed25519.without(() => sortRecords([approval()], pinnedPolicy().approval_keys)), (e) => typeof uncheckable(e) === "string" && !/[.\s]$/.test(uncheckable(e)));
  assert.equal(uncheckable({ code: "no_web_crypto", message: "No crypto. " }), "No crypto");
  for (const e of [null, undefined, new Error("x"), { code: "ENOENT", message: "x" }, "signature_check_unavailable"]) assert.equal(uncheckable(e), null);
});

test("a record nested thousands of levels deep that names the owner's key: not signed, and it doesn't shut the gate for a good approval beside it", async () => {
  const levels = 6000, deep = "[".repeat(levels) + "]".repeat(levels);
  const good = approval(), forged = approval({}, forger, pinnedPolicy().approval_keys[0]);
  const file = join(testRoot(), `deep-${hex(4)}.json`);
  const write = (records) => writeFile(file, JSON.stringify({ approvals: records }).replaceAll('"@@"', deep), { mode: 0o600 });
  await write([{ ...forged, payload: { ...forged.payload, extra: "@@" } }]);
  const g = await gate({ approvalsFile: file });
  const alone = await g.call("check_action", ask);
  assert.deepEqual([alone.allowed, "approvals" in alone, /not signed by the owner's approval key/.test(alone.summary)], [false, false, true], JSON.stringify(alone));
  await write([{ ...forged, payload: { ...forged.payload, extra: "@@" } }, good]);
  assert.equal((await g.call("check_action", ask)).allowed, true);
  assert.equal(await usesOf(g, good), 1);
  const rc = checksReceipt({ key: forger, envelopeKey: pinnedPolicy().receipt_keys[0] });
  const done = await g.call("submit_done", { kind: "merge", subject: { repo: REPO, sha: SHA }, receipts: [{ ...rc, payload: { ...rc.payload, extra: JSON.parse(deep) } }] });
  assert.match(JSON.stringify(done.unmet), /the signature doesn't check out against the gate's pinned receipt key/);
});
