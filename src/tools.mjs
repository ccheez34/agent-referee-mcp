// The Agent Referee tools: what each one accepts, what it tells the agent, and what it does.
import { createHash, randomBytes, randomInt, webcrypto } from "node:crypto";
import { DEFAULT_URL, RefereeError, Seat, sha256Hex, verifyOutcome, verifyReviewOutcome } from "agent-referee-client";
import { ToolError } from "./protocol.mjs";
import { validate } from "./validate.mjs";
import { usd } from "./store.mjs";
import { checkJudgement, createJudgeTool, judgementResult, kindOfTitle, positionItem } from "./judge-tool.mjs";
import { proofRequest, checkProof, checksLine, PROOF_FORMAT, NEVER_AN_APPROVAL } from "./proof.mjs";
import { SCOPE_NOTE } from "./scope.mjs";
import { addProblem, checked, checkWarning, ownSentences, ownWord, signatureNote, signatureOf, validity } from "./signed.mjs";

/** The advice tier's signed payload formats this version accepts (the service's advice-3, team allowance only for now).
 * v2 is the same payload from a service whose prompt fences the work with a random boundary token; both are taken so
 * the tool keeps working across that deploy. ADVICE_FORMAT is the first, kept for callers of 0.8.4's early builds. */
export const ADVICE_FORMATS = Object.freeze(["agent-referee-advice-v1", "agent-referee-advice-v2"]);
export const ADVICE_FORMAT = ADVICE_FORMATS[0];

/** Prices in micro-USDC as at this release, for the tool's text and the multi-part tiers. A paid single-output review
 * pays the service's live price instead (GET /reviewers, read just before paying), which is also its cap and what the
 * daily limit counts, so what's shown, capped and recorded is what's charged. */
export const PRICES = { review: 50_000, "review-3": 200_000, "review-3-pro": 750_000, "review-5": 1_000_000, "review-3x2": 600_000, "review-3x3": 700_000, "review-5x3": 2_500_000, "review-5x3-max": 5_000_000 };
/** The most a single request may pay, whatever the live price list says (a guard against a wrong or tampered list):
 * above it, nothing is paid and the agent is told to update this server. */
export const PRICE_CEILINGS = { review: 250_000, "review-3": 1_000_000, "review-3-pro": 1_500_000, "review-5": 2_000_000 };
/** "$0.50" to 500000 (micro-USDC), or null if it isn't a dollar amount. */
export function usdToMicro(s) {
  const m = /^\$(\d{1,4})(?:\.(\d{1,6}))?$/.exec(String(s ?? "").trim());
  return m ? Number(m[1]) * 1_000_000 + Number((m[2] ?? "").padEnd(6, "0")) : null;
}
/** Every model id a panel names (one set, or every set of a list of sets). */
const panelModels = (panel) => (!Array.isArray(panel) ? [] : panel.flatMap((x) => (Array.isArray(x) ? x : [x])).filter((m) => typeof m === "string"));
/** The sets a panel holds: a list of sets, or one set. */
const panelSets = (panel) => (!Array.isArray(panel) ? [] : panel.every((x) => typeof x === "string") ? [panel] : panel.filter(Array.isArray));
/** Multi-part tiers: how many pieces each takes. Paid only; three reviewers from three companies read every piece. */
export const MULTI_PIECES = { "review-3x2": 2, "review-3x3": 3, "review-5x3": 3, "review-5x3-max": 3 };
/** review-5x3 and review-5x3-max (0.8.2): review-5's five read 3 pieces; team allowance only while the service keeps
 *  them closed, and no named panel (the service refuses one). */
export const MULTI5_TIERS = ["review-5x3", "review-5x3-max"];
/** pool: "restart" (0.8.2): a seat's own restart pool on the team allowance, member name `<member>-r`. */
export const RESTART_SUFFIX = "-r";
const companyOf = (m) => (m.includes("/") ? m.split("/")[0] : m.startsWith("claude") ? "anthropic" : "other");
/** The multi-part tiers take exactly three reviewers from three AI companies: "rotate", one set of 3 model ids, or up
 * to 5 such sets. Checked before any payment is set up (the service refuses the rest too, but only after the hold). */
function multiPanelProblem(panel) {
  if (panel === undefined || panel === "rotate") return null;
  const err = 'For review-3x2 and review-3x3, panel must be "rotate", 3 model ids from 3 different AI companies, or up to 5 such sets.';
  if (!Array.isArray(panel) || !panel.length) return err;
  const okSet = (x) => Array.isArray(x) && x.length === 3 && x.every((m) => typeof m === "string" && m.length > 0 && m.length <= 80) && new Set(x).size === 3 && new Set(x.map(companyOf)).size === 3;
  if (panel.every((x) => typeof x === "string")) return okSet(panel) ? null : err;
  return panel.length <= 5 && panel.every(okSet) ? null : err;
}
/** review-5 takes five reviewers from five AI companies: "rotate", one set of 5 model ids, or up to 5 such sets.
 * Checked before any payment is set up. */
function review5PanelProblem(panel) {
  if (panel === undefined || panel === "rotate") return null;
  const err = 'For review-5, panel must be "rotate", 5 model ids from 5 different AI companies, or up to 5 such sets.';
  if (!Array.isArray(panel) || !panel.length) return err;
  const okSet = (x) => Array.isArray(x) && x.length === 5 && x.every((m) => typeof m === "string" && m.length > 0 && m.length <= 80) && new Set(x).size === 5 && new Set(x.map(companyOf)).size === 5;
  if (panel.every((x) => typeof x === "string")) return okSet(panel) ? null : err;
  return panel.length <= 5 && panel.every(okSet) ? null : err;
}
/** review-3-pro takes three reviewers from three AI companies: "rotate", one set of 3 model ids, or up to 5 such sets. */
function proPanelProblem(panel) {
  if (panel === undefined || panel === "rotate") return null;
  const err = 'For review-3-pro, panel must be "rotate", 3 model ids from 3 different AI companies, or up to 5 such sets.';
  if (!Array.isArray(panel) || !panel.length) return err;
  const okSet = (x) => Array.isArray(x) && x.length === 3 && x.every((m) => typeof m === "string" && m.length > 0 && m.length <= 80) && new Set(x).size === 3 && new Set(x.map(companyOf)).size === 3;
  if (panel.every((x) => typeof x === "string")) return okSet(panel) ? null : err;
  return panel.length <= 5 && panel.every(okSet) ? null : err;
}
/** review and review-3 take at most 3 model ids per set (the panel schema allows 5 for review-5). */
function smallPanelProblem(panel) {
  if (!Array.isArray(panel)) return null;
  const sets = panel.every((x) => typeof x === "string") ? [panel] : panel;
  return sets.some((x) => Array.isArray(x) && x.length > 3) ? "For review and review-3, a panel set has at most 3 model ids (5 are for review-5)." : null;
}
const reviewersLabel = (tier) => (tier === "review" ? "the reviewer" : tier === "review-5" || MULTI5_TIERS.includes(tier) ? "five reviewers" : "three reviewers");

/** How long a team review call waits for the service's answer (0.8.3). Node's own fetch gives up on an answer after
 * 300 s (undici's headersTimeout), and the five-reviewer tiers can take longer: the service allows a team review-5x3
 * or max 600 s, with a 630 s slot lease, so the wait is that plus room for the answer to
 * arrive. Wallet-paid calls keep Node's default: their payment window is 300 s. */
export const REVIEW_WAIT_MS = 660_000;

/** A fetch that waits up to `waitMs` for an answer and its body: undici's fetch with its own Agent (the pair from one
 * package, so the dispatcher always fits the fetch). Loaded only when a team review is first sent. */
export async function makeLongFetch({ waitMs = REVIEW_WAIT_MS, load = () => import("undici") } = {}) {
  const { fetch, Agent } = await load();
  const dispatcher = new Agent({ headersTimeout: waitMs, bodyTimeout: waitMs });
  return (input, init = {}) => fetch(input, { ...init, dispatcher });
}

/** A fetch that adds the team allowance's headers, only on requests under `${serviceUrl}/team/`. The token is never
 * logged, returned or sent anywhere else, and team requests refuse redirects, so a 3xx can't carry it to another host
 * (fetch only strips its own auth headers on a redirect). Without a token here, the network is expected to add it.
 * Review calls (`/team/review`, `/team/review-…`), advice calls (`/team/advice-…`, 0.8.4) and judge calls
 * (`/team/judge-…`, 0.8.5) go through the fetch `getLongFetch()` resolves to, when it's given (0.8.3: they wait up to
 * REVIEW_WAIT_MS); every other request, team or not, through `baseFetch`. */
