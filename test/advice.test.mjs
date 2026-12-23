// The advice tool (0.8.4): three advisors' suggestions on the caller's own output, from the team allowance
// (POST /team/advice-3). The receipt (format agent-referee-advice-v1) is checked before anything is shown, and
// verify_receipt accepts type "advice".
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { generateKeyPairSync, sign, createHash, randomBytes } from "node:crypto";
import { canonicalJson } from "agent-referee-client";
import { createTools, ADVICE_FORMAT } from "../src/tools.mjs";
import { ReceiptStore } from "../src/store.mjs";
import { tempDir } from "./helpers.mjs";

function keypair() {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  return { pub: publicKey.export({ format: "der", type: "spki" }).subarray(12).toString("base64"), privateKey };
}
const service = keypair();
const forger = keypair();
const signDoc = (payload, key = service) => ({ payload, signature: sign(null, Buffer.from(canonicalJson(payload), "utf8"), key.privateKey).toString("base64"), algorithm: "Ed25519", public_key: key.pub });
const sha = (t) => createHash("sha256").update(t, "utf8").digest("hex");
const task = "Write a function that adds two numbers and returns the sum, with a test.";
const output = "function add(a, b) { return a - b; }\ntest('add', () => expect(add(2, 2)).toBe(4));";

const suggestion = (over = {}) => ({ title: "The function subtracts", location: "add", quote: "return a - b;", why: "The task asks for a sum.", suggestion: "Return a + b.", how_to_check: "Run the test.", priority: "must_fix", confidence: "high", ...over });
const ADVICE = [
  { advisor: 1, model: "claude-opus-5-5", nothing_further: false, dropped: 1, dropped_reasons: { quote_not_found: 1 }, suggestions: [suggestion()] },
  { advisor: 2, model: "openai/gpt-6-luna", nothing_further: false, dropped: 0, suggestions: [suggestion({ priority: "consider", title: "Name the test case" })] },
  { advisor: 3, model: "google/gemini-3.7-flash", nothing_further: true, dropped: 0, suggestions: [] },
];
function payloadFor(body, over = {}) {
  return {
    type: "advice",
    format_version: ADVICE_FORMAT,
    advice_id: randomBytes(12).toString("hex"),
    tier: "advice-3",
    created_at: "2026-12-14T23:00:00.000Z",
    task_sha256: sha(body.task),
    output_sha256: sha(body.output),
    ...(body.title ? { title: body.title } : {}),
    advisors: { models: ADVICE.map((a) => a.model), prompt_sha256: "c".repeat(64), max_suggestions: 5 },
    advice: ADVICE,
    note: "advice, not a verdict",
    payer: null,
    funding: "team",
    ...over,
  };
}
function answerFor(body, { over = {}, key = service } = {}) {
  const payload = payloadFor(body, over);
  return { advice_id: payload.advice_id, tier: "advice-3", advice: payload.advice, receipt: signDoc(payload, key), calls: [{ model: "m", ms: 10, outcome: "ok" }], note: "n", team: { usable_now: "$9.70" } };
}

async function tools({ team = { member: "3.0", token: "t".repeat(40) }, answer, delayMs = 0 } = {}) {
  const sent = [];
  const makeClient = () => ({
    _call: async (method, path, body) => {
      sent.push({ method, path, body });
      if (delayMs) await sleep(delayMs);
      return answer ? answer(body) : answerFor(body);
    },
  });
  const dir = await tempDir();
  const list = createTools({ config: { publicKeys: [service.pub], dailyLimitMicro: 0, team, url: "https://agentreferee.ai" }, makeClient, makePayingFetch: () => null, budget: {}, receipts: new ReceiptStore({ dir, enabled: true }) });
  const call = (name, args) => list.find((t) => t.name === name).handler(args, { progress() {} });
  return { list, call, sent };
}

test("advice is listed only with the team allowance", async () => {
  assert.ok((await tools()).list.some((t) => t.name === "advice"));
  assert.ok(!(await tools({ team: null })).list.some((t) => t.name === "advice"));
});

