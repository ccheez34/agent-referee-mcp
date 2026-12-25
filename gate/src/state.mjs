// The gate's own state: used approval nonces, accepted receipts, revocations seen, locks, spends and a decision log.
// Every record that must happen once is a file linked into place from a temporary file (the link fails if the name
// exists), so two gate processes sharing the folder can't both win. The folder must be out of reach of the sessions the gate binds:
// a session that can delete files here can undo its own used-nonce records.
import { mkdir, readFile, readdir, unlink, writeFile, appendFile, rename, link, stat, lstat, open, utimes } from "node:fs/promises";
import { constants as FS } from "node:fs";
import { join } from "node:path";
import { randomBytes, createHash } from "node:crypto";

const SAFE = /^[A-Za-z0-9._-]{1,200}$/;
// The newest time seen, as a file's name: clock- and fifteen digits of milliseconds.
const CLOCK_NAME = /^clock-(\d{15})$/;
const clockName = (ms) => `clock-${String(ms).padStart(15, "0")}`;
/** A lock generation's number in its file name: 12 digits, so names sort and never run short. */
const genName = (g) => String(g).padStart(12, "0");
// 12 to 15 digits: a generation past 999999999999 (only a planted file gets there) is still read, and the last one,
// GEN_LAST, ends the lock with a plain error instead of a wait.
const GEN_PART = /^(\d{12,15})(-done|-broken)?$/;
const GEN_LAST = 999_999_999_999_999;
/** How many let-go generations' files stay beside the newest one's. A number comes back only once its files are gone, so a
 *  caller with an old look at the folder finds it taken; and for that caller's own look to miss every newer generation,
 *  this many would have to come and go while the folder is being listed once. */
const GENS_KEPT = 8;
/** A lock's file for one generation (`lk-<name>-<12 digits>`), as withMutex names it. */
export const lockFileName = (name, gen = 1) => `lk-${name}-${genName(gen)}`;
/** Whether a process with this id is running on this computer (one owned by another user counts as running). */
function processAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e?.code === "EPERM";
  }
}
/** The decision log's chain rule is the timelines' (timeline.mjs): each line's prev is the sha256 of the line before. */
export const GENESIS = "0".repeat(64);
const sha256 = (s) => createHash("sha256").update(s).digest("hex");
/** A prev that a chaining gate writes: 64 lowercase hex (since 0.8.3: a prev of null or any other value isn't one). */
export const isChainPrev = (p) => typeof p === "string" && /^[0-9a-f]{64}$/.test(p);

/** Whether a log may be from before the chain, judged by its first and last lines alone: only if neither carries a
 *  chain prev. Only then is the whole log read (since 0.8.3: a chained log with a damaged first line was read whole on
 *  every decision; its last line, written by the gate, shows it's chained). */
export function mayBePreChain(firstLine, lastLine) {
  const chained = (l) => {
    let e = null;
    try { e = JSON.parse(l); } catch {}
    return Boolean(e && typeof e === "object" && !Array.isArray(e) && isChainPrev(e.prev));
  };
  return !chained(firstLine) && !chained(lastLine);
}

/** Opens a file (for reading, unless flags say otherwise) only if it's a regular file (since 0.8.3: a named pipe or a device under a log's name would
 *  hang the read). It opens without blocking and then checks the open handle itself, so nothing can be swapped in
 *  between the check and the read (the build 3 review). Throws with code ENOENT if it's missing and ENOTFILE if it's
 *  anything else, so callers report it. O_NONBLOCK and O_NOFOLLOW don't exist on Windows, where a pipe can't be made
 *  under a file's name in a folder anyway. */
export async function openRegular(path, flags = FS.O_RDONLY) {
  const fh = await open(path, flags | (FS.O_NONBLOCK ?? 0) | (FS.O_NOFOLLOW ?? 0));
  try {
    if (!(await fh.stat()).isFile()) throw Object.assign(new Error("not a regular file"), { code: "ENOTFILE" });
    return fh;
  } catch (e) {
    await fh.close();
    throw e;
  }
}

/** An error from opening a log's place, in plain words when something other than a file is there (a link, a pipe, a folder). */
const placeError = (name, e) =>
  ["ENOTFILE", "ELOOP", "ENXIO", "EISDIR"].includes(e?.code) ? Object.assign(new Error(`${name} is not a regular file`), { code: "ENOTFILE" }) : e;

