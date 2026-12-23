// The hosted MCP server with in-memory Durable Objects and a fake Agent Referee that signs real Ed25519 receipts.
import { test } from "node:test";
import assert from "node:assert/strict";
import { canonicalJson, sha256Hex } from "agent-referee-client";
import worker, { INSTRUCTIONS, ReviewJob, subjectOf, countryHintOf } from "../src/worker.mjs";
import { callerIdFor, errorKind } from "../src/job.mjs";
import { buildTools, SCOPE_NOTE } from "../src/tools.mjs";

const b64 = (b) => Buffer.from(b).toString("base64");
async function keypair() {
  const kp = await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]);
  return { kp, pub: b64(await crypto.subtle.exportKey("raw", kp.publicKey)) };
}
const good = await keypair();
const evil = await keypair();
const VERDICTS = ["pass", "needs_changes", "fail", "cannot_assess"];

async function signedReview({ task, output, tier, key = good, funding = "free", verdict = "pass" }) {
  const models = tier === "review-3" ? ["claude-opus-5-5", "openai/gpt-6-luna", "google/gemini-3.7-flash"] : ["claude-sonnet-5-5"];
  const votes = models.map((model) => ({ model, verdict, summary: "ok", problems: [] }));
  const tally = Object.fromEntries(VERDICTS.map((v) => [v, votes.filter((x) => x.verdict === v).length]));
  const payload = {
    type: "review",
    review_id: "rv_test",
    tier,
    funding,
    payer: null,
    task_sha256: await sha256Hex(task),
    output_sha256: await sha256Hex(output),
    reviewers: { models, decision_rule: tier === "review-3" ? "majority" : "single" },
    votes,
    result: { verdict, tally, unanimous: true },
  };
  const sig = await crypto.subtle.sign({ name: "Ed25519" }, key.kp.privateKey, new TextEncoder().encode(canonicalJson(payload)));
  return { payload, signature: b64(sig), public_key: key.pub };
}

/** Durable Object namespace in memory. Alarms due now run on their own; later ones (the 24 h cleanup) wait for run(). */
function jobs(env) {
  const objs = new Map();
  const ns = {
    objs,
    idFromName: (n) => n,
    get(id) {
      if (!objs.has(id)) {
        const d = new Map();
        const o = { alarmAt: null };
        const storage = {
          async get(k) { return structuredClone(d.get(k)); },
          async put(k, v) { if (typeof k === "object") for (const [kk, vv] of Object.entries(k)) d.set(kk, structuredClone(vv)); else d.set(k, structuredClone(v)); },
          async delete(k) { return d.delete(k); },
          async deleteAll() { d.clear(); },
          async setAlarm(t) {
            o.alarmAt = t;
            if (t - Date.now() < 1000) setTimeout(() => o.job.alarm(), 0);
          },
        };
        o.data = d;
        o.job = new ReviewJob({ storage }, env);
        objs.set(id, o);
      }
      const o = objs.get(id);
      return { fetch: (u, i) => o.job.fetch(new Request(u, i)) };
    },
  };
  return ns;
}

function fakeReferee(answer) {
  const calls = [];
  return {
    calls,
    async fetch(req) {
      const body = await req.json();
      calls.push({ url: req.url, headers: Object.fromEntries(req.headers), body });
      return answer(req, body);
    },
  };
}
const okAnswer = (opts = {}) => async (req, body) => {
  const tier = req.url.endsWith("review-3") ? "review-3" : "review";
  const receipt = await signedReview({ task: body.task, output: body.output, tier, ...opts });
  return new Response(JSON.stringify({ review_id: "rv_test", tier, result: receipt.payload.result, votes: receipt.payload.votes, receipt, free: { used_today: 1, per_day: 3, left_today: 2 } }), { status: 200, headers: { "content-type": "application/json" } });
};

function makeEnv(extra = {}, answer = okAnswer()) {
  const env = { INTERNAL_TOKEN: "t".repeat(40), EXTRA_PUBLIC_KEYS: good.pub, START_WAIT_MS: "2000", POLL_WAIT_MS: "2000", REFEREE_URL: "https://agentreferee.test", ...extra };
  env.REFEREE = fakeReferee(answer);
  env.JOBS = jobs(env);
  return env;
}

