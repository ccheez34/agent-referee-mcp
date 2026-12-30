// The global crypto that the stand-in service counts on, for a test's process on Node 18 (see run-each.mjs).
globalThis.crypto ??= require("node:crypto").webcrypto;
