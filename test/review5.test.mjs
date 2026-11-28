// review-5 in the MCP: the route, the paid-only and panel guards before anything is sent, and the receipt check
// (the client's review-5 checks) on a vector from the server's own code (5.0's review5-vectors.json, f1e49a462ce2).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildTools, loadConfig } from "../src/server.mjs";
import { PRICES } from "../src/tools.mjs";

const V = JSON.parse(readFileSync(new URL("./review5-vectors.json", import.meta.url), "utf8"));
const TEST_TOKEN = "test-token-not-a-secret-".padEnd(40, "x");
const ok = V.cases.find((c) => c.id === "valid-pass");

function setup({ teamOn = true, wallet = false, reply, status = 200, save = false } = {}) {
  const sent = [];
  const baseFetch = async (input, init = {}) => {
    const url = typeof input === "string" ? input : input.url;
    sent.push({ url, method: init.method, member: new Headers(init.headers).get("x-team-member"), body: init.body ? JSON.parse(init.body) : null });
    const r = reply ? reply(url) : { result: ok.receipt.payload.result, receipt: ok.receipt };
    return new Response(JSON.stringify(r), { status, headers: { "content-type": "application/json" } });
  };
  const env = { AGENT_REFEREE_PUBLIC_KEYS: V.public_key, AGENT_REFEREE_DATA_DIR: mkdtempSync(join(tmpdir(), "ar5-")), AGENT_REFEREE_SAVE_RECEIPTS: save ? "true" : "false" };
  if (wallet) env.AGENT_REFEREE_PRIVATE_KEY = "0x" + "1".repeat(64); // a test value, never a real key
  if (teamOn) Object.assign(env, { AGENT_REFEREE_TEAM_MEMBER: "core-test", AGENT_REFEREE_TEAM_TOKEN: TEST_TOKEN });
  const tools = buildTools(loadConfig(env), { baseFetch });
  const t = tools.find((x) => x.name === "sealed_review");
  return { sent, call: (args) => t.handler(args, { progress: () => {} }), schema: t.inputSchema };
}
const base = { task: ok.given.task, output: ok.given.output, tier: "review-5" };

test("schema and price list name review-5", () => {
  const { schema } = setup();
  assert.ok(schema.properties.tier.enum.includes("review-5"));
  assert.equal(PRICES["review-5"], 350_000);
});

test("a team review-5 posts to /team/review-5 and the receipt's review-5 checks pass", async () => {
  const { sent, call } = setup();
  const r = await call(base);
  assert.equal(sent.length, 1);
  assert.ok(sent[0].url.endsWith("/team/review-5"), sent[0].url);
  assert.equal(sent[0].member, "core-test");
  const find = (x) => { if (x && typeof x === "object") { if (Array.isArray(x.problems)) return x.problems; for (const v of Object.values(x)) { const f = find(v); if (f) return f; } } return null; };
  // The vector is wallet-funded, so the one problem expected is the team-funding one: every review-5 check passed.
  assert.deepEqual(find(r), ['A team-allowance receipt should say "funding": "team" and name no payer.']);
  assert.match(JSON.stringify(r), /Verdict: pass \(4 pass, 1 needs_changes\)/);
});

test("free, no team allowance (with or without a wallet), and bad panels are refused with nothing sent", async () => {
  const five = ok.receipt.payload.reviewers.models;
  const cases = [
    [{ ...base, free: true }, true, /no free allowance/],
    [base, false, /team allowance only/],
    [{ ...base, panel: five.slice(0, 4) }, true, /5 model ids/],
    [{ ...base, panel: [...five.slice(0, 4), "openai/gpt-6-luna"] }, true, /5 different AI companies/],
    [{ ...base, tier: "review-3", panel: five }, true, /at most 3 model ids/],
  ];
  cases.push([base, "wallet", /team allowance only/]);
  for (const [args, teamOn, msg] of cases) {
    const { sent, call } = setup(teamOn === "wallet" ? { teamOn: false, wallet: true } : { teamOn });
    await assert.rejects(call(args), msg);
    assert.equal(sent.length, 0, JSON.stringify(args.panel ?? args.free ?? "no-team"));
  }
});

test("a flipped unanimous flag on the returned receipt is reported", async () => {
  const bad = structuredClone(ok.receipt);
  bad.payload.result.unanimous = !bad.payload.result.unanimous;
  const { call } = setup({ reply: () => ({ result: bad.payload.result, receipt: bad }) });
  assert.match(JSON.stringify(await call(base)), /unanimous flag/);
});

const CALLS = [
  { model: "claude-fable-5-2", try: 1, ms: 9120, outcome: "ok", input_tokens: 2195, output_tokens: 812, reasoning_tokens: 0 },
  { model: "openai/gpt-6-astra", try: 1, ms: 14800, outcome: "ok", input_tokens: 2210, output_tokens: 640, reasoning_tokens: 1900 },
];

test("a team review's reviewer calls are passed on and saved beside the receipt, never inside it", async () => {
  const { call } = setup({ save: true, reply: () => ({ review_id: ok.receipt.payload.review_id, result: ok.receipt.payload.result, receipt: ok.receipt, calls: CALLS }) });
  const r = await call(base);
  assert.deepEqual(r.calls, CALLS);
  assert.ok(r.calls_file && r.calls_file.endsWith(`calls-${ok.receipt.payload.review_id}.json`), r.calls_file);
  assert.deepEqual(JSON.parse(readFileSync(r.calls_file, "utf8")).calls, CALLS);
  const saved = JSON.parse(readFileSync(r.receipt_file, "utf8"));
  assert.equal(JSON.stringify(saved).includes("reasoning_tokens"), false, "calls never go in the receipt file");
  // Without calls from the service, nothing changes.
  const plain = await setup({ save: true }).call(base);
  assert.equal("calls" in plain, false);
});

test("a failed team review (502) still hands over the reviewer calls", async () => {
  const { call } = setup({ status: 502, reply: () => ({ error: "A reviewer failed; nothing was used.", calls: CALLS }) });
  await assert.rejects(call(base), (e) => {
    assert.deepEqual(e.details?.calls, CALLS);
    return true;
  });
});