let nextId = 1;
async function rpc(env, method, params, { headers = {}, raw } = {}) {
  const body = raw ?? JSON.stringify({ jsonrpc: "2.0", id: nextId++, method, params });
  const res = await worker.fetch(new Request("https://mcp.test/mcp", { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...headers }, body }), env);
  const text = await res.text();
  return { status: res.status, headers: res.headers, body: text ? JSON.parse(text) : null };
}
const call = async (env, name, args, subject) => {
  const r = await rpc(env, "tools/call", { name, arguments: args, ...(subject ? { _meta: { "openai/subject": subject } } : {}) });
  return { ...r.body.result, data: r.body.result.structuredContent };
};
const work = { task: "Add 2 and 2 and give only the number.", output: "4" };

test("MCP basics: initialize, tools with explicit annotations, notifications accepted, other methods and origins refused", async () => {
  const env = makeEnv();
  const init = await rpc(env, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } });
  assert.equal(init.status, 200);
  assert.equal(init.headers.get("content-type"), "application/json");
  assert.equal(init.body.result.protocolVersion, "2025-06-18");
  assert.equal(init.body.result.serverInfo.name, "agent-referee");
  const list = (await rpc(env, "tools/list", {})).body.result.tools;
  assert.deepEqual(list.map((t) => t.name), ["start_review", "get_review", "verify_receipt"]);
  for (const t of list) for (const h of ["readOnlyHint", "destructiveHint", "openWorldHint"]) assert.equal(typeof t.annotations[h], "boolean", `${t.name} ${h}`);
  assert.equal(list[0].annotations.readOnlyHint, false, "start_review sends data out: not read-only");
  assert.equal(list[1].annotations.readOnlyHint, true);
  const note = await rpc(env, null, null, { raw: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) });
  assert.equal(note.status, 202);
  const get = await worker.fetch(new Request("https://mcp.test/mcp"), env);
  assert.equal(get.status, 405);
  const page = await worker.fetch(new Request("https://mcp.test/mcp", { headers: { accept: "text/html" } }), env);
  assert.equal(page.status, 405, "a browser still gets 405");
  assert.match(await page.text(), /not a web page/);
  assert.equal((await rpc(env, "ping", {}, { headers: { origin: "https://evil.example" } })).status, 403);
  const fromChatgpt = await rpc(env, "ping", {}, { headers: { origin: "https://chatgpt.com" } });
  assert.equal(fromChatgpt.status, 200);
  assert.equal(fromChatgpt.headers.get("access-control-allow-origin"), "https://chatgpt.com");
  assert.equal((await rpc(env, "ping", {}, { headers: { "mcp-protocol-version": "1999-01-01" } })).status, 400);
  assert.equal((await rpc(env, null, null, { raw: "x".repeat(70_000) })).status, 413);
  assert.equal((await worker.fetch(new Request("https://mcp.test/"), env)).status, 200);
});

test("start_review: a quick review comes back done in one call, checked, with the person's id passed on and the text deleted", async () => {
  const env = makeEnv();
  const r = await call(env, "start_review", work, "user-123");
  assert.equal(r.isError, undefined, JSON.stringify(r));
  assert.equal(r.data.status, "done");
  assert.equal(r.data.verdict, "pass");
  assert.equal(r.data.receipt.payload.funding, "free");
  assert.match(r.data.checked, /pinned key/);
  const sent = env.REFEREE.calls[0];
  assert.equal(sent.url, "https://agentreferee.test/internal/free/review");
  assert.equal(sent.headers["x-internal-auth"], "t".repeat(40));
  assert.equal(sent.headers["x-caller-id"], `chatgpt:${await callerIdFor(env, "user-123")}`, "only a keyed hash of the person's id is sent");
  assert.ok(!sent.headers["x-caller-id"].includes("user-123"));
  assert.deepEqual(Object.keys(sent.body).filter((k) => sent.body[k] !== undefined).sort(), ["output", "task"]);
  const [obj] = env.JOBS.objs.values();
  assert.equal(obj.data.has("input"), false, "the task and output are deleted once the review is done");
  assert.ok(!JSON.stringify([...obj.data.values()]).includes("user-123"), "the person's id isn't stored, only a hash");
  assert.ok(obj.alarmAt - Date.now() > 23 * 3600_000, "cleanup is scheduled about 24 h out");
  // The cleanup alarm deletes everything.
  obj.job.now = () => Date.now() + 25 * 3600_000;
  await obj.job.alarm();
  assert.equal(obj.data.size, 0);
});

