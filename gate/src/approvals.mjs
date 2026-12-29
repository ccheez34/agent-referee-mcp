// Owner approvals: records signed with the owner's own key, never Agent
// Referee's. The gate stores and checks them; it can't make one. An approval (v2, B2) names the seat it's for (the
// member), the exact action and target with its hash, the policy version, an expiry and a one-time nonce, and it is
// used once. A revocation is another owner-signed record naming the nonce.
import { canonicalJson, verifySignature } from "agent-referee-client";
import { createHash } from "node:crypto";

/**
 * Why a signature couldn't be checked on this computer, or null for any other error (0.8.7). agent-referee-client throws
 * it where Ed25519 can't be checked at all, and where a check stopped with an error. It is no word against the record,
 * and never a yes: whoever asked refuses.
 */
export const uncheckable = (e) =>
  e?.code === "signature_check_unavailable" || e?.code === "no_web_crypto" ? String(e.message ?? e.code).slice(0, 300).replace(/[.\s]+$/, "") : null;

/** A policy key's fingerprint for the decision log: the first 12 hex of the sha256 of its raw bytes (not secret). */
export const keyFingerprint = (k) => createHash("sha256").update(Buffer.from(String(k), "base64")).digest("hex").slice(0, 12);

export const APPROVAL_FORMAT = "agent-referee-owner-approval-v2";
const OLD_FORMAT = "agent-referee-owner-approval-v1";
export const MEMBER = /^[A-Za-z0-9._-]{1,40}$/;
const HEX64 = /^[0-9a-f]{64}$/;
const NONCE = /^[0-9a-f]{24,64}$/;
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/;
export const MAX_USES = 1; // used once (B2): another use needs another approval

/** What a record has to look like before its signature is even checked. Returns a problem, or null. */
function shapeProblem(p) {
  if (!p || typeof p !== "object") return "no payload";
  // A revocation only takes permission away, so one in the old format still counts.
  if (p.format === OLD_FORMAT && p.type !== "revocation") return `format ${OLD_FORMAT} names no seat; the owner signs it again as ${APPROVAL_FORMAT}`;
  if (p.format !== APPROVAL_FORMAT && p.format !== OLD_FORMAT) return `format isn't ${APPROVAL_FORMAT}`;
  if (!NONCE.test(String(p.nonce ?? ""))) return "nonce must be 24 to 64 lower-case hex characters";
  const validTime = (v) => ISO.test(String(v ?? "")) && Number.isFinite(Date.parse(v));
  if (!validTime(p.issued_at)) return "issued_at must be a real ISO time in UTC";
  if (p.type === "revocation") return null;
  if (p.type !== "approval") return 'type must be "approval" or "revocation"';
  if (!MEMBER.test(String(p.member ?? ""))) return "member (the seat it's for) is missing or isn't a member name";
  if (typeof p.action !== "string" || !p.action) return "action is missing";
  if (typeof p.target !== "string" || !p.target) return "target is missing";
  if (p.target_sha256 !== null && !HEX64.test(String(p.target_sha256))) return "target_sha256 must be 64 lower-case hex characters, or null";
  if (typeof p.policy_version !== "string") return "policy_version is missing";
  if (!validTime(p.expires_at)) return "expires_at must be a real ISO time in UTC";
  if (Date.parse(p.expires_at) <= Date.parse(p.issued_at)) return "expires_at must be after issued_at";
  const uses = p.max_uses === undefined ? 1 : p.max_uses; // null isn't "left out"
  if (uses !== 1) return "max_uses must be 1 (or left out): an approval is used once";
  return null;
}

/** Fetches the approvals record: an owner-run service (URL) or a file. Throws if it can't be read: callers fail closed.
 * The list it gives back carries `servedAt`: the time of the page's own answer in milliseconds, or null. */
