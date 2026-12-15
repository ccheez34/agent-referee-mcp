// The gate's state lock (withMutex): one that two callers can't hold at once. Before 0.8.5 it was one file,
// mutex-<name>, and both breaking a stale holder's lock and letting go were "read it, compare, remove it" on that shared
// name, so a remove could take another holder's lock in between (the third review of Dec 15). The race tests below pause
// a caller at that moment; each of them fails on the old code.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readdir, utimes, writeFile, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { spawn } from "node:child_process";
import { GateState } from "../src/state.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const stateUrl = pathToFileURL(join(here, "..", "src", "state.mjs")).href;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const latch = () => {
  let open;
  const p = new Promise((r) => (open = r));
  return { p, open };
};
const folder = () => mkdtemp(join(tmpdir(), "gate-lock-"));

/** Counts the callers inside the lock at once. */
function inside() {
  let now = 0;
  let max = 0;
  return {
    enter() {
      now += 1;
      if (now > max) max = now;
    },
    exit() {
      now -= 1;
    },
    get max() {
      return max;
    },
  };
}

/** A holder in another process that takes the lock, says so, and dies without letting go. */
async function crashedHolder(dir, name, staleMs) {
  const code = `import(${JSON.stringify(stateUrl)}).then(async ({ GateState }) => {
    const s = new GateState(${JSON.stringify(dir)});
    await s.withMutex(${JSON.stringify(name)}, () => { process.stdout.write("held\\n"); return new Promise(() => {}); }, { staleMs: ${staleMs} });
  });`;
  const child = spawn(process.execPath, ["--input-type=module", "-e", code], { stdio: ["ignore", "pipe", "inherit"] });
  const exited = new Promise((r) => child.once("exit", r));
  await new Promise((resolve, reject) => {
    child.stdout.on("data", (d) => {
      if (String(d).includes("held")) resolve();
    });
    exited.then((c) => reject(new Error(`the holder ended before it held the lock (${c})`)));
  });
  child.kill("SIGKILL");
  await exited;
}

/** Makes one call of the named methods wait, the first time `when` says so, until go.open(); reached opens then. */
function pauseOnce(state, methods, when) {
  const reached = latch();
  const go = latch();
  let done = false;
  for (const m of methods) {
    const real = state[m].bind(state);
    state[m] = async (...a) => {
      if (!done && when(m, a)) {
        done = true;
        reached.open();
        await go.p;
      }
      return real(...a);
    };
  }
  return { reached: reached.p, go: go.open };
}

test("a holder letting go can't remove the lock another caller took after its own was judged stale", async () => {
  const dir = await folder();
  const [H, C, D] = [new GateState(dir), new GateState(dir), new GateState(dir)];
  const t = inside();
  const staleMs = 40;
  // H pauses at its first change to the folder after its work: where the old code's release removed the lock file.
  let armed = false;
  const pause = pauseOnce(H, ["remove", "createOnce"], () => armed);
  const hp = H.withMutex("x", async () => {
    t.enter();
    await sleep(5);
    t.exit();
    armed = true;
  }, { staleMs });
  await pause.reached;
  const cIn = latch();
  const dIn = latch();
  const cp = C.withMutex("x", async () => {
    t.enter();
    cIn.open();
    await Promise.race([dIn.p, sleep(300)]);
    t.exit();
  }, { staleMs, timeoutMs: 5000 });
  await cIn.p;
  pause.go();
  await hp;
  const dp = D.withMutex("x", async () => {
    t.enter();
    dIn.open();
    t.exit();
  }, { staleMs, timeoutMs: 5000 });
  await Promise.all([cp, dp]);
  assert.equal(t.max, 1, "two callers were inside the lock at once");
});

test("two callers breaking one crashed holder's lock can't both end up holding it", async () => {
  const dir = await folder();
  const staleMs = 40;
  await crashedHolder(dir, "x", staleMs);
  const [C1, C2] = [new GateState(dir), new GateState(dir)];
  const t = inside();
  // C1 pauses at its first change to the folder that breaks a lock: the old code's remove, or a "-broken" mark.
  const pause = pauseOnce(C1, ["remove", "createOnce"], (m, a) => m === "remove" || /-broken$/.test(a[0]));
  const c1In = latch();
  const c2In = latch();
  const p1 = C1.withMutex("x", async () => {
    t.enter();
    c1In.open();
    t.exit();
  }, { staleMs, timeoutMs: 5000 });
  await pause.reached;
  const p2 = C2.withMutex("x", async () => {
    t.enter();
    c2In.open();
    await Promise.race([c1In.p, sleep(300)]);
    t.exit();
  }, { staleMs, timeoutMs: 5000 });
  await c2In.p;
  pause.go();
  await Promise.all([p1, p2]);
  assert.equal(t.max, 1, "two callers were inside the lock at once");
});

