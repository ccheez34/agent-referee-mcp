// The spend cap's pure parts: the price file, the request built from a list, the hold and the settle (design v0.6).
import { test } from "node:test";
import assert from "node:assert/strict";
import { parsePrices, buildAnthropicRequest, holdAnthropic, settleAnthropic, duplicateKey, staleReason, RequestRefused, toMicro } from "../src/spendcap.mjs";

const NOW = Date.parse("2026-12-18T12:00:00Z");
const PRICES = {
  format: "model-prices-v1",
  version: "2026-12-18a",
  providers: {
    anthropic: {
      models: {
        "claude-haiku-5-5": { input: 0.1, output: 0.5, cache_write: 0.125, cache_read: 0.01, long_prompt: { over_tokens: 100000, input: 0.5, output: 2.5, cache_write: 0.625, cache_read: 0.05 }, priced_on: "2026-12-10" },
        "claude-opus-5-5": { input: 4, output: 20, cache_write: 5, cache_read: 0.4, priced_on: "2026-12-10" },
        "claude-old": { input: 1, output: 1, cache_write: 1, cache_read: 1, priced_on: "2026-10-01" },
        "claude-ending": { input: 1, output: 1, cache_write: 1, cache_read: 1, priced_on: "2026-12-10", valid_until: "2026-12-17" },
        "claude-eu": { input: 1, output: 1, cache_write: 1, cache_read: 1, priced_on: "2026-12-10", global_region: false },
      },
      web_search: { version: "web_search_20250305", per_search: 0.01, search_result_tokens: 30000, max_passes: 10, max_tokens_caps_request: false, one_search_a_pass: false, priced_on: "2026-12-10" },
      forced_fields: { service_tier: "standard_only" },
    },
  },
};
const prices = parsePrices(JSON.stringify(PRICES));
const opts = { maxTokensCeiling: 8000, maxUsesCeiling: 5, nowMs: NOW };
const ask = (o) => JSON.stringify({ model: "claude-haiku-5-5", max_tokens: 100, messages: [{ role: "user", content: "hi" }], ...o });
const refused = (o, re) => assert.throws(() => buildAnthropicRequest(typeof o === "string" ? o : ask(o), prices, opts), (e) => e instanceof RequestRefused && re.test(e.message), re.toString());

test("the price file: checked whole, every problem named", () => {
  assert.equal(prices.version, "2026-12-18a");
  assert.match(prices.sha256, /^[0-9a-f]{64}$/);
  const bad = structuredClone(PRICES);
  bad.providers.anthropic.models["claude-opus-5-5"].output = -1;
  delete bad.providers.anthropic.web_search.max_passes;
  bad.providers.anthropic.forced_fields = { max_tokens: 99999 };
  assert.throws(() => parsePrices(JSON.stringify(bad)), (e) => /output must be/.test(e.message) && /max_passes/.test(e.message) && /forced_fields\.max_tokens/.test(e.message));
  assert.throws(() => parsePrices('{"format":"model-prices-v1","format":"x"}'), /twice/);
  assert.throws(() => parsePrices("{"), /valid JSON/);
});

test("old prices or prices past their last day are refused", () => {
  assert.equal(staleReason(PRICES.providers.anthropic.models["claude-opus-5-5"], NOW, "x"), null);
  refused({ model: "claude-old" }, /more than 45 days ago/);
  refused({ model: "claude-ending" }, /held until 2026-12-17/);
  assert.equal(staleReason({ priced_on: "2026-12-10", valid_until: "2026-12-18" }, NOW, "x"), null, "the last day itself is still good");
});