test("start_review then get_review: the slow path, review-3, and only the same person can read it", async () => {
  const env = makeEnv({ START_WAIT_MS: "0" });
  const s = await call(env, "start_review", { ...work, tier: "review-3" }, "user-a");
  assert.equal(s.data.status, "queued");
  assert.match(s.data.next, /get_review/);
  const id = s.data.job_id;
  assert.match(id, /^[0-9a-f]{32}$/);
  const g = await call(env, "get_review", { job_id: id }, "user-a");
  assert.equal(g.data.status, "done", JSON.stringify(g.data));
  assert.equal(g.data.tier, "review-3");
  assert.equal(g.data.votes.length, 3);
  assert.equal(env.REFEREE.calls[0].url, "https://agentreferee.test/internal/free/review-3");
  assert.equal(g.data.attempted, undefined, "internal fields aren't shown");
  assert.equal((await call(env, "get_review", { job_id: id })).isError, true, "a job with an owner can't be read without an id");
  const other = await call(env, "get_review", { job_id: id }, "user-b");
  assert.equal(other.isError, true);
  assert.match(other.content[0].text, /No review with that job_id/);
  assert.equal((await call(env, "get_review", { job_id: "f".repeat(32) })).isError, true);
  assert.equal((await call(env, "get_review", { job_id: "nope" })).isError, true);
  assert.equal(env.REFEREE.calls.length, 1, "reading a result never starts another review");
});

test("an answer that doesn't check out isn't shown as a result", async () => {
  for (const [what, opts] of [["signed with another key", { key: evil }], ["not marked free", { funding: "paid" }]]) {
    const env = makeEnv({}, okAnswer(opts));
    const r = await call(env, "start_review", work);
    assert.equal(r.data.status, "failed", what);
    assert.ok(r.data.problems.length, what);
    assert.equal(r.data.verdict, undefined, what);
  }
  // A receipt about different text than was sent.
  const env = makeEnv({}, async (req, body) => okAnswer()(req, { ...body, output: "5" }));
  const r = await call(env, "start_review", work);
  assert.equal(r.data.status, "failed");
  assert.ok(r.data.problems.some((p) => /different output/.test(p)));
});

test("refusals and busy answers come back as clear failures; the free review isn't used", async () => {
  const limit = makeEnv({}, async () => new Response(JSON.stringify({ error: "You've used today's free single-reviewer reviews (3 per day per user)." }), { status: 429 }));
  const a = await call(limit, "start_review", work, "u");
  assert.equal(a.data.status, "failed");
  assert.match(a.data.error, /3 per day per user/);
  const busy = makeEnv({}, async () => new Response(JSON.stringify({ error: "busy", busy: true }), { status: 503, headers: { "retry-after": "30" } }));
  const b = await call(busy, "start_review", work);
  assert.deepEqual([b.data.busy, b.data.retry_after_seconds], [true, 30]);
  const wrong = makeEnv({}, async () => new Response(JSON.stringify({ error: "Wrong or missing internal token." }), { status: 401 }));
  assert.match((await call(wrong, "start_review", work)).data.error, /operator problem/);
  const down = makeEnv({}, async () => {
    throw new Error("network down");
  });
  assert.match((await call(down, "start_review", work)).data.error, /couldn.t be reached or didn.t answer in time/);
});

