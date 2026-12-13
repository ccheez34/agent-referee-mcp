// 0.8.4 (6.0's WK1): the policy loader refuses keys anyone could sign for: the 8 small-order points, non-canonical
// encodings and encodings off the curve. The small-order points are found here by arithmetic ([L]Q for random curve
// points Q), not copied from a list, and L itself is checked against real keys.
import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes, webcrypto } from "node:crypto";
import { verifySignature, canonicalJson } from "agent-referee-client";
import { edDecode, edAdd, weakKeyReason } from "../src/policy.mjs";
import { pinnedPolicy, owner, referee, keypair, approval } from "./helpers.mjs";

const P = 2n ** 255n - 19n;
const L = 2n ** 252n + 27742317777372353535851937790883648493n;
const ID = [0n, 1n];
const isId = (q) => q[0] === 0n && q[1] === 1n;
function mul(q, n) {
  let r = ID;
  for (let a = q; n > 0n; n >>= 1n, a = edAdd(a, a)) if (n & 1n) r = edAdd(r, a);
  return r;
}
function encode([x, y]) {
  const b = Buffer.alloc(32);
  for (let i = 0, v = y; i < 32; i++, v >>= 8n) b[i] = Number(v & 0xffn);
  if (x & 1n) b[31] |= 0x80;
  return b.toString("base64");
}
const pointOf = (b64) => edDecode(Buffer.from(b64, "base64")).point;

function smallOrderPoints() {
  const found = new Map();
  for (let i = 0; i < 400 && found.size < 8; i++) {
    const d = edDecode(randomBytes(32));
    if (!d.point) continue;
    const t = mul(d.point, L);
    found.set(encode(t), t);
  }
  return found;
}

test("WK1: L is the prime group's order: L times a real key is the identity", () => {
  for (const k of [owner.pub, referee.pub, keypair().pub]) assert.ok(isId(mul(pointOf(k), L)));
});

test("WK1: all 8 small-order points are found, each with 8P the identity, and each refused in either key list", () => {
  const pts = smallOrderPoints();
  assert.equal(pts.size, 8, "the 8-torsion has exactly 8 points");
  for (const [enc, q] of pts) {
    assert.ok(isId(mul(q, 8n)));
    assert.equal(weakKeyReason(enc), "a small-order point");
    assert.throws(() => pinnedPolicy({ approval_keys: [owner.pub, enc] }), /approval_keys holds .*small-order point/);
    assert.throws(() => pinnedPolicy({ receipt_keys: [referee.pub, enc] }), /receipt_keys holds .*small-order point/);
  }
});

test("WK1: why it matters: with the identity on the list, a made-up signature (R identity, S zero) verifies", async () => {
  const idKey = encode(ID);
  const rec = approval();
  const sig = Buffer.concat([Buffer.from(idKey, "base64"), Buffer.alloc(32)]);
  const data = new TextEncoder().encode(canonicalJson(rec.payload));
  // The platform's own Ed25519 check (WebCrypto) takes the made-up signature: the forgery 6.0 found.
  const key = await webcrypto.subtle.importKey("raw", Buffer.from(idKey, "base64"), { name: "Ed25519" }, false, ["verify"]);
  assert.equal(await webcrypto.subtle.verify({ name: "Ed25519" }, key, sig, data), true, "the forgery 6.0 found");
  // The client takes it in 0.13.0 and refuses it from 0.13.1 (which exports weakKeyReason), so this passes with either.
  const client = await import("agent-referee-client");
  const forged = { payload: rec.payload, signature: sig.toString("base64"), algorithm: "Ed25519", public_key: idKey };
  assert.equal(await verifySignature(forged, [idKey]), typeof client.weakKeyReason !== "function");
  assert.throws(() => pinnedPolicy({ approval_keys: [idKey] }), /small-order point/);
});

test("WK1: non-canonical encodings (y at or above p, or x zero with the sign bit) are refused", () => {
  const enc = (y, sign) => {
    const b = Buffer.alloc(32);
    for (let i = 0, v = y; i < 32; i++, v >>= 8n) b[i] = Number(v & 0xffn);
    if (sign) b[31] |= 0x80;
    return b.toString("base64");
  };
  for (const k of [enc(P + 1n, 0), enc(P + 1n, 1), enc(P, 0), enc(P, 1), enc(1n, 1)]) {
    assert.equal(weakKeyReason(k), "a non-canonical encoding", k);
    assert.throws(() => pinnedPolicy({ approval_keys: [owner.pub, k] }), /non-canonical encoding/);
  }
});

test("WK1: an encoding that isn't on the curve is refused; real keys still load", () => {
  let off;
  for (let i = 0; i < 200 && !off; i++) {
    const b = randomBytes(32);
    b[31] &= 0x7f;
    if (!edDecode(b).point && !edDecode(b).problem?.includes("non-canonical")) off = b.toString("base64");
  }
  assert.ok(off, "an off-curve encoding was found");
  assert.equal(weakKeyReason(off), "not a point on the curve");
  assert.throws(() => pinnedPolicy({ approval_keys: [owner.pub, off] }), /not a point on the curve/);
  const two = keypair();
  assert.equal(pinnedPolicy({ approval_keys: [owner.pub, two.pub] }).approval_keys.length, 2);
});

test("WK2: a real key plus an order-8 point is outside the prime-order subgroup and refused in either key list", () => {
  const t8 = [...smallOrderPoints().values()].find((q) => !isId(mul(q, 4n)));
  assert.ok(t8, "an order-8 point");
  for (const k of [owner.pub, referee.pub, keypair().pub]) {
    assert.equal(weakKeyReason(k), null);
    const mixed = encode(edAdd(pointOf(k), t8));
    assert.equal(weakKeyReason(mixed), "a point outside the prime-order subgroup");
    assert.throws(() => pinnedPolicy({ approval_keys: [owner.pub, mixed] }), /approval_keys holds .*outside the prime-order subgroup/);
    assert.throws(() => pinnedPolicy({ receipt_keys: [referee.pub, mixed] }), /receipt_keys holds .*outside the prime-order subgroup/);
  }
});
