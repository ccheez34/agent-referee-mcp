// The gate's README, held against the code: the tools and the settings it names, its examples, its links, and the version
// that the gate says it is.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { loadPolicy, sha256OfText } from "../src/policy.mjs";
import { GATE_VERSION } from "../src/server.mjs";
import { gate, hex, owner, signDoc } from "./helpers.mjs";

const read = (p) => readFileSync(new URL(p, import.meta.url), "utf8").replace(/\r\n/g, "\n");
const README = read("../README.md");
const part = (from, to) => README.slice(README.indexOf(from), README.indexOf(to));
const example = (heading) => /```json\n([\s\S]*?)```/.exec(README.slice(README.indexOf(heading)))[1];
/** The README's policy, with a real key in the place it leaves for the owner's. */
function readmePolicy(change = (p) => p) {
  const text = JSON.stringify(change(JSON.parse(example("## The policy (").replace("<the owner's approval key, base64>", owner.pub))));
  return loadPolicy(text, sha256OfText(text));
}

test("the README's policy loads with its steps, and its table lists every tool that gate offers, and no other", async () => {
  const policy = readmePolicy((p) => ({ ...p, ...JSON.parse(`{${example("### Steps the gate runs")}}`) }));
  assert.deepEqual([Object.keys(policy.steps), policy.canary.max_age_hours], [["npm_publish"], 24]);
  const g = await gate({ member: "builder", policy });
  const rows = part("## The tools", "**Who's asking**").split("\n").filter((l) => /^\| \[/.test(l));
  const listed = rows.flatMap((l) => [...l.split(" | ")[0].matchAll(/`([a-z_]+)`/g)].map((m) => m[1]));
  assert.deepEqual(listed.sort(), g.names.sort());
});

test("the README's approval, signed, opens its step once", async () => {
  const policy = readmePolicy(({ canary, ...p }) => p); // with a canary, a seat runs that first
  const a = JSON.parse(example("## The approval record (").replace("<40-hex commit>", hex(20)).replace("<24-64 lower-case hex>", hex(16)));
  const g = await gate({ member: a.member, policy, records: [signDoc(a, owner)], now: () => Date.parse(a.issued_at) + 60_000 });
  const ask = () => g.call("check_action", { action: a.action, target: a.target });
  assert.equal((await ask()).allowed, true);
  assert.equal((await ask()).allowed, false);
});

test("the packages this one brings in are named by one exact version each, so one version of it is always the same code", () => {
  const { dependencies } = JSON.parse(read("../../package.json"));
  assert.deepEqual(Object.keys(dependencies).sort(), ["agent-referee-client", "undici"]);
  for (const [name, version] of Object.entries(dependencies)) assert.match(version, /^\d+\.\d+\.\d+$/, name);
});

test("every setting the code reads is in the README's table, and the other way round", () => {
  const src = readdirSync(new URL("../src/", import.meta.url)).map((f) => read(`../src/${f}`)).join("\n");
  const inCode = new Set([...src.matchAll(/env\.(GATE_[A-Z0-9_]+)/g)].map((m) => m[1]));
  const rows = part("## Settings (environment)", "**These settings").split("\n").filter((l) => l.startsWith("| `"));
  const listed = new Set(rows.flatMap((l) => [...l.split(" | ")[0].matchAll(/`(GATE_[A-Z0-9_]+)`/g)].map((m) => m[1])));
  assert.ok(inCode.size >= 6, [...inCode].join());
  assert.deepEqual([...listed].sort(), [...inCode].sort());
});

test("every link inside the README leads to one of its headings", () => {
  const slug = (h) => h.toLowerCase().replace(/[^\p{L}\p{N}\s_-]/gu, "").trim().replace(/\s/g, "-"); // GitHub's rule
  const headings = new Set([...README.matchAll(/^#{1,6} (.+)$/gm)].map((m) => slug(m[1])));
  const links = [...README.matchAll(/\]\(#([^)]+)\)/g)].map((m) => m[1]);
  assert.ok(links.length >= 12, String(links.length));
  assert.deepEqual(links.filter((l) => !headings.has(l)), []);
});

test("the gate says its package's version", () => {
  assert.equal(GATE_VERSION, JSON.parse(read("../../package.json")).version);
});

test("the steps for one's own computer name this very version, and quote what the setup and the gate really say", async () => {
  const steps = part("## On your own computer, step by step", "## The tools");
  const code = read("../src/setup.mjs");
  assert.deepEqual([...steps.matchAll(/agent-referee-mcp@([\d.]+)/g)].map((m) => m[1]), [GATE_VERSION, GATE_VERSION]);
  // The Mac's two lines are the Windows ones, in a Mac's spelling and nothing else.
  const lines = (shell) => [...steps.matchAll(new RegExp(`\`\`\`${shell}\\n(.+)\\n\`\`\``, "g"))].map((m) => m[1]);
  assert.deepEqual(lines("zsh"), lines("powershell").map((l) => l.replace("npm.cmd", "npm").replace(/C:\\\S*/, (path) => path.replace("C:", "~").replaceAll("\\", "/"))));
  assert.equal(lines("zsh").length, 2);
  const quoted = [...steps.matchAll(/`((?:LOOKED|READY|OFF): [^`]+)`/g)].map((m) => m[1]);
  assert.equal(quoted.length, 3);
  for (const q of quoted) assert.ok(code.includes(`"${q}"`), q);
  for (const word of ["--page", "--seats", "--key", "--check", "--off"]) assert.ok(steps.includes(word) && code.includes(`setup --page <address> --seats <names> --key`), word);
  const g = await gate({ member: "3.0" });
  const no = (await g.call("check_action", { action: "deploy", target: "setup-test" })).summary;
  assert.ok(no.startsWith(/> (Not allowed: .+)/.exec(steps)[1]), no);
});
