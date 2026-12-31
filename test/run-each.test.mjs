// On the older Nodes test/run-each.mjs decides what counts as passed, so its own answers are held here, on made-up test files.
// A file gets one more run only where it was done, with nothing failed, and its program didn't end: Node's own fault there
// (nodejs/node, issue 47748). Whatever else goes wrong only the first time has to stay a failure.
import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const RUNNER = join(dirname(fileURLToPath(import.meta.url)), "run-each.mjs");
const SECONDS = 20; // the limit a made-up file runs into; it has to start and print its lines within it, on the slowest computer too
const FIRST = `import { existsSync, writeFileSync } from "node:fs"; const first = !existsSync("seen"); writeFileSync("seen", "1");\n`;
const STUCK = `const stuck = () => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);\n`;

const FILES = {
  "passes": `test("a line of its own", () => {});`,
  // Node's own fault, every time: a clean-up still waits when the program ends, and an older Node goes round in it for ever
  "node's fault": `import v8 from "node:v8"; import vm from "node:vm"; v8.setFlagsFromString("--expose_gc"); const gc = vm.runInNewContext("gc");
    test("one", () => {}); globalThis.kept = new FinalizationRegistry(() => {}); for (let i = 0; i < 1000; i++) kept.register({}, i);
    process.on("exit", () => gc());`,
  "done, then stuck once": `${FIRST}${STUCK}test("one", () => {}); process.on("exit", () => { if (first) stuck(); });`,
  "ended by a signal once": `${FIRST}test("one", () => {}); test("two", () => { if (first) process.kill(process.pid, "SIGKILL"); });`,
  "stuck in the middle once": `${FIRST}${STUCK}test("one", () => {}); test("two", () => { if (first) stuck(); }); test("three", () => {});`,
  "a failed test, then stuck once": `${FIRST}${STUCK}test("one", () => { if (first) throw new Error("no"); }); process.on("exit", () => { if (first) stuck(); });`,
  "a test without an end, then stuck once": `${FIRST}${STUCK}test("one", () => first ? new Promise(() => {}) : undefined); process.on("exit", () => { if (first) stuck(); });`,
};

/** Runs the runner over one made-up file, in a folder of its own. */
async function runEach(source) {
  const dir = mkdtempSync(join(tmpdir(), "run-each-"));
  try {
    mkdirSync(join(dir, "test"));
    copyFileSync(RUNNER, join(dir, "test", "run-each.mjs"));
    writeFileSync(join(dir, "package.json"), JSON.stringify({ type: "module", scripts: { "made-up": "node --test one.test.mjs" } }));
    writeFileSync(join(dir, "one.test.mjs"), `import test from "node:test";\n${source}\n`);
    const env = { ...process.env, GITHUB_ACTIONS: "true" };
    delete env.NODE_TEST_CONTEXT; // `node --test` leaves it to its files, and a test file under it prints for a program, not a reader
    const child = spawn(process.execPath, ["test/run-each.mjs", "made-up", String(SECONDS / 60)], { cwd: dir, env, stdio: ["ignore", "pipe", "ignore"] });
    let out = "";
    child.stdout.setEncoding("utf8").on("data", (d) => { out += d; });
    const code = await new Promise((ok, no) => child.on("error", no).on("close", ok));
    return { code, out, again: out.split("\n").filter((l) => l.startsWith("== ") && l.endsWith(": once more")).length };
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  }
}

test("run-each.mjs: one more run only for a file that was done, with nothing failed; every other first-time fault fails", async (t) => {
  const names = Object.keys(FILES);
  const all = Object.fromEntries((await Promise.all(names.map((n) => runEach(FILES[n])))).map((r, i) => [names[i], r]));
  // Whether this Node has the fault is seen from the fault itself, and the runner's list of versions is held to it.
  const older = all["node's fault"].code !== 0;
  t.diagnostic(`Node ${process.version} ${older ? "has" : "doesn't have"} the fault`);
  const want = {
    "passes": [0, 0],
    "node's fault": older ? [1, 1] : [0, 0],
    "done, then stuck once": older ? [0, 1] : [1, 0],
    "ended by a signal once": [1, 0],
    "stuck in the middle once": [1, 0],
    "a failed test, then stuck once": [1, 0],
    "a test without an end, then stuck once": [1, 0],
  };
  for (const n of names) assert.deepEqual([all[n].code, all[n].again], want[n], `${n}: [exit, second runs]\n${all[n].out}`);
  assert.match(all["passes"].out, /a line of its own/, "a file's own lines are printed");
  for (const n of names) assert.equal(all[n].out.includes("::warning "), all[n].again > 0, `${n}: a second run, and only that, is a warning on GitHub`);
});
