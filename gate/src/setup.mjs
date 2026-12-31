// Sets the gate up on its owner's own computer, for chats in the Claude desktop app: the policy, the state folder and one
// entry for each seat in the app's settings. The owner runs it in a terminal of his own, from the folder that the package
// was installed into (the gate's README, "On your own computer, step by step"):
//   agent-referee-gate setup --page <address> --seats <name ...>                     looks, and changes nothing
//   agent-referee-gate setup --page <address> --seats <name ...> --key <16 letters>  does it
//   agent-referee-gate setup --check                                                 reads back what is set up
//   agent-referee-gate setup --off                                                   takes the entries out of the app again
// The last line starts with LOOKED, READY, OFF or STOP, and running it twice is safe.
//
// What it never does: it prints nothing from the app's settings but its own entries' names (other servers keep keys
// there), writes nothing there without a copy of the file beside it, removes no file, gives a gate that is set up already
// no other key and no other page, and takes on no rules (policy.json) that something changed since. A folder is shown by
// the setting that holds it (%LOCALAPPDATA%), so what this prints can be shown to others.
import { execFile } from "node:child_process";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { constants, realpathSync } from "node:fs";
import { chmod, copyFile, readFile, readdir, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { canonicalJson } from "agent-referee-client";
import { APPROVAL_FORMAT, MEMBER, loadApprovalRecords, sortRecords, uncheckable } from "./approvals.mjs";
import { custodyProblem } from "./custody.mjs";
import { BASELINE_OWNER_ONLY, POLICY_FORMAT, loadPolicy, sha256OfText, weakKeyReason } from "./policy.mjs";
import { GATE_VERSION } from "./server.mjs";
import { checkChain, readRegular } from "./state.mjs";
import { GATE_TOOL_ACCESS } from "./tools.mjs";

const PROGRAM = join(dirname(dirname(realpathSync(fileURLToPath(import.meta.url)))), "bin", "agent-referee-gate.mjs");
const SETTINGS = "claude_desktop_config.json";
const ENTRY = "agent-referee-gate-"; // and the seat's name
// Claude names a tool mcp__remote-devices__<the entry>__<the tool>, and where that is longer than 64 characters it can
// refuse the whole list of tools, so that no chat starts at all.
const LONGEST_SEAT = 64 - `mcp__remote-devices__${ENTRY}__`.length - Math.max(...Object.keys(GATE_TOOL_ACCESS).map((t) => t.length));
const VERSIONS = "my-gate-"; // and a number: my-gate-1 is the one that the approvals page's own guide has the owner type there
// The approvals page's usual ten, so its field for the actions can stay empty.
const ACTIONS = [...BASELINE_OWNER_ONLY, "tag", "rollback", "feature_on"];
export const USAGE = `Use one of:
  agent-referee-gate setup --page <the approvals page's address> --seats <one name for each chat>
  agent-referee-gate setup --page <address> --seats <names> --key <the key_id you read on your phone>
  agent-referee-gate setup --check
  agent-referee-gate setup --off
Add --settings "<file>" only if Claude's settings file is in an unusual place.`;

class Stop extends Error {}
const stop = (why) => {
  throw new Stop(why);
};

// ---------- the line that was typed ----------
/** PowerShell hands a,b over as two words, so --seats takes every word up to the next --name, with or without commas. */
export function readArguments(argv) {
  const a = {};
  const words = argv.flatMap((w) => (/^--[a-z]+=/.test(w) ? [w.slice(0, w.indexOf("=")), w.slice(w.indexOf("=") + 1)] : [w]));
  for (let i = 0; i < words.length; ) {
    const name = words[i++].replace(/^--/, "");
    const values = [];
    while (i < words.length && !words[i].startsWith("--")) values.push(words[i++]);
    if (!words[i - values.length - 1].startsWith("--") || name in a) return null;
    if (name === "check" || name === "off") a[name] = values.length === 0;
    else if (name === "seats") a.seats = values.join(",").split(",").map((s) => s.trim()).filter(Boolean);
    else if (["page", "settings"].includes(name) && values.length === 1) a[name] = values[0].trim();
    else if (name === "key" && values.length) a.key = values.join("").replace(/[\s-]/g, "").toLowerCase();
    else return null;
  }
  const alone = Object.keys(a).filter((k) => k !== "settings").length === 1;
  if (a.check === false || a.off === false || a.settings === "") return null;
  if (a.check || a.off) return alone ? a : null;
  return a.page && a.seats?.length ? a : null;
}

// ---------- the app's settings: only our own entries change, every other byte stays ----------
/** Where each name and value of the JSON object at `at` sits, in a text that JSON.parse has taken. */
function membersOf(text, at) {
  const blank = (i) => {
    while (text[i] === " " || text[i] === "\t" || text[i] === "\r" || text[i] === "\n") i++;
    return i;
  };
  const afterString = (i) => {
    for (i++; text[i] !== '"'; i++) if (text[i] === "\\") i++;
    return i + 1;
  };
  const afterValue = (i) => {
    let depth = 0;
    do {
      if (text[i] === '"') i = afterString(i);
      else {
        if (text[i] === "{" || text[i] === "[") depth++;
        if (text[i] === "}" || text[i] === "]") depth--;
        i++;
      }
    } while (depth > 0 || !/[,}\]\s]/.test(text[i] ?? ","));
    return i;
  };
  const list = [];
  let i = blank(at + 1);
  while (text[i] !== "}") {
    const nameAt = i;
    const nameEnd = afterString(i);
    const valueAt = blank(blank(nameEnd) + 1);
    const end = afterValue(valueAt);
    list.push({ name: JSON.parse(text.slice(nameAt, nameEnd)), nameAt, valueAt, end });
    i = blank(end);
    if (text[i] === ",") i = blank(i + 1);
  }
  return { list, close: i };
}

