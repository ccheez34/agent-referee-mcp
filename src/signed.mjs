// Is this signed by one of the service's pinned keys? Three answers, the same for every tool: yes, no, or not checked on
// this computer, with the reason (0.8.7). "Not checked" is never told as a bad signature, since it says nothing against
// the receipt, and it is never told as a good one either: `ok` stays false.
import { verifySignature } from "agent-referee-client";

const said = (e) => String(e?.message || e).slice(0, 300).replace(/([^.!?])$/, "$1.");

/** { signed: true | false | null, problem: a sentence or null, unchecked?: why }. null: it couldn't be checked here. */
export async function signatureOf(doc, publicKeys) {
  try {
    const signed = (await verifySignature(doc, publicKeys)) === true;
    return { signed, problem: signed ? null : "The receipt's signature doesn't check out against the service's key." };
  } catch (e) {
    return { signed: null, problem: `The receipt's signature couldn't be checked on this computer: ${said(e)}`, unchecked: said(e) };
  }
}

/** What a check gives back about the signature. `unchecked` is there only when the signature is all that's in the way, as
 * in agent-referee-client's own checks, so a receipt with something wrong in it never reads as merely unchecked. */
export const checked = (sig, problems) => ({
  ok: problems.length === 0,
  signature_valid: sig.signed,
  problems,
  ...(sig.unchecked && problems.length === 1 ? { unchecked: sig.unchecked } : {}),
});

/** The word a summary opens with. */
export const validity = (check) => (check.ok ? "Valid" : check.unchecked ? "NOT CHECKED:" : "NOT valid");

/** The sentence about the signature alone. */
export const signatureNote = (sig) =>
  sig.signed
    ? "Signed by Agent Referee's pinned key (checked offline)."
    : sig.unchecked
      ? `The signature was NOT checked, so this says nothing for or against the receipt: ${sig.unchecked} Don't rely on it until it has been checked.`
      : "The signature does NOT check out against Agent Referee's pinned key: this receipt may be forged or altered. Don't rely on it.";

/** What a summary says first when the check of something just received isn't ok; "" when it is. */
export const checkWarning = (check, what) =>
  check?.ok === true
    ? ""
    : check?.unchecked
      ? `NOT CHECKED: the receipt's signature couldn't be checked on this computer (see check.problems). Keep the receipt, and have it checked before you rely on this ${what}. `
      : `WARNING: the receipt check FAILED (see check.problems); don't rely on this ${what}. `;

/** A word that a receipt says of itself, for a summary. Whoever hands a receipt over may have written it, a whole sentence
 * where a tier or a winner belongs too. So until the service's signature holds, only a plain label is repeated. */
export const ownWord = (sig, v) => ((sig.signed ?? sig.signature_valid) === true ? String(v) : typeof v === "string" && /^[A-Za-z0-9_-]{1,32}$/.test(v) ? v : "something odd");

/** The sentences that a receipt brings along (its note, its limits), for what an answer vouches for: only signed ones. */
export const ownSentences = (sig, ...list) => ((sig.signed ?? sig.signature_valid) === true ? list.filter((x) => typeof x === "string" && x.trim()) : []);

/** Adds something that is wrong to a check: from then on it isn't merely unchecked. */
export function addProblem(check, problem) {
  check.problems = [...(Array.isArray(check.problems) ? check.problems : []), problem];
  check.ok = false;
  delete check.unchecked;
  return check;
}
