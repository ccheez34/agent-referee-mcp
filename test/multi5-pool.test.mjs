// 0.8.2: review-5x3 and review-5x3-max on sealed_review, and pool "restart" (a seat's own restart pool on the team
// allowance, member <member>-r). Against a mocked client: each team call's member header is read
// from the fetch the tools hand the client, as the service would see it.
import { test } from "node:test";
import assert from "node:assert/strict";
import { tempDir } from "./helpers.mjs";
import { createTools, MULTI_PIECES } from "../src/tools.mjs";
import { Budget, ReceiptStore } from "../src/store.mjs";

const TOKEN = "team-token-for-tests-" + "x".repeat(24);
const task = "Review the three parts: every claim must match the code, and the tests must cover each refusal.";
const pieces3 = [{ name: "code", text: "a" }, { name: "tests", text: "b" }, { text: "c" }];

async function tools({ team = { member: "3.0", token: TOKEN }, privateKey } = {}) {
  const dir = await tempDir();
  const calls = [];
  const seen = [];
  const baseFetch = async (input, init) => {
    seen.push({ url: String(input), member: new Headers(init?.headers).get("x-team-member"), token: new Headers(init?.headers).get("x-team-token") });
    return new Response("{}", { status: 200 });
  };
  const t = createTools({
    config: { publicKeys: [], dailyLimitMicro: 1_000_000, url: "https://example.invalid", ...(team ? { team } : {}), ...(privateKey ? { privateKey } : {}) },
    baseFetch,
    makeClient: ({ fetch }) => ({
      _call: async (method, path, body) => {
        await fetch(`https://example.invalid${path}`, { method });
        calls.push({ method, path, body });
        if (path === "/team/allowance") return { team: { usable_now: "$3.00", group: "restart-3.0", group_left: "$3.00", group_total: "$3.00" }, prices: {} };
        const tier = path.slice("/team/".length);
        return { review_id: "r-1", tier, result: { verdict: "pass", unanimous: true, tally: { pass: 5 } }, votes: [], receipt: { payload: { review_id: "r-1", funding: "team", payer: null } }, team: { usable_now: "$2.50" } };
      },
      verifyReview: async () => ({ ok: true, problems: [], trusts: [] }),
    }),
    makePayingFetch: async () => assert.fail("nothing is paid in these tests"),
    budget: new Budget({ dir, dailyLimitMicro: 1_000_000 }),
    receipts: new ReceiptStore({ dir }),
  });
  const byName = (n) => t.find((x) => x.name === n)?.handler;
  const tiers = t.find((x) => x.name === "sealed_review")?.inputSchema?.properties?.tier?.enum ?? [];
  return { review: byName("sealed_review"), allowance: byName("team_allowance"), calls, seen, tiers };
}
const quiet = { progress: () => {} };

test("review-5x3 and review-5x3-max go to their team routes with exactly 3 pieces and no panel", async () => {
  for (const tier of ["review-5x3", "review-5x3-max"]) {
    const { review, calls, seen } = await tools();
    const r = await review({ task, tier, pieces: pieces3 }, quiet);
    assert.equal(r.verdict, "pass");
    assert.equal(calls.length, 1);
    assert.equal(calls[0].path, `/team/${tier}`);
    assert.deepEqual(calls[0].body.pieces, pieces3);
    assert.equal(calls[0].body.panel, undefined);
    assert.equal(seen[0].member, "3.0");
  }
});