const indentAt = (text, i) => /^[ \t]*/.exec(text.slice(text.lastIndexOf("\n", i - 1) + 1, i))[0];
/** The text with one member of the object at `at` put in, changed (value) or taken out (undefined). */
function withMember(text, at, name, value) {
  const { list, close } = membersOf(text, at);
  if (list.filter((m) => m.name === name).length > 1) stop(`Claude's settings file names "${name}" twice, so it isn't clear which one counts. Take one out by hand first.`);
  const k = list.findIndex((m) => m.name === name);
  if (value === undefined) {
    if (k < 0) return text;
    if (list.length === 1) return text.slice(0, at + 1) + text.slice(close);
    return k < list.length - 1 ? text.slice(0, list[k].nameAt) + text.slice(list[k + 1].nameAt) : text.slice(0, list[k - 1].end) + text.slice(list[k].end);
  }
  const line = text.includes("\r\n") ? "\r\n" : "\n";
  const outer = indentAt(text, at);
  const inner = list.length ? indentAt(text, list.at(-1).nameAt) : `${outer}  `;
  const put = JSON.stringify(value, null, 2).replace(/\n/g, line + inner);
  if (k >= 0) return text.slice(0, list[k].valueAt) + put + text.slice(list[k].end);
  const member = `${JSON.stringify(name)}: ${put}`;
  if (list.length) return `${text.slice(0, list.at(-1).end)},${line}${inner}${member}${text.slice(list.at(-1).end)}`;
  return `${text.slice(0, at + 1)}${line}${inner}${member}${line}${outer}${text.slice(close)}`;
}

/** The settings text with these servers put in (an object) or taken out (undefined); null when nothing changes. */
export function withServers(text, change) {
  const mark = text.startsWith("\uFEFF") ? "\uFEFF" : "";
  const was = text.slice(mark.length);
  let now = was.trim() ? was : "{}\n";
  let old;
  try {
    old = JSON.parse(now);
  } catch {
    stop("Claude's settings file isn't valid JSON, so Claude can't read it either. Mend it by hand first (often a comma too many or too few).");
  }
  if (!old || typeof old !== "object" || Array.isArray(old)) stop("Claude's settings file isn't in the usual form (a JSON object).");
  const servers = Object.hasOwn(old, "mcpServers") ? old.mcpServers : {};
  if (!servers || typeof servers !== "object" || Array.isArray(servers)) stop("The mcpServers part of Claude's settings file isn't in the usual form.");
  const want = { ...servers };
  for (const [name, entry] of Object.entries(change)) {
    if (entry === undefined) delete want[name];
    else want[name] = entry;
  }
  if (isDeepStrictEqual(want, servers)) return null;
  const top = now.indexOf("{"); // only blanks can stand before it
  if (!Object.hasOwn(old, "mcpServers")) now = withMember(now, top, "mcpServers", {});
  for (const [name, entry] of Object.entries(change)) {
    const same = membersOf(now, top).list.filter((m) => m.name === "mcpServers");
    if (same.length !== 1) stop("Claude's settings file has the part mcpServers twice, so it isn't clear which one counts. Take one out by hand first.");
    now = withMember(now, same[0].valueAt, name, entry);
  }
  // Held against a second way to the same end: parsed, it has to be the old settings with exactly this change.
  if (!isDeepStrictEqual(JSON.parse(now), { ...old, mcpServers: want })) stop("Claude's settings file couldn't be changed safely, so it wasn't.");
  return mark + now;
}

/** Every folder of this account where the Claude app is known to keep its settings, the likeliest first. On Windows that
 * depends on how the app was installed, and its own "Edit Config" button may open a file that it doesn't read. */
async function settingsFolders({ platform, env, home }) {
  const inside = async (dir, name) => (await readdir(dir, { withFileTypes: true }).catch(() => [])).filter((d) => d.isDirectory() && name.test(d.name)).map((d) => join(dir, d.name));
  let dirs;
  if (platform === "win32") {
    const [local, roaming] = [env.LOCALAPPDATA, env.APPDATA];
    dirs = [
      ...(local ? await inside(join(local, "Claude-Data"), /claude/i) : []),
      ...(local ? (await inside(join(local, "Packages"), /^(anthropicpbc\.)?claude_/i)).map((pack) => join(pack, "LocalCache", "Roaming", "Claude")) : []),
      ...(roaming ? [join(roaming, "Claude")] : []),
      ...(local ? [join(local, "Claude-3p"), join(local, "Claude-Data")] : []),
    ];
  } else if (platform === "darwin") dirs = [join(home, "Library", "Application Support", "Claude")];
  else dirs = [join(env.XDG_CONFIG_HOME || join(home, ".config"), "Claude")];
  const there = [];
  for (const dir of dirs) if (await stat(dir).then((s) => s.isDirectory(), () => false)) there.push(dir);
  return there;
}

/** The settings files to work on: every one that is there, and the likeliest place's even when it has none yet. Which of
 * them the app reads can't be told from outside, and an entry in a file that it doesn't read does nothing. */
