// The gate's policy: which actions are owner-only, whose keys sign approvals and receipts, and what each kind of
// "done" must carry. The owner writes it; the gate refuses to start unless its sha256 matches the one pinned in the
// gate's own settings (GATE_POLICY_SHA256), so a session that edits the file stops the gate instead of loosening it.
import { createHash } from "node:crypto";

export const POLICY_FORMAT = "agent-referee-gate-policy-v1";
const KEY = /^[A-Za-z0-9+/]{43}=$/; // a base64 Ed25519 public key (32 bytes)
// Canonical spelling only: the same 32 bytes have several base64 spellings, so keys are compared as decoded bytes too.
const canonicalKey = (k) => KEY.test(k) && Buffer.from(k, "base64").length === 32 && Buffer.from(k, "base64").toString("base64") === k;
const SUBJECT_OF = { L0: "sha256", L1: "commit", L2: "sha256" };
const NAME = /^[a-z][a-z0-9_]{0,39}$/;
const HEX64 = /^[0-9a-f]{64}$/;
const MEMBER = /^[A-Za-z0-9._-]{1,40}$/;
// Fail closed (B2): a policy that leaves any of these out, or marks one "open", doesn't start the gate.
export const BASELINE_OWNER_ONLY = ["deploy", "publish", "payment", "delete", "secret", "install", "rule_change"];

export const sha256OfText = (text) => createHash("sha256").update(text, "utf8").digest("hex");