export function makeTeamFetch(team, serviceUrl, baseFetch = globalThis.fetch.bind(globalThis), getLongFetch = null) {
  const root = String(serviceUrl).replace(/\/+$/, "");
  const prefix = root + "/team/";
  const isReview = (href) => {
    const rest = href.slice(prefix.length).split(/[?#]/)[0];
    return rest === "review" || rest.startsWith("review-") || rest.startsWith("advice-") || rest.startsWith("judge-");
  };
  let long = null; // created once, on the first review call
  return async (input, init = {}) => {
    const href = typeof input === "string" ? input : input instanceof URL ? input.href : String(input?.url ?? "");
    if (!href.startsWith(prefix)) return baseFetch(input, init);
    const headers = new Headers(init.headers ?? (typeof input === "object" && input?.headers ? input.headers : undefined));
    headers.set("x-team-member", team.member);
    if (team.token) headers.set("x-team-token", team.token);
    let send = baseFetch;
    // A failed load (undici missing, say) isn't kept: the call fails closed, and the next review call tries again.
    if (getLongFetch && isReview(href)) send = await (long ??= Promise.resolve(getLongFetch()).catch((e) => { long = null; throw e; }));
    return send(input, { ...init, headers, redirect: "error" });
  };
}

/** Team allowance errors, in words an agent can act on. `review`: the call was a review (it may have run). */
function explainTeam(e, { review = false } = {}) {
  const check = review ? "check team_allowance and saved_receipts before retrying" : "try again in a minute";
  if (e instanceof RefereeError) {
    const msg = String(e.message || `HTTP ${e.status}`).slice(0, 400);
    const bare = msg.replace(/\.\)?$/, (m) => (m === ".)" ? ")" : ""));
    const used = /nothing was (used|charged)/i.test(msg);
    if (e.status === 401) return `The team allowance refused the token (${bare}). AGENT_REFEREE_TEAM_TOKEN is wrong or missing, or the network didn't add it. Nothing was used.`;
    if (e.status === 403) return `The team allowance doesn't know this member (${bare}). Check AGENT_REFEREE_TEAM_MEMBER against the team's member list. Nothing was used.`;
    // A route that is off answers as any page that isn't there. Another 404 is about what was asked for (a proof of a
    // commit that doesn't exist, say) and comes with words of its own.
    if (e.status === 404 && /^(HTTP 404$|Not found\. GET \/)/.test(msg)) return "The team allowance isn't switched on at this service (404). Nothing was used.";
    if (e.status === 404) return `${bare} (404).${used ? "" : " Nothing was used."}`;
    if (e.status === 429) return `${msg}${used ? "" : " Nothing was used."} Check what's left with the team_allowance tool. The wallet isn't used as a fallback.`;
    // Refused by the service's own checks, before anything was reserved.
    if ([400, 405, 413].includes(e.status)) return `${msg}${used ? "" : " Nothing was used."}`;
    if (e.status === 503 && (e.body?.busy || /^busy:/i.test(msg))) {
      const wait = Number(e.body?.retry_after_s);
      return `Agent Referee is busy right now, so it refused before the review started; nothing was used from the team allowance.${Number.isFinite(wait) && wait > 0 ? ` Try again in about ${Math.round(wait)} s.` : " Try again in a minute."} (${msg.slice(0, 200)})`;
    }
    if (e.status === 503) return `${bare}. In rare cases (the allowance's record timing out) it stays counted anyway; ${review ? "check team_allowance before retrying" : "try again in a minute"}.`;
    return `${bare} (HTTP ${e.status}). ${review ? "The review may or may not have been counted against the team allowance: " : ""}${check}.`;
  }
  const msg = String(e?.message ?? e).slice(0, 200);
  const cause = String(e?.cause?.message ?? "").slice(0, 200);
  if (/redirect/i.test(`${msg} ${cause}`)) return `The service answered a team request with a redirect, which team mode refuses so the token can't be sent elsewhere. Check AGENT_REFEREE_URL. Nothing was sent past the redirect.`;
  return review
    ? `The connection to Agent Referee failed before an answer came back (${msg}${cause ? `: ${cause}` : ""}). If the review finished anyway, it was counted against the team allowance: ${check}.`
    : `The connection to Agent Referee failed (${msg}${cause ? `: ${cause}` : ""}). Status page: https://stats.uptimerobot.com/dh6sVMvo3W`;
}

const LABEL = { type: "string", pattern: "^[A-Za-z0-9_-]{1,32}$", description: "a seat label: letters, digits, _ or -, up to 32 characters" };
const RANDOM_TIERS = ["weighted", "rps", "rps-bo3"];
const MOVES = ["rock", "paper", "scissors"];

const seatsSchema = {
  type: "array",
  items: LABEL,
  minItems: 2,
  maxItems: 2,
  uniqueItems: true,
  description: 'Exactly two seat labels, e.g. ["alpha", "beta"].',
};
const weightsSchema = {
  type: "object",
  propertyNames: LABEL,
  additionalProperties: { type: "integer", minimum: 1, maximum: 1000 },
  minProperties: 2,
  maxProperties: 2,
  description: 'weighted tier only: the odds per seat as whole numbers, e.g. {"alpha": 70, "beta": 30}. Default 50/50.',
};
const titleSchema = { type: "string", maxLength: 200, description: "Optional short label stored in the receipt, e.g. \"Who drafts the summary\"." };
const modelId = { type: "string", minLength: 1, maxLength: 80 };

const panelSchema = {
  anyOf: [
    { type: "string", enum: ["rotate"] },
    { type: "array", items: modelId, minItems: 1, maxItems: 5, uniqueItems: true },
    { type: "array", items: { type: "array", items: modelId, minItems: 1, maxItems: 5, uniqueItems: true }, minItems: 1, maxItems: 5 },
  ],
  description:
    'Optional choice of reviewers. "rotate" picks one model per AI company at random; a list of model ids (1 for review, 3 for review-3, 5 for review-5) uses exactly those; a list of up to 5 such lists has one drawn at random. Leave it out for the default reviewers. Every panel uses different AI companies. Models: GET https://agentreferee.ai/reviewers',
};

const toFriendlySpec = ({ tier = "weighted", seats = ["alpha", "beta"], weights, title }) => {
  const spec = { tier, seats };
  if (tier === "weighted") spec.weights = weights ?? Object.fromEntries(seats.map((s) => [s, 50]));
  if (title) spec.title = title;
  return spec;
};

function checkWeights(args, seats) {
  if (args.weights === undefined) return;
  if ((args.tier ?? "weighted") !== "weighted") throw new ToolError("weights only apply to the weighted tier.");
  const keys = Object.keys(args.weights).sort();
  if (keys.join("|") !== [...seats].sort().join("|")) throw new ToolError(`weights must have exactly one entry per seat (${seats.join(", ")}).`);
}

function checkArgs(args, schema) {
  const problems = validate(args, schema);
  if (problems.length) throw new ToolError(`Invalid arguments: ${problems.join(" ")} Nothing was sent or charged.`); // 0.8.3: every argument refusal says so
}

/** Turn a service or network error into a message an agent can act on. Never includes anything secret. */
export function explain(e, { paid = false, demo = false, dropped = false, free = false } = {}) {
  const none = demo ? "This is a free demo, so nothing is ever charged." : free ? "Free reviews are never charged." : paid ? "Nothing was charged." : "";
  if (e instanceof RefereeError) {
    const msg = String(e.message || `HTTP ${e.status}`);
    const already = /nothing was charged|not charged/i.test(msg);
    if (e.status === 429) return `The service's limit was reached: ${msg}${already ? "" : ` ${none}`}`.trim();
    // 503 busy: the service refused before payment because its AI reviewers or judges are at capacity.
    if (e.status === 503 && (e.body?.busy || /^busy:/i.test(msg))) {
      const wait = Number(e.body?.retry_after_s);
      return `Agent Referee is busy right now, so it refused before taking payment. Nothing was charged and today's spending cap wasn't used.${Number.isFinite(wait) && wait > 0 ? ` Try again in about ${Math.round(wait)} s.` : " Try again in a minute."} (${msg.slice(0, 200)})`;
    }
    if (e.status === 402) return `Payment didn't go through: ${msg}. Check the wallet has enough USDC on Base. ${none}`.trim();
    return `${msg}${already || !none ? "" : ` ${none}`}`;
  }
  const msg = String(e?.message ?? e);
  if (/exceeds maximum|max(imum)? ?value|amount exceeds/i.test(msg))
    return `The service asked for more than this call's price cap, so the payment was refused before signing. Nothing was charged. Prices may have changed: update agent-referee-mcp. (${msg.slice(0, 200)})`;
  // A paid call that failed without an answer from the service: it may or may not have been charged.
  if (paid && dropped)
    return `The connection to Agent Referee failed before an answer came back (${msg.slice(0, 200)}). A payment only settles when a review completes, so if the request never got through, nothing was charged. If the connection dropped after the review finished, the wallet may have been charged without a receipt: run saved_receipts first, then check the wallet on basescan.org, and if there's a charge with no receipt, email hello@agentreferee.ai with the transaction hash to have the review re-run free. This call was counted against today's spending cap to be safe. Status page: https://stats.uptimerobot.com/dh6sVMvo3W`;
  if (/fetch failed|ECONN|ENOTFOUND|ETIMEDOUT|network|socket|terminated/i.test(msg))
    return `The connection to Agent Referee failed (${msg.slice(0, 200)}). Status page: https://stats.uptimerobot.com/dh6sVMvo3W`;
  return msg.slice(0, 500);
}

function summarizeVotes(votes = []) {
  return votes.map((v) => {
    const out = { model: v.model, verdict: v.verdict, confidence: v.confidence, issues: v.issues ?? [], reasoning: v.reasoning };
    if (v.model_reported) out.model_reported = v.model_reported;
    if (v.scores) out.scores = v.scores;
    if (v.total !== undefined) out.total = v.total;
    if (v.issues_dropped) out.issues_dropped = v.issues_dropped;
    // Which of this vote's texts the service itself shortened at their limit, as its receipt will name them.
    if (Array.isArray(v.cut_by_service) && v.cut_by_service.length) out.cut_by_service = v.cut_by_service;
    return out;
  });
}

/** How far a review's reviewers agreed, as the service says and signs it beside the verdict: `agreement` (who saw it
 * otherwise, and the first problem each of them listed) and its own one line. So a pass with a warning in it doesn't read
 * as a clean one. Passed on as they are, and only from a receipt whose signature holds; an older service sends neither. */
function howFar(result) {
  const { agreement, summary } = result ?? {};
  return {
    ...(agreement && typeof agreement === "object" && !Array.isArray(agreement) ? { agreement } : {}),
    ...(typeof summary === "string" && summary.trim() && summary.length <= 400 && !/[\r\n]/.test(summary) ? { line: summary.trim() } : {}),
  };
}

function matchSummary(st, mySeat) {
  const r = st.result ?? {};
  const out = { phase: st.phase, winner: r.winner ?? null };
  if (mySeat) out.you_won = Seat.won(st, mySeat);
  if (r.by_forfeit) out.by_forfeit = true;
  if (r.forfeited?.length) out.forfeited = r.forfeited;
  if (r.no_result) out.no_result = r.no_result;
  if (r.weights) out.weights = r.weights;
  if (r.score) out.score = r.score;
  return out;
}

/**
 * Build the tool list.
 * @param {object} deps
 * @param {{ url?: string, publicKeys: string[], privateKey?: string, dailyLimitMicro: number }} deps.config
 * @param {(opts: object) => AgentReferee} deps.makeClient
 * @param {(privateKey: string, maxMicro: number) => Promise<{ fetch: typeof fetch, wallet?: string, lastSettlement: () => object|null }>} deps.makePayingFetch
 * @param {import("./store.mjs").Budget} deps.budget
 * @param {import("./store.mjs").ReceiptStore} deps.receipts
 */
export function createTools({ config, makeClient, makePayingFetch, budget, receipts, baseFetch, getLongFetch }) {
  // Team review calls wait up to REVIEW_WAIT_MS (0.8.3). Tests that give their own baseFetch keep it for reviews too,
  // unless they also give getLongFetch.
  const longFetchFor = getLongFetch !== undefined ? getLongFetch : baseFetch ? null : () => makeLongFetch();
  const pinned = config.publicKeys;
  const team = config.team ?? null;
  /** The member a team call goes out as: its own, or with pool "restart" its restart pool's name (checked in reviewPlan
   *  and teamAllowance before anything is sent). */
  const teamMemberFor = (pool) => (pool === "restart" ? `${team.member}${RESTART_SUFFIX}` : team.member);
  const teamClient = (pool) => makeClient({ url: config.url, fetch: makeTeamFetch({ ...team, member: teamMemberFor(pool) }, config.url ?? DEFAULT_URL, baseFetch, longFetchFor), publicKeys: pinned });
  /** pool: "restart" needs the team allowance, and a member name that isn't itself a restart name. */
  const poolProblem = (pool) => {
    if (pool === undefined) return null;
    if (pool !== "restart") return 'pool must be "restart" (or left out). Nothing was charged.';
    if (!team) return 'pool "restart" is the team allowance\'s restart pool, and this server has no team allowance (AGENT_REFEREE_TEAM_MEMBER). Nothing was charged.';
    if (team.member.endsWith(RESTART_SUFFIX)) return `This server's member name (${team.member}) is already a restart name; pool "restart" adds ${RESTART_SUFFIX} to the seat's own name. Nothing was charged.`;
    if (`${team.member}${RESTART_SUFFIX}`.length > 32) return `The restart pool's name (${team.member}${RESTART_SUFFIX}) would be longer than 32 characters. Nothing was charged.`;
    return null;
  };
  const demoClient = (extra = {}) => makeClient({ url: config.url, demo: true, publicKeys: pinned, pollMs: 1000, ...extra });

  // ---------- demo_match: free, plays both seats in one call ----------
  const demoMatchSchema = {
    type: "object",
    properties: {
      tier: { type: "string", enum: RANDOM_TIERS, description: "weighted (a fair or weighted coin, the default), rps (one game of rock-paper-scissors, ties replay) or rps-bo3 (best of 3)." },
      seats: seatsSchema,
      weights: weightsSchema,
      title: titleSchema,
    },
    additionalProperties: false,
  };

  async function demoMatch(args, { progress }) {
    checkArgs(args, demoMatchSchema);
    const spec = toFriendlySpec(args);
    checkWeights(args, spec.seats);
    const ref = demoClient();
    try {
      progress("Creating a free demo match…");
      const match = await ref.create(spec);
      progress("Joining both seats…");
      const seats = await Promise.all(spec.seats.map((s) => ref.join(match.match_id, s)));
      progress("Committing and revealing…");
      const finished = await Promise.all(seats.map((s) => s.play()));
      const st = finished[0];
      const checks = Object.fromEntries(finished.map((f, i) => [spec.seats[i], { ok: f.check?.ok === true, problems: f.check?.problems ?? [], ...(f.check?.unchecked ? { unchecked: f.check.unchecked } : {}) }]));
      const notOk = Object.values(checks).filter((c) => !c.ok);
      return {
        summary: `Demo ${spec.tier} match: ${st.result?.winner ?? "no winner"} won.${!notOk.length ? " Both seats' checks passed." : notOk.every((c) => c.unchecked) ? " The receipt's signature couldn't be checked on this computer; see checks." : " A check FAILED; see checks."}`,
        demo: true,
        match_id: st.match_id,
        tier: spec.tier,
        ...matchSummary(st),
        checks,
        receipt: st.receipt,
        what_this_shows:
          "Both seats were played by this one call, so this only shows how the protocol works. For a real decision between two agents, each agent calls tiebreak with the same key. Demo receipts are signed like paid ones but marked demo inside the signed part, so they can never pass for a paid result.",
      };
    } catch (e) {
      throw new ToolError(explain(e, { demo: true }));
    }
  }

  // ---------- tiebreak: your seat against another agent (free demo for now) ----------
  const tiebreakSchema = {
    type: "object",
    required: ["key", "my_seat"],
    properties: {
      key: {
        type: "string",
        pattern: "^[A-Za-z0-9._:-]{3,128}$",
        description: "A name both agents use for this decision, e.g. \"task-912-who-drafts\". Agree on it (and on every other setting) with the other agent first: the same key and settings put you both in the same match. 3-128 characters: letters, digits, . _ : -",
      },
      my_seat: { ...LABEL, description: "Your seat: one of the two seats. The other agent takes the other one." },
      seats: seatsSchema,
      tier: demoMatchSchema.properties.tier,
      weights: weightsSchema,
      title: titleSchema,
      move: { type: "string", enum: MOVES, description: "rps tiers only: your first move. Replays after a tie (and later games of rps-bo3) use random moves. Leave it out for random." },
      wait_seconds: { type: "integer", minimum: 15, maximum: 300, description: "How long to wait for the other agent to join (default 60). Waiting costs nothing." },
    },
    additionalProperties: false,
  };

  async function tiebreak(args, { progress }) {
    checkArgs(args, tiebreakSchema);
    const spec = toFriendlySpec(args);
    checkWeights(args, spec.seats);
    if (!spec.seats.includes(args.my_seat)) throw new ToolError(`my_seat must be one of the seats (${spec.seats.join(", ")}).`);
    if (args.move !== undefined && !spec.tier.startsWith("rps")) throw new ToolError("move only applies to the rps tiers.");
    spec.key = args.key;
    const wait = args.wait_seconds ?? 60;
    // The service holds each join open for 15 seconds; every retry is another 15-second wait.
    const ref = demoClient({ joinRetries: Math.max(0, Math.ceil(wait / 15) - 1) });
    let first = args.move;
    const chooseMove = spec.tier.startsWith("rps")
      ? () => {
          const m = first ?? MOVES[randomInt(MOVES.length)];
          first = undefined;
          return m;
        }
      : undefined;
    try {
      progress("Creating or finding the match for this key…");
      const match = await ref.create(spec);
      progress(`Waiting up to ${wait} s for the other agent to join…`);
      const seat = await ref.join(match.match_id, args.my_seat);
      progress("Both agents are in. Committing and revealing…");
      const st = await seat.play(chooseMove);
      if (st.phase !== "done") throw new ToolError(`The match ended without a result (phase: ${st.phase}). ${st.error ?? ""}`.trim(), { match_id: st.match_id });
      const s = matchSummary(st, args.my_seat);
      const ok = st.check?.ok === true;
      return {
        summary: `${s.winner ?? "Nobody"} won${s.by_forfeit ? " by forfeit" : ""}. ${s.you_won ? "You won." : "You didn't win."}${ok ? " Your checks passed (signature, your own seed, the math, the agreed settings)." : st.check?.unchecked ? " Your check couldn't be made on this computer: keep the receipt and the acks, and have them checked before you accept this result. See check.problems." : " Your check FAILED: don't accept this result. See check.problems."}`,
        demo: true,
        match_id: st.match_id,
        tier: spec.tier,
        my_seat: args.my_seat,
        ...s,
        check: { ok, problems: st.check?.problems ?? [], trusts: st.check?.trusts ?? [], ...(st.check?.unchecked ? { unchecked: st.check.unchecked } : {}) },
        receipt: st.receipt,
        acks: st.acks ?? seat.acks,
        note: "Free demo match: same protocol as a paid one, but the receipt is marked demo and nothing is recorded. Paid tie-breaks (from $0.01 per agent) are coming to this MCP server next.",
      };
    } catch (e) {
      if (e instanceof ToolError) throw e;
      if (e instanceof RefereeError && e.status === 408)
        throw new ToolError(`The other agent didn't join within about ${wait} seconds. Free demo, so nothing is charged. Call tiebreak again with the same key and settings to keep waiting.`);
      if (e instanceof RefereeError && e.status === 409)
        throw new ToolError(`This key is already used with different settings: ${e.message} Both agents must send exactly the same tier, seats, weights and title with the same key. Agree on them, or pick a new key.`);
      throw new ToolError(explain(e, { demo: true }));
    }
  }

  // ---------- sealed_review: paid, one agent's own output checked by independent AI reviewers ----------
  const poolSchema = {
    type: "string",
    enum: ["restart"],
    description:
      "Team allowance only: \"restart\" pays from this seat's own restart pool (the member name with -r added, e.g. 3.0-r), kept for the paid review of its restart file and that review's one re-check, instead of the shared pool. Refused before anything is sent, with nothing charged, without a team allowance, with free: true, when the member name already ends in -r, or when the restart name would be longer than 32 characters. Leave it out for the usual allowance.",
  };
  const teamAllowanceSchema = { type: "object", properties: { pool: { ...poolSchema, description: "\"restart\": show this seat's restart pool (its member name with -r added) instead of its usual allowance." } }, additionalProperties: false };
  const reviewSchema = {
    type: "object",
    required: ["task"],
    properties: {
      task: {
        type: "string",
        minLength: 10,
        maxLength: 4000,
        description:
          "What the work was supposed to do: the instructions or spec it was produced from, with its requirements (10-4,000 characters). Reviewers check the output against this. It is NOT a message to the reviewers: don't write \"check this for X\" (a reviewer may then fail the output for not being a check). Write \"Write a function that does A and B and never takes longer than C\", and put any claims to verify in as requirements.",
      },
      output: { type: "string", minLength: 1, maxLength: 12000, description: "The exact work to review (up to 12,000 characters), for review and review-3. The receipt is tied to this exact text." },
      pieces: {
        type: "array",
        minItems: 2,
        maxItems: 3,
        items: {
          type: "object",
          required: ["text"],
          properties: {
            name: { type: "string", minLength: 1, maxLength: 80, description: "Optional label, e.g. a file name. It's part of the receipt, so keep it with the text." },
            text: { type: "string", minLength: 1, maxLength: 12000, description: "The exact text of this piece (up to 12,000 characters)." },
          },
          additionalProperties: false,
        },
        description: "For review-3x2 (exactly 2 pieces), review-3x3, review-5x3 and review-5x3-max (exactly 3 each), instead of output: the work in parts that belong together, e.g. code and its tests. Up to 36,000 characters in all. Every reviewer reads every piece. The receipt is tied to each piece's exact text, its name and the order.",
      },
      tier: { type: "string", enum: ["review", "review-3", "review-3-pro", "review-5", "review-3x2", "review-3x3", "review-5x3", "review-5x3-max"], description: "Prices are read live from GET https://agentreferee.ai/reviewers just before paying; at this release: review: one reviewer (by default Claude Sonnet), $0.05. review-3: three reviewers from three AI companies (by default Claude Opus, GPT-6 Luna and Gemini 3.7 Flash), majority verdict, $0.20, or $0.50 when the panel names one model priced above Opus (the list's stronger_models; two in one set are refused). review-3-pro: the top models from three companies (by default Claude Fable 5.2, GPT-6 Astra, Gemini 4 Carbon), 2 of 3 decide (else split), $0.75. review-5: five reviewers from five AI companies, 3 of 5 decide (else split), $1.00. review-3-pro and review-5 are paid only (no free allowance) and open to team allowances first: until the service opens them, a wallet request is refused before any payment. review-3x2 / review-3x3: the work as 2 or 3 pieces (use pieces, not output), three reviewers from three companies each read every piece, $0.45 / $0.60 on Dec 4 (the service's live price; a wallet pays at most $0.60 / $0.70), paid only (needs the owner's wallet or team allowance; no free allowance). review-5x3 / review-5x3-max: 3 pieces, each read by review-5's five reviewers (no named panel), majority of five, $2.50 / $5.00 on Dec 4; max runs each reviewer at the highest effort the service offers it; team allowance only while the service tests them. Default review. The exact models are in the receipt and at GET https://agentreferee.ai/reviewers." },
      title: titleSchema,
      criteria: {
        type: "array",
        minItems: 1,
        maxItems: 8,
        items: {
          type: "object",
          required: ["name", "weight"],
          properties: { name: { type: "string", minLength: 1, maxLength: 60 }, weight: { type: "integer", minimum: 1, maximum: 100 } },
          additionalProperties: false,
        },
        description: 'Optional weighted criteria, e.g. [{"name": "accuracy", "weight": 3}]. Each reviewer scores 0-10 per criterion.',
      },
      preset: {
        type: "string",
        pattern: "^[a-z0-9][a-z0-9-]{0,39}$",
        description: "Optional: the kind of work, as the service's presets name it (GET /reviewers lists them; at this release code-review, handoff, fact-check, data-organization, writing, evidence). The reviewers get that preset's points to look at, and its criteria when you give none; the receipt names it.",
      },
      panel: panelSchema,
      pool: poolSchema,
      effort: {
        type: "string",
        enum: ["low", "medium", "high"],
        description:
          "Single review (tier \"review\") only, paid from the wallet or the team allowance: how hard the reviewer thinks (low, medium or high), recorded in the receipt. A wallet pays that level's live price (GET /reviewers: tiers.review.effort.levels; on Dec 8 low $0.05, medium $0.07, high $0.10), or the standard price when the level is at or below the drawn model's usual one; the daily cap counts the level's price. Refused before anything is sent, with nothing charged, for any other tier or a free review. Leave it out for the reviewer's default.",
      },
      wait_seconds: {
        type: "integer",
        minimum: 0,
        maximum: 300,
        description:
          "How long this call waits for the result (default 45). A review-3 can take a few minutes; if it isn't done by then, this call returns status \"running\" and a job_id, the review carries on, and review_result returns it (the receipt is saved to disk either way). Keep it under 60 when the call goes through a link that gives up after 60 seconds.",
      },
      free: {
        type: "boolean",
        description:
          "Use one of today's free reviews instead of paying (each address gets 3 single-reviewer and 1 review-3 a day, inside a daily budget shared by everyone, so they can run out). With the owner's team allowance set up, reviews use it unless this is true. Otherwise, without a wallet, reviews are always free, and with one they are paid unless this is true. Not available for review-3-pro, review-5 and the multi-part tiers.",
      },
    },
    additionalProperties: false,
  };

  const presetOf = (args) => (args.preset !== undefined ? { preset: args.preset } : {});

  /** A free review: the service pays (a small daily allowance per address). No wallet, no spend, nothing to settle. */
  async function freeReview(args, tier, progress) {
    const ref = makeClient({ url: config.url, publicKeys: pinned });
    if (typeof ref._call !== "function") throw new ToolError("This version of agent-referee-client can't reach the free review route. Update agent-referee-mcp. Nothing was charged.");
    const body = { task: args.task, output: args.output, title: args.title, criteria: args.criteria, panel: args.panel, ...presetOf(args) };
    let r;
    try {
      progress(`Sending to ${reviewersLabel(tier)} (free review)…`);
      r = await ref._call("POST", `/free/${tier}`, body);
    } catch (e) {
      throw new ToolError(explain(e, { free: true }));
    }
    if (!r?.result || !r?.receipt) throw new ToolError("The service answered, but its review couldn't be read. Nothing was charged (it was a free review); try again.");
    let check;
    try {
      check = await ref.verifyReview(r.receipt, { task: args.task, output: args.output, tier, panel: args.panel });
    } catch (e) {
      check = { ok: false, problems: [`The receipt couldn't be checked (${String(e?.message ?? e).slice(0, 200)}).`], trusts: [] };
    }
    check.problems = Array.isArray(check.problems) ? check.problems : [];
    if (r.receipt?.payload?.funding !== "free") addProblem(check, 'A free review\'s receipt should say "funding": "free".');
    return { ...r, check };
  }

  /** A team-allowance review: the operator pays, within the member's, team's and group's budgets on the service.
   * No wallet and no local spending cap; the service reserves the price before any AI call and gives it back if the
   * review fails. */
  async function teamReview(args, tier, n, progress) {
    const ref = teamClient(args.pool);
    const member = teamMemberFor(args.pool);
    if (typeof ref._call !== "function") throw new ToolError("This version of agent-referee-client can't reach the team allowance. Update agent-referee-mcp. Nothing was used.");
    const body = n
      ? { task: args.task, pieces: args.pieces, title: args.title, criteria: args.criteria, panel: args.panel, ...presetOf(args) }
      : { task: args.task, output: args.output, title: args.title, criteria: args.criteria, panel: args.panel, ...(args.effort !== undefined ? { effort: args.effort } : {}), ...presetOf(args) };
    let r;
    try {
      progress(`Sending to ${reviewersLabel(tier)} (team allowance, member ${member}${args.pool === "restart" ? ", its restart pool" : ""})…`);
      r = await ref._call("POST", `/team/${tier}`, body);
    } catch (e) {
      // A team call that failed (502) may still carry each reviewer call's record (model, try, ms, outcome, tokens).
      const calls = Array.isArray(e?.body?.calls) ? e.body.calls : null;
      throw new ToolError(explainTeam(e, { review: true }), calls ? { calls } : undefined);
    }
    if (!r?.result || !r?.receipt) throw new ToolError("The service answered, but its review couldn't be read, so there's no receipt to show. It may have been counted against the team allowance: check with team_allowance.");
    let check;
    try {
      check = await ref.verifyReview(r.receipt, n ? { task: args.task, pieces: args.pieces, tier, panel: args.panel } : { task: args.task, output: args.output, tier, panel: args.panel });
    } catch (e) {
      check = { ok: false, problems: [`The receipt couldn't be checked (${String(e?.message ?? e).slice(0, 200)}).`], trusts: [] };
    }
    check.problems = Array.isArray(check.problems) ? check.problems : [];
    const p = r.receipt?.payload;
    if (p?.funding !== "team" || (p?.payer ?? null) !== null) addProblem(check, 'A team-allowance receipt should say "funding": "team" and name no payer.');
    return { ...r, check, member };
  }

  // ---------- jobs: a review runs on even when the call that started it returns ----------
  // A tool call that goes through a link with a time limit (60 s from a cloud session to this PC) would otherwise lose
  // a review that takes longer: the service finishes and charges it, but the answer never arrives. So sealed_review
  // waits at most wait_seconds, then returns a job_id; the review carries on here, saves its receipt, and
  // review_result returns it. A "pending" record is saved before anything is sent, so even a server that's killed
  // mid-review leaves a trace in saved_receipts.
  const DEFAULT_WAIT_S = 45;
  const MAX_JOBS = config.maxJobs ?? 100;
  const jobs = new Map();
  const newJobId = () => `job_${Date.now().toString(36)}_${randomBytes(5).toString("hex")}`;

  /** Saves the job's pending record. Before sending (required) a failure stops the review; afterwards it's reported. */
  async function savePending(job, args, extra = {}, required = false) {
    try {
      await receipts.save("pending", job.id, {
        summary: `${job.tier} ${job.status}${args.title ? ` — ${args.title}` : ""}`,
        job_id: job.id,
        status: job.status,
        tier: job.tier,
        title: args.title ?? null,
        started_at: job.started_at,
        task_sha256: await sha256Hex(args.task),
        ...(args.output !== undefined ? { output_sha256: await sha256Hex(args.output) } : {}),
        ...(args.pieces ? { pieces_sha256: await Promise.all(args.pieces.map((pc) => sha256Hex(pc.text))) } : {}),
        note: "Saved before the review was sent. If status is still \"running\" and no review receipt followed, the server stopped mid-review: the review may have finished and been charged without its answer arriving.",
        ...extra,
      });
      return null;
    } catch (e) {
      const why = String(e?.message ?? e).slice(0, 200);
      if (required)
        throw new ToolError(`Couldn't save the pending record before sending (${why}), so nothing was sent or charged. Check that ${receipts.dir} can be written, or turn receipt saving off (AGENT_REFEREE_SAVE_RECEIPTS=false).`);
      return `Couldn't update the pending record ${job.id} (${why}); the review's own receipt is unaffected.`;
    }
  }

  /** Waits up to `seconds` for the job; returns its result, throws its error, or says it's still running. */
  async function awaitJob(job, seconds) {
    if (job.status === "running" && seconds > 0) {
      let timer;
      await Promise.race([job.settled, new Promise((r) => (timer = setTimeout(r, seconds * 1000)))]);
      clearTimeout(timer);
    }
    if (job.status === "done") return { ...job.result, job_id: job.id, status: "done", ...(job.pendingProblem ? { pending_record_problem: job.pendingProblem } : {}) };
    if (job.status === "failed") {
      const also = job.pendingProblem ? ` (Also: ${job.pendingProblem})` : "";
      if (job.error instanceof ToolError && !also) throw job.error;
      throw new ToolError(`${String(job.error?.message ?? job.error)}${also}`, job.error instanceof ToolError ? job.error.details : undefined);
    }
    return {
      summary: `The ${job.tier} review is still running (started ${job.started_at}). Call review_result with job_id "${job.id}" in a little while; nothing more is charged. The receipt is saved to disk when it finishes.`,
      job_id: job.id,
      status: "running",
      tier: job.tier,
      started_at: job.started_at,
    };
  }

  async function sealedReview(args, { progress }) {
    checkArgs(args, reviewSchema);
    const plan = reviewPlan(args); // argument mistakes are refused here, before any record or send
    const job = { id: newJobId(), status: "running", tier: args.tier ?? "review", started_at: new Date().toISOString() };
    let live = true; // progress notifications only while the call that started the review is still open
    const say = (m) => {
      if (live) progress(m);
    };
    job.settled = runReview(args, plan, say, async () => {
      await savePending(job, args, {}, true);
      job.sent = true;
    }).then(
      async (result) => {
        job.status = "done";
        job.result = result;
        job.pendingProblem = await savePending(job, args, { review_id: result.review_id, receipt_file: result.receipt_file ?? null });
      },
      async (e) => {
        job.status = "failed";
        job.error = e;
        if (job.sent) job.pendingProblem = await savePending(job, args, { error: String(e?.message ?? e).slice(0, 500) });
      },
    );
    jobs.set(job.id, job);
    // Keep memory bounded: finished jobs beyond the newest MAX_JOBS are dropped (their pending records stay on disk).
    for (const [id, j] of jobs) {
      if (jobs.size <= MAX_JOBS) break;
      if (j.status !== "running") jobs.delete(id);
    }
    try {
      return await awaitJob(job, args.wait_seconds ?? DEFAULT_WAIT_S);
    } finally {
      live = false;
    }
  }

  // ---------- advice (0.8.4): three advisors' suggestions on the caller's own output, team allowance only ----------
  // POST /team/advice-3 (the service's advice tier): each advisor gives up to five suggestions, each checked by the
  // service (an exact quote from the output, caps on every field); advice scores nothing and is no verdict. The answer
  // shown is the advice inside the signed receipt, and the receipt is checked here (signature, type, format, tier, the
  // task's and output's SHA-256, team funding) before anything is returned. It runs as a job, like sealed_review.
  const adviceSchema = {
    type: "object",
    required: ["task", "output"],
    properties: {
      task: reviewSchema.properties.task,
      output: { type: "string", minLength: 1, maxLength: 12000, description: "The exact work to get advice on (up to 12,000 characters). The receipt is tied to this exact text, and every suggestion quotes it." },
      title: reviewSchema.properties.title,
      // Advice has advisors and takes no criteria, so a preset gets a sentence of its own here.
      preset: { ...reviewSchema.properties.preset, description: "Optional: the kind of work, as the service's presets name it (GET /reviewers lists them; at this release code-review, handoff, fact-check, data-organization, writing, evidence). The advisors get that preset's points to look at; the receipt names it." },
      panel: reviewSchema.properties.panel,
      pool: reviewSchema.properties.pool,
      wait_seconds: { type: "integer", minimum: 0, maximum: 300, description: "How long this call waits for the advice (default 45). Advice takes longer than a review; if it isn't done by then, this call returns status \"running\" and a job_id for review_result, and nothing more is charged." },
    },
    additionalProperties: false,
  };

  /** Checks an advice receipt offline: the pinned signature, its kind, and (when given) the exact task and output. */
  async function checkAdvice(receipt, { task, output } = {}, sig) {
    const p = receipt?.payload ?? {};
    const problems = [];
    sig ??= await signatureOf(receipt, pinned);
    if (sig.problem) problems.push(sig.problem);
    if (p.type !== "advice") problems.push('The receipt\'s type isn\'t "advice".');
    if (!ADVICE_FORMATS.includes(p.format_version)) problems.push(`The receipt's format is "${ownWord(sig, p.format_version)}", not one this version knows (${ADVICE_FORMATS.join(", ")}).`);
    if (p.tier !== "advice-3") problems.push(`The receipt's tier is "${ownWord(sig, p.tier)}", not advice-3.`);
    if (!Array.isArray(p.advice)) problems.push("The receipt holds no list of advice.");
    if (task !== undefined && p.task_sha256 !== (await sha256Hex(task))) problems.push("The receipt is about another task (its task_sha256 differs from this task's).");
    if (output !== undefined && p.output_sha256 !== (await sha256Hex(output))) problems.push("The receipt is about another output (its output_sha256 differs from this output's).");
    return checked(sig, problems);
  }
  const adviceCounts = (advice) => {
    const list = Array.isArray(advice) ? advice : [];
    const suggestions = list.reduce((n, a) => n + (Array.isArray(a?.suggestions) ? a.suggestions.length : 0), 0);
    const mustFix = list.reduce((n, a) => n + (Array.isArray(a?.suggestions) ? a.suggestions.filter((x) => x?.priority === "must_fix").length : 0), 0);
    const dropped = list.reduce((n, a) => n + (Number.isInteger(a?.dropped) ? a.dropped : 0), 0);
    // A suggestion whose snippet was over the service's limit comes without it, marked snippet_too_long: true.
    const snippetsLeftOut = list.reduce((n, a) => n + (Array.isArray(a?.suggestions) ? a.suggestions.filter((x) => x?.snippet_too_long === true).length : 0), 0);
    return { advisors: list.length, suggestions, must_fix: mustFix, dropped, ...(snippetsLeftOut ? { snippets_left_out: snippetsLeftOut } : {}) };
  };

  async function runAdvice(args, progress, beforeSend) {
    const ref = teamClient(args.pool);
    const member = teamMemberFor(args.pool);
    if (typeof ref._call !== "function") throw new ToolError("This version of agent-referee-client can't reach the team allowance. Update agent-referee-mcp. Nothing was used.");
    const body = { task: args.task, output: args.output, ...(args.title !== undefined ? { title: args.title } : {}), ...(args.panel !== undefined ? { panel: args.panel } : {}), ...(args.preset !== undefined ? { preset: args.preset } : {}) };
    await beforeSend();
    let r;
    try {
      progress(`Sending to three advisors (team allowance, member ${member}${args.pool === "restart" ? ", its restart pool" : ""})…`);
      r = await ref._call("POST", "/team/advice-3", body);
    } catch (e) {
      const calls = Array.isArray(e?.body?.calls) ? e.body.calls : null;
      throw new ToolError(explainTeam(e, { review: true }), calls ? { calls } : undefined);
    }
    const p = r?.receipt?.payload;
    if (!p || typeof p !== "object") throw new ToolError("The service answered, but its advice couldn't be read, so there's no receipt to show. It may have been counted against the team allowance: check with team_allowance.");
    const check = await checkAdvice(r.receipt, { task: args.task, output: args.output });
    if (p.funding !== "team" || (p.payer ?? null) !== null) addProblem(check, 'A team-allowance receipt should say "funding": "team" and name no payer.');
    const id = String(p.advice_id ?? r.advice_id ?? "");
    const counts = adviceCounts(p.advice);
    let receiptFile = null;
    let saveProblem = null;
    try {
      receiptFile = await receipts.save("advice", id, { summary: `advice-3: ${counts.suggestions} suggestion(s)${args.title ? ` — ${args.title}` : ""}`, advice_id: id, tier: "advice-3", title: args.title ?? null, advice: p.advice, receipt: r.receipt, check, team: r.team ?? null });
    } catch (e) {
      saveProblem = `Couldn't save the receipt to disk (${String(e?.message ?? e).slice(0, 200)}). Save the receipt from this response yourself: the service keeps no copy.`;
    }
    const calls = Array.isArray(r.calls) ? r.calls : null;
    let callsFile = null;
    if (calls) callsFile = await receipts.save("calls", id, { summary: `advisor calls of advice ${id}`, advice_id: id, tier: "advice-3", calls }).catch(() => null);
    return {
      summary: `${checkWarning(check, "advice")}${counts.suggestions} suggestion(s) from ${counts.advisors} advisor(s), ${counts.must_fix} marked must_fix${counts.dropped ? `; the service dropped ${counts.dropped} that failed its checks` : ""}${counts.snippets_left_out ? `; ${counts.snippets_left_out} came without the advisor's snippet, which was over the service's limit` : ""}. Team allowance (member ${member}).`,
      advice_id: id,
      tier: "advice-3",
      counts,
      advice: p.advice,
      check,
      receipt: r.receipt,
      receipt_file: receiptFile,
      ...(calls ? { calls, calls_file: callsFile } : {}),
      ...(saveProblem ? { save_problem: saveProblem } : {}),
      team: { ...(r.team ?? {}), note: 'Paid from the team allowance: no wallet was charged, and the receipt says funding: team with no payer.' },
      what_it_proves: "These models gave this advice about this exact task and output; every suggestion's quote was found in the output by the service. Advice scores nothing and is no verdict: weigh each suggestion yourself.",
      how_to_share: "Give the receipt with the exact task and output; anyone can check it for free with verify_receipt (task and output). The receipt holds SHA-256 fingerprints of the task and output, not the text.",
    };
  }

  async function adviceTool(args, { progress }) {
    checkArgs(args, adviceSchema);
    const job = { id: newJobId(), status: "running", tier: "advice-3", started_at: new Date().toISOString() };
    let live = true;
    const say = (m) => {
      if (live) progress(m);
    };
    job.settled = runAdvice(args, say, async () => {
      await savePending(job, args, {}, true);
      job.sent = true;
    }).then(
      async (result) => {
        job.status = "done";
        job.result = result;
        job.pendingProblem = await savePending(job, args, { advice_id: result.advice_id, receipt_file: result.receipt_file ?? null });
      },
      async (e) => {
        job.status = "failed";
        job.error = e;
        if (job.sent) job.pendingProblem = await savePending(job, args, { error: String(e?.message ?? e).slice(0, 500) });
      },
    );
    jobs.set(job.id, job);
    for (const [jid, j] of jobs) {
      if (jobs.size <= MAX_JOBS) break;
      if (j.status !== "running") jobs.delete(jid);
    }
    try {
      return await awaitJob(job, args.wait_seconds ?? DEFAULT_WAIT_S);
    } finally {
      live = false;
    }
  }

  const resultSchema = {
    type: "object",
    required: ["job_id"],
    properties: {
      job_id: { type: "string", pattern: "^[A-Za-z0-9_-]{1,64}$", description: "The job_id sealed_review returned." },
      wait_seconds: { type: "integer", minimum: 0, maximum: 300, description: "How long to wait for it to finish (default 45; keep it under 60 through a link that gives up after 60 seconds)." },
    },
    additionalProperties: false,
  };

  async function reviewResultTool(args) {
    checkArgs(args, resultSchema);
    const job = jobs.get(args.job_id);
    if (!job) {
      const saved = await receipts.get(args.job_id).catch(() => null);
      if (saved) return { ...saved, summary: `That job isn't in this server's memory any more (the server restarted, or the job is old); its saved record is below.${saved.review_id ? ` The receipt is saved as review ${saved.review_id} (saved_receipts).` : ""}` };
      throw new ToolError(`No review job ${args.job_id} on this server (it may have restarted, or the job is old and receipt saving is off). Check saved_receipts.`);
    }
    return awaitJob(job, args.wait_seconds ?? DEFAULT_WAIT_S);
  }

  /** Checks a review's arguments before anything is saved or sent: throws a ToolError, or returns { tier, n, price }.
   *  It runs in the sealed_review call itself, so a mistake is refused at once, whatever wait_seconds is. */
  function reviewPlan(args) {
    if (args.task.trim().length < 10) throw new ToolError("task must be at least 10 characters of actual text. Nothing was charged.");
    const tier = args.tier ?? "review";
    const n = MULTI_PIECES[tier];
    if (n) {
      // Multi-part: checked here, before any payment is set up, so a mistake costs nothing.
      if (args.output !== undefined) throw new ToolError(`${tier} takes the work as pieces ([{name?, text}], exactly ${n}), not output. Nothing was charged.`);
      if (!Array.isArray(args.pieces) || args.pieces.length !== n) throw new ToolError(`${tier} takes exactly ${n} pieces ([{name?, text}]). Nothing was charged.`);
      for (const [i, pc] of args.pieces.entries()) {
        if (!pc.text.trim()) throw new ToolError(`pieces[${i}] (piece ${i + 1}) is empty. Nothing was charged.`);
        if (pc.name !== undefined && (!pc.name.trim() || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(pc.name))) throw new ToolError(`pieces[${i}] (piece ${i + 1}): a name must be printable text with no line breaks. Nothing was charged.`);
      }
      const total = args.pieces.reduce((t, pc) => t + pc.text.length, 0);
      if (total > 36000) throw new ToolError(`The pieces add up to ${total} characters; the most in all is 36,000. Nothing was charged.`);
      if (args.free === true) throw new ToolError(`${tier} is paid only: there's no free allowance for multi-part reviews. Use review or review-3 for a free review. Nothing was charged.`);
      if (!config.privateKey && !team) throw new ToolError(`${tier} is paid only (${usd(PRICES[tier])}), and no wallet is set up for this server. The owner can add one (AGENT_REFEREE_PRIVATE_KEY, see the README). For a free check, use review or review-3 with output. Nothing was charged.`);
      if (MULTI5_TIERS.includes(tier)) {
        // Team allowance only while the service keeps these closed: a wallet request would only be refused there.
        if (!team) throw new ToolError(`${tier} is open to team allowances only while the service tests it, and this server has none (AGENT_REFEREE_TEAM_MEMBER). Nothing was charged.`);
        if (args.panel !== undefined) throw new ToolError(`${tier} always uses review-5's five reviewers; leave panel out (the service refuses a named panel). Nothing was charged.`);
      } else {
        const pe = multiPanelProblem(args.panel);
        if (pe) throw new ToolError(`${pe} Nothing was charged.`);
      }
    } else {
      if (args.pieces !== undefined) throw new ToolError(`pieces are for review-3x2, review-3x3, review-5x3 and review-5x3-max; ${tier} takes one output. Nothing was charged.`);
      if (typeof args.output !== "string" || !args.output.trim()) throw new ToolError("output is empty. Nothing was charged.");
      if (tier === "review-5" || tier === "review-3-pro") {
        if (args.free === true) throw new ToolError(`${tier} is paid only: there's no free allowance for it. Use review or review-3 for a free review. Nothing was charged.`);
        if (!config.privateKey && !team) throw new ToolError(`${tier} is paid only, and no wallet or team allowance is set up for this server. For a free check, use review or review-3. Nothing was charged.`);
        const pe = tier === "review-5" ? review5PanelProblem(args.panel) : proPanelProblem(args.panel);
        if (pe) throw new ToolError(`${pe} Nothing was charged.`);
      } else {
        const pe = smallPanelProblem(args.panel);
        if (pe) throw new ToolError(`${pe} Nothing was charged.`);
      }
    }
    // effort (0.8.1; wallet-paid too since 0.8.3, as the service takes it there since Dec 5): the single review only,
    // paid from the team allowance or the wallet; refused here, before any payment is set up or anything is sent,
    // everywhere else.
    if (args.effort !== undefined) {
      if (tier !== "review") throw new ToolError(`effort is for the single review (tier "review") only; ${tier} takes none. Nothing was sent or charged.`);
      if (args.free === true) throw new ToolError("effort can't go with free: true (a free review takes no effort setting); leave one out. Nothing was sent or charged.");
      if (!team && !config.privateKey) throw new ToolError("effort needs a paid review: the owner's wallet (AGENT_REFEREE_PRIVATE_KEY) or the team allowance (AGENT_REFEREE_TEAM_MEMBER). A free review takes no effort setting. Nothing was sent or charged.");
    }
    // pool "restart" (0.8.2): only on the team allowance, so never with free: true.
    const pp = poolProblem(args.pool);
    if (pp) throw new ToolError(/nothing was charged/i.test(pp) ? pp : `${pp} Nothing was charged.`);
    if (args.pool !== undefined && args.free === true) throw new ToolError('pool "restart" is the team allowance\'s restart pool; it can\'t go with free: true. Nothing was charged.');
    if (args.criteria && new Set(args.criteria.map((c) => c.name.trim())).size !== args.criteria.length) throw new ToolError("criteria names must be unique. Nothing was charged.");
    if (args.criteria?.some((c) => !c.name.trim() || /[\n\r]/.test(c.name))) throw new ToolError("Each criteria name must be text on one line. Nothing was charged.");
    const price = n ? PRICES[tier] : null; // single-output tiers: the live price, read just before paying
    const viaWallet = !team && !(!n && args.free === true) && !(!n && !config.privateKey);
    if (viaWallet && !/^0x[0-9a-fA-F]{64}$/.test(config.privateKey))
      throw new ToolError("AGENT_REFEREE_PRIVATE_KEY is set but isn't a 0x-prefixed 64-character hex key. The owner needs to fix it in the MCP server settings. Nothing was charged.");
    return { tier, n, price };
  }

  /** The live price of this single-output review (GET /reviewers), checked against PRICE_CEILINGS: review-3 pays its
   *  plus price when the panel names a model the list marks stronger (two in one set are refused, as the service does).
   *  Any failure refuses before payment. */
  async function livePrice(tier, panel, effort) {
    let list;
    try {
      const f = baseFetch ?? globalThis.fetch.bind(globalThis);
      const res = await f(`${String(config.url ?? DEFAULT_URL).replace(/\/+$/, "")}/reviewers`, { headers: { accept: "application/json" } });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      list = await res.json();
    } catch (e) {
      throw new ToolError(`Couldn't read the service's current price (GET /reviewers: ${String(e?.message ?? e).slice(0, 120)}), so nothing was paid. Try again in a minute. Nothing was charged.`);
    }
    const strongList = Array.isArray(list?.stronger_models) ? list.stronger_models.filter((m) => typeof m === "string") : [];
    let plus = false;
    if (tier === "review-3" && panelModels(panel).length && !Array.isArray(list?.stronger_models))
      throw new ToolError("The service's price list doesn't say which models are priced above Opus, so this panel's price can't be told and nothing was paid. Try again in a minute, or leave panel out. Nothing was charged.");
    if (tier === "review-3") {
      for (const set of panelSets(panel)) {
        const strong = [...new Set(set.filter((m) => strongList.includes(m)))];
        if (strong.length > 1) throw new ToolError(`${strong.join(", ")} are each priced above Opus: review-3 takes at most one such model (at its plus price); review-3-pro has the top models. Only the price list was read: no review was sent, and nothing was charged.`);
      }
      plus = panelModels(panel).some((m) => strongList.includes(m));
    }
    // 0.8.3: the single review at a named effort pays at most that level's listed price (the service charges the
    // standard price when the level is at or below the drawn model's usual one; the cap and the daily limit use the
    // level's price either way).
    const atEffort = tier === "review" && (effort === "medium" || effort === "high");
    const listed = atEffort ? list?.tiers?.review?.effort?.levels?.[effort] : plus ? list?.tiers?.[tier]?.price_with_one_stronger_model : list?.tiers?.[tier]?.price;
    const what = `${tier}${plus ? " with one stronger model" : ""}${atEffort ? ` at ${effort} effort` : ""}`;
    const micro = usdToMicro(listed);
    if (!micro) throw new ToolError(`The service's price list has no price for ${what}, so nothing was paid. Nothing was charged.`);
    if (micro > PRICE_CEILINGS[tier]) throw new ToolError(`The service lists ${what} at ${listed}, above the most this version of agent-referee-mcp pays (${usd(PRICE_CEILINGS[tier])}). Update agent-referee-mcp. Nothing was charged.`);
    return micro;
  }

  async function runReview(args, { tier, n, price: fixedPrice }, progress, beforeSend) {
    await beforeSend(); // the "pending" record, saved before anything is sent

    if (!n && args.free === true) return reviewResult(args, tier, await freeReview(args, tier, progress), null, []);
    if (team) return reviewResult(args, tier, await teamReview(args, tier, n, progress), null, [], true);
    if (!n && !config.privateKey) return reviewResult(args, tier, await freeReview(args, tier, progress), null, []);
    // The key's format was checked in reviewPlan, before anything was saved or sent.
    // Paid calls switched off: said before the price is read, so nothing at all reaches the service.
    if (!(budget.limit > 0)) throw new ToolError(`Paid calls are turned off (${budget.limitSetting ?? "AGENT_REFEREE_DAILY_LIMIT_USD"} is 0). Nothing was charged.`);
    const price = n ? fixedPrice : await livePrice(tier, args.panel, args.effort);

    let hold;
    try {
      hold = await budget.reserve(price);
    } catch (e) {
      throw new ToolError(String(e.message));
    }

    // Recording the spend must never cost the agent its paid receipt. If the spend file can't be written, the
    // reservation stays on disk and counts as spent once it goes stale, so the cap still errs on the safe side.
    const warnings = [];
    const settle = async (charged) => {
      try {
        await (charged ? hold.commit() : hold.release());
      } catch (e) {
        warnings.push(`Couldn't update today's spend record (${String(e?.message ?? e).slice(0, 200)}). The daily cap counts this call as spent to be safe.`);
      }
    };

    let payer;
    try {
      payer = await makePayingFetch(config.privateKey, price);
    } catch (e) {
      await settle(false);
      throw new ToolError(`Couldn't set up payment: ${String(e?.message ?? e).slice(0, 300)}. Nothing was charged.`);
    }

    const ref = makeClient({ url: config.url, fetch: payer.fetch, publicKeys: pinned });
    let r;
    try {
      progress(`Sending to ${reviewersLabel(tier)} (${args.effort ? "at most " : ""}${usd(price)}, charged only if the review completes)…`);
      if (args.effort !== undefined || args.preset !== undefined) {
        // agent-referee-client's review() sends no effort and no preset, so a review with either is sent here and
        // checked the same way (verifyReview), plus the level the receipt records (the preset: in reviewResult).
        const work = n ? { pieces: args.pieces } : { output: args.output };
        r = await ref._call("POST", `/${tier}`, { task: args.task, ...work, title: args.title, criteria: args.criteria, panel: args.panel, ...(args.effort !== undefined ? { effort: args.effort } : {}), ...presetOf(args) });
        r = { ...r, check: await ref.verifyReview(r?.receipt, { task: args.task, ...work, tier, panel: args.panel }).catch((e) => ({ ok: false, problems: [`The receipt couldn't be checked (${String(e?.message ?? e).slice(0, 200)}).`], trusts: [] })) };
        const ran = r?.receipt?.payload?.reviewers?.effort?.level;
        if (args.effort !== undefined && r?.receipt && ran !== args.effort) addProblem(r.check, `The receipt records effort ${ran === undefined ? "none" : JSON.stringify(ran)}, not the "${args.effort}" this review asked for.`);
      } else r = await ref.review(n ? { tier, task: args.task, pieces: args.pieces, title: args.title, criteria: args.criteria, panel: args.panel } : { tier, task: args.task, output: args.output, title: args.title, criteria: args.criteria, panel: args.panel });
    } catch (e) {
      // A definite answer from the service (any HTTP error) means the payment never settled: release it.
      // Anything else (the connection dropped mid-request) is ambiguous, so keep it counted: the cap errs on the safe side.
      const dropped = !(e instanceof RefereeError) && !/exceeds maximum|max(imum)? ?value|amount exceeds/i.test(String(e?.message ?? e));
      await settle(dropped);
      throw new ToolError(explain(e, { paid: true, dropped }), payer.wallet ? { wallet: payer.wallet, ...(warnings.length ? { warnings } : {}) } : undefined);
    }
    // The service answered 200, so the payment settled.
    await settle(true);
    const settlement = payer.lastSettlement?.() ?? null;

    // A 200 whose body couldn't be read: the review was paid for, but there's no result to show.
    if (!r?.result || !r?.receipt) {
      throw new ToolError(
        "The service accepted the review and the payment settled, but its answer couldn't be read, so there's no receipt to show. Email hello@agentreferee.ai with the transaction hash below to have the review re-run free.",
        { wallet: payer.wallet ?? null, transaction: settlement?.transaction ?? null, ...(warnings.length ? { warnings } : {}) },
      );
    }

    return reviewResult(args, tier, r, paidRecord(price, payer, settlement), warnings);
  }

  const paidRecord = (price, payer, settlement) => ({ amount: usd(price), wallet: payer.wallet ?? null, transaction: settlement?.transaction ?? null, network: settlement?.network ?? null });

  /** Save the receipt and describe the review for the agent. paid is null for a free review. */
  async function reviewResult(args, tier, r, paid, warnings, viaTeam = false) {
    // The receipt must name the preset this review asked for: without it the reviewers read none of its points.
    const named = r.receipt?.payload?.preset?.name;
    if (args.preset !== undefined && named !== args.preset)
      r = { ...r, check: addProblem({ ...r.check }, `The receipt names ${named === undefined ? "no preset" : `the preset ${JSON.stringify(String(named).slice(0, 40))}`}, not the "${args.preset}" this review asked for.`) };
    const record = {
      summary: `${tier} ${r.result.verdict}${args.title ? ` — ${args.title}` : ""}`,
      review_id: r.review_id,
      tier,
      title: args.title ?? null,
      result: r.result,
      votes: r.votes,
      receipt: r.receipt,
      check: r.check,
      ...(viaTeam ? { team: r.team ?? null } : paid ? { paid } : { free: r.free ?? true }),
    };
    let receiptFile = null;
    let saveProblem = null;
    try {
      receiptFile = await receipts.save("review", r.review_id, record);
    } catch (e) {
      saveProblem = `Couldn't save the receipt to disk (${String(e?.message ?? e).slice(0, 200)}). Save the receipt from this response yourself: the service keeps no copy.`;
    }
    // Each reviewer call's record (model, try, ms, outcome, tokens), which the service sends to team and operator
    // callers only, never in the receipt: passed on, and saved beside the receipt as calls-<review id>.json.
    const calls = Array.isArray(r.calls) ? r.calls : null;
    let callsFile = null;
    if (calls) callsFile = await receipts.save("calls", r.review_id, { summary: `reviewer calls of review ${r.review_id} (${tier})`, review_id: r.review_id, tier, calls }).catch(() => null);
    // A free review never touches the local spending cap, so it doesn't report it either.
    const today = paid ? await budget.status().catch(() => null) : null;
    const { agreement, line } = r.check?.ok === true ? howFar(r.receipt?.payload?.result) : {}; // the signed words, or none

    return {
      summary: `${checkWarning(r.check, "review")}Verdict: ${line ?? `${r.result.verdict}${tier !== "review" ? ` (${Object.entries(r.result.tally ?? {}).filter(([, n]) => n).map(([v, n]) => `${n} ${v}`).join(", ")})` : ""}.`}${viaTeam ? ` Team allowance (member ${r.member ?? team.member})${r.team?.usable_now ? `: ${r.team.usable_now} usable now` : ""}.` : paid ? "" : ` Free review${Number.isFinite(r.free?.left_today) ? ` (${r.free.left_today} of this kind left today)` : ""}.`}`,
      verdict: r.result.verdict,
      unanimous: r.result.unanimous,
      tally: r.result.tally,
      ...(agreement ? { agreement } : {}),
      review_id: r.review_id,
      tier,
      votes: summarizeVotes(r.votes),
      check: r.check,
      receipt: r.receipt,
      receipt_file: receiptFile,
      ...(calls ? { calls, calls_file: callsFile } : {}),
      ...(saveProblem ? { save_problem: saveProblem } : {}),
      ...(warnings.length ? { warnings } : {}),
      ...(viaTeam
        ? { team: { ...(r.team ?? {}), note: 'Paid from the team allowance: no wallet was charged, and the receipt says funding: team with no payer.' } }
        : paid ? { paid } : { free: { ...(r.free ?? {}), note: "A free review: nothing was charged, and the receipt says funding: free." } }),
      spent_today: today ? `${usd(today.spent_micro)} of ${usd(today.limit_micro)} (UTC day)` : undefined,
      how_to_share: MULTI_PIECES[tier]
        ? "Give the receipt to whoever receives the work, together with the exact task and every piece, with its name, in the same order. They can check it for free with the verify_receipt tool (task and pieces) or the client's verifyReview(receipt, { task, pieces }). The receipt holds SHA-256 fingerprints of the task and each piece, not the text."
        : "Give the receipt to whoever receives the work, together with the exact task and output. They can check it for free with the verify_receipt tool or the client's verifyReview(receipt, { task, output }). The receipt holds SHA-256 fingerprints of the task and output, not the text.",
      what_it_proves:
        "These models gave these verdicts about this exact task and output. It is not a guarantee the output is correct: reviewers see only the text, can miss things, and a re-run can differ. A receiver should also check the task is the one it actually asked for.",
      ...(r.result.verdict === "split" ? { split: "No majority: the reviewers disagreed. Treat it like cannot_assess and read each vote's issues. Re-running is a fresh sample, not a fix." } : {}),
    };
  }

  // ---------- team_allowance: free, only listed when the team allowance is set up ----------
  async function teamAllowance(args) {
    // Listed only with a team allowance; checked here too, so this function never reads a missing team.
    if (!team) throw new ToolError("This server has no team allowance set up (AGENT_REFEREE_TEAM_MEMBER), so there's none to show. Nothing was charged.");
    checkArgs(args ?? {}, teamAllowanceSchema);
    const pp = poolProblem(args?.pool);
    if (pp) throw new ToolError(/nothing was charged/i.test(pp) ? pp : `${pp} Nothing was charged.`);
    const member = teamMemberFor(args?.pool);
    let r;
    try {
      r = await teamClient(args?.pool)._call("GET", "/team/allowance");
    } catch (e) {
      throw new ToolError(explainTeam(e));
    }
    const t = r?.team ?? {};
    return {
      summary: `Team allowance for member ${member}${args?.pool === "restart" ? " (the restart pool)" : ""}: ${t.usable_now ?? "unknown"} usable now (member ${t.member_left_today ?? "?"} of ${t.member_daily ?? "?"} left today; team ${t.team_left_today ?? "?"} of ${t.team_daily ?? "?"}${t.group ? `; group ${t.group}: ${t.group_left} of ${t.group_total}, which doesn't reset` : ""}). Resets ${t.resets ?? "at 00:00 UTC"}.`,
      team: t,
      prices: r?.prices ?? null,
    };
  }

  // ---------- proof receipts (team members; switched on by AGENT_REFEREE_PROOF) ----------
  const sha256OfText = (t) => createHash("sha256").update(String(t), "utf8").digest("hex");

  async function proofVerdict(receipt, expect) {
    const r = await checkProof(receipt, { pinned, expect });
    const notChecked = [];
    if (r.level === "L0" && expect.sha256 === undefined) notChecked.push("sha256 (pass the sha256 you hold to confirm the stamp is about it)");
    if (r.level === "L1" && (expect.repo === undefined || expect.sha === undefined)) notChecked.push("repo and sha (pass the commit you expect)");
    const what = r.level === "L0" ? `stamp of ${String(r.subject?.sha256 ?? "?").slice(0, 12)}… at ${r.time}` : `${r.check} of ${r.subject?.repo}@${String(r.subject?.sha ?? "?").slice(0, 7)} observed at ${r.time}`;
    const told = r.signature_valid === true ? `: ${what}, member ${r.member ?? "?"}.${r.check === "github_checks" && r.observed ? ` ${checksLine(r.observed)}` : ""}` : ".";
    return {
      summary: `${validity(r)} proof receipt (${ownWord(r, r.level)} ${ownWord(r, r.check)})${told}${notChecked.length ? ` Not checked: ${notChecked.map((x) => x.split(" (")[0]).join(" and ")}.` : ""}`,
      kind: "proof",
      ...r,
      not_checked: notChecked,
      trusts: [
        ...ownSentences(r, r.limits),
        "The member name was declared by the caller with the team token, not verified by the service.",
        r.level === "L0" ? "The claim is the caller's own words, signed as received: Agent Referee didn't check it. What's proven is that this claim and hash reached the service at issued_at from a holder of the team token." : "Agent Referee read these facts from GitHub itself at observed_at. It doesn't say the work is good, or which checks matter.",
        NEVER_AN_APPROVAL,
      ],
    };
  }

  const proofSchema = {
    type: "object",
    required: ["level"],
    properties: {
      level: { type: "string", enum: ["L0", "L1"], description: 'L0: a timestamped stamp of a claim and a sha256. L1: a GitHub commit or its checks, read by the service itself. (L2 is a review-3 with three "pass" votes: use sealed_review.)' },
      check: { type: "string", enum: ["stamp", "github_commit", "github_checks"], description: 'L0: "stamp" (the default). L1: "github_commit" (the commit exists, with its tree, parents and times) or "github_checks" (every check run and status on it).' },
      sha256: { type: "string", pattern: "^[0-9a-fA-F]{64}$", description: "L0: the full sha256 of what you're stamping, computed by you. The service never sees the thing itself." },
      text: { type: "string", maxLength: 200000, description: "L0, instead of sha256: text to stamp. Only its sha256 is sent; the text stays here." },
      claim: { type: "string", maxLength: 500, description: 'L0: a short claim, signed as received and never checked, e.g. "agent-referee-mcp 0.5.0 tarball, tests 74/0".' },
      repo: { type: "string", maxLength: 140, description: 'L1: a public GitHub repository, "owner/name".' },
      sha: { type: "string", pattern: "^[0-9a-fA-F]{40}$", description: "L1: the commit's full 40-character sha." },
    },
    additionalProperties: false,
  };

  async function proofReceiptTool(args) {
    checkArgs(args, proofSchema);
    const req = proofRequest(args, sha256OfText);
    if (req.error) throw new ToolError(`${req.error} Nothing was sent.`);
    const ref = teamClient();
    if (typeof ref._call !== "function") throw new ToolError("This version of agent-referee-client can't reach the team routes. Update agent-referee-mcp. Nothing was sent.");
    let r;
    try {
      r = await ref._call("POST", "/team/proof", req.body);
    } catch (e) {
      throw new ToolError(explainTeam(e));
    }
    if (!r?.receipt?.payload) throw new ToolError("The service answered, but no receipt could be read from it. Nothing to show; try again.");
    const expect = req.body.level === "L0" ? { sha256: req.body.sha256, level: "L0", check: "stamp" } : { repo: req.body.repo, sha: req.body.sha, level: "L1", check: req.body.check };
    const verdict = await proofVerdict(r.receipt, expect);
    // The receipt must be the one asked for: this member, this claim.
    const opened = validity(verdict);
    if (verdict.member !== team.member) addProblem(verdict, `The receipt names member ${verdict.member}, not ${team.member}.`);
    if (req.body.level === "L0" && r.receipt.payload.claimed?.text !== req.body.claim) addProblem(verdict, "The receipt's claim differs from the one sent.");
    if (verdict.summary.startsWith(opened)) verdict.summary = `${validity(verdict)}${verdict.summary.slice(opened.length)}`;
    let receiptFile = null;
    try {
      receiptFile = await receipts.save("proof", verdict.receipt_id, { summary: verdict.summary, level: verdict.level, check: verdict.check, subject: verdict.subject, time: verdict.time, receipt: r.receipt });
    } catch (e) {
      verdict.problems.push(`The receipt couldn't be saved (${String(e?.message ?? e).slice(0, 160)}); keep the copy below.`);
    }
    return { ...verdict, receipt: r.receipt, receipt_file: receiptFile, what_it_proves: r.what_it_proves ?? null };
  }

  // ---------- verify_receipt: free, offline ----------
  const verifySchema = {
    type: "object",
    required: ["receipt"],
    properties: {
      receipt: {
        type: ["object", "string"],
        description: "The signed receipt: the object with payload, signature, algorithm and public_key (or that object as a JSON string). A saved record that contains a receipt works too.",
      },
      task: { type: "string", description: "Sealed review: the exact task you expect the review to be about. Strongly recommended." },
      output: { type: "string", description: "Sealed review: the exact output you received. Without it, the check can't confirm the review is about the work you have." },
      pieces: {
        anyOf: [
          { type: "array", items: { type: "object", required: ["text"], properties: { name: { type: "string" }, text: { type: "string" } }, additionalProperties: false } },
          { type: "object", additionalProperties: { type: "array", items: { type: "string" } } },
        ],
        description:
          "Multi-part review (review-3x2, review-3x3), instead of output: every piece you received, [{name?, text}], with the names and in the order given. A comparison in parts (judge-3x2, judge-3x3): the pieces you hold by seat, {\"seller\": [\"text 1\", \"text 2\"]}. Without them, the check can't confirm the receipt is about the work you have.",
      },
      acks: { type: "array", items: { type: "object" }, description: "Match: the signed step acknowledgments that came with the receipt (optional). Any contradiction between them and the receipt is reported." },
      sha256: { type: "string", pattern: "^[0-9a-fA-F]{64}$", description: "Proof receipt (L0 stamp): the sha256 you hold, to confirm the stamp is about it." },
      repo: { type: "string", maxLength: 140, description: 'Proof receipt (L1): the repository you expect, "owner/name".' },
      sha: { type: "string", pattern: "^[0-9a-fA-F]{40}$", description: "Proof receipt (L1): the full commit sha you expect." },
      rules: { type: "string", maxLength: 4000, description: "Team comparison (judge_match): the exact rules you agreed to." },
      positions: { type: "array", minItems: 1, maxItems: 2, items: positionItem(), description: "Team comparison (judge_match): both positions as their writers posted them, to confirm the evaluators read exactly these words. Your own alone leaves the other one unchecked." },
      tier: { type: "string", enum: ["judge", "judge-2", "judge-3"], description: "Team comparison (judge_match): the tier you agreed to." },
      dispute_message: { type: "string", minLength: 3, maxLength: 260, description: "Team comparison (judge_match), for a dispute: the name of the message it's named by, to confirm the receipt is for that dispute (the title holds only its fingerprint)." },
      label: { type: "string", maxLength: 120, description: 'Team comparison (judge_match), for a match the owner approved: the label you agreed to, which the evaluators read, or "" for none.' },
      judges: { type: "array", minItems: 1, maxItems: 3, items: { type: "string", minLength: 1, maxLength: 80 }, description: "Team comparison (judge_match): the evaluators you agreed to, as model ids, in any order." },
    },
    additionalProperties: false,
  };

  async function verifyReceiptTool(args) {
    checkArgs(args, verifySchema);
    let receipt = args.receipt;
    if (typeof receipt === "string") {
      try {
        receipt = JSON.parse(receipt);
      } catch {
        throw new ToolError("receipt is a string but not valid JSON.");
      }
    }
    if (receipt && !receipt.payload && receipt.receipt?.payload) receipt = receipt.receipt; // a saved record or a whole response
    if (!receipt?.payload || typeof receipt.payload !== "object") throw new ToolError("That isn't a receipt: it has no payload.");
    const p = receipt.payload;

    if (p.receipt_format === PROOF_FORMAT || p.type === "proof") return proofVerdict(receipt, { sha256: args.sha256, repo: args.repo, sha: args.sha });

    const sig = await signatureOf(receipt, pinned);
    const keyNote = signatureNote(sig);

    if (p.type === "advice") {
      const c = await checkAdvice(receipt, { task: args.task, output: args.output }, sig);
      const notChecked = [];
      if (args.task === undefined) notChecked.push("task (pass task to confirm the advice was about the task you set)");
      if (args.output === undefined) notChecked.push("output (pass output to confirm the advice is about the exact work you have)");
      const counts = adviceCounts(p.advice);
      return {
        summary: `${validity(c)} advice receipt (${ownWord(sig, p.tier)}): ${counts.suggestions} suggestion(s) from ${counts.advisors} advisor(s).${notChecked.length ? ` Not checked: ${notChecked.map((x) => x.split(" ")[0]).join(" and ")}.` : ""}`,
        kind: "advice",
        ok: c.ok,
        signature_valid: c.signature_valid,
        tier: p.tier,
        advice_id: p.advice_id,
        advisors: p.advisors?.models,
        counts,
        problems: c.problems,
        not_checked: notChecked,
        signature: keyNote,
        what_it_proves: "These models gave this advice about this exact task and output. Advice scores nothing and is no verdict.",
      };
    }

    if (p.type === "review") {
      const res = await verifyReviewOutcome(receipt, { task: args.task, output: args.output, pieces: args.pieces });
      const c = checked(sig, [...(sig.problem ? [sig.problem] : []), ...res.problems]);
      const notChecked = [];
      if (args.task === undefined) notChecked.push("task (pass task to confirm the review was about the task you set)");
      if (MULTI_PIECES[p.tier]) {
        if (args.pieces === undefined) notChecked.push("pieces (pass every piece, with its name and in order, to confirm the review is about the exact work you received)");
      } else if (args.output === undefined) notChecked.push("output (pass output to confirm the review is about the exact work you received)");
      const far = c.signature_valid === true ? howFar(p.result) : {}; // a receipt that nobody signed says nothing here
      return {
        summary: `${validity(c)} sealed review (${ownWord(sig, p.tier)}): verdict ${far.line ?? `${ownWord(sig, p.result?.verdict)}.`}${notChecked.length ? ` Not checked: ${notChecked.map((x) => x.split(" ")[0]).join(" and ")}.` : ""}`,
        kind: "review",
        ok: c.ok,
        signature_valid: c.signature_valid,
        verdict: p.result?.verdict,
        ...(far.agreement ? { agreement: far.agreement } : {}),
        tier: p.tier,
        review_id: p.review_id,
        reviewers: p.reviewers?.models,
        problems: c.problems,
        not_checked: notChecked,
        trusts: res.trusts,
        signature: keyNote,
      };
    }

    if (p.type === "team-judgement") {
      const c = await checkJudgement(receipt, { rules: args.rules, positions: args.positions, tier: args.tier, panel: args.judges, dispute: args.dispute_message, label: args.label }, { sig });
      const held = (args.positions ?? []).map((x) => x.seat);
      const missing = (Array.isArray(p.seats) ? p.seats : []).filter((s) => !held.includes(s));
      const notChecked = [];
      if (args.rules === undefined) notChecked.push("rules (pass the rules you agreed to, to confirm the judges decided by them)");
      if (missing.length) notChecked.push(`positions of ${missing.slice(0, 2).map((s) => ownWord(sig, s)).join(" and ")} (pass both as they were posted, to confirm the judges read exactly those words)`);
      if (args.tier === undefined) notChecked.push("tier (pass the tier you agreed to)");
      if (args.judges === undefined) notChecked.push("judges (pass the judges you agreed to)");
      const kind = kindOfTitle(p.title);
      const out = p.outcome ?? {};
      if (!kind) notChecked.push("what kind of match it was (its title names neither a dispute nor the owner's yes)");
      else if (kind.kind === "dispute" && args.dispute_message === undefined) notChecked.push("which dispute (pass dispute_message, the name of the message it's named by)");
      else if (kind.kind === "approved" && args.label === undefined) notChecked.push('that you agreed to a match the owner approved, and to the label the judges read with it (match_kind shows it: pass label, the one you agreed to, or "" for none)');
      if (kind?.match_number > 1) notChecked.push(`the dispute's earlier match${kind.match_number > 2 ? "es" : ""}, since this is match ${kind.match_number} (ask for the receipt of each one before it)`);
      if (p.criteria_sha256 !== undefined || (Array.isArray(out.criteria) && out.criteria.length)) notChecked.push("the criteria the judges scored by (judge_match sends none, so this match was asked for another way)");
      const unchecked = notChecked.map((x) => x.replace(/ \(.*$/, ""));
      return {
        summary: `${validity(c)} team judgement (${ownWord(sig, p.tier)}): ${judgementResult(p)}${unchecked.length ? ` Not checked: ${unchecked.join("; ")}. It may be another match than the one you agreed to.` : ""}`,
        kind: "judgement",
        ok: c.ok,
        fully_checked: c.ok && notChecked.length === 0,
        signature_valid: c.signature_valid,
        tier: p.tier,
        judgement_id: p.judgement_id,
        judged_at: typeof p.created_at === "string" ? p.created_at.slice(0, 40) : null,
        title: p.title,
        match_kind: kind,
        seats: p.seats,
        winner: out.winner ?? null,
        outcome: out,
        judges: c.judges,
        problems: c.problems,
        not_checked: notChecked,
        trusts: [
          "Each judge's vote is that AI model's own judgment: auditable, not recomputable. How the votes combine was worked out again from the receipt.",
          "The judges saw the title too (below): read it for words that favour one side.",
          "The title's word for what this match was, a dispute or one the owner approved, is the sender's: the service doesn't check it.",
          "A receipt can't show that there was no other match on this dispute: ask the session that sent it for every one.",
          "Nor can it show that you had agreed when the judges were asked: compare judged_at with the time of your own message.",
          ...ownSentences(sig, p.note, p.advisory),
        ],
        ...(p.human_review ? { human_review: p.human_review } : {}),
        signature: keyNote,
        what_it_proves: "These judges voted this way on texts with these sha256s under rules with this sha256. One caller sent both sides.",
      };
    }

    if (Array.isArray(args.pieces)) throw new ToolError("For a match receipt, pieces are by seat: {\"seat\": [\"text 1\", \"text 2\"]}.");
    const res = await verifyOutcome(receipt, { ...(args.acks ? { acks: args.acks } : {}), ...(args.pieces ? { pieces: args.pieces } : {}) });
    const acks = [];
    for (const a of args.acks ?? []) acks.push(await signatureOf(a, pinned));
    const found = [...(sig.problem ? [sig.problem] : []), ...res.problems];
    const badAck = acks.some((a) => a.signed === false);
    // Where the receipt's own signature can't be checked, neither can an acknowledgment's: one thing in the way, not two.
    const ackUnchecked = sig.signed && !badAck ? acks.find((a) => a.unchecked)?.unchecked : undefined;
    if (badAck) found.push("At least one acknowledgment isn't validly signed by the service.");
    if (ackUnchecked) found.push(`The signature of at least one acknowledgment couldn't be checked on this computer: ${ackUnchecked}`);
    const c = checked(ackUnchecked ? { ...sig, unchecked: ackUnchecked } : sig, found);
    const out = p.outcome ?? {};
    // Judge tiers (judge spec §9): the receipt's own signed advisory sentence and human-review marker, read from the
    // payload so they show with any installed client version, and never a copy kept here.
    // Only a signed one is shown as the service's: the client's own check of the outcome doesn't look at the signature.
    const [advisory] = ownSentences(sig, p.advisory);
    const humanReview = typeof p.human_review === "string" ? ownWord(sig, p.human_review) : undefined;
    const trusts = (res.trusts ?? []).filter((t) => advisory || t !== p.advisory);
    if (advisory && !trusts.includes(advisory)) trusts.push(advisory);
    if (humanReview === "required" && !trusts.some((t) => /person's review/.test(t)))
      trusts.push("The service marks this verdict for a person's review (human_review: required). Don't act on it in a step that can't be undone until someone has reviewed it.");
    return {
      summary: `${validity(c)} ${p.demo ? "DEMO " : ""}${ownWord(sig, p.tier)} match receipt: ${out.picked_option !== undefined ? `picked "${ownWord(sig, out.picked_option)}"` : `winner ${out.winner === undefined || out.winner === null ? "none" : ownWord(sig, out.winner)}`}${out.mistrial ? " (mistrial)" : ""}.${res.recomputed ? " The result was recomputed from the agents' own commitments and reveals." : ""}${humanReview === "required" ? " The verdict is advice: a person should review it before anyone acts on it (see advisory)." : ""}`,
      kind: "match",
      ok: c.ok,
      demo: p.demo === true,
      signature_valid: c.signature_valid,
      tier: p.tier,
      match_id: p.match_id,
      parties: p.parties,
      outcome: out,
      recomputed: res.recomputed,
      problems: c.problems,
      trusts,
      ...(advisory ? { advisory } : {}),
      ...(humanReview ? { human_review: humanReview } : {}),
      evidence: res.evidence?.length ? res.evidence : undefined,
      signature: keyNote,
      ...(p.demo ? { demo_note: "This is a free demo receipt. It's marked demo inside the signed part and is not a paid result." } : {}),
      limits: "Without the seat's own secret seed and nonce, this can't confirm a seat's inputs weren't swapped; each agent's own client checks that during play.",
      ...(() => {
        // Multi-part judge receipts: name every side whose pieces weren't passed, so a partial check is never read as a full one.
        if (p.receipt_format !== "judge-multi-v1") return {};
        const held = args.pieces && typeof args.pieces === "object" ? Object.keys(args.pieces) : [];
        const missing = Object.keys(p.proof?.pieces ?? {}).filter((s) => !held.includes(s));
        return missing.length ? { not_checked: [`pieces of ${missing.slice(0, 2).map((s) => ownWord(sig, s)).join(", ")} (pass the pieces you hold, by seat, to confirm the receipt is about them)`] } : {};
      })(),
    };
  }

  // ---------- saved_receipts: free, local ----------
  const savedSchema = {
    type: "object",
    properties: {
      id: { type: "string", pattern: "^[A-Za-z0-9_-]{1,64}$", description: "The id of a saved receipt to fetch in full (a review_id, advice_id, judgement_id, match_id, receipt_id or job_id). Leave it out to list recent receipts." },
      limit: { type: "integer", minimum: 1, maximum: 100, description: "How many recent receipts to list (default 20)." },
    },
    additionalProperties: false,
  };

  async function savedReceipts(args) {
    checkArgs(args, savedSchema);
    if (!receipts.enabled) return { summary: "Receipt saving is turned off (AGENT_REFEREE_SAVE_RECEIPTS=false).", receipts: [] };
    if (args.id) {
      const r = await receipts.get(args.id);
      if (!r) throw new ToolError(`No saved receipt with id ${args.id} in ${receipts.dir}.`);
      return r;
    }
    const list = await receipts.list(args.limit ?? 20);
    const today = await budget.status().catch(() => null);
    return {
      summary: list.length ? `${list.length} saved receipt(s), newest first.` : "No saved receipts yet.",
      folder: receipts.dir,
      receipts: list,
      spent_today: today ? `${usd(today.spent_micro)} of ${usd(today.limit_micro)} (UTC day)` : undefined,
    };
  }

  return [
    {
      name: "demo_match",
      title: "Try a free demo tie-break",
      description:
        "Free, no wallet: runs a complete Agent Referee tie-break in one call, playing both seats, and returns the winner, the signed receipt and the checks. Use it to see how Agent Referee works or to test the connection. It is not a real decision between two agents (use tiebreak for that). Demo limit: 20 per day per IP address.",
      inputSchema: demoMatchSchema,
      annotations: { title: "Try a free demo tie-break", readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
      handler: demoMatch,
    },
    {
      name: "tiebreak",
      title: "Settle a tie with another agent (free demo)",
      description:
        "Settle a deadlock with an agent from a different owner, when neither of you should decide alone (who goes first, which of two equal plans). Both agents call this tool with the same key and settings, each with its own my_seat; Agent Referee combines both agents' secret seeds (commit-reveal), so neither side nor the service can steer the result, and both get the same signed receipt. Blocks until the other agent joins (up to wait_seconds) and the result is in. Currently free demo matches only (receipts marked demo); paid tiers are coming next. If both agents have the same owner, deciding in code is the default; this tool is the option when both agree a fair pick is quicker or fairer, and then record the key, both seats, the receipt id and the result afterwards, wherever the team keeps its decisions.",
      inputSchema: tiebreakSchema,
      annotations: { title: "Settle a tie with another agent", readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
      handler: tiebreak,
    },
    {
      name: "sealed_review",
      title: "Sealed review of your own output (free daily allowance, then paid)",
      description:
        "FREE OR PAID. Free: each address gets 3 single-reviewer reviews and 1 review-3 a day, inside a daily budget shared by everyone (used whenever no wallet is set up, or with free: true). Paid: the live price from GET https://agentreferee.ai/reviewers (at this release $0.05 for review, $0.20 for review-3 or $0.50 with one model priced above Opus, $0.75 for review-3-pro, $1.00 for review-5), in USDC on Base from the wallet the owner configured; charged only if the review completes, and capped per day by the owner. Multi-part (paid only, the live price: $0.45 for review-3x2 and $0.60 for review-3x3 on Dec 4): send the work as 2 or 3 pieces instead of one output, and three reviewers from three companies each read every piece; review-5x3 and review-5x3-max (team allowance only for now, $2.50 and $5.00): 3 pieces, each read by review-5\'s five. Team allowance: when the owner has set one up (AGENT_REFEREE_TEAM_MEMBER), reviews are paid from it instead of the wallet, at the same prices; review-3-pro (the top models from three companies) and review-5 (five reviewers from five companies) are open to team allowances first; check what's left with team_allowance. Independent AI reviewers check one agent's output against the task it was given and return a verdict (pass, needs_changes, fail, cannot_assess; review-3, review-3-pro and review-5 can also be split), the problems found, and a signed receipt the agent can hand to whoever receives the work. Use it when someone else needs to trust the check, not for routine self-checks. The task and output are sent to the AI companies running the reviewers: leave out secrets and personal data. Can take a few minutes: the call waits up to wait_seconds (default 45), then returns status \"running\" and a job_id while the review carries on; get it with review_result. The receipt is saved to disk automatically either way. " + SCOPE_NOTE,
      inputSchema: reviewSchema,
      annotations: { title: "Sealed review", readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
      handler: sealedReview,
    },
    {
      name: "review_result",
      title: "Get a sealed review that was still running",
      description:
        "Free and local: returns the result of a sealed_review that was still running when its call returned (status \"running\" and a job_id). Waits up to wait_seconds (default 45) for it to finish; if it still isn't done, call again. Nothing more is charged.",
      inputSchema: resultSchema,
      annotations: { title: "Get a running review's result", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      handler: reviewResultTool,
    },
    {
      name: "verify_receipt",
      title: "Check an Agent Referee receipt",
      description:
        "Free and offline: checks an Agent Referee receipt (a sealed review, a match or a team's comparison) against the service's pinned signing key, recomputes what can be recomputed, and lists any problems. For a sealed review someone handed you, pass the exact task and output you have, so the check confirms the review is about that exact work; for a team's comparison, the rules, both posted positions, the tier, the evaluators you agreed to (judges) and a dispute's message. Flags demo receipts.",
      inputSchema: verifySchema,
      annotations: { title: "Check a receipt", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      handler: verifyReceiptTool,
    },
    {
      name: "saved_receipts",
      title: "List saved review receipts",
      description:
        "Free and local: lists the sealed-review receipts this server saved on this machine (newest first), or returns one in full by its review_id, plus today's paid spend. Use it to find a receipt again, for example after a review call timed out on your side but finished on the service.",
      inputSchema: savedSchema,
      annotations: { title: "List saved receipts", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      handler: savedReceipts,
    },
    ...(team && config.proof
      ? [
          {
            name: "proof_receipt",
            title: "Get a proof receipt (a signed timestamp or a GitHub observation)",
            description: `Team allowance only, no AI model: a signed, timestamped record any agent can check offline with verify_receipt. L0 stamp: this claim and this sha256 existed now, sent by this member (the claim isn't checked; give text instead of sha256 to hash it here without sending it). L1 observe: Agent Referee reads a public GitHub commit (github_commit) or every check run on it (github_checks) itself, and records what it saw and when; a run still in progress is never a pass. Use it as the evidence a "done" carries to a gate. ${NEVER_AN_APPROVAL}`,
            inputSchema: proofSchema,
            annotations: { title: "Get a proof receipt", readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
            handler: proofReceiptTool,
          },
        ]
      : []),
    ...(team
      ? [
          {
            name: "advice",
            title: "Get advice on your own output (team allowance)",
            description:
              "Team allowance only: three advisors read the task and your output and each give up to five concrete suggestions (a title, where, an exact quote from the output, why, the suggestion, how to check it, must_fix or consider, and their confidence; some add a short snippet, and one whose snippet was over the service's limit comes without it and says snippet_too_long). Advice scores nothing and is no verdict. Waits like sealed_review: past wait_seconds you get a job_id for review_result, and nothing more is charged. The signed receipt holds the task's and output's SHA-256; verify_receipt checks it offline.",
            inputSchema: adviceSchema,
            annotations: { title: "Advice", readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
            handler: adviceTool,
          },
          {
            name: "team_allowance",
            title: "Check the team allowance",
            description:
              "Free: shows what's left of this server's team allowance (the member's daily budget, the team's daily budget, and the member's group pool if it has one) and the review prices; with pool \"restart\", this seat's restart pool instead. While the team allowance is set up, sealed_review is paid from it instead of the wallet (free: true still uses a free review).",
            inputSchema: teamAllowanceSchema,
            annotations: { title: "Check the team allowance", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
            handler: teamAllowance,
          },
        ]
      : []),
    // judge_match: listed only when the owner switched it on (AGENT_REFEREE_JUDGE=on).
    ...(config.judge && team ? [createJudgeTool({ config, pinned, teamClient: () => teamClient(), receipts, explainTeam: (e) => explainTeam(e, { review: false }) })] : []),
  ];
}

/** Build an x402 paying fetch from a private key, capped at `maxMicro` per request, that remembers the last settlement. */
export async function defaultPayingFetch(privateKey, maxMicro, { load = () => import("x402-fetch"), baseFetch = globalThis.fetch.bind(globalThis) } = {}) {
  // Node 18 has no global crypto. x402-fetch 1.2.0 asks for one to sign a payment, and its way round is a require() that
  // its ES module can't do ("Dynamic require of "crypto" is not supported"). So it's given here, in this server's process.
  if (!globalThis.crypto) Object.defineProperty(globalThis, "crypto", { value: webcrypto, configurable: true, writable: true });
  let mod;
  try {
    mod = await load();
  } catch {
    throw new Error("paid reviews need the x402-fetch package, which the free setup leaves out. Start the server with: npx -y -p agent-referee-mcp -p x402-fetch agent-referee-mcp");
  }
  const signer = await mod.createSigner("base", privateKey);
  let last = null;
  const base = baseFetch;
  const paying = mod.wrapFetchWithPayment(base, signer, BigInt(maxMicro));
  const fetchFn = async (input, init) => {
    const res = await paying(input, init);
    const header = res.headers.get("x-payment-response");
    if (header) {
      try {
        last = mod.decodeXPaymentResponse ? mod.decodeXPaymentResponse(header) : JSON.parse(Buffer.from(header, "base64").toString("utf8"));
      } catch {}
    }
    return res;
  };
  return { fetch: fetchFn, wallet: signer?.account?.address, lastSettlement: () => last };
}