/** Appends text to a file that is a regular file or doesn't exist yet: opened without blocking or following a link,
 *  and the open handle checked before writing (the build 4 re-check: appendFile by path could open a pipe swapped in
 *  after ends() had looked). */
export async function appendRegular(path, text) {
  const fh = await open(path, FS.O_WRONLY | FS.O_APPEND | FS.O_CREAT | (FS.O_NONBLOCK ?? 0) | (FS.O_NOFOLLOW ?? 0), 0o600);
  try {
    if (!(await fh.stat()).isFile()) throw Object.assign(new Error("not a regular file"), { code: "ENOTFILE" });
    await fh.appendFile(text, "utf8");
  } finally {
    await fh.close();
  }
}

/** Reads a whole file as UTF-8, only if it's a regular file (openRegular). */
export async function readRegular(path) {
  const fh = await openRegular(path);
  try {
    return await fh.readFile("utf8");
  } finally {
    await fh.close();
  }
}

/** Checks a decision log's text. Returns { lines, broken: [line numbers] }; an empty file is whole. */
export function checkChain(text) {
  const lines = text.split("\n");
  if (lines.at(-1) === "") lines.pop();
  const broken = [];
  let prev = GENESIS;
  lines.forEach((l, i) => {
    let e = null;
    try { e = JSON.parse(l); } catch {}
    if (!e || typeof e !== "object" || Array.isArray(e) || e.prev !== prev) broken.push(i + 1);
    prev = sha256(l);
  });
  return { lines, broken };
}

/** How many of a log's lines carry a chain prev (64 hex: were written by a chaining gate). A log is from before the
 *  chain only if none does (0.8.1: a chained log whose first line lost its prev is no longer taken for one; 0.8.3, O2:
 *  a prev of null no longer counts). */
export function chainedLines(text) {
  let n = 0;
  for (const l of text.split("\n")) {
    let e = null;
    try { e = JSON.parse(l); } catch {}
    if (e && typeof e === "object" && !Array.isArray(e) && isChainPrev(e.prev)) n++;
  }
  return n;
}

export class GateState {
  constructor(dir) {
    if (!dir) throw new Error("The gate needs a state folder (GATE_STATE_DIR).");
    this.dir = dir;
  }

  async init() {
    await mkdir(this.dir, { recursive: true, mode: 0o700 }); // a new folder is for this account only; one that is there keeps its mode
  }

  path(name) {
    if (!SAFE.test(name)) throw new Error(`Unsafe state file name: ${String(name).slice(0, 80)}`);
    return join(this.dir, name);
  }

  /**
   * Creates the file only if it doesn't exist. Returns true if this call created it. The content is written to a
   * temporary file first and then linked into place, so the name never appears empty, even after a crash.
   */
  async createOnce(name, record) {
    const final = this.path(name);
    const tmp = this.path(`tmp-${randomBytes(8).toString("hex")}`);
    try {
      await writeFile(tmp, JSON.stringify(record)); // inside the try: a write cut short (a full disk) leaves no file behind
      await link(tmp, final);
      return true;
    } catch (e) {
      // A link can take effect and still come back as an error (a network folder that loses the answer): the temporary
      // file then has its second name, and the record stands.
      if ((await stat(tmp).catch(() => null))?.nlink === 2) return true;
      if (e?.code === "EEXIST") return false;
      throw e;
    } finally {
      await unlink(tmp).catch(() => {});
    }
  }

  /**
   * The newest time any gate on this folder has seen, this one (ms) included: the later of the two is kept and returned.
   * An approval's end is judged by it, so a clock that is set back opens nothing that a gate here has seen end. Each
   * time is kept as a file's name (clock-<milliseconds>), made once and never written over: a computer that goes off in
   * the middle leaves nothing half-written to read, and of two gates at the same moment neither puts an older time
   * over a newer one. A folder that can't be listed or written throws: then no approval counts.
   */
  async newestTime(ms) {
    if (!Number.isFinite(ms) || ms < 0) throw Object.assign(new Error("the clock gave no time"), { code: "EBADCLOCK" });
    const seen = (await this.list("clock-")).map((n) => CLOCK_NAME.exec(n)).filter(Boolean).map((m) => Number(m[1]));
    const at = seen.length ? Math.max(...seen) : -Infinity;
    if (at >= ms) return at;
    const now = Math.trunc(ms);
    await this.createOnce(clockName(now), {});
    // The older names go, the newest two of those seen stay: whoever lists the folder meanwhile still finds a newest one.
    for (const old of seen.sort((a, b) => b - a).slice(2)) await this.remove(clockName(old)).catch(() => {});
    return now;
  }

