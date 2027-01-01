// The gate's policy: which actions are owner-only, whose keys sign approvals and receipts, and what each kind of
// "done" must carry. The owner writes it; the gate refuses to start unless its sha256 matches the one pinned in the
// gate's own settings (GATE_POLICY_SHA256), so a session that edits the file stops the gate instead of loosening it.
import { createHash } from "node:crypto";

export const POLICY_FORMAT = "agent-referee-gate-policy-v1";
const KEY = /^[A-Za-z0-9+/]{43}=$/; // a base64 Ed25519 public key (32 bytes)
// Canonical spelling only: the same 32 bytes have several base64 spellings, so keys are compared as decoded bytes too.
const canonicalKey = (k) => KEY.test(k) && Buffer.from(k, "base64").length === 32 && Buffer.from(k, "base64").toString("base64") === k;
const SUBJECT_OF = { L0: "sha256", L1: "commit", L2: "sha256" };

// 0.8.4: a key on the policy must be a point of the prime-order group, in its one canonical encoding.
// A small-order point (one of the 8 whose 8th multiple is the identity) lets anyone make a signature that verifies
// (R the identity, S zero), and nobody holds its private key; a non-canonical or off-curve encoding is refused too.
// Plain BigInt Edwards arithmetic (curve25519, a = -1), kept in this one file so the loader stays self-contained.
const ED_P = 2n ** 255n - 19n;
const edMod = (a) => ((a % ED_P) + ED_P) % ED_P;
const edPow = (b, e) => {
  let r = 1n;
  b = edMod(b);
  while (e > 0n) {
    if (e & 1n) r = (r * b) % ED_P;
    b = (b * b) % ED_P;
    e >>= 1n;
  }
  return r;
};
const edInv = (a) => edPow(a, ED_P - 2n);
const ED_D = edMod(-121665n * edInv(121666n));
const ED_SQRT_M1 = edPow(2n, (ED_P - 1n) / 4n);
// Environment names a step may not be given: they change what a program loads or runs (or whether it checks who it
// talks to), or they are the gate's own.
export const STEERS = /^(path|pathext|comspec|systemroot|windir|temp|tmp|tmpdir|shell|ifs|env|bash_env|zdotdir|psmodulepath|node_options|node_path|node_compile_cache|node_tls_reject_unauthorized|openssl_.*|ld_.*|dyld_.*|python(path|home|startup|inspect)|perl5(lib|opt|db)|perllib|ruby(opt|lib)|(jdk_|_)?java_(tool_)?options|classpath|dotnet_startup_hooks|cor(eclr)?_.*|git_.*|npm_config_.*|gate_.*|ar_step_run)$/i;