test("a holder still working long past the stale time keeps its lock", async () => {
  const dir = await folder();
  const staleMs = 40;
  const [H, C] = [new GateState(dir), new GateState(dir)];
  const t = inside();
  const hIn = latch();
  // Longer than ten stale times, so only the holder's own refreshes keep its lock, not its process being alive.
  const hp = H.withMutex("x", async () => {
    t.enter();
    hIn.open();
    await sleep(staleMs * 15);
    t.exit();
  }, { staleMs });
  await hIn.p;
  const cp = C.withMutex("x", async () => {
    t.enter();
    t.exit();
  }, { staleMs, timeoutMs: 5000 });
  await Promise.all([hp, cp]);
  assert.equal(t.max, 1, "the waiting caller broke a lock whose holder was still working");
});

test("a crashed holder's lock is broken once it's stale", async () => {
  const dir = await folder();
  const staleMs = 100;
  await crashedHolder(dir, "x", staleMs);
  const s = new GateState(dir);
  const started = Date.now();
  assert.equal(await s.withMutex("x", async () => "ran", { staleMs, timeoutMs: 5000 }), "ran");
  assert.ok(Date.now() - started < 3000, `took ${Date.now() - started} ms`);
});

test("a holder whose process is alive but has stopped refreshing keeps its lock for ten stale times", async () => {
  const dir = await folder();
  const staleMs = 30;
  const s = new GateState(dir);
  // A lock this process holds by its record, with a refresh time already two stale times old (a frozen holder).
  assert.equal(await s.createOnce("lk-x-000000000001", { token: "frozen", pid: process.pid, at: Date.now() }), true);
  const old = new Date(Date.now() - staleMs * 2);
  await utimes(join(dir, "lk-x-000000000001"), old, old);
  const started = Date.now();
  assert.equal(await s.withMutex("x", async () => "ran", { staleMs, timeoutMs: 5000 }), "ran");
  const waited = Date.now() - started;
  assert.ok(waited >= staleMs * 6, `broken after ${waited} ms`);
  assert.ok(waited < 3000, `took ${waited} ms`);
});

test("old generations are cleaned up after a release; the newest stays", async () => {
  const dir = await folder();
  const s = new GateState(dir);
  for (let i = 0; i < 3; i++) await s.withMutex("spend-3.0-2026-12-15", async () => {});
  const names = (await readdir(dir)).filter((n) => n.startsWith("lk-")).sort();
  assert.deepEqual(names, ["lk-spend-3.0-2026-12-15-000000000003", "lk-spend-3.0-2026-12-15-000000000003-done"]);
});

test("a 0.8.4 lock file (mutex-<name>) is neither used nor waited on", async () => {
  const dir = await folder();
  const s = new GateState(dir);
  assert.equal(await s.createOnce("mutex-x", { token: "an older gate", at: Date.now() }), true);
  assert.equal(await s.withMutex("x", async () => "ran", { timeoutMs: 200 }), "ran");
});

test("a lock whose name another lock's name starts with is told apart", async () => {
  const dir = await folder();
  const [A, B] = [new GateState(dir), new GateState(dir)];
  const bIn = latch();
  const bGo = latch();
  // B holds "x-000000000005": its file, lk-x-000000000005-000000000001, isn't lock x's generation 5.
  const bp = B.withMutex("x-000000000005", async () => {
    bIn.open();
    await bGo.p;
  });
  await bIn.p;
  assert.equal(await A.withMutex("x", async () => "ran", { timeoutMs: 500 }), "ran");
  assert.equal(await A.withMutex("x-000000000005-000000000001", async () => "ran", { timeoutMs: 500 }), "ran");
  bGo.open();
  await bp;
  assert.ok((await readdir(dir)).includes("lk-x-000000000001-done"), "lock x took its own first generation");
});

test("a lock is read the same whatever order the folder lists its files in", async () => {
  const dir = await folder();
  const s = new GateState(dir);
  // Generation 1 crashed and was broken; generation 2 is held now by a live process, refreshed just now.
  assert.equal(await s.createOnce("lk-x-000000000001", { token: "gone", pid: 0, at: Date.now() }), true);
  assert.equal(await s.createOnce("lk-x-000000000001-broken", { by: "someone", at: Date.now() }), true);
  assert.equal(await s.createOnce("lk-x-000000000002", { token: "live", pid: process.pid, at: Date.now() }), true);
  for (const order of [(a, b) => (a < b ? -1 : 1), (a, b) => (a < b ? 1 : -1)]) {
    const c = new GateState(dir);
    const files = c.lockFiles.bind(c);
    c.lockFiles = async (base) => (await files(base)).sort(order);
    await assert.rejects(c.withMutex("x", async () => "ran", { timeoutMs: 150 }), (e) => e.code === "EGATEBUSY");
  }
});

