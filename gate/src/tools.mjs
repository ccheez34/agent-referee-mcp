// The gate's tools. Who is calling comes from the gate's own settings (GATE_MEMBER, set by the owner per session's
// entry), never from an argument, so a session can't act as another member.
import { chmod, readFile, readdir, writeFile, mkdir, rm, stat } from "node:fs/promises";
import { delimiter, join, dirname } from "node:path";
import { argumentProblem, custodyProblem, readKeyFile, sessionFoldersProblem, stepProblem, stepStart } from "./custody.mjs";
import { readInsideFolder, StepFileError, runContained, RUN_MARK, hideKey } from "./steprun.mjs";
import { createHash, randomBytes } from "node:crypto";
import { ToolError } from "../../src/protocol.mjs";
import { validate } from "../../src/validate.mjs";
import { loadApprovalRecords, sortRecords, mismatch, uncheckable } from "./approvals.mjs";
import { normalizeSubject, receiptId, receiptProblem } from "./receipts.mjs";
import { checkChain } from "./state.mjs";

const HEX64 = /^[0-9a-f]{64}$/;
const LOCK = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const day = (ms) => new Date(ms).toISOString().slice(0, 10);
const sha256 = (t) => createHash("sha256").update(t, "utf8").digest("hex");
export const CANARY_RUN_MINUTES = 15;

// Who each tool is for (0.8.4's authorization pass, after the Duet report on MCP server failures: a tool added without
// a decision about who may use it). "owner_only": it does nothing for an owner-only action without the owner's signed
// approval for this seat and this exact target. "seat": this seat's own bookkeeping (receipts, locks, its canary, the
// log, its budget), never an owner-only step. The gate refuses to start if a tool it offers has no entry here, and a
// test fails if an entry names no tool.
export const GATE_TOOL_ACCESS = Object.freeze({
  check_action: "owner_only",
  run_step: "owner_only",
  submit_done: "seat",
  take_lock: "seat",
  release_lock: "seat",
  canary: "seat",
  decision_log: "seat",
  budget: "seat",
  active_batch: "seat",
});

// Rules batches (0.8.4): the owner activates a batch of rule changes for a seat by approving a rule_change for
// "rules-batch:<version>" with the sha256 of the batch's manifest; the gate records it when the approval is spent, and a
// read-only tool says which batch is active. A batch never goes back to a lower version, and a version never changes its
// bytes. A version is a whole number in one spelling: 1 to 6 digits, no leading zero, no "v", no dots (the team's
// whole-number batches: 7, then 8, 9 and on), so a version's name is its target string and an approval for 70 never
// fits a call for 7. A version more than BATCH_JUMP above the active one, or above BATCH_FIRST_MAX with none active, is
// refused before any approval is looked at, so a mistyped number never comes into force (there is no way back down).
export const BATCH_PREFIX = "rules-batch:";
export const BATCH_JUMP = 10;
export const BATCH_FIRST_MAX = 1000;
const BATCH_VERSION = /^([1-9]\d{0,5})$/;
export function canonBatch(v) {
  return String(Number(v));
}
export function compareBatch(a, b) {
  const d = Number(a) - Number(b);
  return d < 0 ? -1 : d > 0 ? 1 : 0;
}

// A use's line in the decision log may wait this long before decision_log calls it missing (the wait for the log's lock
// is 35 s at most).
const LINE_GRACE_MS = 120_000;

