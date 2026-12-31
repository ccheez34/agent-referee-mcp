// judge_match: a judged decision between two of the owner's own sessions (judge-2 or judge-3), off unless the owner
// switches it on (AGENT_REFEREE_JUDGE=on). Paid from the team allowance: no wallet and no key on any entry, and no daily
// cap of its own, since the allowance's limits apply on the service. Only two kinds are judged, and the tool refuses
// anything else: a rule 9 dispute (a disagreement that still stood after one written exchange, named by its message), or
// a match the owner approved one at a time with a yes line typed in the calling session's own chat. The yes line carries
// the match's fingerprint, so it can't pay for another match. A dispute gets one match, a yes line pays for one: each
// takes its turn in a record only one caller can make, before anything is sent. One session sends both positions in one
// call (POST /team/judge-2 or /team/judge-3), each with the sha256 its writer posted, so a position that changed on the
// way is refused first. The votes come back in a signed receipt that names the judges and the sha256 of the rules and
// of each position: the other session checks offline that it is the match it agreed to. The verdict is advice: the
// owner decides.
// Up to 0.8.4 the tool opened an invite match through POST /team/host/join/<tier>, a route the service never had.
import { randomBytes } from "node:crypto";
import { stat } from "node:fs/promises";
import { canonicalJson, RefereeError, sha256Hex } from "agent-referee-client";
import { ToolError } from "./protocol.mjs";
import { validate } from "./validate.mjs";
import { ReceiptStore, usd } from "./store.mjs";
import { SCOPE_NOTE } from "./scope.mjs";
import { checked, checkWarning, signatureOf } from "./signed.mjs";

/** Price per seat, in micro-USDC (GET /pricing). The allowance pays both seats. */
export const JUDGE_SEAT_PRICES = { "judge-2": 200_000, "judge-3": 350_000 };
/** The two kinds of match the tool plays. The kind opens the match's title, so the receipt carries it. */
export const KINDS = {
  dispute: "rule 9 dispute",
  approved: "owner-approved match",
};
const TITLE_RE = /^\[(rule 9 dispute|owner-approved match): ([0-9a-f]{12})\](?: ([\s\S]+))?$/;
/**
 * The title the kind writes: the kind and a fingerprint. A dispute's is of its message's name, not the name itself: the
 * judges read the title, and a name can argue for one side. "match 2" follows when an earlier one was a mistrial. An
 * approved match's is of all the owner said yes to, and the label both sides agreed on follows.
 */
export const kindTitle = (kind, number = 1) => {
  const [hash, rest] = kind.kind === "dispute" ? [kind.message_sha256, number > 1 ? `match ${number}` : null] : [kind.match_sha256, kind.label];
  return `[${KINDS[kind.kind]}: ${hash.slice(0, 12)}]${rest ? ` ${rest}` : ""}`;
};
/** The kind a receipt's title carries, or null when it carries none. */
export function kindOfTitle(title) {
  const m = TITLE_RE.exec(String(title ?? ""));
  if (!m) return null;
  const [, words, fingerprint, rest] = m;
  if (words === KINDS.approved) return { kind: "approved", fingerprint, label: rest ?? null };
  const n = rest === undefined ? 1 : Number(/^match ([1-9]\d{0,3})$/.exec(rest)?.[1] ?? NaN);
  return { kind: "dispute", fingerprint, ...(Number.isNaN(n) ? { label: rest } : { match_number: n }) };
}
/** What the owner says yes to, as one sha256: the tier, the judges, the rules, both positions under their labels, and the match's label. A receipt holds all of it, so the fingerprint in its title can be worked out again. */
export const matchSha256 = ({ tier, judges, rules_sha256, submission_sha256, label }) =>
  sha256Hex(canonicalJson({ format: "judge-match-v1", tier, judges: [...judges].sort(), rules_sha256, submission_sha256, label: label ?? null }));
/** A text as it reads: full-width and other forms of a character made one, and what shows nothing out (format characters, fillers, variation selectors, control characters that aren't spaces). */
const bare = (text) => text.normalize("NFKC").replace(/[\p{Cf}\p{Default_Ignorable_Code_Point}\u2800]|(?!\s)\p{Cc}/gu, "");
/** A text without the ways of typing it: spaces, capitals, invisible characters, the kind of dash or quote, or a full stop at the end don't make it another one. */
export const plain = (text) =>
  bare(text).replace(/[\u2010-\u2015\u2212]/gu, "-").replace(/[\u2018\u2019\u02BC]/gu, "'").replace(/[\u201C\u201D]/gu, '"').replace(/\s+/gu, " ").trim().toLowerCase().replace(/[ .!,;:]+$/, "");