export async function loadApprovalRecords({ file, url, fetchImpl = fetch, readText }) {
  let data;
  let at = NaN; // the time by the page itself
  if (url) {
    if (!/^https:\/\//i.test(url)) throw new Error("The approvals record's address must be https."); // the settings check this too; both fail closed
    const res = await fetchImpl(url, { headers: { accept: "application/json" }, redirect: "error", signal: AbortSignal.timeout(10_000) });
    if (res.status === 423) {
      // 0.8.3: the owner's freeze, said by the page itself (423 with {"frozen": true}); any other 423 is just unreadable.
      const body = await res.json().catch(() => null);
      if (body && body.frozen === true) throw Object.assign(new Error("The approvals page is frozen by its owner."), { frozen: true });
    }
    if (!res.ok) throw new Error(`The approvals record answered ${res.status}.`);
    data = await res.json();
    at = Date.parse(res.headers?.get?.("date") ?? "");
  } else if (file) {
    data = JSON.parse(await readText(file));
  } else return [];
  const list = Array.isArray(data) ? data : Array.isArray(data?.approvals) ? data.approvals : null;
  if (!list) throw new Error('The approvals record must be a list of signed records, or {"approvals": [...]}.');
  // servedAt is no record: it is the page's own clock (its answer's Date), for the reader that judges an approval's end.
  // A file has none.
  return Object.assign([...list], { servedAt: Number.isNaN(at) ? null : at });
}

/**
 * Sorts signed records into verified approvals and revoked nonces. Where a signature can't be checked on this computer it
 * throws (uncheckable says why), so a revocation that couldn't be read is never passed over in silence. Records that fail shape or signature are kept as
 * "rejected" with a reason, so check_action can say why nothing matched. Only the policy's approval keys count;
 * the key inside the envelope is never trusted alone.
 */
export async function sortRecords(records, approvalKeys) {
  const approvals = [];
  const revoked = new Set();
  const rejected = [];
  for (const r of records) {
    const p = r?.payload;
    const problem = shapeProblem(p);
    if (problem) {
      rejected.push({ nonce: p?.nonce ?? null, why: problem });
      continue;
    }
    // 0.8.4: find which of the policy's keys verifies the record, so an allowed decision can name it.
    // Each key is tried alone; only the policy's keys count, as before.
    let signer = null;
    for (const k of approvalKeys) {
      if (await verifySignature(r, [k])) {
        signer = k;
        break;
      }
    }
    if (!signer) {
      rejected.push({ nonce: p.nonce, why: "not signed by the owner's approval key" });
      continue;
    }
    if (p.type === "revocation") revoked.add(p.nonce);
    else approvals.push({ ...p, max_uses: p.max_uses ?? 1, canonical: canonicalJson(p), key_fp: keyFingerprint(signer) });
  }
  return { approvals, revoked, rejected };
}

/** Why one verified approval doesn't fit a request (or null if it does, apart from uses). */
export function mismatch(a, req, { policyVersion, now, skewMs, revoked, maxLifeMs }) {
  if (a.action !== req.action) return null; // not a candidate at all
  if (a.member !== req.member) return `approval ${a.nonce.slice(0, 8)} is for seat "${a.member}", not this one`;
  if (a.target !== req.target) return `approval ${a.nonce.slice(0, 8)} is for target "${a.target.slice(0, 120)}", not this one`;
  if ((a.target_sha256 ?? null) !== (req.target_sha256 ?? null))
    return `approval ${a.nonce.slice(0, 8)} is for a different version of the target (target_sha256 differs)`;
  if (a.policy_version !== policyVersion) return `approval ${a.nonce.slice(0, 8)} was made under policy ${a.policy_version}, not ${policyVersion}`;
  if (Date.parse(a.issued_at) > now + skewMs) return `approval ${a.nonce.slice(0, 8)} is dated in the future`;
  if (Date.parse(a.expires_at) <= now) return `approval ${a.nonce.slice(0, 8)} expired at ${a.expires_at}`;
  if (Date.parse(a.expires_at) - Date.parse(a.issued_at) > maxLifeMs)
    return `approval ${a.nonce.slice(0, 8)} lasts longer than the policy allows (approval_max_hours)`;
  if (revoked.has(a.nonce)) return `approval ${a.nonce.slice(0, 8)} was revoked`;
  return "";
}