test("an unpriced model is refused, never priced at nothing", () => {
  refused({ model: "claude-sonnet-5-5" }, /isn't in the approved price file/);
  refused({ model: 7 }, /isn't in the approved price file/);
});

test("max_tokens is required and capped", () => {
  refused({ max_tokens: undefined }, /max_tokens is required/);
  refused({ max_tokens: 8001 }, /from 1 to 8000/);
  refused({ max_tokens: 0 }, /from 1 to 8000/);
});

test("fields that change the price are refused by name, or set by the gate", () => {
  for (const k of ["stream", "service_tier", "inference_geo", "speed", "metadata", "container", "mcp_servers"]) refused({ [k]: "x" }, new RegExp(`"${k}" isn't allowed`));
  const r = buildAnthropicRequest(ask({}), prices, opts);
  assert.equal(r.body.service_tier, "standard_only", "set even when the caller leaves it out");
  assert.equal(JSON.parse(r.text).service_tier, "standard_only");
});

test("refused at every depth: images, documents, search blocks, odd keys, long cache", () => {
  refused({ messages: [{ role: "user", content: [{ type: "image", source: {} }] }] }, /"image" block isn't allowed/);
  refused({ messages: [{ role: "user", content: [{ type: "document", source: {} }] }] }, /"document" block/);
  refused({ messages: [{ role: "user", content: [{ type: "tool_result", tool_use_id: "a", content: [{ type: "image" }] }] }] }, /only text is allowed inside a tool's result/);
  refused({ messages: [{ role: "assistant", content: [{ type: "web_search_tool_result" }] }] }, /until a probe/);
  refused({ messages: [{ role: "user", content: [{ type: "text", text: "a", citations: [] }] }] }, /citations isn't allowed/);
  refused({ messages: [{ role: "user", content: [{ type: "text", text: "a", cache_control: { type: "ephemeral", ttl: "1h" } }] }] }, /only "5m" is priced/);
  refused({ system: [{ type: "text", text: "a", cache_control: { type: "ephemeral", extra: 1 } }] }, /cache_control\.extra/);
  refused({ messages: [{ role: "user", content: [{ type: "tool_use", id: "a", name: "b", input: {} }] }] }, /"tool_use" block isn't allowed/);
  refused({ messages: [{ role: "system", content: "x" }] }, /role must be/);
  refused({ output_config: { effort: "high", format: { type: "json_schema" } } }, /output_config\.format/);
});

test("a key named twice is refused, at any depth", () => {
  refused('{"model":"claude-haiku-5-5","max_tokens":100,"max_tokens":9000,"messages":[{"role":"user","content":"hi"}]}', /"max_tokens" twice/);
  refused('{"model":"claude-haiku-5-5","max_tokens":100,"messages":[{"role":"user","content":"hi","role":"user"}]}', /"role" twice/);
  assert.equal(duplicateKey('{"a":"x\\"y","b":{"a":1},"c":[{"a":1},{"a":2}]}'), null, "the same key in different objects, and escaped quotes, are fine");
  assert.equal(duplicateKey('{"a\\u0062":1,"ab":2}'), "ab", "a key spelled with an escape is the same key");
});

test("thinking stays inside max_tokens; effort is allowed alone", () => {
  refused({ thinking: { type: "enabled", budget_tokens: 2000 } }, /less than max_tokens/);
  const r = buildAnthropicRequest(ask({ max_tokens: 4000, thinking: { type: "enabled", budget_tokens: 2000 }, output_config: { effort: "low" } }), prices, opts);
  assert.deepEqual(r.body.thinking, { type: "enabled", budget_tokens: 2000 });
  assert.deepEqual(r.body.output_config, { effort: "low" });
  refused({ thinking: { type: "adaptive", budget_tokens: 2000 } }, /goes with "enabled" only/);
});

test("tools: the caller's own, and the one pinned web search with max_uses", () => {
  const own = { name: "lookup", input_schema: { type: "object" } };
  assert.equal(buildAnthropicRequest(ask({ tools: [own] }), prices, opts).search, null);
  refused({ tools: [{ type: "code_execution_20250825", name: "code" }] }, /runs on the provider's side/);
  refused({ tools: [{ type: "web_search_20260101", name: "web_search", max_uses: 1 }] }, /isn't allowed/);
  refused({ tools: [{ type: "web_search_20250305", name: "web_search" }] }, /max_uses is required/);
  refused({ tools: [{ type: "web_search_20250305", name: "web_search", max_uses: 6 }] }, /from 1 to 5/);
  refused({ tools: [{ type: "web_search_20250305", name: "web_search", max_uses: 1 }, { type: "web_search_20250305", name: "web_search", max_uses: 1 }] }, /Only one web search/);
  const r = buildAnthropicRequest(ask({ tools: [own, { type: "web_search_20250305", name: "web_search", max_uses: 3 }] }), prices, opts);
  assert.deepEqual(r.search, { max_uses: 3 });
});

test("caching is seen wherever it is asked for", () => {
  assert.equal(buildAnthropicRequest(ask({}), prices, opts).cached, false);
  assert.equal(buildAnthropicRequest(ask({ system: [{ type: "text", text: "s", cache_control: { type: "ephemeral" } }] }), prices, opts).cached, true);
  assert.equal(buildAnthropicRequest(ask({ messages: [{ role: "user", content: [{ type: "tool_result", tool_use_id: "a", content: [{ type: "text", text: "r", cache_control: { type: "ephemeral", ttl: "5m" } }] }] }] }), prices, opts).cached, true);
});

const M = prices.anthropic.models;
const WS = prices.anthropic.web_search;
const h = (model, n, more = {}) => holdAnthropic({ bytes: 8192, maxTokens: 8000, search: n ? { max_uses: n } : null, cached: false }, M[model], { ...WS, ...more }).micro / 1e6;

test("the hold matches design v0.6's table to the cent (several searches in one pass, SC-16)", () => {
  const cents = (x) => Math.round(x * 100) / 100;
  assert.deepEqual([1, 3, 5].map((n) => cents(h("claude-haiku-5-5", n))), [0.57, 0.86, 1.15]);
  assert.deepEqual([1, 3, 5].map((n) => cents(h("claude-haiku-5-5", n, { max_tokens_caps_request: true }))), [0.25, 0.54, 0.83]);
  assert.deepEqual([1, 3, 5].map((n) => cents(h("claude-opus-5-5", n))), [4.5, 6.68, 8.86]);
  assert.deepEqual([1, 3, 5].map((n) => cents(h("claude-opus-5-5", n, { max_tokens_caps_request: true }))), [1.91, 4.09, 6.27]);
  assert.ok(h("claude-haiku-5-5", 3) < 1 && h("claude-haiku-5-5", 4) > 1, "a seat's $1.00 takes Haiku with 3 searches, not 4");
});

test("the hold: no search, the long price by the whole bound, caching, a region at 1.1", () => {
  const plain = holdAnthropic({ bytes: 8192, maxTokens: 8000, search: null, cached: false }, M["claude-opus-5-5"], WS);
  assert.equal(plain.micro, toMicro(((8192 + 1000) * 4 + 8000 * 20) / 1e6));
  const shortPrompt = holdAnthropic({ bytes: 2000, maxTokens: 8000, search: { max_uses: 1 }, cached: false }, M["claude-haiku-5-5"], WS);
  assert.equal(shortPrompt.long, true, "a short prompt whose whole bound passes the line is priced long");
  assert.equal(holdAnthropic({ bytes: 2000, maxTokens: 100, search: null, cached: false }, M["claude-haiku-5-5"], WS).long, false);
  const c = holdAnthropic({ bytes: 1000, maxTokens: 100, search: null, cached: true }, M["claude-opus-5-5"], WS);
  assert.equal(c.micro, toMicro((2000 * 5 + 100 * 20) / 1e6), "the cache-write rate where caching is asked for");
  const eu = holdAnthropic({ bytes: 1000, maxTokens: 1000, search: null, cached: false }, M["claude-eu"], WS);
  assert.equal(eu.micro, toMicro(((2000 + 1000) / 1e6) * 1.1));
  const one = holdAnthropic({ bytes: 8192, maxTokens: 8000, search: { max_uses: 5 }, cached: false }, M["claude-opus-5-5"], { ...WS, one_search_a_pass: true });
  assert.ok(one.micro < h("claude-opus-5-5", 5) * 1e6, "one search a pass, once a probe shows it, holds less");
});

test("the hold is an upper bound: a sum over the passes never passes it, 0 to 5 searches", () => {
  for (const capped of [false, true])
    for (let n = 0; n <= 5; n++) {
      const P = WS.max_passes;
      const B = 8192 + 1000;
      let inTok = 0;
      let outTok = 0;
      let words = 0;
      for (let p = 1; p <= P; p++) {
        const first = p === 1 ? 0 : n; // the worst case: every search asked for in the first pass, read by every later one
        // capped: the whole request writes 8000 at most, worst in its first pass, read again by every later one
        const out = capped ? (p === 1 ? 8000 : 0) : 8000;
        inTok += B + first * WS.search_result_tokens + words;
        words += out;
        outTok += out;
      }
      const real = (inTok * 4 + outTok * 20) / 1e6 + n * 0.01;
      const held = holdAnthropic({ bytes: 8192, maxTokens: 8000, search: n ? { max_uses: n } : null, cached: false }, M["claude-opus-5-5"], { ...WS, max_tokens_caps_request: capped }).micro / 1e6;
      if (n) assert.ok(real <= held + 1e-9, `${n} searches, capped ${capped}: ${real} > ${held}`);
    }
});

test("the settle: the usage block, iterations, searches, and what nobody priced", () => {
  const s = settleAnthropic({ input_tokens: 1000, output_tokens: 500, cache_creation_input_tokens: 200, cache_read_input_tokens: 300 }, "claude-opus-5-5", prices);
  assert.equal(s.micro, toMicro((1000 * 4 + 500 * 20 + 200 * 5 + 300 * 0.4) / 1e6));
  assert.deepEqual(s.alarms, []);
  const long = settleAnthropic({ input_tokens: 150000, output_tokens: 10 }, "claude-haiku-5-5", prices);
  assert.equal(long.micro, toMicro((150000 * 0.5 + 10 * 2.5) / 1e6), "the long price by the reply's own input");
  const it = settleAnthropic({ input_tokens: 10, output_tokens: 10, iterations: [{ type: "message", input_tokens: 1000, output_tokens: 100 }, { type: "message", input_tokens: 2000, output_tokens: 100 }] }, "claude-opus-5-5", prices);
  assert.equal(it.micro, toMicro((3000 * 4 + 200 * 20) / 1e6), "the larger of the top line and the sum of iterations");
  assert.match(settleAnthropic({ input_tokens: 1, iterations: [{ type: "compaction", input_tokens: 1 }] }, "claude-opus-5-5", prices).alarms.join(), /kind "compaction"/);
  assert.match(settleAnthropic({ input_tokens: 1, iterations: [{ model: "claude-sonnet-5-5", input_tokens: 1 }] }, "claude-opus-5-5", prices).alarms.join(), /isn't priced/);
  const ws = settleAnthropic({ input_tokens: 0, output_tokens: 0, server_tool_use: { web_search_requests: 3 } }, "claude-opus-5-5", prices, { searchAllowed: 2 });
  assert.equal(ws.micro, 30000);
  assert.match(ws.alarms.join(), /3 searches, more than the 2 allowed/);
  assert.match(settleAnthropic({ input_tokens: 1, cache_creation: { ephemeral_1h_input_tokens: 5 } }, "claude-opus-5-5", prices).alarms.join(), /hour-long/);
  assert.match(settleAnthropic({ input_tokens: 1, service_tier: "priority" }, "claude-opus-5-5", prices, { expected: { service_tier: "standard" } }).alarms.join(), /not "standard"/);
  assert.match(settleAnthropic({ input_tokens: "lots" }, "claude-opus-5-5", prices).alarms.join(), /isn't a count/);
  assert.match(settleAnthropic({ input_tokens: 1, server_tool_use: { web_fetch_requests: 1 } }, "claude-opus-5-5", prices).alarms.join(), /web fetches/);
});
