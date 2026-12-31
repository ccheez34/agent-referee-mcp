// 0.8.4's authorization pass (after a report on failures in MCP servers like this one, and an attack plan):
// every tool and every action has a decision about who may use it; run_step's file names can't be read as something
// else on Windows, and a folder spelled another way can't move the read; a planted key is searched for on every output
// path; the step's program gets only the minimal environment.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, realpath, writeFile, readFile, readdir, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { loadPolicy, sha256OfText } from "../src/policy.mjs";
import { GATE_TOOL_ACCESS, toolAccessProblem } from "../src/tools.mjs";
import { readInsideFolder, fileNameProblem, StepFileError } from "../src/steprun.mjs";
import { gate, approval, policyObject, testRoot, needsStepFile } from "./helpers.mjs";

const sha = (b) => createHash("sha256").update(b).digest("hex");
const KEY = "npm_PLANTED_" + "k".repeat(28);
// Set in the gate's own process: the step's program must never see it.
const PLANTED = "AR_TEST_PLANTED_SETTING";
process.env[PLANTED] = "a value of the gate's own process, never the step's";
process.env.AR_TEST_PASSED = "named by the owner in env_pass";
// The gate's fixed list (tools.mjs, PASS_ENV), repeated here on purpose: a change there should fail this test until
// someone decides the step may see the new name.
const PASS_ENV = ["PATH", "SYSTEMROOT", "WINDIR", "PATHEXT", "COMSPEC"];
// Names the step gets with folders of its own behind them, never the user's (key-custody.test.mjs looks where they lead).
const OWN_ENV = ["HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "XDG_CONFIG_HOME", "XDG_CACHE_HOME", "XDG_DATA_HOME", "TEMP", "TMP", "TMPDIR"];

const pinned = (over) => {
  const text = JSON.stringify(policyObject(over), null, 2);
  return loadPolicy(text, sha256OfText(text));
};

async function stepSetup({ body = "console.log('published');", stepOver = {}, policyOver = {}, keyText = KEY } = {}) {
  const root = await realpath(await mkdtemp(join(testRoot(), "authz-")));
  const outbox = join(root, "outbox");
  const keys = join(root, "keys");
  await mkdir(outbox);
  await mkdir(keys);
  await writeFile(join(keys, "npm.token"), keyText + "\n");
  const prog = join(root, "step.mjs");
  await writeFile(prog, body);
  const steps = {
    npm_publish: {
      action: "publish",
      target_prefix: "npm:",
      program: process.execPath,
      args: [prog, "{file}", "{target}"],
      key_file: join(keys, "npm.token"),
      key_env: "NODE_AUTH_TOKEN",
      file_dir: outbox,
      timeout_seconds: 60,
      ...stepOver,
    },
  };
  const pkg = join(outbox, "pkg-1.0.0.tgz");
  await writeFile(pkg, "the package bytes");
  return { root, outbox, pkg, steps, policy: pinned({ steps, ...policyOver }), pkgSha: sha(Buffer.from("the package bytes")) };
}
const pub = (over) => approval({ action: "publish", target: "npm:pkg@1.0.0", ...over });

async function filesUnder(dir) {
  const out = [];
  for (const e of await readdir(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) out.push(...(await filesUnder(p)));
    else if (e.isFile()) out.push(p);
  }
  return out;
}

// ---------- 1. who may use each tool and each action ----------

test("every tool the gate offers has an access entry, and every entry names a tool the gate offers", async () => {
  const s = await stepSetup();
  const decoy = join(s.root, "decoy");
  await mkdir(decoy);
  const policy = pinned({ steps: s.steps, canary: { decoy_dir: decoy, blocked_url: "https://blocked.invalid/canary" } });
  const g = await gate({ policy });
  assert.deepEqual([...g.names].sort(), Object.keys(GATE_TOOL_ACCESS).sort(), "a new tool needs a decision about who may use it");
  for (const [name, kind] of Object.entries(GATE_TOOL_ACCESS)) assert.ok(kind === "owner_only" || kind === "seat", name);
  assert.ok(Object.isFrozen(GATE_TOOL_ACCESS));
});

test("every action is owner-only or open; check_action answers each by its kind and takes none outside the policy", async () => {
  const actions = policyObject().actions;
  const g = await gate();
  for (const [action, kind] of Object.entries(actions)) {
    assert.ok(kind === "owner_only" || kind === "open", action);
    const r = await g.call("check_action", { action, target: "x:1", dry_run: true });
    assert.equal(r.allowed, kind === "open", action);
    assert.equal(r.owner_only, kind === "owner_only", action);
  }
  await assert.rejects(g.call("check_action", { action: "not_in_the_policy", target: "x:1" }));
  for (const kind of ["", "owner-only", "OPEN", "maybe", null, true]) {
    const text = JSON.stringify(policyObject({ actions: { ...actions, extra: kind } }));
    assert.throws(() => loadPolicy(text, sha256OfText(text)), /must be "owner_only" or "open"/, String(kind));
  }
});

// ---------- 2. Windows: names and folder spellings ----------

test("Windows names: a stream, a drive mark, a trailing dot or space, a device or a pattern character is refused before the reader starts", async () => {
  const dir = "C:\\gate\\outbox";
  let asked = 0;
  const readWindows = async () => {
    asked++;
    return { bytes: Buffer.from(""), name: "x" };
  };
  const bad = ["pkg.tgz:hidden", "pkg.tgz::$DATA", "C:pkg.tgz", "pkg.tgz.", "pkg.tgz ", "CON", "con.tgz", "Con .tgz", "NUL", "aux", "COM1", "LPT9.txt", "COM\u00b9", "a<b", "a>b", "a|b", "a?b", "a*b", 'a"b', "a\u0001b"];
  for (const name of bad) await assert.rejects(readInsideFolder(`${dir}\\${name}`, dir, { windows: true, readWindows }), (e) => e instanceof StepFileError, JSON.stringify(name));
  assert.equal(asked, 0, "the reader never started");
  for (const ok of ["pkg-1.0.0.tgz", "CONSOLE.txt", "com10.tgz", "nul-report.txt", "caf\u00e9.tgz"]) assert.equal(fileNameProblem(ok, { windows: true }), null, ok);
  // Elsewhere only a control character or an empty name is refused: ":" is an ordinary character on Linux.
  assert.equal(fileNameProblem("pkg.tgz:1", { windows: false }), null);
  assert.ok(fileNameProblem("a\nb", { windows: false }));
});

test("Windows folders: A to Z in another case is the same folder; look-alike letters or another Unicode spelling are refused; the reader always gets the policy's folder", async () => {
  const asked = [];
  const readWindows = async (want, name) => {
    asked.push([want, name]);
    return { bytes: Buffer.from("b"), name };
  };
  const r = await readInsideFolder("c:\\GATE\\desk\\pkg.tgz", "C:\\Gate\\Desk", { windows: true, readWindows });
  assert.equal(r.name, "pkg.tgz");
  assert.deepEqual(asked, [["C:\\Gate\\Desk", "pkg.tgz"]], "the policy's spelling of the folder, never the session's");
  const lookAlikes = [
    "C:\\Gate\\Des\u212a\\pkg.tgz", // a Kelvin sign: JavaScript lower-cases it to k, NTFS keeps it apart from K
    "C:\\Gate\\\uff24esk\\pkg.tgz", // a full-width D
    "C:\\Gate\\De\u0455k\\pkg.tgz", // a Cyrillic s
    "C:\\Gate\\Desk\u200b\\pkg.tgz", // a zero-width space
  ];
  for (const f of lookAlikes) await assert.rejects(readInsideFolder(f, "C:\\Gate\\Desk", { windows: true, readWindows }), StepFileError, JSON.stringify(f));
  // NTFS doesn't normalize Unicode: a decomposed spelling is another folder there, and is refused here too.
  await assert.rejects(readInsideFolder("C:\\Gate\\Cafe\u0301\\pkg.tgz", "C:\\Gate\\Caf\u00e9", { windows: true, readWindows }), StepFileError);
  // A letter outside A to Z in another case may be the same folder to NTFS; the gate refuses it, on the safe side.
  await assert.rejects(readInsideFolder("C:\\Gate\\CAF\u00c9\\pkg.tgz", "C:\\Gate\\Caf\u00e9", { windows: true, readWindows }), StepFileError);
  assert.equal(asked.length, 1, "no refused spelling reached the reader");
});

test("Windows: run_step takes the step's folder in another letter case, and refuses a stream of the file without spending the approval", { skip: process.platform !== "win32" && "Windows only", timeout: 600_000 }, async () => {
  const s = await stepSetup();
  const g = await gate({ policy: s.policy, records: [pub({ target_sha256: s.pkgSha })] });
  const stream = await g.call("run_step", { step: "npm_publish", target: "npm:pkg@1.0.0", file: `${s.pkg}:hidden` });
  assert.equal(stream.ran, false);
  assert.match(stream.summary, /stream/);
  const upper = join(s.outbox.replace(/[a-z]/g, (c) => c.toUpperCase()), "pkg-1.0.0.tgz");
  const r = await g.call("run_step", { step: "npm_publish", target: "npm:pkg@1.0.0", file: upper });
  assert.equal(r.ran, true, JSON.stringify(r));
  assert.equal(r.exit_code, 0, JSON.stringify(r));
  assert.equal(r.file_sha256, s.pkgSha);
});

// ---------- 3. a planted key, searched for on every output path ----------

test("a planted key printed to both streams, in pieces, on a failing exit: never in the answer, the decision log or any file in the gate's folder", needsStepFile, async () => {
  const body = `const key = process.env.NODE_AUTH_TOKEN ?? "";
console.log("out " + key);
console.error("err " + key);
process.stdout.write("split " + key.slice(0, 9));
setTimeout(() => { process.stdout.write(key.slice(9) + "\\n"); process.exitCode = 3; }, 50);
`;
  const s = await stepSetup({ body, stepOver: { show_output: true } });
  const g = await gate({ policy: s.policy, records: [pub({ target_sha256: s.pkgSha })] });
  const r = await g.call("run_step", { step: "npm_publish", target: "npm:pkg@1.0.0", file: s.pkg });
  assert.equal(r.ran, true, JSON.stringify(r));
  assert.equal(r.exit_code, 3);
  assert.ok(!JSON.stringify(r).includes(KEY), "the answer");
  assert.match(r.output, /out \[key hidden\]/);
  assert.match(r.output, /err \[key hidden\]/);
  assert.match(r.output, /split \[key hidden\]/);
  const log = (await g.call("decision_log", {})).lines.join("\n");
  assert.ok(!log.includes(KEY), "the decision log");
  const files = await filesUnder(join(g.dir, "state"));
  assert.ok(files.some((f) => f.includes("run-output")), "the run's output file was written");
  for (const f of files) assert.ok(!(await readFile(f, "utf8")).includes(KEY), `no key in ${f}`);
  assert.equal(process.env.NODE_AUTH_TOKEN, undefined, "the key went only to the step's own environment");
});

test("a step whose program can't start: the error answer and the gate's folder hold no key", async () => {
  const s = await stepSetup({ stepOver: { program: join(testRoot(), "no-such-program-" + Date.now()), args: ["{target}"], show_output: true } });
  const g = await gate({ policy: s.policy, records: [pub({ target_sha256: s.pkgSha })] });
  const r = await g.call("run_step", { step: "npm_publish", target: "npm:pkg@1.0.0", file: s.pkg });
  assert.ok(!JSON.stringify(r).includes(KEY), JSON.stringify(r));
  assert.notEqual(r.exit_code, 0);
  for (const f of await filesUnder(join(g.dir, "state"))) assert.ok(!(await readFile(f, "utf8")).includes(KEY), `no key in ${f}`);
});

// ---------- 4. the step's environment ----------

test("the step's program sees only the minimal environment: the fixed list, the owner's env_pass, the key and the run's mark", needsStepFile, async () => {
  const body = `console.log("ENV " + JSON.stringify(Object.keys(process.env)));`;
  const s = await stepSetup({ body, stepOver: { show_output: true, env_pass: ["AR_TEST_PASSED"] } });
  const g = await gate({ policy: s.policy, records: [pub({ target_sha256: s.pkgSha })] });
  const r = await g.call("run_step", { step: "npm_publish", target: "npm:pkg@1.0.0", file: s.pkg });
  assert.equal(r.ran, true, JSON.stringify(r));
  const line = r.output.split(/\r?\n/).find((l) => l.startsWith("ENV "));
  assert.ok(line, r.output);
  const names = JSON.parse(line.slice(4)).map((n) => n.toUpperCase());
  const allowed = new Set([...PASS_ENV, ...OWN_ENV, "AR_TEST_PASSED", "NODE_AUTH_TOKEN", "AR_STEP_RUN"]);
  const extra = names.filter((n) => !allowed.has(n));
  assert.deepEqual(extra, [], `names the step should not see: ${extra.join(", ")}`);
  for (const n of ["NODE_AUTH_TOKEN", "AR_STEP_RUN", "AR_TEST_PASSED"]) assert.ok(names.includes(n), n);
  assert.ok(!names.includes(PLANTED));
});

test("hideKey: whole keys, and a piece of one at either edge of a stream, are hidden", async () => {
  const { hideKey } = await import("../src/steprun.mjs");
  assert.equal(hideKey(`a ${KEY} b ${KEY}`, KEY), "a [key hidden] b [key hidden]");
  assert.equal(hideKey(KEY.slice(-12) + " rest", KEY), "[key hidden] rest", "cut short at its start");
  assert.equal(hideKey("last words " + KEY.slice(0, 9), KEY), "last words [key hidden]", "stopped in the middle of the key");
  assert.equal(hideKey("npm", KEY), "npm", "three characters are left alone");
  assert.equal(hideKey("no key here", KEY), "no key here");
  assert.equal(hideKey("text", ""), "text");
});

// ---------- after the review-5s of Dec 15 ----------

test("C1 control characters are refused everywhere, and a relative or drive-relative path is refused before any reader", async () => {
  for (const windows of [true, false]) assert.ok(fileNameProblem("a\u0085b", { windows }), String(windows));
  let asked = 0;
  const readWindows = async () => {
    asked++;
    return { bytes: Buffer.from(""), name: "x" };
  };
  for (const f of ["pkg.tgz", ".\\pkg.tgz", "C:pkg.tgz", "outbox\\pkg.tgz"]) await assert.rejects(readInsideFolder(f, "C:\\gate\\outbox", { windows: true, readWindows }), /full path/, f);
  await assert.rejects(readInsideFolder("outbox/pkg.tgz", "/gate/outbox", { windows: false }), /full path/);
  assert.equal(asked, 0);
});

test("a key that isn't plain ASCII, written with one character split across two writes, is still hidden", needsStepFile, async () => {
  const keyText = "npm_\u043a\u043b\u044e\u0447_" + "z".repeat(24);
  const body = `const key = Buffer.from(process.env.NODE_AUTH_TOKEN ?? "", "utf8");
const cut = 5; // inside the first two-byte letter (bytes 4 and 5)
process.stdout.write(Buffer.concat([Buffer.from("k "), key.subarray(0, cut)]));
setTimeout(() => { process.stdout.write(Buffer.concat([key.subarray(cut), Buffer.from("\\n")])); }, 60);
`;
  const s = await stepSetup({ body, keyText, stepOver: { show_output: true } });
  const g = await gate({ policy: s.policy, records: [pub({ target_sha256: s.pkgSha })] });
  const r = await g.call("run_step", { step: "npm_publish", target: "npm:pkg@1.0.0", file: s.pkg });
  assert.equal(r.ran, true, JSON.stringify(r));
  assert.ok(!JSON.stringify(r).includes(keyText), r.output);
  assert.ok(!r.output.includes("\ufffd"), "no broken character");
  assert.match(r.output, /k \[key hidden\]/);
});

// ---------- after the re-check of Dec 15 ----------

test("the start refuses a tool with no access entry, or an entry that is neither owner_only nor seat", () => {
  assert.match(toolAccessProblem(["check_action", "new_tool"]), /no access entry \(new_tool\), so it won't start/);
  assert.match(toolAccessProblem(["a", "b"], { a: "seat", b: "open" }), /entry for b is neither "owner_only" nor "seat"/);
  assert.match(toolAccessProblem(["a"], { a: "Owner_Only" }), /neither/, "the kinds are exact");
  assert.equal(toolAccessProblem(["a", "b"], { a: "seat", b: "owner_only" }), null);
  assert.equal(toolAccessProblem(Object.keys(GATE_TOOL_ACCESS)), null, "the gate's own map passes");
});
