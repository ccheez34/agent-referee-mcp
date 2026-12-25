// The gate's state lock (withMutex): one that two callers can't hold at once. Before 0.8.5 it was one file,
// mutex-<name>, and both breaking a stale holder's lock and letting go were "read it, compare, remove it" on that shared
// name, so a remove could take another holder's lock in between (the third review of Dec 15). The race tests below pause
// a caller at that moment; each of them fails on the old code. A live holder's lock is stale after ten stale times, so these
// tests keep that at a second: a slow disk on a test machine must not look like a frozen holder.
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
  const staleMs = 100;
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
  const staleMs = 100;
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
  const staleMs = 100;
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

/** C takes the lock while `slow` holds something up on its way in; D comes as soon as C is inside. Both must get their turn. */
async function slowWayIn(slow) {
  const dir = await folder();
  const staleMs = 60;
  const [C, D] = [new GateState(dir), new GateState(dir)];
  slow(C, staleMs, dir);
  const t = inside();
  const cIn = latch();
  const dIn = latch();
  const cp = C.withMutex("x", async () => {
    t.enter();
    cIn.open();
    await Promise.race([dIn.p, sleep(200)]);
    t.exit();
  }, { staleMs, timeoutMs: 8000 });
  await cIn.p;
  const dp = D.withMutex("x", async () => {
    t.enter();
    dIn.open();
    t.exit();
  }, { staleMs, timeoutMs: 8000 });
  await Promise.all([cp, dp]);
  assert.equal(t.max, 1, "two callers were inside the lock at once");
  return (await readdir(dir)).sort();
}

test("a lock's time counts from when its holder starts, not from when its record was written", async () => {
  const names = await slowWayIn((C, staleMs) => {
    const create = C.createOnce.bind(C);
    let first = true;
    C.createOnce = async (...a) => {
      const ok = await create(...a);
      if (first) {
        first = false;
        await sleep(staleMs * 11);
      }
      return ok;
    };
  });
  assert.deepEqual(names, ["lk-x-000000000001", "lk-x-000000000001-done", "lk-x-000000000002", "lk-x-000000000002-done"]);
});

test("a caller whose look at the folder took too long after it created its generation steps back", async () => {
  const names = await slowWayIn((C, staleMs) => {
    const look = C.lockTop.bind(C);
    let looks = 0;
    C.lockTop = async (base) => {
      const top = await look(base);
      if (++looks === 2) await sleep(staleMs * 11);
      return top;
    };
  });
  assert.ok(names.includes("lk-x-000000000001-done") && names.includes("lk-x-000000000003-done"), names.join(" "));
});

test("a generation marked broken before its holder could start is never used", async () => {
  const names = await slowWayIn((C) => {
    // Marked in the last moment before the look: while the file's time is set.
    const touch = C.touch.bind(C);
    let first = true;
    C.touch = async (...a) => {
      if (first) {
        first = false;
        await C.createOnce("lk-x-000000000001-broken", { by: "another caller", at: Date.now() });
      }
      return touch(...a);
    };
  });
  assert.ok(names.includes("lk-x-000000000003-done"), names.join(" "));
});