  async read(name) {
    try {
      return JSON.parse(await readFile(this.path(name), "utf8"));
    } catch (e) {
      if (e?.code === "ENOENT") return null;
      throw e;
    }
  }

  async exists(name) {
    return (await this.read(name)) !== null;
  }

  async remove(name) {
    try {
      await unlink(this.path(name));
      return true;
    } catch (e) {
      if (e?.code === "ENOENT") return false;
      throw e;
    }
  }

  /** Names starting with prefix. Only a missing folder counts as empty; any other error throws, so callers fail closed. */
  async list(prefix) {
    let names;
    try {
      names = await readdir(this.dir);
    } catch (e) {
      if (e?.code === "ENOENT") return [];
      throw e;
    }
    return names.filter((n) => n.startsWith(prefix));
  }

  async writeAtomic(name, record) {
    const tmp = this.path(`${name}.${randomBytes(4).toString("hex")}.tmp`);
    await writeFile(tmp, JSON.stringify(record));
    await rename(tmp, this.path(name));
  }

  /**
   * Runs fn while holding the lock `name` (for read-modify-write such as budgets). The lock is a series of generations,
   * `lk-<name>-<generation>` (12 digits), each created once (the link fails if the name exists), so one caller wins
   * each generation. Letting go writes `<generation>-done`, and breaking a stale holder writes `<generation>-broken`:
   * each acts on a name only that generation has, so neither can take another holder's lock. (Up to 0.8.4 the lock was
   * one file, and both were "read it, compare, remove it" on that shared name, so a remove could hit a lock taken in
   * between.) The holder refreshes its file's modified time while fn runs. A lock is stale when that time is more than
   * staleMs old and its holder's process is gone, or more than ten times staleMs old (a frozen holder, or its process
   * id reused, or a holder that let go and couldn't write its mark: letGo). After letting go, the files of the oldest
   * generations are removed, never the newest one's or the few before it (GENS_KEPT). A number can come back after that
   * clean-up, but only below newer generations, so whoever creates one checks for a newer generation and steps back.
   * It steps back too when its own was marked broken, or its file's time got old, before it could start to work.
   */
  async withMutex(name, fn, { timeoutMs = 5000, staleMs = 30_000 } = {}) {
    const base = `lk-${name}-`;
    this.path(`${base}${genName(1)}-broken`); // the longest name it writes must be a safe one, before anything is written
    const token = randomBytes(8).toString("hex");
    const started = Date.now();
    let mine = 0;
    for (let first = true; ; first = false) {
      // The busy answer carries a code and the lock's name, so a caller can tell its own lock's answer from any other
      // error without reading the message.
      if (!first && Date.now() - started > timeoutMs) throw Object.assign(new Error(`The gate's ${name} record is busy; try again.`), { code: "EGATEBUSY", lock: name });
      const top = await this.lockTop(base);
      if (top.free) {
        if (top.gen >= GEN_LAST) throw Object.assign(new Error(`The gate's ${name} lock has no generation number left (a file named ${base}${genName(top.gen)} sits in the gate's state folder): the owner can remove that lock's ${base} files while no gate runs.`), { code: "EGATELOCKSPENT", lock: name });
        const next = top.gen + 1;
        const file = base + genName(next);
        if (await this.createOnce(file, { token, pid: process.pid, at: Date.now() })) {
          // The file's time is when its record was written. On a slow disk, or after the computer slept, that can be long
          // ago, and the next caller would judge the lock stale just as this one starts to work. So the time is set
          // again, then comes the look, and if the two together took half the time that makes a live holder stale, this
          // caller steps back and tries again.
          const at = Date.now();
          const fresh = await this.touch(file, new Date(at)).then(() => true, () => false);
          const newest = await this.lockTop(base).catch((e) => e);
          if (fresh && newest.gen === next && !newest.free && Date.now() - at < staleMs * 5) {
            mine = next;
            break;
          }
          // A number reused after the clean-up, below a newer generation, or one that was marked broken meanwhile: never
          // this caller's lock. Or the folder can't be listed. It lets go of it each time, or the next caller would wait
          // ten stale times for this live process.
          await this.letGo(file, token);
          if (newest instanceof Error) throw newest;
        }
        await new Promise((r) => setTimeout(r, 25)); // another caller took it, or it stepped back: a pause, then look again
        continue;
      }
      // The newest generation is held. Its file can be missing only if a newer generation's clean-up removed it (then
      // marking it broken changes nothing) or if someone with write access to the gate's state folder (the owner)
      // removed it: then it counts as stale, and if its holder is still at work a second caller gets in.
      // Anything there but a plain file (a link, a folder) was never written by withMutex: stale too, its own time
      // read by lstat, never a target's. Any other error reading it counts as fresh, so the caller waits.
      const held = base + genName(top.gen);
      const age = await lstat(this.path(held)).then((st) => (st.isFile() ? Date.now() - st.mtimeMs : Infinity), (e) => (e?.code === "ENOENT" ? Infinity : 0));
      // A record that can't be read (another program holds it) says nothing about its holder; one that holds no JSON was
      // left by a crash of the computer.
      const gone = () => this.read(held).then((rec) => !processAlive(rec?.pid), (e) => e instanceof SyntaxError);
      if (age > staleMs * 10 || (age > staleMs && (await gone()))) {
        await this.createOnce(`${held}-broken`, { by: token, at: Date.now(), age_ms: Number.isFinite(age) ? Math.round(age) : null });
        continue;
      }
      await new Promise((r) => setTimeout(r, 25));
    }
    const held = base + genName(mine);
    let refreshed = Promise.resolve(); // the refreshes so far, one after another
    const refresh = setInterval(() => {
      refreshed = refreshed.then(() => this.touch(held, new Date())).catch(() => {});
    }, Math.max(5, Math.floor(staleMs / 4)));
    refresh.unref?.();
    try {
      return await fn();
    } finally {
      clearInterval(refresh);
      await refreshed; // one still on its way would make the lock look held again after letGo
      await this.letGo(held, token);
      await this.sweepLock(base, mine - GENS_KEPT).catch(() => {});
    }
  }