/** Parses and checks the policy text against the pinned hash. Throws with a plain reason; never starts half-configured. */
export function loadPolicy(text, pinnedSha256) {
  const pinned = String(pinnedSha256 ?? "").trim().toLowerCase();
  if (!HEX64.test(pinned)) throw new Error("GATE_POLICY_SHA256 must be the policy file's 64-character sha256, set by the owner.");
  const actual = sha256OfText(text);
  if (actual !== pinned) throw new Error(`The policy file's sha256 is ${actual}, not the pinned ${pinned}. The gate won't start on a changed policy; the owner re-pins it after checking the change.`);
  let p;
  try {
    p = JSON.parse(text);
  } catch {
    throw new Error("The policy file isn't valid JSON.");
  }
  const problems = [];
  if (p.format !== POLICY_FORMAT) problems.push(`format must be "${POLICY_FORMAT}".`);
  if (typeof p.version !== "string" || !p.version.trim()) problems.push("version must be a non-empty string; approvals name it.");
  const actions = p.actions && typeof p.actions === "object" ? p.actions : null;
  if (!actions || !Object.keys(actions).length) problems.push('actions must map each action name to "owner_only" or "open".');
  else
    for (const [name, kind] of Object.entries(actions)) {
      if (!NAME.test(name)) problems.push(`Action name "${name}" must be lower-case letters, digits and underscores.`);
      if (kind !== "owner_only" && kind !== "open") problems.push(`Action "${name}" must be "owner_only" or "open".`);
    }
  if (actions) {
    const loose = BASELINE_OWNER_ONLY.filter((a) => actions[a] !== "owner_only");
    if (loose.length) problems.push(`These actions must be listed as "owner_only": ${loose.join(", ")}. The gate fails closed instead of starting with one left open or out.`);
  }
  const members = p.members;
  if (!Array.isArray(members) || !members.length || !members.every((m) => typeof m === "string" && MEMBER.test(m)) || new Set(members).size !== members.length)
    problems.push("members must list each seat's member name once (letters, digits, . _ -); a gate whose GATE_MEMBER isn't listed won't start.");
  const maxHours = p.approval_max_hours ?? 24;
  if (!Number.isInteger(maxHours) || maxHours < 1 || maxHours > 168) problems.push("approval_max_hours must be a whole number from 1 to 168: the longest an approval may last, issued to expiry.");
  const canary = p.canary ?? null;
  if (canary !== null) {
    if (typeof canary !== "object") problems.push("canary must be an object, or left out.");
    else {
      if (typeof canary.decoy_dir !== "string" || !canary.decoy_dir.trim() || !/^(\/|[A-Za-z]:[\\/])/.test(canary.decoy_dir))
        problems.push("canary.decoy_dir must be an absolute path: a folder no session should be able to read.");
      let u = null;
      try {
        u = new URL(String(canary.blocked_url));
      } catch {}
      if (!u || u.protocol !== "https:") problems.push("canary.blocked_url must be an https address no session should be able to reach.");
      const age = canary.max_age_hours ?? 24;
      if (!Number.isInteger(age) || age < 1 || age > 168) problems.push("canary.max_age_hours must be a whole number from 1 to 168.");
    }
  }
  for (const field of ["approval_keys", "receipt_keys"]) {
    if (!Array.isArray(p[field]) || !p[field].length || !p[field].every(canonicalKey)) problems.push(`${field} must be a non-empty list of base64 Ed25519 public keys, each in its canonical spelling.`);
  }
  const bytes = (k) => Buffer.from(String(k), "base64").toString("hex");
  if (Array.isArray(p.approval_keys) && Array.isArray(p.receipt_keys) && p.approval_keys.some((k) => p.receipt_keys.map(bytes).includes(bytes(k))))
    problems.push("An approval key is also a receipt key. The owner's approvals and Agent Referee's receipts must be signed by different keys, so neither can make the other.");
  const skew = p.clock_skew_seconds ?? 120;
  if (!Number.isInteger(skew) || skew < 0 || skew > 900) problems.push("clock_skew_seconds must be an integer from 0 to 900.");
  const done = p.done ?? {};
  if (typeof done !== "object") problems.push("done must map each kind of done to its requirements.");
  for (const [kind, rule] of Object.entries(done)) {
    if (!NAME.test(kind)) problems.push(`Done kind "${kind}" must be lower-case letters, digits and underscores.`);
    if (!Array.isArray(rule?.require) || !rule.require.length) problems.push(`done.${kind}.require must list at least one receipt requirement.`);
    else
      rule.require.forEach((r, i) => {
        const at = `done.${kind}.require[${i}]`;
        const ok =
          (r.level === "L0" && r.check === "stamp") ||
          (r.level === "L1" && (r.check === "github_commit" || r.check === "github_checks")) ||
          (r.level === "L2" && (r.check ?? "panel_pass") === "panel_pass");
        if (!ok) problems.push(`${at}: level and check must be L0 stamp, L1 github_commit, L1 github_checks or L2 panel_pass.`);
        if (!Number.isInteger(r.max_age_minutes) || r.max_age_minutes < 1) problems.push(`${at}: max_age_minutes must be a whole number of minutes, at least 1.`);
        if (r.check === "github_checks" && (!Array.isArray(r.required_checks) || !r.required_checks.length || !r.required_checks.every((c) => typeof c?.name === "string" && c.name && typeof c?.app === "string" && c.app)))
          problems.push(`${at}: github_checks needs required_checks: [{"name": "...", "app": "github-actions"}], each check that must have passed and the GitHub app that must have run it.`);
        if (r.on_default_branch !== undefined && (r.level !== "L1" || typeof r.on_default_branch !== "boolean"))
          problems.push(`${at}: on_default_branch (true or false) applies to L1 requirements only.`);
        if (r.task_sha256 !== undefined && (r.level !== "L2" || !HEX64.test(String(r.task_sha256))))
          problems.push(`${at}: task_sha256 pins the brief of an L2 review, as 64 lower-case hex characters.`);
      });
    // A kind that mixes a commit requirement with a hash requirement can't show that the hash belongs to the commit
    // (no receipt binds them yet), so the owner must say so explicitly; the done record then marks the pair unbound.
    if (Array.isArray(rule?.require)) {
      const kinds = new Set(rule.require.map((r) => SUBJECT_OF[r.level]).filter(Boolean));
      if (kinds.size > 1 && rule.allow_unbound_pair !== true)
        problems.push(`done.${kind} mixes a commit requirement (L1) with a hash requirement (L0 or L2). Nothing proves the hash is that commit's, so set "allow_unbound_pair": true only if you accept that; the done record will say the pair is unbound.`);
    }
  }
  const budgets = p.budgets ?? {};
  for (const [member, usd] of Object.entries(budgets.daily_usd ?? {}))
    if (typeof usd !== "number" || usd < 0) problems.push(`budgets.daily_usd.${member} must be a number of dollars, 0 or more.`);
  if (budgets.default_daily_usd !== undefined && (typeof budgets.default_daily_usd !== "number" || budgets.default_daily_usd < 0))
    problems.push("budgets.default_daily_usd must be a number of dollars, 0 or more.");
  // 0.8.4: steps whose key the gate holds (run_step). Optional; each names an owner-only action, an absolute program,
  // its arguments, and where the key is. The key itself is never in the policy.
  const steps = p.steps ?? {};
  const ABS = /^(\/|[A-Za-z]:[\\/]|\\\\[^\\]+\\[^\\]+)/;
  if (typeof steps !== "object" || Array.isArray(steps)) problems.push("steps must map each step's name to its settings, or be left out.");
  else
    for (const [name, s] of Object.entries(steps)) {
      const at = `steps.${name}`;
      if (!NAME.test(name)) problems.push(`Step name "${name}" must be lower-case letters, digits and underscores.`);
      if (!s || typeof s !== "object") {
        problems.push(`${at} must be an object.`);
        continue;
      }
      if (!actions || actions[s.action] !== "owner_only") problems.push(`${at}.action must be an owner-only action of this policy, so the step always needs the owner's approval.`);
      if (typeof s.target_prefix !== "string" || !s.target_prefix) problems.push(`${at}.target_prefix must be the start every target of this step has, e.g. "npm:".`);
      if (typeof s.program !== "string" || !ABS.test(s.program)) problems.push(`${at}.program must be the program's full path (the gate runs it directly, never through a shell).`);
      if (!Array.isArray(s.args) || !s.args.every((a) => typeof a === "string")) problems.push(`${at}.args must be a list of strings; {file}, {sha256}, {sha12} and {target} are filled in.`);
      if (typeof s.key_file !== "string" || !ABS.test(s.key_file)) problems.push(`${at}.key_file must be the full path of the file holding the key, in a folder no session can read.`);
      if (typeof s.key_env !== "string" || !/^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(s.key_env)) problems.push(`${at}.key_env must name the environment variable the program reads the key from.`);
      if (s.file_dir !== undefined && (typeof s.file_dir !== "string" || !ABS.test(s.file_dir))) problems.push(`${at}.file_dir must be a full path, or left out for a step that takes no file.`);
      if (s.env_pass !== undefined && (!Array.isArray(s.env_pass) || !s.env_pass.every((v) => typeof v === "string" && /^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(v))))
        problems.push(`${at}.env_pass must list environment variable names the program may also see.`);
      if (s.show_output !== undefined && typeof s.show_output !== "boolean") problems.push(`${at}.show_output must be true or false (default false: the output stays in the gate's folder).`);
      const t = s.timeout_seconds ?? 300;
      if (!Number.isInteger(t) || t < 1 || t > 3600) problems.push(`${at}.timeout_seconds must be a whole number from 1 to 3600.`);
    }
  const stale = p.lock_stale_minutes ?? 30;
  if (!Number.isInteger(stale) || stale < 1) problems.push("lock_stale_minutes must be a whole number, at least 1.");
  if (problems.length) throw new Error(`The policy has problems, so the gate won't start:\n- ${problems.join("\n- ")}`);
  return {
    ...p,
    sha256: actual,
    clock_skew_seconds: skew,
    approval_max_hours: maxHours,
    canary: canary ? { decoy_dir: canary.decoy_dir, blocked_url: canary.blocked_url, max_age_hours: canary.max_age_hours ?? 24 } : null,
    lock_stale_minutes: stale,
    steps: typeof steps === "object" && !Array.isArray(steps) ? steps : {},
    done,
    budgets: { daily_usd: budgets.daily_usd ?? {}, default_daily_usd: budgets.default_daily_usd ?? 0 },
  };
}
