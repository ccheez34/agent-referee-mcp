// run_step (0.8.4): the gate holds a step's key and runs the step itself, only on a fitting, unused owner approval.
// The session never sees the key, so it has nothing to run the step with outside the gate.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile, readFile, readdir, mkdir } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { loadPolicy, sha256OfText } from "../src/policy.mjs";
import { gate, approval, policyObject, NOW, iso } from "./helpers.mjs";

const KEY = "npm_TESTKEY_" + "x".repeat(24);
process.env.GATE_TEST_SETTING = "a setting of the gate's own"; // must not reach the step's program
const sha = (b) => createHash("sha256").update(b).digest("hex");

// A stand-in for the real program: records that it ran, and what it was given, in a marker file the test reads.
async function setup({ printKey = false, stepOver = {} } = {}) {
  const root = await mkdtemp(join(tmpdir(), "runstep-"));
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
const [file, sha12, target] = process.argv.slice(2);
const key = process.env.NODE_AUTH_TOKEN ?? "";
writeFileSync(${JSON.stringify(marker)}, JSON.stringify({ file, sha12, target, key_len: key.length, key_ok: key === ${JSON.stringify(KEY)}, bytes: readFileSync(file).length, gate_env: Object.keys(process.env).filter((k) => k.startsWith("GATE_")) }));
${printKey ? "console.log('the key is ' + key);" : "console.log('published ' + target);"}
`,
  );
  const steps = {
    npm_publish: {
      action: "publish",
      target_prefix: "npm:",
      program: process.execPath,
      args: [prog, "{file}", "{sha12}", "{target}"],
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

test("a fitting approval runs the step once with the key; the output hides it; a second run is refused", async () => {
  const s = await setup({ printKey: true });
  const g = await gate({ policy: s.policy, records: [pub({ target_sha256: s.pkgSha })] });
  const r = await g.call("run_step", { step: "npm_publish", target: "npm:pkg@1.0.0", file: s.pkg });
  assert.equal(r.ran, true, JSON.stringify(r));
  assert.equal(r.exit_code, 0);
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

test("a file outside the step's folder, a missing file, or none at all runs nothing", async () => {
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
  const g = await gate({ policy: s.policy, records: [pub({ target: "--registry=x", target_sha256: s.pkgSha }), pub({ target: "npm:-x", target_sha256: s.pkgSha })] });
  for (const target of ["pkg@1.0.0", "npm:-x", "--registry=x", "npm:a b", "npm:a;b"]) {
    const r = await g.call("run_step", { step: "npm_publish", target, file: s.pkg });
    assert.equal(r.ran, false, target);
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
  assert.match(r.summary, /key file/);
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

test("a session can't name the program, its arguments, the key or the folder: only the policy's step runs", async () => {
  const s = await setup();
  const g = await gate({ policy: s.policy, records: [pub({ target_sha256: s.pkgSha })] });
  for (const extra of [{ program: process.execPath }, { args: ["-e", "console.log(process.env.NODE_AUTH_TOKEN)"] }, { key_env: "X" }, { file_dir: s.root }, { key_file: "/k" }]) {
    await assert.rejects(g.call("run_step", { step: "npm_publish", target: "npm:pkg@1.0.0", file: s.pkg, ...extra }), /isn't a known argument/, JSON.stringify(extra));
  }
  assert.ok(!existsSync(s.marker));
  // the approval is still unspent: the refused calls never reached the decision
  assert.equal((await g.call("run_step", { step: "npm_publish", target: "npm:pkg@1.0.0", file: s.pkg })).ran, true);
});
