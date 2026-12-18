// The spend cap's ledger: one folder for every gate on the owner's PC, named in the signed policy
// (model_proxy.ledger_dir) and held to the same custody check as a key. Every gate takes the same lock there
// (GateState.withMutex, made for several processes at once), so a hold taken at one gate counts at every other.
// The day is UTC, and a call belongs to the day its hold was taken. Money is in micro-dollars (whole numbers), as
// spendcap.mjs's hold and settle give it.
// What the folder holds:
// - day-<date>.json: each member's spent and open holds that day, written whole under another name and moved into place;
// - calls-<date>.jsonl: the calls' log, one line per hold, settle, release, alarm or recount, each line chained to the one
//   before it as the decision log is (prev: the sha256 of the line before; the first line: GENESIS). It never holds a
//   prompt or a reply: the ledger is never given either;
// - kill-switch: while anything is there under that name, no member's call is held, at any gate;
// - door-closed-<member>: written when a call costs more than its hold; that member's calls stop until the owner removes
//   it. The gate writes it and never removes it.
// Fail closed: a record, a log or a switch that can't be read, a log that can't be written, or a lock that can't be had
// refuses the hold, before anything is sent. A settle never loses a cost: the record is written first, and a line that
// can't follow it is reported (log_problem).
import { lstat } from "node:fs/promises";
import { createHash, randomBytes } from "node:crypto";
import { GateState, appendRegular, readRegular, checkChain, GENESIS } from "./state.mjs";

export const DAY_FORMAT = "spend-day-v1";
/** How long a hold counts as a call in flight: the gate waits 10 minutes at most for the provider, plus a minute. */
export const IN_FLIGHT_MS = 11 * 60_000;
export const KILL_SWITCH = "kill-switch";
const MEMBER = /^[A-Za-z0-9][A-Za-z0-9._-]{0,39}$/;
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const HOLD_ID = /^[0-9a-f]{16}$/;
const OUTCOMES = ["settled", "kept", "released"];
const TOKEN_KINDS = ["input_tokens", "output_tokens", "cache_creation_input_tokens", "cache_read_input_tokens", "web_search_requests"];
const sha256 = (t) => createHash("sha256").update(t).digest("hex");
const isMicro = (n) => Number.isSafeInteger(n) && n >= 0;
const isCount = (n) => Number.isSafeInteger(n) && n >= 0;
export const dayOf = (ms) => new Date(ms).toISOString().slice(0, 10);
export const recordName = (day) => `day-${day}.json`;
export const logName = (day) => `calls-${day}.jsonl`;
export const doorName = (member) => `door-closed-${member}`;
/** What a member holds open, in micro-dollars. */
export const heldMicro = (entry) => Object.values(entry?.holds ?? {}).reduce((s, h) => s + h.micro, 0);

/** A refusal: nothing was held, so nothing may be sent. `refused` is the plain answer for the caller. */
const no = (refused, code) => ({ ok: false, refused, code });

/** Checks a day's record whole; a problem throws, and the caller refuses (fail closed). */
export function checkRecord(rec, day) {
  const bad = (what) => {
    throw new Error(`the ledger's record for ${day} ${what}`);
  };
  if (!rec || typeof rec !== "object" || Array.isArray(rec)) bad("isn't an object");
  if (rec.format !== DAY_FORMAT) bad(`has the format "${String(rec.format).slice(0, 40)}", not ${DAY_FORMAT}`);
  if (rec.day !== day) bad("names another day");
  if (!rec.members || typeof rec.members !== "object" || Array.isArray(rec.members)) bad("has no members' table");
  for (const [m, e] of Object.entries(rec.members)) {
    if (!MEMBER.test(m)) bad(`names a member "${m.slice(0, 40)}" that can't be one`);
    if (!e || typeof e !== "object" || Array.isArray(e) || !isMicro(e.spent_micro)) bad(`has no spent amount for ${m}`);
    if (!e.holds || typeof e.holds !== "object" || Array.isArray(e.holds)) bad(`has no holds' table for ${m}`);
    for (const [id, h] of Object.entries(e.holds)) {
      const ok = HOLD_ID.test(id) && h && typeof h === "object" && !Array.isArray(h) && isMicro(h.micro) && h.micro > 0
        && typeof h.at === "string" && Number.isFinite(Date.parse(h.at)) && typeof h.search === "boolean";
      if (!ok) bad(`has a hold for ${m} that isn't one`);
    }
  }
  return rec;
}