test("a failure keeps its kind only: text quoted by an AI company's error reaches no answer, no record and no log line", async () => {
  const MARK = "MARKER-7f3a-of-the-person's-text";
  const WORD = "MARKERword"; // letters only, as a name could be
  const marked = { task: `${MARK} task`, output: `${MARK} output` };
  const lines = [];
  const real = console.error;
  console.error = (...a) => lines.push(a.join(" "));
  try {
    const answers = [
      [async () => new Response(JSON.stringify({ error: `The reviewer said: can't read "${MARK}". Your free review wasn't used.` }), { status: 502 }), /couldn't complete the review \(server error 502\)\. Your free review wasn't used\.$/, "no"],
      [async () => new Response(JSON.stringify({ error: `upstream: ${MARK}` }), { status: 500 }), /server error 500\)\. It may have used/, "maybe"],
      [async () => new Response(JSON.stringify({ error: `upstream: ${MARK}`, busy: true }), { status: 503 }), /reviewers are busy\. It may have used/, "maybe"],
      [async () => { throw new TypeError(`bad header value ${MARK}`); }, /in time \(TypeError\)/, "maybe"],
      [async () => { throw Object.assign(new Error(MARK), { name: MARK }); }, /in time \(Error\)/, "maybe"],
      [async () => { throw Object.assign(new Error("x"), { name: WORD }); }, /in time \(Error\)/, "maybe"], // one plain word is no kind
      [async () => { throw new DOMException(MARK, "AbortError"); }, /in time \(AbortError\)/, "maybe"],
      // An answer that breaks when it is read: thrown inside the run, past the call's own net.
      [async () => ({ ok: true, get json() { throw new TypeError(MARK); } }), /couldn't be completed \(TypeError\)\. It may have used/, "maybe"],
      [async () => ({ ok: true, get json() { throw Object.assign(new Error(MARK), { name: WORD }); } }), /couldn't be completed \(Error\)\. It may have used/, "maybe"],
    ];
    for (const [answer, says, used] of answers) {
      const env = makeEnv({}, answer);
      const r = await call(env, "start_review", marked, "u");
      assert.match(r.data.error, says);
      assert.equal(r.data.free_review_used, used);
      const kept = JSON.stringify([...env.JOBS.objs.values()].map((o) => [...o.data]));
      assert.ok(!JSON.stringify(r).includes("MARKER") && !kept.includes("MARKER"), kept);
    }
    // A failure of this server's own, in the job and in a tool.
    const env = makeEnv({ START_WAIT_MS: "0" });
    const s = await call(env, "start_review", marked);
    const obj = env.JOBS.objs.get(s.data.job_id);
    await new Promise((r) => setTimeout(r, 20));
    obj.job.state.storage.get = async () => { throw new RangeError(MARK); };
    await obj.job.alarm();
    const broken = makeEnv();
    broken.JOBS.get = () => ({ fetch: async () => { throw new SyntaxError(MARK); } });
    await call(broken, "start_review", marked); // the person who sent the text gets the message back; the log doesn't
    // A name that is one plain word, and a thrown string: neither is a kind, so no word of either is kept.
    obj.job.state.storage.get = async () => { throw Object.assign(new Error("x"), { name: WORD }); };
    await obj.job.alarm();
    for (const thrown of [`${WORD} of the person`, Object.assign(new Error("x"), { name: WORD, stack: `${WORD}: x` }), `TypeError${WORD} of the person`, `Type${WORD}Error of the person`]) {
      broken.JOBS.get = () => ({ fetch: async () => { throw thrown; } });
      await call(broken, "start_review", marked);
    }
    // The second net: the log itself fails while a failure is being written down, so the request's own net is passed.
    console.error = (...a) => {
      if (!String(a[0]).startsWith("mcp receive failed")) throw Object.assign(new SyntaxError(MARK), { name: WORD });
      lines.push(a.join(" "));
    };
    broken.JOBS.get = () => ({ fetch: async () => { throw new RangeError(MARK); } });
    const last = await rpc(broken, "tools/call", { name: "start_review", arguments: marked });
    assert.equal(last.status, 500);
    assert.deepEqual(last.body.error, { code: -32603, message: "Internal error." });
    assert.ok(!JSON.stringify(last.body).includes("MARKER"));
  } finally {
    console.error = real;
  }
  assert.deepEqual(lines.splice(-1), ["mcp receive failed: Error"]); // neither its message nor its made-up name
  assert.deepEqual(lines, [
    "review job alarm: RangeError",
    "tool start_review failed unexpectedly: SyntaxError",
    "review job alarm: Error",
    "tool start_review failed unexpectedly",
    "tool start_review failed unexpectedly",
    "tool start_review failed unexpectedly", // no part of a longer word is taken for a kind
    // What stays possible: one word of a thrown string, where it ends in Error or Exception like an error's own name.
    `tool start_review failed unexpectedly: Type${WORD}Error`,
  ]);
});

test("a failure's kind is a name that ends in Error or Exception, at most 40 letters; anything else is plain Error", () => {
  for (const [i, pair] of [
    [new TypeError("x"), "TypeError"],
    [new Error("x"), "Error"],
    [new DOMException("x", "TimeoutError"), "TimeoutError"],
    [{ name: "DOMException" }, "DOMException"],
    [{ name: "Exception" }, "Exception"],
    [{ name: `${"A".repeat(31)}Exception` }, `${"A".repeat(31)}Exception`],
    [{ name: `${"A".repeat(32)}Error` }, "Error"], // too long
    [{ name: "Markerword" }, "Error"],
    [{ name: "ErrorOfThePerson" }, "Error"],
    [{ name: "Type Error" }, "Error"],
    [{ name: "TypeError\nnext" }, "Error"],
    [{ name: "Http2Error" }, "Error"],
    [{ name: "" }, "Error"],
    [{}, "Error"],
    ["TypeError", "Error"], // a thrown string has no name
    [null, "Error"],
    [undefined, "Error"],
    [{ get name() { throw new Error("x"); } }, "Error"],
  ].entries()) assert.equal(errorKind(pair[0]), pair[1], `case ${i}`);
  // The name is read once: what is tested is what is returned, and it is text.
  let reads = 0;
  const twoFaced = { name: { toString: () => (reads++ ? "MARKERword" : "TypeError") } };
  assert.equal(errorKind(twoFaced), "TypeError");
  assert.equal(reads, 1);
});

test("the id sent on for a person changes with the day (UTC), stays within it, and is never the raw id", async () => {
  const env = { INTERNAL_TOKEN: "t".repeat(40) };
  const at = (iso, who = "person-1") => callerIdFor(env, who, Date.parse(iso));
  const a = await at("2026-12-23T00:00:00Z");
  assert.equal(a, await at("2026-12-23T23:59:59Z"));
  assert.notEqual(a, await at("2026-12-24T00:00:00Z"));
  assert.notEqual(a, await at("2026-12-23T12:00:00Z", "person-2"));
  assert.match(a, /^[0-9a-f]{40}$/);
  assert.equal(await callerIdFor(env, null), null);
});

test("the day in a person's id is the job's own clock's day", async () => {
  const env = makeEnv();
  const day = Date.UTC(2031, 0, 2, 12); // another day than today's
  const handle = env.JOBS.get("job_clock"); // makes the job
  const obj = env.JOBS.objs.get("job_clock");
  obj.job.now = () => day;
  const res = await handle.fetch("https://job/start", { method: "POST", body: JSON.stringify({ id: "job_clock", tier: "review", task: work.task, output: work.output, subject: "person-1" }) });
  assert.equal(res.status, 200);
  const kept = obj.data.get("input").caller;
  assert.equal(kept, await callerIdFor(env, "person-1", day));
  assert.notEqual(kept, await callerIdFor(env, "person-1"));
});

test("a model's name is sent on only when it is shaped like one, so a refusal that names the models can't hand back a sentence", async () => {
  const MARK = "MARKER of the person";
  const env = makeEnv();
  for (const name of [MARK, "claude sonnet", "model\nnext", "-leading", "/leading", ".leading", "semi;colon", 'quote"d', "<tag>", "caf\u00e9", "a".repeat(81), "", " "]) {
    const r = await call(env, "start_review", { ...work, panel: [name] });
    assert.equal(r.isError, true, JSON.stringify(name));
    assert.match(r.content[0].text, /A model id has letters, digits and \. _ : \/ - only/);
    assert.ok(!JSON.stringify(r).includes("MARKER"), "the refusal doesn't repeat the name");
  }
  const three = await call(env, "start_review", { ...work, tier: "review-3", panel: ["claude-opus-5-5", "openai/gpt-6-luna", MARK] });
  assert.equal(three.isError, true);
  assert.equal(env.REFEREE.calls.length, 0); // nothing was sent
  assert.equal(env.JOBS.objs.size, 0); // and nothing kept
  // Names shaped like an id go on as they are, whether Agent Referee offers them or not.
  const shaped = ["claude-sonnet-5-5", "openai/gpt-6-luna", "google/gemini-3.7-flash", "Vendor/Model_1:free", "a".repeat(80), "7"];
  for (const name of shaped) {
    const e = makeEnv({}, async () => new Response(JSON.stringify({ error: `Not in the approved model pool: ${name}. Your free review wasn't used.` }), { status: 400 }));
    const r = await call(e, "start_review", { ...work, panel: [name] });
    assert.deepEqual(e.REFEREE.calls[0].body.panel, [name]);
    assert.equal(r.data.status, "failed");
    assert.equal(r.data.error, `Not in the approved model pool: ${name}. Your free review wasn't used.`); // Agent Referee's own words, kept
  }
});

test("a review interrupted mid-way is never sent twice", async () => {
  const env = makeEnv({ START_WAIT_MS: "0" });
  const s = await call(env, "start_review", work);
  const obj = env.JOBS.objs.get(s.data.job_id);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(env.REFEREE.calls.length, 1);
  // Simulate the object restarting mid-review: the job says attempted but isn't finished, and the alarm fires again.
  const job = await obj.job.state.storage.get("job");
  await obj.job.state.storage.put("job", { ...job, status: "running", attempted: true });
  await obj.job.state.storage.put("input", { task: work.task, output: work.output });
  await obj.job.alarm();
  assert.equal(env.REFEREE.calls.length, 1);
  const g = await call(env, "get_review", { job_id: s.data.job_id });
  assert.equal(g.data.status, "failed");
  assert.match(g.data.error, /interrupted/);
  assert.equal(obj.data.has("input"), false);
});

test("start_review refuses bad input, a paused server and a missing connection, before anything is sent", async () => {
  const env = makeEnv();
  for (const bad of [{ task: "short", output: "4" }, { ...work, output: "x".repeat(12001) }, { ...work, tier: "judge" }, { ...work, extra: 1 }, { ...work, panel: [1] }]) {
    const r = await call(env, "start_review", bad);
    assert.equal(r.isError, true, JSON.stringify(bad).slice(0, 80));
  }
  assert.match((await call(makeEnv({ REMOTE_PAUSED: "true" }), "start_review", work)).content[0].text, /paused/);
  assert.match((await call(makeEnv({ INTERNAL_TOKEN: "" }), "start_review", work)).content[0].text, /isn't connected/);
  assert.equal(env.REFEREE.calls.length, 0);
});

test("verify_receipt: valid, tampered, wrong text, and not a receipt", async () => {
  const env = makeEnv();
  const receipt = await signedReview({ ...work, tier: "review" });
  const ok = await call(env, "verify_receipt", { receipt, ...work });
  assert.equal(ok.data.ok, true, JSON.stringify(ok.data));
  assert.equal(ok.data.funding, "free");
  const asText = await call(env, "verify_receipt", { receipt: JSON.stringify(receipt) });
  assert.equal(asText.data.signature_valid, true);
  assert.deepEqual(asText.data.not_checked, ["task", "output"]);
  const tampered = structuredClone(receipt);
  tampered.payload.result.verdict = "fail";
  assert.equal((await call(env, "verify_receipt", { receipt: tampered })).data.ok, false);
  const otherText = await call(env, "verify_receipt", { receipt, task: work.task, output: "5" });
  assert.equal(otherText.data.ok, false);
  assert.equal((await call(env, "verify_receipt", { receipt: { hello: 1 } })).isError, true);
  // The production key alone doesn't trust the test key.
  assert.equal((await call(makeEnv({ EXTRA_PUBLIC_KEYS: "" }), "verify_receipt", { receipt })).data.signature_valid, false);
});

test("subjectOf reads ChatGPT's anonymous id only when it's a plain short string", () => {
  assert.equal(subjectOf({ params: { _meta: { "openai/subject": "v1/abc" } } }), "v1/abc");
  assert.equal(subjectOf([{ method: "ping" }, { params: { _meta: { "openai/subject": "x" } } }]), "x");
  assert.equal(subjectOf({ params: { _meta: { "openai/subject": "has space" } } }), "has space");
  assert.equal(subjectOf({ params: { _meta: { "openai/subject": "   " } } }), undefined);
  assert.equal(subjectOf({ params: { _meta: { "openai/subject": "tab\there" } } }), undefined);
  assert.equal(subjectOf({ params: { _meta: { "openai/subject": "a".repeat(201) } } }), undefined);
  assert.equal(subjectOf(null), undefined);
});

test("ChatGPT's location hint: off by default; with LOCATION_HINTS on, only a two-letter country is sent on, never the city or coordinates", async () => {
  const loc = { city: "Springfield", region: "Somewhere", country: "us", timezone: "America/Chicago", latitude: 12.3456789, longitude: 98.7654321 }; // digits no timestamp or id holds by chance
  const meta = (l) => ({ name: "start_review", arguments: work, _meta: { "openai/subject": "user-9", "openai/userLocation": l } });
  // Off by default: nothing is read or sent.
  const off = makeEnv();
  await rpc(off, "tools/call", meta(loc));
  assert.equal(off.REFEREE.calls[0].headers["x-caller-country-hint"], undefined);
  // On: the country only.
  const on = makeEnv({ LOCATION_HINTS: "on" });
  await rpc(on, "tools/call", meta(loc));
  const sent = on.REFEREE.calls[0];
  assert.equal(sent.headers["x-caller-country-hint"], "US");
  const everything = JSON.stringify(sent) + JSON.stringify([...[...on.JOBS.objs.values()][0].data.values()]);
  for (const x of ["Springfield", "Somewhere", "America/Chicago", "12.3456789", "98.7654321"]) assert.ok(!everything.includes(x), `${x} is never sent or stored`);
  // Missing or odd values are treated as no hint.
  for (const l of [undefined, {}, { country: "USA" }, { country: 7 }, { country: "u1" }]) {
    const e = makeEnv({ LOCATION_HINTS: "on" });
    await rpc(e, "tools/call", meta(l));
    assert.equal(e.REFEREE.calls[0].headers["x-caller-country-hint"], undefined, JSON.stringify(l));
  }
  assert.equal(countryHintOf({ params: { _meta: { "openai/userLocation": { country: " de " } } } }, { LOCATION_HINTS: "ON" }), "DE");
  assert.equal(countryHintOf({ params: { _meta: { "openai/userLocation": { country: "DE" } } } }, {}), undefined);
});

test("the shown verdict comes from the signed receipt, not the rest of the answer; expired jobs can't be read", async () => {
  const env = makeEnv({}, async (req, body) => {
    const r = await okAnswer()(req, body);
    const d = await r.json();
    return new Response(JSON.stringify({ ...d, result: { verdict: "fail" }, votes: [] }), { status: 200 });
  });
  const r = await call(env, "start_review", work);
  assert.equal(r.data.status, "done");
  assert.equal(r.data.verdict, "pass");
  assert.equal(r.data.votes.length, 1);
  const [obj] = env.JOBS.objs.values();
  obj.job.now = () => Date.now() + 25 * 3600_000;
  assert.equal((await call(env, "get_review", { job_id: r.data.job_id })).isError, true);
});

test("panel must match the tier: 1 model for review, 3 different ones for review-3", async () => {
  const env = makeEnv();
  assert.equal((await call(env, "start_review", { ...work, panel: ["a", "b"] })).isError, true);
  assert.equal((await call(env, "start_review", { ...work, tier: "review-3", panel: ["a", "a", "b"] })).isError, true);
  assert.equal((await call(env, "start_review", { ...work, tier: "review-3", panel: ["a"] })).isError, true);
  assert.equal(env.REFEREE.calls.length, 0);
  assert.equal((await call(env, "start_review", { ...work, panel: "rotate" })).data.status, "done");
});

test("a body over 64 KB is refused while streaming, even without a Content-Length", async () => {
  const env = makeEnv();
  const big = new TextEncoder().encode("é".repeat(40_000)); // 80,000 bytes, only 40,000 characters
  const stream = new ReadableStream({ start(c) { c.enqueue(big); c.close(); } });
  const res = await worker.fetch(new Request("https://mcp.test/mcp", { method: "POST", headers: { "content-type": "application/json" }, body: stream, duplex: "half" }), env);
  assert.equal(res.status, 413);
});

test("an alarm that throws isn't rethrown; a job stuck running is reported as interrupted; every failure says whether the free review was used", async () => {
  const env = makeEnv({ START_WAIT_MS: "0" });
  const s = await call(env, "start_review", work);
  const obj = env.JOBS.objs.get(s.data.job_id);
  await new Promise((r) => setTimeout(r, 20));
  // A storage failure inside the alarm: alarm() resolves (no platform retry).
  const real = obj.job.state.storage.get;
  obj.job.state.storage.get = async () => { throw new Error("storage down"); };
  await obj.job.alarm();
  obj.job.state.storage.get = real;
  // Stuck "running" well past the review timeout: shown as failed, "maybe" used.
  const job = await obj.job.state.storage.get("job");
  await obj.job.state.storage.put("job", { ...job, status: "running", started_at: Date.now() - 10 * 60_000 });
  const g = await call(env, "get_review", { job_id: s.data.job_id });
  assert.equal(g.data.status, "failed");
  assert.equal(g.data.free_review_used, "maybe");
  assert.match(g.data.error, /may have used/);
  assert.equal(g.data.started_at, undefined);
  // A bad start request is refused cleanly.
  const bad = await env.JOBS.get("x".repeat(32)).fetch("https://job/start", { method: "POST", body: "not json" });
  assert.equal(bad.status, 400);
  // Refused by the service: "no"; answer that fails the checks: "yes".
  const refused = makeEnv({}, async () => new Response(JSON.stringify({ error: "busy" }), { status: 429 }));
  assert.equal((await call(refused, "start_review", work)).data.free_review_used, "no");
  const forged = makeEnv({}, okAnswer({ key: evil }));
  const f = await call(forged, "start_review", work);
  assert.equal(f.data.free_review_used, "probably");
  assert.match(f.data.error, /probably used/);
});

test("v3 fixes: a stuck job is marked failed for good and its text deleted; server errors say 'maybe'; an expired job is never sent", async () => {
  const env = makeEnv({ START_WAIT_MS: "0" });
  const s = await call(env, "start_review", work);
  const obj = env.JOBS.objs.get(s.data.job_id);
  await new Promise((r) => setTimeout(r, 20));
  const job = await obj.job.state.storage.get("job");
  await obj.job.state.storage.put("job", { ...job, status: "running", attempted: true, started_at: Date.now() - 10 * 60_000 });
  await obj.job.state.storage.put("input", { task: work.task, output: work.output });
  const g = await call(env, "get_review", { job_id: s.data.job_id });
  assert.equal(g.data.free_review_used, "maybe");
  assert.equal(obj.data.has("input"), false, "the text is deleted as soon as the job is known to have failed");
  assert.equal((await obj.job.state.storage.get("job")).status, "failed", "the failure is stored, not just shown");
  // A 502 without "wasn't used" in it: maybe. A 4xx: no.
  const e502 = makeEnv({}, async () => new Response(JSON.stringify({ error: "bad gateway" }), { status: 502 }));
  assert.equal((await call(e502, "start_review", work)).data.free_review_used, "maybe");
  const e502used = makeEnv({}, async () => new Response(JSON.stringify({ error: "A reviewer failed. Your free review wasn't used; try again." }), { status: 502 }));
  assert.equal((await call(e502used, "start_review", work)).data.free_review_used, "no");
  // A 200 whose body can't be read: maybe.
  const garbled = makeEnv({}, async () => new Response("not json", { status: 200 }));
  assert.equal((await call(garbled, "start_review", work)).data.free_review_used, "maybe");
  // An alarm that only runs after expiry deletes the job instead of sending it.
  const late = makeEnv({ START_WAIT_MS: "0" });
  const id = "e".repeat(32);
  const stub = late.JOBS.get(id);
  const o = late.JOBS.objs.get(id);
  o.job.alarm = () => Promise.resolve(); // hold the immediate alarm back
  await stub.fetch("https://job/start", { method: "POST", body: JSON.stringify({ id, tier: "review", ...work }) });
  delete o.job.alarm; // back to the real alarm, which now fires a day late
  o.job.now = () => Date.now() + 25 * 3600_000;
  await o.job.alarm();
  assert.equal(late.REFEREE.calls.length, 0, "an expired job is never sent");
  assert.equal(o.data.size, 0, "and it's deleted");
});

// 0.1.2: what Agent Referee is for, word for word as the service and the agent-referee-mcp package say it.
test("the scope sentence is in the instructions and in start_review, word for word", () => {
  const sentence =
    "Agent Referee is for technical evaluation of AI agents' work; it isn't for deciding legal claims, contractual disputes or anyone's rights; results are advisory.";
  assert.equal(SCOPE_NOTE, sentence);
  assert.ok(INSTRUCTIONS.endsWith(` ${sentence}`), "instructions");
  const start = buildTools({ env: {} }).find((t) => t.name === "start_review");
  assert.ok(start.description.includes(` ${sentence} `), "start_review");
});
