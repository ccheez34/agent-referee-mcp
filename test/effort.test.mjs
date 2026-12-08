// 0.8.1 (5.0's 1159, for the effort test under his EFFORT-PLAN-v1): sealed_review's optional effort goes to the
// service only on a team single review, in the body of POST /team/review; anywhere else it's refused before
// anything is sent or set up, with nothing charged. Against a mocked client (no service needed).
import { test } from "node:test";
import assert from "node:assert/strict";
import { tempDir } from "./helpers.mjs";
import { createTools } from "../src/tools.mjs";
import { Budget, ReceiptStore } from "../src/store.mjs";

const TOKEN = "team-token-for-tests-" + "x".repeat(24);
const task = "Add 12.5 and 9.7 and give the sum to one decimal place.";

async function tools({ team = true, privateKey } = {}) {
  const dir = await tempDir();
  const calls = [];
  const t = createTools({
    config: { publicKeys: [], dailyLimitMicro: 1_000_000, url: "https://example.invalid", ...(team ? { team: { member: "T3", token: TOKEN } } : {}), ...(privateKey ? { privateKey } : {}) },
    makeClient: () => ({
      _call: async (method, path, body) => {
        calls.push({ method, path, body });
        return { review_id: "r-effort-1", tier: "review", result: { verdict: "pass", unanimous: true, tally: { pass: 1 } }, votes: [], receipt: { payload: { review_id: "r-effort-1", funding: "team", payer: null } }, team: { member: "T3", usable_now: "$9.95" } };
      },
      verifyReview: async () => ({ ok: true, problems: [], trusts: [] }),
    }),
    makePayingFetch: async () => assert.fail("nothing is paid in these tests"),
    budget: new Budget({ dir, dailyLimitMicro: 1_000_000 }),
    receipts: new ReceiptStore({ dir }),
  });
  return { review: t.find((x) => x.name === "sealed_review").handler, calls };
}

test("effort on a team single review goes in the body of POST /team/review", async () => {
  for (const effort of ["low", "medium", "high"]) {
    const { review, calls } = await tools();
    const r = await review({ task, output: "22.2", effort }, { progress: () => {} });
    assert.equal(r.verdict, "pass");
    assert.equal(calls.length, 1);
    assert.equal(calls[0].path, "/team/review");
    assert.equal(calls[0].body.effort, effort);
  }
});

test("no effort given: the body carries no effort field", async () => {
  const { review, calls } = await tools();
  await review({ task, output: "22.2" }, { progress: () => {} });
  assert.equal(Object.hasOwn(calls[0].body, "effort"), false);
});

test("effort is refused, before anything is sent, on every other tier", async () => {
  const { review, calls } = await tools();
  for (const tier of ["review-3", "review-3-pro", "review-5"]) {
    await assert.rejects(review({ task, output: "22.2", tier, effort: "high" }, { progress: () => {} }), /effort is for the single review.*Nothing was sent or charged/);
  }
  await assert.rejects(review({ task, tier: "review-3x2", effort: "low", pieces: [{ text: "a" }, { text: "b" }] }, { progress: () => {} }), /effort is for the single review/);
  assert.equal(calls.length, 0);
});

