// Local state kept on the user's machine: today's paid spend (for the daily cap) and saved receipts.
// Amounts are whole micro-USDC (1,000,000 = $1) so nothing is lost to floating point.
import { mkdir, readFile, writeFile, readdir, rename, link, open, stat, unlink } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { join } from "node:path";

export const MICRO = 1_000_000;
export const toMicro = (usd) => Math.round(Number(usd) * MICRO);
export const usd = (micro) => `$${(micro / MICRO).toFixed(micro % 10_000 === 0 ? 2 : 3)}`;
const today = (now = new Date()) => now.toISOString().slice(0, 10); // UTC day, like the service's own limits

/** The calendar day (YYYY-MM-DD) in an IANA time zone, e.g. "America/Denver" for a cap counted per Mountain Time day. */
export function dayIn(timeZone) {
  const fmt = new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" });
  return (now = new Date()) => {
    const parts = Object.fromEntries(fmt.formatToParts(now).map((p) => [p.type, p.value]));
    return `${parts.year}-${parts.month}-${parts.day}`;
  };
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** A reservation older than this belongs to a server that was killed mid-call: its payment may have gone through, so it counts as spent. */
export const STALE_RESERVATION_MS = 10 * 60_000;
/** How long after it was made a reservation can still settle (a judge match waits up to 2 hours for the other agent,
 * then is judged). Only reservations younger than this are carried into a new day; older ones stay with their day. */
export const CARRY_RESERVATION_MS = 3 * 60 * 60_000;
/** A lock file older than this was left by a crashed process and is taken over. Every locked step takes milliseconds. */
const STALE_LOCK_MS = 30_000;
const LOCK_WAIT_MS = 15_000;
/** What Windows answers for a moment while another program (often antivirus) has a file open, or while a file is just being
 * removed. A folder that this program may not write to gets the same answers, for good. */
const IN_USE = ["EPERM", "EACCES", "EBUSY"];
/** For how long the lock may answer like that before it counts as a refusal. */
const IN_USE_WAIT_MS = 2_000;
/** Said of a refusal only where it is true: before a call is sent. The record is written again after a paid call. */
const NOT_CHARGED = " Nothing was charged.";

async function writeJsonAtomic(path, data) {
  const tmp = `${path}.${process.pid}.${randomUUID()}.tmp`;
  await writeFile(tmp, JSON.stringify(data, null, 2) + "\n", "utf8");
  // On Windows a rename can briefly fail while another program has the file open: retry a few times.
  for (let i = 0; ; i++) {
    try {
      return await rename(tmp, path);
    } catch (e) {
      if (i >= 9 || !IN_USE.includes(e?.code)) {
        await unlink(tmp).catch(() => {});
        throw e;
      }
      await sleep(25 * (i + 1));
    }
  }
}

/** Lets go of a lock taken at `since`. Where Windows won't remove the file at once, it is tried a few times more: a lock left
 * behind holds up every copy of the server until it is old enough to be taken over. From then on it may be another copy's
 * lock, so it is left alone. */
async function letGo(path, since) {
  for (let i = 1; i <= 10 && Date.now() - since < STALE_LOCK_MS; i++) {
    try {
      return await unlink(path);
    } catch (e) {
      if (!IN_USE.includes(e?.code)) return; // it is gone already
    }
    await sleep(25 * i);
  }
}

class CorruptSpendFile extends Error {}

/**
 * Daily spending cap for paid calls, shared by every copy of this server that uses the same data folder (Claude
 * Desktop, Claude Code and Cursor each start their own). Before paying, a call reserves its price in spend.json; the
 * reservation becomes spend when the call succeeds (the service only settles a payment when a request succeeds) and is
 * released when it definitely failed. Reservations count against the cap, and every change to spend.json happens under
 * a lock file, so parallel calls, in this process or in others, can't overshoot it together.
 */
export class Budget {
  /**
   * @param {{ dir: string, dailyLimitMicro: number, now?: () => Date, name?: string, dayOf?: (d: Date) => string,
   *           dayLabel?: string, limitSetting?: string }} opts
   *   name: the record's file name (spend.json by default; the judge-match cap keeps its own). dayOf: which calendar
   *   day a time belongs to (UTC by default). dayLabel and limitSetting only change the wording of messages.
   */
  constructor({ dir, dailyLimitMicro, now = () => new Date(), name = "spend", dayOf = today, dayLabel = "UTC", limitSetting = "AGENT_REFEREE_DAILY_LIMIT_USD" }) {
    this.path = join(dir, `${name}.json`);
    this.lockPath = join(dir, `${name}.lock`);
    this.dir = dir;
    this.limit = dailyLimitMicro;
    this.now = now;
    this.dayOf = dayOf;
    this.dayLabel = dayLabel;
    this.limitSetting = limitSetting;
    this.queue = Promise.resolve(); // calls in this process take turns before contending for the file lock
  }

  _serial(fn) {
    const run = this.queue.then(fn, fn);
    this.queue = run.catch(() => {});
    return run;
  }

  /** Takes the lock file and returns its handle. Whatever stands in the way, each way round the loop sleeps and counts
   * against the wait, so the caller always gets an answer. */
  async _take(charged) {
    const started = Date.now();
    let inUseSince = null;
    for (;;) {
      try {
        return await open(this.lockPath, "wx");
      } catch (e) {
        if (e?.code === "EEXIST") {
          inUseSince = null;
          const held = await stat(this.lockPath).catch(() => null); // null: it was just released
          if (held && Date.now() - held.mtimeMs > STALE_LOCK_MS) await unlink(this.lockPath).catch(() => {});
        } else {
          inUseSince ??= Date.now();
          if (!IN_USE.includes(e?.code) || Date.now() - inUseSince > IN_USE_WAIT_MS)
            throw new Error(`Couldn't lock ${this.lockPath} (${e?.code ?? e?.message}). Check that this program can write in that folder.${charged}`);
        }
      }
      if (Date.now() - started > LOCK_WAIT_MS) throw new Error(`Couldn't lock ${this.lockPath}: another copy of the server seems stuck.${charged} If no other copy is running, delete that file.`);
      await sleep(10 + Math.random() * 30);
    }
  }

  /** Runs fn(state) under the lock file; if fn returns a state, it is saved. `charged`: what a refusal says about money. */
  async _locked(fn, charged = NOT_CHARGED) {
    await mkdir(this.dir, { recursive: true });
    const handle = await this._take(charged);
    const since = Date.now();
    try {
      try {
        await handle.writeFile(`${process.pid} ${new Date().toISOString()}\n`);
      } finally {
        await handle.close(); // also when the write failed: on Windows a file isn't gone until nobody has it open
      }
      const state = await this._load(charged);
      const out = await fn(state);
      if (out) await writeJsonAtomic(this.path, out);
      return out ?? state;
    } finally {
      await letGo(this.lockPath, since);
    }
  }

  async _load(charged = NOT_CHARGED) {
    const day = this.dayOf(this.now());
    let d;
    try {
      d = JSON.parse(await readFile(this.path, "utf8"));
    } catch (e) {
      if (e?.code === "ENOENT") return { day, spent_micro: 0, paid_calls: 0, pending: {} };
      throw new CorruptSpendFile(
        `The spend record ${this.path} can't be read (${e?.code ?? "not valid JSON"}). To keep the daily cap safe, paid calls are paused.${charged} Check the file, or delete it to start the day's count from zero.`,
      );
    }
    if (!d || typeof d !== "object" || !Number.isInteger(d.spent_micro))
      throw new CorruptSpendFile(`The spend record ${this.path} has an unexpected shape. To keep the daily cap safe, paid calls are paused.${charged} Check the file, or delete it to start the day's count from zero.`);
    // Every copy sharing this record must count the same day: copies that disagree would reset each other's count.
    if (d.zone !== undefined && d.zone !== this.dayLabel)
      throw new CorruptSpendFile(
        `The spend record ${this.path} is counted per ${d.zone} day, but this copy of the server counts per ${this.dayLabel} day. Give every copy that shares this data folder the same setting. If the owner changed it on purpose for every copy, delete that file once nothing is in progress (it holds only today's count). To keep the daily cap safe, paid calls are paused.${charged}`,
      );
    d.pending = d.pending && typeof d.pending === "object" ? d.pending : {};
    d.unconfirmed = d.unconfirmed && typeof d.unconfirmed === "object" ? d.unconfirmed : {};
    // A new day starts from zero, except what's still in flight: a reservation made yesterday that hasn't settled
    // (a judge match can wait hours for the other agent) and a stale one that may still have been paid count in the
    // new day until they're resolved, so a payment that settles after midnight can't push the new day over its cap.
    if (d.day !== day) {
      const nowMs0 = this.now().getTime();
      const young = (at) => nowMs0 - Date.parse(at) <= CARRY_RESERVATION_MS; // false for a missing or bad time
      const pending = Object.fromEntries(Object.entries(d.pending).filter(([, p]) => Number.isInteger(p?.micro) && young(p.at)));
      // An unconfirmed entry is { micro, at } (older records held only the amount: those aren't carried).
      const unconfirmed = Object.fromEntries(Object.entries(d.unconfirmed).filter(([, u]) => Number.isInteger(u?.micro) && young(u.at)));
      const carried = Object.values(unconfirmed).reduce((n, u) => n + u.micro, 0);
      d = { day, spent_micro: carried, paid_calls: 0, pending, unconfirmed };
    }
    d.zone = this.dayLabel;
    // A reservation from a server that was killed mid-call may have been paid: count it as spent, to be safe,
    // and remember it, so a late answer for it neither counts it twice nor loses it.
    const nowMs = this.now().getTime();
    for (const [id, p] of Object.entries(d.pending)) {
      if (!Number.isInteger(p?.micro) || !(nowMs - Date.parse(p.at) <= STALE_RESERVATION_MS)) {
        if (Number.isInteger(p?.micro)) {
          d.spent_micro += p.micro;
          d.paid_calls = (d.paid_calls ?? 0) + 1;
          d.unconfirmed[id] = { micro: p.micro, at: p.at };
        }
        delete d.pending[id];
      }
    }
    if (!Object.keys(d.unconfirmed).length) delete d.unconfirmed;
    return d;
  }

  static pendingMicro(d) {
    return Object.values(d.pending ?? {}).reduce((n, p) => n + (p?.micro ?? 0), 0);
  }

  /** Today's totals: { day, spent_micro, paid_calls, limit_micro, reserved_micro, left_micro }. */
  status() {
    return this._serial(async () => {
      const d = await this._locked(async () => undefined); // read only
      const reserved = Budget.pendingMicro(d);
      return { day: d.day, spent_micro: d.spent_micro, paid_calls: d.paid_calls ?? 0, limit_micro: this.limit, reserved_micro: reserved, left_micro: Math.max(0, this.limit - d.spent_micro - reserved) };
    });
  }

  /** Reserve `priceMicro` or throw an Error explaining the cap. Returns { commit(), release() }, each safe to call once. */
  reserve(priceMicro) {
    return this._serial(async () => {
      if (this.limit <= 0) throw new Error(`Paid calls are turned off (${this.limitSetting} is 0).`);
      const id = randomUUID();
      await this._locked(async (d) => {
        const reserved = Budget.pendingMicro(d);
        if (d.spent_micro + reserved + priceMicro > this.limit)
          throw new Error(
            `Daily spending cap reached: ${usd(d.spent_micro)} spent today (${this.dayLabel})${reserved ? ` and ${usd(reserved)} in progress` : ""}, cap ${usd(this.limit)}, this call costs ${usd(priceMicro)}. The owner can raise ${this.limitSetting} in the MCP server's settings. Nothing was charged.`,
          );
        d.pending[id] = { micro: priceMicro, at: this.now().toISOString(), pid: process.pid };
        return d;
      });
      let done = false;
      const finish = (charged) => {
        if (done) return Promise.resolve();
        done = true;
        return this._serial(() =>
          this._locked(async (d) => {
            const countedStale = d.unconfirmed && id in d.unconfirmed;
            delete d.pending[id];
            if (countedStale) {
              // It went stale and already counts as spent. Confirmed: keep it. Definitely failed: give it back.
              delete d.unconfirmed[id];
              if (!charged) {
                d.spent_micro = Math.max(0, d.spent_micro - priceMicro);
                d.paid_calls = Math.max(0, (d.paid_calls ?? 1) - 1);
              }
            } else if (charged) {
              // Normal case, or a reservation from before midnight finishing after: count it (on the safe side).
              d.spent_micro += priceMicro;
              d.paid_calls = (d.paid_calls ?? 0) + 1;
            }
            if (d.unconfirmed && !Object.keys(d.unconfirmed).length) delete d.unconfirmed;
            return d;
          }, ""), // a call was sent: what it cost isn't for this record to say
        );
      };
      return { commit: () => finish(true), release: () => finish(false) };
    });
  }
}

const SAFE_ID = /^[A-Za-z0-9_-]{1,64}$/;

/** Saved receipts: the service keeps no copy of a review, so the receipt on disk may be the only record. */
export class ReceiptStore {
  constructor({ dir, enabled = true, folder = "receipts" }) {
    this.dir = join(dir, folder);
    this.enabled = enabled;
  }

  /** Saves { kind, id, ... } as <kind>-<id>.json. Returns the file path, or null when saving is off. */
  async save(kind, id, record) {
    if (!this.enabled) return null;
    if (!SAFE_ID.test(String(id))) throw new Error(`Refusing to save a receipt with an unexpected id: ${String(id).slice(0, 80)}`);
    await mkdir(this.dir, { recursive: true });
    const path = join(this.dir, `${kind}-${id}.json`);
    await writeJsonAtomic(path, { kind, id, saved_at: new Date().toISOString(), ...record });
    return path;
  }

  /** Newest first: [{ file, kind, id, saved_at, summary }]. */
  async list(limit = 20) {
    let names;
    try {
      names = (await readdir(this.dir)).filter((n) => n.endsWith(".json") && !n.startsWith("turn-")); // a turn repeats what its judgement's own record says
    } catch {
      return [];
    }
    const items = [];
    for (const name of names) {
      try {
        const r = JSON.parse(await readFile(join(this.dir, name), "utf8"));
        items.push({ file: join(this.dir, name), kind: r.kind, id: r.id, saved_at: r.saved_at, summary: r.summary ?? null });
      } catch {}
    }
    items.sort((a, b) => String(b.saved_at).localeCompare(String(a.saved_at)));
    return items.slice(0, limit);
  }

  /**
   * Makes the record only if there is none with that name yet: true when this call made it, false when it was there. It
   * is written whole under another name and then linked into place, so two callers, in one server or in two on the same
   * folder, can't both make it, and a write cut short leaves nothing under its name.
   */
  async create(kind, id, record) {
    if (!this.enabled || !SAFE_ID.test(String(id))) throw new Error("This record can't be made: saving is off, or its name isn't a plain one.");
    await mkdir(this.dir, { recursive: true });
    const path = join(this.dir, `${kind}-${id}.json`);
    const tmp = `${path}.${process.pid}.${randomUUID()}.tmp`;
    try {
      await writeFile(tmp, `${JSON.stringify({ kind, id, saved_at: new Date().toISOString(), ...record }, null, 2)}\n`, "utf8");
      await link(tmp, path);
      return true;
    } catch (e) {
      if (e?.code === "EEXIST") return false;
      throw e;
    } finally {
      await unlink(tmp).catch(() => {});
    }
  }

  /** One record by its kind and id; null only when there is none. One that can't be read throws, so nobody takes it for missing. */
  async read(kind, id) {
    if (!SAFE_ID.test(String(id))) throw new Error("Not a record's name.");
    let text;
    try {
      text = await readFile(join(this.dir, `${kind}-${id}.json`), "utf8");
    } catch (e) {
      if (e?.code === "ENOENT") return null;
      throw e;
    }
    const record = JSON.parse(text);
    if (!record || typeof record !== "object") throw new Error("it holds no record");
    return record;
  }

  /** The full saved record for an id (any kind), or null. */
  async get(id) {
    if (!SAFE_ID.test(String(id))) return null;
    for (const kind of ["review", "advice", "judgement", "match", "pending", "proof", "approval"]) {
      try {
        return JSON.parse(await readFile(join(this.dir, `${kind}-${id}.json`), "utf8"));
      } catch {}
    }
    return null;
  }
}