test("a caller that can't set its file's time lets go and tries again", async () => {
  const names = await slowWayIn((C) => {
    const touch = C.touch.bind(C);
    let first = true;
    C.touch = async (...a) => {
      if (first) {
        first = false;
        throw Object.assign(new Error("busy"), { code: "EPERM" });
      }
      return touch(...a);
    };
  });
  assert.ok(names.includes("lk-x-000000000001-done") && names.includes("lk-x-000000000003-done"), names.join(" "));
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

test("old generations are cleaned up after a release; the newest and the eight before it stay", async () => {
  const dir = await folder();
  const s = new GateState(dir);
  for (let i = 0; i < 12; i++) await s.withMutex("spend-3.0-2026-12-15", async () => {});
  const names = (await readdir(dir)).filter((n) => n.startsWith("lk-")).sort();
  assert.deepEqual(names, Array.from({ length: 9 }, (_, i) => `lk-spend-3.0-2026-12-15-${String(i + 4).padStart(12, "0")}`).flatMap((n) => [n, `${n}-done`]));
});

test("a 0.8.4 lock file (mutex-<name>) is neither used nor waited on", async () => {
  const dir = await folder();
  const s = new GateState(dir);
  assert.equal(await s.createOnce("mutex-x", { token: "an older gate", at: Date.now() }), true);
  assert.equal(await s.withMutex("x", async () => "ran", { timeoutMs: 5000 }), "ran");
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
  assert.equal(await A.withMutex("x", async () => "ran", { timeoutMs: 5000 }), "ran");
  assert.equal(await A.withMutex("x-000000000005-000000000001", async () => "ran", { timeoutMs: 5000 }), "ran");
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

test("a caller whose look at the folder is two generations old finds its number taken", async () => {
  const dir = await folder();
  const [C, H] = [new GateState(dir), new GateState(dir)];
  await H.withMutex("x", async () => {}); // generation 1, let go
  const pause = pauseOnce(C, ["createOnce"], (m, a) => /^lk-x-\d{12}$/.test(a[0]));
  const made = [];
  const create = C.createOnce.bind(C);
  C.createOnce = async (name, record) => {
    const ok = await create(name, record);
    if (/^lk-x-\d{12}$/.test(name)) made.push([name, ok]);
    return ok;
  };
  const cp = C.withMutex("x", async () => "ran", { timeoutMs: 5000 });
  await pause.reached;
  await H.withMutex("x", async () => {}); // generation 2
  await H.withMutex("x", async () => {}); // generation 3
  pause.go();
  assert.equal(await cp, "ran");
  assert.deepEqual(made, [["lk-x-000000000002", false], ["lk-x-000000000004", true]]);
});

test("a caller whose look at the folder is many generations old can't take a number the clean-up freed", async () => {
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
  for (let i = 2; i <= 12; i++) await H.withMutex("x", async () => {}); // generations 2 to 12; the clean-up removes 1 to 3
  assert.ok(!(await readdir(dir)).includes("lk-x-000000000002"));
  pause.go(); // C now creates generation 2 again, below 12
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
  assert.equal(await c.withMutex("x", async () => "ran", { timeoutMs: 5000 }), "ran");
  // It marked generation 3 broken and took 4.
  assert.deepEqual((await readdir(dir)).sort(), ["lk-x-000000000003-broken", "lk-x-000000000004", "lk-x-000000000004-done"]);
});

test("a caller that can't list the folder right after it took a generation lets go of it", async () => {
  const dir = await folder();
  const [C, D] = [new GateState(dir), new GateState(dir)];
  const files = C.lockFiles.bind(C);
  let looks = 0;
  C.lockFiles = async (base) => {
    if (++looks === 2) throw Object.assign(new Error("too many open files"), { code: "EMFILE" });
    return files(base);
  };
  let ran = false;
  await assert.rejects(C.withMutex("x", async () => (ran = true)), (e) => e.code === "EMFILE");
  assert.equal(ran, false);
  // This process lives on, so an unmarked generation would hold the next caller up for ten stale times.
  const started = Date.now();
  assert.equal(await D.withMutex("x", async () => "ran", { timeoutMs: 1000 }), "ran");
  assert.ok(Date.now() - started < 900, `took ${Date.now() - started} ms`);
});

test("a holder's record that can't be read for a moment doesn't count as a dead holder; one that holds no JSON does", async () => {
  const staleMs = 60;
  const held = async (text, readError) => {
    const dir = await folder();
    const s = new GateState(dir);
    const path = join(dir, "lk-x-000000000001");
    await writeFile(path, text);
    const old = new Date(Date.now() - staleMs * 3); // stale, but not ten times over
    await utimes(path, old, old);
    const read = s.read.bind(s);
    s.read = async (name) => {
      if (readError && name === "lk-x-000000000001") throw Object.assign(new Error("busy"), { code: readError });
      return read(name);
    };
    return s.withMutex("x", async () => "ran", { staleMs, timeoutMs: readError ? 150 : 5000 }); // the long wait is for a slow machine
  };
  const dead = JSON.stringify({ token: "gone", pid: 0, at: Date.now() });
  for (const code of ["EBUSY", "EPERM", "EMFILE"]) await assert.rejects(held(dead, code), (e) => e.code === "EGATEBUSY", code);
  assert.equal(await held(dead), "ran", "(control) the same record, readable: its process is gone");
  for (const text of ["", "\0\0\0", "{"]) assert.equal(await held(text), "ran", JSON.stringify(text));
});

test("a planted generation 999999999999 doesn't stick the lock: the next one is read with 13 digits", async () => {
  const dir = await folder();
  const s = new GateState(dir);
  assert.equal(await s.createOnce("lk-x-999999999999-done", { token: "planted", at: Date.now() }), true);
  const started = Date.now();
  assert.equal(await s.withMutex("x", async () => "ran", { timeoutMs: 1000 }), "ran");
  assert.ok(Date.now() - started < 900, `took ${Date.now() - started} ms`);
  assert.ok((await readdir(dir)).includes("lk-x-1000000000000-done"));
});

test("the last generation number ends the lock with a plain error, at once", async () => {
  const dir = await folder();
  const s = new GateState(dir);
  assert.equal(await s.createOnce("lk-x-999999999999999-done", { token: "planted", at: Date.now() }), true);
  const started = Date.now();
  await assert.rejects(s.withMutex("x", async () => "ran", { timeoutMs: 2000 }), (e) => e.code === "EGATELOCKSPENT" && e.lock === "x" && /no generation number left/.test(e.message));
  assert.ok(Date.now() - started < 1500, `took ${Date.now() - started} ms`);
});

test("a link where a holder's file goes is judged by the link's own time, never its target's", { skip: process.platform === "win32" ? "links need a privilege on Windows" : false }, async () => {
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

test("a caller that keeps losing its create pauses between looks instead of spinning", async () => {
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

// Letting go when its mark can't be written (a full disk, a file another program holds for a moment). The gate that let
// go lives on, so without another sign the lock would look held for ten stale times.

/** Makes a state's "-done" marks fail, the first `times` times. */
function noMark(state, times = Infinity) {
  const real = state.createOnce.bind(state);
  let left = times;
  state.createOnce = async (name, record) => {
    if (name.endsWith("-done") && left > 0) {
      left -= 1;
      throw Object.assign(new Error("planted: the mark can't be written"), { code: "EBUSY" });
    }
    return real(name, record);
  };
}

test("a lock let go without its mark is free at once, and its number is never used again", async () => {
  const dir = await folder();
  const [H, C] = [new GateState(dir), new GateState(dir)];
  noMark(H);
  await H.withMutex("x", async () => {}, { staleMs: 2000 });
  const started = Date.now();
  assert.equal(await C.withMutex("x", async () => "ran", { staleMs: 2000, timeoutMs: 1500 }), "ran");
  assert.ok(Date.now() - started < 1000, `took ${Date.now() - started} ms`);
  assert.deepEqual((await readdir(dir)).sort(), ["lk-x-000000000001", "lk-x-000000000001-broken", "lk-x-000000000002", "lk-x-000000000002-done"]);
});

test("a lock let go without its mark never lets two callers in", async () => {
  const dir = await folder();
  const [H, A, B] = [new GateState(dir), new GateState(dir), new GateState(dir)];
  const opts = { staleMs: 60_000, timeoutMs: 5000 };
  const t = inside();
  noMark(H);
  const hIn = latch();
  const hGo = latch();
  const hp = H.withMutex("x", async () => {
    t.enter();
    hIn.open();
    await hGo.p;
    t.exit();
  }, opts);
  await hIn.p;
  // A lists the folder while H holds the lock, and looks at H's file only once H has let go...
  const listed = latch();
  const letGo = latch();
  const files = A.lockFiles.bind(A);
  let first = true;
  A.lockFiles = async (base) => {
    const names = await files(base);
    if (first) {
      first = false;
      listed.open();
      await letGo.p;
    }
    return names;
  };
  // ...then A pauses right before it marks H's generation broken.
  const pause = pauseOnce(A, ["createOnce"], (m, a) => /-broken$/.test(a[0]));
  const aIn = latch();
  const bIn = latch();
  const ap = A.withMutex("x", async () => {
    t.enter();
    aIn.open();
    t.exit();
  }, opts);
  await listed.p;
  hGo.open();
  await hp;
  letGo.open();
  await pause.reached;
  const bp = B.withMutex("x", async () => {
    t.enter();
    bIn.open();
    await Promise.race([aIn.p, sleep(300)]);
    t.exit();
  }, opts);
  await bIn.p;
  pause.go();
  await Promise.all([ap, bp]);
  assert.equal(t.max, 1, "two callers were inside the lock at once");
});

test("a refresh still on its way can't make a lock that was let go look held", async () => {
  const dir = await folder();
  const [H, C] = [new GateState(dir), new GateState(dir)];
  noMark(H);
  // H's first refresh is slow: later ones fall due meanwhile, and it lands only after H's work is over.
  const onItsWay = latch();
  const land = latch();
  const real = H.touch.bind(H);
  let slow = true;
  H.touch = async (name, time) => {
    if (slow) {
      slow = false;
      onItsWay.open();
      await land.p;
    }
    return real(name, time);
  };
  // The refresh timer alone doesn't keep the process running, so the work waits with a timer of its own.
  const hp = H.withMutex("x", async () => {
    await Promise.race([onItsWay.p, sleep(3000)]);
    await sleep(120);
  }, { staleMs: 200 });
  await onItsWay.p;
  setTimeout(land.open, 300);
  await hp;
  await sleep(350);
  const started = Date.now();
  assert.equal(await C.withMutex("x", async () => "ran", { staleMs: 2000, timeoutMs: 1500 }), "ran");
  assert.ok(Date.now() - started < 1000, `took ${Date.now() - started} ms`);
});

test("letting go is tried again when neither its mark nor its file's time can be written", async () => {
  const dir = await folder();
  const H = new GateState(dir);
  noMark(H, 2);
  const real = H.touch.bind(H);
  let fails = 2;
  H.touch = async (name, time) => {
    if (fails > 0 && time.getTime() === 0) { // letting go's own try, not the holder's
      fails -= 1;
      throw Object.assign(new Error("planted: the time can't be written"), { code: "EPERM" });
    }
    return real(name, time);
  };
  assert.equal(await H.withMutex("x", async () => "ran", { staleMs: 60_000 }), "ran");
  assert.deepEqual((await readdir(dir)).sort(), ["lk-x-000000000001", "lk-x-000000000001-done"]);
});

test("letting go gives up after a few tries instead of holding up the answer", async () => {
  const dir = await folder();
  const H = new GateState(dir);
  noMark(H);
  const real = H.touch.bind(H);
  H.touch = async (name, time) => {
    if (time.getTime() !== 0) return real(name, time);
    throw Object.assign(new Error("planted: the time can't be written"), { code: "EPERM" });
  };
  const started = Date.now();
  assert.equal(await H.withMutex("x", async () => "ran", { staleMs: 60_000 }), "ran");
  assert.ok(Date.now() - started < 1500, `took ${Date.now() - started} ms`);
  assert.deepEqual(await readdir(dir), ["lk-x-000000000001"], "the holder's file stays: its number is never free again");
});
