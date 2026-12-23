// Where a step's key may sit, and that the gate looks again at every run: a place that was fine when the gate started
// can be moved or linked elsewhere before the key is read. Every key here is made up.
import { test } from "node:test";
import assert from "node:assert/strict";
import { chmod, link, mkdir, mkdtemp, readFile, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { basename, delimiter, dirname, join } from "node:path";
import { custodyProblem, readKeyFile, sessionFoldersProblem, stepProblem } from "../src/custody.mjs";
import { runContained } from "../src/steprun.mjs";
import { loadGateConfig } from "../src/server.mjs";
import { loadPolicy, sha256OfText } from "../src/policy.mjs";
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
  return { root, keyFile, marker, g, run: () => g.call("run_step", { step: "go", target: "npm:p@1.0.0" }) };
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
