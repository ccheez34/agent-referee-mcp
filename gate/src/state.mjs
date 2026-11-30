// The gate's own state: used approval nonces, accepted receipts, revocations seen, locks, spends and a decision log.
// Every record that must happen once is a file linked into place from a temporary file (the link fails if the name
// exists), so two gate processes sharing the folder can't both win. The folder must be out of reach of the sessions the gate binds (DESIGN §3B, §3D):
// a session that can delete files here can undo its own used-nonce records.
import { mkdir, readFile, readdir, unlink, writeFile, appendFile, rename, link, stat, open } from "node:fs/promises";
import { join } from "node:path";
import { randomBytes, createHash } from "node:crypto";

const SAFE = /^[A-Za-z0-9._-]{1,200}$/;
/** The decision log's chain rule is the timelines' (timeline.mjs): each line's prev is the sha256 of the line before. */
export const GENESIS = "0".repeat(64);
const sha256 = (s) => createHash("sha256").update(s).digest("hex");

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

export class GateState {
  constructor(dir) {
    if (!dir) throw new Error("The gate needs a state folder (GATE_STATE_DIR).");
    this.dir = dir;
  }

  async init() {
    await mkdir(this.dir, { recursive: true });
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
    await writeFile(tmp, JSON.stringify(record));
    try {
      await link(tmp, final);
      return true;
    } catch (e) {
      if (e?.code === "EEXIST") return false;
      throw e;
    } finally {
      await unlink(tmp).catch(() => {});
    }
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

  /** Runs fn while holding a short-lived mutex file (for read-modify-write such as budgets). */
  async withMutex(name, fn, { timeoutMs = 5000, staleMs = 30_000 } = {}) {
    const lock = `mutex-${name}`;
    const token = randomBytes(8).toString("hex");
    const started = Date.now();
    for (;;) {
      if (await this.createOnce(lock, { token, at: Date.now() })) break;
      // A crashed holder: judged by the file's own modified time; broken only if it's still the same holder.
      const seen = await this.read(lock).catch(() => null);
      const age = await stat(this.path(lock)).then((s) => Date.now() - s.mtimeMs).catch(() => 0);
      if (age > staleMs) {
        const again = await this.read(lock).catch(() => null);
        if (JSON.stringify(again) === JSON.stringify(seen)) await this.remove(lock);
      }
      if (Date.now() - started > timeoutMs) throw new Error(`The gate's ${name} record is busy; try again.`);
      await new Promise((r) => setTimeout(r, 25));
    }
    try {
      return await fn();
    } finally {
      const mine = await this.read(lock).catch(() => null);
      if (mine?.token === token) await this.remove(lock);
    }
  }

  /** The last line of a file (without its newline), or null if the file is missing or empty. Reads only the tail. */
  async lastLine(name) {
    let fh;
    try { fh = await open(this.path(name), "r"); } catch (e) { if (e?.code === "ENOENT") return null; throw e; }
    try {
      const { size } = await fh.stat();
      if (!size) return null;
      for (let want = Math.min(size, 65536); ; want = Math.min(size, want * 4)) {
        const buf = Buffer.alloc(want);
        await fh.read(buf, 0, want, size - want);
        const text = buf.toString("utf8").replace(/\n$/, "");
        const cut = text.lastIndexOf("\n");
        if (cut >= 0 || want === size) return text.slice(cut + 1);
      }
    } finally {
      await fh.close();
    }
  }

  /**
   * One line per decision, for the records. Never holds secrets: actions, targets, hashes, ids and reasons only.
   * Each line carries prev, the sha256 of the line before it (the first line: GENESIS), so a removed, changed or
   * added line breaks the chain and decision_log names where. Appends wait on a mutex, so two gate processes
   * sharing the folder can't both chain to the same line. A log from before the chain (a last line with no prev) is
   * moved aside whole, to decisions-unchained-<time>.jsonl, and a new chained log starts.
   */
  async log(entry) {
    await this.withMutex("decisions", async () => {
      let last = await this.lastLine("decisions.jsonl");
      if (last !== null) {
        let e = null;
        try { e = JSON.parse(last); } catch {}
        if (!e || typeof e.prev !== "string") {
          await rename(this.path("decisions.jsonl"), this.path(`decisions-unchained-${new Date().toISOString().replace(/[:.]/g, "-")}.jsonl`));
          last = null;
        }
      }
      const line = JSON.stringify({ at: new Date().toISOString(), ...entry, prev: last === null ? GENESIS : sha256(last) });
      await appendFile(this.path("decisions.jsonl"), line + "\n");
    });
  }

  /** The decision log as text ("" if there's none yet), and the names of any logs moved aside from before the chain. */
  async readLog() {
    const text = await readFile(this.path("decisions.jsonl"), "utf8").catch((e) => { if (e?.code === "ENOENT") return ""; throw e; });
    const unchained = (await this.list("decisions-unchained-")).sort();
    return { text, unchained };
  }
}
