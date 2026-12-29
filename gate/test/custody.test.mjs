// The gate's custody check at start (0.8.4, after the custody attack): its state folder and the steps' key files must
// not sit inside a team folder (one holding messages and SEALED-FILES.txt) or under a Downloads folder.
import { test } from "node:test";
import assert from "node:assert/strict";
import fsp, { mkdtemp, mkdir, realpath, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { dirname, join } from "node:path";
import { custodyProblem } from "../src/custody.mjs";
import { loadGateConfig } from "../src/server.mjs";
import { sha256OfText } from "../src/policy.mjs";
import { policyObject, testRoot } from "./helpers.mjs";

async function teamFolder() {
  const root = await mkdtemp(join(testRoot(), "custody-"));
  await mkdir(join(root, "messages"));
  await writeFile(join(root, "SEALED-FILES.txt"), "sealed\n");
  return root;
}

test("a folder inside a team folder, at any depth, is refused; a folder with only one of the two marks is not", async () => {
  const team = await teamFolder();
  assert.match(await custodyProblem(join(team, "gate", "state"), "GATE_STATE_DIR"), /inside a team folder/);
  assert.match(await custodyProblem(team, "GATE_STATE_DIR"), /inside a team folder/);
  const onlyMessages = await mkdtemp(join(testRoot(), "custody-"));
  await mkdir(join(onlyMessages, "messages"));
  assert.equal(await custodyProblem(join(onlyMessages, "state"), "GATE_STATE_DIR"), null);
  assert.equal(await custodyProblem(await mkdtemp(join(testRoot(), "custody-")), "GATE_STATE_DIR"), null);
});

test("a folder under Downloads is refused, in any letter case, and the answer names no path", async () => {
  const root = await mkdtemp(join(testRoot(), "custody-"));
  for (const d of ["Downloads", "downloads", "DOWNLOADS"]) {
    const p = await custodyProblem(join(root, d, "gate-state"), "GATE_STATE_DIR");
    assert.match(p, /under a Downloads folder/);
    assert.ok(!p.includes(root), "no path in the answer");
  }
  assert.equal(await custodyProblem(join(root, "my-downloads-archive", "state"), "GATE_STATE_DIR"), null);
});

test("the gate won't start with its state or a step's key file in a team folder", async () => {
  const team = await teamFolder();
  const safe = await mkdtemp(join(testRoot(), "custody-safe-"));
  const write = async (steps) => {
    const text = JSON.stringify(policyObject(steps ? { steps } : {}), null, 2);
    const file = join(safe, `policy-${Math.random().toString(36).slice(2)}.json`);
    await writeFile(file, text);
    return { GATE_POLICY: file, GATE_POLICY_SHA256: sha256OfText(text), GATE_MEMBER: "3.0", GATE_APPROVALS_FILE: join(safe, "approvals.json") };
  };
  const plain = await write();
  await assert.rejects(loadGateConfig({ ...plain, GATE_STATE_DIR: join(team, "state") }), /GATE_STATE_DIR is inside a team folder/);
  const ok = await loadGateConfig({ ...plain, GATE_STATE_DIR: join(safe, "state") });
  assert.equal(ok.member, "3.0");
  const outbox = join(safe, "outbox");
  await mkdir(outbox);
  const step = { action: "publish", target_prefix: "npm:", program: process.execPath, args: ["{file}"], key_file: join(team, "keys", "npm.token"), key_env: "NODE_AUTH_TOKEN", file_dir: outbox, timeout_seconds: 60 };
  const withKey = await write({ npm_publish: step });
  await assert.rejects(loadGateConfig({ ...withKey, GATE_STATE_DIR: join(safe, "state2") }), /key file of step "npm_publish" is inside a team folder/);
});

test("a link or junction outside the team folder that leads into it is refused, as is one that leads under Downloads", async () => {
  const { symlink } = await import("node:fs/promises");
  const team = await teamFolder();
  await mkdir(join(team, "gate"));
  const outside = await mkdtemp(join(testRoot(), "custody-link-"));
  const link = join(outside, "gate-link");
  await symlink(join(team, "gate"), link, "junction");
  assert.match(await custodyProblem(join(link, "state"), "GATE_STATE_DIR"), /inside a team folder/);
  assert.match(await custodyProblem(link, "GATE_STATE_DIR"), /inside a team folder/);
  const dl = join(outside, "Downloads", "deep");
  await mkdir(dl, { recursive: true });
  const link2 = join(outside, "innocent-name");
  await symlink(dl, link2, "junction");
  assert.match(await custodyProblem(join(link2, "state"), "GATE_STATE_DIR"), /under a Downloads folder/);
  assert.equal(await custodyProblem(join(outside, "plain", "state"), "GATE_STATE_DIR"), null);
});

test("a path whose real place can't be read (a link loop) is refused, never passed", { skip: process.platform === "win32" && "links need a privilege on Windows runners" }, async () => {
  const { symlink } = await import("node:fs/promises");
  const root = await mkdtemp(join(testRoot(), "custody-loop-"));
  await symlink(join(root, "b"), join(root, "a"));
  await symlink(join(root, "a"), join(root, "b"));
  assert.match(await custodyProblem(join(root, "a", "state"), "GATE_STATE_DIR"), /can't be checked/);
});

test("a key file is judged by its own real place: a key file that is a link into a team folder, or has a second name, is refused", async () => {
  const { symlink, link } = await import("node:fs/promises");
  const team = await teamFolder();
  await mkdir(join(team, "keys"));
  const inTeam = join(team, "keys", "npm.token");
  await writeFile(inTeam, "made-up\n");
  const outside = await realpath(await mkdtemp(join(testRoot(), "custody-keys-")));
  let linked = false;
  try {
    await symlink(inTeam, join(outside, "npm.token"), "file");
    linked = true;
  } catch {}
  if (linked) assert.match(await custodyProblem(join(outside, "npm.token"), "The key file", { file: true }), /inside a team folder/);
  const plain = join(outside, "plain.token");
  await writeFile(plain, "made-up\n");
  assert.equal(await custodyProblem(plain, "The key file", { file: true }), null);
  await link(plain, join(outside, "second-name.token"));
  assert.match(await custodyProblem(plain, "The key file", { file: true }), /second name/);
});

test("a path with a '..' part is refused outright, written as either separator", async () => {
  const root = await mkdtemp(join(testRoot(), "custody-dots-"));
  for (const p of [join(root, "a") + "/../state", join(root, "a") + "\\..\\state"]) assert.match(await custodyProblem(p, "GATE_STATE_DIR"), /a "\.\." part/, p);
  assert.equal(await custodyProblem(join(root, "a..b", "state"), "GATE_STATE_DIR"), null, "two dots inside a name are fine");
});

// ---------- after the re-check of Dec 15 ----------
const posixLinks = { skip: process.platform === "win32" && "links need a privilege on Windows runners" };

test("a link that leads nowhere yet is refused, as the folder itself, on its path, or as a key file; plain paths not made yet still pass", posixLinks, async () => {
  const { symlink } = await import("node:fs/promises");
  const team = await teamFolder();
  const outside = await realpath(await mkdtemp(join(testRoot(), "custody-dangling-")));
  await symlink(join(team, "gate-not-yet"), join(outside, "state-link"));
  assert.match(await custodyProblem(join(outside, "state-link"), "GATE_STATE_DIR"), /a link on its path that leads nowhere yet/);
  assert.match(await custodyProblem(join(outside, "state-link", "deeper"), "GATE_STATE_DIR"), /leads nowhere yet/);
  await symlink(join(team, "keys", "npm.token"), join(outside, "npm.token"));
  const p = await custodyProblem(join(outside, "npm.token"), "The key file", { file: true });
  assert.match(p, /leads nowhere yet/);
  assert.ok(!p.includes(outside) && !p.includes(team), "no path in the answer");
  assert.equal(await custodyProblem(join(outside, "plain", "state"), "GATE_STATE_DIR"), null);
  assert.equal(await custodyProblem(join(outside, "later.token"), "The key file", { file: true }), null);
});

/** Runs fn while each look at one of these paths fails as if it weren't there yet, and `then` happens right after that look. */
async function lateLook(paths, then, fn) {
  const real = fsp.realpath;
  let looks = 0;
  fsp.realpath = async (p, ...rest) => {
    if (!paths.has(p)) return real(p, ...rest);
    looks++;
    const e = await real(p, ...rest).then(() => Object.assign(new Error("not there yet"), { code: "ENOENT" }), (x) => x);
    if ((await then(p, looks)) === "found") return real(p, ...rest);
    throw e;
  };
  syncBuiltinESMExports();
  try {
    return await fn();
  } finally {
    fsp.realpath = real;
    syncBuiltinESMExports();
  }
}

test("a folder that another gate makes between two looks is no link that leads nowhere: two gates can start at the same moment", async () => {
  const base = await realpath(await mkdtemp(join(testRoot(), "custody-race-"))), dir = join(base, "gates", "state");
  // the first gate looks for the folder, then for the one above it, and each is made right after its look failed
  const made = async (p, n) => (n > 2 ? "found" : void (await mkdir(p, { recursive: true })));
  assert.equal(await lateLook(new Set([dir, dirname(dir)]), made, () => custodyProblem(dir, "GATE_STATE_DIR")), null);
  // the folder that was made meanwhile is judged like any other: here it stands in a team folder
  const team = await teamFolder(), inTeam = join(team, "state");
  assert.match(await lateLook(new Set([inTeam]), made, () => custodyProblem(inTeam, "GATE_STATE_DIR")), /inside a team folder/);
  // one that is there and never can be followed ends the looking
  let looks = 0;
  assert.match(await lateLook(new Set([base]), async (p, n) => void (looks = n), () => custodyProblem(base, "GATE_STATE_DIR")), /leads nowhere yet/);
  assert.equal(looks, 5);
});

test("a link that is made between two looks is followed, and the whole path is judged where it leads", posixLinks, async () => {
  const { symlink } = await import("node:fs/promises");
  const base = await realpath(await mkdtemp(join(testRoot(), "custody-race-link-"))), way = join(base, "way"), shared = join(base, "open", "shared");
  await mkdir(shared, { recursive: true });
  const linked = async (p, n) => (n > 1 ? "found" : void (await symlink(join(base, "open"), p)));
  assert.match(await lateLook(new Set([way]), linked, () => custodyProblem(join(way, "shared", "state"), "GATE_STATE_DIR", { sessionFolders: [shared] })), /session_folders/);
});

test("a team folder's mark that can't be read refuses the path instead of passing it", posixLinks, async () => {
  const { symlink } = await import("node:fs/promises");
  const root = await mkdtemp(join(testRoot(), "custody-marks-"));
  await writeFile(join(root, "SEALED-FILES.txt"), "sealed\n");
  await symlink(join(root, "messages-b"), join(root, "messages"));
  await symlink(join(root, "messages"), join(root, "messages-b"));
  await mkdir(join(root, "gate"));
  assert.match(await custodyProblem(join(root, "gate", "state"), "GATE_STATE_DIR"), /can't be checked: a folder above it couldn't be read \(ELOOP\)/);
});

test("on Windows, a Downloads part with trailing dots or spaces (which Windows drops) is still Downloads", async () => {
  const root = await mkdtemp(join(testRoot(), "custody-"));
  for (const d of ["Downloads.", "downloads ", "DOWNLOADS. ."]) assert.match(await custodyProblem(join(root, d, "gate-state"), "GATE_STATE_DIR", { windows: true }), /under a Downloads folder/, JSON.stringify(d));
  assert.equal(await custodyProblem(join(root, "Downloads.d", "gate-state"), "GATE_STATE_DIR", { windows: true }), null);
  assert.equal(await custodyProblem(join(root, "...", "gate-state"), "GATE_STATE_DIR", { windows: true }), null, "a name of dots alone is no Downloads");
});

test("on Windows, a path on a drive that isn't there is refused", { skip: process.platform !== "win32" && "drive letters are Windows'" }, async (t) => {
  const { existsSync } = await import("node:fs");
  const letter = [..."ZYXWVUTSRQPONMLKJ"].find((l) => !existsSync(`${l}:\\`));
  if (!letter) return t.skip("every drive letter from J to Z is in use");
  assert.match(await custodyProblem(`${letter}:\\gate\\state`, "GATE_STATE_DIR"), /nothing exists, not even its drive or root|can't be checked/);
});