test("review-5x3 and review-5x3-max are refused before anything is sent: no team, a panel, 2 pieces, output, free, effort", async () => {
  const t1 = await tools({ team: null, privateKey: "0x" + "1".repeat(64) });
  await assert.rejects(t1.review({ task, tier: "review-5x3", pieces: pieces3 }, quiet), /team allowances only while the service tests it.*Nothing was charged/);
  const t2 = await tools();
  await assert.rejects(t2.review({ task, tier: "review-5x3-max", pieces: pieces3, panel: "rotate" }, quiet), /leave panel out.*Nothing was charged/);
  await assert.rejects(t2.review({ task, tier: "review-5x3", pieces: pieces3.slice(0, 2) }, quiet), /exactly 3 pieces/);
  await assert.rejects(t2.review({ task, tier: "review-5x3", output: "x" }, quiet), /takes the work as pieces/);
  await assert.rejects(t2.review({ task, tier: "review-5x3", pieces: pieces3, free: true }, quiet), /paid only/);
  for (const tier of ["review-5x3", "review-5x3-max"]) await assert.rejects(t2.review({ task, tier, pieces: pieces3, effort: "high" }, quiet), /effort is for the single review.*Nothing was sent or charged/);
  assert.equal(t1.calls.length + t2.calls.length, 0);
});

test('pool "restart" sends the seat\'s restart name (3.0-r) on every tier sealed_review offers, with the token unchanged', async () => {
  const { review, calls, seen, tiers } = await tools();
  assert.deepEqual(tiers, ["review", "review-3", "review-3-pro", "review-5", "review-3x2", "review-3x3", "review-5x3", "review-5x3-max"]);
  for (const tier of tiers) {
    const n = MULTI_PIECES[tier];
    await review({ task, tier, ...(n ? { pieces: pieces3.slice(0, n) } : { output: "x" }), pool: "restart" }, quiet);
  }
  assert.deepEqual(calls.map((c) => c.path), tiers.map((tier) => `/team/${tier}`));
  assert.deepEqual(seen.map((s) => s.member), tiers.map(() => "3.0-r"));
  assert.ok(seen.every((s) => s.token === TOKEN));
  const without = await tools();
  await without.review({ task, output: "x" }, quiet);
  assert.equal(without.seen[0].member, "3.0");
});

test('pool "restart" is refused before anything is sent: no team, free: true, a member already ending in -r, a name too long, an unknown pool', async () => {
  const t1 = await tools({ team: null });
  await assert.rejects(t1.review({ task, output: "x", pool: "restart" }, quiet), /no team allowance.*Nothing was charged/);
  const t2 = await tools();
  await assert.rejects(t2.review({ task, output: "x", pool: "restart", free: true }, quiet), /can't go with free: true/);
  const t3 = await tools({ team: { member: "3.0-r", token: TOKEN } });
  await assert.rejects(t3.review({ task, output: "x", pool: "restart" }, quiet), /already a restart name/);
  await assert.rejects(t3.allowance({ pool: "restart" }), /already a restart name.*Nothing was charged/);
  const t4 = await tools({ team: { member: "a".repeat(31), token: TOKEN } });
  await assert.rejects(t4.review({ task, output: "x", pool: "restart" }, quiet), /longer than 32 characters/);
  await assert.rejects(t2.review({ task, output: "x", pool: "shared" }, quiet), /pool must be one of: "restart"/);
  await assert.rejects(t2.allowance({ pool: "shared" }), /pool must be one of: "restart"/);
  await assert.rejects(t4.allowance({ pool: "restart" }), /longer than 32 characters.*Nothing was charged/);
  assert.equal(t1.calls.length + t2.calls.length + t3.calls.length + t4.calls.length, 0);
});

test("without a team allowance, team_allowance isn't listed (so its no-team guard is never reached through the server)", async () => {
  const t = await tools({ team: null });
  assert.equal(t.allowance, undefined);
});

test('team_allowance with pool "restart" reads the restart pool, and says so', async () => {
  const { allowance, seen } = await tools();
  const r = await allowance({ pool: "restart" });
  assert.equal(seen[0].member, "3.0-r");
  assert.match(r.summary, /member 3\.0-r \(the restart pool\)/);
  const plain = await tools();
  const p = await plain.allowance({});
  assert.equal(plain.seen[0].member, "3.0");
  assert.match(p.summary, /member 3\.0:/);
});