/**
 * A day's record counted again from its calls' log, when the record itself is gone (a missing record is not a new day):
 * only from a whole chain. Returns null when the log has no lines (then it is a new day). Throws when the chain is
 * broken, or when the lines don't add up to a record that checks.
 */
export function recount(text, day) {
  const { lines, broken } = checkChain(text);
  if (!lines.length) return null;
  if (broken.length) throw new Error(`the calls' log for ${day} is broken at line ${broken[0]}, so its record can't be counted again`);
  const rec = { format: DAY_FORMAT, day, members: {} };
  for (const l of lines) {
    const e = JSON.parse(l);
    if (!["hold", "settled", "kept", "released"].includes(e.ev)) continue; // alarms and recounts change no amount
    if (!MEMBER.test(String(e.member))) throw new Error(`the calls' log for ${day} has a ${e.ev} line with no member`);
    const m = (rec.members[e.member] ??= { spent_micro: 0, holds: {} });
    if (e.ev === "hold") m.holds[e.hold_id] = { micro: e.hold_micro, at: e.at, search: e.search, gate: e.gate, model: e.model };
    else {
      if (e.ev !== "released") m.spent_micro += e.spent_micro;
      delete m.holds[e.hold_id];
    }
  }
  return checkRecord(rec, day);
}

export class SpendLedger {
  /** dir: the ledger's folder (it must exist: a gate that can't open it offers neither door). now: the clock, in ms. */
  constructor(dir, { now = () => Date.now(), lockTimeoutMs = 5000, staleMs = 30_000 } = {}) {
    this.state = new GateState(dir);
    this.now = now;
    this.lockOptions = { timeoutMs: lockTimeoutMs, staleMs };
  }

  /** Whether anything is there under the name (a switch or a closed door). Anything but "missing" that can't be read throws. */
  async present(name) {
    try {
      await lstat(this.state.path(name));
      return true;
    } catch (e) {
      if (e?.code === "ENOENT") return false;
      throw new Error(`the ledger can't tell whether ${name} is there (${e?.code ?? "error"})`);
    }
  }

  /** A day's record, checked whole; null when there is none. */
  async readRecord(day) {
    let text;
    try {
      text = await readRegular(this.state.path(recordName(day)));
    } catch (e) {
      if (e?.code === "ENOENT") return null;
      throw new Error(`the ledger's record for ${day} can't be read (${e?.code ?? "error"})`);
    }
    let rec;
    try {
      rec = JSON.parse(text);
    } catch {
      throw new Error(`the ledger's record for ${day} isn't JSON`);
    }
    return checkRecord(rec, day);
  }

  /** A day's calls' log as text ("" when there is none). */
  async readLog(day) {
    try {
      return await readRegular(this.state.path(logName(day)));
    } catch (e) {
      if (e?.code === "ENOENT") return "";
      throw new Error(`the calls' log for ${day} can't be read (${e?.code ?? "error"})`);
    }
  }

  /** The day's record, or the one its log adds up to, or a new day's. recounted: how many lines it was counted from. */
  async recordOrRecount(day) {
    const rec = await this.readRecord(day);
    if (rec) return { rec, existed: true, recounted: null };
    const text = await this.readLog(day);
    const counted = recount(text, day);
    if (counted) return { rec: counted, existed: false, recounted: checkChain(text).lines.length };
    return { rec: { format: DAY_FORMAT, day, members: {} }, existed: false, recounted: null };
  }

  /** Appends one chained line to a day's calls' log. Called only while the ledger's lock is held. */
  async appendLine(day, at, entry) {
    const name = logName(day);
    const ends = await this.state.ends(name);
    // A last line cut short (a crash mid-write) stays in the log, and the next line chains onto it: the check names it.
    if (ends && !ends.endsWithNewline) await appendRegular(this.state.path(name), "\n");
    const line = JSON.stringify({ at, ...entry, prev: ends ? sha256(ends.last) : GENESIS });
    await appendRegular(this.state.path(name), line + "\n");
  }