/** Decodes a 32-byte encoding: { point } or { problem }. */
export function edDecode(bytes) {
  if (bytes.length !== 32) return { problem: "not 32 bytes" };
  const sign = bytes[31] >> 7;
  let y = 0n;
  for (let i = 31; i >= 0; i--) y = (y << 8n) | BigInt(i === 31 ? bytes[i] & 0x7f : bytes[i]);
  if (y >= ED_P) return { problem: "a non-canonical encoding" };
  const y2 = (y * y) % ED_P;
  const x2 = edMod((y2 - 1n) * edInv(ED_D * y2 + 1n));
  let x = edPow(x2, (ED_P + 3n) / 8n);
  if (edMod(x * x - x2) !== 0n) x = (x * ED_SQRT_M1) % ED_P;
  if (edMod(x * x - x2) !== 0n) return { problem: "not a point on the curve" };
  if (x === 0n && sign === 1) return { problem: "a non-canonical encoding" };
  if (Number(x & 1n) !== sign) x = ED_P - x;
  return { point: [x, y] };
}
/** Adds two points (the unified twisted Edwards formula; complete for this curve). */
export function edAdd([x1, y1], [x2, y2]) {
  const t = (ED_D * x1 * x2 % ED_P) * y1 * y2 % ED_P;
  return [edMod((x1 * y2 + y1 * x2) * edInv(1n + t)), edMod((y1 * y2 + x1 * x2) * edInv(1n - t))];
}
// 0.8.4: a real key with a small-order point added is outside the prime-order subgroup. Only its holder can
// sign, but its signatures verify under some libraries' rules and not others', so it is refused too: [L]A must be the
// identity. Extended coordinates (X, Y, Z, T), so the multiplication needs no inversion per step.
const ED_L = 2n ** 252n + 27742317777372353535851937790883648493n;
function edAddX([x1, y1, z1, t1], [x2, y2, z2, t2]) {
  const a = edMod((y1 - x1) * (y2 - x2)), b = edMod((y1 + x1) * (y2 + x2));
  const c = edMod(2n * ((t1 * t2) % ED_P) * ED_D), d = edMod(2n * z1 * z2);
  const e = b - a, f = d - c, g = d + c, h = b + a;
  return [edMod(e * f), edMod(g * h), edMod(f * g), edMod(e * h)];
}
function edMulX(n, p) {
  let q = [0n, 1n, 1n, 0n];
  for (; n > 0n; n >>= 1n, p = edAddX(p, p)) if (n & 1n) q = edAddX(q, p);
  return q;
}
/** Why a base64 public key can't be trusted, or null. */
export function weakKeyReason(k) {
  const d = edDecode(Buffer.from(String(k), "base64"));
  if (d.problem) return d.problem;
  let q = d.point;
  for (let i = 0; i < 3; i++) q = edAdd(q, q);
  if (q[0] === 0n && q[1] === 1n) return "a small-order point";
  const [x, y] = d.point;
  const r = edMulX(ED_L, [x, y, 1n, (x * y) % ED_P]);
  return r[0] === 0n && r[1] === r[2] ? null : "a point outside the prime-order subgroup";
}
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
    else for (const k of p[field]) {
      const why = weakKeyReason(k);
      if (why === "a point outside the prime-order subgroup") problems.push(`${field} holds ${k.slice(0, 8)}…, which is ${why}: its signatures verify under some rules and not others, so it is refused.`);
      else if (why) problems.push(`${field} holds ${k.slice(0, 8)}…, which is ${why}: anyone could make a signature it accepts, so it is refused.`);
    }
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
  const absList = (v) => Array.isArray(v) && v.every((d) => typeof d === "string" && ABS.test(d));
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
      // Names that decide what the program loads or runs, or that the gate sets itself. Letter case doesn't tell two
      // names apart on Windows, so it doesn't here.
      for (const [field, names] of [["key_env", [s.key_env]], ["env_pass", Array.isArray(s.env_pass) ? s.env_pass : []]])
        for (const v of names) if (typeof v === "string" && STEERS.test(v)) problems.push(`${at}.${field} names ${v}, which can change what the program loads or runs, or is the gate's own; it is refused.`);
      if (Array.isArray(s.env_pass) && typeof s.key_env === "string" && s.env_pass.some((v) => typeof v === "string" && v.toLowerCase() === s.key_env.toLowerCase())) problems.push(`${at}.env_pass names key_env's variable, which holds the key; leave it out.`);
      if (s.path_dirs !== undefined && !(absList(s.path_dirs) && s.path_dirs.every((d) => !/[;:"]/.test(d.replace(/^[A-Za-z]:/, ""))))) problems.push(`${at}.path_dirs must list full paths of folders (one folder each), or be left out.`);
      if (s.show_output !== undefined && typeof s.show_output !== "boolean") problems.push(`${at}.show_output must be true or false (default false: the output stays in the gate's folder).`);
      const t = s.timeout_seconds ?? 300;
      if (!Number.isInteger(t) || t < 1 || t > 3600) problems.push(`${at}.timeout_seconds must be a whole number from 1 to 3600.`);
    }
  // An approval names the action and the target, not the step: where two steps could both take it, the session would pick
  // which program and which key it runs.
  if (steps && typeof steps === "object" && !Array.isArray(steps)) {
    const list = Object.entries(steps).filter(([, s]) => s && typeof s.target_prefix === "string" && s.target_prefix);
    list.forEach(([a, x], i) =>
      list.slice(i + 1).forEach(([b, y]) => {
        if (x.action === y.action && (x.target_prefix.startsWith(y.target_prefix) || y.target_prefix.startsWith(x.target_prefix)))
          problems.push(`steps.${a} and steps.${b} have the same action, and one's target_prefix starts with the other's, so one approval would fit both. Give each a prefix of its own, e.g. "npm:pkg-a@" and "npm:pkg-b@".`);
      }),
    );
  }
  // The gate can't see which folders sessions are given, so a policy with steps must say (an empty list says none).
  if (p.session_folders !== undefined && !absList(p.session_folders)) problems.push("session_folders must list full paths: every folder a session can open. The gate refuses its state folder, any key file and anything a step runs inside one.");
  else if (p.session_folders === undefined && steps && typeof steps === "object" && Object.keys(steps).length) problems.push("steps needs session_folders: the full path of every folder a session can open, so the gate can refuse a key file inside one ([] if there is none).");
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
    session_folders: p.session_folders ?? [],
    steps: typeof steps === "object" && !Array.isArray(steps) ? steps : {},
    done,
    budgets: { daily_usd: budgets.daily_usd ?? {}, default_daily_usd: budgets.default_daily_usd ?? 0 },
  };
}
