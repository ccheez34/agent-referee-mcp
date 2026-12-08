// 0.8.0: a paid single-output review pays the service's live price (GET /reviewers, read just before paying), which is
// also its x402 cap and what the daily limit counts; review-3's plus price when the panel names one stronger model;
// review-3-pro; refusals before any payment. 3.0, Sun Nov 29, 2026.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildTools, loadConfig } from "../src/server.mjs";
import { usdToMicro, PRICE_CEILINGS } from "../src/tools.mjs";

const LIST = {
  tiers: { review: { price: "$0.05" }, "review-3": { price: "$0.20", price_with_one_stronger_model: "$0.50" }, "review-3-pro": { price: "$0.75", open: false }, "review-5": { price: "$1.00", open: false } },
  stronger_models: ["openai/gpt-6-astra", "claude-fable-5-2"],
};
const TEST_KEY = "0x" + "1".repeat(64); // a test value, never a real key

function setup({ list = LIST, listStatus = 200, team = false, key = TEST_KEY, limit = "5.00" } = {}) {
  const gets = [];
  const caps = [];
  const posts = [];
  const baseFetch = async (input, init = {}) => {
    const url = typeof input === "string" ? input : input.url;
    if (url.endsWith("/reviewers")) {
      gets.push(url);
      return new Response(JSON.stringify(list), { status: listStatus, headers: { "content-type": "application/json" } });
    }
    posts.push({ url, method: init.method });
    return new Response(JSON.stringify({ error: "busy: test stand-in. Nothing was charged.", busy: true, retry_after_s: 1 }), { status: 503, headers: { "content-type": "application/json" } });
  };
  const makePayingFetch = async (_key, maxMicro) => {
    caps.push(maxMicro);
    return { wallet: "0x" + "2".repeat(40), lastSettlement: () => null, fetch: (input, init) => baseFetch(input, init) };
  };
  const env = { AGENT_REFEREE_DATA_DIR: mkdtempSync(join(tmpdir(), "lp-")), AGENT_REFEREE_SAVE_RECEIPTS: "false", AGENT_REFEREE_DAILY_LIMIT_USD: limit, ...(key ? { AGENT_REFEREE_PRIVATE_KEY: key } : {}) };
  if (team) Object.assign(env, { AGENT_REFEREE_TEAM_MEMBER: "core-test", AGENT_REFEREE_TEAM_TOKEN: "t".repeat(40) });
  const tools = buildTools(loadConfig(env), { baseFetch, makePayingFetch });
  const t = tools.find((x) => x.name === "sealed_review");
  const progress = [];
  return { gets, caps, posts, progress, call: (args) => t.handler(args, { progress: (m) => progress.push(m) }) };
}
const task = "Convert 72 degrees Fahrenheit to Celsius, rounded to one decimal place.";
const output = "22.2";

test("usdToMicro reads dollar amounts and nothing else", () => {
  assert.equal(usdToMicro("$0.50"), 500_000);
  assert.equal(usdToMicro("$1"), 1_000_000);
  assert.equal(usdToMicro("$0.05"), 50_000);
  for (const bad of ["0.50", "$-1", "$1.0000001", "", null, "$1e3"]) assert.equal(usdToMicro(bad), null, String(bad));
});

test("review-3 pays the live standard price; the cap and the shown amount are that price", async () => {
  const s = setup();
  await assert.rejects(s.call({ task, output, tier: "review-3" }), /busy/);
  assert.equal(s.gets.length, 1);
  assert.deepEqual(s.caps, [200_000]);
  assert.ok(s.progress.some((m) => /\$0\.20/.test(m)), s.progress.join(" | "));
});

test("review-3 naming one stronger model pays the plus price; two in one set are refused before payment", async () => {
  const s = setup();
  await assert.rejects(s.call({ task, output, tier: "review-3", panel: ["claude-opus-5-5", "openai/gpt-6-astra", "google/gemini-4-neon"] }), /busy/);
  assert.deepEqual(s.caps, [500_000]);
  const two = setup();
  await assert.rejects(two.call({ task, output, tier: "review-3", panel: ["claude-fable-5-2", "openai/gpt-6-astra", "google/gemini-4-neon"] }), /at most one such model/);
  assert.deepEqual(two.caps, []);
  assert.equal(two.posts.length, 0);
  // one stronger model in one set of a list of sets is the plus price for the whole request, as the service counts it
  const sets = setup();
  await assert.rejects(sets.call({ task, output, tier: "review-3", panel: [["claude-opus-5-5", "openai/gpt-6-sol", "google/gemini-4-neon"], ["claude-fable-5-2", "openai/gpt-6-sol", "google/gemini-4-neon"]] }), /busy/);
  assert.deepEqual(sets.caps, [500_000]);
});

test("review-3-pro and review-5 pay their live prices from a wallet (the stand-in answers busy after the payment cap is set)", async () => {
  const pro = setup();
  await assert.rejects(pro.call({ task, output, tier: "review-3-pro" }), /busy/);
  assert.deepEqual(pro.caps, [750_000]);
  assert.ok(pro.posts[0].url.endsWith("/review-3-pro"), pro.posts[0]?.url);
  const five = setup();
  await assert.rejects(five.call({ task, output, tier: "review-5" }), /busy/);
  assert.deepEqual(five.caps, [1_000_000]);
});

