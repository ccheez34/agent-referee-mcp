// For tests: a switch on this process's Ed25519 checks. off() makes it a computer that can't check a signature, neither
// through Web Crypto nor through Node's own module; on() puts both back. Everything else (hashes, making a signature)
// works all the time. Import it before anything else: the client takes these functions from the platform once.
import nodeCrypto from "node:crypto";
import { syncBuiltinESMExports } from "node:module";

let broken = false;
const real = globalThis.crypto ?? nodeCrypto.webcrypto;
const subtle = new Proxy(real.subtle, {
  get: (t, k) => async (...args) => {
    if (broken && (k === "importKey" || k === "verify")) throw Object.assign(new Error("Unrecognized algorithm name"), { name: "NotSupportedError" });
    return t[k](...args);
  },
});
const web = new Proxy(real, { get: (t, k) => (k === "subtle" ? subtle : typeof t[k] === "function" ? t[k].bind(t) : t[k]) });
Object.defineProperty(globalThis, "crypto", { value: web, configurable: true, writable: true });
const verify = nodeCrypto.verify;
nodeCrypto.verify = (...args) => {
  if (broken) throw new Error("this build has no Ed25519");
  return verify(...args);
};
syncBuiltinESMExports();

export const ed25519 = {
  off() { broken = true; },
  on() { broken = false; },
  /** Runs fn on a computer that can't check a signature. */
  async without(fn) {
    broken = true;
    try {
      return await fn();
    } finally {
      broken = false;
    }
  },
};
