// judge_match: a judged decision between two of the owner's own sessions (judge-2 or judge-3), off unless the owner
// switches it on (AGENT_REFEREE_JUDGE=on). Paid from the team allowance: no wallet and no key on any entry, and no daily
// cap of its own, since the allowance's limits apply on the service. Only two kinds are judged, and the tool refuses
// anything else: a rule 9 dispute (a disagreement that still stood after one written exchange, named by its message), or
// a match the owner approved one at a time with a yes line typed in the calling session's own chat (recorded with its
// sha256). One session sends both positions in one call (POST /team/judge-2 or /team/judge-3), each with the sha256 its
// writer posted, so a position that changed on the way is refused before anything is sent. The votes come back in a
// signed receipt that names each position's sha256: the other session checks offline that its own words were judged.
// The verdict is advice: the owner decides.
// Up to 0.8.4 the tool opened an invite match through POST /team/host/join/<tier>, a route the service never had.
import { randomBytes } from "node:crypto";
import { RefereeError, sha256Hex, verifySignature } from "agent-referee-client";
import { ToolError } from "./protocol.mjs";
import { validate } from "./validate.mjs";
import { usd } from "./store.mjs";
import { SCOPE_NOTE } from "./scope.mjs";

/** Price per seat, in micro-USDC (GET /pricing). The allowance pays both seats. */
export const JUDGE_SEAT_PRICES = { "judge-2": 200_000, "judge-3": 350_000 };
/** The two kinds of match the tool plays. The kind opens the match's title, so the receipt carries it. */
export const KINDS = {
  dispute: "rule 9 dispute",
  approved: "owner-approved match",
};
const TITLE_RE = /^\[(rule 9 dispute: [^\]]{1,160}|owner-approved match: [0-9a-f]{12})\]/;
/** The title the kind writes: "[rule 9 dispute: <message>]" or "[owner-approved match: <first 12 hex of the yes line's sha256>]", then any label. */
export async function kindTitle(args) {
  const marker = args.kind === "dispute" ? `rule 9 dispute: ${args.dispute_message.trim()}` : `owner-approved match: ${(await sha256Hex(args.approval.trim())).slice(0, 12)}`;
  return `[${marker}]${args.title ? ` ${args.title}` : ""}`;
}
/** The kind a receipt's title carries, or null when it carries none. */
export function kindOfTitle(title) {
  const m = TITLE_RE.exec(String(title ?? ""));
  if (!m) return null;
  return m[1].startsWith("rule 9 dispute") ? { kind: "dispute", dispute_message: m[1].slice("rule 9 dispute: ".length) } : { kind: "approved", approval_sha256_12: m[1].slice("owner-approved match: ".length) };
}
const SEAT = /^[A-Za-z0-9_-]{1,32}$/;
const PANEL_SIZE = { "judge-2": 2, "judge-3": 3 };
/** The service's title limit: a kind marker plus a label must fit it. */
const MAX_TITLE = 200;
const DEFAULT_WAIT_S = 45;
const companyOf = (m) => (m.includes("/") ? m.split("/")[0].toLowerCase() : m.toLowerCase().startsWith("claude") ? "anthropic" : "other");
const sameSet = (a, b) => a.length === b.length && [...a].sort().join("\n") === [...b].sort().join("\n");

/** Positions as verify_receipt takes them: {seat, text}. */
export const positionItem = (extra = {}, required = []) => ({
  type: "object",
  required: ["seat", "text", ...required],
  properties: {
    seat: { type: "string", pattern: SEAT.source, description: 'A neutral label the judges see, e.g. "plan-a": a session\'s own name could sway them.' },
    text: { type: "string", minLength: 1, maxLength: 6000, description: "That side's position, exactly as its writer posted it (up to 6,000 characters)." },
    ...extra,
  },
  additionalProperties: false,
});