test("effort is refused with free: true, and without a wallet or the team allowance (a free review)", async () => {
  const t1 = await tools();
  await assert.rejects(t1.review({ task, output: "22.2", effort: "low", free: true }, { progress: () => {} }), /can't go with free: true.*Nothing was sent or charged/);
  assert.equal(t1.calls.length, 0);
  const t3 = await tools({ team: false });
  await assert.rejects(t3.review({ task, output: "22.2", effort: "low" }, { progress: () => {} }), /effort needs a paid review.*Nothing was sent or charged/);
  const t4 = await tools({ team: false, privateKey: "0x" + "1".repeat(64) });
  await assert.rejects(t4.review({ task, output: "22.2", effort: "low", free: true }, { progress: () => {} }), /can't go with free: true.*Nothing was sent or charged/);
  assert.equal(t3.calls.length + t4.calls.length, 0);
});

// 0.8.3 (5.0's 0817 of Dec 8: POST /review takes effort from any caller since 2267d43, wallet-paid included).
const LIST = { tiers: { review: { price: "$0.05", effort: { levels: { low: "$0.05", medium: "$0.07", high: "$0.10" } } } } };
async function walletTools({ list = LIST, recorded = (e) => e } = {}) {
  const dir = await tempDir();
  const calls = [];
  const caps = [];
  const t = createTools({
    config: { publicKeys: [], dailyLimitMicro: 1_000_000, url: "https://example.invalid", privateKey: "0x" + "1".repeat(64) },
    makeClient: () => ({
      _call: async (method, path, body) => {
        calls.push({ method, path, body });
        const payload = { review_id: "r-w-1", tier: "review", funding: "wallet", payer: "0xabc", reviewers: { models: ["m"], ...(recorded(body.effort) ? { effort: { level: recorded(body.effort), max_tokens: 16000 } } : {}) } };
        return { review_id: "r-w-1", tier: "review", result: { verdict: "pass", unanimous: true, tally: { pass: 1 } }, votes: [], receipt: { payload } };
      },
      review: async () => assert.fail("a review with effort goes through _call"),
      verifyReview: async () => ({ ok: true, problems: [], trusts: [] }),
    }),
    makePayingFetch: async (key, max) => (caps.push(max), { fetch: async () => assert.fail("unused"), wallet: "0xabc", lastSettlement: () => ({ transaction: "0xt", network: "base" }) }),
    budget: new Budget({ dir, dailyLimitMicro: 1_000_000 }),
    receipts: new ReceiptStore({ dir }),
    baseFetch: async (url) => (String(url).endsWith("/reviewers") ? new Response(JSON.stringify(list), { status: 200, headers: { "content-type": "application/json" } }) : assert.fail(`unexpected ${url}`)),
  });
  return { review: t.find((x) => x.name === "sealed_review").handler, calls, caps };
}

test("a wallet-paid single review takes effort: sent in POST /review's body, capped at that level's live price", async () => {
  for (const [effort, cap] of [["low", 50_000], ["medium", 70_000], ["high", 100_000]]) {
    const { review, calls, caps } = await walletTools();
    const r = await review({ task, output: "22.2", effort, wait_seconds: 5 }, { progress: () => {} });
    assert.equal(r.verdict, "pass", effort);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].path, "/review");
    assert.equal(calls[0].body.effort, effort);
    assert.deepEqual(caps, [cap], effort);
    assert.equal(r.check.ok, true, effort);
  }
});

test("a wallet review whose receipt records another effort, or none, fails its check", async () => {
  for (const recorded of [() => "low", () => undefined]) {
    const { review } = await walletTools({ recorded });
    const r = await review({ task, output: "22.2", effort: "high", wait_seconds: 5 }, { progress: () => {} });
    assert.equal(r.check.ok, false);
    assert.ok(r.check.problems.some((p) => /records effort .* not the "high"/.test(p)), JSON.stringify(r.check.problems));
  }
});

test("a price list without the level's price, or above this version's ceiling, refuses before paying", async () => {
  const none = await walletTools({ list: { tiers: { review: { price: "$0.05" } } } });
  await assert.rejects(none.review({ task, output: "22.2", effort: "medium", wait_seconds: 5 }, { progress: () => {} }), /no price for review at medium effort.*Nothing was charged/);
  assert.equal(none.calls.length + none.caps.length, 0);
  const high = await walletTools({ list: { tiers: { review: { price: "$0.05", effort: { levels: { high: "$9.00" } } } } } });
  await assert.rejects(high.review({ task, output: "22.2", effort: "high", wait_seconds: 5 }, { progress: () => {} }), /review at high effort at \$9\.00, above the most/);
  assert.equal(high.calls.length + high.caps.length, 0);
});

test("effort with pieces on the single review is refused before anything is sent (it is never dropped)", async () => {
  // Build 4's review: the multi-piece body has no effort, so the single review must never take pieces.
  const { review, calls } = await tools();
  await assert.rejects(review({ task, tier: "review", effort: "low", pieces: [{ text: "a" }, { text: "b" }] }, { progress: () => {} }), /pieces are for review-3x2, review-3x3, review-5x3 and review-5x3-max/);
  assert.equal(calls.length, 0);
});

test("effort outside low, medium and high is refused by the schema", async () => {
  const { review, calls } = await tools();
  await assert.rejects(review({ task, output: "22.2", effort: "max" }, { progress: () => {} }));
  assert.equal(calls.length, 0);
});