  /**
   * Takes a hold before a call: an upper bound of its cost, in micro-dollars (spendcap.mjs's hold). It is taken only if
   * the member's spent and held plus this hold stay within the member's cap for the day, the same for the day's total over
   * every member, and the member's calls in flight are under the limit (one searching call at a time). caps:
   * { member_micro, total_micro, in_flight, in_flight_search }. Returns { ok: true, hold_id, day, ... } or a refusal.
   */
  async hold({ member, gate, model, micro, search = false, caps } = {}) {
    if (!MEMBER.test(String(member))) return no(`not allowed: "${String(member).slice(0, 40)}" can't be a member's name`, "member");
    if (!isMicro(micro) || micro === 0) return no("not allowed: a hold must be a whole number of micro-dollars above 0", "hold");
    if (!caps || !isMicro(caps.member_micro) || !isMicro(caps.total_micro) || !isCount(caps.in_flight) || !isCount(caps.in_flight_search)) {
      return no("not allowed: the gate's caps for the spend cap aren't set", "caps");
    }
    const atMs = this.now();
    const at = new Date(atMs).toISOString();
    const day = dayOf(atMs);
    try {
      return await this.state.withMutex("ledger", async () => {
        if (await this.present(KILL_SWITCH)) return no("not allowed: the spend cap's kill switch is on", "kill_switch");
        if (await this.present(doorName(member))) {
          return no("not allowed: this member's calls are stopped, since one cost more than its hold, until the owner opens them again", "door_closed");
        }
        const { rec, existed, recounted } = await this.recordOrRecount(day);
        const mine = rec.members[member] ?? { spent_micro: 0, holds: {} };
        // Calls in flight: this day's young holds, and the day before's (a call can cross midnight).
        const before = await this.readRecord(dayOf(atMs - 86_400_000));
        const young = (entry) => Object.values(entry?.holds ?? {}).filter((h) => atMs - Date.parse(h.at) < IN_FLIGHT_MS);
        const flying = [...young(mine), ...young(before?.members?.[member])];
        if (flying.length >= caps.in_flight) return no(`not allowed: ${flying.length} of this member's calls are in flight, the most at once`, "in_flight");
        if (search && flying.filter((h) => h.search).length >= caps.in_flight_search) {
          return no("not allowed: this member has a searching call in flight already", "in_flight_search");
        }
        const memberUsed = mine.spent_micro + heldMicro(mine);
        if (memberUsed + micro > caps.member_micro) return no("not allowed: over today's cap", "member_cap");
        const totalUsed = Object.values(rec.members).reduce((s, e) => s + e.spent_micro + heldMicro(e), 0);
        if (totalUsed + micro > caps.total_micro) return no("not allowed: over today's total for every member", "total_cap");
        const hold_id = randomBytes(8).toString("hex");
        const next = structuredClone(rec);
        (next.members[member] ??= { spent_micro: 0, holds: {} }).holds[hold_id] = { micro, at, search: Boolean(search), gate: String(gate), model: String(model) };
        await this.state.writeAtomic(recordName(day), next);
        try {
          if (recounted !== null) await this.appendLine(day, at, { ev: "recounted", lines: recounted });
          await this.appendLine(day, at, { ev: "hold", member, gate: String(gate), model: String(model), hold_id, hold_micro: micro, search: Boolean(search) });
        } catch (e) {
          // The record goes back as it was, so nothing is held that the log doesn't show. If that fails too, the hold stays
          // counted in full: more held, never less.
          if (existed) await this.state.writeAtomic(recordName(day), rec).catch(() => {});
          else await this.state.remove(recordName(day)).catch(() => {});
          return no(`not allowed: the calls' log can't be written (${e?.code ?? "error"})`, "log");
        }
        return { ok: true, hold_id, day, member_left_micro: caps.member_micro - memberUsed - micro, total_left_micro: caps.total_micro - totalUsed - micro };
      }, this.lockOptions);
    } catch (e) {
      const why = e?.code === "EGATEBUSY" ? "the ledger is busy; try again" : `the ledger can't be used (${String(e?.message ?? e).slice(0, 200)})`;
      return no(`not allowed: ${why}`, "ledger");
    }
  }