test("advice describes a preset in its own words: advisors, and no criteria; the pattern is sealed_review's", async () => {
  const { list } = await tools();
  const mine = list.find((t) => t.name === "advice").inputSchema.properties.preset;
  const reviews = list.find((t) => t.name === "sealed_review").inputSchema.properties.preset;
  assert.match(mine.description, /The advisors get that preset's points to look at; the receipt names it\.$/);
  assert.doesNotMatch(mine.description, /criteria|reviewers get/);
  assert.match(reviews.description, /The reviewers get that preset's points to look at, and its criteria when you give none/);
  assert.equal(mine.type, reviews.type);
  assert.equal(mine.pattern, reviews.pattern);
  assert.ok(mine.pattern);
});

test("advice: sent to /team/advice-3 with the task, output, title and preset; the receipt is checked; the signed advice is shown and saved", async () => {
  const t = await tools();
  const r = await t.call("advice", { task, output, title: "add()", preset: "code-review" });
  assert.equal(t.sent.length, 1);
  assert.deepEqual(t.sent[0], { method: "POST", path: "/team/advice-3", body: { task, output, title: "add()", preset: "code-review" } });
  assert.equal(r.status, "done");
  assert.equal(r.check.ok, true, JSON.stringify(r.check));
  assert.deepEqual(r.counts, { advisors: 3, suggestions: 2, must_fix: 1, dropped: 1 });
  assert.deepEqual(r.advice, ADVICE);
  assert.match(r.summary, /^2 suggestion\(s\) from 3 advisor\(s\), 1 marked must_fix; the service dropped 1/);
  assert.ok(r.receipt_file && existsSync(r.receipt_file));
  assert.ok(r.calls_file && existsSync(r.calls_file));
});

test("advice: a forged signature, another output's hash, another type or format, or a payer fails the check and says so", async () => {
  const cases = [
    [{ key: forger }, /signature doesn't check out/],
    [{ over: { output_sha256: sha("other output") } }, /about another output/],
    [{ over: { task_sha256: sha("other task") } }, /about another task/],
    [{ over: { type: "review" } }, /type isn't "advice"/],
    [{ over: { format_version: "agent-referee-advice-v0" } }, /not one this version knows/],
    [{ over: { format_version: "agent-referee-advice-v3" } }, /not one this version knows/],
    [{ over: { tier: "review-3" } }, /not advice-3/],
    [{ over: { payer: "0xabc", funding: "wallet" } }, /funding": "team"/],
  ];
  for (const [opts, re] of cases) {
    const t = await tools({ answer: (body) => answerFor(body, opts) });
    const r = await t.call("advice", { task, output });
    assert.equal(r.check.ok, false, JSON.stringify(opts));
    assert.match(r.check.problems.join(" "), re, JSON.stringify(opts));
    assert.match(r.summary, /^WARNING: the receipt check FAILED/);
  }
});

test("advice: criteria, a pre-judge brief or another field is refused before anything is sent", async () => {
  const t = await tools();
  for (const extra of [{ criteria: [{ name: "accuracy", weight: 3 }] }, { prejudge: true }, { tier: "review-3" }]) await assert.rejects(t.call("advice", { task, output, ...extra }));
  await assert.rejects(t.call("advice", { task, output, preset: "Not A Preset!" }));
  assert.equal(t.sent.length, 0);
});

test("advice: a long call returns a job_id, and review_result returns the advice when it's done", async () => {
  const t = await tools({ delayMs: 300 });
  const first = await t.call("advice", { task, output, wait_seconds: 0 });
  assert.equal(first.status, "running");
  assert.match(first.job_id, /^job_/);
  const done = await t.call("review_result", { job_id: first.job_id, wait_seconds: 5 });
  assert.equal(done.status, "done");
  assert.equal(done.check.ok, true);
  assert.equal(done.counts.suggestions, 2);
});

test("verify_receipt accepts type advice: valid with its task and output, not valid with another output, and says what wasn't checked", async () => {
  const t = await tools();
  const receipt = answerFor({ task, output }).receipt;
  const ok = await t.call("verify_receipt", { receipt, task, output });
  assert.equal(ok.kind, "advice");
  assert.equal(ok.ok, true, JSON.stringify(ok.problems));
  assert.equal(ok.signature_valid, true);
  assert.deepEqual(ok.not_checked, []);
  assert.match(ok.summary, /^Valid advice receipt \(advice-3\): 2 suggestion\(s\) from 3 advisor\(s\)\.$/);
  const other = await t.call("verify_receipt", { receipt, task, output: output + " " });
  assert.equal(other.ok, false);
  assert.match(other.problems.join(" "), /about another output/);
  const bare = await t.call("verify_receipt", { receipt });
  assert.equal(bare.ok, true);
  assert.equal(bare.not_checked.length, 2);
  const forged = await t.call("verify_receipt", { receipt: answerFor({ task, output }, { key: forger }).receipt, task, output });
  assert.equal(forged.ok, false);
  assert.equal(forged.signature_valid, false);
});

test("advice: a suggestion's snippet, and the mark that says a snippet was left out, pass through as signed; the mark is counted and said", async () => {
  const marked = [
    { ...ADVICE[0], suggestions: [suggestion({ snippet_too_long: true }), suggestion({ title: "Use the sum", snippet: "return a + b;" })] },
    { ...ADVICE[1], suggestions: [suggestion({ priority: "consider", snippet_too_long: true })] },
    ADVICE[2],
  ];
  const t = await tools({ answer: (body) => answerFor(body, { over: { format_version: "agent-referee-advice-v2", advice: marked } }) });
  const r = await t.call("advice", { task, output });
  assert.equal(r.check.ok, true, JSON.stringify(r.check.problems));
  assert.deepEqual(r.advice, marked); // nothing added, nothing taken away
  assert.deepEqual(r.counts, { advisors: 3, suggestions: 3, must_fix: 2, dropped: 1, snippets_left_out: 2 });
  assert.match(r.summary, /^3 suggestion\(s\) from 3 advisor\(s\), 2 marked must_fix; the service dropped 1 that failed its checks; 2 came without the advisor's snippet, which was over the service's limit\. Team allowance/);
  const saved = JSON.parse(readFileSync(r.receipt_file, "utf8"));
  assert.deepEqual(saved.advice, marked);
  assert.deepEqual(saved.receipt.payload.advice, marked);
  // The mark is under the signature: a receipt with it taken off, or put on, no longer checks out.
  const v = await t.call("verify_receipt", { receipt: r.receipt, task, output });
  assert.equal(v.ok, true, JSON.stringify(v.problems));
  assert.equal(v.counts.snippets_left_out, 2);
  for (const change of [(s) => delete s.snippet_too_long, (s) => (s.snippet_too_long = false), (s) => (s.snippet = "added later")]) {
    const altered = structuredClone(r.receipt);
    change(altered.payload.advice[0].suggestions[0]);
    const bad = await t.call("verify_receipt", { receipt: altered, task, output });
    assert.equal(bad.ok, false);
    assert.equal(bad.signature_valid, false);
  }
});

test("advice: without the mark the answer is as before, and only the service's own true counts as one", async () => {
  const plain = await (await tools()).call("advice", { task, output });
  assert.ok(!("snippets_left_out" in plain.counts));
  assert.doesNotMatch(plain.summary, /snippet/);
  const odd = [{ ...ADVICE[0], suggestions: ["yes", 1, "true", {}, null, false].map((mark) => suggestion({ snippet_too_long: mark })) }, ADVICE[1], ADVICE[2]];
  const t = await tools({ answer: (body) => answerFor(body, { over: { advice: odd } }) });
  const r = await t.call("advice", { task, output });
  assert.equal(r.check.ok, true, JSON.stringify(r.check.problems));
  assert.ok(!("snippets_left_out" in r.counts));
  assert.doesNotMatch(r.summary, /snippet/);
  assert.deepEqual(r.advice, odd);
});

test("advice: a receipt in format agent-referee-advice-v2 (the service after its boundary-token deploy) is accepted too", async () => {
  const t = await tools({ answer: (body) => answerFor(body, { over: { format_version: "agent-referee-advice-v2" } }) });
  const r = await t.call("advice", { task, output });
  assert.equal(r.check.ok, true, JSON.stringify(r.check.problems));
  const v = await t.call("verify_receipt", { receipt: r.receipt, task, output });
  assert.equal(v.ok, true, JSON.stringify(v.problems));
});