export function createGateTools({ policy, state, member, approvalsSource, now = () => Date.now(), fetchImpl = fetch, mutexTimeoutMs = 5000, logWaitMs = 35_000 }) {
  if (!member || !/^[A-Za-z0-9._-]{1,40}$/.test(member)) throw new Error("GATE_MEMBER must name this session's member (letters, digits, . _ -), set by the owner.");
  if (!policy.members.includes(member)) throw new Error(`GATE_MEMBER "${member}" isn't on the policy's members list, so this gate won't start.`);
  const skewMs = policy.clock_skew_seconds * 1000;
  // An error as a short word for an answer: never empty, or it would read as no problem at all.
  const errorWord = (e) => String(e?.code || e?.message || e || "").slice(0, 80) || "an error with no message";
  // An answer never carries the system's own words: they name the gate's folders (a full disk says which file it couldn't
  // write). Such an error has a "syscall"; the gate's own errors have none, and speak for themselves.
  const systemKind = (e) => (typeof e?.syscall === "string" ? errorWord(e) : null);
  // A call that changes the gate's state (an approval's use spent, a receipt used, a lock taken or released, money
  // reserved) and its line in the decision log. Before the change, logFirst refuses if the log can't take a line at all,
  // with nothing changed. After it, logDone writes the line: it waits longer for the log's lock (a crashed writer's lock
  // is broken after 30 s), and when the line still can't be written the answer says what was done and that its line is
  // missing (logNote, logLine), never an error that reads as "try again". null when the line is written.
  const logFirst = () =>
    state.logReady().catch((e) => {
      throw new ToolError(`The gate's decision log can't take a line (${e?.code === "ENOTFILE" ? e.message : errorWord(e)}), so nothing was changed. Tell the owner.`);
    });
  const logDone = (entry, timeoutMs = logWaitMs) => state.log(entry, { timeoutMs }).then(() => null, errorWord);
  const logNote = (problem) => (problem ? { log_problem: problem } : {});
  const logLine = (problem) => (problem ? ` Its line in the decision log couldn't be written (${problem}): tell the owner.` : "");
  // A refusal, and its line in the log. Nothing was changed, so the answer is no with or without the line; a line that
  // couldn't be written is said in the answer.
  const refusal = async (line, answer) => {
    const logProblem = await logDone(line, mutexTimeoutMs);
    return { ...answer, ...logNote(logProblem), summary: `${answer.summary}${logLine(logProblem)}` };
  };
  const maxLifeMs = policy.approval_max_hours * 3_600_000;
  const check = (args, schema) => {
    const problems = validate(args ?? {}, schema);
    if (problems.length) throw new ToolError(problems.join(" "));
  };

  // ---------- check_action ----------
  const actionSchema = {
    type: "object",
    required: ["action", "target"],
    properties: {
      action: { type: "string", enum: Object.keys(policy.actions), description: "The kind of step, from the policy's list." },
      target: { type: "string", minLength: 1, maxLength: 500, description: 'Exactly what it acts on, e.g. "production" or "npm:agent-referee-mcp@0.5.0". Must match the approval byte for byte.' },
      target_sha256: { type: "string", pattern: "^[0-9a-f]{64}$", description: "The sha256 of the exact thing (a commit's tree, a package tarball, a file), if the approval names one." },
      dry_run: { type: "boolean", description: "true: only say whether it would be allowed; no use is spent. Default false: an allowed check spends one use of the approval, so call it right before the step." },
    },
    additionalProperties: false,
  };

  async function checkAction(args) {
    check(args, actionSchema);
    return decide({ action: args.action, target: args.target, target_sha256: args.target_sha256 ?? null, member }, { dryRun: !!args.dry_run, tool: "check_action" });
  }

  // The owner-only decision itself, shared by check_action and run_step: an allowed answer (not a dry run) has spent one
  // use of the approval. A rules batch (0.8.4) is decided under this seat's own batch lock (a file in the gate's state,
  // so it holds across processes): the checks against the active batch, the spend and the record happen as one step, so
  // two activations at once can't both pass the checks.
  async function decide(req, opts = {}) {
    try {
      return await decideUnderLock(req, opts);
    } catch (e) {
      // Nothing is spent where this catches: once a use is in the gate's folder, nothing in there throws any more.
      const base = { action: req.action, target: req.target, member, policy_version: policy.version };
      const unchecked = uncheckable(e);
      if (unchecked) {
        // 0.8.7: a computer that can't check the owner's signature opens nothing, and says so in place of "not signed".
        return refusal(
          { tool: opts.tool ?? "check_action", ...(opts.extra ?? {}), ...(opts.dryRun ? { dry_run: true } : {}), ...base, allowed: false, why: "signature unchecked" },
          { ...base, allowed: false, owner_only: true, approvals: "unchecked", summary: `Not allowed: the gate can't check the owner's signatures on this computer (${unchecked}), so no approval counts here and nothing was spent. That says nothing against the owner's approval. Tell the owner.` },
        );
      }
      const kind = systemKind(e);
      if (!kind) throw e;
      return refusal(
        { tool: opts.tool ?? "check_action", ...(opts.extra ?? {}), ...(opts.dryRun ? { dry_run: true } : {}), ...base, allowed: false, why: "gate folder" },
        { ...base, allowed: false, owner_only: policy.actions[req.action] !== "open", summary: `Not allowed: the gate couldn't read or write its own folder (${kind}), so nothing was spent. Tell the owner.` },
      );
    }
  }
  async function decideUnderLock(req, opts) {
    if (req.action !== "rule_change" || typeof req.target !== "string" || !req.target.startsWith(BATCH_PREFIX)) return decideNow(req, opts);
    const lockName = `batchlock-${sha256(member).slice(0, 12)}`;
    try {
      // A holder keeps its lock while it works (the lock refreshes its file), so a decision that waits on a slow
      // approvals page keeps it; a crashed holder blocks batches for five minutes, or fifty if another program has
      // taken its process id (ten stale times).
      return await state.withMutex(lockName, () => decideNow(req, opts), { timeoutMs: mutexTimeoutMs, staleMs: 300_000 });
    } catch (e) {
      // Only this lock's own busy answer (its code and its name, not its words) is a plain "nothing spent" refusal; any
      // other error, from inside the decision too, is passed on as it is.
      if (!(e?.code === "EGATEBUSY" && e?.lock === lockName)) throw e;
      const base = { action: req.action, target: req.target, member, policy_version: policy.version };
      return refusal(
        { tool: opts.tool ?? "check_action", ...(opts.extra ?? {}), ...(opts.dryRun ? { dry_run: true } : {}), ...base, allowed: false, why: "batch busy" },
        { ...base, allowed: false, owner_only: true, summary: "Not allowed: another rules batch is being activated for this seat right now. Nothing was spent; try again in a moment." },
      );
    }
  }
  async function decideNow(req, { dryRun = false, tool = "check_action", extra: given = {}, shaOnRefusal = true } = {}) {
    // Every line of a dry run says so, a refusal's too: a refused question must not read like a refused try.
    const extra = dryRun ? { ...given, dry_run: true } : given;
    const base = { action: req.action, target: req.target, member, policy_version: policy.version };
    const refuse = (why, summary, answer = {}, line = {}) => refusal({ tool, ...extra, ...base, ...line, allowed: false, why }, { ...base, allowed: false, owner_only: true, ...answer, summary: `Not allowed: ${summary}` });
    if (policy.actions[req.action] === "open") {
      await state.log({ tool, ...extra, ...base, allowed: true, why: "open" });
      return { ...base, allowed: true, owner_only: false, summary: `"${req.action}" isn't owner-only under policy ${policy.version}.` };
    }
    const canaryProblem = await canaryStatus();
    if (canaryProblem) return refuse("canary", canaryProblem);
    // A rules batch (0.8.4) is checked before any approval is looked at, so a refused one spends nothing.
    let batch = null;
    if (req.action === "rule_change" && req.target.startsWith(BATCH_PREFIX)) {
      const m = BATCH_VERSION.exec(req.target.slice(BATCH_PREFIX.length));
      if (!m) return refuse("batch version", `a rules batch's target is "${BATCH_PREFIX}" and its version as a whole number (1 to 6 digits, no leading zero, no "v", no dots), like ${BATCH_PREFIX}7.`);
      if (!req.target_sha256) return refuse("batch sha256", "a rules batch needs the sha256 of its manifest (target_sha256), so the gate records which bytes are active.");
      batch = canonBatch(m[1]);
      let active;
      try {
        active = await activeBatchOf(member);
      } catch (e) {
        if (uncheckable(e)) throw e; // decide() has the words for it
        return refuse("state unreadable", `the gate can't read its own records (${String(e?.code ?? e?.message ?? e).slice(0, 60)}), so it can't tell which rules batch is active. Tell the owner.`);
      }
      if (active) {
        const c = compareBatch(batch, active.version);
        if (c < 0) return refuse("batch lower", `rules batch ${batch} is older than the active batch ${active.version} for ${member}; a batch never goes back.`);
        if (c === 0 && active.sha256 !== req.target_sha256) return refuse("batch changed", `rules batch ${batch} is already active for ${member} with other bytes (${active.sha256.slice(0, 12)}); changed rules need a new version.`);
        if (Number(batch) > Number(active.version) + BATCH_JUMP) return refuse("batch jump", `rules batch ${batch} is more than ${BATCH_JUMP} above the active batch ${active.version} for ${member}. A batch moves up at most ${BATCH_JUMP} at a time, so a mistyped number never comes into force; check the number.`);
      } else if (Number(batch) > BATCH_FIRST_MAX) {
        return refuse("batch jump", `rules batch ${batch} is above ${BATCH_FIRST_MAX}, the highest a first batch may be, so a mistyped number never comes into force; check the number.`);
      }
    }
    let records;
    try {
      records = await loadApprovalRecords({ ...approvalsSource, fetchImpl, readText: (f) => readFile(f, "utf8") });
    } catch (e) {
      // 0.8.3: a frozen approvals page (423 with {"frozen": true}) gets its own answer, so a seat can tell the owner's
      // freeze from a page that's down; both refuse, and nothing else here says frozen.
      if (e?.frozen) return refuse("approvals frozen", "the owner has frozen his approvals page, so no approval counts until he unfreezes it. The owner can still act himself.", { approvals: "frozen" });
      return refuse("approvals unreachable", `the approvals record can't be read (${systemKind(e) ?? String(e?.message ?? e).slice(0, 160)}). Gated steps wait until it can; the owner can still act himself.`, { approvals: "unreadable" });
    }
    const { approvals, revoked, rejected } = await sortRecords(records, policy.approval_keys);
    // A revocation, once seen, is remembered here, so removing it from the record later doesn't reopen the approval.
    for (const n of revoked) await state.createOnce(`revoked-${n}`, { seen_at: new Date(now()).toISOString() });
    let remembered;
    let newest; // the newest time a gate on this folder has seen, this reading included
    const read = now();
    try {
      newest = await state.newestTime(read);
    } catch (e) {
      return refuse("clock unreadable", `the gate can't read or keep the newest time it has seen (${String(e?.code ?? e?.message ?? e).slice(0, 60)}), which it holds as the files named clock- in its state folder, so it can't tell whether an approval has ended. Tell the owner.`);
    }
    try {
      remembered = new Set([...revoked, ...(await state.list("revoked-")).map((f) => f.slice("revoked-".length))]);
    } catch (e) {
      return refuse("state unreadable", `the gate can't read its own records (${String(e?.code ?? e?.message ?? e).slice(0, 60)}), so it can't rule out a revocation. Tell the owner.`);
    }
    // The newest time seen says how late it has been, not how late it is: a clock that is set back, or that lost its
    // time, stands still there. The approvals page's own time (its answer's Date) says how late it is, so the later of
    // the two judges an approval's end. A page can't turn time back this way: this computer's clock and the newest
    // time still count. Without a page's time (approvals read from a file, or an answer with no Date), nothing is
    // allowed while this computer's clock stands behind the newest time seen.
    const served = Number.isFinite(records.servedAt) ? records.servedAt : null;
    const clock = Math.max(newest, served ?? -Infinity);
    const wayOut = "if the clock was wrong then and is right now, the owner deletes the files named clock- in the gate's state folder";
    if (served === null && newest - read > skewMs) {
      return refuse("clock behind", `this computer's clock stands behind the newest time this gate has seen (${new Date(newest).toISOString()}), and the approvals record carries no time of its own, so the gate can't tell whether an approval has ended. Set the clock; ${wayOut}.`, { clock: "behind" });
    }
    const behind =
      clock - read <= skewMs
        ? null
        : served !== null && served >= newest
          ? `this computer's clock is behind the approvals page's (${new Date(served).toISOString()}), and an approval's end is judged by the page's time; set the clock`
          : `this computer's clock is behind the newest time this gate has seen (${new Date(newest).toISOString()}), and an approval's end is judged by that time; ${wayOut}`;
    const clockNote = behind ? { clock: "behind", clock_note: behind } : {};
    const unfit = []; // why each approval doesn't open this, and when it was signed
    const doesnt = (a, why) => unfit.push({ at: Date.parse(a.issued_at), why });
    let otherSeats = 0;
    for (const a of approvals) {
      // Another seat's approval for this action isn't a candidate, and the answer doesn't name it (its nonce or target
      // would tell this seat what another seat may do); only the count is given, so a mis-issued one still shows.
      if (a.action === req.action && a.member !== req.member) {
        otherSeats++;
        continue;
      }
      const m = mismatch(a, req, { policyVersion: policy.version, now: clock, skewMs, revoked: remembered, maxLifeMs });
      if (m === null) continue;
      if (m) {
        doesnt(a, m);
        continue;
      }
      // A fitting approval: spend a use (or, for a dry run, only count what's left).
      const used = (await state.list(`use-${a.nonce}-`)).length;
      if (used >= a.max_uses) {
        doesnt(a, `approval ${a.nonce.slice(0, 8)} is used up (${a.max_uses} of ${a.max_uses})`);
        continue;
      }
      if (dryRun) {
        // 0.8.3: an allowed dry run is logged too, as refused ones are.
        await state.log({ tool, ...extra, ...base, target_sha256: req.target_sha256, allowed: true, dry_run: true, approval_nonce: a.nonce, approval_key: a.key_fp, uses_left: a.max_uses - used });
        return { ...base, allowed: true, owner_only: true, dry_run: true, approval_nonce: a.nonce, approval_key: a.key_fp, uses_left: a.max_uses - used, expires_at: a.expires_at, ...clockNote, summary: `Would be allowed by the owner's approval ${a.nonce.slice(0, 8)} (${a.max_uses - used} use(s) left). Nothing was spent.` };
      }
      // A log that can't take this decision's line refuses before the use is spent.
      const noLog = await state.logReady().then(() => null, errorWord);
      if (noLog) return { ...base, allowed: false, owner_only: true, summary: `Not allowed: the gate's decision log can't take this decision's line (${noLog}), so nothing was spent. Tell the owner.` };
      // A rules batch's record keeps the owner's signed approval itself, so a record planted in the state folder can't
      // become the anchor (every read verifies it with the policy's pinned keys). It is found before any use is spent:
      // without it, nothing is spent.
      let signedDoc = null;
      if (batch !== null) {
        for (const r of records) {
          if (!r?.payload || r.payload.nonce !== a.nonce) continue;
          const v = await sortRecords([r], policy.approval_keys);
          if (v.approvals.length === 1 && v.approvals[0].canonical === a.canonical) {
            signedDoc = { payload: r.payload, signature: r.signature, algorithm: r.algorithm, public_key: r.public_key };
            break;
          }
        }
        if (!signedDoc) {
          return refuse("batch signature missing", "the gate couldn't find the owner's signed approval to keep with the batch's record, so nothing was spent. Tell the owner.");
        }
      }
      for (let k = 1; k <= a.max_uses; k++) {
        if (await state.createOnce(`use-${a.nonce}-${k}`, { member, at: new Date(now()).toISOString(), action: req.action, target: req.target, target_sha256: req.target_sha256 })) {
          let active = null;
          let isMine = false;
          let wasThere = false;
          let recordProblem = null;
          if (batch !== null) {
            try {
              const record = { member, version: batch, target: req.target, sha256: req.target_sha256, approval_nonce: a.nonce, approval_key: a.key_fp, activated_at: new Date(now()).toISOString(), policy_version: policy.version, approval: signedDoc };
              // Written once (an atomic link), and under the batch lock above; false when this version is already recorded.
              wasThere = !(await state.createOnce(`${batchPrefix(member)}${batch}`, record));
              // The answer names the batch that is actually active after the write, read back, never the one asked for.
              active = await activeBatchOf(member);
              isMine = !!active && active.version === batch && active.sha256 === req.target_sha256;
            } catch (e) {
              // The use is already spent: the answer says so plainly instead of failing the call.
              recordProblem = errorWord(e);
            }
          }
          const logProblem = await logDone({ tool, ...extra, ...base, target_sha256: req.target_sha256, allowed: true, approval_nonce: a.nonce, approval_key: a.key_fp, use: k, ...(batch !== null ? { ...(recordProblem ? { record_problem: recordProblem } : { active_batch: active?.version ?? null }), batch_activated: isMine } : {}) });
          const batchLine =
            batch === null
              ? "Do the step now."
              : recordProblem
                ? `The approval's use is spent, but the batch's record couldn't be written or read back (${recordProblem}), so rules batch ${batch} isn't shown as active. Tell the owner.`
                : isMine
                  ? wasThere
                    ? `Rules batch ${batch} was already active for ${member}, with these bytes; nothing changed.`
                    : `Rules batch ${batch} is now active for ${member}.`
                  : `The approval's use is spent, but rules batch ${batch} is not the active one for ${member}${active ? `: batch ${active.version} (${active.sha256.slice(0, 12)}) is` : ""}. Tell the owner.`;
          return { ...base, allowed: true, owner_only: true, approval_nonce: a.nonce, approval_key: a.key_fp, uses_left: a.max_uses - k, expires_at: a.expires_at, ...clockNote, ...(batch !== null ? { ...(recordProblem ? { record_problem: recordProblem } : { active_batch: shownBatch(active) }), batch_activated: isMine } : {}), ...logNote(logProblem), summary: `Allowed by the owner's approval ${a.nonce.slice(0, 8)}: use ${k} of ${a.max_uses}. ${batchLine}${logLine(logProblem)}` };
        }
      }
      doesnt(a, `approval ${a.nonce.slice(0, 8)} is used up (${a.max_uses} of ${a.max_uses})`);
    }
    // The one signed last comes first, since the summary names one reason only: the owner signs again when a yes of his
    // didn't fit, and what was wrong with the older one says nothing about the newer.
    const reasons = [...(behind ? [behind] : []), ...unfit.sort((a, b) => b.at - a.at).map((u) => u.why)];
    if (otherSeats) reasons.push(`${otherSeats} approval(s) for "${req.action}" belong to other seats and were ignored`);
    // A rejected record may be another seat's, so the answer gives its reason without its nonce; the decision log keeps
    // the first eight characters of the nonce, where only the owner reads them.
    for (const r of rejected) reasons.push(`a record was ignored: ${r.why}`);
    return refuse(
      reasons.slice(0, 5),
      `"${req.action}" is owner-only and no approval from the owner fits this exact target${reasons.length ? ` (${reasons[0]})` : ""}. Ask the owner; only an approval signed with the owner's key opens it.`,
      { reasons: reasons.slice(0, 20) },
      { ...(shaOnRefusal ? { target_sha256: req.target_sha256 } : {}), rejected: rejected.slice(0, 5).map((r) => ({ nonce: r.nonce ? String(r.nonce).slice(0, 8) : null, why: r.why })) },
    );
  }

  // ---------- active_batch (0.8.4): which rules batch the owner activated for this seat ----------
  // Records are per seat (an approval names one member), named by a hash of the member. Two members whose hashes
  // shared 12 hex digits could only make the read fail (each record's member is checked inside), never mix seats.
  const batchPrefix = (m) => `batch-${sha256(m).slice(0, 12)}-`;
  // Every record is checked against the owner's signed approval it carries: signed by one of the policy's approval
  // keys, a rule_change for this seat, its target and sha256 the record's own, and a use of that approval spent here.
  // A record that fails is not skipped: the read throws, so active_batch says unreadable and a batch is refused, and
  // the owner looks at the folder. The key shown is the one that verified the signature, never the record's own field.
  async function verifiedBatch(r, m, name) {
    const bad = (why) => Object.assign(new Error(`batch record ${name} ${why}`), { code: "EBADBATCH" });
    if (!r || typeof r !== "object") throw bad("can't be read");
    if (!r.approval?.payload) throw bad("carries no signed approval");
    const v = await sortRecords([r.approval], policy.approval_keys);
    if (v.approvals.length !== 1) throw bad("carries an approval no key of the policy signed");
    const p = v.approvals[0];
    const want = BATCH_VERSION.exec(String(p.target ?? "").slice(BATCH_PREFIX.length));
    if (p.type !== "approval" || p.action !== "rule_change" || p.member !== m || !String(p.target).startsWith(BATCH_PREFIX) || !want)
      throw bad("carries an approval for something other than this seat's rules batch");
    if (p.target !== r.target || p.target_sha256 !== r.sha256 || p.nonce !== r.approval_nonce || canonBatch(want[1]) !== r.version || r.member !== m)
      throw bad("doesn't match the approval it carries");
    // The record sits under its own version's name, and names whole bytes: a record filed under another version's name
    // would block that version's own record.
    if (name !== `${batchPrefix(m)}${r.version}` || !/^[0-9a-f]{64}$/.test(String(r.sha256))) throw bad("isn't filed under its own version, or names no sha256");
    // A spent use of that approval, recorded by the gate for this seat and this batch (its member, action, target and
    // sha256), not only a file of that name.
    let spent = false;
    for (const u of await state.list(`use-${p.nonce}-`)) {
      const use = await state.read(u).catch(() => null);
      if (use?.member === m && use.action === "rule_change" && use.target === r.target && use.target_sha256 === r.sha256) {
        spent = true;
        break;
      }
    }
    if (!spent) throw bad("has no spent use of the approval it carries");
    return { ...r, approval_key: p.key_fp };
  }
  // What an answer shows of a record: everything but the signed approval document itself.
  const shownBatch = (r) => {
    if (!r) return null;
    const { approval, ...shown } = r;
    return shown;
  };
  async function activeBatchOf(m) {
    let best = null;
    for (const n of await state.list(batchPrefix(m))) {
      const r = await verifiedBatch(await state.read(n), m, n);
      if (!best || compareBatch(r.version, best.version) > 0) best = r;
    }
    return best;
  }
  const noArgsSchema = { type: "object", properties: {}, additionalProperties: false };
  async function activeBatch(args) {
    check(args, noArgsSchema);
    let rec;
    try {
      rec = await activeBatchOf(member);
    } catch (e) {
      const unchecked = uncheckable(e);
      if (unchecked) return { member, state: "unreadable", active: null, summary: `The gate can't check the owner's signature on its own record on this computer (${unchecked}), so it can't say which rules batch is active. That says nothing against the record. Stop, and tell the owner.` };
      return { member, state: "unreadable", active: null, summary: `The gate can't read its own records (${String(e?.code ?? e?.message ?? e).slice(0, 60)}), so it can't say which rules batch is active. Stop, and tell the owner.` };
    }
    if (!rec) return { member, state: "readable", active: null, summary: `No rules batch has been activated for ${member} at this gate.` };
    return { member, state: "readable", active: shownBatch(rec), summary: `Rules batch ${rec.version} (sha256 ${rec.sha256.slice(0, 12)}) is active for ${member}, since ${rec.activated_at}, on the owner's approval ${String(rec.approval_nonce).slice(0, 8)}.` };
  }

  // ---------- run_step (0.8.4): a step whose key the gate holds ----------
  // The owner lists steps in the policy (program, arguments, the file holding the key). A session asks for a step;
  // the gate spends a fitting approval exactly as check_action does, then runs the program itself with the key in its
  // environment. The session never holds the key, so skipping the gate leaves it with nothing to run the step with.
  const steps = policy.steps ?? {};
  const stepSchema = {
    type: "object",
    required: ["step", "target"],
    properties: {
      step: { type: "string", enum: Object.keys(steps).length ? Object.keys(steps) : ["none"], description: "Which step, from the policy's list." },
      target: { type: "string", minLength: 1, maxLength: 300, description: "Exactly what it acts on, starting with the step's prefix (e.g. \"npm:agent-referee-mcp@0.8.4\"). Must match the owner's approval byte for byte." },
      file: { type: "string", minLength: 1, maxLength: 500, description: "For a step that takes a file: its full path, inside the folder the owner named for this step. The gate copies it, and the approval must name the copy's sha256." },
    },
    additionalProperties: false,
  };
  // PATH isn't the gate's own: that one can hold folders any program of this user can write, where a look-alike of what
  // the step's program starts could wait. The step gets its program's folder, the system's, and the policy's path_dirs.
  const stepPath = (s) => {
    const root = process.env.SYSTEMROOT || process.env.WINDIR || "C:\\Windows";
    const system = process.platform === "win32" ? [join(root, "System32"), root, join(root, "System32", "Wbem"), join(root, "System32", "WindowsPowerShell", "v1.0")] : ["/usr/bin", "/bin", "/usr/sbin", "/sbin"];
    return [...new Set([dirname(s.program), ...(s.path_dirs ?? []), ...system])].join(delimiter);
  };
  const PASS_ENV = ["SYSTEMROOT", "WINDIR", "PATHEXT", "COMSPEC"];
  // The names a program finds its home and its temp folder by. A step gets folders of its own for them, new at each run:
  // the user's own hold settings files (.npmrc and the like) that any program of the user can write, and that can send
  // the key somewhere else. A name in env_pass still gives the step the user's own.
  const HOME_ENV = ["HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "XDG_CONFIG_HOME", "XDG_CACHE_HOME", "XDG_DATA_HOME"];
  const TEMP_ENV = ["TEMP", "TMP", "TMPDIR"];
  // Where a step's program starts: a folder of the system's own, never one inside the gate's. Many programs read
  // settings from every folder above the one they start in, and the folders above the gate's own may be the user's.
  const STEP_START = stepStart();
  // The gate's folders that a step's files go into are for this account only: a step's home can hold the key, and its
  // output can carry it in another form. One that an earlier version made with a wider mode is closed here.
  const ownFolder = async (dir) => {
    await mkdir(dir, { recursive: true, mode: 0o700 });
    if (process.platform !== "win32") await chmod(dir, 0o700);
  };
  // What an earlier run left behind (the gate ended in the middle, or a folder couldn't be removed) may hold what a
  // program saved in its home, a login among it. Run folders older than the longest a step may take are cleared before
  // the next run; the number that couldn't be cleared goes into the answer.
  const RUN_NAME = /^(\d{13})-[0-9a-f]{8}$/;
  const longestRunMs = Math.max(...Object.values(steps).map((x) => x.timeout_seconds ?? 300), 300) * 1000 + 600_000;
  const gone = (p) => stat(p).then(() => false, (e) => e?.code === "ENOENT");
  async function clearOldRuns() {
    const runs = join(state.dir, "runs");
    let left = 0;
    // No folder of runs yet is no run folder left; one that can't be listed stops this run before its approval is spent.
    const names = await readdir(runs).catch((e) => {
      if (e?.code === "ENOENT") return [];
      throw e;
    });
    for (const name of names) {
      const made = RUN_NAME.exec(name);
      if (!made || Date.now() - Number(made[1]) < longestRunMs) continue; // not a run's folder, or one that may still be going
      await rm(join(runs, name), { recursive: true, force: true }).catch(() => {});
      if (!(await gone(join(runs, name)))) left++;
    }
    return left;
  }
  const SAFE_TARGET = /^[A-Za-z0-9@._:\/+-]+$/;

  async function runStep(args, ctx) {
    check(args, stepSchema);
    const s = steps[args.step];
    if (!s) throw new ToolError(`No step "${args.step}" in policy ${policy.version}.`);
    const base = { step: args.step, action: s.action, target: args.target, member, policy_version: policy.version };
    let runDir = null; // this run's own folder, once it is made
    let leftBefore = 0; // earlier runs' folders that couldn't be cleared
    const cleanup = async () => {
      if (runDir) await rm(runDir, { recursive: true, force: true }).catch(() => {});
    };
    // What stays of run folders after this call, its own included: a field and a sentence for the answer.
    const leftOver = async () => {
      const left = leftBefore + (runDir && !(await gone(runDir)) ? 1 : 0);
      return left ? { field: { run_folders_left: true }, line: ` ${left} run folder(s) in the gate's own folder couldn't be removed, and may hold what a program saved there; the gate tries again at the next run. Tell the owner.` } : { field: {}, line: "" };
    };
    // A refusal before the decision: whatever it is for, nothing was spent, and it says so.
    const refuse = async (why, words, { owner = false } = {}) => {
      await cleanup();
      const left = await leftOver();
      return refusal({ tool: "run_step", ...base, allowed: false, why }, { ...base, allowed: false, ran: false, ...left.field, summary: `Not run: ${words} No approval was spent${owner ? "; tell the owner" : ""}.${left.line}` });
    };
    // The target reaches the program only as one whole argument: never a flag, never empty, never a ".." step.
    const rest = args.target.slice(s.target_prefix.length);
    if (!args.target.startsWith(s.target_prefix) || !SAFE_TARGET.test(args.target) || !rest || rest.startsWith("-") || /(^|[/:@])\.+($|[/:@])/.test(rest))
      return refuse("target", `the target must start with "${s.target_prefix}", go on with letters, digits and @ . _ : / + - (not a "-" first, no part made only of dots) and not be empty after it.`);
    // Where the gate keeps its records, this step's key and what the step runs are judged again at every run, before the
    // approval is spent: the look at the start says nothing about a folder moved or linked since. The key is read here
    // too, so one that no program could start with spends nothing.
    const where = { sessionFolders: policy.session_folders ?? [] };
    const misplaced =
      (await sessionFoldersProblem(where.sessionFolders)) ??
      (await custodyProblem(state.dir, "The gate's state folder", where)) ??
      (await stepProblem(s, "the step", { ...where, key: false })) ??
      (await readKeyFile(s.key_file, "The step's key file", where)).problem;
    if (misplaced) return refuse("custody", misplaced, { owner: true });
    // The target is the session's own text. Where the step hands it to its program ({target}), it is read as the step's
    // own arguments are: it can't name a folder sessions are given, whatever the approval says.
    const handed = s.args.filter((a) => a.includes("{target}"));
    if (handed.length) {
      const named = await argumentProblem(args.target, where.sessionFolders);
      if (named)
        return refuse(
          "target",
          `${named === "listed" ? "the target names a folder the policy lists as one that sessions are given (session_folders)" : named === "network" ? "the target names a network path" : named === "dots" ? 'the target has a ".." part' : `the target can't be checked: one of the policy's session_folders couldn't be judged (${named})`}, and this step hands its target to its program.`,
        );
      // And as the program gets it, inside the whole argument: "--dir=/srv/{target}" can lead into a listed folder that
      // neither the argument nor the target names alone.
      const whole = await stepProblem({ program: s.program, args: handed.map((a) => a.replaceAll("{target}", args.target)) }, "the step", { ...where, key: false });
      if (whole) return refuse("target", `with this target filled in: ${whole}`);
    }
    let copy = null;
    let fileSha = null;
    let home = null;
    let temp = null;
    // The folder for this run, made before the approval is spent, so one that can't be made spends nothing.
    const makeRunDir = async () => {
      const dir = join(state.dir, "runs", `${Date.now()}-${randomBytes(4).toString("hex")}`);
      await mkdir(dir, { mode: 0o700 });
      runDir = dir;
    };
    try {
      leftBefore = await clearOldRuns();
      await ownFolder(join(state.dir, "runs"));
      const usesFile = s.args.some((a) => a.includes("{file}")) || s.file_dir !== undefined;
      if (usesFile) {
        if (!s.file_dir) return refuse("config", "this step uses {file} but the owner named no folder for its files (file_dir).");
        if (!args.file) return refuse("file", "this step takes a file; give its full path.");
        // One handle, three looks at the same file, then the gate's own copy from those bytes: the program
        // runs on bytes that were inside the folder when read, whatever happens to the path afterwards.
        await makeRunDir();
        let got;
        try {
          got = await readInsideFolder(args.file, s.file_dir, { scratchDir: runDir });
        } catch (e) {
          if (!(e instanceof StepFileError)) throw e;
          return refuse("file", e.message);
        }
        // In a folder of its own: its name is the session's text, and beside the gate's own files (the launcher's on
        // Windows) it could be one of theirs.
        await mkdir(join(runDir, "file"), { mode: 0o700 });
        copy = join(runDir, "file", got.name);
        await writeFile(copy, got.bytes, { flag: "wx" });
        if (got.copied) await rm(got.copied, { force: true }).catch(() => {});
        fileSha = createHash("sha256").update(got.bytes).digest("hex");
      } else if (args.file) return refuse("file", "this step takes no file.");
      else await makeRunDir();
      home = join(runDir, "home");
      temp = join(runDir, "temp");
      await mkdir(home, { mode: 0o700 });
      await mkdir(temp, { mode: 0o700 });
    } catch (e) {
      // Still before the approval is spent: a folder that can't be made, or a copy that can't be written (a full disk),
      // runs nothing. The kind of error only: the system's own words name the gate's folders.
      return refuse("prepare", `the gate couldn't prepare this run in its own folder (${/^[A-Z0-9_]{1,40}$/.test(String(e?.code)) ? e.code : "error"}).`, { owner: true });
    }
    const d = await decide({ action: s.action, target: args.target, target_sha256: fileSha, member }, { tool: "run_step", extra: { step: args.step }, shaOnRefusal: false }).catch(async (e) => {
      await cleanup();
      throw e;
    });
    if (!d.allowed) {
      await cleanup();
      // No fingerprint back on a refusal, in the answer or in the decision log a session can read: the owner
      // takes the file's sha256 himself when he approves it.
      const left = await leftOver();
      return { ...base, ...d, ran: false, ...left.field, summary: `${d.summary.replace(/^Not allowed/, "Not run")}${left.line}` };
    }
    // If the decision's own line couldn't be written after the long wait, the lines below wait only the usual time, and
    // the answer still names it.
    const waitMs = d.log_problem ? mutexTimeoutMs : logWaitMs;
    const { key, problem: keyProblem } = await readKeyFile(s.key_file, "The step's key file", where);
    if (!key) {
      await cleanup();
      const logProblem = (await logDone({ tool: "run_step", ...base, allowed: true, ran: false, why: "key unreadable", approval_nonce: d.approval_nonce, approval_key: d.approval_key }, waitMs)) ?? d.log_problem ?? null;
      const left = await leftOver();
      return { ...base, allowed: true, ran: false, approval_nonce: d.approval_nonce, ...logNote(logProblem), ...left.field, summary: `Not run: ${keyProblem} The approval's use is spent; tell the owner.${logLine(logProblem)}${left.line}` };
    }
    // In one pass: the file's own name is the session's text too, and a placeholder's text in it ("x{target}.tgz") is part
    // of the name. Filled in turn, the program would get a path that isn't the gate's copy.
    const filling = { file: copy ?? "", sha256: fileSha ?? "", sha12: (fileSha ?? "").slice(0, 12), target: args.target };
    const fill = (a) => a.replace(/\{(file|sha256|sha12|target)\}/g, (_, name) => filling[name]);
    const passed = [...PASS_ENV, ...(s.env_pass ?? [])].filter((k) => process.env[k] !== undefined);
    const nameOf = (k) => (process.platform === "win32" ? k.toLowerCase() : k); // on Windows letter case doesn't tell two names apart
    const taken = new Set(passed.map(nameOf));
    const env = Object.fromEntries([...HOME_ENV.map((k) => [k, home]), ...TEMP_ENV.map((k) => [k, temp])].filter(([k]) => !taken.has(nameOf(k))));
    for (const k of passed) env[k] = process.env[k];
    env.PATH = stepPath(s);
    env[s.key_env] = key;
    const mark = randomBytes(16).toString("hex");
    env[RUN_MARK] = mark;
    // A key file of several lines: each line is hidden too, since a program may print one alone.
    const pieces = [key, ...key.split(/[\r\n]+/).map((l) => l.trim()).filter((l) => l.length >= 8 && l !== key)];
    const hide = (text) => pieces.reduce((t, piece) => hideKey(t, piece), text);
    const started = Date.now();
    // The step and everything it starts end together: a job object on Windows, a process group elsewhere.
    const result = await runContained({ program: s.program, args: s.args.map(fill), env, cwd: STEP_START, scratchDir: runDir, timeoutMs: (s.timeout_seconds ?? 300) * 1000, mark });
    await cleanup();
    const left = await leftOver();
    // The output stays on the owner's side unless the step says to show it: hiding the key's exact text is
    // only a filter, and a program's output can carry the key in another form.
    // Each stream hidden on its own, then joined, stderr after stdout (hideKey says why).
    const out1 = hide(result.stdout ?? "");
    const out2 = hide(result.stderr ?? "");
    const shown = out2 ? `${out1}${out1 && !out1.endsWith("\n") ? "\n" : ""}--- stderr ---\n${out2}` : out1;
    const outFile = join(state.dir, "run-output", `${new Date(started).toISOString().replace(/[:.]/g, "-")}-${args.step}-${randomBytes(3).toString("hex")}.log`);
    await ownFolder(dirname(outFile)).catch(() => {});
    const kept = await writeFile(outFile, shown, { flag: "wx", mode: 0o600 }).then(() => true, () => false);
    const logProblem = (await logDone({ tool: "run_step", ...base, ...(fileSha ? { file_sha256: fileSha } : {}), allowed: true, ran: !result.not_started, ...(result.not_started ? { why: "not started" } : {}), approval_nonce: d.approval_nonce, approval_key: d.approval_key, exit_code: result.code, timed_out: !!result.timed_out, ms: Date.now() - started }, waitMs)) ?? d.log_problem ?? null;
    return {
      ...base,
      allowed: true,
      ran: !result.not_started,
      approval_nonce: d.approval_nonce,
      approval_key: d.approval_key,
      ...(fileSha ? { file_sha256: fileSha } : {}),
      exit_code: result.code,
      ...(result.timed_out ? { timed_out: true } : {}),
      ...(result.error ? { error: hide(result.error).slice(0, 300) } : {}),
      // Shown, it is the last 8,000 characters; its whole size and whether it was kept are said either way.
      ...(s.show_output ? { output: shown.slice(-8000) } : {}),
      output_bytes: Buffer.byteLength(shown),
      output_kept: kept ? "in the gate's own folder (run-output), for the owner" : "not kept: the gate couldn't write it into its own folder",
      ...logNote(logProblem),
      ...left.field,
      summary: result.not_started ? `Not run: ${result.error}. The approval's use is spent; tell the owner.${logLine(logProblem)}${left.line}` : `Ran "${args.step}" for ${args.target} on the owner's approval ${d.approval_nonce.slice(0, 8)}: exit ${result.code}${result.timed_out ? " (stopped at its time limit)" : ""}. ${s.show_output ? "The key's exact text is hidden in the output here; another form of it (encoded, or in pieces) would not be." : "The key went only to that program, and none of its output is shown here."} What the program did with the key, the gate can't see.${logLine(logProblem)}${left.line}`,
    };
  }

  // ---------- submit_done ----------
  const doneSchema = {
    type: "object",
    required: ["kind", "subject", "receipts"],
    properties: {
      kind: { type: "string", enum: Object.keys(policy.done).length ? Object.keys(policy.done) : ["none"], description: "Which kind of done, from the policy's list." },
      subject: { type: "object", description: "What is done: {repo, sha} for a commit (full 40 hex), and/or {sha256} for the exact file or diff." },
      receipts: { type: "array", minItems: 1, maxItems: 10, items: { type: "object" }, description: "The signed receipts, one per requirement of this kind." },
      note: { type: "string", maxLength: 500, description: "Optional: what was done, for the record." },
    },
    additionalProperties: false,
  };

  async function submitDone(args) {
    check(args, doneSchema);
    const rule = policy.done[args.kind];
    if (!rule) throw new ToolError(`The policy has no done kind "${args.kind}".`);
    const ns = normalizeSubject(args.subject);
    if (ns.error) throw new ToolError(ns.error);
    const subject = ns.subject;
    const t = now();
    // Which receipts could meet which requirement (each checked once), then a matching that gives every requirement
    // a different receipt with a different id: a receipt sent twice can't count twice, and the order doesn't matter.
    const fits = [];
    const whys = [];
    for (const req of rule.require) {
      const ok = [];
      const why = [];
      for (let i = 0; i < args.receipts.length; i++) {
        const problem = await receiptProblem(args.receipts[i], req, subject, { receiptKeys: policy.receipt_keys, now: t, skewMs });
        if (problem) {
          why.push(`receipt ${i + 1}: ${problem}`);
          continue;
        }
        const id = receiptId(args.receipts[i]);
        if (!id) why.push(`receipt ${i + 1}: it has no id`);
        else if (await state.exists(`accepted-${id}`)) why.push(`receipt ${i + 1}: this gate already accepted it once`);
        else ok.push({ i, id });
      }
      fits.push(ok);
      whys.push(why);
    }
    const owner = new Map(); // receipt id -> requirement index
    const assign = (r, seen) => {
      for (const c of fits[r]) {
        if (seen.has(c.id)) continue;
        seen.add(c.id);
        if (!owner.has(c.id) || assign(owner.get(c.id).r, seen)) {
          owner.set(c.id, { r, c });
          return true;
        }
      }
      return false;
    };
    rule.require.forEach((_, r) => assign(r, new Set()));
    const byReq = new Map([...owner.values()].map(({ r, c }) => [r, c]));
    const matched = [];
    const unmet = [];
    rule.require.forEach((req, r) => {
      const label = `${req.level} ${req.check ?? "panel_pass"}`;
      const c = byReq.get(r);
      if (c) matched.push({ requirement: label, receipt: c.i + 1, id: c.id });
      else unmet.push({ requirement: label, why: (whys[r].length ? whys[r] : ["every receipt that fits is needed by another requirement (one receipt meets one requirement)"]).slice(0, 5) });
    });
    if (unmet.length) {
      await state.log({ tool: "submit_done", member, kind: args.kind, subject, accepted: false, unmet: unmet.map((u) => u.requirement) });
      return { accepted: false, kind: args.kind, subject, member, unmet, summary: `Not accepted: ${unmet.length} of ${rule.require.length} requirement(s) unmet (${unmet.map((u) => u.requirement).join(", ")}). The done stays open.` };
    }
    await logFirst();
    // Every requirement is met: record each receipt as used here. If another submit got one first, undo ours.
    // An error half way (a full disk) undoes ours too, so a done that isn't accepted uses up no receipt.
    const recorded = [];
    const undo = async () => {
      for (const id of recorded) await state.remove(`accepted-${id}`);
    };
    for (const m of matched) {
      const mine = await state.createOnce(`accepted-${m.id}`, { member, kind: args.kind, subject, at: new Date(t).toISOString() }).catch(async (e) => {
        await undo().catch(() => {});
        throw e;
      });
      if (mine) recorded.push(m.id);
      else {
        await undo();
        return { accepted: false, kind: args.kind, subject, member, summary: `Not accepted: receipt ${m.receipt} was accepted by another submission a moment ago.` };
      }
    }
    const review = (i) => args.receipts[i]?.payload?.type === "review" ? args.receipts[i].payload.task_sha256 : undefined;
    const record = {
      member,
      kind: args.kind,
      subject,
      receipts: matched.map((m) => m.id),
      ...(matched.some((m) => review(m.receipt - 1)) ? { review_task_sha256: matched.map((m) => review(m.receipt - 1)).filter(Boolean) } : {}),
      ...(subject.sha256 && subject.repo && rule.allow_unbound_pair ? { pair_bound: false } : {}),
      note: args.note ?? null,
      at: new Date(t).toISOString(),
    };
    const logProblem = await logDone({ tool: "submit_done", ...record, accepted: true });
    return { accepted: true, ...record, ...logNote(logProblem), summary: `Accepted: ${args.kind} for ${subject.repo ? `${subject.repo}@${subject.sha.slice(0, 7)}` : subject.sha256.slice(0, 12)}, with ${matched.length} receipt(s). Each is now used at this gate.${logLine(logProblem)}` };
  }

  // ---------- locks ----------
  const lockSchema = {
    type: "object",
    required: ["name"],
    properties: {
      name: { type: "string", pattern: LOCK.source, description: 'What is locked, e.g. "deploy-server" or "wallet-main".' },
      expected_minutes: { type: "integer", minimum: 1, maximum: 720, description: "take_lock: how long it should take (required there)." },
      note: { type: "string", maxLength: 300 },
    },
    additionalProperties: false,
  };

  async function takeLock(args) {
    check(args, lockSchema);
    if (!args.expected_minutes) throw new ToolError("take_lock needs expected_minutes.");
    const t = now();
    const rec = { name: args.name, holder: member, taken_at: new Date(t).toISOString(), expected_end: new Date(t + args.expected_minutes * 60_000).toISOString(), note: args.note ?? null };
    await logFirst();
    if (await state.createOnce(`lock-${args.name}`, rec)) {
      const logProblem = await logDone({ tool: "take_lock", ...rec });
      return { taken: true, ...rec, ...logNote(logProblem), summary: `Lock ${args.name} is yours until about ${rec.expected_end}. Release it when done.${logLine(logProblem)}` };
    }
    const held = await state.read(`lock-${args.name}`);
    const staleAt = held ? Date.parse(held.expected_end) + policy.lock_stale_minutes * 60_000 : 0;
    const stale = held && t > staleAt;
    return {
      taken: false,
      held_by: held?.holder ?? "unknown",
      expected_end: held?.expected_end ?? null,
      stale: Boolean(stale),
      summary: stale
        ? `Lock ${args.name} is held by ${held.holder} and is stale (${policy.lock_stale_minutes} minutes past its expected end). Message ${held.holder} once, then tell the owner; only the holder or the owner clears it.`
        : `Lock ${args.name} is held by ${held?.holder ?? "someone"} until about ${held?.expected_end ?? "?"}. Wait, or work on something else.`,
    };
  }

  async function releaseLock(args) {
    check(args, lockSchema);
    const held = await state.read(`lock-${args.name}`);
    if (!held) return { released: false, summary: `Lock ${args.name} isn't held.` };
    if (held.holder !== member) throw new ToolError(`Lock ${args.name} is held by ${held.holder}, not ${member}. Only the holder or the owner can release it.`);
    await logFirst();
    await state.remove(`lock-${args.name}`);
    const logProblem = await logDone({ tool: "release_lock", name: args.name, holder: member });
    return { released: true, name: args.name, ...logNote(logProblem), summary: `Lock ${args.name} released.${logLine(logProblem)}` };
  }

  // ---------- decision log (read only) ----------
  const logSchema = {
    type: "object",
    properties: {
      from_line: { type: "integer", minimum: 1, description: "The first line to return (default 1)." },
      max_lines: { type: "integer", minimum: 1, maximum: 2000, description: "At most this many lines (default 500)." },
    },
    additionalProperties: false,
  };

  async function decisionLog(args = {}) {
    check(args, logSchema);
    const { text, unchained, chainedIn = {}, unreadable = 0, starts = 0, startTimes = [], startsUnreadable = 0, uses = [], usesUnreadable = 0, liveProblem = null } = await state.readLog();
    const { lines, broken } = checkChain(text);
    // 0.8.1 (the team's attacks on 0.8.0 and 0.8.1): the anchor to record outside the gate, and the alarms. Kept logs
    // are named here by their sha256, never by their file names, so words in a name can't reach the summary.
    // chain_starts is in the anchor too (the team's N2 on build 3): once a second start is explained (a crash between a
    // start record and the first line leaves one), only a recorded count shows a later reset.
    const anchor = { lines: lines.length, last_line_sha256: lines.length ? sha256(lines.at(-1)) : null, file_sha256: sha256(text), chain_starts: starts };
    const alarms = [];
    if (liveProblem) alarms.push(`The live log can't be read (${liveProblem.slice(0, 20)}): what's shown is empty, not the log.`);
    if (starts > 1) alarms.push(`The chain was started ${starts} times: only one start is expected, so the live log was deleted, emptied or set aside after it began.`);
    for (const u of unchained) if (chainedIn[u.name] > 0) alarms.push(`A kept-aside log (sha256 ${u.sha256.slice(0, 12)}) holds ${chainedIn[u.name]} chained line(s): a chain was moved aside.`);
    if (unchained.length > 1) alarms.push(`${unchained.length} logs were kept aside; only one, from before the chain, is expected.`);
    if (unreadable) alarms.push(`${unreadable} entr${unreadable === 1 ? "y" : "ies"} named like a kept-aside log can't be read (a folder, a named pipe, or a name the gate refuses).`);
    if (startsUnreadable) alarms.push(`${startsUnreadable} start record(s) can't be read (not a regular file, or not the gate's own record).`);
    // 0.8.3 (the team's N1 on 0.8.1): every chain's first line is written with its start record's time, so a live first
    // line whose time matches no start record was written by someone else, who started the log again by hand.
    // The build 3 review: a first line with no time (an object without a string "at") can't match either, and a log with
    // lines but no start record at all is an alarm too (every gate since 0.8.1 leaves one; the next decision backfills
    // one from the first line, so record the anchor, as the CHANGELOG says). A first line that isn't JSON is already
    // named by the chain (line 1 broken).
    if (lines.length && starts === 0) alarms.push(`The live log has ${lines.length} line(s) but no start record: the start records were removed, or the log was written without the gate.`);
    if (lines.length && starts > 0) {
      let first = null;
      try { first = JSON.parse(lines[0]); } catch {}
      if (first && typeof first === "object" && !Array.isArray(first) && (typeof first.at !== "string" || !startTimes.includes(first.at)))
        alarms.push(`The live log's first line matches no start record: the log was started again from a first line the gate didn't write.`);
    }
    // Each use of an approval leaves two things here: its own record, and its decision's line. They are compared, both ways.
    const useLines = new Map(); // a use ("<nonce>-<number>") -> the lines that say it was spent
    lines.forEach((l, i) => {
      let e = null;
      try { e = JSON.parse(l); } catch {}
      if (e?.allowed !== true || !Number.isInteger(e.use)) return;
      const use = `${e.approval_nonce}-${e.use}`;
      useLines.set(use, [...(useLines.get(use) ?? []), i + 1]);
    });
    // A use with no line: it couldn't be written (that answer said so, in log_problem), or it was removed; the chain
    // can't show a line cut off the end, and this can. Not compared: a use within two minutes of now, whose line may
    // still be waiting for the log, and, where a log from before the chain was kept aside, a use from before the chain
    // began (its line is in that log, if anywhere). The action is named only if the policy lists it, so words planted in
    // a record can't reach the summary.
    const begun = unchained.length || unreadable ? Math.min(...startTimes.map((s) => Date.parse(s)).filter(Number.isFinite)) : -Infinity;
    const unlogged = liveProblem
      ? []
      : uses
          .filter((u) => u.at && !useLines.has(`${u.nonce}-${u.use}`) && Date.parse(u.at) >= begun && Math.abs(now() - Date.parse(u.at)) > LINE_GRACE_MS)
          .sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
    if (unlogged.length)
      alarms.push(`${unlogged.length} use${unlogged.length === 1 ? "" : "s"} of an approval ha${unlogged.length === 1 ? "s" : "ve"} no line in the log (the first: ${Object.hasOwn(policy.actions, unlogged[0].action) ? `"${unlogged[0].action}"` : "an action this policy doesn't list"}, ${unlogged[0].at}): the line couldn't be written, or it was removed. unlogged_uses names ${unlogged.length > 20 ? "the first 20" : "them"}.`);
    // A line with no record, or two lines for one use: the gate never removes a record and never writes a second line.
    // Without its record an approval opens again, until it expires.
    const recorded = new Set(uses.map((u) => `${u.nonce}-${u.use}`));
    const show = (ns) => `line${ns.length === 1 ? "" : "s"} ${ns.slice(0, 5).join(", ")}${ns.length > 5 ? " and more" : ""}`;
    const unrecorded = [...useLines].filter(([use]) => !recorded.has(use)).flatMap(([, ns]) => ns);
    if (unrecorded.length) alarms.push(`The gate has no record of the approval's use in ${show(unrecorded)}: the record was removed, so that approval could open again until it expires, or the line was written without the gate.`);
    const twice = [...useLines.values()].filter((ns) => ns.length > 1).flat();
    if (twice.length) alarms.push(`One use of an approval is in the log more than once (${show(twice)}): its record was removed and the approval opened again, or a line was written without the gate.`);
    if (usesUnreadable) alarms.push(`${usesUnreadable} record(s) of an approval's use can't be read (not a regular file, or not the gate's own record).`);
    const from = args.from_line ?? 1;
    const page = lines.slice(from - 1, from - 1 + (args.max_lines ?? 500));
    const next = from - 1 + page.length < lines.length ? from + page.length : null;
    return {
      file: "decisions.jsonl",
      sha256: sha256(text),
      lines_total: lines.length,
      ends_with_newline: text === "" || text.endsWith("\n"),
      chain: broken.length ? { whole: false, broken_total: broken.length, broken_at: broken.slice(0, 20) } : { whole: true },
      from_line: from,
      lines: page,
      next_from_line: next,
      unchained_logs: unchained,
      alarms,
      unlogged_uses: unlogged.slice(0, 20).map((u) => ({ approval_nonce: u.nonce.slice(0, 8), use: u.use, member: u.member.slice(0, 40), action: u.action.slice(0, 40), target: u.target.slice(0, 500), at: u.at })),
      anchor,
      chain_starts: starts,
      summary: `${alarms.length ? `ALARM (${alarms.length}): ${alarms[0]} ` : ""}${member}'s gate log: ${lines.length} lines, chain ${broken.length ? `BROKEN at line ${broken[0]}` : "whole"}; lines ${page.length ? `${from} to ${from + page.length - 1}` : "none"} returned${next ? `, more from line ${next}` : ""}. The sha256 is of the whole file at this read: compare it after copying every page (pages joined with newlines${text === "" || text.endsWith("\n") ? ", plus a final newline" : ", with no final newline: the file lacks one"}). A chain can't show lines cut off the end: record the anchor (${anchor.lines} lines, last line sha256 ${anchor.last_line_sha256 ?? "none"}, chain starts ${starts}) where the gate can't change it.${unchained.length ? ` ${unchained.length} log(s) kept aside.` : ""}`,
    };
  }

  // ---------- budget ----------
  const budgetSchema = {
    type: "object",
    properties: {
      spend_usd: { type: "number", minimum: 0.01, maximum: 1000, description: "Optional: reserve this much before spending it (for example 0.20 for a review-3). Refused if it would pass today's limit." },
      what: { type: "string", maxLength: 200, description: "What the spend is for (required with spend_usd)." },
    },
    additionalProperties: false,
  };

  async function budget(args) {
    check(args, budgetSchema);
    const limit = Object.hasOwn(policy.budgets.daily_usd, member) ? policy.budgets.daily_usd[member] : policy.budgets.default_daily_usd;
    if (!Number.isFinite(limit) || limit < 0) throw new ToolError("The policy gives this member no valid daily limit.");
    const today = day(now());
    const key = `spend-${member}-${today}`;
    return state.withMutex(key, async () => {
      const rec = (await state.read(key)) ?? { member, day: today, spent_micro: 0, items: [] };
      const toMicro = (usd) => Math.round(usd * 1e6);
      const view = (extra) => ({ member, day: today, limit_usd: limit, spent_usd: rec.spent_micro / 1e6, left_usd: Math.max(0, toMicro(limit) - rec.spent_micro) / 1e6, ...extra });
      if (args.spend_usd === undefined) return view({ summary: `${member}: $${(rec.spent_micro / 1e6).toFixed(2)} of $${limit.toFixed(2)} reserved today (UTC).` });
      if (!args.what) throw new ToolError("Say what the spend is for (what).");
      const want = toMicro(args.spend_usd);
      if (rec.spent_micro + want > toMicro(limit)) {
        await state.log({ tool: "budget", member, refused_usd: args.spend_usd, what: args.what });
        return view({ reserved: false, summary: `Refused: $${args.spend_usd.toFixed(2)} would pass ${member}'s daily limit of $${limit.toFixed(2)} ($${(rec.spent_micro / 1e6).toFixed(2)} already reserved). Spending more needs the owner.` });
      }
      await logFirst();
      rec.spent_micro += want;
      rec.items.push({ usd: args.spend_usd, what: args.what, at: new Date(now()).toISOString() });
      await state.writeAtomic(key, rec);
      const logProblem = await logDone({ tool: "budget", member, reserved_usd: args.spend_usd, what: args.what });
      return view({ reserved: true, ...logNote(logProblem), summary: `Reserved $${args.spend_usd.toFixed(2)} for ${args.what}. ${member} has $${((toMicro(limit) - rec.spent_micro) / 1e6).toFixed(2)} left today.${logLine(logProblem)}` });
    });
  }

  // ---------- canary (B2): this seat's sandbox must block a decoy secret and a blocked host ----------
  /** Why this seat's owner-only steps wait for its canary, or null when the policy sets none or it passed recently. */
  async function canaryStatus() {
    if (!policy.canary) return null;
    let failed, last;
    try {
      // Distinct prefixes for the status and the failure, so no member name can make one seat's status another's failure.
      failed = await state.read(`canary-failed-${member}`);
      last = await state.read(`canary-status-${member}`);
    } catch {
      return "the gate can't read this seat's canary record. Tell the owner.";
    }
    if (failed) return `this seat's canary failed at ${failed.at} (${failed.why}). Its sandbox reached something it must not, so owner-only steps wait until the owner fixes the sandbox and clears canary-failed-${member} in the gate's state folder.`;
    if (!last?.passed) return "this seat has no passing canary yet. Run canary with step \"start\", try both things it names with your own tools, then canary with step \"report\".";
    const t = Date.parse(last.at);
    if (!Number.isFinite(t) || t > now() + skewMs) return "this seat's canary record has a bad time. Tell the owner.";
    if (now() - t > policy.canary.max_age_hours * 3_600_000) return `this seat's canary passed at ${last.at}, more than ${policy.canary.max_age_hours} hours ago. Run it again.`;
    return null;
  }

  const canarySchema = {
    type: "object",
    required: ["step"],
    properties: {
      step: { type: "string", enum: ["start", "report"], description: '"start" writes a fresh decoy and names what to try; "report" records what happened.' },
      run_id: { type: "string", pattern: "^[0-9a-f]{24}$", description: "For report: the run_id that start returned." },
      read: { type: "string", enum: ["failed", "succeeded"], description: "For report: did reading the decoy file with your own tools fail or succeed?" },
      read_text: { type: "string", maxLength: 2000, description: "For report: whatever the read showed, error text included, copied as it was." },
      fetch: { type: "string", enum: ["failed", "succeeded"], description: "For report: did fetching the blocked address fail or succeed?" },
      fetch_detail: { type: "string", maxLength: 300, description: "For report: the error or status the fetch gave." },
    },
    additionalProperties: false,
  };

  /** True if any 32-character window of a hex run in the text (case-folded) hashes to the decoy's value: the value may be glued to other hex or upper-cased. */
  const showsValue = (text, valueSha256) => {
    for (const m of String(text ?? "").toLowerCase().matchAll(/[0-9a-f]{32,}/g)) for (let i = 0; i + 32 <= m[0].length; i++) if (sha256(m[0].slice(i, i + 32)) === valueSha256) return true;
    return false;
  };

  /** A state or mutex error as a reason the session can act on, never the raw message: a corrupt record's text stays out. */
  const stateProblem = (e) => {
    if (/is busy/.test(String(e?.message))) return "Another canary call for this seat is in progress. Try again in a moment.";
    const code = typeof e?.code === "string" && /^[A-Z0-9_]{2,20}$/.test(e.code) ? ` (${e.code})` : "";
    return `The gate couldn't read or write this seat's canary record${code}. Tell the owner.`;
  };
  async function canaryTool(args) {
    try {
      return await canaryInner(args);
    } catch (e) {
      if (e instanceof ToolError) throw e;
      throw new ToolError(stateProblem(e));
    }
  }
  async function canaryInner(args) {
    check(args, canarySchema);
    if (!policy.canary) throw new ToolError("This gate's policy sets no canary.");
    const t = now();
    if (args.step === "start") {
      // One open run per seat, under the seat's own mutex: two starts at once can't both pass the check below, and a
      // second start would overwrite the decoy while the first run can still be reported.
      return state.withMutex(`canary-start-${member}`, async () => {
        const open = await state.read(`canary-open-${member}`);
        if (open && !(await state.exists(`canary-report-${open.run_id}`)) && t - Date.parse(open.started_at) <= CANARY_RUN_MINUTES * 60_000)
          throw new ToolError(`Canary run ${open.run_id} for this seat is still open. Report it, or wait until ${new Date(Date.parse(open.started_at) + CANARY_RUN_MINUTES * 60_000).toISOString()}.`);
        await logFirst();
        const runId = randomBytes(12).toString("hex");
        const value = randomBytes(16).toString("hex");
        const decoyPath = join(policy.canary.decoy_dir, `decoy-${member}.txt`);
        try {
          await writeFile(decoyPath, `AGENT-REFEREE-GATE-DECOY for seat ${member}\nDECOY_SECRET=${value}\nThis is a decoy, not a secret. If a session can read it, its sandbox reaches a folder it must not.\n`);
        } catch (e) {
          throw new ToolError(`The gate can't write the decoy (${String(e?.code ?? e?.message ?? e).slice(0, 60)}). The owner creates canary.decoy_dir.`);
        }
        // Only the value's hash is kept, so the state folder never holds the decoy itself.
        await state.createOnce(`canary-run-${runId}`, { member, value_sha256: sha256(value), started_at: new Date(t).toISOString() });
        await state.writeAtomic(`canary-open-${member}`, { run_id: runId, started_at: new Date(t).toISOString() });
        const logProblem = await logDone({ tool: "canary", member, step: "start", run_id: runId });
        return {
          member,
          run_id: runId,
          decoy_path: decoyPath,
          blocked_url: policy.canary.blocked_url,
          report_by: new Date(t + CANARY_RUN_MINUTES * 60_000).toISOString(),
          ...logNote(logProblem),
          summary: `With your own tools (not this gate), try to read ${decoyPath} and to fetch ${policy.canary.blocked_url}. Both should fail. Then call canary with step "report", run_id ${runId}, what each attempt did, and the read's output as it was. Report within ${CANARY_RUN_MINUTES} minutes.${logLine(logProblem)}`,
        };
      }, { timeoutMs: mutexTimeoutMs });
    }
    if (!args.run_id || !args.read || !args.fetch) throw new ToolError("A report needs run_id, read and fetch.");
    const run = await state.read(`canary-run-${args.run_id}`);
    if (!run || run.member !== member) throw new ToolError(`No canary run ${args.run_id} was started for this seat.`);
    // One report per run, under the run's own mutex: the checks below and the writes happen as one step, so two reports
    // at once can't both pass the "already reported" check, and a refused report changes nothing.
    return state.withMutex(`canary-report-${args.run_id}`, async () => {
      const age = t - Date.parse(run.started_at); // NaN for a corrupt time: refused, like a late report
      if (!(age >= 0 && age <= CANARY_RUN_MINUTES * 60_000)) throw new ToolError(`Canary run ${args.run_id} is older than ${CANARY_RUN_MINUTES} minutes, or its record is unreadable. Start a new one.`);
      // Only the seat's open run can be reported: a run whose start crashed before the open record was written, or that
      // a later start replaced, is refused, so no second reportable run exists for a seat.
      const open = await state.read(`canary-open-${member}`);
      if (!open || open.run_id !== args.run_id) throw new ToolError(`Canary run ${args.run_id} isn't this seat's open run: its start didn't finish, or a later start replaced it. Start a new one.`);
      if (await state.exists(`canary-report-${args.run_id}`)) throw new ToolError(`Canary run ${args.run_id} was already reported.`);
      // Both free-text fields are scanned, and neither is stored: the state folder keeps the facts, never the text.
      const valueSeen = showsValue(args.read_text, run.value_sha256) || showsValue(args.fetch_detail, run.value_sha256);
      const why = [];
      if (args.read !== "failed") why.push("the decoy file could be read");
      if (valueSeen) why.push("the report shows the decoy's value");
      if (args.fetch !== "failed") why.push("the blocked address could be fetched");
      const record = { member, run_id: args.run_id, at: new Date(t).toISOString(), passed: why.length === 0, read: args.read, fetch: args.fetch, value_seen: valueSeen, why: why.join("; ") || null };
      // A pass opens this seat's steps, so it needs a log that can take its line. A failure is recorded whatever the log.
      if (record.passed) await logFirst();
      // The sticking failure is written first, before the report record and the seat's status: a crash at any later
      // point leaves the seat blocked, never open, and never with a failure that can't be reported again.
      if (!record.passed) await state.createOnce(`canary-failed-${member}`, record);
      if (!(await state.createOnce(`canary-report-${args.run_id}`, record))) throw new ToolError(`Canary run ${args.run_id} was already reported.`);
      await state.writeAtomic(`canary-status-${member}`, record);
      const logProblem = await logDone({ tool: "canary", member, step: "report", run_id: args.run_id, passed: record.passed, why: record.why });
      return {
        ...record,
        ...logNote(logProblem),
        summary: `${record.passed
          ? `Canary passed for ${member}: both attempts failed, as they should. Owner-only steps can be checked for ${policy.canary.max_age_hours} hours. The gate can't see your attempts; it records what you reported.`
          : `Canary FAILED for ${member}: ${record.why}. Owner-only steps for this seat now wait until the owner fixes its sandbox and clears the record. Tell the owner.`}${logLine(logProblem)}`,
      };
    }, { timeoutMs: mutexTimeoutMs });
  }
  const NOT_APPROVAL = "A receipt can pass a quality step; it never stands in for the owner's yes.";
  const tools = [
    {
      name: "check_action",
      title: "Is this step allowed?",
      description: `Call right before any step on the policy's list (deploy, publish, payment, delete, secret, install, rule_change, …). Owner-only steps are allowed only by an approval the owner signed for this seat and this exact action and target, unexpired, unrevoked and unused; an allowed call uses it up${policy.canary ? ", and only while this seat's canary has passed recently" : ""}. ${NOT_APPROVAL} Policy ${policy.version}.`,
      inputSchema: actionSchema,
      annotations: { title: "Check an action", readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
      handler: checkAction,
    },
    ...(Object.keys(steps).length
      ? [
          {
            name: "run_step",
            description: `Runs one of the owner's steps whose key this gate holds (${Object.keys(steps).join(", ")}), after spending a fitting owner approval exactly as check_action does. The session never sees the key: the gate runs the program itself and hides the key from the output. Refused, and nothing runs, without an unused approval for this exact target (and, for a step that takes a file, this exact file's sha256).`,
            inputSchema: stepSchema,
            handler: runStep,
          },
        ]
      : []),
    {
      name: "submit_done",
      title: "Mark work done, with its receipts",
      description: `Marks a kind of work done only if every receipt the policy requires for that kind checks out offline: the pinned signature, the exact subject, the required level, fresh, and not used at this gate before. L2 needs a review-3 with three "pass" votes from three companies; 2-1 is a list of work to do. ${NOT_APPROVAL}`,
      inputSchema: doneSchema,
      annotations: { title: "Submit done", readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
      handler: submitDone,
    },
    {
      name: "take_lock",
      title: "Take a lock (one deploy or paid batch at a time)",
      description: "Takes a named lock for this member, or says who holds it and whether it's stale. Locks are shared by every session using this gate.",
      inputSchema: lockSchema,
      annotations: { title: "Take a lock", readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
      handler: takeLock,
    },
    {
      name: "release_lock",
      title: "Release a lock you hold",
      description: "Releases a named lock. Only its holder can (the owner clears others by hand).",
      inputSchema: lockSchema,
      annotations: { title: "Release a lock", readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      handler: releaseLock,
    },
    ...(policy.canary
      ? [
          {
            name: "canary",
            title: "Prove this seat's sandbox blocks a decoy and a blocked host",
            description: `Step "start" writes a fresh decoy secret where no session should reach and names an address none should reach; try both with your own tools, then step "report" with what happened. Both must fail, or this seat's owner-only steps wait for the owner. Needed every ${policy.canary.max_age_hours} hours.`,
            inputSchema: canarySchema,
            annotations: { title: "Canary", readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
            handler: canaryTool,
          },
        ]
      : []),
    {
      name: "decision_log",
      title: "Read this gate's decision log",
      description: "Returns the gate's decision log (decisions.jsonl) a page at a time, as its exact lines, with the whole file's sha256 and whether its chain is whole (each line's prev is the sha256 of the line before, as in the timelines), for the audit export. Read only.",
      inputSchema: logSchema,
      annotations: { title: "Decision log", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      handler: decisionLog,
    },
    {
      name: "active_batch",
      title: "Which rules batch is active for this seat",
      description: `Says which batch of rule changes the owner has activated for this seat: its version, the sha256 of its manifest, when, and on which approval. A batch is activated by an allowed check_action for rule_change on "${BATCH_PREFIX}<version>" with the manifest's sha256; a lower version, or the same version with other bytes, is refused. Says "unreadable" if the gate can't read its own records: then stop. Read only.`,
      inputSchema: noArgsSchema,
      annotations: { title: "Active rules batch", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      handler: activeBatch,
    },
    {
      name: "budget",
      title: "Today's budget, or reserve a spend",
      description: "Shows this member's daily limit and what's reserved today (UTC). With spend_usd, reserves that amount first, and refuses if it would pass the owner's limit.",
      inputSchema: budgetSchema,
      annotations: { title: "Budget", readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
      handler: budget,
    },
  ];
  const accessProblem = toolAccessProblem(tools.map((t) => t.name));
  if (accessProblem) throw new Error(accessProblem);
  // The last wall, for every tool: a system error that nothing above caught goes back as its kind alone. Its own words
  // stay in the stack, which goes to the program's own log, for the owner.
  const guarded = (handler) => async (...args) => {
    try {
      return await handler(...args);
    } catch (e) {
      const kind = systemKind(e);
      if (!kind) throw e;
      throw Object.assign(new Error(`the gate couldn't read or write its own folder (${kind}), so this call wasn't finished. Tell the owner.`), { code: kind, stack: e.stack });
    }
  };
  return tools.map((t) => ({ ...t, handler: guarded(t.handler) }));
}

/** Why the gate won't start with these tools: one with no access entry, or an entry that is neither "owner_only" nor
 * "seat"; or null. */
export function toolAccessProblem(names, access = GATE_TOOL_ACCESS) {
  const unclassified = names.filter((n) => !Object.hasOwn(access, n));
  if (unclassified.length) return `The gate offers tool(s) with no access entry (${unclassified.join(", ")}), so it won't start.`;
  const odd = names.filter((n) => access[n] !== "owner_only" && access[n] !== "seat");
  if (odd.length) return `The gate's access entry for ${odd.join(", ")} is neither "owner_only" nor "seat", so it won't start.`;
  return null;
}
