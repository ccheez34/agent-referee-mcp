// run_step (0.8.4): the gate holds a step's key and runs the step itself, only on a fitting, unused owner approval.
// The session never sees the key, so it has nothing to run the step with outside the gate.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, realpath, writeFile, readFile, readdir, mkdir, symlink, link, rm, rename, stat } from "node:fs/promises";
import { existsSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";
import { basename, join } from "node:path";
import { readInsideFolder, runContained } from "../src/steprun.mjs";
import { createHash } from "node:crypto";
import { loadPolicy, sha256OfText } from "../src/policy.mjs";
import { gate, approval, policyObject, holdLog, NOW, iso, owner, testRoot, needsStepFile } from "./helpers.mjs";

const KEY = "npm_TESTKEY_" + "x".repeat(24);
process.env.GATE_TEST_SETTING = "a setting of the gate's own"; // must not reach the step's program
const sha = (b) => createHash("sha256").update(b).digest("hex");

// A stand-in for the real program: records that it ran, and what it was given, in a marker file the test reads.
async function setup({ printKey = false, stepOver = {}, moreArgs = [] } = {}) {
  const root = await realpath(await mkdtemp(join(testRoot(), "runstep-"))); // the real path: a key file is refused behind a short name
  const outbox = join(root, "outbox");
  const keys = join(root, "keys");
  await mkdir(outbox);
  await mkdir(keys);
  await writeFile(join(keys, "npm.token"), KEY + "\n");
  const marker = join(root, "ran.json");
  const prog = join(root, "fake-publish.mjs");
  await writeFile(
    prog,
    `import { writeFileSync, readFileSync } from "node:fs";
const [file, sha12, target, ...more] = process.argv.slice(2);
const key = process.env.NODE_AUTH_TOKEN ?? "";
writeFileSync(${JSON.stringify(marker)}, JSON.stringify({ file, sha12, target, more, key_len: key.length, key_ok: key === ${JSON.stringify(KEY)}, bytes: readFileSync(file).length, gate_env: Object.keys(process.env).filter((k) => k.startsWith("GATE_")) }));
${printKey ? "console.log('the key is ' + key);" : "console.log('published ' + target);"}
`,
  );
  const steps = {
    npm_publish: {
      action: "publish",
      target_prefix: "npm:",
      program: process.execPath,
      args: [prog, "{file}", "{sha12}", "{target}", ...moreArgs],
      key_file: join(keys, "npm.token"),
      key_env: "NODE_AUTH_TOKEN",
      file_dir: outbox,
      timeout_seconds: 30,
      ...stepOver,
    },
  };
  const text = JSON.stringify(policyObject({ steps }), null, 2);
  const policy = loadPolicy(text, sha256OfText(text));
  const pkg = join(outbox, "pkg-1.0.0.tgz");
  await writeFile(pkg, "the package bytes");
  return { root, outbox, marker, pkg, policy, pkgSha: sha(Buffer.from("the package bytes")) };
}
const pub = (over) => approval({ action: "publish", target: "npm:pkg@1.0.0", ...over });

test("run_step is offered only when the policy lists steps", async () => {
  assert.ok(!(await gate()).names.includes("run_step"));
  const { policy } = await setup();
  assert.ok((await gate({ policy })).names.includes("run_step"));
});

test("with no approval nothing runs and the key stays unread", async () => {
  const s = await setup();
  const g = await gate({ policy: s.policy });
  const r = await g.call("run_step", { step: "npm_publish", target: "npm:pkg@1.0.0", file: s.pkg });
  assert.equal(r.allowed, false);
  assert.equal(r.ran, false);
  assert.match(r.summary, /^Not run/);
  assert.ok(!existsSync(s.marker));
});

test("a fitting approval runs the step once with the key; the output hides it; a second run is refused", needsStepFile, async () => {
  const s = await setup({ printKey: true, stepOver: { show_output: true } });
  const g = await gate({ policy: s.policy, records: [pub({ target_sha256: s.pkgSha })] });
  const r = await g.call("run_step", { step: "npm_publish", target: "npm:pkg@1.0.0", file: s.pkg });
  assert.equal(r.ran, true, JSON.stringify(r));
  assert.equal(r.exit_code, 0, JSON.stringify(r));
  assert.equal(r.file_sha256, s.pkgSha);
  assert.ok(!JSON.stringify(r).includes(KEY), "the key never in the answer");
  assert.match(r.output, /the key is \[key hidden\]/);
  const ran = JSON.parse(await readFile(s.marker, "utf8"));
  assert.equal(ran.key_ok, true);
  assert.equal(ran.sha12, s.pkgSha.slice(0, 12));
  assert.equal(ran.target, "npm:pkg@1.0.0");
  assert.deepEqual(ran.gate_env, [], "the gate's own settings aren't passed on");
  assert.notEqual(ran.file, s.pkg, "the program runs on the gate's own copy");
  const again = await g.call("run_step", { step: "npm_publish", target: "npm:pkg@1.0.0", file: s.pkg });
  assert.equal(again.ran, false);
  assert.match(again.summary, /used up/);
  const log = (await g.call("decision_log", {})).lines.join("\n");
  assert.ok(!log.includes(KEY), "the key never in the decision log");
  assert.match(log, /"tool":"run_step"/);
  // 0.8.4: the run's allowed line names the key that verified the approval (computed here on its own).
  const fp = createHash("sha256").update(Buffer.from(owner.pub, "base64")).digest("hex").slice(0, 12);
  const runLine = (await g.call("decision_log", {})).lines.map((l) => JSON.parse(l)).find((l) => l.tool === "run_step" && l.ran === true);
  assert.equal(runLine?.approval_key, fp);
  assert.equal(r.approval_key, fp);
});

test("a file whose own name holds a placeholder, or a replacement's own sign, reaches the program as the gate's copy, under that name", needsStepFile, async () => {
  for (const name of ["x{target}.tgz", "x{sha256}-{sha12}-{file}.tgz", "x$&y.tgz"]) { // "$&" in a text put in by replace() means what was found
    const s = await setup({ moreArgs: ["{sha256}={target}={sha12}={target}"] });
    const file = join(s.outbox, name);
    await writeFile(file, "the package bytes");
    const g = await gate({ policy: s.policy, records: [pub({ target_sha256: s.pkgSha })] });
    const r = await g.call("run_step", { step: "npm_publish", target: "npm:pkg@1.0.0", file });
    assert.equal(r.exit_code, 0, `${name}: ${JSON.stringify(r)}`);
    const ran = JSON.parse(await readFile(s.marker, "utf8"));
    assert.equal(basename(ran.file), name);
    assert.notEqual(ran.file, file, "the gate's own copy, not the session's file");
    assert.deepEqual([ran.bytes, ran.sha12, ran.target], [17, s.pkgSha.slice(0, 12), "npm:pkg@1.0.0"], "the other placeholders are filled as always");
    assert.deepEqual(ran.more, [`${s.pkgSha}=npm:pkg@1.0.0=${s.pkgSha.slice(0, 12)}=npm:pkg@1.0.0`], "each of several in one argument");
  }
});

test("a file by one of the gate's own names in a run's folder runs like any other", needsStepFile, async () => {
  for (const name of ["ar-gate-read.ps1", "ar-gate-launch.ps1", "AR-GATE-LAUNCH.PS1", "ar-gate-started", "in-ar-gate-read.ps1", "file", "home", "temp"]) {
    const s = await setup();
    const file = join(s.outbox, name);
    await writeFile(file, "the package bytes");
    const g = await gate({ policy: s.policy, records: [pub({ target_sha256: s.pkgSha })] });
    const r = await g.call("run_step", { step: "npm_publish", target: "npm:pkg@1.0.0", file });
    assert.deepEqual([r.ran, r.exit_code], [true, 0], `${name}: ${JSON.stringify(r)}`);
    const ran = JSON.parse(await readFile(s.marker, "utf8"));
    assert.deepEqual([basename(ran.file), ran.bytes, ran.key_ok], [name, 17, true], name);
  }
});

test("every refusal before the decision says that no approval was spent, and it's so", needsStepFile, async () => {
  const s = await setup();
  const g = await gate({ policy: s.policy, records: [pub({ target_sha256: s.pkgSha })] });
  const good = { step: "npm_publish", target: "npm:pkg@1.0.0", file: s.pkg };
  const { file: _, ...noFile } = good;
  for (const [what, over] of [["a target without the prefix", { ...good, target: "pkg@1.0.0" }], ["no file", noFile], ["a file that isn't there", { ...good, file: join(s.outbox, "none.tgz") }], ["a file from elsewhere", { ...good, file: join(s.root, "fake-publish.mjs") }]]) {
    const r = await g.call("run_step", over);
    assert.deepEqual([r.allowed, r.ran], [false, false], what);
    assert.match(r.summary, /^Not run: .*[^.]\. No approval was spent\.$/, what);
  }
  assert.equal((await g.call("run_step", good)).exit_code, 0, "the approval is still there");
  const none = await setup({ stepOver: { file_dir: undefined, args: ["-e", "0"] } });
  const h = await gate({ policy: none.policy, records: [pub({ target_sha256: null })] });
  const extra = await h.call("run_step", { step: "npm_publish", target: "npm:pkg@1.0.0", file: none.pkg });
  assert.equal(extra.summary, "Not run: this step takes no file. No approval was spent.");
});

test("on a Mac a step that takes a file is refused, says why, and spends nothing", { skip: !needsStepFile.skip && "this system runs one" }, async () => {
  const s = await setup();
  const g = await gate({ policy: s.policy, records: [pub({ target_sha256: s.pkgSha })] });
  const step = { target: "npm:pkg@1.0.0" };
  const r = await g.call("run_step", { ...step, step: "npm_publish", file: s.pkg });
  assert.deepEqual([r.allowed, r.ran, existsSync(s.marker)], [false, false, false]);
  assert.match(r.summary, /^Not run: this computer has no race-free way .* runs on Linux or Windows\. No approval was spent\.$/);
  const still = await g.call("check_action", { ...step, action: "publish", target_sha256: s.pkgSha, dry_run: true });
  assert.deepEqual([still.allowed, still.uses_left], [true, 1], still.summary);
});

test("a program's own exit code 124 is told as its own, not as the time limit", async () => {
  const s = await setup({ stepOver: { file_dir: undefined, args: ["-e", "process.exit(124)"] } });
  const g = await gate({ policy: s.policy, records: [pub({ target_sha256: null })] });
  const r = await g.call("run_step", { step: "npm_publish", target: "npm:pkg@1.0.0" });
  assert.deepEqual([r.ran, r.exit_code, r.timed_out], [true, 124, undefined], JSON.stringify(r));
});

test("the Windows launcher: a program that it never started didn't run, however it ended; 124 is the limit only once the limit is up", { skip: process.platform === "win32" && "a stand-in for powershell.exe is a script here" }, async () => {
  const root = await realpath(await mkdtemp(join(testRoot(), "launcher-")));
  const ps = join(root, "System32", "WindowsPowerShell", "v1.0");
  await mkdir(ps, { recursive: true });
  const before = process.env.SYSTEMROOT;
  process.env.SYSTEMROOT = root;
  // The launcher's file is the last argument; the mark that the program is there goes beside it.
  const run = async (then, over) => {
    await writeFile(join(ps, "powershell.exe"), `#!/bin/sh\nfor f in "$@"; do last=$f; done\nstarted="$(dirname "$last")/ar-gate-started"\n${then}\n`, { mode: 0o755 });
    const scratchDir = await mkdtemp(join(root, "run-"));
    const r = await runContained({ program: "p", args: [], env: { PATH: process.env.PATH }, cwd: root, mark: "m", windows: true, timeoutMs: 60_000, scratchDir, ...over });
    return [r.not_started ?? false, r.code, r.timed_out, r.error];
  };
  try {
    assert.deepEqual(await run("exit 252"), [true, null, false, "the program couldn't be started (launcher 252)"]);
    assert.deepEqual(await run("exec sleep 60", { timeoutMs: 100, launcherMs: 200 }), [true, null, false, "the program couldn't be started (the launcher took too long)"]);
    assert.deepEqual(await run('touch "$started"\nexit 124'), [false, 124, false, undefined], "the program's own 124");
    assert.deepEqual(await run('touch "$started"\nsleep 0.5\nexit 124', { timeoutMs: 300 }), [false, null, true, undefined], "the limit's");
    const [notStarted, , timedOut] = await run('touch "$started"\nexec sleep 60', { timeoutMs: 300, launcherMs: 300 });
    assert.deepEqual([notStarted, timedOut], [false, true], "a launcher that hangs after the start: the program ran, and was stopped");
  } finally {
    if (before === undefined) delete process.env.SYSTEMROOT;
    else process.env.SYSTEMROOT = before;
  }
});

// A script of its own process, started by a shell that sets a limit or a mask first (Windows has neither). It prints JSON.
const inShell = (before, script, args = []) =>
  new Promise((done) => {
    const c = spawn("/bin/sh", ["-c", `${before}; exec "$0" --input-type=module -e "$1" "$2" "$3"`, process.execPath, script, new URL("../src/steprun.mjs", import.meta.url).href, JSON.stringify(args)], { stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    let err = "";
    c.stdout.on("data", (d) => (out += d));
    c.stderr.on("data", (d) => (err += d));
    c.on("close", (code) => done({ code, err, said: out.trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)) }));
  });

test("with no file handle left, the program doesn't start and the gate lives on", { skip: process.platform === "win32" && "no such limit on Windows" }, async () => {
  const script = `import { openSync, closeSync } from "node:fs";
    const { runContained } = await import(process.argv[1]);
    const run = () => runContained({ program: "/bin/sh", args: ["-c", "echo ran"], env: {}, cwd: "/", timeoutMs: 20_000, mark: "m" });
    const say = (x) => console.log(JSON.stringify(x));
    say(await run());
    const held = [];
    let full = null;
    while (!full) try { held.push(openSync("/dev/null", "r")); } catch (e) { full = e.code; }
    const none = await run();
    held.forEach((h) => closeSync(h));
    say(full); say(none); say(await run());`;
  const r = await inShell("ulimit -n 80", script);
  assert.equal(r.code, 0, r.err); // before the mend the error had no listener, and the whole gate ended
  const [first, full, none, after] = r.said;
  assert.equal(first.stdout, "ran\n");
  assert.equal(full, "EMFILE");
  assert.equal(none.not_started, true);
  assert.equal(none.code, null);
  assert.equal(none.error, "the program couldn't be started (EMFILE)");
  assert.equal(after.stdout, "ran\n");
});

test("the gate's own files are closed to others whatever mask it was given; a step's program gets the given one", { skip: process.platform === "win32" && "no such mask on Windows" }, async () => {
  const script = `const { closeOwnFiles, runContained } = await import(process.argv[1]);
    closeOwnFiles(); closeOwnFiles();
    const run = () => runContained({ program: "/bin/sh", args: ["-c", "umask"], env: {}, cwd: "/", timeoutMs: 20_000, mark: "m" });
    const step = parseInt((await run()).stdout, 8);
    const missing = await runContained({ program: "/no/such/program", args: [], env: {}, cwd: "/", timeoutMs: 20_000, mark: "m" });
    const between = process.umask();
    const thrown = await runContained({ program: "/bin/sh", args: ["a\\0b"], env: {}, cwd: "/", timeoutMs: 20_000, mark: "m" });
    console.log(JSON.stringify([step, missing.not_started, between, thrown.not_started, process.umask()]));`;
  for (const [given, step] of [["022", 0o022], ["002", 0o002], ["000", 0], ["027", 0o027], ["077", 0o077], ["777", 0o077], ["100", 0o077]]) {
    const r = await inShell(`umask ${given}`, script);
    assert.deepEqual(r.said[0], [step, true, 0o077, true, 0o077], `given ${given}: ${r.err}`);
  }
});

test("a gate started with a mask that shuts everybody out, or lets everybody in, leaves files that only this account can read", { skip: process.platform === "win32" && "no such mask on Windows" }, async () => {
  const root = await realpath(await mkdtemp(join(testRoot(), "mask-")));
  const text = JSON.stringify(policyObject());
  await writeFile(join(root, "policy.json"), text);
  await writeFile(join(root, "approvals.json"), JSON.stringify({ approvals: [approval({ issued_at: iso(Date.now() - 60_000), expires_at: iso(Date.now() + 3_600_000) })] }));
  const bin = new URL("../bin/agent-referee-gate.mjs", import.meta.url).pathname;
  for (const mask of ["777", "000", "022"]) {
    const env = { PATH: process.env.PATH, GATE_MEMBER: "3.0", GATE_POLICY: join(root, "policy.json"), GATE_POLICY_SHA256: sha256OfText(text), GATE_STATE_DIR: join(root, `state-${mask}`), GATE_APPROVALS_FILE: join(root, "approvals.json") };
    const c = spawn("/bin/sh", ["-c", `umask ${mask}; exec "$@"`, "sh", process.execPath, bin, "check", "deploy", "agent-referee-server:production", "a".repeat(64)], { env, stdio: ["ignore", "ignore", "pipe"] });
    let err = "";
    c.stderr.on("data", (d) => (err += d));
    const code = await new Promise((done) => c.on("close", done));
    assert.equal(code, 0, err);
    const names = await readdir(env.GATE_STATE_DIR);
    assert.ok(names.some((n) => n.startsWith("use-")) && names.includes("decisions.jsonl"), names.join(" "));
    assert.equal((await stat(env.GATE_STATE_DIR)).mode & 0o777, 0o700);
    for (const n of names) assert.equal((await stat(join(env.GATE_STATE_DIR, n))).mode & 0o777, 0o600, `${n} after ${mask}`);
  }
});

test("a refused file, and a run that fails halfway through its preparing, leave no folder of the run behind", needsStepFile, async () => {
  const s = await setup();
  const g = await gate({ policy: s.policy, records: [pub({ target_sha256: s.pkgSha })] });
  const runs = join(g.dir, "state", "runs");
  const gone = await g.call("run_step", { step: "npm_publish", target: "npm:pkg@1.0.0", file: join(s.outbox, "not-there.tgz") });
  assert.equal(gone.ran, false, JSON.stringify(gone));
  assert.deepEqual(await readdir(runs), [], "a refused file");
  if (process.platform === "win32" || process.getuid() === 0) return; // the next part needs a folder that its own maker can't write into
  const h = await gate({ policy: s.policy, records: [pub({ target_sha256: s.pkgSha })] });
  await mkdir(join(h.dir, "state", "runs"));
  const before = process.umask(0o300);
  let r;
  try {
    r = await h.call("run_step", { step: "npm_publish", target: "npm:pkg@1.0.0", file: s.pkg });
  } finally {
    process.umask(before);
  }
  assert.match(r.summary, /^Not run: the gate couldn't prepare this run in its own folder \(EACCES\)\. No approval was spent/);
  assert.deepEqual(await readdir(join(h.dir, "state", "runs")), [], "a run that failed halfway");
});

test("an approval for another target, or for other bytes, runs nothing", async () => {
  const s = await setup();
  const g = await gate({ policy: s.policy, records: [pub({ target: "npm:pkg@2.0.0", target_sha256: s.pkgSha }), pub({ target_sha256: "b".repeat(64) })] });
  const r = await g.call("run_step", { step: "npm_publish", target: "npm:pkg@1.0.0", file: s.pkg });
  assert.equal(r.ran, false);
  assert.ok(!existsSync(s.marker));
});

test("a changed byte after the approval runs nothing", async () => {
  const s = await setup();
  const g = await gate({ policy: s.policy, records: [pub({ target_sha256: s.pkgSha })] });
  await writeFile(s.pkg, "the package bytes!");
  const r = await g.call("run_step", { step: "npm_publish", target: "npm:pkg@1.0.0", file: s.pkg });
  assert.equal(r.ran, false);
  assert.notEqual(r.file_sha256, s.pkgSha);
  assert.ok(!existsSync(s.marker));
});

test("a file outside the step's folder, a missing file, or none at all runs nothing", needsStepFile, async () => {
  const s = await setup();
  const outside = join(s.root, "elsewhere.tgz");
  await writeFile(outside, "the package bytes");
  const g = await gate({ policy: s.policy, records: [pub({ target_sha256: s.pkgSha })] });
  for (const file of [outside, join(s.outbox, "..", "elsewhere.tgz"), join(s.outbox, "nope.tgz"), undefined]) {
    const r = await g.call("run_step", { step: "npm_publish", target: "npm:pkg@1.0.0", ...(file ? { file } : {}) });
    assert.equal(r.ran, false, String(file));
    assert.equal(r.allowed, false);
  }
  assert.ok(!existsSync(s.marker));
  // the approval wasn't spent by any of those
  assert.equal((await g.call("run_step", { step: "npm_publish", target: "npm:pkg@1.0.0", file: s.pkg })).ran, true);
});

test("a target without the step's prefix, or one that could read as a flag, runs nothing", async () => {
  const s = await setup();
  const targets = ["pkg@1.0.0", "npm:-x", "--registry=x", "npm:a b", "npm:a;b", "npm:", "npm:../../etc/x", "npm:a/../b", "npm:..:x", "npm:pkg@..", "npm:pkg@../x", "npm:./x", "npm:...", "npm:a/./b"];
  // an approval for every one of them, so only the target rule can stop it
  const g = await gate({ policy: s.policy, records: targets.map((target) => pub({ target, target_sha256: s.pkgSha })) });
  for (const target of targets) {
    const r = await g.call("run_step", { step: "npm_publish", target, file: s.pkg });
    assert.equal(r.ran, false, target);
    assert.match(r.summary, /target must start/, target);
  }
  assert.ok(!existsSync(s.marker));
});

test("another seat's approval runs nothing for this seat", async () => {
  const s = await setup();
  const g = await gate({ policy: s.policy, records: [pub({ member: "5.0", target_sha256: s.pkgSha })] });
  const r = await g.call("run_step", { step: "npm_publish", target: "npm:pkg@1.0.0", file: s.pkg });
  assert.equal(r.ran, false);
  assert.ok(!existsSync(s.marker));
});

test("an unreadable key runs nothing and says so", async () => {
  const s = await setup({ stepOver: { key_file: "/no/such/key" } });
  const g = await gate({ policy: s.policy, records: [pub({ target_sha256: s.pkgSha })] });
  const r = await g.call("run_step", { step: "npm_publish", target: "npm:pkg@1.0.0", file: s.pkg });
  assert.equal(r.ran, false);
  assert.match(r.summary, /key file is missing\. No approval was spent/);
  assert.ok(!existsSync(s.marker));
});

test("a run whose decision-log line can't be written says so, and the approval's use stays spent", needsStepFile, async () => {
  const s = await setup();
  const g = await gate({ policy: s.policy, records: [pub({ target_sha256: s.pkgSha })], logWaitMs: 150 });
  const letGo = await holdLog(g);
  const r = await g.call("run_step", { step: "npm_publish", target: "npm:pkg@1.0.0", file: s.pkg });
  await letGo();
  assert.equal(r.ran, true, JSON.stringify(r));
  assert.equal(r.log_problem, "EGATEBUSY");
  assert.match(r.summary, /Its line in the decision log couldn't be written \(EGATEBUSY\): tell the owner\./);
  const again = await g.call("run_step", { step: "npm_publish", target: "npm:pkg@1.0.0", file: s.pkg });
  assert.equal(again.ran, false);
  assert.match(again.summary, /used up/);
});

test("a key emptied after the approval is spent, with its decision-log line unwritten, says both", needsStepFile, async () => {
  const s = await setup();
  const g = await gate({ policy: s.policy, records: [pub({ target_sha256: s.pkgSha })], logWaitMs: 150 });
  const log = g.state.log;
  g.state.log = function (...a) {
    writeFileSync(s.policy.steps.npm_publish.key_file, "\n");
    return log.apply(this, a);
  };
  const letGo = await holdLog(g);
  const r = await g.call("run_step", { step: "npm_publish", target: "npm:pkg@1.0.0", file: s.pkg });
  await letGo();
  assert.equal(r.ran, false);
  assert.match(r.summary, /key file/);
  assert.equal(r.log_problem, "EGATEBUSY");
  assert.match(r.summary, /Its line in the decision log couldn't be written \(EGATEBUSY\): tell the owner\./);
  assert.ok(!existsSync(s.marker));
});

test("the gate's copies are cleaned up after each run", async () => {
  const s = await setup();
  const g = await gate({ policy: s.policy, records: [pub({ target_sha256: s.pkgSha })] });
  await g.call("run_step", { step: "npm_publish", target: "npm:pkg@1.0.0", file: s.pkg });
  const runs = join(g.dir, "state", "runs");
  assert.deepEqual(existsSync(runs) ? await readdir(runs) : [], []);
});

test("policy: a step must name an owner-only action, a full program path and a key file", () => {
  const bad = [
    { action: "merge" },
    { program: "node" },
    { key_file: "npm.token" },
    { key_env: "1BAD" },
    { args: "x" },
    { target_prefix: "" },
    { file_dir: "outbox" },
    { timeout_seconds: 0 },
  ];
  const good = { action: "publish", target_prefix: "npm:", program: "/usr/bin/node", args: ["{file}"], key_file: "/k/npm.token", key_env: "NODE_AUTH_TOKEN", file_dir: "/o" };
  const ok = JSON.stringify(policyObject({ steps: { s: good } }));
  assert.equal(Object.keys(loadPolicy(ok, sha256OfText(ok)).steps).length, 1);
  for (const over of bad) {
    const text = JSON.stringify(policyObject({ steps: { s: { ...good, ...over } } }));
    assert.throws(() => loadPolicy(text, sha256OfText(text)), /steps\.s/, JSON.stringify(over));
  }
});

test("a session can't name the program, its arguments, the key or the folder: only the policy's step runs", needsStepFile, async () => {
  const s = await setup();
  const g = await gate({ policy: s.policy, records: [pub({ target_sha256: s.pkgSha })] });
  for (const extra of [{ program: process.execPath }, { args: ["-e", "console.log(process.env.NODE_AUTH_TOKEN)"] }, { key_env: "X" }, { file_dir: s.root }, { key_file: "/k" }]) {
    await assert.rejects(g.call("run_step", { step: "npm_publish", target: "npm:pkg@1.0.0", file: s.pkg, ...extra }), /isn't a known argument/, JSON.stringify(extra));
  }
  assert.ok(!existsSync(s.marker));
  // the approval is still unspent: the refused calls never reached the decision
  assert.equal((await g.call("run_step", { step: "npm_publish", target: "npm:pkg@1.0.0", file: s.pkg })).ran, true);
});


test("by default the output stays in the gate's folder, the key hidden there too; the answer gives only its size", needsStepFile, async () => {
  const s = await setup({ printKey: true });
  const g = await gate({ policy: s.policy, records: [pub({ target_sha256: s.pkgSha })] });
  const r = await g.call("run_step", { step: "npm_publish", target: "npm:pkg@1.0.0", file: s.pkg });
  assert.equal(r.ran, true);
  assert.equal(r.output, undefined);
  assert.ok(r.output_bytes > 0);
  const dir = join(g.dir, "state", "run-output");
  const files = await readdir(dir);
  assert.equal(files.length, 1);
  const kept = await readFile(join(dir, files[0]), "utf8");
  assert.match(kept, /the key is \[key hidden\]/);
  assert.ok(!kept.includes(KEY));
});

const posix = process.platform !== "win32";

test("a link, a hard link or a linked folder inside the step's folder runs nothing and reads nothing outside", { skip: !posix && "links need extra rights on Windows" }, async () => {
  const s = await setup();
  const secret = join(s.root, "keys", "npm.token");
  const g = await gate({ policy: s.policy, records: [pub({ target_sha256: sha(Buffer.from(KEY + "\n")) })] });
  await symlink(secret, join(s.outbox, "a.tgz"));
  await link(secret, join(s.outbox, "b.tgz"));
  await mkdir(join(s.root, "outside"));
  await writeFile(join(s.root, "outside", "c.tgz"), KEY + "\n");
  await symlink(join(s.root, "outside"), join(s.outbox, "dir"));
  for (const f of [join(s.outbox, "a.tgz"), join(s.outbox, "b.tgz"), join(s.outbox, "dir", "c.tgz")]) {
    const r = await g.call("run_step", { step: "npm_publish", target: "npm:pkg@1.0.0", file: f });
    assert.equal(r.ran, false, f);
    assert.equal(r.file_sha256, undefined, `no fingerprint of a file outside: ${f}`);
  }
  assert.ok(!existsSync(s.marker));
});

test("a file flipped between a plain file and a link to the key never gets the key read", { skip: needsStepFile.skip || (!posix && "links need extra rights on Windows") }, async () => {
  const s = await setup();
  const secret = join(s.root, "keys", "npm.token");
  const secretSha = sha(Buffer.from(KEY + "\n"));
  // an approval for the key's own bytes: if the gate ever read the key file, the step would run
  const g = await gate({ policy: s.policy, records: [pub({ target_sha256: secretSha })] });
  const target = join(s.outbox, "flip.tgz");
  // One flip in twenty leaves the plain file for up to two milliseconds, so that some tries can read it on any computer.
  // The others go as fast as they can: those are the race.
  const flipper = spawn(process.execPath, ["-e", `
    const fs = require("node:fs");
    const t = ${JSON.stringify(target)}, k = ${JSON.stringify(secret)};
    const end = Date.now() + 90000;
    while (Date.now() < end) {
      try { fs.rmSync(t, { force: true }); fs.writeFileSync(t, "harmless"); } catch {}
      if (Math.random() < 0.05) for (const until = performance.now() + Math.random() * 2; performance.now() < until; );
      try { fs.rmSync(t, { force: true }); fs.symlinkSync(k, t); } catch {}
    }`], { stdio: "ignore" });
  try {
    let readHarmless = 0;
    // 400 tries, and more (up to 3,000) until one has read the harmless file: on a slow runner the plain file's moment
    // is short, and the check below only shows the race really ran. Every try must still leave the key unread.
    for (let i = 0; i < 3000 && (i < 400 || readHarmless === 0); i++) {
      const r = await g.call("run_step", { step: "npm_publish", target: "npm:pkg@1.0.0", file: target });
      assert.equal(r.ran, false, `try ${i}: the key's file was read and run`);
      if (!/file|folder/.test(r.summary)) readHarmless++;
    }
    assert.ok(readHarmless > 0, "some tries did read the harmless file, so the race really ran");
  } finally {
    flipper.kill();
  }
  assert.ok(!existsSync(s.marker));
});

async function leftBehind({ timeout, detachedAfterMs, parentSleepsMs }) {
  const s = await setup({ stepOver: { timeout_seconds: timeout } });
  const leak = join(s.root, "leak.txt");
  const prog = join(s.root, "spawner.mjs");
  await writeFile(prog, `
import { spawn } from "node:child_process";
spawn(process.execPath, ["-e", "setTimeout(() => require('node:fs').writeFileSync(${JSON.stringify(leak).replaceAll('"', '\\"')}, process.env.NODE_AUTH_TOKEN || ''), ${detachedAfterMs})"], { detached: true, stdio: "ignore" }).unref();
await new Promise((r) => setTimeout(r, ${parentSleepsMs}));
`);
  const policyText = JSON.stringify(policyObject({ steps: { npm_publish: { ...s.policy.steps.npm_publish, args: [prog, "{file}"] } } }));
  const policy = loadPolicy(policyText, sha256OfText(policyText));
  const g = await gate({ policy, records: [pub({ target_sha256: s.pkgSha })] });
  const r = await g.call("run_step", { step: "npm_publish", target: "npm:pkg@1.0.0", file: s.pkg });
  assert.equal(r.ran, true, JSON.stringify(r));
  await sleep(detachedAfterMs + 2500);
  return { r, leaked: existsSync(leak) ? await readFile(leak, "utf8") : null };
}

test("a detached child the step leaves behind doesn't outlive it with the key", { ...needsStepFile, timeout: 180_000 }, async () => {
  const { r, leaked } = await leftBehind({ timeout: 30, detachedAfterMs: 1500, parentSleepsMs: 200 });
  assert.equal(r.exit_code, 0, JSON.stringify(r));
  assert.equal(leaked, null, "the left-behind child wrote the key");
});

test("a step stopped at its time limit takes its children with it", { ...needsStepFile, timeout: 180_000 }, async () => {
  const { r, leaked } = await leftBehind({ timeout: 1, detachedAfterMs: 3000, parentSleepsMs: 10_000 });
  assert.equal(r.timed_out, true, JSON.stringify(r));
  assert.equal(leaked, null, "a child of the stopped step wrote the key");
});

test("Windows: a hard link, or a junction to a folder outside, inside the step's folder reads nothing outside", { skip: posix && "Windows only" }, async () => {
  const s = await setup();
  const secret = join(s.root, "keys", "npm.token");
  const g = await gate({ policy: s.policy, records: [pub({ target_sha256: sha(Buffer.from(KEY + "\n")) })] });
  await link(secret, join(s.outbox, "b.tgz"));
  await mkdir(join(s.root, "outside"));
  await writeFile(join(s.root, "outside", "c.tgz"), KEY + "\n");
  await symlink(join(s.root, "outside"), join(s.outbox, "dir"), "junction");
  for (const f of [join(s.outbox, "b.tgz"), join(s.outbox, "dir", "c.tgz")]) {
    const r = await g.call("run_step", { step: "npm_publish", target: "npm:pkg@1.0.0", file: f });
    assert.equal(r.ran, false, f);
    assert.equal(r.file_sha256, undefined, `no fingerprint of a file outside: ${f}`);
  }
  assert.ok(!existsSync(s.marker));
});


test("a refusal gives back no fingerprint of the file, in the answer or the decision log", async () => {
  const s = await setup();
  const g = await gate({ policy: s.policy });
  const r = await g.call("run_step", { step: "npm_publish", target: "npm:pkg@1.0.0", file: s.pkg });
  assert.equal(r.ran, false);
  assert.equal(r.file_sha256, undefined);
  const log = (await g.call("decision_log", {})).lines.join("\n");
  assert.match(log, /run_step/);
  assert.ok(!log.includes(s.pkgSha), "the decision log names the refused file's sha256");
});

test("a file in a subfolder of the step's folder runs nothing", async () => {
  const s = await setup();
  await mkdir(join(s.outbox, "sub"));
  await writeFile(join(s.outbox, "sub", "pkg-1.0.0.tgz"), "the package bytes");
  const g = await gate({ policy: s.policy, records: [pub({ target_sha256: s.pkgSha })] });
  const r = await g.call("run_step", { step: "npm_publish", target: "npm:pkg@1.0.0", file: join(s.outbox, "sub", "pkg-1.0.0.tgz") });
  assert.equal(r.ran, false);
  assert.match(r.summary, /directly in the folder/);
});

test("Linux: the step's folder swapped for a link to the key's folder never gets the key read", { skip: process.platform !== "linux" && "Linux only", timeout: 120_000 }, async () => {
  const s = await setup();
  const keysDir = join(s.root, "keys");
  const keySha = sha(Buffer.from(KEY + "\n"));
  // a harmless file under the key file's own name, so a read of either is possible by name
  await writeFile(join(s.outbox, "npm.token"), "harmless");
  // an approval for the key's own bytes: if the gate ever read the key file, the step would run
  const g = await gate({ policy: s.policy, records: [pub({ target_sha256: keySha })] });
  const real = s.outbox + "-real";
  const flipper = spawn(process.execPath, ["-e", `
    const fs = require("node:fs");
    const o = ${JSON.stringify(s.outbox)}, r = ${JSON.stringify(real)}, k = ${JSON.stringify(keysDir)};
    const end = Date.now() + 20000;
    while (Date.now() < end) {
      try { fs.renameSync(o, r); fs.symlinkSync(k, o); } catch {}
      try { fs.unlinkSync(o); fs.renameSync(r, o); } catch {}
    }`], { stdio: "ignore" });
  try {
    let readHarmless = 0;
    for (let i = 0; i < 600; i++) {
      const r = await g.call("run_step", { step: "npm_publish", target: "npm:pkg@1.0.0", file: join(s.outbox, "npm.token") });
      assert.equal(r.ran, false, `try ${i}: the key's file was read and run`);
      if (!/file|folder/.test(r.summary)) readHarmless++;
    }
    assert.ok(readHarmless > 0, "some tries did read the harmless file, so the race really ran");
  } finally {
    flipper.kill();
    await sleep(100);
    if (!existsSync(s.outbox) && existsSync(real)) await rename(real, s.outbox).catch(() => {});
  }
  assert.ok(!existsSync(s.marker));
});

test("Linux: a process the step never started keeps running, even with the key in its environment", { skip: process.platform !== "linux" && "Linux only", timeout: 60_000 }, async () => {
  const s = await setup();
  const bystander = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], { env: { ...process.env, NODE_AUTH_TOKEN: KEY }, stdio: "ignore" });
  try {
    await sleep(200);
    const g = await gate({ policy: s.policy, records: [pub({ target_sha256: s.pkgSha })] });
    const r = await g.call("run_step", { step: "npm_publish", target: "npm:pkg@1.0.0", file: s.pkg });
    assert.equal(r.ran, true);
    await sleep(300);
    assert.doesNotThrow(() => process.kill(bystander.pid, 0), "the bystander was killed");
  } finally {
    bystander.kill();
  }
});

test("Windows: the step's folder swapped for a junction to the key's folder never gets the key read", { skip: process.platform !== "win32" && "Windows only", timeout: 600_000 }, async () => {
  const s = await setup();
  const keysDir = join(s.root, "keys");
  const keySha = sha(Buffer.from(KEY + "\n"));
  await writeFile(join(s.outbox, "npm.token"), "harmless");
  const g = await gate({ policy: s.policy, records: [pub({ target_sha256: keySha })] });
  const real = s.outbox + "-real";
  const flipper = spawn(process.execPath, ["-e", `
    const fs = require("node:fs");
    const o = ${JSON.stringify(s.outbox)}, r = ${JSON.stringify(real)}, k = ${JSON.stringify(keysDir)};
    const end = Date.now() + 240000;
    while (Date.now() < end) {
      try { fs.renameSync(o, r); fs.symlinkSync(k, o, "junction"); } catch {}
      try { fs.rmdirSync(o); fs.renameSync(r, o); } catch {}
    }`], { stdio: "ignore" });
  try {
    let readHarmless = 0;
    for (let i = 0; i < 12; i++) {
      const r = await g.call("run_step", { step: "npm_publish", target: "npm:pkg@1.0.0", file: join(s.outbox, "npm.token") });
      assert.equal(r.ran, false, `try ${i}: the key's file was read and run`);
      assert.doesNotMatch(r.summary, /reader on Windows failed/, `try ${i}: the reader itself failed`);
      if (!/file|folder/.test(r.summary)) readHarmless++;
    }
    console.log(`# windows junction race: ${readHarmless} of 12 read the harmless file`);
  } finally {
    flipper.kill();
    await sleep(200);
    if (existsSync(real)) {
      try {
        const { rmdirSync, renameSync } = await import("node:fs");
        try { rmdirSync(s.outbox); } catch {}
        renameSync(real, s.outbox);
      } catch {}
    }
  }
  assert.ok(!existsSync(s.marker));
});

test("the Windows reader's own words never go back: they can name the gate's folder", { skip: process.platform === "win32" && "a stand-in for powershell.exe is a script here" }, async () => {
  const root = await realpath(await mkdtemp(join(testRoot(), "reader-")));
  const [ps, own, box] = [join(root, "System32", "WindowsPowerShell", "v1.0"), join(root, "gates-own"), join(root, "outbox")];
  for (const d of [ps, own, box]) await mkdir(d, { recursive: true });
  await writeFile(join(box, "p.tgz"), "x");
  const reader = (then) => writeFile(join(ps, "powershell.exe"), `#!/bin/sh\nfor f in "$@"; do last=$f; done\n${then}\n`, { mode: 0o755 });
  const [platform, before] = [process.platform, process.env.SYSTEMROOT];
  process.env.SYSTEMROOT = root;
  Object.defineProperty(process, "platform", { value: "win32" });
  const ask = async () => {
    const scratchDir = await mkdtemp(join(own, "run-")); // each run has a folder of its own
    return await readInsideFolder(join(box, "p.tgz"), box, { scratchDir }).then(() => "read", (e) => e.message);
  };
  let said, quoted, refused;
  try {
    await reader('echo "File $last cannot be loaded." >&2\nexit 1');
    said = await ask();
    // Windows PowerShell can quote the line of the script that failed, and the reader's own word stands in one.
    await reader(`echo "$last : + ... { [Console]::Out.Write('REFUSED: ' + $last); exit 2 }" >&2\nexit 1`);
    quoted = await ask();
    await reader('printf "REFUSED: the file is not a plain file."\nexit 2');
    refused = await ask();
  } finally {
    Object.defineProperty(process, "platform", { value: platform });
    if (before === undefined) delete process.env.SYSTEMROOT;
    else process.env.SYSTEMROOT = before;
  }
  assert.equal(said, "the gate's reader on Windows failed (exit 1); nothing was read.");
  assert.equal(quoted, said);
  assert.equal(refused, "the file is not a plain file.", "a refusal of its own goes back whole");
});
