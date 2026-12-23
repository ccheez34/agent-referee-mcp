// sealed_review's optional preset: sent on every way a review can go (team, free, wallet; one output or pieces), left out
// when none is given, and checked against the receipt. The last test runs the service's own app (real-service.mjs).
import { test } from "node:test";
import assert from "node:assert/strict";
import { tempDir } from "./helpers.mjs";
import { createTools } from "../src/tools.mjs";
import { Budget, ReceiptStore } from "../src/store.mjs";
import { appSkip as skip, startRealService } from "./real-service.mjs";
import { buildTools, loadConfig } from "../src/server.mjs";

const TOKEN = "team-token-for-tests-" + "x".repeat(24);
const task = "Add 12.5 and 9.7 and give the sum to one decimal place.";
const pieces = [{ text: "a" }, { text: "b" }];
const LIST = { tiers: { review: { price: "$0.05", effort: { levels: { high: "$0.10" } } }, "review-3": { price: "$0.20" } }, stronger_models: [] };

/** The tools over a stand-in client. named: the preset the receipt names, from the one asked for. */
async function tools({ way = "team", named = (p) => p, check = { ok: true, problems: [], trusts: [] } } = {}) {
  const dir = await tempDir(), calls = [];
  const t = createTools({
    config: { publicKeys: [], dailyLimitMicro: 5_000_000, url: "https://example.invalid", ...(way === "team" ? { team: { member: "T3", token: TOKEN } } : way === "wallet" ? { privateKey: "0x" + "1".repeat(64) } : {}) },
    makeClient: () => ({
      _call: async (method, path, body) => {
        calls.push({ path, body });
        const name = named(body.preset);
        const payload = { review_id: "r-p-1", funding: way === "wallet" ? "wallet" : way, payer: null, ...(name ? { preset: { name, version: 1 } } : {}), reviewers: { effort: { level: body.effort ?? "medium" } } };
        return { review_id: "r-p-1", result: { verdict: "pass", unanimous: true, tally: { pass: 1 } }, votes: [], receipt: { payload } };
      },
      review: async (body) => (calls.push({ path: "client.review", body }), { review_id: "r-p-2", result: { verdict: "pass", unanimous: true, tally: { pass: 1 } }, votes: [], receipt: { payload: {} }, check: { ok: true, problems: [], trusts: [] } }),
      verifyReview: async () => structuredClone(check),
    }),
    makePayingFetch: async () => ({ fetch: async () => assert.fail("unused"), wallet: "0xabc", lastSettlement: () => null }),
    budget: new Budget({ dir, dailyLimitMicro: 5_000_000 }),
    receipts: new ReceiptStore({ dir }),
    baseFetch: async () => new Response(JSON.stringify(LIST), { status: 200, headers: { "content-type": "application/json" } }),
  });
  const handler = t.find((x) => x.name === "sealed_review").handler;
  return { calls, review: (args) => handler({ task, wait_seconds: 5, ...args }, { progress: () => {} }) };
}
const WAYS = [
  ["team", { output: "22.2" }, "/team/review"], ["team", { output: "22.2", tier: "review-3" }, "/team/review-3"], ["team", { pieces, tier: "review-3x2" }, "/team/review-3x2"],
  ["free", { output: "22.2" }, "/free/review"], ["free", { output: "22.2", tier: "review-3" }, "/free/review-3"],
  ["wallet", { output: "22.2" }, "/review"], ["wallet", { output: "22.2", tier: "review-3" }, "/review-3"], ["wallet", { pieces, tier: "review-3x2" }, "/review-3x2"], ["wallet", { output: "22.2", effort: "high" }, "/review"],
];

test("a preset goes in the body on every way a review can be sent, with the work and nothing lost", async () => {
  for (const [way, args, path] of WAYS) {
    const { review, calls } = await tools({ way });
    const r = await review({ ...args, preset: "evidence", title: "t", criteria: [{ name: "shown", weight: 1 }] });
    assert.deepEqual([calls.length, calls[0].path, calls[0].body.preset], [1, path, "evidence"], `${way} ${path}`);
    assert.deepEqual([calls[0].body.task, calls[0].body.output, calls[0].body.pieces, calls[0].body.title, calls[0].body.criteria?.length, calls[0].body.effort], [task, args.output, args.pieces, "t", 1, args.effort], path);
    assert.equal(r.check.ok, true, JSON.stringify(r.check.problems));
  }
});

test("no preset given: the body carries no preset field", async () => {
  for (const [way, args] of WAYS) {
    const { review, calls } = await tools({ way });
    const r = await review(args);
    assert.equal(Object.hasOwn(calls[0].body, "preset"), false, way);
    assert.equal(r.check.ok, true);
  }
});

test("a receipt that names another preset, or none, fails its check", async () => {
  for (const [way, args] of WAYS)
    for (const named of [() => undefined, () => "code-review"]) {
      const r = await (await tools({ way, named })).review({ ...args, preset: "evidence" });
      assert.equal(r.check.ok, false);
      assert.match(r.check.problems.join(" "), /The receipt names (no preset|the preset "code-review"), not the "evidence"/);
      assert.match(r.summary, /^WARNING/);
    }
});

test("another problem with the receipt stays beside the preset's", async () => {
  const r = await (await tools({ named: () => undefined, check: { ok: false, problems: ["The signature doesn't hold."], trusts: [] } })).review({ output: "22.2", preset: "evidence" });
  assert.deepEqual([r.check.ok, r.check.problems.length, r.check.problems[0]], [false, 2, "The signature doesn't hold."]);
});

test("a preset's name is lower case, digits and hyphens; anything else is refused before anything is sent", async () => {
  const { review, calls } = await tools();
  for (const preset of ["Not A Preset!", "", "a".repeat(41), "-x"]) await assert.rejects(review({ output: "22.2", preset }));
  assert.equal(calls.length, 0);
});

test("on the service's own app: the receipt names the preset and passes the real client's check; an unknown one is refused", { skip }, async () => {
  const service = await startRealService({ vars: { MULTI_PART_ENABLED: "true" } });
  try {
    const config = loadConfig({ AGENT_REFEREE_URL: service.url, AGENT_REFEREE_PUBLIC_KEYS: service.publicKey, AGENT_REFEREE_DATA_DIR: await tempDir(), AGENT_REFEREE_TEAM_MEMBER: "5.0", AGENT_REFEREE_TEAM_TOKEN: service.token });
    const review = (args) => buildTools(config).find((t) => t.name === "sealed_review").handler({ task, wait_seconds: 30, ...args }, { progress: () => {} });
    for (const args of [{ output: "22.2" }, { output: "22.2", tier: "review-3" }, { pieces, tier: "review-3x2" }]) {
      const r = await review({ ...args, preset: "handoff" });
      assert.deepEqual([r.check.ok, r.receipt.payload.preset.name, r.receipt.payload.preset.criteria_from], [true, "handoff", "preset"], JSON.stringify(r.check.problems));
    }
    await assert.rejects(review({ output: "22.2", preset: "no-such-preset" }), /preset/);
  } finally {
    await service.close();
  }
});