async function settingsFiles(ctx) {
  const read = async (path, shown) => {
    let bytes = null;
    try {
      bytes = await readFile(path);
    } catch (e) {
      if (e?.code !== "ENOENT") stop(`${shown} can't be read (${e?.code ?? "error"}).`);
    }
    let text = "";
    try {
      text = bytes ? new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes) : "";
    } catch {
      stop(`${shown} isn't plain UTF-8 text, so it wasn't touched.`);
    }
    withServers(text, {}); // says so when it isn't in the usual form
    const all = text.replace(/^\uFEFF/, "").trim() ? JSON.parse(text.replace(/^\uFEFF/, "")) : {};
    return { path, shown, there: bytes !== null, text, servers: all.mcpServers ?? {} };
  };
  if (ctx.args.settings) {
    const f = await read(resolve(ctx.args.settings), "The file that --settings names");
    return f.there ? [f] : stop("The file that --settings names isn't there.");
  }
  const files = [];
  for (const dir of await settingsFolders(ctx)) files.push(await read(join(dir, SETTINGS), ctx.show(join(dir, SETTINGS))));
  if (!files.length) stop('Claude\'s settings aren\'t on this computer, under this account. Install the Claude app and open it once; if it keeps them somewhere unusual, name the file with --settings "<file>".');
  return files.filter((f, i) => i === 0 || f.there);
}

/** Whether the app is open: true, false, or null when that can't be seen. */
export function claudeIsOpen({ platform, env }) {
  const [program, args, found] =
    platform === "win32"
      ? [join(env.SYSTEMROOT || env.WINDIR || "C:\\Windows", "System32", "tasklist.exe"), ["/FI", "IMAGENAME eq claude.exe", "/FO", "CSV", "/NH"], (e, out) => (e ? null : /"claude\.exe"/i.test(out))]
      : platform === "darwin"
        ? ["/usr/bin/pgrep", ["-x", "Claude"], (e) => (!e ? true : e.code === 1 ? false : null)]
        : [];
  return program ? new Promise((done) => execFile(program, args, { timeout: 15_000, windowsHide: true }, (e, out) => done(found(e, String(out))))) : null;
}

/** Copies a file beside itself under a name that nothing has yet, and gives that name. */
async function copyBeside(path, when) {
  for (let n = 1; ; n++) {
    const copy = `${path}.before-gate-${when}${n > 1 ? `-${n}` : ""}`;
    try {
      await copyFile(path, copy, constants.COPYFILE_EXCL);
      return copy;
    } catch (e) {
      if (e?.code !== "EEXIST" || n >= 100) throw e;
    }
  }
}

/** Changes the files, each with a copy beside it, and reads each one back; if one fails, all are as they were. */
async function writeSettings(plans, ctx) {
  const copies = [];
  const done = [];
  try {
    for (const { file, text } of plans) {
      if (file.there && (await readFile(file.path, "utf8")) !== file.text) throw Object.assign(new Error(), { code: "another program changed them just now" });
      const copy = file.there ? await copyBeside(file.path, stamp(ctx.now())) : null;
      done.push({ file, copy });
      if (file.there) copies.push(ctx.show(copy));
      await writeFile(file.path, text, file.there ? {} : { flag: "wx" });
      if ((await readFile(file.path, "utf8")) !== text) throw Object.assign(new Error(), { code: "they read back otherwise" });
    }
  } catch (e) {
    const left = [];
    // A file that wasn't there before is left as an empty one, which says the same.
    for (const { file, copy } of done) await writeFile(file.path, file.there ? file.text : "{}\n").catch(() => file.there && left.push(`copy ${basename(copy)} over ${file.shown}`));
    stop(`Claude's settings couldn't be written (${e?.code ?? "error"})${left.length ? `, and not all of them could be put back. By hand: ${left.join("; ")}.` : ". They are as they were."}`);
  }
  return copies;
}
const kept = (copies) => (copies.length ? ` The old settings are kept in ${copies.join(" and ")} .` : "");

const howToQuit = ({ platform }) => (platform === "darwin" ? "choose Quit Claude in the menu with its name, at the top left of the screen" : "right-click its icon beside the clock, then Quit");
/** Stops while the app is open: it keeps its settings in mind and may write them over ours. */
async function mustBeClosed(ctx) {
  const open = await ctx.isOpen(ctx);
  if (open) stop(`Claude is still open, and it may write over its settings. Quit it (${howToQuit(ctx)}) and run this line again. A terminal that runs "claude" can count too: close it.`);
  if (open === null && ctx.platform !== "linux") ctx.say("It can't be seen whether Claude is open: make sure that it is closed.");
}

const two = (n) => String(n).padStart(2, "0");
const day = (d) => `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}`;
const stamp = (d) => `${day(d).replace(/-/g, "")}-${two(d.getHours())}${two(d.getMinutes())}${two(d.getSeconds())}`;
const pathForm = (p, platform) => (platform === "win32" ? resolve(String(p)).toLowerCase() : resolve(String(p)));