test("no price read, an unreadable list, a missing price or one above the ceiling: refused, nothing paid", async () => {
  const down = setup({ listStatus: 500 });
  await assert.rejects(down.call({ task, output, tier: "review-3" }), /Couldn't read the service's current price.*Nothing was charged/);
  assert.deepEqual(down.caps, []);
  const missing = setup({ list: { tiers: { review: { price: "$0.05" } }, stronger_models: [] } });
  await assert.rejects(missing.call({ task, output, tier: "review-3-pro" }), /has no price for review-3-pro.*Nothing was charged/);
  assert.deepEqual(missing.caps, []);
  const malformed = [];
  for (const bad of ["0.50", "$abc", "$0", "", 0.2]) {
    const m = setup({ list: { ...LIST, tiers: { ...LIST.tiers, "review-3": { price: bad } } } });
    await assert.rejects(m.call({ task, output, tier: "review-3" }), /has no price for review-3.*Nothing was charged/, String(bad));
    assert.deepEqual(m.caps, [], String(bad));
    malformed.push(m);
  }
  const high = setup({ list: { ...LIST, tiers: { ...LIST.tiers, review: { price: "$9.00" } } } });
  await assert.rejects(high.call({ task, output }), /above the most this version.*Nothing was charged/);
  assert.deepEqual(high.caps, []);
  assert.ok(PRICE_CEILINGS.review < 9_000_000);
  const plusHigh = setup({ list: { ...LIST, tiers: { ...LIST.tiers, "review-3": { price: "$0.20", price_with_one_stronger_model: "$1.50" } } } });
  await assert.rejects(plusHigh.call({ task, output, tier: "review-3", panel: ["claude-opus-5-5", "openai/gpt-6-astra", "google/gemini-4-neon"] }), /with one stronger model at \$1\.50, above the most.*Nothing was charged/);
  assert.deepEqual(plusHigh.caps, []);
  for (const s of [down, missing, high, plusHigh, ...malformed]) assert.equal(s.posts.length, 0, "no review request was sent");
});

test("a daily limit of 0 is refused before the price list is read", async () => {
  const s = setup({ limit: "0" });
  await assert.rejects(s.call({ task, output, tier: "review-3" }), /Paid calls are turned off.*Nothing was charged/);
  assert.equal(s.gets.length + s.posts.length, 0);
  assert.deepEqual(s.caps, []);
});

test("review-3: two stronger models in one set of a list of sets, or a list that doesn't name the stronger models, are refused", async () => {
  const two = setup();
  await assert.rejects(two.call({ task, output, tier: "review-3", panel: [["claude-opus-5-5", "openai/gpt-6-sol", "google/gemini-4-neon"], ["claude-fable-5-2", "openai/gpt-6-astra", "google/gemini-4-neon"]] }), /at most one such model.*no review was sent, and nothing was charged/);
  const unnamed = setup({ list: { tiers: LIST.tiers } });
  await assert.rejects(unnamed.call({ task, output, tier: "review-3", panel: ["claude-opus-5-5", "openai/gpt-6-astra", "google/gemini-4-neon"] }), /doesn't say which models are priced above Opus.*Nothing was charged/);
  for (const s of [two, unnamed]) {
    assert.deepEqual(s.caps, []);
    assert.equal(s.posts.length, 0);
  }
  // with no panel, the standard price needs no list of stronger models
  const plain = setup({ list: { tiers: LIST.tiers } });
  await assert.rejects(plain.call({ task, output, tier: "review-3" }), /busy/);
  assert.deepEqual(plain.caps, [200_000]);
});

test("review-3-pro: free, bad panels and no wallet or team are refused before anything is read or sent", async () => {
  const s = setup();
  await assert.rejects(s.call({ task, output, tier: "review-3-pro", free: true }), /no free allowance.*Nothing was charged/);
  const none = setup({ key: null });
  await assert.rejects(none.call({ task, output, tier: "review-3-pro" }), /no wallet or team allowance.*Nothing was charged/);
  assert.equal(none.gets.length + none.posts.length, 0);
  assert.deepEqual(none.caps, []);
  await assert.rejects(s.call({ task, output, tier: "review-3-pro", panel: ["claude-fable-5-2", "openai/gpt-6-astra"] }), /3 model ids from 3 different AI companies/);
  await assert.rejects(s.call({ task, output, tier: "review-3-pro", panel: ["claude-fable-5-2", "claude-opus-5-5", "openai/gpt-6-astra"] }), /3 different AI companies/);
  assert.equal(s.gets.length + s.posts.length, 0);
});

test("a team review reads no price and pays nothing from the wallet", async () => {
  const s = setup({ team: true });
  await assert.rejects(s.call({ task, output, tier: "review-3-pro" }), /busy|team/i);
  assert.equal(s.gets.length, 0);
  assert.deepEqual(s.caps, []);
  assert.ok(s.posts[0].url.endsWith("/team/review-3-pro"), s.posts[0]?.url);
});
