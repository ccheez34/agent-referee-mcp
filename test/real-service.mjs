// The service's own app (agent-referee-server/src/index.ts) on localhost: its real routes, checks, allowance and receipts,
// with the live settings of its wrangler.jsonc. Only the AI answers are its own fakes (FAKE_AI, which it allows on staging
// alone), and its storage is in memory. No route here is written by this package, unlike fake-service.mjs, so a call to a
// route the service doesn't have fails here as it would live.
// It needs the server repo with its packages installed (npm install --omit=dev in it).
import { createServer } from "node:http";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { SERVER_DIR, parseJsonc, serverAvailable } from "./fake-service.mjs";

let why = null;
let parts = null;
if (!serverAvailable()) why = `agent-referee-server not found at ${SERVER_DIR} (set AGENT_REFEREE_SERVER_DIR)`;
else
  try {
    const load = (f) => import(pathToFileURL(join(SERVER_DIR, "src", f)).href);
    const [index, match, health, gate, ledger] = await Promise.all(["index.ts", "match.ts", "health.ts", "gate.ts", "ledger.ts"].map(load));
    parts = { app: index.default, MatchRoom: match.MatchRoom, Health: health.Health, Gate: gate.Gate, Ledger: ledger.Ledger };
  } catch (e) {
    why = `the service's app doesn't load (npm install --omit=dev in ${SERVER_DIR}): ${String(e?.message ?? e).slice(0, 160)}`;
  }
// A skipped test is not a passed one: where these tests must run (CI), a missing app is an error.
if (why && process.env.AGENT_REFEREE_SERVER_APP === "required") throw new Error(why);
/** Why the tests that need the app are skipped, or false. */
export const appSkip = why ?? false;

const memory = () => {
  const d = new Map();
  return {
    storage: {
      async get(k) { return structuredClone(d.get(k)); },
      async put(k, v) { d.set(k, structuredClone(v)); },
      async delete(k) { for (const x of [k].flat()) d.delete(x); return true; },
      async deleteAll() { d.clear(); },
      async list() { return new Map(d); },
      async setAlarm() {}, async getAlarm() { return null; }, async deleteAlarm() {},
    },
  };
};
/** A stand-in for a Durable Object namespace: one object per name, kept in memory. */
const namespace = (make) => {
  const objects = new Map();
  return {
    idFromName: (n) => n,
    get: (id) => {
      if (!objects.has(id)) objects.set(id, make());
      return { fetch: (u, i) => objects.get(id).fetch(u instanceof Request ? u : new Request(u, i)) };
    },
  };
};

/**
 * Starts the app on a random localhost port.
 * @param {object} [opts]
 * @param {string} [opts.members] TEAM_MEMBERS: "name" or "name:usd" for a daily budget of its own.
 * @param {Record<string, string | undefined>} [opts.vars] Settings to add to the live ones, or to change.
 * @returns {Promise<{ url: string, publicKey: string, token: string, requests: object[], close: () => Promise<void> }>}
 */
export async function startRealService({ members = "3.0,5.0,poor:0.30", vars = {} } = {}) {
  const kp = await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]);
  const b64 = (b) => Buffer.from(b).toString("base64");
  const PUBLIC_KEY = b64(await crypto.subtle.exportKey("raw", kp.publicKey));
  const token = "t".repeat(40);
  const env = {
    ...parseJsonc(readFileSync(join(SERVER_DIR, "wrangler.jsonc"), "utf8")).vars,
    SIGNING_KEY: b64(await crypto.subtle.exportKey("pkcs8", kp.privateKey)),
    PUBLIC_KEY,
    NETWORK: "base-sepolia", PAYMENTS_ENABLED: "false", STAGING: "true", FAKE_AI: "true", FAKE_AI_DELAY_MS: "1-5",
    ANTHROPIC_API_KEY: "fake", OPENROUTER_API_KEY: "fake",
    TEAM_TOKEN: token, TEAM_MEMBERS: members, TEAM_GROUPS: undefined,
    ...vars,
  };
  env.GATES = namespace(() => new parts.Gate(memory()));
  env.HEALTH = namespace(() => new parts.Health(memory()));
  env.LEDGER = namespace(() => new parts.Ledger(memory(), env));
  env.MATCHES = namespace(() => new parts.MatchRoom(memory(), env));
  const requests = [];
  const http = createServer(async (req, res) => {
    let raw = "";
    for await (const c of req) raw += c;
    const headers = Object.fromEntries(Object.entries(req.headers).filter(([, v]) => typeof v === "string"));
    requests.push({ method: req.method, path: req.url, member: headers["x-team-member"] ?? null, token: headers["x-team-token"] ?? null, payment: headers["x-payment"] ?? null });
    const pending = [];
    const r = await parts.app.fetch(new Request(`http://127.0.0.1${req.url}`, { method: req.method, headers: { ...headers, "cf-connecting-ip": "203.0.113.7" }, ...(raw ? { body: raw } : {}) }), env, { waitUntil: (p) => pending.push(p), passThroughOnException() {} });
    await Promise.allSettled(pending);
    res.writeHead(r.status, Object.fromEntries([...r.headers].filter(([k]) => k !== "content-length" && k !== "content-encoding")));
    res.end(Buffer.from(await r.arrayBuffer()));
  });
  await new Promise((r) => http.listen(0, "127.0.0.1", r));
  http.unref(); // as in fake-service.mjs
  return { url: `http://127.0.0.1:${http.address().port}`, publicKey: PUBLIC_KEY, token, requests, close: () => new Promise((r) => { http.closeAllConnections?.(); http.close(() => r()); }) };
}
