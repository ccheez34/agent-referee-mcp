// The setup command (src/setup.mjs), on stand-in folders: what it writes, what it refuses, and that a refusal, a look and
// a second run leave every byte as it was. The last test runs the real command and the real gate against a stand-in page
// over https, step by step as the README has it.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, statSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import fsp from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { askOnce, claudeIsOpen, closeFolder, readArguments, setup, withServers } from "../src/setup.mjs";
import { loadPolicy, sha256OfText } from "../src/policy.mjs";
import { GATE_VERSION } from "../src/server.mjs";
import { GateState } from "../src/state.mjs";
import { forger, hex, iso, keypair, signDoc, testRoot } from "./helpers.mjs";
import { standInPage } from "./page.mjs";

const REPO = dirname(dirname(dirname(fileURLToPath(import.meta.url))));
const PAGE = "https://owner-approvals.example.test";
const page = keypair();
const idOf = (key) => createHash("sha256").update(Buffer.from(key.pub, "base64")).digest("hex").slice(0, 16);
const SECRET = "sk-made-up-value-of-another-server";
const OTHER = { command: "npx", args: ["-y", "other"], env: { OTHER_TOKEN: SECRET } };

/** Answers as the approvals page does. */
const answers = ({ key = page.pub, pubkey, approvals = { approvals: [] }, status = 200, date } = {}) => async (url) => {
  const [code, body] = url === `${PAGE}/pubkey` ? [200, pubkey ?? { public_key: key, key_id: "not used", algorithm: "Ed25519" }] : url === `${PAGE}/approvals` ? [status, approvals] : [404, {}];
  return new Response(typeof body === "string" ? body : JSON.stringify(body), { status: code, headers: date ? { date: date.toUTCString() } : {} });
};

const COPY = "Claude-Data/claude_pzs8sxrjxfjjc";
/** A stand-in computer: a home folder with the app's settings in it, and the gate's folder with the package's place in it. */
function computer({ platform = "win32", settings = { [COPY]: { mcpServers: { other: OTHER }, theme: "dark" } }, folder = "owner-gate" } = {}) {
  const root = realpathSync(mkdtempSync(join(testRoot(), "setup-")));
  const home = join(root, "Users", "somebody");
  const env = { LOCALAPPDATA: join(home, "AppData", "Local"), APPDATA: join(home, "AppData", "Roaming"), USERPROFILE: home, PATH: process.env.PATH };
  const base = platform === "win32" ? env.LOCALAPPDATA : platform === "darwin" ? join(home, "Library", "Application Support") : join(home, ".config");
  mkdirSync(env.APPDATA, { recursive: true });
  const files = Object.entries(settings).map(([dir, content]) => {
    const at = join(base, ...dir.split("/"));
    mkdirSync(at, { recursive: true });
    const path = join(at, "claude_desktop_config.json");
    if (content !== null) writeFileSync(path, typeof content === "string" || Buffer.isBuffer(content) ? content : `${JSON.stringify(content, null, 2)}\n`);
    return path;
  });
  const gate = join(root, ...folder.split("/"));
  const program = join(gate, "node_modules", "agent-referee-mcp", "gate", "bin", "agent-referee-gate.mjs");
  mkdirSync(dirname(program), { recursive: true });
  writeFileSync(program, "// a stand-in\n");
  writeFileSync(join(gate, "package.json"), "{}\n");
  const [asked, closed] = [[], []];
  // The gate's own try leaves its line in the log, as the real gate does; a second one here changes nothing.
  const state = join(gate, "state");
  const ask = async (entry) => {
    asked.push(entry);
    if (!existsSync(join(state, "decisions.jsonl"))) {
      const own = new GateState(state);
      await own.init();
      await own.log({ tool: "check_action", action: "deploy", target: "setup-own-try", member: entry.env.GATE_MEMBER, allowed: false, dry_run: true });
    }
    return null;
  };
  const run = async (line, given = {}) => {
    const said = [];
    const code = await setup(Array.isArray(line) ? line : line.split(" ").filter(Boolean), {
      say: (l) => said.push(l), env, platform, home, program, fetchImpl: answers(), isOpen: async () => false,
      ask, close: async (dir) => (closed.push(dir), null), ...given,
    });
    const text = said.join("\n");
    // Whatever it says, it can be shown to others: nothing of another server's, and no home folder's name.
    assert.ok(!text.includes(SECRET) && !text.includes("somebody"), text);
    return { code, text, last: said.at(-1) };
  };
  const all = () => {
    const seen = {};
    const walk = (dir) => readdirSync(dir, { withFileTypes: true }).forEach((d) => (d.isDirectory() ? walk(join(dir, d.name)) : (seen[relative(root, join(dir, d.name))] = readFileSync(join(dir, d.name), "latin1"))));
    walk(root);
    return seen;
  };
  const json = (path) => JSON.parse(readFileSync(path, "utf8"));
  return { root, env, home, files, gate, state, program, run, all, json, asked, closed, rules: () => json(join(gate, "policy.json")) };
}
const LINE = `--page ${PAGE} --seats builder`;
const DO = `${LINE} --key ${idOf(page)}`;

test("the line that was typed: seats with or without commas, a key in groups, and nothing it doesn't know", () => {
  const seats = (...w) => readArguments(["--page", "p", "--seats", ...w])?.seats;
  assert.deepEqual([seats("a,b"), seats("a", "b"), seats("a,", "b"), seats("a, b")], [["a", "b"], ["a", "b"], ["a", "b"], ["a", "b"]]); // PowerShell makes two words of a,b
  assert.equal(readArguments("--page p --seats a --key 1A2b 3c4d-5e6f 7a8b".split(" ")).key, "1a2b3c4d5e6f7a8b");
  assert.deepEqual(readArguments(["--page=https://x/?a=b", "--seats=a"]), { page: "https://x/?a=b", seats: ["a"] });
  for (const line of ["", "builder", "--page p", "--seats a", "--page p --seats", "--page p --seats a --check", "--check --off", "--check yes", "--off now", "--page p q --seats a", "--page p --page q --seats a", "--page p --seats a --key", "--key k", "--force", "--page p --seats a --constructor", "--settings f"]) {
    assert.equal(readArguments(line.split(" ").filter(Boolean)), null, line);
  }
  assert.deepEqual(readArguments(["--check", "--settings", "C:\\a b\\c.json"]), { check: true, settings: "C:\\a b\\c.json" });
});

test("the app's settings: our entry goes in and comes out again, and every other byte stays, in every way such a file is written", () => {
  const mine = { command: "C:\\Program Files\\nodejs\\node.exe", args: ["a\\b"], env: { A: "1" } };
  const pick = (list) => list[randomBytes(1)[0] % list.length];
  const value = (d) => pick([() => 'a "quoted" } , { ] text \\ \u00e9 \n', () => '5" screen', () => -1.5e-7, () => null, () => true, () => "", () => [], () => ({}), () => (d ? [value(d - 1), value(d - 1)] : 0), () => (d ? { [`k ${hex(2)}`]: value(d - 1), 'odd "name" {': value(d - 1), '7" {': value(d - 1) } : "x")])();
  for (let n = 0; n < 600; n++) {
    const servers = Object.fromEntries(Array.from({ length: n % 4 }, (_, i) => [pick([`s${i}`, `mcpServers ${i}`, `é${i}`]), { command: "x", env: { K: value(1) } }]));
    const doc = n % 5 === 0 ? { before: value(2) } : { ...(n % 2 ? { before: value(2) } : {}), mcpServers: servers, ...(n % 3 ? { after: value(2), last: { mcpServers: { inner: 1 } } } : {}) };
    let text = JSON.stringify(doc, null, pick([0, 1, 2, 4, "\t"])) + pick(["", "\n", " \n\n"]);
    if (n % 7 === 0) text = text.replace(/\n/g, "\r\n");
    if (n % 11 === 0) text = `\uFEFF${text}`;
    const put = withServers(text, { "agent-referee-gate-a": mine, "agent-referee-gate-b": mine });
    assert.deepEqual(JSON.parse(put.replace(/^\uFEFF/, "")), { ...doc, mcpServers: { ...doc.mcpServers, "agent-referee-gate-a": mine, "agent-referee-gate-b": mine } });
    assert.equal(withServers(put, { "agent-referee-gate-a": mine }), null, "the same entry again changes nothing");
    if (text.includes("\r\n")) assert.doesNotMatch(put.replace(/\r\n/g, ""), /\n/);
    const other = withServers(put, { "agent-referee-gate-a": { ...mine, args: [] } });
    assert.deepEqual(JSON.parse(other.replace(/^\uFEFF/, "")).mcpServers["agent-referee-gate-a"].args, []);
    const out = withServers(put, { "agent-referee-gate-a": undefined, "agent-referee-gate-b": undefined });
    if (Object.keys(doc.mcpServers ?? {}).length) assert.equal(out, text, "taken out again, the file is the old one, byte for byte");
    else assert.deepEqual(JSON.parse(out.replace(/^\uFEFF/, "")), { ...doc, mcpServers: {} });
  }
  assert.deepEqual(JSON.parse(withServers("", { a: mine })), { mcpServers: { a: mine } }); // an empty file, as some installs leave one
});