/**
 * What a dispute's message is called, however its name is typed: in quotes or bold marks, with ".md" or its folder
 * ("messages/"). A name that holds a date, a time and its sender ("2026-12-16 1246 from-planner to-all - ...") counts by
 * those three alone, wherever they stand in it: names that long get cut, and each session cuts them its own way.
 */
export const disputeName = (message) => {
  const name = plain(plain(message).replace(/^["'`*_]+|["'`*_]+$/g, "").replace(/\.md$/, ""));
  const m = /(?<![\p{L}\p{N}-])(\d{4}-\d{2}-\d{2}) (\d{2}):?(\d{2}) from[- ]([\p{L}\p{N}][\p{L}\p{N}._-]*)/u.exec(name);
  return m ? `${m[1]} ${m[2]}${m[3]} from-${m[4].replace(/[._-]+$/, "")}` : name.replace(/^messages[\\/]/, "");
};
/** That name as one sha256. */
export const disputeSha256 = (message) => sha256Hex(disputeName(message));
/** The judges' message sets its parts apart with these tags alone, so a text that holds one could close its own part and open another side's. */
const OWN_TAGS = /<\s*\/?\s*(?:rules|criteria|submission)\b/i;
/** What the service refuses in a title, refused here first: a line break, another control character, a change of direction. */
const NOT_ONE_LINE = /[\p{Cc}\u2028\u2029\u202A-\u202E\u2066-\u2069]/u;
const SEAT = /^[A-Za-z0-9_-]{1,32}$/;
const PANEL_SIZE = { "judge-2": 2, "judge-3": 3 };
const DEFAULT_WAIT_S = 45;
const companyOf = (m) => (m.includes("/") ? m.split("/")[0].toLowerCase() : m.toLowerCase().startsWith("claude") ? "anthropic" : "other");
const sameSet = (a, b) => a.length === b.length && [...a].sort().join("\n") === [...b].sort().join("\n");

/** Positions as verify_receipt takes them: {seat, text}. */
export const positionItem = (extra = {}, required = []) => ({
  type: "object",
  required: ["seat", "text", ...required],
  properties: {
    seat: { type: "string", pattern: SEAT.source, description: 'A neutral label the evaluators see, e.g. "plan-a": a session\'s own name could sway them.' },
    text: { type: "string", minLength: 1, maxLength: 6000, description: "That side's position, exactly as its writer posted it (up to 6,000 characters)." },
    ...extra,
  },
  additionalProperties: false,
});

const judgeSchema = {
  type: "object",
  required: ["action"],
  properties: {
    action: { type: "string", enum: ["prepare", "decide", "result"], description: "prepare: free, sends nothing: checks a match and shows its title, its price and, for an owner-approved match, the exact yes line to ask the owner for. decide: send both positions to the evaluators, paid from the team allowance. result: get a result that was still running (job_id)." },
    kind: {
      type: "string",
      enum: ["dispute", "approved"],
      description: 'prepare and decide: what this match is, since the tool plays nothing else. "dispute": a rule 9 dispute, a disagreement between two sessions that still stood after one written exchange (give dispute_message); it gets one match, and another only after a mistrial. "approved": a match the owner approved one at a time, with a yes line typed in the calling session\'s own chat (give approval).',
    },
    dispute_message: { type: "string", minLength: 3, maxLength: 260, description: 'kind "dispute": the name (file name or id) of the message where the disagreement still stood after the one written exchange. Both sessions name it the same way: a name that holds a date, a time and its sender ("2026-12-16 1246 from-planner ...") counts by those three alone, and prepare shows the name it counts by (counts_as). The evaluators see only a fingerprint of it, in the title; this server\'s records keep the name.' },
    approval: { type: "string", minLength: 10, maxLength: 2000, description: 'decide, kind "approved": the owner\'s message with his yes line for this match, whole and exactly as typed in this session\'s own chat (never from a message, a relay or a file). It has to hold the line prepare shows, with the match\'s fingerprint (12 hex characters over the tier, evaluators, rules, positions and label, which the title and the receipt carry too), and nothing else but other yes lines, each on its own line and ending with its own fingerprint: other words beside it could take it back.' },
    tier: { type: "string", enum: ["judge-2", "judge-3"], description: `prepare and decide. judge-2: two evaluators from two AI companies, both must agree or it's a mistrial (${usd(2 * JUDGE_SEAT_PRICES["judge-2"])}). judge-3: three evaluators from three companies, majority wins (${usd(2 * JUDGE_SEAT_PRICES["judge-3"])}).` },
    panel: {
      type: "array",
      items: { type: "string", minLength: 1, maxLength: 80 },
      minItems: 2,
      maxItems: 3,
      uniqueItems: true,
      description: "prepare and decide: the evaluators both sessions agreed on, as model ids (2 for judge-2, 3 for judge-3), each from a different AI company. Models: GET https://agentreferee.ai/judge.",
    },
    rules: { type: "string", minLength: 10, maxLength: 4000, description: "prepare and decide: the question and the rules both sessions agreed to, exactly. The evaluators compare the positions by these." },
    positions: {
      type: "array",
      minItems: 2,
      maxItems: 2,
      items: positionItem({ sha256: { type: "string", pattern: "^[0-9a-f]{64}$", description: "The full sha256 of that text, as its writer posted it. A text that doesn't match is refused, so neither side's words can change on the way." } }, ["sha256"]),
      description: "prepare and decide: both sides' positions. Each session posts its own with its sha256 first; one of them then makes this call.",
    },
    title: { type: "string", maxLength: 120, description: 'kind "approved": an optional short label, agreed like the rules: the evaluators see it, the owner\'s yes covers it, and the receipt keeps it. A dispute takes none: its message names it.' },
    job_id: { type: "string", pattern: "^[A-Za-z0-9_-]{1,64}$", description: "result: the job_id decide returned." },
    wait_seconds: { type: "integer", minimum: 0, maximum: 300, description: "How long this call waits for the result (default 45; keep it under 60 through a link that gives up after 60 seconds)." },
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
 * tier, title, dispute (its message's name), label (of a match the owner approved; "" for none), these rules, positions
 * ([{seat, text}]) and judges. The winner is worked out again from the votes.
 */
export async function checkJudgement(receipt, { tier, title, dispute, label, rules, positions, panel } = {}, { publicKeys, sig } = {}) {
  const p = receipt?.payload && typeof receipt.payload === "object" ? receipt.payload : {};
  const problems = [];
  sig ??= await signatureOf(receipt, publicKeys);
  if (sig.problem) problems.push(sig.problem);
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
  const kind = kindOfTitle(p.title);
  if (dispute !== undefined && !(kind?.kind === "dispute" && kind.fingerprint === (await disputeSha256(dispute)).slice(0, 12))) problems.push("The receipt's title isn't this dispute's: it names another message, or another kind of match.");
  if (label !== undefined && !(kind?.kind === "approved" ? (kind.label ?? "") === label.trim() : kind?.kind === "dispute" && kind.label === undefined && !label.trim()))
    problems.push("The label the judges read isn't the one you agreed to (match_kind shows what the title carries).");
  if (kind?.kind === "approved") {
    const own = await matchSha256({ tier: String(p.tier), judges, rules_sha256: String(p.rules_sha256), submission_sha256: Object.fromEntries(Object.entries(hashes).map(([k, v]) => [k, String(v)])), label: kind.label });
    if (own.slice(0, 12) !== kind.fingerprint) problems.push("The fingerprint in the receipt's title isn't this match's: the owner's yes was for other judges, rules, positions or another label.");
  }
  problems.push(...decisionProblems(p, seats));
  return { ...checked(sig, problems), judges };
}

/** A judgement's result in one sentence. A receipt someone hands over may be forged, so only a plain label is repeated. */
export function judgementResult(p) {
  const out = p?.outcome ?? {};
  const votes = Array.isArray(out.votes) ? out.votes : [];
  if (out.winner) return `${SEAT.test(String(out.winner)) ? out.winner : "A seat with an odd name"} won${votes.length ? ` (${votes.filter((v) => v?.winner === out.winner).length} of ${votes.length} judges)` : ""}.`;
  return `Mistrial${/^[a-z_]{1,40}$/.test(String(out.mistrial_code)) ? ` (${out.mistrial_code})` : ""}: no verdict.`;
}

/**
 * @param {object} deps
 * @param {{ team: { member: string, token?: string }, judge: { exclude: string[], sharedDir?: string } }} deps.config
 * @param {string[]} deps.pinned the service's pinned receipt keys
 * @param {() => object} deps.teamClient a client whose fetch adds the team headers under /team/ only
 * @param {import("./store.mjs").ReceiptStore} deps.receipts
 * @param {(e: unknown) => string} deps.explainTeam how a team-allowance refusal reads
 */
export function createJudgeTool({ config, pinned, teamClient, receipts, explainTeam }) {
  const { exclude, sharedDir } = config.judge;
  const { team } = config;
  /** Where matches take their turns: the folder a team's entries share, or this entry's own receipts. */
  const turns = sharedDir ? new ReceiptStore({ dir: sharedDir, folder: "" }) : receipts;
  const jobs = new Map();
  const newJobId = () => `jm_${Date.now().toString(36)}_${randomBytes(5).toString("hex")}`;

  const need = (args, names, action) => {
    const missing = names.filter((k) => args[k] === undefined);
    if (missing.length) throw new ToolError(`${action} needs ${missing.join(", ")}. Nothing was charged.`);
  };

  const refuse = (why) => new ToolError(`${why} Nothing was sent or charged.`);
  /** A refusal that ends with the line to ask the owner for, so it can be copied whole. */
  const askFor = (why, line) => new ToolError(`${why} Nothing was sent or charged. Ask for exactly this one, alone: ${line}`);

  /** A match as prepare and decide take it, checked before anything is sent or recorded. */
  async function matchOf(args, action) {
    need(args, ["kind", "tier", "panel", "rules", "positions"], action);
    if (args.job_id !== undefined) throw refuse(`${action} doesn't take job_id (that's for action "result").`);
    if (args.kind === "dispute") {
      if (args.approval !== undefined) throw refuse('kind "dispute" doesn\'t take approval.');
      if (args.title !== undefined) throw refuse('kind "dispute" takes no title: the judges read it, and a label could argue for one side.');
      if (typeof args.dispute_message !== "string" || plain(args.dispute_message).length < 3) throw refuse('kind "dispute" needs dispute_message: the message where the disagreement still stood after one written exchange.');
      if (NOT_ONE_LINE.test(args.dispute_message)) throw refuse("dispute_message has to be one line, with no control characters.");
    } else if (args.dispute_message !== undefined) throw refuse('kind "approved" doesn\'t take dispute_message.');
    if (NOT_ONE_LINE.test(args.title ?? "")) throw refuse("The title has to be one line, with no control characters.");
    if (args.rules.trim().length < 10) throw refuse("rules must be at least 10 characters of actual text.");
    const [a, b] = args.positions;
    if (a.seat === b.seat) throw refuse("The two positions need two different seat labels.");
    if (a.text === b.text) throw refuse("Both positions are the same text, so there's nothing to decide.");
    for (const [what, text] of [["The rules hold", args.rules], [`The position of ${a.seat} holds`, a.text], [`The position of ${b.seat} holds`, b.text], ["The title holds", args.title ?? ""]])
      if (OWN_TAGS.test(bare(text))) throw refuse(`${what} one of the judges' message's own tags (<rules>, <criteria>, <submission>), which could pass for another part of it. Write it another way, and post it again with its new sha256.`);
    for (const x of [a, b]) {
      if (!x.text.trim()) throw refuse(`The position of ${x.seat} is empty.`);
      if ((await sha256Hex(x.text)) !== x.sha256) throw refuse(`The position of ${x.seat} isn't the text its sha256 names. Copy the text again from what its writer posted (one line break more or less at the end is enough to differ), and keep the writer's sha256.`);
    }
    const pe = judgePanelProblem(args.tier, args.panel, exclude);
    if (pe) throw refuse(pe);
    const m = { tier: args.tier, judges: [...args.panel].sort(), rules_sha256: await sha256Hex(args.rules), submission_sha256: Object.fromEntries([a, b].map((x) => [x.seat, x.sha256])) };
    const price = usd(2 * JUDGE_SEAT_PRICES[args.tier]);
    // The same rules and positions are the same dispute, whatever message is named and whoever sits where.
    const same = (await sha256Hex(canonicalJson([plain(args.rules), ...[a, b].map((x) => plain(x.text)).sort()]))).slice(0, 32);
    if (args.kind === "dispute") {
      const message_sha256 = await disputeSha256(args.dispute_message);
      return { ...m, price, kind: { kind: "dispute", dispute_message: args.dispute_message.trim(), message_sha256 }, keys: [`dispute-${message_sha256.slice(0, 32)}`, `same-${same}`] };
    }
    const label = args.title?.trim() || null;
    const match_sha256 = await matchSha256({ ...m, label });
    const line = `yes to ${args.tier} match ${match_sha256.slice(0, 12)}, ${price} from the team allowance`;
    return { ...m, price, kind: { kind: "approved", match_sha256, label }, line, keys: [`line-${match_sha256.slice(0, 32)}`, `same-${same}`] };
  }

  /** Why an earlier turn keeps this match from being played, or null when it doesn't. */
  function inTheWay(key, was, match) {
    const { kind } = match.kind;
    if (was.charge === "none") return null; // it certainly cost nothing: nobody judged it
    if (kind === "approved" && key.startsWith("same-")) return null; // the owner's own yes is for this one
    if (kind === "dispute" && was.charge === "charged" && was.result === "mistrial") {
      if (!key.startsWith("same-") || was.tier !== match.tier || !sameSet(was.judges ?? [], match.judges)) return null;
      return `Nothing has changed since judgement ${name(was.judgement_id)}, a mistrial: the same judges, rules and positions. Fix what caused it first (clearer rules, what was missing, or other judges or the other tier), and agree on it again.`;
    }
    const what = cameTo(was);
    if (kind === "approved") return `This yes line was already used (${what}). The owner approves matches one at a time: for another one, give it a new label (such as "match 2") and ask for the line prepare shows.`;
    return `${key.startsWith("same-") ? "These rules and positions already had their match" : "This dispute already had its match"} (${what}). A dispute gets one match: another needs a mistrial first, or the owner's yes (kind "approved").`;
  }
  /** A turn's record, or null when there is none. One that can't be read counts as played; the texts' earlier turns never hold up an approved match, so there it is only listed. */
  async function readTurn(id, match) {
    for (let tries = 1; ; tries++) {
      try {
        return await turns.read("turn", id);
      } catch (e) {
        if (match.kind.kind === "approved" && id.startsWith("same-")) return { job_id: id, charge: "unclear", result: "unreadable" };
        // On Windows another program can hold a file for a moment: look again, for half a second.
        if (tries >= 10) throw refuse(`The record of an earlier match (turn-${id}.json, in the folder where judge matches take their turns) can't be read (${e?.code ?? "it holds no record"}), so it counts as played. Have it looked at first.`);
        await new Promise((r) => setTimeout(r, 50));
      }
    }
  }
  /** A name out of a record, for a sentence: plain characters alone. */
  const name = (x) => String(x ?? "unknown").replace(/[^\w.:-]/g, "?").slice(0, 64);
  const winnerOf = (was) => (was.result === "verdict" && typeof was.winner === "string" && SEAT.test(was.winner) ? was.winner : null);
  /** What an earlier match came to, for a sentence. */
  const cameTo = (was) => {
    const by = was.member === team.member ? "" : `, played by member ${name(was.member)}`;
    if (was.charge !== "charged") return `job ${name(was.job_id)}${by}, sent ${name(was.sent_at)}: still running, or it never got a clear answer (check team_allowance)`;
    const end = was.result === "verdict" ? (winnerOf(was) ? `, which ${winnerOf(was)} won` : "") : was.result === "mistrial" ? ", a mistrial" : was.result === "not_checked" ? ", whose receipt couldn't be checked where it arrived" : ", whose receipt didn't check out"; // "unchecked" in a record of 0.8.6 or older is either
    return `judgement ${name(was.judgement_id)}${end}${by}`;
  };
  /** An earlier match as the answers list it. Of its title the kind and the fingerprint are shown, never the label: those are another session's words. */
  const played = (was) => ({ member: was.member ?? null, job_id: was.job_id, judgement_id: was.judgement_id ?? null, result: was.result ?? was.charge, winner: winnerOf(was), sent_at: was.sent_at ?? null, title: /^\[[a-z0-9 -]+: [0-9a-f]{12}\](?: match \d{1,4}$)?/.exec(String(was.title ?? ""))?.[0] ?? null });

  /** Why the shared folder can't be used, or null. It holds the turn of every earlier match, so one that is gone is never made again in silence: every dispute would be open once more. */
  async function folderProblem() {
    if (!sharedDir || (await stat(sharedDir).then((s) => s.isDirectory(), () => false))) return null;
    return "The shared folder where judge matches take their turns (AGENT_REFEREE_JUDGE_SHARED_DIR) isn't there. It holds the record of every earlier match, so it isn't made again here: ask the owner whether it was moved or never made.";
  }

  /** The earlier matches under these keys, and why this one can't be played (null: it can). Changes nothing. */
  async function look(match) {
    const gone = await folderProblem();
    if (gone) return { earlier: [], told: [], why: gone };
    const earlier = new Map(), told = new Map();
    for (const key of match.keys)
      for (let n = 1; ; n++) {
        const was = await readTurn(`${key}-${n}`, match);
        if (was === null) break;
        if (was.charge !== "none") earlier.set(was.job_id, played(was)), told.set(was.job_id, cameTo(was));
        const why = inTheWay(key, was, match);
        if (why) return { earlier: [...earlier.values()], told: [...told.values()], why };
      }
    return { earlier: [...earlier.values()], told: [...told.values()], why: null };
  }

  const turnRecord = (job, end) => ({
    summary: `${KINDS[job.kind.kind]}, ${job.tier}: ${end.result ?? end.charge}`,
    member: team.member,
    job_id: job.id,
    tier: job.tier,
    match_kind: job.kind,
    title: job.title,
    sent_at: job.started_at,
    judges: job.judges,
    rules_sha256: job.rules_sha256,
    submission_sha256: job.submission_sha256,
    ...end,
  });
  /** What became of the match, written into its own turns. If that fails they still say "sent": taken, the safe side. */
  const settle = async (job, end) => {
    for (const id of job.turns) await turns.save("turn", id, turnRecord(job, end)).catch(() => {});
  };
  /**
   * Takes this match's turn under each of its keys, before anything is sent: the next numbered record, which only one
   * caller can make, in this server or in another on the same folder (all of a team's, where they share one). Throws when
   * an earlier turn stands in the way.
   */
  async function takeTurns(job, match) {
    const gone = await folderProblem();
    if (gone) throw refuse(gone);
    const earlier = new Map();
    try {
      for (const key of match.keys)
        for (let n = 1; ; n++) {
          const id = `${key}-${n}`;
          if (await turns.create("turn", id, turnRecord(job, { charge: "sent" }))) {
            job.turns.push(id);
            break;
          }
          const was = await readTurn(id, match);
          if (was === null) throw refuse(`The record turn-${id}.json came and went while this match was being set up. Try again.`);
          const why = inTheWay(key, was, match);
          if (why) throw refuse(why);
          if (was.charge !== "none") earlier.set(was.job_id, played(was));
        }
    } catch (e) {
      await settle(job, { charge: "none" });
      throw e instanceof ToolError ? e : refuse(`Couldn't record this match before sending it (${e?.code ?? "this server can't write there"}).`);
    }
    return [...earlier.values()];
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
        submission_sha256: job.submission_sha256,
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

  /**
   * Why this match can't be sent at the price this version knows, or null. The allowance pays what the service asks, and
   * the owner's line names a price, so the service's own list (GET /) is read first: no price, or another one, sends nothing.
   */
  async function priceProblem(ref, tier) {
    let listed;
    try {
      listed = Object.values((await ref._call("GET", "/?format=json"))?.tiers ?? {}).find((t) => t?.tier === tier)?.price_per_seat;
    } catch (e) {
      return `Couldn't read the service's current price (${String(e?.message ?? e).slice(0, 120)}). Try again in a minute.`;
    }
    const asked = /^\$(\d{1,4}(?:\.\d{1,6})?)$/.exec(String(listed))?.[1];
    if (asked === undefined) return `The service's price list has no price for ${tier} that this version can read. Update agent-referee-mcp.`;
    if (Math.round(Number(asked) * 1e6) === JUDGE_SEAT_PRICES[tier]) return null;
    return `The service asks $${asked} a seat for ${tier} now, and this version of agent-referee-mcp knows ${usd(JUDGE_SEAT_PRICES[tier])}. Update it, and show the owner the new price.`;
  }

  // ---------- prepare: free, sends nothing ----------
  async function prepare(args) {
    if (args.approval !== undefined) throw refuse("prepare takes no approval: it shows the line to ask the owner for.");
    const match = await matchOf(args, "prepare");
    const { earlier, told, why } = await look(match);
    const next = { title: kindTitle(match.kind, earlier.length + 1), price: match.price, funding: "team", member: team.member, earlier_matches: earlier, earlier_matches_of: sharedDir ? "every entry on the shared folder" : "this entry alone", ...(match.kind.kind === "dispute" ? { counts_as: disputeName(args.dispute_message) } : {}) };
    if (why) return { summary: `This match can't be played. ${why} Nothing was sent or charged.`, ready: false, ...next };
    if (match.kind.kind === "dispute") return { summary: `Ready: ${match.price} from the team allowance, as "${next.title}". The dispute counts by this name: "${next.counts_as}". Nothing was sent or charged.`, ready: true, ...next };
    return {
      summary: `${told.length ? `Tell the owner first that these texts had a match before: ${told.join("; ")}. ` : ""}Ready once the owner types this line in this session's own chat: ${match.line}`,
      ready: true,
      ...next,
      yes_line: match.line,
      fingerprint: match.kind.match_sha256.slice(0, 12),
      match_sha256: match.kind.match_sha256,
      what_it_covers: "This tier, these judges, these rules, both positions under their labels, and the label. Change any of them and the line no longer fits.",
    };
  }

  // ---------- decide: both positions in one call, the allowance pays both seats ----------
  async function decide(args) {
    const match = await matchOf(args, "decide");
    const { kind, price } = match;
    if (kind.kind === "approved") {
      const typed = typeof args.approval === "string" ? args.approval.trim() : "";
      // A line of its own, so that "don't say yes to ..." isn't one, and nothing around it but yes lines that end with their
      // own fingerprint (or with this tool's price): "not this one:" over it, or "wrong paste" under it, takes it back.
      const lines = typed.split(/[\r\n\u2028\u2029]+/).map(plain).filter(Boolean);
      const own = plain(match.line);
      const there = lines.includes(own);
      // Another line that names this very match, such as "yes to cancelling <its fingerprint>", takes it back too.
      const beside = (l) => /^yes to \S.*\b[0-9a-f]{12}(?:, \$\d[\d.]* from the team allowance)?$/.test(l) && !l.includes(kind.match_sha256.slice(0, 12));
      if (there && !lines.every((l) => l === own || beside(l))) throw askFor("The owner's message holds the line for this match and other words too, which could take it back.", match.line);
      if (!there)
        throw askFor(`${typed ? "That isn't the owner's yes line for this match" : 'kind "approved" needs approval'}: the line the owner types in this session's own chat, on a line of its own, names this match by its fingerprint, and its price.`, match.line);
      Object.assign(kind, { approval: typed, approval_sha256: await sha256Hex(typed) });
    }
    const ref = teamClient();
    if (typeof ref._call !== "function") throw refuse("This version of agent-referee-client can't reach the team allowance. Update agent-referee-mcp.");
    const { tier, judges, rules_sha256, submission_sha256 } = match;
    if (!receipts.enabled) throw refuse("judge_match needs saved receipts on (AGENT_REFEREE_SAVE_RECEIPTS), so that a dispute gets one match and a yes line pays for one.");
    // Looked at before anything reaches the service; the turn itself is taken last, right before the match is sent.
    const stop = (await look(match)).why || (await priceProblem(ref, tier));
    if (stop) throw refuse(stop);
    const job = { id: newJobId(), status: "running", tier, judges, kind, title: null, rules_sha256, submission_sha256, started_at: new Date().toISOString(), turns: [] };
    job.earlier = await takeTurns(job, match);
    job.title = kindTitle(kind, job.earlier.length + 1);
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
    const [a, b] = args.positions;
    let r;
    try {
      r = await ref._call("POST", `/team/${args.tier}`, { seats: [a.seat, b.seat], rules: args.rules, submissions: { [a.seat]: a.text, [b.seat]: b.text }, title: job.title, panel: args.panel });
    } catch (e) {
      const { charge, message } = callProblem(e, args.tier, price);
      await settle(job, { charge });
      throw new ToolError(message, { charge });
    }
    const p = r?.receipt?.payload;
    if (!p || typeof p !== "object") {
      await settle(job, { charge: "unclear" });
      throw new ToolError("The service answered, but no receipt could be read from it, so there's no verdict to show. It may have been charged to the team allowance: check team_allowance.", { charge: "unclear" });
    }
    const id = String(p.judgement_id ?? "");
    const check = await checkJudgement(r.receipt, { tier: args.tier, title: job.title, rules: args.rules, positions: args.positions, panel: args.panel }, { publicKeys: pinned });
    // Everything shown is read from the signed receipt, never from the answer around it.
    const out = p.outcome ?? {};
    await settle(job, { charge: "charged", judgement_id: id.slice(0, 64), result: check.unchecked ? "not_checked" : !check.ok ? "failed" : out.mistrial ? "mistrial" : "verdict", ...(check.ok && !out.mistrial ? { winner: out.winner } : {}) });
    const record = { summary: `${args.tier}: ${judgementResult(p)} (${KINDS[job.kind.kind]}) ${job.kind.dispute_message ?? job.kind.label ?? ""}`.trim(), judgement_id: id, tier: args.tier, match_kind: job.kind, title: job.title, outcome: out, receipt: r.receipt, check: { ok: check.ok, problems: check.problems, ...(check.unchecked ? { unchecked: check.unchecked } : {}) } };
    let receiptFile = null;
    let saveProblem = null;
    try {
      receiptFile = await receipts.save("judgement", id, record);
    } catch (e) {
      saveProblem = `Couldn't save the receipt to disk (${String(e?.message ?? e).slice(0, 200)}). Save the receipt from this response yourself: the service keeps no copy.`;
    }
    return {
      summary: `${checkWarning(check, "verdict")}${judgementResult(p)} ${out.mistrial ? "Fix what caused it and agree again before another match, or ask the owner to decide." : "The verdict is advice: the owner decides."}`,
      judgement_id: id,
      tier: args.tier,
      kind: job.kind,
      title: job.title,
      winner: out.winner ?? null,
      ...(out.mistrial ? { mistrial: true, mistrial_code: out.mistrial_code ?? null, mistrial_reason: out.mistrial_reason ?? null } : {}),
      tally: out.tally,
      votes: out.votes,
      check: { ok: check.ok, problems: check.problems, ...(check.unchecked ? { unchecked: check.unchecked } : {}) },
      ...(typeof p.advisory === "string" ? { advisory: p.advisory } : {}),
      ...(p.human_review ? { human_review: p.human_review } : {}),
      ...(job.earlier.length ? { earlier_matches: job.earlier } : {}),
      paid: { amount: price, for: "both seats", funding: "team", member: team.member, ...(r.team ? { team: r.team } : {}) },
      receipt: r.receipt,
      receipt_file: receiptFile,
      ...(saveProblem ? { save_problem: saveProblem } : {}),
      what_it_proves: "These judges voted this way on exactly these two texts under exactly these rules. One session sent both sides, and the receipt says so.",
      how_to_share: "Give the other session the receipt, and name every judgement there is on this dispute. verify_receipt with the rules, both posted positions, the tier, the judges and a dispute's message (or an approved match's label) confirms, offline, that this is the match it agreed to.",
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
    if (job.status === "failed") throw job.error instanceof ToolError ? job.error : new ToolError(`This server hit an error of its own after the positions were sent (${String(job.error?.message ?? job.error).slice(0, 200)}). The judges may have run, and it may have been charged to the team allowance: check team_allowance.`, { charge: "unclear" });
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
    title: "Compare two positions with AI evaluators (judge-2 or judge-3)",
    description:
      `PAID from the team allowance, switched on by the owner. Has independent AI evaluators from different companies compare the two positions of a real disagreement between two of the owner's own sessions, by rules both agreed to; returns the votes and a signed receipt. The result is advice: the owner decides. Only two kinds: a rule 9 dispute (kind "dispute": a disagreement that still stood after one written exchange, named by its message), or a match the owner approved one at a time with a yes line typed in this session's own chat (kind "approved"); anything else is refused. A dispute gets one match, and another only after a mistrial or with the owner's yes; a yes line pays for one match, the one whose fingerprint it carries. First the two sessions agree on the tier, the named evaluators (exactly 2 or 3 model ids from different companies) and the rules, and each posts its own position with its sha256. Action "prepare" checks all of it for free and shows the yes line to ask for. Then one of them makes one call (action "decide") with both positions: judge-2 costs ${usd(2 * JUDGE_SEAT_PRICES["judge-2"])} and judge-3 ${usd(2 * JUDGE_SEAT_PRICES["judge-3"])}, charged to its member's allowance only if every evaluator answers; the allowance's own limits apply, and there is no wallet. The other session checks the receipt with verify_receipt (the rules, both posted positions, the tier, the evaluators as judges, and a dispute's message or an approved match's label). Positions go to the AI companies running the evaluators: leave out secrets and personal data. If they need longer than wait_seconds, use action "result" with the job_id. ${SCOPE_NOTE}`,
    inputSchema: judgeSchema,
    annotations: { title: "Paid comparison of two positions", readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    async handler(args) {
      const problems = validate(args ?? {}, judgeSchema);
      if (problems.length) throw new ToolError(`Invalid arguments: ${problems.join(" ")} Nothing was sent or charged.`);
      return { prepare, decide, result }[args.action](args);
    },
  };
}