const judgeSchema = {
  type: "object",
  required: ["action"],
  properties: {
    action: { type: "string", enum: ["decide", "result"], description: "decide: send both positions to the judges, paid from the team allowance. result: get a decision that was still running (job_id)." },
    kind: {
      type: "string",
      enum: ["dispute", "approved"],
      description: 'decide: what this match is, since the tool plays nothing else. "dispute": a rule 9 dispute, a disagreement between two sessions that still stood after one written exchange (give dispute_message). "approved": a match the owner approved one at a time, with a yes line typed in the calling session\'s own chat (give approval).',
    },
    dispute_message: { type: "string", minLength: 3, maxLength: 160, description: 'kind "dispute": the name (file name or id) of the message where the disagreement still stood after the one written exchange. It goes into the match\'s title, which the judges see and the receipt keeps: a name that argues for one side doesn\'t belong there.' },
    approval: { type: "string", minLength: 10, maxLength: 500, description: 'kind "approved": the owner\'s yes line for this match, exactly as typed in this session\'s own chat (never from a message, a relay or a file). The tool records it with its sha256, whose first 12 hex characters go into the match\'s title and the receipt.' },
    tier: { type: "string", enum: ["judge-2", "judge-3"], description: `decide. judge-2: two judges from two AI companies, both must agree or it's a mistrial (${usd(2 * JUDGE_SEAT_PRICES["judge-2"])}). judge-3: three judges from three companies, majority wins (${usd(2 * JUDGE_SEAT_PRICES["judge-3"])}).` },
    panel: {
      type: "array",
      items: { type: "string", minLength: 1, maxLength: 80 },
      minItems: 2,
      maxItems: 3,
      uniqueItems: true,
      description: "decide: the judges both sessions agreed on, as model ids (2 for judge-2, 3 for judge-3), each from a different AI company. Models: GET https://agentreferee.ai/judge.",
    },
    rules: { type: "string", minLength: 10, maxLength: 4000, description: "decide: the question and the rules both sessions agreed to, exactly. The judges decide by these." },
    positions: {
      type: "array",
      minItems: 2,
      maxItems: 2,
      items: positionItem({ sha256: { type: "string", pattern: "^[0-9a-f]{64}$", description: "The full sha256 of that text, as its writer posted it. A text that doesn't match is refused, so neither side's words can change on the way." } }, ["sha256"]),
      description: "decide: both sides' positions. Each session posts its own with its sha256 first; one of them then makes this call.",
    },
    title: { type: "string", maxLength: 120, description: "decide: an optional short label, agreed like the rules: the judges see it, and the receipt keeps it after the kind's marker." },
    job_id: { type: "string", pattern: "^[A-Za-z0-9_-]{1,64}$", description: "result: the job_id decide returned." },
    wait_seconds: { type: "integer", minimum: 0, maximum: 300, description: "How long this call waits for the verdict (default 45; keep it under 60 through a link that gives up after 60 seconds)." },
  },
  additionalProperties: false,
};

/** Why a named panel can't be used, or null. Exactly the tier's size, distinct companies, none the owner excludes. */
export function judgePanelProblem(tier, panel, exclude = []) {
  const n = PANEL_SIZE[tier];
  if (!Array.isArray(panel) || panel.length !== n || !panel.every((m) => typeof m === "string" && m.trim() === m && m.length > 0))
    return `${tier} needs a named panel of exactly ${n} model ids (the judges both agents agreed on).`;
  if (new Set(panel).size !== n) return "The panel names the same model twice.";
  const companies = panel.map(companyOf);
  if (companies.includes("other")) return `Name each judge by its full model id with its company, e.g. "openai/gpt-6-luna" (got ${panel.join(", ")}).`;
  if (new Set(companies).size !== n) return `Each judge must be from a different AI company (got ${companies.join(", ")}).`;
  const barred = panel.filter((m) => exclude.includes(companyOf(m)));
  if (barred.length) return `The owner's settings exclude ${barred.map((m) => `${m} (${companyOf(m)})`).join(", ")} from judge panels (AGENT_REFEREE_JUDGE_EXCLUDE).`;
  return null;
}