  /** Sets a state file's modified time. */
  async touch(name, time) {
    await utimes(this.path(name), time, time);
  }

  /**
   * Lets go of a held generation (its file's name) by writing its "-done" mark. If that can't be written (a full disk,
   * a file another program holds for a moment), the holder's file gets the oldest modified time instead, so the next
   * caller breaks it at once: this process lives on, so the lock would otherwise look held for ten stale times. If
   * neither works it is tried a few times more. The file itself is never removed: its number would be free again while
   * another caller, which had just found it missing, marks that number broken, and then two callers could hold the lock.
   */
  async letGo(held, token) {
    const done = (p) => p.then(() => true, () => false);
    for (let i = 0; i < 5; i++) {
      if (i) await new Promise((r) => setTimeout(r, 50));
      if (await done(this.createOnce(`${held}-done`, { token, at: Date.now() }))) return;
      if (await done(this.touch(held, new Date(0)))) return;
    }
  }

  /** A lock's files: its own reading of the folder, apart from list(), the records' reader. */
  async lockFiles(base) {
    let names;
    try {
      names = await readdir(this.dir);
    } catch (e) {
      if (e?.code === "ENOENT") return [];
      throw e;
    }
    return names.filter((n) => n.startsWith(base));
  }

  /** A lock's newest generation: { gen, free }, free when there is none yet, or it was let go or broken. */
  async lockTop(base) {
    let gen = 0;
    const marked = new Set();
    for (const n of await this.lockFiles(base)) {
      const m = GEN_PART.exec(n.slice(base.length));
      if (!m) continue;
      const g = Number(m[1]);
      if (g > gen) gen = g;
      if (m[2]) marked.add(g);
    }
    return { gen, free: gen === 0 || marked.has(gen) };
  }

  /** Removes the files of a lock's generations older than `keep`. */
  async sweepLock(base, keep) {
    for (const n of await this.lockFiles(base)) {
      const m = GEN_PART.exec(n.slice(base.length));
      if (m && Number(m[1]) < keep) await this.remove(n).catch(() => {});
    }
  }

