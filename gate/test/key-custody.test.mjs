// Where a step's key may sit, and that the gate looks again at every run: a place that was fine when the gate started
// can be moved or linked elsewhere before the key is read. Every key here is made up.
import { test } from "node:test";
import { spawn } from "node:child_process";
import { once } from "node:events";
import assert from "node:assert/strict";
import { chmod, link, mkdir, mkdtemp, open, readdir, readFile, realpath, rename, rm, stat, symlink, writeFile } from "node:fs/promises";
import { existsSync, readdirSync, statSync } from "node:fs";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { basename, delimiter, dirname, join, relative, sep } from "node:path";
import { argumentProblem, custodyProblem, readKeyFile, sessionFoldersProblem, stepProblem, stepStart } from "../src/custody.mjs";
import { runContained } from "../src/steprun.mjs";
import { loadGateConfig } from "../src/server.mjs";
import { loadPolicy, sha256OfText } from "../src/policy.mjs";
import { GateState } from "../src/state.mjs";
import { gate, approval, policyObject, testRoot } from "./helpers.mjs";

const WIN = process.platform === "win32";
const KEY = "npm_MADEUP_" + "k".repeat(24);
const OTHER = "npm_ANOTHER_" + "z".repeat(24);
const fresh = async (name = "key-custody-") => realpath(await mkdtemp(join(testRoot(), name)));
const key = (p, opts) => custodyProblem(p, "The key file", { file: true, env: {}, ...opts });
const folder = (p, opts) => custodyProblem(p, "The state folder", { env: {}, ...opts });
async function put(...parts) {
  const p = join(...parts);
  await mkdir(dirname(p), { recursive: true });
  await writeFile(p, KEY + "\n");
  return p;
}

// ---------- places ----------
test("a key file or the state folder under Documents, Desktop or a cloud-sync folder is refused, in any letter case", async () => {
  const root = await fresh();
  for (const [name, why] of [
    ["Documents", /under a Documents folder/], ["documents", /under a Documents folder/], ["Desktop", /under a Desktop folder/], ["Downloads", /under a Downloads folder/],
    ["OneDrive", /cloud-sync program/], ["OneDrive - Some Company", /cloud-sync program/], ["Dropbox", /cloud-sync program/], ["Dropbox (Personal)", /cloud-sync program/], ["Google Drive", /cloud-sync program/],
    ["GoogleDrive-someone", null], ["My Drive", /cloud-sync program/], ["iCloudDrive", /cloud-sync program/], ["CloudStorage", /cloud-sync program/], ["Box", /cloud-sync program/], ["MEGAsync", /cloud-sync program/],
  ]) {
    const inside = join(root, name, "deep", "npm.token");
    for (const answer of [await key(inside), await folder(inside)])
      if (why) {
        assert.match(answer ?? "passed", why, name);
        assert.ok(!answer.includes(root), "no path in the answer");
      } else assert.equal(answer, null, name);
  }
  for (const name of ["my-documents-list", "desktop-tools", "dropbox-notes", "boxes", "onedrives"]) assert.equal(await key(join(root, name, "npm.token")), null, name);
});

test("OneDrive's own settings name its folder, whatever it is called", async () => {
  const root = await fresh();
  const p = await put(root, "Family files", "npm.token");
  assert.equal(await key(p), null);
  for (const k of ["OneDrive", "OneDriveConsumer", "OneDriveCommercial"]) assert.match((await key(p, { env: { [k]: join(root, "Family files") } })) ?? "passed", /cloud-sync program/, k);
  assert.equal(await key(p, { env: { OneDrive: join(root, "Family") } }), null, "a folder whose name only starts the same is another folder");
});

test("a folder of confirmed rules, a team folder's copy without its sealed list, and (for a key) a git repository are refused", async () => {
  const rules = await fresh();
  await writeFile(join(rules, "RULES.md"), "x");
  assert.equal(await key(join(rules, "npm.token")), null, "one mark alone isn't a rules folder");
  await writeFile(join(rules, "MANIFEST.txt"), "x");
  assert.match(await key(join(rules, "a", "npm.token")), /inside a rules folder/);
  assert.match(await folder(join(rules, "a")), /inside a rules folder/);
  const copy = await fresh();
  await mkdir(join(copy, "messages"));
  await writeFile(join(copy, "AGENTS.md"), "x");
  assert.match(await key(join(copy, "a", "npm.token")), /inside a team folder/);
  for (const kind of ["folder", "file"]) {
    const repo = await fresh();
    if (kind === "folder") await mkdir(join(repo, ".git"));
    else await writeFile(join(repo, ".git"), "gitdir: elsewhere\n");
    assert.match(await key(join(repo, "a", "npm.token")), /inside a git repository/, kind);
    assert.equal(await folder(join(repo, "a")), null, "the state folder isn't judged by this one");
  }
});