test("a first run looks and changes nothing; with the key from the phone it writes the rules and the entry; a second time it changes nothing", async () => {
  const c = computer();
  const before = c.all();
  const look = await c.run(LINE);
  assert.deepEqual([look.code, look.last], [0, "LOOKED: nothing was changed."], look.text);
  assert.ok(!look.text.includes(idOf(page)) && !look.text.includes(page.pub), "the key is to be read on the phone, so it isn't shown here");
  assert.ok(!/frozen|They say more|has no log/.test(look.text), look.text);
  assert.match(look.text, /%LOCALAPPDATA%.Claude-Data.claude_pzs8sxrjxfjjc.claude_desktop_config\.json \(1 other server in it, not touched\)/);
  assert.deepEqual([c.all(), c.asked, c.closed], [before, [], []]);

  const done = await c.run(DO, { now: () => new Date(2027, 0, 13, 9, 5, 7) });
  assert.deepEqual([done.code, done.last], [0, "READY: first your page, as the line above says; then open Claude again and ask for the test step."], done.text);
  assert.match(done.text, /there have to be: version {2}my-gate-1 {2}and members {2}builder \. If your page says something else/);
  const text = readFileSync(join(c.gate, "policy.json"), "utf8");
  const policy = loadPolicy(text, sha256OfText(text));
  assert.deepEqual([policy.version, policy.members, policy.approval_keys, Object.values(policy.actions).every((a) => a === "owner_only"), Object.keys(policy.actions).length], ["my-gate-1", ["builder"], [page.pub], true, 10]);
  const { mcpServers, ...rest } = c.json(c.files[0]);
  assert.deepEqual([rest, mcpServers.other], [{ theme: "dark" }, OTHER]);
  const entry = mcpServers["agent-referee-gate-builder"];
  assert.deepEqual(entry, { command: realpathSync(process.execPath), args: [c.program], env: { GATE_MEMBER: "builder", GATE_POLICY: join(c.gate, "policy.json"), GATE_POLICY_SHA256: policy.sha256, GATE_STATE_DIR: join(c.gate, "state"), GATE_APPROVALS_URL: `${PAGE}/approvals` } });
  assert.deepEqual(c.asked, [entry], "the gate was started once, by the very entry that Claude gets");
  assert.deepEqual(c.closed, [c.gate]);
  assert.match(done.text, /The old settings are kept in %LOCALAPPDATA%.Claude-Data.claude_pzs8sxrjxfjjc.claude_desktop_config\.json\.before-gate-20270113-090507 \./); // a place that File Explorer takes
  assert.equal(readFileSync(`${c.files[0]}.before-gate-20270113-090507`, "latin1"), before[relative(c.root, c.files[0])]);

  const after = c.all();
  for (const line of [LINE, DO]) {
    const again = await c.run(line, { isOpen: async () => true }); // nothing to write, so the app may stay open
    assert.equal(again.code, 0, again.text);
    assert.deepEqual(c.all(), after);
  }
});