test("a caller whose look at the folder is two generations old can't take a number the clean-up freed", async () => {
  const dir = await folder();
  const [C, H, D] = [new GateState(dir), new GateState(dir), new GateState(dir)];
  const t = inside();
  await H.withMutex("x", async () => {}); // generation 1, let go
  // C pauses right before it creates the generation after the one it saw let go.
  const pause = pauseOnce(C, ["createOnce"], (m, a) => /^lk-x-\d{12}$/.test(a[0]));
  const cIn = latch();
  const dIn = latch();
  const cp = C.withMutex("x", async () => {
    t.enter();
    cIn.open();
    await Promise.race([dIn.p, sleep(300)]);
    t.exit();
  }, { timeoutMs: 5000 });
  await pause.reached;
  await H.withMutex("x", async () => {}); // generation 2
  await H.withMutex("x", async () => {}); // generation 3, whose clean-up removes 1 and 2
  pause.go(); // C now creates generation 2 again, below 3
  await cIn.p;
  const dp = D.withMutex("x", async () => {
    t.enter();
    dIn.open();
    t.exit();
  }, { timeoutMs: 5000 });
  await Promise.all([cp, dp]);
  assert.equal(t.max, 1, "two callers were inside the lock at once");
});

test("a newest generation whose file is gone (cleaned up meanwhile, or removed by hand) holds nothing", async () => {
  const dir = await folder();
  const c = new GateState(dir);
  const files = c.lockFiles.bind(c);
  // The folder's listing keeps naming generation 3's file, which isn't there.
  c.lockFiles = async (base) => [...(await files(base)), "lk-x-000000000003"];
  assert.equal(await c.withMutex("x", async () => "ran", { timeoutMs: 300 }), "ran");
  // It marked generation 3 broken and took 4; 4's clean-up then removed 3's mark.
  assert.deepEqual((await readdir(dir)).sort(), ["lk-x-000000000004", "lk-x-000000000004-done"]);
});

test("a planted generation 999999999999 doesn't stick the lock: the next one is read with 13 digits (6.0's SL-2)", async () => {
  const dir = await folder();
  const s = new GateState(dir);
  assert.equal(await s.createOnce("lk-x-999999999999-done", { token: "planted", at: Date.now() }), true);
  const started = Date.now();
  assert.equal(await s.withMutex("x", async () => "ran", { timeoutMs: 1000 }), "ran");
  assert.ok(Date.now() - started < 900, `took ${Date.now() - started} ms`);
  assert.ok((await readdir(dir)).includes("lk-x-1000000000000-done"));
});

test("the last generation number ends the lock with a plain error, at once (6.0's SL-2)", async () => {
  const dir = await folder();
  const s = new GateState(dir);
  assert.equal(await s.createOnce("lk-x-999999999999999-done", { token: "planted", at: Date.now() }), true);
  const started = Date.now();
  await assert.rejects(s.withMutex("x", async () => "ran", { timeoutMs: 2000 }), (e) => e.code === "EGATELOCKSPENT" && e.lock === "x" && /no generation number left/.test(e.message));
  assert.ok(Date.now() - started < 1500, `took ${Date.now() - started} ms`);
});

test("a link where a holder's file goes is judged by the link's own time, never its target's (6.0's N2)", { skip: process.platform === "win32" ? "links need a privilege on Windows" : false }, async () => {
  const dir = await folder();
  const s = new GateState(dir);
  // The target is a live-looking record (this process, fresh), outside the state folder.
  const target = join(await folder(), "fresh.json");
  await writeFile(target, JSON.stringify({ token: "live", pid: process.pid, at: Date.now() }));
  await symlink(target, join(dir, "lk-x-000000000001"));
  const started = Date.now();
  assert.equal(await s.withMutex("x", async () => "ran", { timeoutMs: 1000 }), "ran");
  assert.ok(Date.now() - started < 900, `took ${Date.now() - started} ms`);
});

test("a caller that keeps losing its create pauses between looks instead of spinning (6.0's SL-2)", async () => {
  const dir = await folder();
  const s = new GateState(dir);
  let looks = 0;
  const files = s.lockFiles.bind(s);
  s.lockFiles = async (base) => {
    looks += 1;
    return files(base);
  };
  s.createOnce = async () => false; // every create lost, as if another caller always got there first
  await assert.rejects(s.withMutex("x", async () => "ran", { timeoutMs: 300 }), (e) => e.code === "EGATEBUSY");
  assert.ok(looks < 60, `${looks} looks at the folder in 300 ms`);
});