  /**
   * The first and last lines of a file (without newlines), and whether it ends with a newline; null if it's missing
   * or empty. Reads only the head and the tail, so it stays fast as the log grows. Lines are the file's UTF-8 text,
   * as checkChain and the audit tools read them; a cut through a character can only fall before the first newline
   * of the tail read, which is dropped.
   */
  async ends(name) {
    let fh;
    // A named pipe in the log's place would block the open: only a regular file is read (openRegular).
    try {
      fh = await openRegular(this.path(name));
    } catch (e) {
      if (e?.code === "ENOENT") return null;
      throw placeError(name, e);
    }
    try {
      const { size } = await fh.stat();
      if (!size) return null;
      const readAt = async (pos, len) => { const b = Buffer.alloc(len); await fh.read(b, 0, len, pos); return b; };
      const endsWithNewline = (await readAt(size - 1, 1))[0] === 0x0a;
      let first;
      for (let want = Math.min(size, 65536); ; want = Math.min(size, want * 4)) {
        const text = (await readAt(0, want)).toString("utf8");
        const cut = text.indexOf("\n");
        if (cut >= 0 || want === size) { first = cut >= 0 ? text.slice(0, cut) : text; break; }
      }
      let last;
      for (let want = Math.min(size, 65536); ; want = Math.min(size, want * 4)) {
        let text = (await readAt(size - want, want)).toString("utf8");
        if (endsWithNewline) text = text.slice(0, -1);
        const cut = text.lastIndexOf("\n");
        if (cut >= 0 || want === size) { last = text.slice(cut + 1); break; }
      }
      return { first, last, endsWithNewline };
    } finally {
      await fh.close();
    }
  }

  /**
   * One line per decision, for the records. Never holds secrets: actions, targets, hashes, ids and reasons only.
   * Each line carries prev, the sha256 of the line before it (the first line: GENESIS), so a removed, changed or
   * added line breaks the chain and decision_log names where. Appends wait on a mutex, so two gate processes
   * sharing the folder can't both chain to the same line.
   * - A log from before the chain (NO line in it has a prev) is kept aside whole under a new name made with
   *   link(), which never replaces a file, and a new chain starts. Nothing else is ever moved or rewritten.
   *   A chained log whose first line lost its prev is chained onto as it is (0.8.1); the whole log is read only when
   *   neither its first nor its last line carries a chain prev.
   * - A chained log whose last line is cut or garbled (a crash mid-write, an outside edit) is chained onto as it
   *   is: a newline is added first if the file lacks one, and the new line's prev is that last line's sha256, so
   *   the bad line stays in the log and checkChain names it.
   * If the mutex can't be had (5 s, or the caller's own timeoutMs), log() throws. A caller that has changed something
   * already (an approval's use spent, a receipt used, a lock taken or released, money reserved) waits longer and says in
   * its answer when the line couldn't be written. Where nothing has changed, a refusal goes on and says that its line is
   * missing, and an answer that would allow (an open action, a question) fails: without its line, nothing is allowed.
   */
  async log(entry, { timeoutMs } = {}) {
    await this.withMutex("decisions", async () => {
      let ends = await this.ends("decisions.jsonl");
      if (ends) {
        let first = null;
        try { first = JSON.parse(ends.first); } catch {}
        const firstIsEntry = first && typeof first === "object" && !Array.isArray(first);
        // Kept aside only when NO line has a prev (a true pre-chain log), whatever its first line looks like: a garbled
        // or non-object first line doesn't keep a pre-chain log in place (0.8.1, build 4's review). A chained log whose
        // first line lost its prev is chained onto as it is, and checkChain names it (the team's GL3: no silent reset).
        // A first or last line that carries a chain prev already shows a chained log, so the whole file is read only
        // when neither does (since 0.8.3: a chained log with a damaged first line was read whole on every decision; its
        // last line, written by the gate, shows it's chained). A log stripped of every prev is still read and kept aside.
        if (mayBePreChain(ends.first, ends.last)) {
          const whole = await readRegular(this.path("decisions.jsonl")); // the file ends() checked, read the same way (N3)
          if (chainedLines(whole) === 0) {
            await this.keepAside("decisions.jsonl");
            ends = null;
          }
        }
        // A chained log with no start record (begun under 0.8.0, or its first line damaged) gets one now, once, so a
        // later restart shows (build 4's review: build 3 recorded one only for an intact GENESIS head).
        if (ends && !(await this.list("genesis-")).length) {
          await this.recordStart(firstIsEntry && typeof first.at === "string" ? first.at : null, "backfill");
        }
      }
      if (ends && !ends.endsWithNewline) await appendRegular(this.path("decisions.jsonl"), "\n");
      const at = new Date().toISOString();
      // Every new chain leaves a start record (0.8.1, the team's M1): a second start, after the log was deleted,
      // emptied or set aside, is an alarm in decision_log. The records are added, never replaced.
      if (!ends) await this.recordStart(at, "start");
      const line = JSON.stringify({ at, ...entry, prev: ends ? sha256(ends.last) : GENESIS });
      await appendRegular(this.path("decisions.jsonl"), line + "\n");
    }, timeoutMs ? { timeoutMs } : undefined);
  }