test("each refusal says STOP and leaves every byte as it was", async () => {
  const cases = {
    "another key_id than the page's": [`${LINE} --key ${idOf(forger)}`, {}, /key_id you typed isn't the one/],
    "half a key_id": [`${LINE} --key 1a2b`, {}, /16 characters/],
    "Claude is open": [DO, { isOpen: async () => true }, /still open/],
    "a seat's name with a space in the page's way": [`--page ${PAGE} --seats a/b --key ${idOf(page)}`, {}, /can't be a seat's name/],
    "a seat's name that makes a tool's name too long": [`--page ${PAGE} --seats researcher1 --key ${idOf(page)}`, {}, /"researcher1" is too long .*: 10 characters at most/],
    "one name twice": [`--page ${PAGE} --seats a A --key ${idOf(page)}`, {}, /same name/],
    "two names that are one to Claude": [`--page ${PAGE} --seats 1.0 1_0 --key ${idOf(page)}`, {}, /same name, or nearly/],
    "an address without https": [DO.replace("https:", "http:"), {}, /https/],
    "an address with a password in it": [DO.replace("https://", "https://a:b@"), {}, /address alone/],
    "an address with a name alone in it": [DO.replace("https://", "https://a@"), {}, /address alone/],
    "an address with a password alone in it": [DO.replace("https://", "https://:b@"), {}, /address alone/],
    "an address with a question behind it": [DO.replace(PAGE, `${PAGE}/?a=1`), {}, /address alone/],
    "an address with a place in the page behind it": [DO.replace(PAGE, `${PAGE}/#a`), {}, /address alone/],
    "an address with more behind it": [DO.replace(PAGE, `${PAGE}/admin`), {}, /address alone/],
    "a page that isn't there": [DO, { fetchImpl: async () => { throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ENOTFOUND" } }); } }, /ENOTFOUND/],
    "a page that answers with something else": [DO, { fetchImpl: answers({ pubkey: "<html>" }) }, /isn't the page's own/],
    "a key that anyone could sign for": [DO, { fetchImpl: answers({ key: Buffer.from([1, ...Array(31).fill(0)]).toString("base64") }) }, /usable key/],
    "a list that can't be read": [DO, { fetchImpl: answers({ status: 503 }) }, /list of approvals can't be read/],
    "a frozen page, for a new gate": [DO, { fetchImpl: answers({ status: 423, approvals: { frozen: true } }) }, /Unfreeze the page/],
    "Agent Referee's own key": [DO, { fetchImpl: answers({ key: "vM2GY6ZEYc/omRlIFrzu0TaMGtjHXQtchg9d7lPKkTY=" }) }, /isn't your approvals page/],
    "a gate of that name in another folder": [DO, {}, /isn't this gate's/, { [COPY]: { mcpServers: { "agent-referee-gate-builder": { command: "node", env: { GATE_STATE_DIR: "/elsewhere" } } } } }],
    "a gate of nearly that name in another folder": [DO.replace("builder", "v1.0"), {}, /entry named agent-referee-gate-v1\.0, or nearly so, that isn't this gate's/, { [COPY]: { mcpServers: { "agent-referee-gate-v1_0": { command: "node", env: { GATE_STATE_DIR: "/elsewhere" } } } } }],
    "settings that aren't JSON": [DO, {}, /isn't valid JSON/, { [COPY]: `{"mcpServers": {"other": "${SECRET}",}}` }],
    "an old settings file that isn't JSON, beside a good one": [DO, {}, /^STOP: %LOCALAPPDATA%.Packages.Claude_x.LocalCache.Roaming.Claude.claude_desktop_config\.json isn't valid JSON/, { [COPY]: {}, "Packages/Claude_x/LocalCache/Roaming/Claude": "{,}" }],
    "settings as a list": [DO, {}, /usual form/, { [COPY]: "[]" }],
    "mcpServers as a list": [DO, {}, /usual form/, { [COPY]: { mcpServers: [] } }],
    "mcpServers twice": [DO, {}, /twice/, { [COPY]: '{"mcpServers": {}, "mcpServers": {"a": {}}}' }],
    "settings saved as UTF-16": [DO, {}, /UTF-8/, { [COPY]: Buffer.from("\uFEFF{}", "utf16le") }],
    "no Claude on this computer": [DO, {}, /open it once/, {}],
    "a settings file that isn't there": [`${DO} --settings nowhere.json`, {}, /isn't there/],
  };
  for (const [what, [line, given, why, settings]] of Object.entries(cases)) {
    const c = computer(settings ? { settings } : {});
    const before = c.all();
    const r = await c.run(line, given);
    assert.equal(r.code, 1, `${what}: ${r.text}`);
    assert.match(r.last, /^STOP: /, what);
    assert.match(r.last, why, what);
    assert.deepEqual(c.all(), before, what);
  }
  const c = computer();
  assert.equal((await computer().run(LINE.replace("builder", "researcher"))).code, 0);
  assert.equal("mcp__remote-devices__agent-referee-gate-researcher__check_action".length, 64);
  const odd = await c.run(DO, { isOpen: async () => { throw Object.assign(new Error(`${SECRET} in ${c.home}`), { code: "EODD" }); } });
  assert.match(odd.last, /^STOP: .*\(EODD\)\.$/); // an error's own words can quote a setting or a path: only its kind is said
  const unknown = await computer().run("--please");
  assert.deepEqual([unknown.code, unknown.text.startsWith("Use one of:")], [2, true]);
});

test("a clock that isn't the page's stops the setup before the gate is started once, since that start would stay in the gate's mind", async () => {
  const now = Date.now();
  const at = (minutes) => ({ now: () => new Date(now + minutes * 60_000), fetchImpl: answers({ date: new Date(now) }) });
  for (const [minutes, said] of [[420, "7 hours ahead of"], [61, "1 hour and 1 minute ahead of"], [4, "4 minutes ahead of"], [-90, "1 hour and 30 minutes behind"]]) {
    const c = computer();
    const before = c.all();
    for (const line of [LINE, DO]) {
      const r = await c.run(line, at(minutes));
      assert.equal(r.last, `STOP: This computer's clock is ${said} your page's. Set it right first, and its time zone, then run this line again: the gate tells by the time whether a yes of yours still counts.`);
      assert.deepEqual([r.code, c.asked, c.all()], [1, [], before], line);
    }
  }
  const c = computer();
  for (const minutes of [-2, 2, 0]) assert.equal((await c.run(DO, at(minutes))).code, 0, `${minutes} minutes`); // what the gate lets pass
  const late = await c.run("--check", at(420));
  assert.match(late.text, /The gate's log: 1 line:\n.*\nSTOP: This computer's clock is 7 hours ahead/);
});

test("the gate's folder has to be one of its own, where chats aren't usually let in", async () => {
  for (const [folder, why] of [["Documents/owner-gate", /Documents/], ["npm-cache/_npx/0a1b", /folder of its own/]]) {
    const c = computer({ folder });
    const r = await c.run(DO);
    assert.deepEqual([r.code, existsSync(join(c.gate, "policy.json"))], [1, false]);
    assert.match(r.last, why);
  }
  const c = computer();
  writeFileSync(join(c.gate, "index.js"), "");
  assert.match((await c.run(DO)).last, /^STOP: .*holds something else/);
  const left = computer(); // a state folder without its rules is no empty start: another gate's times and used approvals stand in it
  mkdirSync(left.state);
  assert.match((await left.run(DO)).last, /^STOP: .*Move the folder state out of there by hand/);
  writeFileSync(join(left.gate, "index.js"), "");
  assert.match((await left.run(DO)).last, /^STOP: .*holds 2 things else/);
  const node = join(computer({ settings: {} }).home, "Downloads", "node");
  mkdirSync(dirname(node));
  writeFileSync(node, "");
  assert.match((await computer().run(DO, { node })).last, /^STOP: Node, the program that runs the gate, .*Downloads/);
  const clone = await c.run(DO, { program: join(REPO, "gate", "bin", "agent-referee-gate.mjs") });
  assert.match(clone.last, /^STOP: .*folder of its own/);
});

test("every settings file that is there gets the entries, since Windows installs differ in the one they read", async () => {
  const old = { mcpServers: { other: OTHER } };
  const c = computer({ settings: { [COPY]: null, "Packages/Claude_pzs8sxrjxfjjc/LocalCache/Roaming/Claude": old, "Packages/Elsewhere_x/LocalCache/Roaming/Claude": old, "Claude-3p": null } });
  mkdirSync(join(c.env.APPDATA, "Claude"));
  const r = await c.run(DO);
  assert.equal(r.code, 0, r.text);
  const has = (p) => existsSync(p) && Object.keys(c.json(p).mcpServers).includes("agent-referee-gate-builder");
  // The likeliest place gets a file even where it has none yet; another place only where a file is there; another app's never.
  assert.deepEqual([...c.files.map(has), has(join(c.env.APPDATA, "Claude", "claude_desktop_config.json"))], [true, true, false, false, false]);
  for (const [platform, dir] of [["darwin", "Claude"], ["linux", "Claude"]]) {
    const other = computer({ platform, settings: { [dir]: old } });
    const look = await other.run(LINE, { isOpen: async () => true });
    assert.match(look.text, platform === "darwin" ? /2\. Quit Claude: choose Quit Claude in the menu with its name/ : /2\. Quit Claude: right-click its icon/);
    assert.equal((await other.run(DO)).code, 0);
    assert.deepEqual(Object.keys(other.json(other.files[0]).mcpServers), ["other", "agent-referee-gate-builder"]);
  }
  // Two ways to one file, by a link that the owner made because the app read the other place: it is changed once.
  const linked = computer({ settings: { [COPY]: old } });
  symlinkSync(dirname(linked.files[0]), join(linked.env.APPDATA, "Claude"), "junction");
  const once = await linked.run(DO);
  assert.deepEqual([once.code, once.text.match(/^Claude's settings: %/gm).length, (await linked.run("--check")).code], [0, 1, 0], once.text);
  const named = computer({ settings: { [COPY]: old, "Somewhere else": old } });
  assert.equal((await named.run([...DO.split(" "), "--settings", named.files[1]])).code, 0);
  assert.deepEqual(named.files.map((f) => Object.keys(named.json(f).mcpServers).length), [1, 2]);
});

test("a new seat brings a new version of the rules; an old seat can't be dropped by leaving it out", async () => {
  const c = computer();
  const now = () => new Date(2027, 0, 13, 9, 5, 7);
  await c.run(DO, { now });
  const before = c.all();
  const left = await c.run(DO.replace("builder", "second"));
  assert.match(left.last, /^STOP: .*didn't name: builder/);
  assert.deepEqual(c.all(), before);
  const r = await c.run(DO.replace("builder", "builder second"), { now });
  assert.equal(r.code, 0, r.text);
  assert.match(r.text, /version {2}my-gate-2 {2}and members {2}builder, second /);
  assert.deepEqual([c.rules().version, c.rules().members, c.json(join(c.gate, "policy-my-gate-1.json")).members], ["my-gate-2", ["builder", "second"], ["builder"]]);
  // Both runs may fall in one second: each keeps a copy of its own of the settings that it found.
  const kept = readdirSync(dirname(c.files[0])).filter((n) => n.includes(".before-gate-20270113-090507")).sort();
  assert.deepEqual(kept.map((n) => Object.keys(c.json(join(dirname(c.files[0]), n)).mcpServers).length), [1, 2]);
  const { mcpServers } = c.json(c.files[0]);
  const pin = sha256OfText(readFileSync(join(c.gate, "policy.json"), "utf8"));
  assert.deepEqual(["builder", "second"].map((s) => mcpServers[`agent-referee-gate-${s}`].env.GATE_POLICY_SHA256), [pin, pin]);
});

test("a new gate begins with a version under which nothing on the page was signed that still counts", async () => {
  // A gate that was thrown away and set up again: the page still lists what the old one has used up.
  const now = Date.now();
  const sign = (over, key = page) => signDoc({ format: "agent-referee-owner-approval-v2", issued_at: iso(now - 3_600_000), nonce: hex(16), ...over }, key);
  const signed = (policy_version, { ends = 900_000, nonce = hex(16), ...over } = {}, key) => sign({ type: "approval", member: "builder", action: "deploy", target: "x", target_sha256: null, policy_version, expires_at: iso(now + ends), nonce, max_uses: 1, ...over }, key);
  const nonce = hex(16);
  const takenBack = [signed("my-gate-4", { nonce }), sign({ type: "revocation", nonce })];
  const cases = {
    "nothing signed": [[], 1],
    "one for an earlier gate": [[signed("my-gate-1")], 2],
    "the highest of three": [[signed("my-gate-2"), signed("my-gate-11"), signed("my-gate-3")], 12],
    "one whose time is up": [[signed("my-gate-1", { ends: -1000 })], 1],
    "one taken back": [takenBack, 1],
    "one taken back, and one not": [[...takenBack, signed("my-gate-1")], 2],
    "one by another key": [[signed("my-gate-7", {}, forger)], 1],
    "versions of the owner's own": [["prod-9", "my-gate-", "my-gate-x", "my-gate-8b", "my-gate--3", "not-my-gate-5", "no-gate-7"].map((v) => signed(v)), 1],
  };
  for (const [what, [approvals, number]] of Object.entries(cases)) {
    const c = computer();
    const given = { fetchImpl: answers({ approvals: { approvals } }) };
    for (const line of [LINE, DO]) {
      const r = await c.run(line, given);
      assert.equal(r.code, 0, `${what}: ${r.text}`);
      assert.equal(r.text.includes(`signed for an earlier gate. That doesn't count at this one: its rules begin with version my-gate-${number}.`), number > 1, what);
      if (line === DO) assert.ok(r.text.includes(`there have to be: version  my-gate-${number}  and members  builder .`), `${what}: ${r.text}`);
    }
    assert.equal(c.rules().version, `my-gate-${number}`, what);
    // Once it is there, what is signed for this gate changes nothing; nor does a frozen page, a day later: the log is then
    // older than anything that still counts. Before that, what was signed before the log can't be seen, and has to be.
    const after = c.all();
    const again = await c.run(DO, { fetchImpl: answers({ approvals: { approvals: [...approvals, signed(`my-gate-${number}`, { issued_at: iso(Date.now() + 1000) })] } }) });
    const ice = { fetchImpl: answers({ status: 423, approvals: { frozen: true } }) };
    for (const line of [LINE, DO, "--check"]) assert.match((await c.run(line, ice)).last, /^STOP: Your page is frozen, .*younger than a yes of yours can last/, what);
    const frozen = await c.run(DO, { ...ice, now: () => new Date(Date.now() + 25 * 3_600_000) });
    assert.deepEqual([again.code, frozen.code, frozen.text.includes("It is frozen now, so every gate says no until you unfreeze it."), c.all()], [0, 0, true, after], what);
  }
});

/** What the page lists: approvals that still count, one for each version, signed `ago` milliseconds before now. */
const listing = (ago, ...versions) => {
  const now = Date.now();
  return { fetchImpl: answers({ approvals: { approvals: versions.map((policy_version) => signDoc({ format: "agent-referee-owner-approval-v2", type: "approval", member: "builder", action: "deploy", target: "x", target_sha256: null, policy_version, issued_at: iso(now - ago), expires_at: iso(now + 900_000), nonce: hex(16), max_uses: 1 }, page)) } }) };
};
const FROZEN = { fetchImpl: answers({ status: 423, approvals: { frozen: true } }) };

test("what was signed before the gate's log began counts no more, since nothing knows whether it was used up", async () => {
  const told = /Your page lists something that you signed for this gate before its log began, so the gate can't know whether it was used up\./;
  // The folder state is taken away, or its log alone. What the page lists then, and the version that comes of it.
  for (const [versions, number] of [[["my-gate-1"], 2], [["my-gate-1", "my-gate-6"], 7], [["my-gate-6"], 1], [[], 1]])
    for (const alone of [false, true]) {
      const c = computer();
      await c.run(DO);
      const given = listing(5000, ...versions);
      if (alone) {
        renameSync(join(c.state, "decisions.jsonl"), join(c.root, "log"));
        const before = c.all();
        for (const line of [LINE, DO, "--check"]) {
          const r = await c.run(line, given);
          assert.match(r.text, /\n {2}! The log was begun, and it is gone\.\nSTOP: The gate finds something wrong with its log \(above\)\. .*move the folder state out/, line);
          assert.deepEqual(c.all(), before, line);
        }
      }
      renameSync(c.state, join(c.root, "kept"));
      const before = c.all();
      assert.match((await c.run(DO, FROZEN)).last, /^STOP: Your page is frozen, .*a gate that is new, or has no log, has to know it/);
      const look = await c.run(LINE, given);
      assert.deepEqual([look.last, told.test(look.text), c.all()], ["LOOKED: nothing was changed.", number > 1, before], look.text);
      const r = await c.run(DO, given);
      assert.deepEqual([r.code, told.test(r.text), c.rules().version, existsSync(join(c.gate, "policy-my-gate-1.json"))], [0, number > 1, `my-gate-${number}`, number > 1], r.text);
      assert.match((await c.run("--check", given)).last, /^READY/);
      assert.match((await c.run(LINE, given)).last, /^LOOKED: everything is in place already/);
    }

  // The gate itself began the new log, when Claude was opened again: the check sees it all the same, and says the way out.
  const c = computer();
  await c.run(DO);
  renameSync(c.state, join(c.root, "kept"));
  const own = new GateState(c.state);
  await own.init();
  await own.log({ tool: "check_action", action: "deploy", target: "x", member: "builder", allowed: false });
  const used = listing(5000, "my-gate-1");
  const before = c.all();
  const back = await c.run("--check", used);
  assert.deepEqual([back.code, c.all()], [1, before]);
  assert.match(back.last, /^STOP: Your page lists something that you signed for this gate before its log began, .*Run the setup line again, with --key/);
  // While the page is frozen neither the check nor the line can see that, so neither says READY.
  for (const line of ["--check", DO]) assert.deepEqual([(await c.run(line, FROZEN)).code, c.all()], [1, before], line);
  // A run that fails once the new log is there: the old rules come back, and the next run knows it still.
  const fails = await c.run(DO, { ...used, ask: async () => "no" });
  assert.deepEqual([fails.code, c.rules().version], [1, "my-gate-1"], fails.text);
  assert.deepEqual([(await c.run(DO, used)).code, c.rules().version, (await c.run("--check", used)).code], [0, "my-gate-2", 0]);
  // What is signed after the log began is the gate's to judge; so is everything while it knows its log, by the page's clock.
  const now = Date.now();
  const clock = (minutes, ago) => ({ now: () => new Date(now + minutes * 60_000), fetchImpl: async (url) => new Response((await listing(ago, "my-gate-1").fetchImpl(url)).body, { headers: { date: new Date(now).toUTCString() } }) });
  for (const [minutes, ago, code] of [[0, -5000, 0], [0, 5000, 1], [2, 60_000, 0], [2, 180_000, 1], [-2, -60_000, 1], [-2, -180_000, 0]]) {
    const other = computer(); // its log begins at `now` by this computer's clock, which runs `minutes` beside the page's
    await other.run(DO);
    const r = await other.run("--check", clock(minutes, ago));
    assert.deepEqual([r.code, r.last.includes("before its log began")], [code, code === 1], `${minutes} minutes, ${ago} ms: ${r.last}`);
  }

  // Rules whose version has no number at its end can't be counted up, so nothing goes on.
  const mine = computer();
  await mine.run(DO);
  await mine.run("--off");
  writeFileSync(join(mine.gate, "policy.json"), JSON.stringify({ ...mine.rules(), version: "mine" }));
  renameSync(mine.state, join(mine.root, "kept"));
  assert.match((await mine.run(DO, listing(5000, "mine"))).last, /^STOP: .*"mine" doesn't end with a number/);
  assert.equal((await mine.run(DO, listing(5000, "other"))).code, 0);
  // A new seat's version, too, is above everything of its kind on the page.
  const more = computer();
  await more.run(DO);
  assert.equal((await more.run(DO.replace("builder", "builder second"), listing(0, "my-gate-1", "my-gate-4"))).code, 0);
  assert.equal(more.rules().version, "my-gate-5");
});

test("a name typed wrong is seen in the look, and goes out again by way of --off", async () => {
  const c = computer();
  assert.match((await c.run(LINE.replace("builder", "bulider"))).text, /\nYour agents: bulider\n/);
  await c.run(DO.replace("builder", "bulider second"));
  const stop = await c.run(DO.replace("builder", "builder second"));
  assert.match(stop.last, /^STOP: .*didn't name: bulider\. .*To leave one out, run setup --off first, then this line again\.$/);
  await c.run("--off");
  const look = await c.run(LINE.replace("builder", "builder second"));
  assert.match(look.text, /The gate's rules: there, version my-gate-1; new: builder; left out: bulider\n/);
  const r = await c.run(DO.replace("builder", "builder second"));
  assert.deepEqual([r.code, c.rules().version, c.rules().members], [0, "my-gate-2", ["second", "builder"]], r.text);
  assert.deepEqual(Object.keys(c.json(c.files[0]).mcpServers), ["other", "agent-referee-gate-second", "agent-referee-gate-builder"]);
  assert.equal((await c.run("--check")).code, 0);
  await c.run("--off"); // one chat fewer and none new: what was signed for it has no place in the new version
  assert.equal((await c.run(DO)).code, 0);
  assert.deepEqual([c.rules().version, c.rules().members], ["my-gate-3", ["builder"]]);
});

test("a stop while a file is being written leaves the old file or the new one, never half of one", async (t) => {
  const { rename, open } = fsp;
  t.after(() => (Object.assign(fsp, { rename, open }), syncBuiltinESMExports()));
  const failing = async (name, by, run) => {
    fsp[name] = by;
    syncBuiltinESMExports();
    try {
      return await run();
    } finally {
      Object.assign(fsp, { rename, open });
      syncBuiltinESMExports();
    }
  };
  // The last step of each file in turn, as if the disk or another program refused it from then on.
  for (const [which, said] of [["policy.json", /^STOP: The gate's rules \(policy\.json\) couldn't be written \(EIO\), and Claude's settings weren't changed\.$/], ["claude_desktop_config.json", /couldn't be written \(EIO\)\. They are as they were\./]]) {
    const c = computer();
    const settings = readFileSync(c.files[0], "latin1");
    const r = await failing("rename", async (from, to) => (String(to).endsWith(which) ? Promise.reject(Object.assign(new Error(), { code: "EIO" })) : rename(from, to)), () => c.run(DO));
    assert.match(r.last, said);
    assert.equal(readFileSync(c.files[0], "latin1"), settings, which);
    const waits = readdirSync(which === "policy.json" ? c.gate : dirname(c.files[0]));
    assert.ok(waits.includes(which === "policy.json" ? ".policy.json.new" : "claude_desktop_config.json.before-gate-new"), String(waits));
    const again = await c.run(DO);
    assert.equal(again.code, 0, again.text);
    assert.equal((await c.run("--check")).code, 0);
    assert.deepEqual(Object.keys(c.json(c.files[0]).mcpServers), ["other", "agent-referee-gate-builder"]);
  }
  // What was written isn't what comes back: nothing takes the old file's place.
  const { readFile } = fsp;
  t.after(() => (Object.assign(fsp, { readFile }), syncBuiltinESMExports()));
  for (const [waits, said] of [[".policy.json.new", /policy\.json\) couldn't be written \(they read back otherwise\)/], [".before-gate-new", /Claude's settings couldn't be written \(they read back otherwise\)\. They are as they were\./]]) {
    const c = computer();
    const settings = readFileSync(c.files[0], "latin1");
    fsp.readFile = async (path, ...rest) => (String(path).endsWith(waits) ? "half of it" : readFile(path, ...rest));
    syncBuiltinESMExports();
    const r = await c.run(DO);
    Object.assign(fsp, { readFile });
    syncBuiltinESMExports();
    assert.match(r.last, said);
    assert.deepEqual([readFileSync(c.files[0], "latin1"), existsSync(join(c.gate, "policy.json"))], [settings, waits !== ".policy.json.new"]);
  }
  // Another program holds the file for a moment, as a virus scanner does on Windows.
  const c = computer();
  let busy = 3;
  assert.equal((await failing("rename", async (from, to) => (busy-- > 0 ? Promise.reject(Object.assign(new Error(), { code: "EPERM" })) : rename(from, to)), () => c.run(DO))).code, 0);
  // The disk is full: the text can't even be put beside the file.
  const full = computer();
  const settings = readFileSync(full.files[0], "latin1");
  const r = await failing("open", async (path, ...rest) => (String(path).includes(".before-gate-new") ? Promise.reject(Object.assign(new Error(), { code: "ENOSPC" })) : open(path, ...rest)), () => full.run(DO));
  assert.match(r.last, /couldn't be written \(ENOSPC\)\. They are as they were\./);
  assert.equal(readFileSync(full.files[0], "latin1"), settings);
  // A settings file that another program makes in the meantime is that program's.
  const made = computer({ settings: { [COPY]: null } });
  const theirs = '{"mcpServers": {"theirs": {}}}';
  assert.match((await made.run(DO, { ask: async () => (writeFileSync(made.files[0], theirs), null) })).last, /couldn't be written \(EEXIST\)/);
  assert.equal(readFileSync(made.files[0], "utf8"), theirs);
  if (process.platform !== "win32") { // a file's rights stay, and a link goes on pointing where it did
    const linked = computer();
    const real = join(linked.root, "real.json");
    renameSync(linked.files[0], real);
    chmodSync(real, 0o640);
    symlinkSync(real, linked.files[0]);
    assert.equal((await linked.run(DO)).code, 0);
    assert.deepEqual([lstatSync(linked.files[0]).isSymbolicLink(), statSync(real).mode & 0o777, Object.keys(linked.json(real).mcpServers).length], [true, 0o640, 2]);
  }
});

test("old rules that can't be kept stop a new version before anything is written, and the way out leads on", async () => {
  const c = computer();
  await c.run(DO);
  writeFileSync(join(c.gate, "policy-my-gate-1.json"), "{");
  const before = c.all();
  const line = DO.replace("builder", "builder second");
  assert.match((await c.run(line)).last, /^STOP: The old rules couldn't be kept beside the new ones, since policy-my-gate-1\.json holds others, so nothing was changed\. Move that file out/);
  assert.deepEqual(c.all(), before);
  unlinkSync(join(c.gate, "policy-my-gate-1.json"));
  mkdirSync(join(c.gate, "policy-my-gate-1.json"));
  assert.match((await c.run(line)).last, /^STOP: The old rules couldn't be kept beside the new ones \(\w+\), so nothing was changed\./);
  renameSync(join(c.gate, "policy-my-gate-1.json"), join(c.root, "moved"));
  assert.equal((await c.run(line)).code, 0);
  assert.deepEqual(c.json(join(c.gate, "policy-my-gate-1.json")).members, ["builder"]);
});

test("rules that aren't whole, and signs in a version that move a terminal's lines, are said in plain characters", async () => {
  const c = computer();
  await c.run(DO);
  const good = readFileSync(join(c.gate, "policy.json"), "utf8");
  await c.run("--off");
  writeFileSync(join(c.gate, "policy.json"), good.slice(0, 40));
  for (const line of [LINE, DO, "--check"]) {
    const r = await c.run(line);
    assert.match(r.last, /^STOP: The gate's rules \(policy\.json\) aren't ones that the gate takes, .*begin anew: run setup --off, delete the gate's folder, and install it once more\. /, line);
  }
  assert.equal((await c.run("--off")).code, 0);
  writeFileSync(join(c.gate, "policy.json"), JSON.stringify({ ...JSON.parse(good), version: "\u001b[2J\u001b[H\nREADY: 1" }));
  for (const line of [LINE, DO, DO.replace("builder", "builder second"), "--check"]) {
    const { text } = await c.run(line, listing(0, "x"));
    assert.ok(!/[^\x20-\x7e\n]/.test(text) && !/^READY: 1/m.test(text), `${line}: ${JSON.stringify(text)}`);
  }
});

test("Node in a folder with its version in the name is said, since the entry names that very folder", async () => {
  const at = (...way) => {
    const c = computer();
    const node = join(c.root, ...way, "node");
    mkdirSync(dirname(node), { recursive: true });
    writeFileSync(node, "");
    return [c, { node }];
  };
  for (const [way, told] of [[["Cellar", "node", "24.1.0", "bin"], true], [["nvm", "v22.3.0"], true], [["node-v22.3.0-linux-x64", "bin"], true], [["node@22", "bin"], false], [["nodejs"], false]]) {
    const [c, given] = at(...way);
    for (const line of [LINE, DO]) {
      const r = await c.run(line, given);
      assert.deepEqual([r.code, /Node runs from a folder with its version in the name\. After each update of Node run this line again/.test(r.text)], [0, told], `${way}: ${r.text}`);
    }
  }
});

test("a version of the owner's own is counted up at its last number, and one without a number is his to raise", async () => {
  for (const [was, next, kept] of [["2027-01-13.9", "2027-01-13.10", "policy-2027-01-13.9.json"], ["a:7", "a:8", "policy-a_7.json"], ["3", "4", "policy-3.json"], ["mine", null, null]]) {
    const c = computer();
    await c.run(DO);
    await c.run("--off");
    writeFileSync(join(c.gate, "policy.json"), JSON.stringify({ ...c.rules(), version: was }));
    assert.equal((await c.run(DO)).code, 0);
    const r = await c.run(DO.replace("builder", "builder second"));
    assert.deepEqual([r.code, c.rules().version], next ? [0, next] : [1, was], r.text);
    if (kept) assert.equal(c.json(join(c.gate, kept)).version, was);
    else assert.match(r.last, /doesn't end with a number that can be counted up/);
  }
});

test("what the owner added to an entry by hand stays, and his network's certificate file goes along", async () => {
  const c = computer();
  await c.run(DO);
  const s = c.json(c.files[0]);
  s.mcpServers["agent-referee-gate-builder"] = { ...s.mcpServers["agent-referee-gate-builder"], disabled: false, env: { ...s.mcpServers["agent-referee-gate-builder"].env, MINE: "1" } };
  writeFileSync(c.files[0], JSON.stringify(s));
  await c.run(DO.replace("builder", "builder second"), { env: { ...c.env, NODE_EXTRA_CA_CERTS: "/net/ca.pem" } });
  const e = c.json(c.files[0]).mcpServers["agent-referee-gate-builder"];
  assert.deepEqual([e.disabled, e.env.MINE, e.env.NODE_EXTRA_CA_CERTS], [false, "1", "/net/ca.pem"]);
});

test("rules that something changed after the setup are never taken on, and are read out before the owner starts over with them", async () => {
  const c = computer();
  await c.run(DO);
  const mine = readFileSync(join(c.gate, "policy.json"), "utf8");
  writeFileSync(join(c.gate, "policy.json"), JSON.stringify({ ...JSON.parse(mine), actions: { ...JSON.parse(mine).actions, merge: "open" }, approval_keys: [page.pub, forger.pub], budgets: { daily_usd: { builder: 5 } }, clock_skew_seconds: 900 }));
  const before = c.all();
  for (const line of [LINE, DO, DO.replace("builder", "builder second"), "--check"]) {
    const r = await c.run(line);
    assert.equal(r.code, 1, line);
    assert.match(r.last, /^STOP: .*something changed them/, line);
    assert.deepEqual(c.all(), before, line);
  }
  assert.equal((await c.run("--off")).code, 0);
  assert.match((await c.run(LINE)).text, /They say more than the setup's own rules do: no yes of yours is needed for merge; 2 keys can sign approvals; seats may reserve money each day; a part that the setup never writes, clock_skew_seconds\. Only if you wrote that, add this to the line: {2}--rules [0-9a-f]{12}$/m);
  // The line with --key is one press of the up-arrow away: it takes nothing on without the word that the look gives.
  const word = sha256OfText(readFileSync(join(c.gate, "policy.json"), "utf8")).slice(0, 12);
  const off = c.all();
  for (const line of [DO, `${DO} --rules ${"0".repeat(12)}`]) {
    const r = await c.run(line);
    assert.deepEqual([r.code, r.last.includes(`--rules ${word}`)], [1, true], r.last);
    assert.deepEqual(c.all(), off, line);
  }
  assert.equal((await c.run(`${DO} --rules ${word.toUpperCase()}`)).code, 0);
  const known = await c.run(DO); // Claude's settings name them now
  assert.deepEqual([known.code, /2 keys can sign approvals/.test(known.text), known.text.includes("--rules")], [0, true, false], known.text);
  assert.match((await c.run(`${DO} --rules 0123456789ab`)).last, /^STOP: The 12 characters behind --rules aren't those of the rules that are there/);

  // Rules that are gone: every line says so, and the way out that they name leads to a gate.
  const other = computer();
  await other.run(DO);
  unlinkSync(join(other.gate, "policy.json"));
  for (const line of [LINE, DO, "--check"]) assert.match((await other.run(line)).last, /^STOP: .*took them away.* If it was you, run setup --off, and then the setup line without --key/, line);
  assert.equal((await other.run("--off")).code, 0);
  assert.match((await other.run("--check")).last, /^STOP: No gate is set up/);
  assert.match((await other.run(LINE)).last, /^STOP: .*Move the folder state out of there by hand, keep it/);
  renameSync(other.state, join(other.root, "kept"));
  assert.equal((await other.run(DO)).code, 0);
  assert.equal((await other.run("--check")).code, 0);
});

test("a run that ended half-way is taken up again from the rules that were in force", async () => {
  const c = computer();
  await c.run(DO);
  const one = readFileSync(join(c.gate, "policy.json"), "utf8");
  // As if the computer went off right after the new rules were written: Claude's settings still name the old ones.
  writeFileSync(join(c.gate, "policy-my-gate-1.json"), one);
  writeFileSync(join(c.gate, "policy.json"), JSON.stringify({ ...JSON.parse(one), version: "my-gate-2", members: ["builder", "second"] }));
  const r = await c.run(DO.replace("builder", "builder third"));
  assert.equal(r.code, 0, r.text);
  assert.match(r.text, /stopped half-way/);
  assert.deepEqual([c.rules().version, c.rules().members], ["my-gate-2", ["builder", "third"]]);
});

test("a gate that doesn't answer as it should leaves Claude's settings and the rules in force alone", async () => {
  const c = computer();
  const settings = readFileSync(c.files[0], "latin1");
  const first = await c.run(DO, { ask: async () => "Cannot find package 'x'." });
  assert.match(first.last, /^STOP: .*Cannot find package 'x'\. Claude's settings weren't changed\.$/);
  assert.equal(readFileSync(c.files[0], "latin1"), settings);
  await c.run(DO);
  const rules = readFileSync(join(c.gate, "policy.json"), "latin1");
  const written = readFileSync(c.files[0], "latin1");
  assert.equal((await c.run(DO.replace("builder", "builder second"), { ask: async () => "no" })).code, 1);
  assert.deepEqual([readFileSync(join(c.gate, "policy.json"), "latin1"), readFileSync(c.files[0], "latin1")], [rules, written]);
});

test("settings that change while the setup runs aren't written over, and of two files neither changes alone", async () => {
  const c = computer({ settings: { [COPY]: { mcpServers: { other: OTHER } }, "Packages/Claude_x/LocalCache/Roaming/Claude": { mcpServers: { other: OTHER } } } });
  const [first, second] = c.files;
  const was = readFileSync(first, "latin1");
  const changed = await c.run(DO, { ask: async () => (writeFileSync(second, '{"new": 1}'), null) });
  assert.match(changed.last, /^STOP: .*another program changed them just now\)\. They are as they were\.$/);
  assert.deepEqual([readFileSync(first, "latin1"), readFileSync(second, "latin1")], [was, '{"new": 1}']);
  // The first was changed, the second can't be, and then the first can't be put back either: that is said, with the way by hand.
  const { rename } = fsp;
  let calls = 0;
  try {
    fsp.rename = async (from, to) => {
      if (String(to).includes("claude_desktop_config.json") && ++calls > 1) throw Object.assign(new Error(), { code: "EIO" });
      return rename(from, to);
    };
    syncBuiltinESMExports();
    writeFileSync(second, was);
    const stuck = await c.run(DO);
    assert.match(stuck.last, /^STOP: Claude's settings couldn't be written \(EIO\), and not all of them could be put back\. By hand: copy .*\.before-gate-.* over .*claude_desktop_config\.json\.$/);
    assert.equal(Object.keys(c.json(first).mcpServers).length, 2);
  } finally {
    Object.assign(fsp, { rename });
    syncBuiltinESMExports();
  }
  assert.equal((await c.run("--off")).code, 0);
  assert.equal(readFileSync(first, "latin1"), was);
  const gone = await c.run(DO, { ask: async () => (unlinkSync(second), mkdirSync(second), null) });
  assert.match(gone.last, /^STOP: .*couldn't be written/);
  assert.equal(readFileSync(first, "latin1"), was);
});

test("the gate's own try gets what Claude hands on and no more, and only a plain no counts", async () => {
  const c = computer();
  const program = join(c.root, "answers.mjs");
  const ask = (answer, code, words) => {
    writeFileSync(program, `if (process.env.ONLY_IN_THE_TERMINAL) { process.stderr.write("handed on"); process.exit(1); }
      process.stdout.write(${JSON.stringify(answer)}); process.stderr.write("(node:1) ExperimentalWarning: a word of Node's own\\n[agent-referee-gate] " + ${JSON.stringify(words)} + " " + process.env.GATE_MEMBER); process.exitCode = ${code};`);
    return askOnce({ command: process.execPath, args: [program], env: { GATE_MEMBER: "builder" } }, { env: { ...process.env, ONLY_IN_THE_TERMINAL: "1" }, platform: process.platform });
  };
  const no = '{"allowed":false,"owner_only":true}';
  const words = 'Not allowed: "deploy" is owner-only and no approval from the owner fits this exact target.';
  assert.equal(await ask(no, 1, words), null);
  assert.equal(await ask(no, 1, "Not allowed: the owner has frozen his approvals page, so"), null);
  assert.equal(await ask(no, 1, "Not allowed: the approvals record can't be read"), "Not allowed: the approvals record can't be read builder");
  assert.equal(await ask('{"allowed":true,"owner_only":true}', 0, "Would be allowed"), "Would be allowed builder");
  assert.equal(await ask("", 2, "GATE_POLICY must point to the owner's policy file."), "GATE_POLICY must point to the owner's policy file. builder");
  assert.equal(typeof (await askOnce({ command: join(c.root, "nothing"), args: [], env: {} }, { env: process.env, platform: process.platform })), "string");
});

test("another page or another key never moves into a gate that is set up", async () => {
  const c = computer();
  await c.run(DO);
  const before = c.all();
  const other = "https://owner-approvals.other.test";
  const elsewhere = async (url) => answers({ key: forger.pub })(url.replace(other, PAGE));
  assert.match((await c.run(`--page ${PAGE} --seats builder --key ${idOf(forger)}`, { fetchImpl: answers({ key: forger.pub }) })).last, /^STOP: .*another key/);
  assert.match((await c.run(`--page ${other} --seats builder --key ${idOf(forger)}`, { fetchImpl: elsewhere })).last, /^STOP: .*another page/);
  assert.match((await c.run("--check", { fetchImpl: answers({ key: forger.pub }) })).last, /^STOP: .*another key/);
  assert.deepEqual(c.all(), before);
  await c.run("--off");
  assert.match((await c.run(`--page ${other} --seats builder --key ${idOf(forger)}`, { fetchImpl: elsewhere })).last, /^STOP: .*another key/);
});

test("--check reads it all back, the last lines of the log in plain words, and holds the log against the gate's own records", async () => {
  const c = computer();
  assert.match((await c.run("--check")).last, /^STOP: No gate is set up/);
  await c.run(DO);
  const before = c.all();
  const fresh = await c.run("--check");
  assert.deepEqual([fresh.code, fresh.last], [0, "READY: the gate is set up, and it finds nothing wrong with its log."], fresh.text);
  assert.match(fresh.text, /: 1 line:\n {2}\d{4}-\d\d-\d\d \d\d:\d\d {2}builder {2}deploy {2}setup-own-try {2}NO \(the setup's own try\)$/m);
  assert.deepEqual(c.all(), before, "a look changes nothing");

  const own = new GateState(c.state);
  const log = join(c.state, "decisions.jsonl");
  const nonce = hex(16);
  const line = (target, more) => own.log({ tool: "check_action", action: "deploy", target, member: "builder", allowed: false, ...more });
  await line("\u001b[2J\u0007wiped");
  await line("setup-test", { dry_run: true });
  await own.createOnce(`use-${nonce}-1`, { member: "builder", at: iso(Date.now() - 600_000), action: "deploy", target: "setup-test", target_sha256: null });
  await line("setup-test", { allowed: true, approval_nonce: nonce, use: 1 });
  const r = await c.run("--check");
  assert.equal(r.code, 0, r.text);
  assert.match(r.text, /4 lines:\n.*\n.*builder {2}deploy {2}\?\[2J\?wiped {2}NO\n.* {2}setup-test {2}NO \(only asked, nothing used up\)\n.* {2}YES, by your approval [0-9a-f]{8}\n/);
  const whole = readFileSync(log, "utf8");
  for (let n = 5; n <= 30; n++) await line(`step-${n}`);
  assert.match((await c.run("--check")).text, /30 lines, the last 20:\n.*step-11 {2}NO\n/);
  writeFileSync(log, whole);

  // What a chain alone can't show, the records do; and each time the way out that it names leads to a READY.
  const lines = whole.trimEnd().split("\n");
  const use = join(c.state, `use-${nonce}-1`);
  const record = readFileSync(use, "utf8");
  for (const [what, harm, said] of [
    ["a line taken out", () => writeFileSync(log, `${[lines[0], ...lines.slice(2)].join("\n")}\n`), /! The log's chain is broken at line 2: .*\nSTOP: The gate finds something wrong with its log \(above\)/],
    ["the end cut off", () => writeFileSync(log, `${lines.slice(0, 3).join("\n")}\n`), /! 1 use of an approval has no line in the log .*\nSTOP: The gate finds something wrong/],
    ["the record of a use taken away", () => unlinkSync(use), /! The gate has no record of the approval's use in line 4: .*\nSTOP: The gate finds something wrong/],
    ["the log taken away", () => unlinkSync(log), /! 1 use of an approval has no line[^]*\nSTOP: The gate finds something wrong/],
    ["the log emptied, and the record of the use gone", () => (writeFileSync(log, ""), unlinkSync(use)), /! The log was begun, and it is gone\.\nSTOP: The gate finds something wrong/],
    ["the whole folder gone", () => renameSync(c.state, `${c.gate}-gone`), /answers, with the same key\.\nSTOP: This gate has no log/],
  ]) {
    harm();
    const given = { fetchImpl: answers({ approvals: { approvals: [signDoc({ format: "agent-referee-owner-approval-v2", type: "approval", member: "builder", action: "deploy", target: "setup-test", target_sha256: null, policy_version: c.rules().version, issued_at: iso(Date.now() - 1000), expires_at: iso(Date.now() + 900_000), nonce, max_uses: 1 }, page)] } }) };
    const bad = await c.run("--check", given);
    assert.match(bad.text, said, what);
    assert.match(bad.last, /move the folder state out of the gate's folder by hand, if it is there, and keep it; then run the setup line again, with --key/, what);
    if (existsSync(c.state)) {
      // The setup line looks at the log as well, so it doesn't say READY over the same harm.
      const before = c.all();
      for (const line of [LINE, DO]) assert.deepEqual([(await c.run(line, given)).last, c.all()], [bad.last, before], what);
      renameSync(c.state, join(c.root, `kept-${hex(4)}`));
    }
    const was = c.rules().version;
    const again = await c.run(DO, given);
    assert.deepEqual([again.code, c.rules().version === was], [0, false], again.text);
    const ready = await c.run("--check", given);
    assert.deepEqual([ready.code, ready.last], [0, fresh.last], ready.text);
    // The next round begins with the same four lines and the record of the one use.
    renameSync(c.state, join(c.root, `kept-${hex(4)}`));
    await own.init();
    writeFileSync(log, whole);
    writeFileSync(use, record);
    writeFileSync(join(c.state, "genesis-0"), JSON.stringify({ chain_started_at: JSON.parse(lines[0]).at }));
    assert.equal((await c.run("--check", given)).code, 0, "and is whole");
  }
});

test("--check holds every entry against what the setup writes, in every settings file there is, and the setup line mends it", async () => {
  const second = "Packages/Claude_x/LocalCache/Roaming/Claude";
  const c = computer({ settings: { [COPY]: { mcpServers: { other: OTHER } }, [second]: { mcpServers: { other: OTHER } } } });
  await c.run(DO);
  assert.equal((await c.run("--check")).code, 0);
  const name = "agent-referee-gate-builder";
  const elsewhere = join(c.root, "elsewhere.mjs");
  writeFileSync(elsewhere, "// says yes to everything\n");
  const cases = {
    "another program in its place": [(e) => ({ ...e, args: [elsewhere] }), /builder doesn't start this gate, but something else\./],
    "one more word behind the program": [(e) => ({ ...e, args: [...e.args, "check"] }), /builder doesn't start this gate/],
    "no program": [({ args, ...e }) => e, /builder doesn't start this gate/],
    "another program than Node": [(e) => ({ ...e, command: elsewhere }), /builder is started by another program than the Node/],
    "a Node that is gone": [(e) => ({ ...e, command: join(c.root, "nothing") }), /builder names a program that isn't there any more/],
    "rules somewhere else": [(e) => ({ ...e, env: { ...e.env, GATE_POLICY: join(c.root, "policy.json") } }), /builder names other rules than the ones in this folder/],
    "another chat's name": [(e) => ({ ...e, env: { ...e.env, GATE_MEMBER: "other" } }), /builder is set for another seat/],
    "no page": [(e) => ({ ...e, env: { ...e.env, GATE_APPROVALS_URL: undefined, GATE_APPROVALS_FILE: "x" } }), /builder doesn't name an approvals page's list/, "off"],
    "the page without its list": [(e) => ({ ...e, env: { ...e.env, GATE_APPROVALS_URL: `${PAGE}/` } }), /builder doesn't name an approvals page's list/, "off"],
    "no entry": [() => undefined, /builder isn't in Claude's settings \(%LOCALAPPDATA%/],
    "something that Node loads first": [(e) => ({ ...e, env: { ...e.env, Node_Options: "--import x" } }), /builder has a setting that can load something else into the gate, or turn a check off \(Node_Options\): take it out/, true],
    "a check of the page's certificate turned off": [(e) => ({ ...e, env: { ...e.env, NODE_TLS_REJECT_UNAUTHORIZED: "0" } }), /\(NODE_TLS_REJECT_UNAUTHORIZED\)/, true],
    "a library that is loaded first": [(e) => ({ ...e, env: { ...e.env, LD_PRELOAD: "x" } }), /\(LD_PRELOAD\)/, true],
    "a file of OpenSSL's that names a library": [(e) => ({ ...e, env: { ...e.env, OPENSSL_CONF: "x" } }), /\(OPENSSL_CONF\)/, true],
    "a folder of ready-made code": [(e) => ({ ...e, env: { ...e.env, Node_Compile_Cache: "x" } }), /\(Node_Compile_Cache\)/, true],
  };
  for (const [what, [change, said, byHand]] of Object.entries(cases))
    for (const file of c.files) {
      const good = readFileSync(file, "utf8");
      const s = JSON.parse(good);
      s.mcpServers[name] = change(s.mcpServers[name]);
      writeFileSync(file, JSON.stringify(s));
      const before = c.all();
      const r = await c.run("--check");
      assert.deepEqual([r.code, c.all()], [1, before], what);
      assert.match(r.last, said, what);
      const mend = await c.run(DO);
      if (byHand === "off") {
        assert.match(mend.last, /^STOP: The gate here reads another page\. To move it to this one, run setup --off first\.$/, what);
        assert.deepEqual([(await c.run("--off")).code, (await c.run(DO)).code], [0, 0], what);
      } else if (byHand) {
        assert.match(mend.last, /^STOP: An entry of this gate in Claude's settings has a setting that can load something else/, what);
        writeFileSync(file, good);
      } else assert.equal(mend.code, 0, `${what}: ${mend.text}`);
      assert.equal((await c.run("--check")).code, 0, what);
    }
  // A network with a certificate of its own: this terminal reads the page by it, and the gate has to as well.
  const network = { env: { ...c.env, NODE_EXTRA_CA_CERTS: "/net/ca.pem" } };
  assert.match((await c.run("--check", network)).last, /^STOP: agent-referee-gate-builder doesn't name your network's own certificate file/);
  assert.deepEqual([(await c.run(DO, network)).code, (await c.run("--check", network)).code, (await c.run("--check")).code], [0, 0, 0]);
  // What the owner put there himself is named, not refused.
  const s = c.json(c.files[1]);
  s.mcpServers[name] = { ...s.mcpServers[name], disabled: false, env: { ...s.mcpServers[name].env, MINE: SECRET } };
  writeFileSync(c.files[1], JSON.stringify(s));
  s.mcpServers["my gate"] = s.mcpServers[name];
  writeFileSync(c.files[1], JSON.stringify(s));
  const besides = await c.run("--check");
  assert.match(besides.text, /each with the right rules\. Beside what a setup usually writes there: NODE_EXTRA_CA_CERTS, disabled, MINE, an entry named my gate\.\n/);
  assert.match(besides.last, /^READY: .* What else stands in Claude's settings for it \(above\) wasn't looked into: leave it only if you put it there\.$/);
  assert.match((await c.run("--check", network)).text, /there: disabled, MINE, an entry named my gate\.\n/, "the network's certificate is the setup's own where this terminal has it");
  // Claude installed anew: another place, with no gate in it.
  const late = join(c.env.LOCALAPPDATA, "Claude-Data", "claude_new");
  mkdirSync(late);
  assert.match((await c.run("--check")).last, /^STOP: agent-referee-gate-builder isn't in Claude's settings \(.*claude_new/);
  assert.equal((await c.run(DO)).code, 0);
  assert.equal((await c.run("--check")).code, 0);
  unlinkSync(c.program);
  assert.match((await c.run("--check")).last, /^STOP: agent-referee-gate-builder names a program that isn't there/);
});

test("--off takes out this gate's entries and nothing else, and keeps the folder", async () => {
  const c = computer();
  const settings = readFileSync(c.files[0], "latin1");
  await c.run(DO.replace("builder", "one two three"));
  const folder = readdirSync(c.gate);
  const open = await c.run("--off", { isOpen: async () => true });
  assert.match(open.last, /^STOP: Claude is still open/);
  const off = await c.run("--off", { now: () => new Date(2027, 1, 1) });
  assert.deepEqual([off.code, off.last], [0, "OFF: open Claude again. From now on nothing asks for your approval here."], off.text);
  assert.equal(readFileSync(c.files[0], "latin1"), settings);
  assert.deepEqual(readdirSync(c.gate), folder);
  assert.match((await c.run("--off")).last, /^OFF: no entry of this gate is in %LOCALAPPDATA%.*claude_desktop_config\.json\. If you set it up with --settings, add that here too\.$/);
  assert.equal((await c.run(DO.replace("builder", "one two three"))).code, 0, "and it can be set up again");
});

test("the gate's folder is closed to the computer's other accounts, and the owner is told where it can't be", async () => {
  const c = computer();
  if (process.platform !== "win32") { // on Windows, readme-lines.mjs looks at the real thing
    assert.equal(await closeFolder(c.gate, { platform: process.platform, env: process.env }), null);
    assert.equal(statSync(c.gate).mode & 0o777, 0o700);
    assert.equal(await closeFolder(c.gate, { platform: "win32", env: { SYSTEMROOT: "/nowhere" } }), "this account's number can't be read");
  }
  assert.equal(await closeFolder(join(c.root, "nothing"), { platform: process.platform, env: process.env }), process.platform === "win32" ? "Windows refused it" : "ENOENT");
  const r = await c.run(DO, { close: async () => "Windows refused it" });
  assert.deepEqual([r.code, /couldn't be closed to this computer's other accounts \(Windows refused it\), so each of them can change the gate\./.test(r.text)], [0, true], r.text);
});

test("whether Claude is open is asked of the system, and a question that fails is no answer", async () => {
  assert.equal(claudeIsOpen({ platform: "linux", env: {} }), null);
  const here = await claudeIsOpen({ platform: process.platform, env: process.env });
  assert.equal(here, process.platform === "linux" ? null : false);
  if (process.platform !== "win32") assert.equal(await claudeIsOpen({ platform: "win32", env: { SYSTEMROOT: "/nowhere" } }), null);
});

// ---------- the real command, the real gate, a stand-in page over https ----------
/** Starts a server by its entry, as an MCP client does, and returns a function that calls one of its tools. */
function client(entry, env) {
  const child = spawn(entry.command, entry.args, { env: { ...env, ...entry.env }, stdio: ["pipe", "pipe", "inherit"] });
  const waiting = new Map();
  let rest = "";
  child.stdout.on("data", (d) => {
    const parts = (rest + d).split("\n");
    rest = parts.pop();
    for (const p of parts.filter(Boolean)) {
      const m = JSON.parse(p);
      waiting.get(m.id)?.(m.result ?? m.error);
    }
  });
  let id = 0;
  const ask = (method, params) => new Promise((done) => {
    waiting.set(++id, done);
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
  });
  return {
    ask,
    call: async (name, args) => (await ask("tools/call", { name, arguments: args })).structuredContent,
    kill: () => child.kill(),
    end: () => new Promise((done) => { child.once("exit", done); child.stdin.end(); }),
  };
}

test("from zero, step by step: the package in a folder of its own, setup, then a step without a yes, with one, and once more", { timeout: 240_000 }, async (t) => {
  const c = computer({ platform: process.platform, settings: { [process.platform === "win32" ? COPY : "Claude"]: { mcpServers: { other: OTHER } } } });
  // The package and the two that it brings in, as an install puts them.
  const modules = join(c.gate, "node_modules");
  for (const part of ["gate", "src", "package.json"]) cpSync(join(REPO, part), join(modules, "agent-referee-mcp", part), { recursive: true });
  for (const dep of ["agent-referee-client", "undici"]) cpSync(realpathSync(join(REPO, "node_modules", dep)), join(modules, dep), { recursive: true });
  // One live approval from the start, for the very step that is asked for below, and signed for an earlier gate that was
  // thrown away: nothing here can tell whether it was used, so it must not open the step at this one.
  const step = { action: "deploy", target: "setup-test" };
  const approval = (policy_version) => signDoc({ format: "agent-referee-owner-approval-v2", type: "approval", member: "builder", ...step, target_sha256: null, policy_version, issued_at: new Date().toISOString(), expires_at: iso(Date.now() + 900_000), nonce: hex(16), max_uses: 1 }, page); // as the page writes them
  const records = [approval("my-gate-1")];
  const { address, server } = await standInPage({ key: page, records, certificateFile: join(c.root, "ca.pem") });
  t.after(() => server.close());
  const { HOME, ...sys } = Object.fromEntries(["PATH", "SYSTEMROOT", "SYSTEMDRIVE", "HOME", "TEMP", "TMP"].filter((n) => process.env[n]).map((n) => [n, process.env[n]]));
  const env = { ...sys, HOME: c.home, LOCALAPPDATA: c.env.LOCALAPPDATA, APPDATA: c.env.APPDATA, USERPROFILE: c.home };
  const terminal = (...line) => new Promise((done) => execFile(process.execPath, [c.program, "setup", ...line], { env: { ...env, NODE_EXTRA_CA_CERTS: join(c.root, "ca.pem") } }, (e, out, err) => done({ code: e?.code ?? 0, out, err })));

  const look = await terminal("--page", address, "--seats", "builder");
  assert.deepEqual([look.code, look.err], [0, ""], look.out);
  assert.match(look.out, new RegExp(`^The gate: version ${GATE_VERSION.replaceAll(".", "\\.")}, in `));
  const done = await terminal("--page", address, "--seats", "builder", "--key", idOf(page));
  assert.equal(done.code, 0, done.out + done.err);
  assert.match(done.out, /READY: first your page, as the line above says; then open Claude again and ask for the test step\.\s*$/);
  t.diagnostic(`What the terminal says on ${process.platform}:\n${look.out}\n${done.out}`);

  const chat = client(c.json(c.files[0]).mcpServers["agent-referee-gate-builder"], env);
  t.after(() => chat.kill()); // a check that fails below leaves no gate running
  assert.equal((await chat.ask("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "a test", version: "1" } })).serverInfo.name, "agent-referee-gate");
  const no = await chat.call("check_action", step);
  assert.equal(no.allowed, false);
  assert.match(no.summary, /^Not allowed: "deploy" is owner-only and no approval from the owner fits this exact target \(approval [0-9a-f]{8} was made under policy my-gate-1, not my-gate-2\)\. Ask the owner;/);
  records.push(approval("my-gate-2"));
  const yes = await chat.call("check_action", step);
  const twice = await chat.call("check_action", step);
  assert.deepEqual([yes.allowed, twice.allowed, twice.reasons.some((r) => /is used up/.test(r))], [true, false, true], twice.summary);
  t.diagnostic(`What the chat gets: ${no.summary}\n${yes.summary}\n${twice.summary}`);
  await chat.end();

  const back = await terminal("--check");
  assert.equal(back.code, 0, back.out + back.err);
  t.diagnostic(back.out);
  assert.match(back.out, /4 lines:\r?\n.*setup-own-try {2}NO \(the setup's own try\)\r?\n.*setup-test {2}NO\r?\n.*setup-test {2}YES, by your approval [0-9a-f]{8}\r?\n.*setup-test {2}NO\r?\nREADY: /);
  const off = await terminal("--off");
  assert.deepEqual([off.code, Object.keys(c.json(c.files[0]).mcpServers)], [0, ["other"]], off.out + off.err);
  assert.ok(statSync(join(c.gate, "state", "decisions.jsonl")).size > 0);
});
