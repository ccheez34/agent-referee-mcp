// 0.8.3: team review calls wait up to REVIEW_WAIT_MS (660 s) for the service's answer. Node's own fetch gives up after
// 300 s (undici's headersTimeout), which is where the five-reviewer tiers died on large input (the team's D464).
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer as http } from "node:http";
import { REVIEW_WAIT_MS, makeLongFetch, makeTeamFetch } from "../src/tools.mjs";

const TOKEN = "team-token-for-tests-" + "x".repeat(24);

test("REVIEW_WAIT_MS is 660 s (the service's 600 s budget, its 630 s lease and room for the answer), and makeLongFetch gives undici's Agent that wait for the answer and its body", async () => {
  assert.equal(REVIEW_WAIT_MS, 660_000);
  const made = [];
  const sent = [];
  class Agent { constructor(o) { made.push(o); } }
  const fetch = async (input, init) => (sent.push({ input, init }), new Response("{}"));
  const f = await makeLongFetch({ load: async () => ({ fetch, Agent }) });
  await f("https://agentreferee.ai/team/review", { method: "POST", headers: { a: "1" } });
  assert.deepEqual(made, [{ headersTimeout: 660_000, bodyTimeout: 660_000 }]);
  assert.ok(sent[0].init.dispatcher instanceof Agent);
  assert.equal(sent[0].init.method, "POST");
  assert.deepEqual(sent[0].init.headers, { a: "1" });
});

test("makeTeamFetch: review calls (/team/review and /team/review-...) go through the long fetch, made once; nothing else does", async () => {
  const seen = [];
  const base = async (url) => (seen.push(["base", String(url)]), new Response("{}"));
  const long = async (url, init) => (seen.push(["long", String(url), init.headers.get("x-team-token"), init.redirect]), new Response("{}"));
  let made = 0;
  const f = makeTeamFetch({ member: "S1", token: TOKEN }, "https://agentreferee.ai", base, async () => (made++, long));
  for (const u of ["/team/review", "/team/review-5x3-max", "/team/review-3x2?x=1", "/team/allowance", "/team/reviewer", "/team/judge/review", "/reviewers", "/review"])
    await f("https://agentreferee.ai" + u, {});
  await f("https://elsewhere.example/team/review", {});
  assert.deepEqual(seen, [
    ["long", "https://agentreferee.ai/team/review", TOKEN, "error"],
    ["long", "https://agentreferee.ai/team/review-5x3-max", TOKEN, "error"],
    ["long", "https://agentreferee.ai/team/review-3x2?x=1", TOKEN, "error"],
    ["base", "https://agentreferee.ai/team/allowance"],
    ["base", "https://agentreferee.ai/team/reviewer"],
    ["base", "https://agentreferee.ai/team/judge/review"],
    ["base", "https://agentreferee.ai/reviewers"],
    ["base", "https://agentreferee.ai/review"],
    ["base", "https://elsewhere.example/team/review"],
  ]);
  assert.equal(made, 1);
});

test("the real undici pair: an answer slower than the wait fails, the same answer within it arrives", async () => {
  const slow = http((req, res) => setTimeout(() => res.end(JSON.stringify({ ok: true })), 2500));
  await new Promise((r) => slow.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${slow.address().port}/team/review`;
  try {
    const short = await makeLongFetch({ waitMs: 500 }); // undici checks its timers about once a second
    await assert.rejects(short(url, { method: "POST", body: "{}" }), (e) => e.cause?.code === "UND_ERR_HEADERS_TIMEOUT");
    const long = await makeLongFetch({ waitMs: 6000 });
    const res = await long(url, { method: "POST", body: "{}" });
    assert.deepEqual(await res.json(), { ok: true });
  } finally {
    slow.closeAllConnections?.();
    slow.close();
  }
});

test("a failed load of the long fetch isn't kept: that call fails, the next review call tries again (build 4)", async () => {
  let tries = 0;
  const long = async () => new Response("{}");
  const f = makeTeamFetch({ member: "S1", token: TOKEN }, "https://agentreferee.ai", async () => assert.fail("base"), async () => {
    tries++;
    if (tries === 1) throw new Error("Cannot find package 'undici'");
    return long;
  });
  await assert.rejects(f("https://agentreferee.ai/team/review", {}), /undici/);
  assert.equal((await f("https://agentreferee.ai/team/review", {})).status, 200);
  await f("https://agentreferee.ai/team/review-3x3", {});
  assert.equal(tries, 2, "loaded again once, then kept");
});