// ---------- the approvals page ----------
/** The page's address as typed, brought to its bare form: https://<host>. */
function pageAddress(typed) {
  let u;
  try {
    u = new URL(/^[a-z]+:\/\//i.test(typed) ? typed : `https://${typed}`);
  } catch {
    stop("The page's address doesn't read as one. It looks like https://owner-approvals.<your name>.workers.dev");
  }
  if (u.protocol !== "https:") stop("The page's address has to start with https://.");
  if (u.username || u.password || u.search || u.hash || !["/", "/approvals", "/pubkey"].includes(u.pathname)) stop("Give the page's address alone, with nothing after the name: https://owner-approvals.<your name>.workers.dev");
  return u.origin;
}
const keyId = (key) => createHash("sha256").update(Buffer.from(key, "base64")).digest("hex").slice(0, 16);

/** What to say when this computer's clock and the page's aren't the same, as with a wrong time zone; or null. The gate
 * goes by the latest time that it has seen, so one start with a clock that runs ahead, the setup's own try too, makes it
 * take every fresh approval for one that has run out, also after the clock was set right. */
function clockProblem(served, now) {
  const minutes = Math.round(Math.abs(now - served) / 60_000);
  if (!(minutes > 2)) return null; // two minutes is what the gate lets pass; and an answer without a time says nothing
  const [h, m] = [Math.floor(minutes / 60), minutes % 60];
  const much = [h && `${h} hour${h === 1 ? "" : "s"}`, m && `${m} minute${m === 1 ? "" : "s"}`].filter(Boolean).join(" and ");
  return `This computer's clock is ${much} ${now > served ? "ahead of" : "behind"} your page's. Set it right first, and its time zone, then run this line again: the gate tells by the time whether a yes of yours still counts.`;
}

/** Reads the page's key and its list, as the gate will. Says what is wrong with either. */
async function readPage(page, { fetchImpl, now }) {
  let key;
  let served;
  try {
    const r = await fetchImpl(`${page}/pubkey`, { headers: { accept: "application/json" }, redirect: "error", signal: AbortSignal.timeout(10_000) });
    if (!r.ok) throw Object.assign(new Error(), { code: `it answered ${r.status}` });
    served = Date.parse(r.headers.get("date") ?? "");
    key = JSON.parse((await r.text()).slice(0, 10_000))?.public_key;
  } catch (e) {
    const why = e instanceof SyntaxError ? "its answer isn't the page's own" : e?.cause?.code ?? e?.code ?? e?.name ?? "error";
    stop(`The page's key can't be read from ${page}/pubkey (${why}). Open that address on your phone: if it shows nothing there either, the page isn't up yet.`);
  }
  if (typeof key !== "string" || !/^[A-Za-z0-9+/]{43}=$/.test(key) || Buffer.from(key, "base64").toString("base64") !== key || weakKeyReason(key)) stop(`${page}/pubkey didn't give a usable key, so this isn't your approvals page, or it isn't set up right.`);
  const records = await loadApprovalRecords({ url: `${page}/approvals`, fetchImpl }).catch((e) => {
    if (!e?.frozen) stop(`The page's list of approvals can't be read (${page}/approvals), so the gate would say no to everything.`);
    return null;
  });
  return { key, frozen: records === null, records, clock: clockProblem(served, now().getTime()) };
}

/** The version that a new gate's rules begin with. A gate that is set up anew knows nothing of what an earlier one for
 * this page has used up, and the page goes on listing that until its time is up. So the number is one higher than the
 * highest under which something there was signed that still counts: at this gate it opens nothing. */
async function firstVersion(records, key, now) {
  if (records === null) stop("Your page is frozen, so what you have signed there can't be seen, and a new gate has to know it. Unfreeze the page on your phone, then run this line again.");
  const { approvals, revoked } = await sortRecords(records, [key]);
  const live = approvals.filter((a) => !revoked.has(a.nonce) && Date.parse(a.expires_at) > now);
  const numbers = live.map((a) => (a.policy_version.startsWith(VERSIONS) ? Number(/^\d{1,6}$/.exec(a.policy_version.slice(VERSIONS.length))?.[0] ?? 0) : 0));
  return `${VERSIONS}${Math.max(0, ...numbers) + 1}`;
}

/** Whether this computer can check a signature like the owner's: tried on a made-up approval, whole and changed. */
async function canCheckSignatures() {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const key = publicKey.export({ format: "der", type: "spki" }).subarray(12).toString("base64");
  const payload = { format: APPROVAL_FORMAT, type: "approval", member: "try", action: "deploy", target: "try", target_sha256: null, policy_version: "1", issued_at: "2026-01-01T00:00:00Z", expires_at: "2026-01-01T01:00:00Z", nonce: "0".repeat(32), max_uses: 1 };
  const record = { payload, signature: sign(null, Buffer.from(canonicalJson(payload)), privateKey).toString("base64"), algorithm: "Ed25519", public_key: key };
  const taken = async (r) => (await sortRecords([r], [key])).approvals.length === 1;
  try {
    return (await taken(record)) && !(await taken({ ...record, payload: { ...payload, target: "other" } }));
  } catch (e) {
    if (uncheckable(e)) return false;
    throw e;
  }
}

// ---------- the gate's own folder ----------
/** The folder the package was installed into, checked: a folder of its own that no chat is usually given. */
async function gateFolder({ program, platform, env }) {
  const pack = dirname(dirname(dirname(program)));
  const folder = dirname(dirname(pack));
  const install = platform === "win32" ? "npm.cmd install --prefix C:\\owner-gate --save-exact agent-referee-mcp" : "npm install --prefix ~/owner-gate --save-exact agent-referee-mcp";
  if (basename(dirname(pack)) !== "node_modules" || /[\\/]_npx[\\/]/.test(pack)) stop(`The gate needs a folder of its own, and this copy doesn't run from one. Install it into one first: ${install}`);
  const problem = await custodyProblem(folder, "The gate's folder", { env });
  if (problem) stop(problem);
  const policyPath = join(folder, "policy.json");
  const text = await readRegular(policyPath).catch((e) => (e?.code === "ENOENT" ? null : stop(`The gate's rules (policy.json) can't be read (${e?.code ?? "error"}).`)));
  if (text === null) {
    const other = (await readdir(folder)).filter((n) => !KEPT.test(n) && !/^(node_modules|package(-lock)?\.json|\..*|desktop\.ini)$/i.test(n));
    if (other.length) stop(`The gate needs a folder of its own, and this one holds ${other.length === 1 ? "something" : `${other.length} things`} else. Install it into a new one: ${install}`);
  }
  return { folder, policyPath, stateDir: join(folder, "state"), policyText: text };
}

/** Closes the gate's folder to the computer's other accounts, the system's and the administrators' apart: a new folder on
 * C:\ is open to all of them. Its files take it over from the folder. Gives back what went wrong, or null. */
export async function closeFolder(folder, { platform, env }) {
  if (platform !== "win32") return chmod(folder, 0o700).then(() => null, (e) => String(e?.code ?? "error"));
  const run = (program, ...args) => new Promise((done) => execFile(join(env.SYSTEMROOT || env.WINDIR || "C:\\Windows", "System32", program), args, { timeout: 60_000, windowsHide: true }, (e, out) => done(e ? null : String(out))));
  const me = /S-1-(5-21|12-1)(-\d+){4}/.exec((await run("whoami.exe", "/user", "/fo", "csv", "/nh")) ?? "")?.[0];
  if (!me) return "this account's number can't be read";
  const all = [me, "S-1-5-18", "S-1-5-32-544"].map((account) => `*${account}:(OI)(CI)F`);
  return (await run("icacls.exe", folder, "/inheritance:r", "/grant:r", ...all)) === null ? "Windows refused it" : null;
}

/** The policy as it is in the folder, by the gate's own loader; or null. */
function policyThere(text) {
  if (text === null) return null;
  try {
    return loadPolicy(text, sha256OfText(text));
  } catch (e) {
    return stop(`The gate's rules (policy.json) aren't ones that the gate takes, so it wouldn't start. ${String(e.message).slice(0, 600)}`);
  }
}

/** A seat's entry. What the owner added to one of ours by hand stays in it. */
const entryFor = (seat, was, { node, program, policyPath, policySha, stateDir, page, certificates }) => ({
  ...was,
  command: node,
  args: [program],
  env: { ...was?.env, ...(certificates ? { NODE_EXTRA_CA_CERTS: certificates } : {}), GATE_MEMBER: seat, GATE_POLICY: policyPath, GATE_POLICY_SHA256: policySha, GATE_STATE_DIR: stateDir, GATE_APPROVALS_URL: `${page}/approvals` },
});
const isOurs = (entry, stateDir, platform) => typeof entry?.env?.GATE_STATE_DIR === "string" && pathForm(entry.env.GATE_STATE_DIR, platform) === pathForm(stateDir, platform);
const ourEntries = (file, stateDir, platform) => Object.entries(file.servers).filter(([, e]) => isOurs(e, stateDir, platform));

// What an app hands on to a server it starts, beside the entry's own env (the MCP SDK's list): not the whole terminal's.
const HANDED_ON = {
  win32: ["APPDATA", "HOMEDRIVE", "HOMEPATH", "LOCALAPPDATA", "PATH", "PROCESSOR_ARCHITECTURE", "SYSTEMDRIVE", "SYSTEMROOT", "TEMP", "USERNAME", "USERPROFILE", "PROGRAMFILES"],
  other: ["HOME", "LOGNAME", "PATH", "SHELL", "TERM", "USER"],
};
const OWN_TRY = "setup-own-try";
/** Starts the gate once, as the app will, with a question that has no approval: it has to start, and to say no. Gives
 * back what went wrong, or null. Its target is one that nobody signs, so an approval for another test can't fit it. */
export function askOnce(entry, { env, platform }) {
  const handed = Object.fromEntries((HANDED_ON[platform] ?? HANDED_ON.other).filter((n) => env[n] !== undefined).map((n) => [n, env[n]]));
  return new Promise((done) => {
    execFile(entry.command, [...entry.args, "check", "deploy", OWN_TRY, "--dry-run"], { env: { ...handed, ...entry.env }, timeout: 60_000, windowsHide: true }, (e, out, err) => {
      let answer = null;
      try {
        answer = JSON.parse(String(out));
      } catch {}
      // The gate's own line, not one that Node may put before it (Node 18 warns when a signature is checked).
      const lines = String(err).split(/\r?\n/);
      const said = (/^\[agent-referee-gate\] (.*)$/.exec(lines.find((l) => l.startsWith("[agent-referee-gate] ")) ?? "")?.[1] ?? lines.find((l) => l.trim()) ?? "").slice(0, 400);
      done(answer?.allowed === false && answer?.owner_only === true && e?.code === 1 && /no approval from the owner fits|has frozen his approvals page/.test(said) ? null : said || `it ended with ${e?.code ?? e?.signal ?? "no answer"}`);
    });
  });
}

// ---------- the three things it does ----------
async function putIn(ctx) {
  const { args, say, env, platform } = ctx;
  const odd = args.seats.find((s) => !MEMBER.test(s));
  if (odd !== undefined) stop(`"${odd.replace(/[^\x20-\x7e]/g, "?").slice(0, 60)}" can't be a seat's name: letters, digits, dot, dash and underscore, no spaces.`);
  const long = args.seats.find((s) => s.length > LONGEST_SEAT);
  if (long !== undefined) stop(`"${long}" is too long for a seat's name: ${LONGEST_SEAT} characters at most. Claude puts words of its own around it, and a tool whose name gets too long can keep every chat from starting.`);
  if (new Set(args.seats.map((s) => s.toLowerCase())).size !== args.seats.length) stop("Two seats have the same name. Give each chat a name of its own.");
  if (args.seats.length > 40) stop("More than 40 seats don't fit on the approvals page.");
  if (args.key !== undefined && !/^[0-9a-f]{16}$/.test(args.key)) stop("The key_id has 16 characters, 0 to 9 and a to f. Read it once more on your phone.");
  const [major, minor] = process.versions.node.split(".").map(Number);
  if (major < 18 || (major === 18 && minor < 17)) stop(`Node ${process.versions.node} is too old for the gate. Install the LTS version from nodejs.org, open a new terminal, and run this again.`);
  const g = await gateFolder(ctx);
  const page = pageAddress(args.page);
  const node = realpathSync(ctx.node);
  const nodeProblem = await custodyProblem(node, "Node, the program that runs the gate,", { env });
  if (nodeProblem) stop(nodeProblem);
  const { REFEREE_KEY } = await import("../../src/server.mjs");
  say(`The gate: version ${GATE_VERSION}, in ${ctx.show(g.folder)}`);
  if (!(await canCheckSignatures())) stop("This computer can't check a signature like the ones your page makes, so the gate would never open anything here. A newer Node usually mends that: the LTS version from nodejs.org.");
  const { key, frozen, records, clock } = await readPage(page, ctx);
  if (clock) stop(clock);
  say(`Your page: ${page} answers, and has a key.${frozen ? " It is frozen now, so every gate says no until you unfreeze it." : ""}`);

  // Rules that are there already keep their key, their page and their seats, and have to be the ones that Claude's
  // settings name: a change by something else is never taken on here.
  if (key === REFEREE_KEY) stop("This page gives Agent Referee's own key, not one of yours, so it isn't your approvals page.");
  const files = await settingsFiles(ctx);
  const mine = files.flatMap((f) => ourEntries(f, g.stateDir, platform));
  if (mine.some(([, e]) => e.env.GATE_APPROVALS_URL !== `${page}/approvals`)) stop("The gate here reads another page. To move it to this one, run setup --off first.");
  const inForce = await rulesInForce(g, mine);
  if (inForce !== g.policyText) say("An earlier run of this stopped half-way: it is taken up again from the rules that were in force then.");
  const old = policyThere(inForce);
  if (old && !old.approval_keys.includes(key)) stop("The gate here was set up with another key than this page's. If you made a new page on purpose, move policy.json and the folder state out of the gate's folder first, by hand, and keep them: they belong to the old key.");
  const missing = old ? old.members.filter((m) => !args.seats.includes(m)) : [];
  if (missing.length) stop(`The gate already has ${missing.length === 1 ? "a seat" : "seats"} that you didn't name: ${missing.join(", ")}. Name every seat, the old ones too.`);
  const added = old ? args.seats.filter((m) => !old.members.includes(m)) : args.seats;
  const counted = old && added.length ? /^([\w.:-]*?)(\d{1,6})$/.exec(old.version) : null; // my-gate-1, then my-gate-2
  if (old && added.length && !counted) stop(`To add a seat, the gate's rules need a new version, and "${String(old.version).replace(/[^\x20-\x7e]/g, "?").slice(0, 40)}" doesn't end with a number that can be counted up. Add the seat to policy.json by hand.`);
  const version = !old ? await firstVersion(records, key, ctx.now().getTime()) : counted ? `${counted[1]}${Number(counted[2]) + 1}` : old.version;
  const rules = old
    ? { ...JSON.parse(inForce), version, members: [...old.members, ...added] }
    : { format: POLICY_FORMAT, version, members: args.seats, actions: Object.fromEntries(ACTIONS.map((a) => [a, "owner_only"])), approval_keys: [key], receipt_keys: [REFEREE_KEY], approval_max_hours: 24 };
  const policyText = old && !added.length ? inForce : `${JSON.stringify(rules, null, 2)}\n`;
  const policySha = sha256OfText(policyText);
  loadPolicy(policyText, policySha); // by the gate's own loader, before it is written
  const names = rules.members.map((seat) => ENTRY + seat);
  for (const f of files) for (const name of names) if (Object.hasOwn(f.servers, name) && !isOurs(f.servers[name], g.stateDir, platform)) stop(`Claude's settings already have an entry named ${name} that isn't this gate's. Give this seat another name.`);
  const certificates = env.NODE_EXTRA_CA_CERTS;
  const settled = { ...g, node, program: ctx.program, policySha, page, certificates };
  const entriesOf = (f) => Object.fromEntries(rules.members.map((seat) => [ENTRY + seat, entryFor(seat, f.servers[ENTRY + seat], settled)]));
  const plans = files.map((file) => ({ file, text: withServers(file.text, entriesOf(file)) })).filter((p) => p.text !== null);
  const others = (f) => Object.keys(f.servers).length - ourEntries(f, g.stateDir, platform).length;
  for (const f of files) say(`Claude's settings: ${f.shown} (${!f.there ? "not there yet" : others(f) === 0 ? "no other server in it" : `${others(f)} other server${others(f) === 1 ? "" : "s"} in it, not touched`})`);
  if (files.length > 1) say("  Claude reads one of these files, and which one can't be seen from here, so each gets the same entries.");
  say(`The gate's rules: ${!old ? "none yet" : added.length ? `there, version ${old.version}; new: ${added.join(", ")}` : `there, version ${old.version}, for ${old.members.join(", ")}`}`);
  if (!old && version !== `${VERSIONS}1`) say(`  Your page still lists what you signed for an earlier gate. That doesn't count at this one: its rules begin with version ${version}.`);
  const more = old ? beyondUsual(old, REFEREE_KEY, Object.keys(JSON.parse(inForce))) : [];
  if (more.length) say(`  They say more than the setup's own rules do: ${more.join("; ")}. Go on only if you wrote that.`);
  if (certificates) say("Your network's own certificate file (NODE_EXTRA_CA_CERTS) goes into the entries too, since Claude doesn't hand it on by itself.");
  const inPlace = policyText === g.policyText && !plans.length;

  if (args.key === undefined) {
    if (inPlace) return "LOOKED: everything is in place already. To see the log too, run setup --check.";
    const open = await ctx.isOpen(ctx);
    say(`Next: 1. On your phone, open ${page}/pubkey and read the 16 characters after "key_id".`);
    say(`      2. ${open === false ? "Leave Claude closed" : `Quit Claude: ${howToQuit(ctx)}`}.`);
    say("      3. Run the same line again, with this at its end:  --key <those 16 characters>");
    return "LOOKED: nothing was changed.";
  }
  if (args.key !== keyId(key)) stop("The key_id you typed isn't the one that this computer got from the page. Read it once more on your phone. If you typed it right, don't go on: something between this computer and your page hands out another key.");
  say("The key: the same on your phone and on this computer.");
  if (!inPlace) await mustBeClosed(ctx);
  const notClosed = await ctx.close(g.folder, ctx);
  say(notClosed ? `The gate's folder couldn't be closed to this computer's other accounts (${notClosed}), so each of them can change the gate.` : "Closed: the gate's folder, to this computer's other accounts.");

  try {
    if (policyText !== g.policyText) {
      if (old) await keepOldRules(g, old.version, inForce);
      await writeFile(g.policyPath, policyText, old ? {} : { flag: "wx" });
      if ((await readRegular(g.policyPath)) !== policyText) stop("policy.json was written and reads back otherwise. Run this once more.");
      say(`Written: the gate's rules (policy.json), version ${version}.`);
    }
    for (const [name, entry] of Object.entries(entriesOf(files[0]))) {
      const wrong = await ctx.ask(entry, ctx);
      if (wrong) stop(`The gate was started once, as Claude will start it (${name}), and it didn't answer as it should: ${wrong} Claude's settings weren't changed.`);
    }
    say("Tried: the gate starts on this computer, and says no to a step that has no yes from you.");
    if (plans.length) say(`Written: ${names.join(", ")}, in Claude's settings.${kept(await writeSettings(plans, ctx))}`);
    else say("Claude's settings have every entry already.");
  } catch (e) {
    // The entries still name the old rules, so those come back: the seats that worked before go on working.
    if (old && policyText !== g.policyText) await writeFile(g.policyPath, inForce);
    throw e;
  }
  say(`On your page, under "Policy", there have to be: version  ${version}  and members  ${rules.members.join(", ")} . If your page says something else, type these there and press "Set it".`);
  return "READY: first your page, as the line above says; then open Claude again and ask for the test step.";
}

/** The rules that Claude's settings name: policy.json as it is, or, where a run ended between the two, the copy that it
 * kept of the ones before. Anything else in policy.json came from somewhere else, and stops the setup. */
async function rulesInForce(g, entries) {
  const pins = new Set(entries.map(([, e]) => String(e.env.GATE_POLICY_SHA256).toLowerCase()));
  if (!pins.size || (g.policyText !== null && pins.has(sha256OfText(g.policyText)))) return g.policyText;
  for (const name of (await readdir(g.folder)).filter((n) => KEPT.test(n))) {
    const text = await readRegular(join(g.folder, name));
    if (pins.has(sha256OfText(text))) return text;
  }
  return stop(CHANGED);
}
const CHANGED = "The gate's rules (policy.json) aren't the ones that it was set up with: something changed them, or took them away. If that wasn't you, don't go on, and find out what did. If it was you, run setup --off and then the setup line again: it says what the rules allow now, before it takes them on.";

/** What rules that are there already say beyond the setup's own, in words; a part that has none here, by its name. */
const TOLD = ["format", "version", "members", "actions", "approval_keys", "receipt_keys", "approval_max_hours", "steps", "budgets"];
function beyondUsual(p, refereeKey, parts) {
  const open = Object.keys(p.actions).filter((a) => p.actions[a] === "open");
  return [
    open.length && `no yes of yours is needed for ${open.join(", ")}`,
    p.approval_keys.length > 1 && `${p.approval_keys.length} keys can sign approvals`,
    !isDeepStrictEqual(p.receipt_keys, [refereeKey]) && "receipts may come from other keys than Agent Referee's",
    p.approval_max_hours > 24 && `an approval may last ${p.approval_max_hours} hours`,
    Object.keys(p.steps).length && `the gate itself runs ${Object.keys(p.steps).join(", ")}`,
    (p.budgets.default_daily_usd > 0 || Object.values(p.budgets.daily_usd).some((v) => v > 0)) && "seats may reserve money each day",
    ...parts.filter((n) => !TOLD.includes(n)).map((n) => `a part that the setup never writes, ${n.replace(/[^\x20-\x7e]/g, "?").slice(0, 40)}`),
  ].filter(Boolean);
}

/** Keeps the rules that a new version replaces, under their own version's name. A copy from an earlier try is enough. */
const KEPT = /^policy-[\w.-]{1,64}\.json$/;
async function keepOldRules(g, version, text) {
  const copy = join(g.folder, `policy-${version.replace(/[^\w.-]/g, "_")}.json`); // a colon can't stand in a file's name on Windows
  await writeFile(copy, text, { flag: "wx" }).catch(async (e) => {
    if (e?.code !== "EEXIST" || (await readRegular(copy)) !== text) stop(`The old rules couldn't be kept beside the new ones (${e?.code ?? "error"}), so nothing was changed.`);
  });
}

async function check(ctx) {
  const { say, platform } = ctx;
  const g = await gateFolder(ctx);
  const policy = policyThere(g.policyText);
  if (!policy) stop("No gate is set up in this folder yet.");
  say(`The gate: version ${GATE_VERSION}, in ${ctx.show(g.folder)}`);
  say(`The gate's rules: version ${policy.version}, for ${policy.members.join(", ")}.`);
  const files = await settingsFiles(ctx);
  const pages = new Set();
  const bad = [];
  for (const seat of policy.members) {
    const there = files.map((f) => f.servers[ENTRY + seat]).filter((e) => isOurs(e, g.stateDir, platform));
    if (!there.length) bad.push(`${ENTRY}${seat} isn't in Claude's settings`);
    for (const e of there) {
      pages.add(String(e.env.GATE_APPROVALS_URL));
      if (String(e.env.GATE_POLICY_SHA256).toLowerCase() !== policy.sha256) stop(`${CHANGED} Until then the gate doesn't start.`);
      if (e.env.GATE_MEMBER !== seat) bad.push(`${ENTRY}${seat} is set for another seat`);
      else if (!(await stat(String(e.args?.[0])).then((s) => s.isFile(), () => false)) || !(await stat(String(e.command)).then((s) => s.isFile(), () => false))) bad.push(`${ENTRY}${seat} names a program that isn't there any more`);
    }
  }
  if (bad.length) stop(`${bad.join("; ")}. Run the setup line again, with --key.`);
  say(`Claude's settings: ${policy.members.map((m) => ENTRY + m).join(", ")}, each with the right rules.`);
  if (pages.size !== 1) stop("The entries in Claude's settings name different pages. Run setup --off, then the setup line again.");
  const page = pageAddress([...pages][0]);
  const { key, frozen, clock } = await readPage(page, ctx);
  if (!policy.approval_keys.includes(key)) stop(`${page} has another key now than the gate's rules name, so no approval from it counts here.`);
  say(`Your page: ${page} answers, with the same key.${frozen ? " It is frozen now, so every gate says no until you unfreeze it." : ""}`);
  const log = await readRegular(join(g.stateDir, "decisions.jsonl")).catch((e) => (e?.code === "ENOENT" ? "" : stop(`The gate's log can't be read (${e?.code ?? "error"}).`)));
  const { lines, broken } = checkChain(log);
  say(`The gate's log: ${lines.length} line${lines.length === 1 ? "" : "s"}${lines.length > 20 ? ", the last 20:" : lines.length ? ":" : ""}`);
  for (const l of lines.slice(-20)) say(`  ${logLine(l)}`);
  if (broken.length) stop(`The log's chain is broken at line ${broken[0]}: a line was changed or taken out by something other than the gate.`);
  if (clock) stop(clock);
  return "READY: the gate is set up, and its log is whole.";
}

/** One line of the log in plain words. A chat chose some of it, so only printable characters come through. */
function logLine(text) {
  let e = null;
  try {
    e = JSON.parse(text);
  } catch {}
  if (!e || typeof e !== "object") return "(a line that can't be read)";
  const at = new Date(e.at ?? NaN);
  const word = (v, n) => String(v ?? "").replace(/[^\x20-\x7e]/g, "?").slice(0, n);
  const when = Number.isNaN(at.getTime()) ? "(no time)" : `${day(at)} ${two(at.getHours())}:${two(at.getMinutes())}`;
  const verdict = e.allowed === true ? "YES" : e.allowed === false ? "NO" : "";
  const by = e.allowed === true && e.approval_nonce ? `, by your approval ${word(e.approval_nonce, 8)}` : "";
  return `${when}  ${word(e.member, 40)}  ${word(e.action ?? e.tool, 40)}  ${word(e.target, 60)}  ${verdict}${by}${e.target === OWN_TRY ? " (the setup's own try)" : e.dry_run ? " (only asked, nothing used up)" : ""}`.trimEnd();
}

async function takeOut(ctx) {
  const { say, platform } = ctx;
  const g = await gateFolder(ctx);
  const files = await settingsFiles(ctx);
  const names = [...new Set(files.flatMap((f) => ourEntries(f, g.stateDir, platform).map(([name]) => name)))];
  const left = `The folder ${ctx.show(g.folder)} stays, with the gate's rules and its log: delete it yourself when you don't need them any more.`;
  if (!names.length) {
    say(left);
    return "OFF: no entry of this gate is in Claude's settings.";
  }
  await mustBeClosed(ctx);
  const plans = files.map((file) => ({ file, text: withServers(file.text, Object.fromEntries(ourEntries(file, g.stateDir, platform).map(([name]) => [name, undefined]))) })).filter((p) => p.text !== null);
  say(`Taken out of Claude's settings: ${names.join(", ")}.${kept(await writeSettings(plans, ctx))}`);
  say(left);
  return "OFF: open Claude again. From now on nothing asks for your approval here.";
}

/** Runs one setup line. `say` gets each line of its answer. Returns the exit code: 0 done, 1 STOP, 2 a line that it doesn't know. */
export async function setup(argv, given = {}) {
  const ctx = { say: (l) => process.stdout.write(`${l}\n`), env: process.env, platform: process.platform, home: homedir(), node: process.execPath, program: PROGRAM, fetchImpl: fetch, isOpen: claudeIsOpen, close: closeFolder, ask: askOnce, now: () => new Date(), ...given };
  // A folder is shown by the setting that holds it, since a home folder's name is often its owner's.
  ctx.show = (path) => {
    for (const [name, base] of [["%LOCALAPPDATA%", ctx.env.LOCALAPPDATA], ["%APPDATA%", ctx.env.APPDATA], ["%USERPROFILE%", ctx.env.USERPROFILE], ["~", ctx.home]]) {
      const rest = base && (ctx.platform === "win32" || name === "~") && pathForm(path, ctx.platform).startsWith(pathForm(base, ctx.platform)) ? resolve(path).slice(resolve(base).length) : null;
      if (rest !== null && /^([\\/]|$)/.test(rest)) return name + rest;
    }
    return path;
  };
  ctx.args = readArguments(argv);
  if (!ctx.args) {
    ctx.say(USAGE);
    return 2;
  }
  try {
    ctx.say(await (ctx.args.check ? check : ctx.args.off ? takeOut : putIn)(ctx));
    return 0;
  } catch (e) {
    // Another error's own words can quote a path or a setting, so only its kind is said.
    ctx.say(`STOP: ${e instanceof Stop ? e.message : `this went wrong in a way that it has no words for (${String(e?.code ?? e?.name ?? "error").slice(0, 60)}).`}`);
    return 1;
  }
}
