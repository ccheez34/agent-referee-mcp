// Runs a script's test files one at a time on this Node, for the Node versions that can't run them as `npm test` does:
//   node test/run-each.mjs test
//   node test/run-each.mjs test:gate
// A file that isn't done after 5 minutes counts as failed; a third argument gives it more: node test/run-each.mjs test:gate 45
// On an older Node (before 18.20.8 and 20.19) a program can stay busy for ever once its last line is done (nodejs/node, issue
// 47748), with nothing wrong in it. So a file that was cut off there after its own last lines had said that nothing failed
// gets one more run, and that's printed. One that hangs before its last lines, crashes, or has a test that failed, fails
// (test/run-each.test.mjs tries each of them).
// The stand-in service is the server's own TypeScript, which Node loads by itself from 22.18 on; before that a loader (tsx,
// installed beside, see .github/workflows/tests.yml) does it. Node 18 has no global crypto either, which the service, a
// Cloudflare Worker, counts on. Both are given to the test's own process alone: the program under test, which the tests
// start as a process of its own, runs on this Node as it is.
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { dirname, join } from "node:path";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const script = process.argv[2] ?? "test", minutes = Number(process.argv[3] ?? 5);
if (!(minutes > 0)) throw new Error(`${process.argv[3]}: the minutes a file may take`);
const files = JSON.parse(readFileSync(join(root, "package.json"), "utf8")).scripts[script]?.replace(/^node --test /, "").split(" ");
if (!files) throw new Error(`package.json has no script "${script}"`);
const [major, minor, patch] = process.versions.node.split(".").map(Number);
const mayHangAtItsEnd = major < 18 || (major === 18 && (minor < 20 || (minor === 20 && patch < 8))) || major === 19 || (major === 20 && minor < 19);
const from = (...at) => at.some(([a, b]) => major === a && minor >= b) || major > Math.max(...at.map(([a]) => a));
const flags = [];
if (script === "test" && !from([22, 18])) {
  const loader = join(root, "node_modules", "tsx", "dist", "loader.mjs");
  if (!existsSync(loader)) throw new Error("On this Node the tests need tsx beside the package: npm install --no-save tsx");
  flags.push(from([18, 19], [20, 6]) ? "--import" : "--loader", pathToFileURL(loader).href);
  if (!globalThis.crypto) flags.unshift("--require", join(root, "test", "service-crypto.cjs"));
}
let failed = 0;
for (const file of files) {
  console.log(`== ${file}`);
  const run = () => {
    const r = spawnSync(process.execPath, [...flags, file], { cwd: root, stdio: ["inherit", "pipe", "inherit"], encoding: "utf8", maxBuffer: 2 ** 28, timeout: minutes * 60_000 });
    process.stdout.write(r.stdout ?? "");
    return { ...r, cutOff: r.error?.code === "ETIMEDOUT" };
  };
  let r = run();
  if (r.cutOff && mayHangAtItsEnd && /^# fail 0$/m.test(r.stdout) && /^# cancelled 0$/m.test(r.stdout)) {
    const why = `${file} was done, nothing had failed, and it hadn't ended after ${minutes} minutes on Node ${process.version}: once more`;
    console.log(`== ${why}`);
    if (process.env.GITHUB_ACTIONS) console.log(`::warning title=A test file ran twice::${why}`); // on the check itself, not only in its log
    r = run();
  }
  if (r.status !== 0) {
    failed++;
    console.log(`== ${file} FAILED (${r.cutOff ? `cut off after ${minutes} minutes` : r.signal ? `ended by ${r.signal}` : r.error ? r.error.message : `exit ${r.status}`})`);
  }
}
console.log(`Node ${process.version}, ${script}: ${files.length - failed} of ${files.length} files passed`);
process.exitCode = failed ? 1 : 0;