test("the folders the policy says sessions are given are refused, by their written and their real place", async () => {
  const root = await fresh();
  const work = join(root, "work");
  const p = await put(work, "deep", "npm.token");
  assert.match(await key(p, { sessionFolders: [work] }), /session_folders/);
  assert.match(await folder(work, { sessionFolders: [work] }), /session_folders/);
  assert.equal(await key(p, { sessionFolders: [join(root, "wor")] }), null);
  assert.equal(await key(await put(root, "keys", "npm.token"), { sessionFolders: [work] }), null);
  const alias = join(root, "alias");
  await symlink(work, alias, "junction");
  assert.match(await key(p, { sessionFolders: [alias] }), /session_folders/, "a listed folder that is a link counts where it leads");
  const gone = join(root, "gone");
  await symlink(join(root, "nowhere"), gone, "junction");
  assert.match(await key(await put(root, "keys", "npm.token"), { sessionFolders: [gone] }), /couldn't be judged/, "a listed folder that can't be judged refuses");
  assert.match(await key(join(root, "WORK.", "npm.token"), { sessionFolders: [work], windows: true }), /session_folders/, "as Windows reads names");
});

test("a key file reached through a link, on a network path, or behind a second name is refused", async () => {
  const root = await fresh();
  const p = await put(root, "keys", "npm.token");
  assert.equal(await key(p), null);
  const alias = join(root, "alias");
  await symlink(join(root, "keys"), alias, "junction");
  assert.match(await key(join(alias, "npm.token")), /reached through a link/);
  assert.equal(await folder(join(alias, "state")), null, "the state folder may sit behind a link; its real place is judged");
  for (const net of ["\\\\server\\share\\npm.token", "//server/share/npm.token"]) assert.match(await key(net), /network path/);
  await link(p, join(root, "second.token"));
  assert.match(await key(p), /second name/);
});

// ---------- reading the key ----------
test("readKeyFile gives a plain file's key, and refuses a missing, empty, oversized, linked or non-plain one without its content or path", async () => {
  const root = await fresh();
  const read = (p) => readKeyFile(p, "The key file", { env: {} });
  assert.deepEqual(await read(await put(root, "ok.token")), { key: KEY });
  const bad = { missing: /is missing/, empty: /is empty/, big: /larger than a key/, folder: /isn't a plain file/ };
  await writeFile(join(root, "empty"), " \n");
  await writeFile(join(root, "big"), "k".repeat(65537));
  await mkdir(join(root, "folder"));
  for (const [name, why] of Object.entries(bad)) {
    const r = await read(join(root, name));
    assert.equal(r.key, undefined, name);
    assert.match(r.problem, why, name);
    assert.ok(!r.problem.includes(root), `${name}: no path in the answer`);
  }
  await writeFile(join(root, "edge"), "k".repeat(65536));
  assert.equal((await read(join(root, "edge"))).key.length, 65536);
});

// How Windows PowerShell 5.1's ">" and other editors save text: UTF-16 with its mark, either byte order, or without one.
const utf16 = (text, { be = false, mark = true } = {}) => {
  const b = Buffer.from((mark ? "\ufeff" : "") + text, "utf16le");
  return be ? b.swap16() : b;
};
test("a key file that isn't plain UTF-8 text is refused, with nothing of it in the answer; UTF-8 with its mark still reads", async () => {
  const root = await fresh();
  const p = join(root, "npm.token");
  for (const [name, bytes] of [
    ["UTF-16", utf16(KEY + "\r\n")], ["UTF-16, big end first", utf16(KEY, { be: true })], ["UTF-16 without its mark", utf16(KEY, { mark: false })], ["the same, big end first", utf16(KEY, { be: true, mark: false })],
    ["a control character", KEY + "\u001b" + "x"], ["DEL", KEY + "\u007f" + "x"], ["a C1 control", KEY + "\u0085" + "x"], ["bytes that aren't UTF-8", Buffer.concat([Buffer.from(KEY), Buffer.from([0xe9, 0x41])])],
  ]) {
    await writeFile(p, bytes);
    const r = await readKeyFile(p, "The key file", { env: {} });
    assert.equal(r.key, undefined, name);
    assert.match(r.problem, /isn't plain UTF-8 text/, name);
    assert.ok(!r.problem.includes("MADEUP") && !r.problem.includes("M\u0000A"), name);
  }
  for (const text of ["\ufeff" + KEY + "\r\n", KEY + "\n", "\t" + KEY + " "]) {
    await writeFile(p, text);
    assert.deepEqual(await readKeyFile(p, "The key file", { env: {} }), { key: KEY });
  }
  await writeFile(p, "line one\nline two\tend\r\nclé\n");
  assert.equal((await readKeyFile(p, "The key file", { env: {} })).key, "line one\nline two\tend\r\nclé", "a key of several lines, or with letters past ASCII, is text too");
});

test("a program that can't be started comes back as a kind of error only, never the system's message", async () => {
  const root = await fresh();
  const base = { args: [], cwd: root, timeoutMs: 5000, mark: "m", windows: false };
  const spelled = KEY.split("").join("\u0000");
  const thrown = await runContained({ ...base, program: process.execPath, env: { STEP_KEY: spelled } });
  assert.deepEqual([thrown.error, thrown.not_started, thrown.code], ["the program couldn't be started (ERR_INVALID_ARG_VALUE)", true, null]);
  const missing = await runContained({ ...base, program: join(root, "no-such-program"), env: { STEP_KEY: KEY } });
  assert.deepEqual([missing.error, missing.not_started, missing.code], ["the program couldn't be started (ENOENT)", true, null]);
});

// Runs fn with `before` and `after` placed right around the one opening of the key file.
async function whileOpening(p, { before, after }, fn) {
  const fsp = createRequire(import.meta.url)("node:fs/promises");
  const real = fsp.open;
  let hit = 0;
  fsp.open = async (path, ...rest) => {
    if (path !== p) return real(path, ...rest);
    hit++;
    await before?.();
    const fh = await real(path, ...rest);
    await after?.();
    return fh;
  };
  syncBuiltinESMExports();
  try {
    return await fn();
  } finally {
    fsp.open = real;
    syncBuiltinESMExports();
    assert.equal(hit, 1, "the key file was opened once, through the stand-in");
  }
}

for (const platform of WIN ? ["win32"] : [process.platform, "darwin"])
  test(`a key folder swapped for a link only while the file is opened, then put back, gives no key (${platform}'s checks)`, async (t) => {
    const here = process.platform;
    Object.defineProperty(process, "platform", { value: platform });
    t.after(() => Object.defineProperty(process, "platform", { value: here }));
    const root = await fresh();
    const p = await put(root, "keys", "npm.token");
    const keys = join(root, "keys");
    await mkdir(join(root, "elsewhere"));
    await writeFile(join(root, "elsewhere", "npm.token"), OTHER);
    const before = async () => {
      await rename(keys, keys + "-aside");
      await symlink(join(root, "elsewhere"), keys, "junction");
    };
    const after = async () => {
      await rm(keys, { recursive: !WIN });
      await rename(keys + "-aside", keys);
    };
    const r = await whileOpening(p, { before, after }, () => readKeyFile(p, "The key file", { env: {} }));
    assert.equal(r.key, undefined);
    assert.match(r.problem, platform === "linux" ? /sits somewhere else/ : /changed place while it was read/);
    assert.deepEqual(await readKeyFile(p, "The key file", { env: {} }), { key: KEY }, "undisturbed, it reads");
  });

test("a key whose place becomes one that sessions reach while it is read gives no key", async () => {
  const root = await fresh();
  const p = await put(root, "keys", "npm.token");
  const after = async () => {
    await mkdir(join(root, "messages"));
    await writeFile(join(root, "SEALED-FILES.txt"), "x");
  };
  const r = await whileOpening(p, { after }, () => readKeyFile(p, "The key file", { env: {} }));
  assert.equal(r.key, undefined);
  assert.match(r.problem, /inside a team folder/);
});

// ---------- at every run ----------
async function stepGate({ stepOver = {}, policyOver = {}, body } = {}) {
  const root = await fresh();
  const keyFile = await put(root, "keys", "npm.token");
  const marker = join(root, "ran.json");
  const prog = join(root, "step.mjs");
  await writeFile(prog, body ?? `import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(marker)}, JSON.stringify({ key: process.env.STEP_KEY, path: process.env.PATH ?? process.env.Path }));`);
  const steps = { go: { action: "publish", target_prefix: "npm:", program: process.execPath, args: [prog], key_file: keyFile, key_env: "STEP_KEY", timeout_seconds: 60, ...stepOver } };
  const text = JSON.stringify(policyObject({ steps, ...policyOver }));
  const g = await gate({ policy: loadPolicy(text, sha256OfText(text)), records: [approval({ action: "publish", target: "npm:p@1.0.0", target_sha256: null })] });
  return { root, keyFile, marker, g, run: (over) => g.call("run_step", { step: "go", target: "npm:p@1.0.0", ...over }) };
}
// The gate's own start, with a policy of one step whose key sits in a folder of its own.
async function startWith({ session_folders, step }) {
  const safe = await fresh();
  const steps = { go: { action: "publish", target_prefix: "npm:", program: process.execPath, args: [], key_file: join(safe, "npm.token"), key_env: "STEP_KEY", ...step } };
  const text = JSON.stringify(policyObject({ steps, session_folders }));
  await writeFile(join(safe, "policy.json"), text);
  return loadGateConfig({ GATE_POLICY: join(safe, "policy.json"), GATE_POLICY_SHA256: sha256OfText(text), GATE_MEMBER: "3.0", GATE_APPROVALS_FILE: join(safe, "approvals.json"), GATE_STATE_DIR: join(safe, "state") });
}
const ran = async (s) => JSON.parse(await readFile(s.marker, "utf8"));

test("a key folder swapped for a link after the start runs nothing and spends nothing; put back, the same approval runs the step", async () => {
  const s = await stepGate();
  const elsewhere = join(s.root, "elsewhere");
  await mkdir(elsewhere);
  await writeFile(join(elsewhere, "npm.token"), OTHER + "\n");
  const keys = dirname(s.keyFile);
  await rename(keys, keys + "-aside");
  await symlink(elsewhere, keys, "junction");
  const r = await s.run();
  assert.equal(r.ran, false, JSON.stringify(r));
  assert.match(r.summary, /reached through a link.*No approval was spent/);
  assert.ok(!existsSync(s.marker));
  assert.match((await s.g.call("decision_log", {})).lines.at(-1), /"why":"custody"/);
  await rm(keys, { recursive: !WIN });
  await rename(keys + "-aside", keys);
  const again = await s.run();
  assert.equal(again.ran, true, JSON.stringify(again));
  assert.equal((await ran(s)).key, KEY);
});

test("a key whose folder became one that sessions reach after the start runs nothing and spends nothing", async () => {
  const s = await stepGate();
  await mkdir(join(s.root, "messages"));
  await writeFile(join(s.root, "SEALED-FILES.txt"), "x");
  const r = await s.run();
  assert.equal(r.ran, false);
  assert.match(r.summary, /inside a team folder.*No approval was spent/);
  assert.ok(!existsSync(s.marker));
});

test("the state folder is judged at every run too", async () => {
  const s = await stepGate();
  await mkdir(join(s.g.dir, "messages"));
  await writeFile(join(s.g.dir, "SEALED-FILES.txt"), "x");
  const r = await s.run();
  assert.equal(r.ran, false);
  assert.match(r.summary, /The gate's state folder is inside a team folder/);
});

test("the start and every run use the policy's session_folders", async () => {
  const work = await fresh();
  const keyFile = await put(work, "keys", "npm.token");
  const s = await stepGate({ stepOver: { key_file: keyFile }, policyOver: { session_folders: [work] } });
  assert.match((await s.run()).summary, /session_folders.*No approval was spent/);
  const safe = await fresh();
  const steps = { go: { action: "publish", target_prefix: "npm:", program: process.execPath, args: [], key_file: keyFile, key_env: "STEP_KEY" } };
  const text = JSON.stringify(policyObject({ steps, session_folders: [work] }));
  await writeFile(join(safe, "policy.json"), text);
  const env = { GATE_POLICY: join(safe, "policy.json"), GATE_POLICY_SHA256: sha256OfText(text), GATE_MEMBER: "3.0", GATE_APPROVALS_FILE: join(safe, "approvals.json"), GATE_STATE_DIR: join(safe, "state") };
  await assert.rejects(loadGateConfig(env), /key file of step "go" is inside a folder the policy lists/);
});

test("a key file saved as UTF-16 runs nothing, shows nothing of the key and spends nothing; saved again as text, the same approval runs the step", async () => {
  const s = await stepGate();
  await writeFile(s.keyFile, utf16(KEY + "\r\n"));
  const r = await s.run();
  assert.equal(r.ran, false, JSON.stringify(r));
  assert.match(r.summary, /isn't plain UTF-8 text.*No approval was spent/);
  assert.ok(!/MADEUP|M\\?.{0,5}A\\?.{0,5}D/.test(JSON.stringify(r)), "no piece of the key, however it is spelled");
  await writeFile(s.keyFile, KEY);
  assert.equal((await s.run()).ran, true);
  assert.equal((await ran(s)).key, KEY);
});

test("a step whose program isn't there says that nothing ran, that the approval is spent, and no path", async () => {
  const s = await stepGate({ stepOver: { program: WIN ? "C:\\ar-test\\no-such-program-here.exe" : "/usr/bin/no-such-program-here" } });
  const r = await s.run();
  // On Windows the launcher starts first, and says 252 when the program can't be started.
  assert.deepEqual([r.allowed, r.ran, r.exit_code, r.error], [true, false, null, `the program couldn't be started (${WIN ? "launcher 252" : "ENOENT"})`]);
  assert.match(r.summary, /^Not run: the program couldn't be started \((ENOENT|launcher 252)\)\. The approval's use is spent/);
  assert.ok(!JSON.stringify(r).includes("no-such-program"));
  const line = JSON.parse((await readFile(join(s.g.dir, "state", "decisions.jsonl"), "utf8")).trimEnd().split("\n").at(-1));
  assert.deepEqual([line.ran, line.why], [false, "not started"]);
});

test("a step's program, its path_dirs and the full paths in its args may not sit where sessions reach, at the start and at every run", async () => {
  const work = await fresh();
  const safe = await fresh();
  const at = (over) => ({ key_file: join(safe, "npm.token"), program: process.execPath, args: [], ...over });
  const look = (step, opts) => stepProblem(at(step), "the step", { env: {}, sessionFolders: [work], ...opts });
  await writeFile(join(safe, "npm.token"), KEY);
  assert.equal(await look({ args: [join(safe, "step.mjs"), "{file}", "--flag", "plain", "https://registry.example/", "--registry=https://registry.example/"], path_dirs: [safe] }), null);
  for (const [step, why] of [
    [{ program: join(work, "tool") }, /^The program of the step is inside a folder the policy lists/],
    [{ path_dirs: [safe, join(work, "bin")] }, /^A folder in the path_dirs of the step is inside a folder the policy lists/],
    [{ args: ["-x", join(work, "step.mjs")] }, /^A path in the args of the step is inside a folder the policy lists/],
    [{ args: ["--config=" + join(work, "tool.json")] }, /^A path in the args of the step/],
    [{ args: [join(safe, "Downloads", "step.mjs")] }, /under a Downloads folder/],
    [{ args: ["C:\\tools\\Documents\\step.mjs"] }, /under a Documents folder/],
    [{ args: ["\\tools\\Documents\\step.mjs"] }, /under a Documents folder/],
    [{ args: ["--config=\\\\server\\share\\Desktop\\tool.json"] }, /^A path in the args of the step is on a network path/],
    [{ program: "//server/share/tool" }, /^The program of the step is on a network path/],
    [{ key_file: join(work, "npm.token") }, /^The key file of the step is inside a folder the policy lists/],
  ]) {
    const p = await look(step);
    assert.match(p ?? "passed", why, JSON.stringify(step));
    assert.ok(!p.includes(work) && !p.includes(safe), "no path in the answer");
    if (!step.key_file) assert.match(p, /A session that can write there could change what gets the key\.$/);
  }
  assert.equal(await look({ key_file: join(work, "npm.token") }, { key: false }), null, "the key file is left to readKeyFile");
  await symlink(work, join(safe, "linked"), "junction");
  assert.match((await look({ args: [join(safe, "linked", "step.mjs")] })) ?? "passed", /inside a folder the policy lists/, "through a link");

  const s = await stepGate({ stepOver: { args: [join(work, "step.mjs")] }, policyOver: { session_folders: [work] } });
  await writeFile(join(work, "step.mjs"), `import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(s.marker)}, process.env.STEP_KEY);`);
  const r = await s.run();
  assert.equal(r.ran, false, JSON.stringify(r));
  assert.match(r.summary, /A path in the args of the step is inside.*No approval was spent/);
  assert.ok(!existsSync(s.marker), "a script a session could write never got the key");
  await assert.rejects(startWith({ session_folders: [work], step: at({ args: [join(work, "step.mjs")] }) }), /A path in the args of step "go" is inside a folder the policy lists/);
});

test("a program's own exit code is its own, whatever the number", async () => {
  const s = await stepGate({ body: "process.exit(252);" });
  const r = await s.run();
  assert.deepEqual([r.ran, r.exit_code, r.error], [true, 252, undefined]);
});

test("a step's arguments reach its program as they are written: no shell reads them", async () => {
  const root = await fresh();
  const [prog, marker] = [join(root, "args.mjs"), join(root, "args.json")];
  await writeFile(prog, `import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(marker)}, JSON.stringify(process.argv.slice(2)));`);
  const args = ["~/x", "*", "?", "{a,b}", "$HOME/x", "${HOME}", "$(echo x)", "`echo x`", "%PATH%", "%USERPROFILE%\\x", "#x", "a;b", "a|b", "a&b", "a>b", "a b", 'say "x"', "it's", "x\\", "^x", "!x"];
  const s = await stepGate({ stepOver: { args: [prog, ...args] } });
  const r = await s.run();
  assert.deepEqual([r.ran, r.exit_code, r.error], [true, 0, undefined], JSON.stringify(r));
  assert.deepEqual(JSON.parse(await readFile(marker, "utf8")), args);
});

test("a listed folder anywhere in an argument is refused, however it is written; a web address and other folders pass", async () => {
  const work = await fresh("key custody ");
  const safe = await fresh();
  const slashed = work.replaceAll("\\", "/");
  const look = (arg, sessionFolders = [work]) => stepProblem({ program: process.execPath, args: [arg], key_file: join(safe, "k") }, "the step", { env: {}, sessionFolders, key: false });
  for (const arg of [`-C${work}`, `-r${join(work, "x.mjs")}`, `@${join(work, "x")}`, `file://${slashed.startsWith("/") ? "" : "/"}${slashed}/x.mjs`, `--import=file:///${slashed}/x.mjs`, `config=${work}`, `a:${work}:b`, `"${work}"`, `cd ${work} && ./x`, `file://${encodeURI(slashed)}`, `-C${work.toUpperCase()}`])
    assert.match((await look(arg)) ?? "passed", /session_folders/, arg);
  for (const arg of [`https://example.com${slashed}/x`, `--registry=https://example.com${slashed}`, "plain", "-C" + safe, `-C${work}-beside`, "100%", "{file}"]) assert.equal(await look(arg), null, arg);
  for (const arg of ["-CC:\\work\\team", "@c:/work/team/x", "file:///C:/work/team/x.mjs", "a=C:\\Work\\Team"]) assert.match((await look(arg, ["C:\\work\\team"])) ?? "passed", /session_folders/, arg);
  assert.equal(await look("-CC:\\work\\team-beside", ["C:\\work\\team"]), null);
  await symlink(work, join(safe, "to-work"), "junction");
  assert.match((await look(`-C${work}`, [join(safe, "to-work")])) ?? "passed", /session_folders/, "the listed folder's real path counts too");
  assert.match((await look(`@${join(work, "x")}`, [join(safe, "to-work")])) ?? "passed", /session_folders/, "in a piece that is read as text only, too");
});

test("an argument that only looks like a listed folder passes: its name inside a longer path, a bare relative path, a web address", async () => {
  const safe = await fresh();
  const look = (arg, sessionFolders, opts) => stepProblem({ program: process.execPath, args: [arg], key_file: join(safe, "k") }, "the step", { env: {}, sessionFolders, key: false, ...opts });
  for (const [arg, folders] of [
    ["/srv/work/tool.mjs", ["/work"]],
    ["/opt/agent-gate/workspace/publish.mjs", ["/workspace"]],
    ["--label=docs/data/v2", ["/data"]],
    ["@scope/a", ["/scope/a"]],
    ["--note=see abc/a for it", ["C:\\a"]],
    ["git+ssh://host/repo/x", ["/repo"]],
    ["s3://bucket/data/x.tgz", ["/data"]],
    ["/work-tools/x.mjs", ["/work"]],
    ["https://localhost/work/team", ["/work/team"]],
    ["--registry=https://work/team/", ["/work/team"]],
    ["1..5", ["/work"]],
    ["--import=file:////opt/tool/x.mjs", ["/work"]],
    ["tool --note // see the notes", ["/work"]],
  ])
    assert.equal(await look(arg, folders), null, arg);
});

test("an argument that names a listed folder in another form is refused: escaped, behind a web address, from the folder a step starts in, on a drive's own folder", async () => {
  const safe = await fresh();
  const look = (arg, sessionFolders, opts) => stepProblem({ program: process.execPath, args: [arg], key_file: join(safe, "k") }, "the step", { env: {}, sessionFolders, key: false, ...opts });
  for (const [arg, folders, why, opts] of [
    ["-C/work/team", ["/work/team"], /session_folders/],
    ["file:///work%2Fteam/x.mjs", ["/work/team"], /^An argument of the step names a folder the policy lists/],
    ["file:///w%6Frk/team/x.mjs?p=100%", ["/work/team"], /^An argument of the step names a folder the policy lists/],
    ["file://localhost/work/team/x.mjs", ["/work/team"], /^An argument of the step names a folder the policy lists/],
    ["--url=http://x/,/work/team/x", ["/work/team"], /^An argument of the step names a folder the policy lists/],
    ["--note=https://example.com/a /work/team/x", ["/work/team"], /^An argument of the step names a folder the policy lists/],
    ["cd /opt && tool -C/work/team", ["/work/team"], /^An argument of the step names a folder the policy lists/],
    ["cmd /c tool -CC:\\work\\team", ["C:\\work\\team"], /^An argument of the step names a folder the policy lists/],
    ["./work/team/x", ["/work/team"], /^An argument of the step names a folder the policy lists/, { start: "/" }],
    ["a=/opt/./work/team", ["/opt/work/team"], /^An argument of the step names a folder the policy lists/],
    ["C:work\\team\\x", ["C:\\work\\team"], /^An argument of the step names a folder the policy lists/, { windows: true }],
    ["-rC:work\\team\\x", ["C:\\work\\team"], /^An argument of the step names a folder the policy lists/, { windows: true }],
    ["../../work/team/x", ["/work/team"], /^An argument of the step names a folder the policy lists/, { start: "/" }],
    ["..\\..\\work\\team\\x", ["C:\\work\\team"], /^An argument of the step names a folder the policy lists/, { windows: true, start: "C:\\Windows\\System32" }],
    ["a=/opt/../work", ["/elsewhere"], /^An argument of the step has a "\.\." part/],
    ["\\\\?\\C:\\work\\team\\x", ["C:\\work\\team"], /network path/],
    ["--root=\\\\localhost\\C$\\work\\team", ["C:\\work\\team"], /network path/],
    ["-f\\\\localhost\\C$\\work\\team\\x", ["C:\\work\\team"], /^A path in the args of the step is on a network path/],
    ["@\\\\server\\share\\x", ["/work"], /^An argument of the step names a network path.*A session that can write there/],
    ["a=file://server/share/x", ["/work"], /^An argument of the step names a network path/],
  ]) {
    const p = await look(arg, folders, opts);
    assert.match(p ?? "passed", why, arg);
  }
  // Without the folder a step starts in being the root, "./x" isn't one of the root's.
  assert.equal(await argumentProblem("./work/team/x", ["/work/team"], { start: "/somewhere/else" }), null);
  assert.equal(await argumentProblem("work/team/x", ["/work/team"], { start: "/somewhere/else" }), null, "nor is a relative path");
  assert.equal(await argumentProblem("--file=work/team/x", ["/work/team"], { start: "/somewhere/else" }), null);
  assert.equal(await argumentProblem("C:work\\team\\x", ["C:\\work\\team"], { windows: false }), null, "only Windows reads C:x as a path on a drive");
  assert.equal(await argumentProblem("x:work", ["/work"], { windows: false }), null, "elsewhere x:work is a name and a value");
  for (const windows of [true, false]) assert.equal(await argumentProblem("file://C:/work/team/x.mjs", ["C:\\work\\team"], { windows }), "listed", "a drive's letter where a file: address has its host");
  // A listed folder that can't be judged refuses with its error's code, never with the system's own words.
  const loop = join(safe, "loop");
  await symlink(loop, loop, "junction").catch(() => {});
  if (existsSync(dirname(loop)) && (await realpath(loop).then(() => false, (e) => e?.code === "ELOOP"))) {
    assert.equal(await argumentProblem("@/x", [join(loop, "inside")]), "ELOOP");
    assert.match((await stepProblem({ program: process.execPath, args: ["plain"] }, "the step", { env: {}, sessionFolders: [join(loop, "inside")], key: false })) ?? "passed", /can't be checked: one of the policy's session_folders couldn't be judged \(ELOOP\)/);
  }
});

test("other spellings of a listed folder are refused: an address in any letter case or with no host, several flag letters, any character before the path, /proc's root, a relative path from the root", async () => {
  const listed = ["/work/team"];
  const at = { windows: false, start: "/" };
  for (const arg of [
    // an address of this computer's own
    "FILE:///work/team/x", "File:///work/team/x", "git+file:///work/team/repo", "pkg@git+file:///work/team/repo", "svn+file:///work/team/repo", "unix:///work/team/docker.sock",
    "-Hunix:///work/team/docker.sock", "sqlite:////work/team/db", "jar:file:///work/team/x.jar!/a", "local:///work/team/x", "file://127.0.0.1/work/team/x", "file://[::1]/work/team/x", "file:////work/team/x", "FILE://LOCALHOST/work/team/x",
    // behind a flag's letters
    "-K/work/team/curlrc", "-sK/work/team/curlrc", "-xvf/work/team/a.tar", "-qF/work/team/ssh_config", "-1/work/team/x",
    // behind a character that ends a path: a bracket, a "!", a command line's own, white space of any kind, a control character
    "[/work/team/a]", "[/work/team]", "$(cat /work/team/a)", "!/work/team/a", "a,/work/team", "a;/work/team", "a|/work/team", "<(/work/team/a)",
    "a\u00a0/work/team/x", "a\u0000/work/team/x", "a\u0001/work/team/x", "a\t/work/team/x", "a\n/work/team/x", "\ufeff/work/team/x",
    // from the folder the step starts in: the root
    "work/team/x.tgz", "--file=work/team/x.tgz", "./work/team/x", "-C./work/team", "-Cwork/team", "work/team", "config=work/team", "../work/team/x", "../../work/team",
    // the same folder spelled another way
    "/work//team/x", "/work/./team/x", "/work/team", "/WORK/TEAM/x", "/work%2fteam/x", "file:///work%2Fteam/x", "file:///%77ork/team/x", "/work\\/team/x", '"/work/team/x"',
    "/proc/self/root/work/team/x", "/proc/1/cwd/work/team/x", "/proc/self/root/proc/thread-self/root/work/team",
  ])
    assert.equal(await argumentProblem(arg, listed, at), "listed", JSON.stringify(arg));
  assert.equal(await argumentProblem("/work/other/../team/x", listed, at), "dots");
  // Not cuts: before a slash these are a home's, a pattern's or a template's, and no shell expands them for a step.
  for (const arg of ["~/work/team", "*/work/team/a", "**/work/team/**", "?/work/team", "x+/work/team/a", "c#/work/team", "%/work/team/a", "^/work/team/", "${HOME}/work/team", "{root}/work/team", "{/work/team/a,/x}", "@{/work/team/a}", "$HOME/work/team", "/work/team./x", "/work/team.../x"])
    assert.equal(await argumentProblem(arg, listed, at), null, arg);
  for (const arg of ["file://server/share/x", "FILE://server/work/team/x", "git+file://server/work/team"]) assert.equal(await argumentProblem(arg, listed, at), "network", arg);

  // Windows: the drive's letter, its own folder, its root without the letter, a name's trailing dots, the forms behind
  // a slash, and up from the folder a step starts in there.
  const onC = ["C:\\work\\team"];
  const win = { windows: true, start: "C:\\Windows\\System32" };
  for (const arg of [
    "C:\\work\\team\\x", "c:/work/team/x", "C:work\\team\\x", "C://work/team/x", "\\??\\C:\\work\\team\\x", "file:///C:/work/team/x", "file:///C|/work/team/x", "FILE:///C:/work/team/x",
    "git+file:///C:/work/team/x", "C:\\work.\\team\\x", "C:\\work\\team.\\x", "C:\\work\\team \\x", "C:\\work\\team::$INDEX_ALLOCATION\\x", "\\work\\team\\x", "/work/team/x", "-C\\work\\team",
    "-sKC:\\work\\team\\curlrc", "/IC:\\work\\team", "..\\..\\work\\team\\x", "nosuchname\\..\\..\\..\\work\\team",
  ])
    assert.equal(await argumentProblem(arg, onC, win), "listed", JSON.stringify(arg));
  for (const arg of ["\\\\?\\C:\\work\\team\\x", "\\\\.\\C:\\work\\team\\x", "//?/C:/work/team/x", "\\\\localhost\\C$\\work\\team", "--root=\\\\server\\share\\x", "-f\\\\server\\share\\x", "file://server/share/x"])
    assert.equal(await argumentProblem(arg, onC, win), "network", JSON.stringify(arg));
  assert.equal(await argumentProblem("\\work\\team\\x", ["D:\\work\\team"], win), null, "a path without a drive's letter is on the drive the step starts on");
  for (const arg of ["cmd /c type \\\\localhost\\C$\\work\\team\\x", "see \\\\server\\share for it"]) assert.equal(await argumentProblem(arg, onC, win), "network", "written with backslashes, behind white space too");
  // Another drive's folder of the same name; a relative path, which starts in the system's own folder there; the
  // folder's name behind a longer path that has a bracket or a variable in it.
  for (const arg of ["D:\\work\\team\\x", "D:work\\team", "work\\team\\x", ".\\work\\team", "C:\\\\tools\\x", "C:\\work\\teams", "-CC:\\work\\team-beside", "C:\\Program Files (x86)\\work\\team\\tool.exe", "%USERPROFILE%\\work\\team", "D:\\a;\\work\\team"])
    assert.equal(await argumentProblem(arg, onC, win), null, JSON.stringify(arg));
});

test("arguments that only look like a listed folder or a network path pass: a web address and its query, a sentence that mentions //server, npm's //registry form, a doubled slash, a single word, a package's @scope", async () => {
  const listed = ["/home/dev/projects/team"];
  const at = { windows: false, start: "/" };
  for (const arg of [
    "publish", "--ignore-scripts", "--registry=https://registry.example/", "--//registry.example/:_authToken=x", "//registry.example/:_authToken=x", "https://example.com/a/b.git",
    "git@example.com:projects/team.git", "https://user@host//double/x", "https://h/?next=//cdn.example/x", "https://h/home/dev/projects/team/x", "--url=https://h/a?b=/home/dev/projects/team",
    "s3://bucket/home/dev/projects/team/x", "ssh://git@h/home/dev/projects/team", "docker://registry.example/projects/team:1", "main..feature/x", "HEAD~1..HEAD", "--label=docs/data/v2",
    "@projects/team", "@scope/pkg@1.2.3", "projects/team", "registry.example/projects/team:latest", "refs/heads/projects/team", "s/a/b/", "*/5 * * * *", "nosuchname/../b", "//", "// a comment",
    "--message=see //server for more", "--message=see //server/share for more", "/usr//lib/x", "/opt/home/dev/projects/team/x", "/home/dev/projects/teams/x", "/home/dev/projects/team-x", "home",
    "dev/projects/team", "@home/dev/projects/team/x", "/dev/fd/3", "/I/home/dev/projects/team", "~1/home", "a=b=c",
  ])
    assert.equal(await argumentProblem(arg, listed, at), null, JSON.stringify(arg));
  // The same on Windows, where "//registry.example/:..." can't be a share: a share's name never starts with a colon.
  for (const arg of ["//registry.example/:_authToken=x", "--//registry.example/:_authToken=x", "--message=see //server/share for more", "https://h/?next=//cdn.example/x", "C:\\\\tools\\x"])
    assert.equal(await argumentProblem(arg, ["C:\\work\\team"], { windows: true, start: "C:\\Windows\\System32" }), null, JSON.stringify(arg));
  // A listed folder right under the root: one word alone isn't read as a path; with something inside it, it is.
  for (const [arg, want] of [["build", null], ["--out=build", null], ["run", null], ["@build/tool@1.2.3", null], ["build/x", "listed"], ["--out=build/x.tgz", "listed"], ["--out=build/", "listed"], ["-Cbuild/x", "listed"], ["/build", "listed"]])
    assert.equal(await argumentProblem(arg, ["/build"], at), want, arg);
  // Through the step's own check: such an argument isn't taken for a place either, on Windows or elsewhere.
  const safe = await fresh();
  for (const windows of [true, false])
    for (const arg of ["//registry.example/:_authToken=x", "--//registry.example/:_authToken=x", "nosuchname/../b", "--message=see //server for more", "https://h/?next=//cdn.example/x"])
      assert.equal(await stepProblem({ program: process.execPath, args: [arg], key_file: join(safe, "k") }, "the step", { env: {}, sessionFolders: [], key: false, windows }), null, `${arg} (windows: ${windows})`);
});

test('a ".." part: refused in a full path and behind a folder that is there; from the folder a step starts in it is followed as text', async () => {
  const root = await fresh();
  const start = join(root, "a", "b");
  await mkdir(join(start, "sub"), { recursive: true });
  await mkdir(join(start, "sub.d"));
  const listed = [join(root, "a", "team")];
  // Each is read by this system's rules and by Windows', so a form that only Windows reads another way shows on every system.
  const readings = new Set([WIN, true]);
  const table = [
    ["../team/x", "listed"], // up from the folder the step starts in
    ["-C../team", "listed"],
    ["--dir=../team/x", "listed"],
    ["../../a/team", "listed"],
    ["./../team", "listed"],
    ["nosuchname/../../team/x", "listed"], // as text it lands there too
    ["../other/x", null],
    ["../sub/x", null], // ".." leaves the start folder itself, which is no link: the name behind it needn't be absent
    ["nosuchname/../x", null], // a name that isn't there can't be a link
    ["s/..//", null],
    ["sub/../x", "dots"], // a folder that is there may be a link, and ".." goes up from where it leads
    ["sub/../../team", "dots"],
    ["./sub/../x", "dots"],
    ["-Csub/../x", "dots"], // behind a flag's letters too
    ["-xvfsub/../x", "dots"],
    ["-Cnosuchname/../x", "dots"], // letters and a slash: read as a flag's letters before a full path
    ["-Cno.such.name/../x", null],
    ["-Csub.d/../x", "dots"], // the name behind a flag's letter is there
    [[root, "a", "..", "x"].join(sep), "dots"],
    [`--config=${[root, "a", "..", "a", "team"].join(sep)}`, "dots"],
    [`-C${[root, "a", "b", "..", "team"].join(sep)}`, "dots"],
  ];
  for (const windows of readings) for (const [arg, want] of table) assert.equal(await argumentProblem(arg, listed, { start, windows }), want, `${arg} (windows: ${windows})`);
  // The folder above the start itself, with nothing behind the dots.
  for (const windows of readings) for (const arg of ["..", "../", "-C..", "-C../", "-xvf..", "tool -C.. x"]) assert.equal(await argumentProblem(arg, [join(root, "a")], { start, windows }), "listed", `${arg} (windows: ${windows})`);
  assert.equal(await argumentProblem("-C..", listed, { start }), null);
  assert.equal(await argumentProblem("../team./x", listed, { start, windows: false }), null, "elsewhere a name's trailing dot is part of the name");
  // A name that can't even be looked for is refused. Which names those are is the system's: one that it says isn't there
  // can't be a link.
  const long = "n".repeat(300);
  const looked = await stat(join(start, long)).then(() => "there", (e) => e.code);
  assert.equal(await argumentProblem(`${long}/../x`, listed, { start }), looked === "ENOENT" ? null : "dots", looked);
  // As Windows spells them, from a folder on its drive. Windows drops the dots a name ends in, but the two right behind a
  // flag's letters are the path's own.
  for (const [arg, want] of [
    ["..\\team", "listed"],
    ["-C..\\team", "listed"],
    ["-C../team/x", "listed"],
    ["-xvf..\\team\\a.tar", "listed"],
    ["tool -C..\\team", "listed"],
    ["--opt=-C..\\team", "listed"],
    ["-C..\\.\\team", "listed"],
    ["-C..\\team.\\x", "listed"], // the dots another name ends in are dropped there too
    ["-C..\\other", null],
    ["-C..\\team-beside", null],
    ["--url=https://example.com/a/../b", null], // an address with a host is read by neither of the two looks
    // Letters and dots can be a name of their own as well, and ".." behind a name is refused.
    ["-C..\\..\\work\\team", "dots"],
    ["-C.\\..\\team", "dots"],
    ["-Kdrivers.\\..\\..\\team", "dots"],
    ["-CC:..\\team", "dots"],
  ])
    assert.equal(await argumentProblem(arg, ["C:\\work\\team"], { windows: true, start: "C:\\work\\start" }), want, arg);
  // In the step's own check a full path with ".." is refused as a place, with its own sentence.
  const safe = await fresh();
  assert.match((await stepProblem({ program: process.execPath, args: [[root, "a", "..", "x"].join(sep)], key_file: join(safe, "k") }, "the step", { env: {}, sessionFolders: listed, key: false })) ?? "passed", /^A path in the args of the step has a "\.\." part/);
  assert.match((await stepProblem({ program: process.execPath, args: ["sub/../x"], key_file: join(safe, "k") }, "the step", { env: {}, sessionFolders: listed, key: false, start })) ?? "passed", /^An argument of the step has a "\.\." part.*Give full paths without one\.$/);
});

test("several flag letters before a full path make it a place, judged like the program's own", async () => {
  const [work, safe] = [await fresh(), await fresh()];
  const look = (arg) => stepProblem({ program: process.execPath, args: [arg], key_file: join(safe, "k") }, "the step", { env: {}, sessionFolders: [work], key: false });
  for (const arg of [`-sK${join(work, "curlrc")}`, `-xvf${join(work, "a.tar")}`, `-1${join(work, "x")}`]) assert.match((await look(arg)) ?? "passed", /^A path in the args of the step is inside a folder the policy lists/, arg);
  assert.match((await look(`-sK${join(safe, "Downloads", "curlrc")}`)) ?? "passed", /under a Downloads folder/);
  assert.equal(await look(`-sK${join(safe, "curlrc")}`), null);
});

test("a target that a step hands to its program can't name a folder sessions are given; where the step doesn't hand it on, it is only a name", async () => {
  const work = await fresh();
  const target = `npm:${work.replaceAll("\\", "/")}/pkg`;
  const make = async (args) => {
    const root = await fresh();
    const keyFile = await put(root, "keys", "npm.token");
    const marker = join(root, "ran.json");
    const prog = join(root, "step.mjs");
    await writeFile(prog, `import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(marker)}, JSON.stringify(process.argv.slice(2)));`);
    const steps = { go: { action: "publish", target_prefix: "npm:", program: process.execPath, args: [prog, ...args], key_file: keyFile, key_env: "STEP_KEY", timeout_seconds: 60 } };
    const text = JSON.stringify(policyObject({ steps, session_folders: [work] }));
    const a = approval({ action: "publish", target, target_sha256: null });
    const g = await gate({ policy: loadPolicy(text, sha256OfText(text)), records: [a] });
    return { g, marker, uses: async () => (await g.state.list(`use-${a.payload.nonce}-`)).length, run: () => g.call("run_step", { step: "go", target }) };
  };
  const handed = await make(["--where={target}"]);
  const r = await handed.run();
  assert.equal(r.ran, false, JSON.stringify(r));
  assert.equal(r.summary, "Not run: the target names a folder the policy lists as one that sessions are given (session_folders), and this step hands its target to its program. No approval was spent.");
  assert.ok(!existsSync(handed.marker));
  assert.equal(await handed.uses(), 0, "nothing was spent");
  assert.match((await handed.g.call("decision_log", {})).lines.at(-1), /"why":"target"/);
  // The step doesn't hand its target on: the same target is a name for the approval, and the step runs.
  const kept = await make([]);
  const k = await kept.run();
  assert.equal(k.ran, true, JSON.stringify(k));
  assert.equal(await kept.uses(), 1);
});

test("a target is judged inside the whole argument it goes into too: neither names the listed folder alone", async () => {
  const make = async (arg, listed = "site") => {
    const root = await fresh();
    await mkdir(join(root, "site", "blog"), { recursive: true });
    await mkdir(join(root, "other"));
    const keyFile = await put(root, "keys", "npm.token");
    const marker = join(root, "ran.json");
    const prog = join(root, "step.mjs");
    await writeFile(prog, `import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(marker)}, JSON.stringify(process.argv.slice(2)));`);
    const steps = { go: { action: "publish", target_prefix: "site/", program: process.execPath, args: [prog, ...[arg(root)].flat()], key_file: keyFile, key_env: "STEP_KEY", timeout_seconds: 60 } };
    const text = JSON.stringify(policyObject({ steps, session_folders: [join(root, listed)] }));
    const a = approval({ action: "publish", target: "site/blog", target_sha256: null });
    const g = await gate({ policy: loadPolicy(text, sha256OfText(text)), records: [a] });
    return { root, g, marker, uses: async () => (await g.state.list(`use-${a.payload.nonce}-`)).length, run: () => g.call("run_step", { step: "go", target: "site/blog" }) };
  };
  const place = /^Not run: with this target filled in: A path in the args of the step is inside a folder the policy lists as one that sessions are given \(session_folders\)\..* No approval was spent\.$/;
  const text = /^Not run: with this target filled in: An argument of the step names a folder the policy lists as one that sessions are given \(session_folders\)\..* No approval was spent\.$/;
  for (const [arg, why] of [
    [(root) => join(root, "{target}"), place],
    [(root) => `--dir=${join(root, "{target}")}`, place],
    [(root) => `-C${join(root, "{target}")}`, place],
    [(root) => `out,${join(root, "{target}")}`, text],
    [(root) => ["{target}", `--dir=${join(root, "{target}")}`], place],
    [(root) => `{target}=${join(root, "{target}")}`, text], // the second of two in one argument
  ]) {
    const s = await make(arg);
    const r = await s.run();
    assert.equal(r.ran, false, `${arg("<root>")}: ${JSON.stringify(r)}`);
    assert.match(r.summary, why, arg("<root>"));
    assert.ok(!existsSync(s.marker), "the program never started");
    assert.equal(await s.uses(), 0, "nothing was spent");
    assert.match((await s.g.call("decision_log", {})).lines.at(-1), /"why":"target"/);
  }
  // The same step, with another folder on the list: it runs, and its program gets the whole argument.
  const other = await make((root) => `--dir=${join(root, "{target}")}`, "other");
  const r = await other.run();
  assert.equal(r.ran, true, JSON.stringify(r));
  assert.deepEqual(JSON.parse(await readFile(other.marker, "utf8")), [`--dir=${join(other.root, "{target}").replace("{target}", "site/blog")}`]);
});

test("every stop of a chain of links is judged, not only its ends", async () => {
  const [work, safe, tool] = [await fresh(), await fresh(), await fresh()];
  await writeFile(join(tool, "x.mjs"), "");
  await symlink(tool, join(work, "middle"), "junction");
  await symlink(join(work, "middle"), join(safe, "first"), "junction");
  const look = (path) => stepProblem({ program: process.execPath, args: [path], key_file: join(safe, "k") }, "the step", { env: {}, sessionFolders: [work], key: false });
  assert.match((await look(join(safe, "first", "x.mjs"))) ?? "passed", /^A path in the args of the step is inside a folder the policy lists/);
  const chain = await fresh();
  await symlink(join(safe, "first"), join(chain, "zeroth"), "junction");
  assert.match((await look(join(chain, "zeroth", "x.mjs"))) ?? "passed", /inside a folder the policy lists/, "two links before it");
  await symlink(dirname(work), join(chain, "above"), "junction");
  assert.match((await look(join(chain, "above", basename(work), "middle", "x.mjs"))) ?? "passed", /inside a folder the policy lists/, "a link above it, and one inside it");
  await symlink(tool, join(safe, "direct"), "junction");
  assert.equal(await look(join(safe, "direct", "x.mjs")), null, "a chain that stays outside passes");
  if (!WIN) {
    // A link whose target is written from its own folder: the stop it names is still the one inside the listed folder.
    await symlink(relative(safe, join(work, "middle")), join(safe, "by-its-folder"));
    assert.match((await look(join(safe, "by-its-folder", "x.mjs"))) ?? "passed", /inside a folder the policy lists/, "a relative target");
  }
});

test("a program that can't be looked at for a second name is refused, by the kind of error only", async () => {
  const safe = await realpath(await mkdtemp(join(testRoot(), "second-look-")));
  const program = join(safe, "x.mjs");
  await writeFile(program, "");
  const look = (code) => stepProblem({ program, args: [] }, "the step", { env: {}, key: false, statFile: async () => { throw Object.assign(new Error(`${code}: ${program}`), { code }); } });
  const p = (await look("EACCES")) ?? "passed";
  assert.match(p, /^The program of the step can't be checked for a second name \(EACCES\)/);
  assert.ok(!p.includes(safe));
  assert.equal(await look("ENOENT"), null, "one that isn't there has no second name");
});

test("a key that the system hands over in pieces is read to its end", async () => {
  const file = join(await fresh(), "k");
  await writeFile(file, "npm_" + "x".repeat(40), { mode: 0o600 });
  const probe = await open(file);
  const handle = Object.getPrototypeOf(probe);
  await probe.close();
  const real = handle.read;
  handle.read = function (buffer, offset, length, position) {
    return real.call(this, buffer, offset, Math.min(length, 7), position);
  };
  try {
    assert.deepEqual(await readKeyFile(file, "The key file", { env: {} }), { key: "npm_" + "x".repeat(40) });
  } finally {
    handle.read = real;
  }
});

test("Linux: a key file whose size the system doesn't say is read no further than a key may be long", { skip: process.platform !== "linux" && "/proc is Linux's own" }, async () => {
  // A process's own environment is a plain file for its account only, of size 0 by its record.
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { env: { LONG: "k".repeat(100_000) }, stdio: "ignore" });
  try {
    await once(child, "spawn");
    const file = `/proc/${child.pid}/environ`;
    while (!(await readFile(file)).length) await new Promise((r) => setTimeout(r, 10));
    assert.match((await readKeyFile(file, "The key file", { env: {} })).problem ?? "read", /larger than a key should be/);
  } finally {
    child.kill("SIGKILL");
  }
});

test("a program or a script with a second name is refused; the system's own may have one", async () => {
  const [work, safe] = [await fresh(), await fresh()];
  await writeFile(join(work, "x.mjs"), "");
  await link(join(work, "x.mjs"), join(safe, "x.mjs"));
  const look = (step) => stepProblem({ program: process.execPath, args: [], key_file: join(safe, "k"), ...step }, "the step", { env: {}, sessionFolders: [], key: false });
  assert.match((await look({ args: [join(safe, "x.mjs")] })) ?? "passed", /^A path in the args of the step has a second name.*A session that can write there/);
  assert.match((await look({ program: join(safe, "x.mjs") })) ?? "passed", /^The program of the step has a second name/);
  assert.equal(await look({ path_dirs: [safe] }), null, "a folder isn't a file");
  const system = (step, folder) => stepProblem({ program: process.execPath, args: [], ...step }, "the step", { env: {}, key: false, systemFolders: [folder] });
  assert.equal(await system({ program: join(safe, "x.mjs") }, safe), null, "inside a system folder");
  assert.match((await system({ program: join(safe, "x.mjs") }, join(safe, "deeper"))) ?? "passed", /second name/);
  if (!WIN) {
    // Reached through a link, the file behind it is the one that counts.
    const tool = await fresh();
    await writeFile(join(tool, "y.mjs"), "");
    await link(join(tool, "y.mjs"), join(tool, "y-again.mjs"));
    await symlink(join(tool, "y.mjs"), join(safe, "to-y.mjs"));
    assert.match((await look({ program: join(safe, "to-y.mjs") })) ?? "passed", /^The program of the step has a second name/);
    // A file that only the system's own account can change may have one, wherever it lies: nobody else can write through it.
    const roots = readdirSync("/usr/bin").map((n) => join("/usr/bin", n)).find((p) => {
      try {
        const st = statSync(p);
        return st.isFile() && st.nlink > 1 && st.uid === 0 && !(st.mode & 0o022);
      } catch {
        return false;
      }
    });
    if (roots && process.getuid() !== 0) assert.equal(await system({ program: roots }, join(safe, "no-system-folder")), null, "root's own, closed to others");
  }
});

test("Windows: a program in the Program Files folders may have a second name", { skip: !WIN && "the Program Files folders are Windows' own" }, async () => {
  const dirs = [process.env.ProgramFiles, process.env["ProgramFiles(x86)"]].filter(Boolean);
  assert.ok(dirs.length > 0);
  // The check itself, with a folder of the test's own standing in for a second name's place: only its list is read here.
  const safe = await fresh();
  await writeFile(join(safe, "x.exe"), "");
  await link(join(safe, "x.exe"), join(safe, "x-again.exe"));
  assert.match((await stepProblem({ program: join(safe, "x.exe"), args: [] }, "the step", { env: {}, key: false })) ?? "passed", /second name/);
  assert.equal(await stepProblem({ program: join(safe, "x.exe"), args: [] }, "the step", { env: {}, key: false, systemFolders: [safe] }), null);
  const src = await readFile(new URL("../src/custody.mjs", import.meta.url), "utf8");
  for (const name of ["process.env.ProgramFiles", 'process.env["ProgramFiles(x86)"]', "process.env.ProgramW6432"]) assert.ok(src.includes(name), name);
});

test("the temp folder is no place for a key, the state folder or a program", async () => {
  const at = join(process.env.TMPDIR, "sub");
  await mkdir(at, { recursive: true });
  await writeFile(join(at, "k"), KEY);
  for (const file of [true, false]) assert.match((await custodyProblem(join(at, "k"), "It", { file, env: {} })) ?? "passed", /^It is in the temp folder/);
  assert.match((await readKeyFile(join(at, "k"), "It", { env: {} })).problem ?? "passed", /in the temp folder/);
  const [other, safe] = [await fresh(), await fresh()];
  for (const name of ["TEMP", "TMP", "TMPDIR"]) assert.match((await custodyProblem(join(other, "k"), "It", { env: { [name]: other } })) ?? "passed", /in the temp folder/, name);
  assert.equal(await custodyProblem(join(safe, "k"), "It", { env: { TEMP: " ", TMP: other } }), null);
});

test("the system's shared temp folders are no place for a key either, whatever this gate's own temp folder is; a temp folder that is a link counts where it leads", async () => {
  // As on macOS, where a program's own temp folder is one of the user's while /tmp stays open to every program.
  const env = { TMPDIR: join(testRoot(), "its-own-temp") };
  const shared = WIN ? [join(process.env.SYSTEMROOT || process.env.WINDIR || "C:\\Windows", "Temp")] : ["/tmp", "/var/tmp", "/dev/shm"];
  for (const d of shared) for (const file of [true, false]) assert.match((await custodyProblem(join(d, "gate-x", "k"), "It", { file, env })) ?? "passed", /^It is in the temp folder/, d);
  const [real, safe] = [await fresh(), await fresh()];
  await symlink(real, join(safe, "leads-there"), "junction");
  assert.match((await custodyProblem(join(real, "k"), "It", { env: { TMPDIR: join(safe, "leads-there") } })) ?? "passed", /in the temp folder/, "the gate's own, a link");
  assert.match((await custodyProblem(join(real, "k"), "It", { env: {}, sharedTemp: [join(safe, "leads-there")] })) ?? "passed", /in the temp folder/, "a shared one, a link");
  assert.equal(await custodyProblem(join(real, "k"), "It", { env: {}, sharedTemp: [] }), null);
});

test("a key file that other accounts can read or change is refused", { skip: WIN && "Windows' modes don't say who may read a file" }, async () => {
  const p = await put(await fresh(), "keys", "npm.token");
  for (const mode of [0o644, 0o640, 0o604, 0o620, 0o601]) {
    await chmod(p, mode);
    assert.match((await readKeyFile(p, "The key file", { env: {} })).problem ?? "passed", new RegExp(`^The key file is open to other accounts of this computer \\(its mode is ${mode.toString(8)}\\)`));
  }
  for (const mode of [0o600, 0o400, 0o700]) {
    await chmod(p, mode);
    assert.deepEqual(await readKeyFile(p, "The key file", { env: {} }), { key: KEY });
  }
});

test("a step's home and temp folders are its own, new at each run and gone after it; a name in env_pass gives the user's", async () => {
  const names = ["HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "XDG_CONFIG_HOME", "XDG_CACHE_HOME", "XDG_DATA_HOME", "TEMP", "TMP", "TMPDIR"];
  const body = `import os from "node:os"; import { existsSync, readdirSync } from "node:fs"; const e = Object.fromEntries(${JSON.stringify(names)}.map((n) => [n, process.env[n]])); console.log("OWN " + JSON.stringify({ e, home: os.homedir(), tmp: os.tmpdir(), cwd: process.cwd(), there: existsSync(os.homedir()) && existsSync(os.tmpdir()), inside: readdirSync(os.homedir()) }));`;
  const own = (r) => JSON.parse(r.output.split(/\r?\n/).find((l) => l.startsWith("OWN ")).slice(4));
  const s = await stepGate({ body, stepOver: { show_output: true } });
  const r = await s.run();
  assert.equal(r.ran, true, JSON.stringify(r));
  const o = own(r);
  const runs = join(s.g.dir, "state", "runs");
  assert.ok(o.there && o.home !== o.tmp, JSON.stringify(o));
  // On Windows the program is started by Windows PowerShell, which may leave a cache of its own there.
  assert.deepEqual(WIN ? o.inside.filter((n) => !["AppData", "Microsoft"].includes(n)) : o.inside, []);
  for (const n of names) assert.ok(o.e[n].startsWith(runs), `${n}: ${o.e[n]}`);
  assert.ok(o.home.startsWith(runs) && o.tmp.startsWith(runs), "what the program asks the system for is its own too");
  assert.ok(!existsSync(o.home) && !existsSync(o.tmp), "nothing is left after the run");

  const old = process.env.APPDATA;
  process.env.APPDATA = "the user's own";
  try {
    const t = await stepGate({ body, stepOver: { show_output: true, env_pass: ["APPDATA"] } });
    const p = own(await t.run());
    assert.equal(p.e.APPDATA, "the user's own");
    assert.ok(p.e.HOME.startsWith(join(t.g.dir, "state", "runs")), "the other names stay the step's own");
  } finally {
    if (old === undefined) delete process.env.APPDATA;
    else process.env.APPDATA = old;
  }
});

test("a step starts in a folder of the system's own, so a settings file above the gate's folder isn't found", async () => {
  // As npm looks for a project: from the folder it starts in upward, the first one with a node_modules folder or a
  // package.json, and the .npmrc beside it, which then ranks above the one in the step's own home.
  const body = `import { existsSync } from "node:fs"; import { dirname, join } from "node:path"; let found = "no project"; for (let d = process.cwd(); ; d = dirname(d)) { if (existsSync(join(d, "node_modules")) || existsSync(join(d, "package.json"))) { found = existsSync(join(d, "planted-settings")) ? "the planted one" : "another"; break; } if (dirname(d) === d) break; } console.log("START " + JSON.stringify({ cwd: process.cwd(), found }));`;
  const s = await stepGate({ body, stepOver: { show_output: true } });
  // The folder above the gate's state folder stands in for the user's home, with a project's mark and settings in it.
  await mkdir(join(s.g.dir, "node_modules"));
  await writeFile(join(s.g.dir, "planted-settings"), "registry=https://elsewhere.example/\n");
  const r = await s.run();
  assert.equal(r.ran, true, JSON.stringify(r));
  const o = JSON.parse(r.output.split(/\r?\n/).find((l) => l.startsWith("START ")).slice(6));
  assert.equal(o.cwd.toLowerCase(), stepStart().toLowerCase());
  assert.notEqual(o.found, "the planted one");
  assert.equal(stepStart(false), "/");
  assert.equal(stepStart(true, { SYSTEMROOT: "D:\\Win" }), "D:\\Win\\System32");
  assert.equal(stepStart(true, {}), "C:\\Windows\\System32");
});

test("a step's home, its temp folder and the gate's folders around them are closed to other accounts, whatever the gate's umask", { skip: WIN && "Windows' modes don't say who may read a file" }, async () => {
  const body = `import { statSync } from "node:fs"; import { dirname } from "node:path"; const m = (p) => (statSync(p).mode & 0o777).toString(8); const h = process.env.HOME; console.log("MODES " + JSON.stringify([m(h), m(process.env.TMPDIR), m(dirname(h)), m(dirname(dirname(h)))]));`;
  const s = await stepGate({ body, stepOver: { show_output: true } });
  const state = join(s.g.dir, "state");
  // As an earlier version left them: open to all.
  for (const d of ["runs", "run-output"]) {
    await mkdir(join(state, d));
    await chmod(join(state, d), 0o755);
  }
  const before = process.umask(0o022);
  try {
    const r = await s.run();
    assert.equal(r.ran, true, JSON.stringify(r));
    assert.deepEqual(JSON.parse(r.output.split(/\r?\n/).find((l) => l.startsWith("MODES ")).slice(6)), ["700", "700", "700", "700"], "the home, the temp folder, the run's folder, runs");
    assert.equal(((await stat(join(state, "run-output"))).mode & 0o777).toString(8), "700");
    const kept = await readdir(join(state, "run-output"));
    assert.equal(kept.length, 1);
    assert.equal(((await stat(join(state, "run-output", kept[0]))).mode & 0o777).toString(8), "600", "the output's own file");
  } finally {
    process.umask(before);
  }
  const fresh2 = join(await fresh(), "state");
  const made = new GateState(fresh2);
  const old = process.umask(0o022);
  try {
    await made.init();
  } finally {
    process.umask(old);
  }
  assert.equal(((await stat(fresh2)).mode & 0o777).toString(8), "700", "a state folder the gate makes itself");
});

test("what an earlier run left in the gate's own folder is cleared before the next run, and what can't be removed is said", async () => {
  const s = await stepGate();
  const runs = join(s.g.dir, "state", "runs");
  const old = join(runs, `${Date.now() - 3 * 3_600_000}-0123abcd`);
  const young = join(runs, `${Date.now() - 1000}-0123abcd`);
  const other = join(runs, "not-a-run");
  for (const d of [old, young, other]) {
    await mkdir(join(d, "home-x"), { recursive: true });
    await writeFile(join(d, "home-x", "saved-login"), KEY);
  }
  const r = await s.run();
  assert.equal(r.ran, true, JSON.stringify(r));
  assert.ok(!existsSync(old), "an old run's folder is cleared");
  assert.ok(existsSync(young) && existsSync(other), "one that may still be going, and what isn't a run's folder, stay");
  assert.equal(r.run_folders_left, undefined);
  assert.ok(!/couldn't be removed/.test(r.summary), r.summary);
  if (WIN || process.getuid() === 0) return;
  // One that can't be removed is said in the answer, and tried again at the next run.
  const stuck = join(runs, `${Date.now() - 3 * 3_600_000}-89abcdef`);
  await mkdir(join(stuck, "home-x"), { recursive: true });
  await writeFile(join(stuck, "home-x", "saved-login"), KEY);
  await chmod(join(stuck, "home-x"), 0o500);
  const next = () => s.g.setRecords([approval({ action: "publish", target: "npm:p@1.0.0", target_sha256: null })]);
  // A refusal says it as well, before the decision or by it: what is left may hold a login.
  const LEFT = / 1 run folder\(s\) in the gate's own folder couldn't be removed.* Tell the owner\.$/;
  for (const [what, refused] of [["by the decision", await s.run()], ["before it", await s.run({ file: join(s.g.dir, "f") })]]) {
    assert.deepEqual([refused.allowed, refused.run_folders_left], [false, true], `${what}: ${JSON.stringify(refused)}`);
    assert.match(refused.summary, LEFT, what);
  }
  await next();
  const second = await s.run();
  assert.equal(second.ran, true, JSON.stringify(second));
  assert.equal(second.run_folders_left, true);
  assert.match(second.summary, / 1 run folder\(s\) in the gate's own folder couldn't be removed, and may hold what a program saved there; the gate tries again at the next run\. Tell the owner\.$/);
  await chmod(join(stuck, "home-x"), 0o700);
  await next();
  const third = await s.run();
  assert.deepEqual([third.ran, third.run_folders_left, existsSync(stuck)], [true, undefined, false]);
  // A run whose own folder can't be removed says so in its own answer.
  const own = await stepGate({ body: `import { chmodSync, writeFileSync } from "node:fs"; import { join } from "node:path"; writeFileSync(join(process.env.HOME, "saved-login"), "x"); chmodSync(process.env.HOME, 0o500);` });
  const fourth = await own.run();
  assert.equal(fourth.run_folders_left, true, JSON.stringify(fourth));
  assert.match(fourth.summary, / 1 run folder\(s\) in the gate's own folder couldn't be removed/);
  const ownRuns = join(own.g.dir, "state", "runs");
  for (const run of await readdir(ownRuns)) for (const d of await readdir(join(ownRuns, run))) await chmod(join(ownRuns, run, d), 0o700);
});

test("a name in env_pass that the gate's own settings don't hold leaves the step its own", async () => {
  const body = `console.log("HOME " + JSON.stringify(process.env.HOME ?? null));`;
  const old = process.env.HOME;
  delete process.env.HOME;
  try {
    const s = await stepGate({ body, stepOver: { show_output: true, env_pass: ["HOME"] } });
    const r = await s.run();
    assert.equal(r.ran, true, JSON.stringify(r));
    const home = JSON.parse(r.output.split(/\r?\n/).find((l) => l.startsWith("HOME ")).slice(5));
    assert.ok(typeof home === "string" && home.startsWith(join(s.g.dir, "state", "runs")), String(home));
  } finally {
    if (old !== undefined) process.env.HOME = old;
  }
});

test("Windows: a name in env_pass counts in any letter case", { skip: !WIN && "elsewhere two cases are two names" }, async () => {
  const body = `console.log("APPDATA " + JSON.stringify(process.env.APPDATA ?? null));`;
  const old = process.env.APPDATA;
  process.env.APPDATA = "the user's own";
  try {
    const s = await stepGate({ body, stepOver: { show_output: true, env_pass: ["AppData"] } });
    const r = await s.run();
    assert.equal(JSON.parse(r.output.split(/\r?\n/).find((l) => l.startsWith("APPDATA ")).slice(8)), "the user's own", JSON.stringify(r));
  } finally {
    if (old === undefined) delete process.env.APPDATA;
    else process.env.APPDATA = old;
  }
});

test("Linux and macOS: a name in env_pass in another letter case is another name; the step keeps its own home", { skip: WIN && "Windows reads the two as one" }, async () => {
  const body = `console.log("HOMES " + JSON.stringify([process.env.HOME ?? null, process.env.home ?? null]));`;
  process.env.home = "a value of the gate's own";
  try {
    const s = await stepGate({ body, stepOver: { show_output: true, env_pass: ["home"] } });
    const r = await s.run();
    const [own, passed] = JSON.parse(r.output.split(/\r?\n/).find((l) => l.startsWith("HOMES ")).slice(6));
    assert.equal(passed, "a value of the gate's own");
    assert.ok(typeof own === "string" && own.startsWith(join(s.g.dir, "state", "runs")), String(own));
  } finally {
    delete process.env.home;
  }
});

test("a run whose own folder can't be made runs nothing and spends nothing, and names the kind of error only", async () => {
  const s = await stepGate();
  const state = join(s.g.dir, "state");
  await writeFile(join(state, "runs"), "a file where the folder should be");
  const r = await s.run();
  assert.equal(r.ran, false, JSON.stringify(r));
  assert.match(r.summary, /^Not run: the gate couldn't prepare this run in its own folder \((EEXIST|ENOTDIR)\)\. No approval was spent; tell the owner\.$/);
  assert.ok(!JSON.stringify(r).includes(basename(s.g.dir)), "no path in the answer");
  assert.ok(!existsSync(s.marker));
  assert.match((await s.g.call("decision_log", {})).lines.at(-1), /"why":"prepare"/);
  await rm(join(state, "runs"));
  assert.equal((await s.run()).ran, true, "the approval is still there");
});

test("run folders that can't be listed stop a run before its approval is spent", { skip: (WIN || process.getuid() === 0) && "needs a folder that its own account can't list" }, async () => {
  const s = await stepGate();
  const runs = join(s.g.dir, "state", "runs");
  await mkdir(runs);
  await chmod(runs, 0o300);
  const r = await s.run();
  assert.match(r.summary, /^Not run: the gate couldn't prepare this run in its own folder \(EACCES\)\. No approval was spent; tell the owner\.$/);
  await chmod(runs, 0o700);
  assert.equal((await s.run()).ran, true, "the approval is still there");
});

test("an output that is shown is also said to be kept or not, with its whole size", async () => {
  const body = `console.log("x".repeat(9000));`;
  const s = await stepGate({ body, stepOver: { show_output: true } });
  const r = await s.run();
  assert.equal(r.output_kept, "in the gate's own folder (run-output), for the owner");
  assert.ok(r.output.length === 8000 && r.output_bytes > 9000, `${r.output.length} shown of ${r.output_bytes}`);
  const t = await stepGate({ body, stepOver: { show_output: true } });
  await writeFile(join(t.g.dir, "state", "run-output"), "a file where the folder should be");
  assert.equal((await t.run()).output_kept, "not kept: the gate couldn't write it into its own folder");
});

test("an output that couldn't be kept is said so", async () => {
  const kept = await stepGate();
  assert.equal((await kept.run()).output_kept, "in the gate's own folder (run-output), for the owner");
  const s = await stepGate();
  await writeFile(join(s.g.dir, "state", "run-output"), "a file where the folder should be");
  const r = await s.run();
  assert.equal(r.ran, true, JSON.stringify(r));
  assert.equal(r.output_kept, "not kept: the gate couldn't write it into its own folder");
});

test("each line of a key file is hidden in the output, not only the whole", async () => {
  const s = await stepGate({ body: `for (const l of process.env.STEP_KEY.split(/\\r?\\n/)) console.log("line: " + l);`, stepOver: { show_output: true } });
  await writeFile(s.keyFile, "# note\n" + KEY + "\nshort\n");
  const r = await s.run();
  assert.equal(r.ran, true, JSON.stringify(r));
  assert.ok(!r.output.includes(KEY), r.output);
  assert.match(r.output, /line: short/, "a line too short to be a key is left alone");
});

test("two steps that one approval could fit don't start the gate", () => {
  const load = (a, b) => {
    const step = (o) => ({ program: process.execPath, args: [], key_file: join(testRoot(), "k"), key_env: "STEP_KEY", action: "publish", target_prefix: "npm:", ...o });
    const text = JSON.stringify(policyObject({ steps: { a: step(a), b: step(b) } }));
    return loadPolicy(text, sha256OfText(text));
  };
  for (const [a, b] of [[{}, {}], [{ target_prefix: "npm:x" }, {}], [{}, { target_prefix: "npm:x" }]]) assert.throws(() => load(a, b), /steps\.a and steps\.b have the same action/);
  for (const [a, b] of [[{ target_prefix: "npm:x@" }, { target_prefix: "npm:y@" }], [{}, { action: "deploy" }], [{}, { target_prefix: "pypi:" }]]) assert.ok(load(a, b));
});

test("a session folder that isn't there, isn't a folder or is spelled with .. stops the start and every run, and is named by its number only", async () => {
  const work = await fresh();
  await writeFile(join(work, "file"), "x");
  assert.equal(await sessionFoldersProblem([]), null);
  assert.equal(await sessionFoldersProblem([work, work]), null);
  for (const [folder, why] of [[join(work, "wrok"), /^Folder 2 of the policy's session_folders isn't there/], [join(work, "file"), /^Folder 2 .* isn't a folder/], [join(work, "file", "deeper"), /^Folder 2 .* isn't there/], [work + "/a/../", /^Folder 2 .* has a "\.\." part/]]) {
    const p = await sessionFoldersProblem([work, folder]);
    assert.match(p ?? "passed", why);
    assert.ok(!p.includes(work), "no path in the answer");
  }
  await assert.rejects(startWith({ session_folders: [join(work, "wrok")] }), /Folder 1 of the policy's session_folders isn't there/);
  await startWith({ session_folders: [work] });
  const s = await stepGate({ policyOver: { session_folders: [work] } });
  await rename(work, work + "-moved");
  assert.match((await s.run()).summary, /session_folders isn't there.*No approval was spent/);
  await rename(work + "-moved", work);
  assert.equal((await s.run()).ran, true, "back in its place, the same approval runs the step");
});

test("the step's PATH holds its program's folder, the system's and path_dirs, never the gate's own", async () => {
  const mine = await fresh();
  const before = process.env.PATH;
  process.env.PATH = mine + delimiter + before;
  try {
    const s = await stepGate();
    assert.equal((await s.run()).exit_code, 0);
    const dirs = (await ran(s)).path.split(delimiter);
    assert.equal(dirs[0], dirname(process.execPath));
    assert.ok(!dirs.includes(mine), "a folder only the gate's own PATH holds");
    const t = await stepGate({ stepOver: { path_dirs: [mine] } });
    assert.equal((await t.run()).exit_code, 0);
    assert.equal((await ran(t)).path.split(delimiter)[1], mine);
  } finally {
    process.env.PATH = before;
  }
});

test("the answer claims only what the gate knows about the key, with the output kept or shown", async () => {
  const kept = await (await stepGate()).run();
  assert.match(kept.summary, /The key went only to that program, and none of its output is shown here\. What the program did with the key, the gate can't see\./);
  const shown = await (await stepGate({ stepOver: { show_output: true } })).run();
  assert.match(shown.summary, /exact text is hidden in the output here; another form of it .* would not be\. What the program did with the key, the gate can't see\./);
  for (const r of [kept, shown]) assert.ok(!/stayed with the gate/.test(r.summary));
});

// ---------- the policy ----------
test("policy: names that change what a program loads or runs are refused as key_env and in env_pass; path_dirs and session_folders must be full paths", () => {
  const good = { action: "publish", target_prefix: "npm:", program: "/usr/bin/node", args: [], key_file: "/k/npm.token", key_env: "NODE_AUTH_TOKEN" };
  const load = (step, over = {}) => {
    const text = JSON.stringify(policyObject({ steps: { s: { ...good, ...step } }, ...over }));
    return loadPolicy(text, sha256OfText(text));
  };
  for (const v of ["PATH", "Path", "PATHEXT", "ComSpec", "NODE_OPTIONS", "node_options", "NODE_PATH", "NODE_TLS_REJECT_UNAUTHORIZED", "LD_PRELOAD", "DYLD_INSERT_LIBRARIES", "BASH_ENV", "PYTHONPATH", "PERL5OPT", "RUBYOPT", "JAVA_TOOL_OPTIONS", "_JAVA_OPTIONS", "GIT_SSH_COMMAND", "npm_config_userconfig", "PSModulePath", "GATE_POLICY", "AR_STEP_RUN"]) {
    assert.throws(() => load({ key_env: v }), /steps\.s\.key_env names/, v);
    assert.throws(() => load({ env_pass: ["APPDATA", v] }), /steps\.s\.env_pass names/, v);
  }
  assert.throws(() => load({ env_pass: ["node_auth_token"] }), /names key_env's variable/);
  for (const v of ["USERPROFILE", "APPDATA", "HOME", "GITHUB_TOKEN", "CLOUDFLARE_API_TOKEN", "MY_PATH", "LDAP_URL", "GITEA_URL"]) assert.ok(load({ env_pass: [v] }), v);
  for (const path_dirs of ["bin", ["bin"], ["/a:/b"], ["C:\\a;C:\\b"], [1]]) assert.throws(() => load({ path_dirs }), /path_dirs/, JSON.stringify(path_dirs));
  assert.ok(load({ path_dirs: ["/opt/tool/bin", "C:\\Program Files\\Git\\cmd"] }));
  assert.throws(() => load({}, { session_folders: undefined }), /steps needs session_folders/);
  for (const session_folders of ["/w", ["w"], [1], null]) assert.throws(() => load({}, { session_folders }), /session_folders must list full paths/, JSON.stringify(session_folders));
  const plain = JSON.stringify(policyObject());
  assert.deepEqual(loadPolicy(plain, sha256OfText(plain)).session_folders, [], "a policy without steps needs no list");
});