  /**
   * Throws if the decision log can't take a line, as far as can be known beforehand: something other than a file in its
   * place, or no access to it. A missing log is fine. Nothing is written. A call that changes the gate's state asks this
   * first, so it can refuse with nothing changed.
   */
  async logReady() {
    const name = "decisions.jsonl";
    let fh;
    try {
      fh = await openRegular(this.path(name), FS.O_RDWR | FS.O_APPEND);
    } catch (e) {
      if (e?.code === "ENOENT") return;
      throw placeError(name, e);
    }
    await fh.close();
  }

  /** A chain-start record: genesis-<time>-<random>, never replacing another (createOnce links, it never overwrites). */
  async recordStart(at, kind) {
    for (;;) {
      const name = `genesis-${new Date().toISOString().replace(/[:.]/g, "-")}-${randomBytes(4).toString("hex")}`;
      if (await this.createOnce(name, { chain_started_at: at, kind })) return;
    }
  }

  /** A name for a kept-aside log: decisions-unchained-<time>-<random>.jsonl. */
  keptName() {
    return `decisions-unchained-${new Date().toISOString().replace(/[:.]/g, "-")}-${randomBytes(4).toString("hex")}.jsonl`;
  }

  /** Gives a file a new, unused name: link() fails rather than replace an existing file, and then another name is tried. */
  async keepAside(name) {
    for (;;) {
      const to = this.path(this.keptName());
      try {
        await link(this.path(name), to);
      } catch (e) {
        if (e?.code === "EEXIST") continue;
        throw e;
      }
      await unlink(this.path(name));
      return;
    }
  }

  /** The decision log as text ("" if there's none yet), the logs moved aside from before the chain, how many of
   *  their lines are chained, the kept-log entries that can't be read, the chain-start records, the uses of approvals
   *  spent at this gate, and whether the live log itself could be read. Never throws on a strange entry: it reports it
   *  (0.8.1). */
  async readLog() {
    let text = "", liveProblem = null;
    try {
      text = await readRegular(this.path("decisions.jsonl"));
    } catch (e) {
      if (e?.code !== "ENOENT") liveProblem = String(e?.code ?? "unreadable");
    }
    const unchained = [];
    const chainedIn = {};
    let unreadable = 0;
    for (const name of (await this.list("decisions-unchained-")).sort()) {
      try {
        const t = await readRegular(this.path(name));
        unchained.push({ name, sha256: sha256(t), lines: checkChain(t).lines.length });
        chainedIn[name] = chainedLines(t);
      } catch {
        unreadable++;
      }
    }
    const startNames = await this.list("genesis-");
    // The times the start records give: a live first line whose time matches none was written by hand.
    const startTimes = [];
    let startsUnreadable = 0;
    for (const name of startNames) {
      try {
        const r = JSON.parse(await readRegular(this.path(name)));
        // The gate's own record: an object whose chain_started_at is a time, or null for a backfill from a damaged line.
        if (!r || typeof r !== "object" || Array.isArray(r) || !(typeof r.chain_started_at === "string" || r.chain_started_at === null)) throw new Error("not a start record");
        startTimes.push(r.chain_started_at);
      } catch {
        startsUnreadable++;
      }
    }
    // The uses of approvals spent here (use-<nonce>-<number>, written before the decision's line): decision_log compares
    // them with the log's lines. A record counts by its name, as it does when a use is spent; what it says is for the
    // answer only, its time read as a time (Date.parse passes over words in brackets). at: null where it can't be read.
    const uses = [];
    let usesUnreadable = 0;
    for (const name of await this.list("use-")) {
      const m = /^use-([0-9a-f]+)-(\d+)$/.exec(name);
      const u = { nonce: m?.[1] ?? null, use: m ? Number(m[2]) : null, at: null };
      try {
        const r = JSON.parse(await readRegular(this.path(name)));
        if (!m) throw new Error("not a use record's name");
        Object.assign(u, { at: new Date(Date.parse(r.at)).toISOString(), member: String(r.member), action: String(r.action), target: String(r.target) });
      } catch {
        usesUnreadable++;
      }
      uses.push(u);
    }
    return { text, unchained, chainedIn, unreadable, starts: startNames.length, startTimes, startsUnreadable, uses, usesUnreadable, liveProblem };
  }
}