  /**
   * Settles a hold after the call. outcome:
   * - "settled": the provider answered with a usage block; cost_micro is spendcap.mjs's settle. With alarms, the larger of
   *   the hold and the cost is spent. A cost above the hold is spent whole, raises an alarm and closes the member's door.
   * - "kept": anything but a clean answer or the provider's own error (a timeout, a broken connection, a reply without a
   *   usage block, an error page from something in between): the whole hold is spent.
   * - "released": the provider itself said the request failed (an error status with its own error body): nothing is spent.
   * Returns { ok: true, spent_micro, alarms, door_closed, log_problem } or { ok: false, problem } with nothing changed.
   */
  async settle({ hold_id, day, member, outcome, cost_micro, alarms = [], tokens } = {}) {
    if (!HOLD_ID.test(String(hold_id)) || !DAY.test(String(day)) || !MEMBER.test(String(member))) return { ok: false, problem: "no open hold with that id" };
    if (!OUTCOMES.includes(outcome)) return { ok: false, problem: `"${String(outcome).slice(0, 40)}" isn't an outcome` };
    if (outcome === "settled" && !isMicro(cost_micro)) return { ok: false, problem: "a settled call needs its cost in micro-dollars" };
    if (!Array.isArray(alarms)) return { ok: false, problem: "alarms must be a list" };
    const at = new Date(this.now()).toISOString();
    try {
      return await this.state.withMutex("ledger", async () => {
        const { rec, recounted } = await this.recordOrRecount(day);
        const h = rec.members[member]?.holds?.[hold_id];
        if (!h) return { ok: false, problem: "no open hold with that id: it was settled already, or never taken" };
        const alarm = alarms.map((a) => String(a).slice(0, 200));
        let spent = 0;
        if (outcome === "kept") spent = h.micro;
        else if (outcome === "settled") spent = alarm.length ? Math.max(h.micro, cost_micro) : cost_micro;
        const above = outcome === "settled" && cost_micro > h.micro;
        if (above) {
          spent = cost_micro;
          alarm.push(`the call cost ${cost_micro} micro-dollars, more than its hold of ${h.micro}`);
        }
        const next = structuredClone(rec);
        const entry = next.members[member];
        delete entry.holds[hold_id];
        entry.spent_micro += spent;
        await this.state.writeAtomic(recordName(day), next);
        let door_closed = false;
        if (above) {
          door_closed = await this.state.createOnce(doorName(member), { at, hold_id, hold_micro: h.micro, cost_micro }).then(
            () => true, // created now, or there already: either way the door is closed
            () => false,
          );
        }
        let log_problem = null;
        try {
          if (recounted !== null) await this.appendLine(day, at, { ev: "recounted", lines: recounted });
          const used = {};
          for (const k of TOKEN_KINDS) if (isCount(tokens?.[k])) used[k] = tokens[k];
          await this.appendLine(day, at, {
            ev: outcome, member, gate: h.gate, model: h.model, hold_id, hold_micro: h.micro,
            ...(outcome === "settled" ? { cost_micro } : {}), spent_micro: spent, ...(Object.keys(used).length ? { tokens: used } : {}),
          });
          if (alarm.length) await this.appendLine(day, at, { ev: "alarm", member, hold_id, alarms: alarm, door_closed });
        } catch (e) {
          log_problem = `the calls' log couldn't take this call's line (${e?.code ?? "error"}); its cost stays in the ledger`;
        }
        if (above && !door_closed) log_problem = `${log_problem ? `${log_problem}; ` : ""}the member's door couldn't be closed`;
        return { ok: true, spent_micro: spent, alarms: alarm, door_closed, log_problem };
      }, this.lockOptions);
    } catch (e) {
      const why = e?.code === "EGATEBUSY" ? "the ledger is busy; the hold stays counted in full until the settle can be tried again" : String(e?.message ?? e).slice(0, 200);
      return { ok: false, problem: why };
    }
  }

  /** A day's record as it stands (read-only, under the lock): the record, or what its log adds up to, or null. */
  async look(day) {
    return this.state.withMutex("ledger", async () => {
      const { rec, existed, recounted } = await this.recordOrRecount(day);
      return existed || recounted !== null ? rec : null;
    }, this.lockOptions);
  }
}
