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
    await assert.rejects(review({ task, output: "22.2", tier, effort: "high" }, { progress: () => {} }), /effort is for the single review.*Nothing was charged/);
  }
  await assert.rejects(review({ task, tier: "review-3x2", effort: "low", pieces: [{ text: "a" }, { text: "b" }] }, { progress: () => {} }), /effort is for the single review/);
  assert.equal(calls.length, 0);
});

test("effort is refused with free: true, and without the team allowance (a wallet or a free review)", async () => {
  const t1 = await tools();
  await assert.rejects(t1.review({ task, output: "22.2", effort: "low", free: true }, { progress: () => {} }), /can't go with free: true.*Nothing was charged/);
  assert.equal(t1.calls.length, 0);
  const t2 = await tools({ team: false, privateKey: "0x" + "1".repeat(64) });
  await assert.rejects(t2.review({ task, output: "22.2", effort: "low" }, { progress: () => {} }), /needs the team allowance.*Nothing was charged/);
  const t3 = await tools({ team: false });
  await assert.rejects(t3.review({ task, output: "22.2", effort: "low" }, { progress: () => {} }), /needs the team allowance/);
  assert.equal(t2.calls.length + t3.calls.length, 0);
});

test("effort outside low, medium and high is refused by the schema", async () => {
  const { review, calls } = await tools();
  await assert.rejects(review({ task, output: "22.2", effort: "max" }, { progress: () => {} }));
  assert.equal(calls.length, 0);
});