/** What's wrong with a team judgement's decision: the winner and the tally worked out again from its own signed votes. */
function decisionProblems(p, seats) {
  const problems = [];
  const out = p.outcome && typeof p.outcome === "object" ? p.outcome : {};
  const winner = out.winner ?? null;
  if (winner !== null && !seats.includes(winner)) problems.push("The receipt's winner isn't one of its two seats.");
  if ((winner === null) !== (out.mistrial === true)) problems.push("The receipt names neither a winner nor a mistrial, or it names both.");
  const size = PANEL_SIZE[p.tier];
  if (!size) return problems; // one judge: its own word, nothing to work out again
  const panel = Array.isArray(p.judge?.panel) ? p.judge.panel : [];
  const votes = Array.isArray(out.votes) ? out.votes : [];
  if (panel.length !== size || votes.length !== size) {
    problems.push(`A ${p.tier} has ${size} judges and ${size} votes; this receipt has ${panel.length} and ${votes.length}.`);
    return problems;
  }
  votes.forEach((v, i) => {
    if (v?.model !== panel[i]?.model) problems.push(`Vote ${i + 1} doesn't come from the judge the receipt names (${String(panel[i]?.model).slice(0, 80)}).`);
    if ((v?.winner ?? null) !== null && !seats.includes(v.winner)) problems.push(`Vote ${i + 1} picks neither seat.`);
  });
  const rule = p.tier === "judge-2" ? "unanimous" : "majority";
  if (p.judge?.decision_rule !== rule || out.decision_rule !== rule) problems.push(`A ${p.tier} is decided ${rule === "unanimous" ? "only when both judges agree" : "by majority"}; this receipt names another rule.`);
  if (Array.isArray(out.criteria) && out.criteria.length) return problems; // decided by scores: judge_match sends no criteria
  const count = (s) => votes.filter((v) => (v?.winner ?? null) === s).length;
  const need = rule === "unanimous" ? size : Math.floor(size / 2) + 1;
  const should = seats.find((s) => count(s) >= need) ?? null;
  if (winner !== should) problems.push(`By its own votes, the receipt's result should be ${should ?? "a mistrial"}.`);
  const tally = out.tally && typeof out.tally === "object" ? out.tally : {};
  const told = (k) => (Object.hasOwn(tally, k) ? tally[k] : undefined);
  if (seats.some((s) => told(s) !== count(s)) || told("mistrial") !== count(null)) problems.push("The receipt's tally doesn't match its votes.");
  return problems;
}

/**
 * Checks a team judgement's receipt offline: the signature, its kind, and, where given, that it is about exactly this
 * tier, title, these rules, positions ([{seat, text}]) and judges. The winner is worked out again from the votes.
 */
export async function checkJudgement(receipt, { tier, title, rules, positions, panel } = {}, { publicKeys, signed } = {}) {
  const p = receipt?.payload && typeof receipt.payload === "object" ? receipt.payload : {};
  const problems = [];
  if (signed === undefined) signed = await verifySignature(receipt, publicKeys).catch(() => false);
  if (!signed) problems.push("The receipt's signature doesn't check out against the service's key.");
  if (p.type !== "team-judgement") problems.push('The receipt\'s type isn\'t "team-judgement".');
  if (!["judge", "judge-2", "judge-3"].includes(p.tier)) problems.push(`The receipt's tier is ${JSON.stringify(p.tier ?? null).slice(0, 60)}, not a judge tier this version knows.`);
  if (tier !== undefined && p.tier !== tier) problems.push(`The receipt is for ${String(p.tier).slice(0, 40)}, not ${tier}.`);
  if (p.funding !== "team") problems.push('A team judgement should say "funding": "team".');
  const seats = Array.isArray(p.seats) && p.seats.every((s) => typeof s === "string") ? p.seats : [];
  if (seats.length !== 2 || seats[0] === seats[1]) problems.push("The receipt doesn't name two different seats.");
  if (title !== undefined && p.title !== title) problems.push("The receipt's title isn't the one this match was sent with (another dispute's message, or another approval's fingerprint).");
  if (rules !== undefined && p.rules_sha256 !== (await sha256Hex(rules))) problems.push("The receipt is about other rules (its rules_sha256 differs from these rules').");
  const hashes = p.submission_sha256 && typeof p.submission_sha256 === "object" ? p.submission_sha256 : {};
  for (const x of positions ?? []) {
    if (!seats.includes(x.seat)) problems.push(`The receipt has no seat ${x.seat}.`);
    else if ((Object.hasOwn(hashes, x.seat) ? hashes[x.seat] : null) !== (await sha256Hex(x.text))) problems.push(`The judges read another text for ${x.seat} (its sha256 in the receipt differs from this text's).`);
  }
  const judges = (Array.isArray(p.judge?.panel) ? p.judge.panel.map((x) => x?.model) : p.judge?.model ? [p.judge.model] : []).map((m) => String(m).slice(0, 80));
  if (panel !== undefined && !sameSet(judges, panel)) problems.push(`The judges in the receipt (${judges.join(", ") || "none"}) aren't the panel you named (${panel.join(", ")}).`);
  problems.push(...decisionProblems(p, seats));
  return { ok: problems.length === 0, signature_valid: signed, problems, judges };
}