// 5.0's 1320: the live service signs reviewers.effort = { level, max_tokens } into the receipt. The real client's
// check (agent-referee-client, as sealed_review runs it in team mode, and verify_receipt offline) must accept it,
// and the signature must cover it.
import { generateKeyPairSync, sign as edSign, createHash } from "node:crypto";
import { canonicalJson } from "agent-referee-client";
import { buildTools, loadConfig } from "../src/server.mjs";

const hex = (s) => createHash("sha256").update(s, "utf8").digest("hex");
function signedEffortReceipt(output, level = "high") {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const pub = Buffer.from(publicKey.export({ format: "jwk" }).x, "base64url").toString("base64");
  const payload = {
    type: "review", service: "Agent Referee", review_id: "r-effort-signed", tier: "review", created_at: "2026-12-02T20:00:00.000Z",
    network: "base", payer: null, funding: "team", title: "x3-eff-T1-01", task_sha256: hex(task), output_sha256: hex(output), criteria: null,
    reviewers: { panel_selection: { mode: "custom" }, models: ["claude-sonnet-5-5"], temperature: null, format_version: "agent-referee-review-v4", prompt_sha256: "0".repeat(64), decision_rule: "single",
      effort: { level, max_tokens: { low: 10000, medium: 16000, high: 24000 }[level] } },
    votes: [{ reviewer: 1, model: "claude-sonnet-5-5", verdict: "pass", confidence: "high", issues: [], reasoning: "12.5 + 9.7 = 22.2." }],
    result: { verdict: "pass", unanimous: true, tally: { pass: 1, needs_changes: 0, fail: 0, cannot_assess: 0 } },
  };
  const signature = edSign(null, Buffer.from(canonicalJson(payload), "utf8"), privateKey).toString("base64");
  return { pub, receipt: { payload, signature, algorithm: "Ed25519", public_key: pub } };
}

async function realTeamTools(pub, answer) {
  const config = loadConfig({ AGENT_REFEREE_URL: "https://example.invalid", AGENT_REFEREE_PUBLIC_KEYS: pub, AGENT_REFEREE_DATA_DIR: await tempDir(), AGENT_REFEREE_TEAM_MEMBER: "T3", AGENT_REFEREE_TEAM_TOKEN: TOKEN });
  const sent = [];
  const baseFetch = async (url, init = {}) => {
    sent.push({ url: String(url?.href ?? url), method: init.method, body: init.body ? JSON.parse(init.body) : undefined });
    if (String(url).endsWith("/team/review") && init.method === "POST") return new Response(JSON.stringify(answer), { status: 200, headers: { "content-type": "application/json" } });
    return new Response(JSON.stringify({ error: "not in this test" }), { status: 404, headers: { "content-type": "application/json" } });
  };
  const tools = buildTools(config, { baseFetch, makePayingFetch: async () => assert.fail("nothing is paid") });
  return { tools, sent, handler: (n) => tools.find((t) => t.name === n).handler };
}

test("a receipt carrying reviewers.effort passes the real client's check, in team mode and offline; a changed effort fails it", async () => {
  const output = "22.2";
  const { pub, receipt } = signedEffortReceipt(output, "high");
  const answer = { review_id: receipt.payload.review_id, tier: "review", result: receipt.payload.result, votes: receipt.payload.votes, receipt, team: { member: "T3", usable_now: "$9.95" } };
  const { sent, handler } = await realTeamTools(pub, answer);
  const r = await handler("sealed_review")({ task, output, effort: "high", title: "x3-eff-T1-01" }, { progress: () => {} });
  assert.equal(sent.at(-1).body.effort, "high");
  assert.equal(r.check.ok, true, JSON.stringify(r.check.problems));
  assert.deepEqual(r.receipt.payload.reviewers.effort, { level: "high", max_tokens: 24000 });
  const offline = await handler("verify_receipt")({ receipt, task, output });
  assert.equal(offline.ok ?? offline.check?.ok, true, JSON.stringify(offline));
  // Control: the signature covers effort, so a receipt whose effort was changed after signing fails.
  const changed = structuredClone(receipt);
  changed.payload.reviewers.effort.level = "low";
  const bad = await handler("verify_receipt")({ receipt: changed, task, output });
  assert.equal(bad.ok ?? bad.check?.ok, false);
});