/** A judgement's result in one sentence. A receipt someone hands over may be forged, so only a plain label is repeated. */
export function judgementResult(p) {
  const out = p?.outcome ?? {};
  const votes = Array.isArray(out.votes) ? out.votes : [];
  if (out.winner) return `${SEAT.test(String(out.winner)) ? out.winner : "A seat with an odd name"} won${votes.length ? ` (${votes.filter((v) => v?.winner === out.winner).length} of ${votes.length} judges)` : ""}.`;
  return `Mistrial${/^[a-z_]{1,40}$/.test(String(out.mistrial_code)) ? ` (${out.mistrial_code})` : ""}: no verdict. It goes back to the owner.`;
}

/**
 * @param {object} deps
 * @param {{ team: { member: string, token?: string }, judge: { exclude: string[] } }} deps.config
 * @param {string[]} deps.pinned the service's pinned receipt keys
 * @param {() => object} deps.teamClient a client whose fetch adds the team headers under /team/ only
 * @param {import("./store.mjs").ReceiptStore} deps.receipts
 * @param {(e: unknown) => string} deps.explainTeam how a team-allowance refusal reads
 */
export function createJudgeTool({ config, pinned, teamClient, receipts, explainTeam }) {
  const { exclude } = config.judge;
  const { team } = config;
  const jobs = new Map();
  /** The yes lines a call of this server is using right now (by sha256): two calls at once can't both pass the check below. */
  const linesInUse = new Set();
  const newJobId = () => `jm_${Date.now().toString(36)}_${randomBytes(5).toString("hex")}`;

  const need = (args, names, action) => {
    const missing = names.filter((k) => args[k] === undefined);
    if (missing.length) throw new ToolError(`${action} needs ${missing.join(", ")}. Nothing was charged.`);
  };

  /** The kind this call plays, checked before anything is sent or paid; what the record keeps. */
  async function kindOf(args) {
    if (args.kind === "dispute") {
      if (args.approval !== undefined) throw new ToolError('kind "dispute" doesn\'t take approval. Nothing was charged.');
      if (typeof args.dispute_message !== "string" || !args.dispute_message.trim()) throw new ToolError('kind "dispute" needs dispute_message: the message where the disagreement still stood after one written exchange. Nothing was charged.');
      if (/[\]\n\r]/.test(args.dispute_message)) throw new ToolError("dispute_message can't contain a closing bracket or a line break. Nothing was charged.");
      return { kind: "dispute", dispute_message: args.dispute_message.trim() };
    }
    if (args.dispute_message !== undefined) throw new ToolError('kind "approved" doesn\'t take dispute_message. Nothing was charged.');
    if (typeof args.approval !== "string" || !/\byes\b/i.test(args.approval)) throw new ToolError('kind "approved" needs approval: the owner\'s yes line for this match, as typed in this session\'s own chat (it has to contain "yes"). Nothing was charged.');
    const text = args.approval.trim();
    return { kind: "approved", approval: text, approval_sha256: await sha256Hex(text) };
  }

  /** The record of a yes line's use. A later call may use the line again only where this says nothing was charged. */
  const saveLine = (job, extra) =>
    receipts.save("approval", job.kind.approval_sha256, { summary: `yes line used for a ${job.tier} judge match (job ${job.id})`, job_id: job.id, approval: job.kind.approval, tier: job.tier, rules_sha256: job.rules_sha256, ...extra });

  /** An owner-approved match is approved one at a time: a yes line pays for one match. Its use is recorded before the call. */
  async function takeLine(job) {
    const id = job.kind.approval_sha256;
    if (!receipts.enabled) throw new ToolError("An owner-approved match needs saved receipts on (AGENT_REFEREE_SAVE_RECEIPTS), so a yes line can't pay for two matches. Nothing was charged.");
    const spent = (when) => new ToolError(`This yes line was already used${when}. The owner approves matches one at a time: ask for a new line for this one. Nothing was charged.`);
    if (linesInUse.has(id)) throw spent(" by a call that's still running");
    linesInUse.add(id);
    try {
      if (await receipts.has("approval", id)) {
        const used = await receipts.get(id);
        if (used?.kind !== "approval" || used.charge !== "none") throw spent(used?.judgement_id ? ` for judgement ${used.judgement_id}` : used?.saved_at ? ` (${used.saved_at})` : "");
      }
      await saveLine(job, { charge: "sent" });
    } catch (e) {
      linesInUse.delete(id);
      throw e instanceof ToolError ? e : new ToolError(`Couldn't record the yes line's use (${String(e?.message ?? e).slice(0, 120)}), so nothing was sent. Nothing was charged.`);
    }
  }

  async function savePending(job, extra = {}) {
    try {
      await receipts.save("pending", job.id, {
        summary: `${job.tier} judge match (${KINDS[job.kind.kind]}) ${job.status}`,
        job_id: job.id,
        status: job.status,
        tier: job.tier,
        match_kind: job.kind,
        title: job.title,
        started_at: job.started_at,
        rules_sha256: job.rules_sha256,
        submission_sha256: job.hashes,
        ...(job.status === "running" ? { note: 'Saved before the positions were sent. If status is still "running" and no judgement receipt followed, the server stopped meanwhile: check team_allowance before sending it again.' } : {}),
        ...extra,
      });
      return null;
    } catch (e) {
      return `Couldn't update the pending record ${job.id} (${String(e?.message ?? e).slice(0, 200)}); the judgement's own receipt is unaffected.`;
    }
  }

  /** A failed call: whether the allowance was certainly left alone, and what to tell the session. */
  function callProblem(e, tier, price) {
    if (e instanceof RefereeError && e.status === 404) return { charge: "none", message: `This service has no team judging route (404 on /team/${tier}). Nothing was charged.` };
    // The service says so itself when it refused, or gave the charge back because a judge failed.
    const said = e instanceof RefereeError && /nothing was (used|charged)/i.test(String(e.message));
    if (said || (e instanceof RefereeError && [400, 401, 403, 405, 413].includes(e.status))) return { charge: "none", message: `No verdict. ${explainTeam(e)}` };
    return { charge: "unclear", message: `No clear answer came back (${String(e?.message ?? e).slice(0, 200)}). The judges may have run, and ${price} may have been charged to the team allowance: check team_allowance before you send it again.` };
  }

  // ---------- decide: both positions in one call, the allowance pays both seats ----------
  async function decide(args) {
    need(args, ["kind", "tier", "panel", "rules", "positions"], "decide");
    if (args.job_id !== undefined) throw new ToolError("decide doesn't take job_id (that's for action \"result\"). Nothing was charged.");
    const kind = await kindOf(args);
    if (args.rules.trim().length < 10) throw new ToolError("rules must be at least 10 characters of actual text. Nothing was charged.");
    const [a, b] = args.positions;
    if (a.seat === b.seat) throw new ToolError("The two positions need two different seat labels. Nothing was charged.");
    if (a.text === b.text) throw new ToolError("Both positions are the same text, so there's nothing to decide. Nothing was charged.");
    const hashes = {};
    for (const x of [a, b]) {
      if (!x.text.trim()) throw new ToolError(`The position of ${x.seat} is empty. Nothing was charged.`);
      hashes[x.seat] = await sha256Hex(x.text);
      if (hashes[x.seat] !== x.sha256)
        throw new ToolError(`The position of ${x.seat} isn't the text its sha256 names: this text's sha256 is ${hashes[x.seat]}. Copy it again from what its writer posted (one line break more or less at the end is enough to differ). Nothing was sent or charged.`);
    }
    const pe = judgePanelProblem(args.tier, args.panel, exclude);
    if (pe) throw new ToolError(`${pe} Nothing was charged.`);
    const title = await kindTitle(args);
    if (title.length > MAX_TITLE) throw new ToolError(`The match's title (the kind's marker plus your label, ${title.length} characters) is over the service's ${MAX_TITLE}: shorten the label${args.kind === "dispute" ? " or the dispute message" : ""}. Nothing was charged.`);
    const ref = teamClient();
    if (typeof ref._call !== "function") throw new ToolError("This version of agent-referee-client can't reach the team allowance. Update agent-referee-mcp. Nothing was charged.");
    const price = usd(2 * JUDGE_SEAT_PRICES[args.tier]);
    const job = { id: newJobId(), status: "running", tier: args.tier, kind, title, hashes, started_at: new Date().toISOString(), rules_sha256: await sha256Hex(args.rules) };
    if (kind.kind === "approved") await takeLine(job);
    const warning = await savePending(job, { price });
    job.settled = run(job, args, ref, price).then(
      async (result) => {
        job.status = "done";
        job.result = { ...result, ...(warning ? { warning } : {}) };
        await savePending(job, { judgement_id: result.judgement_id, receipt_file: result.receipt_file });
      },
      async (e) => {
        job.status = "failed";
        job.error = e;
        await savePending(job, { error: String(e?.message ?? e).slice(0, 500), charge: e?.details?.charge ?? "unclear" });
      },
    );
    jobs.set(job.id, job);
    for (const [id, j] of jobs) {
      if (jobs.size <= 100) break;
      if (j.status !== "running") jobs.delete(id);
    }
    return awaitJob(job, args.wait_seconds ?? DEFAULT_WAIT_S);
  }

  async function run(job, args, ref, price) {
    const line = kindLine(job);
    const [a, b] = args.positions;
    let r;
    try {
      r = await ref._call("POST", `/team/${args.tier}`, { seats: [a.seat, b.seat], rules: args.rules, submissions: { [a.seat]: a.text, [b.seat]: b.text }, title: job.title, panel: args.panel });
    } catch (e) {
      const { charge, message } = callProblem(e, args.tier, price);
      await line({ charge });
      throw new ToolError(message, { charge });
    }
    const p = r?.receipt?.payload;
    if (!p || typeof p !== "object") {
      await line({ charge: "unclear" });
      throw new ToolError("The service answered, but no receipt could be read from it, so there's no verdict to show. It may have been charged to the team allowance: check team_allowance.", { charge: "unclear" });
    }
    const id = String(p.judgement_id ?? "");
    await line({ charge: "charged", judgement_id: id });
    const check = await checkJudgement(r.receipt, { tier: args.tier, title: job.title, rules: args.rules, positions: args.positions, panel: args.panel }, { publicKeys: pinned });
    // Everything shown is read from the signed receipt, never from the answer around it.
    const out = p.outcome ?? {};
    const record = { summary: `${args.tier}: ${judgementResult(p)} (${KINDS[job.kind.kind]})${args.title ? ` ${args.title}` : ""}`, judgement_id: id, tier: args.tier, match_kind: job.kind, title: job.title, outcome: out, receipt: r.receipt, check: { ok: check.ok, problems: check.problems } };
    let receiptFile = null;
    let saveProblem = null;
    try {
      receiptFile = await receipts.save("judgement", id, record);
    } catch (e) {
      saveProblem = `Couldn't save the receipt to disk (${String(e?.message ?? e).slice(0, 200)}). Save the receipt from this response yourself: the service keeps no copy.`;
    }
    return {
      summary: `${check.ok ? "" : "WARNING: the receipt check FAILED (see check.problems); don't rely on this verdict. "}${judgementResult(p)} The verdict is advice: the owner decides.`,
      judgement_id: id,
      tier: args.tier,
      kind: job.kind,
      title: job.title,
      winner: out.winner ?? null,
      ...(out.mistrial ? { mistrial: true, mistrial_code: out.mistrial_code ?? null, mistrial_reason: out.mistrial_reason ?? null } : {}),
      tally: out.tally,
      votes: out.votes,
      check: { ok: check.ok, problems: check.problems },
      ...(typeof p.advisory === "string" ? { advisory: p.advisory } : {}),
      ...(p.human_review ? { human_review: p.human_review } : {}),
      paid: { amount: price, for: "both seats", funding: "team", member: team.member, ...(r.team ? { team: r.team } : {}) },
      receipt: r.receipt,
      receipt_file: receiptFile,
      ...(saveProblem ? { save_problem: saveProblem } : {}),
      what_it_proves: "These judges voted this way on exactly these two texts under exactly these rules. One session sent both sides, and the receipt says so.",
      how_to_share: "Give the other session the receipt: verify_receipt with the rules and its own position confirms, offline, that its exact words were judged.",
    };
  }
  /** For an approved match: updates the yes line's record once the call has ended, then lets the line go. */
  function kindLine(job) {
    if (job.kind.kind !== "approved") return async () => {};
    return async (extra) => {
      // If this can't be written, the record still says "sent": the line stays used, which is the safe side.
      await saveLine(job, extra).catch(() => {});
      linesInUse.delete(job.kind.approval_sha256);
    };
  }

  /** Waits up to `seconds` for the job; returns its result, throws its error, or says it's still running. */
  async function awaitJob(job, seconds) {
    if (job.status === "running" && seconds > 0) {
      let timer;
      await Promise.race([job.settled, new Promise((r) => (timer = setTimeout(r, seconds * 1000)))]);
      clearTimeout(timer);
    }
    if (job.status === "done") return { ...job.result, job_id: job.id, status: "done" };
    if (job.status === "failed") throw job.error instanceof ToolError ? job.error : new ToolError(String(job.error?.message ?? job.error));
    return {
      summary: `The ${job.tier} judges are still at work. Call judge_match with action "result" and job_id "${job.id}" in a little while; nothing more is charged.`,
      job_id: job.id,
      status: "running",
      tier: job.tier,
      title: job.title,
      started_at: job.started_at,
    };
  }

  async function result(args) {
    need(args, ["job_id"], "result");
    const job = jobs.get(args.job_id);
    if (job) return awaitJob(job, args.wait_seconds ?? DEFAULT_WAIT_S);
    const saved = await receipts.get(args.job_id).catch(() => null);
    if (!saved) throw new ToolError(`No judge match job ${args.job_id} on this server. Check saved_receipts.`);
    return { ...saved, summary: `That job isn't in this server's memory any more (the server restarted, or the job is old); its saved record is below.${saved.judgement_id ? ` The receipt: saved_receipts with id ${saved.judgement_id}.` : ""}` };
  }

  return {
    name: "judge_match",
    title: "Settle a dispute with AI judges (judge-2 or judge-3)",
    description:
      `PAID from the team allowance, switched on by the owner. Settles a real disagreement between two of the owner's own sessions with independent AI judges from different companies, by rules both agreed to; returns the votes and a signed receipt. The verdict is advice: the owner decides. Only two kinds: a rule 9 dispute (kind "dispute": a disagreement that still stood after one written exchange, named by its message), or a match the owner approved one at a time with a yes line typed in this session's own chat (kind "approved"); anything else is refused. First the two sessions agree on the tier, the named judges (exactly 2 or 3 model ids from different companies) and the rules, and each posts its own position with its sha256. Then one of them makes one call (action "decide") with both positions: judge-2 costs ${usd(2 * JUDGE_SEAT_PRICES["judge-2"])} and judge-3 ${usd(2 * JUDGE_SEAT_PRICES["judge-3"])}, charged to its member's allowance only if every judge answers; the allowance's own limits apply, and there is no wallet. The other session checks the receipt with verify_receipt (the rules and its own position). Positions go to the AI companies running the judges: leave out secrets and personal data. If the judges need longer than wait_seconds, use action "result" with the job_id. ${SCOPE_NOTE}`,
    inputSchema: judgeSchema,
    annotations: { title: "Paid judge match", readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    async handler(args) {
      const problems = validate(args ?? {}, judgeSchema);
      if (problems.length) throw new ToolError(`Invalid arguments: ${problems.join(" ")} Nothing was sent or charged.`);
      return args.action === "decide" ? decide(args) : result(args);
    },
  };
}
