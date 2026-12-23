// Where the gate keeps what sessions must not reach (0.8.4): its state folder and the
// steps' key files. A folder inside a team's shared folder (one that holds both a messages folder and SEALED-FILES.txt)
// or under a Downloads folder is one that sessions can reach, so the gate refuses to start with it. The answer names
// no path, so a home folder's name never lands in a log. Both spellings are judged: the path as written, and where it
// really leads (a link or junction outside the team folder that points into it, or Windows' short name for Downloads,
// would pass a check of the written path alone). fs/promises' realpath has the semantics of fs.realpath.native, so the
// system resolves links, junctions and short names. Only a part that doesn't exist yet is walked past; any other error
// (no access, a loop), a link that leads nowhere yet, and a path where nothing exists at all refuse, so the check never
// passes on a path it couldn't read.
//
// What it judges is the place: folders known to be open to sessions or copied off the computer (a team folder, a rules
// folder, the user's Downloads, Documents and Desktop, a cloud-sync folder) and the folders the policy's
// session_folders names. It can't ask the system who may read a file, so a place that passes isn't proven safe: the
// README says so. A step's key file is judged more strictly: no link anywhere on its path, no second name, not inside a
// git repository, not on a network path. It is judged at the start and again right where the key is read (readKeyFile).
import { constants } from "node:fs";
import { lstat, open, readlink, realpath, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative, resolve, win32 } from "node:path";

const ABSENT = new Set(["ENOENT", "ENOTDIR"]);
const refusal = (code) => Object.assign(new Error(code), { code });

// Whether a team folder's mark is there. Only a part that doesn't exist means no; any other error (no access, a loop)
// is thrown, so the path is refused rather than passed.
async function isA(p, kind) {
  try {
    const s = await stat(p);
    return kind === "dir" ? s.isDirectory() : s.isFile();
  } catch (e) {
    if (ABSENT.has(e?.code)) return false;
    throw e;
  }
}

// Whether something sits at the path itself, a link included, even one that leads nowhere.
async function present(p) {
  try {
    await lstat(p);
    return true;
  } catch (e) {
    if (ABSENT.has(e?.code)) return false;
    throw e;
  }
}

// Where a path really leads: the real path of its nearest part that exists (links, junctions and short names
// resolved by the system), with the parts that don't exist yet added back.
async function realOrNearest(path) {
  let cur = resolve(path);
  const rest = [];
  for (;;) {
    try {
      const real = await realpath(cur);
      return rest.length ? join(real, ...rest.reverse()) : real;
    } catch (e) {
      if (!ABSENT.has(e?.code)) throw e;
      // There, but not to be followed: a link (or junction) that leads nowhere yet. Where it will lead can't be judged
      // now, so it is refused, never walked past as a part that doesn't exist.
      if (await present(cur)) throw refusal("EDANGLING");
      const up = dirname(cur);
      // Nothing on the whole path exists, not even its root (a drive that isn't there): nothing to judge, so refused.
      if (up === cur) throw refusal("ENOROOT");
      rest.push(basename(cur));
      cur = up;
    }
  }
}

// A path's parts, as names are compared: Windows drops a name's trailing dots and spaces, so there "Downloads." and
// "Downloads " are Downloads; letter case never tells two names apart here, which can only refuse more.
const partsOf = (full, windows) =>
  full
    .split(/[\\/]+/)
    .filter(Boolean)
    .map((part) => ((windows ? part.replace(/[. ]+$/, "") : part) || part).toLowerCase());

// The user's own folders that sessions, browsers and other programs commonly open.
const USER_FOLDERS = new Map([["downloads", "Downloads"], ["documents", "Documents"], ["my documents", "Documents"], ["desktop", "Desktop"]]);
// Folders that a sync program copies off the computer, by the names those programs give them.
const SYNC_FOLDER = /^(onedrive( ?- ?.+)?|dropbox( \(.+\))?|google ?drive( .+)?|my drive|icloud ?drive|mobile documents|cloudstorage|box( sync)?|nextcloud|owncloud|pcloud ?drive|mega( ?sync)?|proton ?drive)$/;
// OneDrive's own settings name its folders, whatever they are called.
const SYNC_SETTINGS = ["OneDrive", "OneDriveConsumer", "OneDriveCommercial"];
const KEY_MAX_BYTES = 65536;
// The folders for temporary files that every program of this user can write, whatever this gate's own settings name as
// its temp folder (on macOS that is a folder of the user's own, while /tmp stays open to all).
const SHARED_TEMP = process.platform === "win32" ? [win32.join(process.env.SYSTEMROOT || process.env.WINDIR || "C:\\Windows", "Temp")] : ["/tmp", "/var/tmp", "/dev/shm"];

/** Where a step's program starts: a folder of the system's own. npm, yarn, pnpm, git, uv, cargo and others read settings
 * from every folder above the one they start in, and the folders above the gate's own may be the user's. */
export const stepStart = (windows = process.platform === "win32", env = process.env) => (windows ? win32.join(env.SYSTEMROOT || env.WINDIR || "C:\\Windows", "System32") : "/");

/** Why `path` is a place sessions can reach (a sentence naming `what`), or null. With `file`, the path is a key file,
 * judged more strictly (above); with `present`, one that isn't there is refused too. `sessionFolders`: the folders the owner says sessions are given. `windows` judges names
 * as Windows reads them (trailing dots and spaces dropped). */
export async function custodyProblem(path, what, { file = false, present: mustExist = false, windows = process.platform === "win32", sessionFolders = [], env = process.env, sharedTemp = SHARED_TEMP } = {}) {
  // A ".." after a link goes up from where the link leads, while resolve() would drop it as text: refused outright.
  if (String(path).split(/[\\/]+/).includes("..")) return `${what} has a ".." part, which a link before it could send anywhere. Give the full path without one.`;
  if (file) {
    if (/^[\\/]{2}/.test(String(path))) return `${what} is on a network path, which other computers can reach. Put it on this computer's own disk, in a folder of its own.`;
    try {
      const st = await stat(path);
      if (!st.isFile()) return `${what} isn't a plain file.`;
      if (st.nlink > 1) return `${what} has a second name (a hard link), so it may also sit somewhere sessions reach. Give the key a file with one name only.`;
      // Linux and macOS say who may read a file; Windows' answer needs more than a mode, so it isn't asked there.
      if (process.platform !== "win32" && st.mode & 0o077) return `${what} is open to other accounts of this computer (its mode is ${(st.mode & 0o777).toString(8)}). Close it: chmod 600.`;
    } catch (e) {
      if (mustExist && e?.code === "ENOENT" && !(await present(path))) return `${what} is missing.`;
      if (e?.code !== "ENOENT") return `${what} can't be checked (${String(e?.code ?? "error")}). Put it where the gate can read it, outside any team folder and outside Downloads.`;
    }
  }
  let real;
  try {
    real = await realOrNearest(path);
  } catch (e) {
    if (e?.code === "EDANGLING") return `${what} has a link on its path that leads nowhere yet, so where it will lead can't be judged. Give a path without one, in a folder of its own outside any team folder and outside Downloads.`;
    if (e?.code === "ENOROOT") return `${what} is on a path where nothing exists, not even its drive or root, so it can't be judged. Put it in a folder of its own that exists, outside any team folder and outside Downloads.`;
    return `${what} can't be checked: where it really leads couldn't be read (${String(e?.code ?? "error")}). Put it in a folder of its own that the gate can read, outside any team folder and outside Downloads.`;
  }
  const written = resolve(path);
  // Each named folder counts as written and where it really leads; one that can't be judged refuses the path.
  const closed = [];
  const synced = SYNC_SETTINGS.map((k) => env?.[k]?.trim()).filter(Boolean);
  // The temp folders: every program of this user writes there, sessions included, and some sandboxes leave them open.
  const temp = [tmpdir(), env?.TEMP, env?.TMP, env?.TMPDIR, ...sharedTemp].filter(Boolean);
  for (const [list, why] of [[sessionFolders, "session"], [synced, "sync"], [temp, "temp"]])
    for (const folder of list) {
      closed.push([partsOf(resolve(folder), windows), why]);
      try {
        closed.push([partsOf(await realOrNearest(folder), windows), why]);
      } catch (e) {
        if (why === "session") return `${what} can't be checked: one of the policy's session_folders couldn't be judged (${String(e?.code ?? "error")}). Name each by its real path.`;
      }
    }
  for (const full of new Set([written, real])) {
    let problem;
    try {
      problem = await judge(full, what, windows, closed, file);
    } catch (e) {
      return `${what} can't be checked: a folder above it couldn't be read (${String(e?.code ?? "error")}). Put it in a folder of its own that the gate can read, outside any team folder and outside Downloads.`;
    }
    if (problem) return problem;
  }
  // A key file's path is its real path: a link on it could be pointed elsewhere after this look. Windows spells one
  // name in either letter case, so only there the case may differ.
  const same = windows ? written.toLowerCase() === real.toLowerCase() : written === real;
  if (file && !same) return `${what} is reached through a link, or by another spelling of its path. Write the file's real, full path in the policy.`;
  return null;
}

/** Reads a step's key: { key } or { problem } (a sentence that names no path and holds nothing of the file). The place
 * is judged before the file is opened and after; the bytes come from the opened file, which must be the plain,
 * single-named file that sits at the judged path. On Linux the system says where the opened file is; elsewhere the
 * file at the path is compared with the opened one, which leaves a program that keeps swapping the folder a moment
 * between two looks. */
export async function readKeyFile(path, what, opts = {}) {
  const look = () => custodyProblem(path, what, { ...opts, file: true, present: true });
  const before = await look();
  if (before) return { problem: before };
  let fh;
  try {
    fh = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  } catch (e) {
    return { problem: `${what} can't be opened (${String(e?.code ?? "error")}).` };
  }
  try {
    const held = await fh.stat({ bigint: true });
    if (!held.isFile()) return { problem: `${what} isn't a plain file.` };
    if (held.nlink !== 1n) return { problem: `${what} has a second name (a hard link), so it may also sit somewhere sessions reach.` };
    if (held.size > BigInt(KEY_MAX_BYTES)) return { problem: `${what} is larger than a key should be (${KEY_MAX_BYTES} bytes at most).` };
    const key = (await fh.readFile("utf8")).trim();
    if (process.platform === "linux" && (await readlink(`/proc/self/fd/${fh.fd}`)) !== resolve(path)) return { problem: `${what} isn't where the policy says: the opened file sits somewhere else.` };
    const now = await lstat(path, { bigint: true });
    // The device number is left out on Windows, where the two looks can report it in different widths.
    if (!now.isFile() || now.ino !== held.ino || (process.platform !== "win32" && now.dev !== held.dev)) return { problem: `${what} changed place while it was read.` };
    const after = await look();
    if (after) return { problem: after };
    if (!key) return { problem: `${what} is empty.` };
    // Saved as UTF-16 (as Windows PowerShell 5.1's ">" does), a key reads here as letters with NULs between them, or
    // with U+FFFD where the bytes weren't UTF-8. No program can start with it, and the system's error would quote it.
    if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\ufffd]/.test(key)) return { problem: `${what} isn't plain UTF-8 text (saved as UTF-16, perhaps). Save the key again as plain UTF-8 text.` };
    return { key };
  } catch (e) {
    return { problem: `${what} can't be read (${String(e?.code ?? "error")}).` };
  } finally {
    await fh.close().catch(() => {});
  }
}

/** Why the policy's session_folders can't be relied on (a sentence that names none of them), or null. Each has to be a
 * folder that is there: one wrong letter would name a folder nobody uses, and the real one would go unguarded. */
export async function sessionFoldersProblem(folders) {
  for (const [i, folder] of (folders ?? []).entries()) {
    const which = `Folder ${i + 1} of the policy's session_folders`;
    if (String(folder).split(/[\\/]+/).includes("..")) return `${which} has a ".." part. Give its full path without one.`;
    try {
      if (!(await stat(folder)).isDirectory()) return `${which} isn't a folder. Check its spelling.`;
    } catch (e) {
      return ABSENT.has(e?.code) ? `${which} isn't there. Check its spelling, or take it off the list.` : `${which} can't be checked (${String(e?.code ?? "error")}).`;
    }
  }
  return null;
}

/** Why a step can't be trusted with its key, or null: the key file's place, and the place of everything the policy names
 * for the step to run (its program, its path_dirs, and every argument that is a full path or ends in one after "="). A
 * session that can write one of those can change what gets the key. Every argument's text is then read for a listed
 * folder in any other form (argumentProblem). `key: false` leaves the key file out (it is read, and judged, by
 * readKeyFile). */
export async function stepProblem(step, what, { key = true, ...opts } = {}) {
  if (key) {
    const p = await custodyProblem(step.key_file, `The key file of ${what}`, { ...opts, file: true });
    if (p) return p;
  }
  const places = [[step.program, "The program"], ...(step.path_dirs ?? []).map((d) => [d, "A folder in the path_dirs"])];
  for (const arg of step.args ?? []) {
    const path = FULL_PATH.exec(arg)?.[1];
    if (path) places.push([path, "A path in the args"]);
  }
  const could = "A session that can write there could change what gets the key.";
  for (const [path, which] of places) {
    const it = `${which} of ${what}`;
    if (/^[\\/]{2}/.test(path)) return `${it} is on a network path, which other computers can reach. Put it on this computer's own disk. ${could}`;
    // Every stop of a chain of links is judged, not only its two ends: whoever can write where a link lies can turn it.
    for (const stop of [path, ...(await linkStops(path))]) {
      const p = await custodyProblem(stop, it, opts);
      if (p) return `${p} ${could}`;
    }
    if (await hasSecondName(path, opts.systemFolders)) return `${it} has a second name (a hard link), so it may also sit somewhere sessions reach, where a change to it changes it here. Copy it to a file with one name only. ${could}`;
  }
  for (const arg of step.args ?? []) {
    const p = await argumentProblem(arg, opts.sessionFolders, opts);
    if (p === "listed") return `An argument of ${what} names a folder the policy lists as one that sessions are given (session_folders). Keep what a step reads out of it. ${could}`;
    if (p === "network") return `An argument of ${what} names a network path, which other computers can reach. Keep what a step reads on this computer's own disk. ${could}`;
    if (p === "dots") return `An argument of ${what} has a ".." part, which goes up from wherever the path before it leads, so where it leads can't be judged. Give full paths without one.`;
    if (p) return `An argument of ${what} can't be checked: one of the policy's session_folders couldn't be judged (${p}). Name each by its real path.`;
  }
  return null;
}

// Where each link on a path points, one after the other (forty at most, as the system allows).
async function linkStops(path) {
  const stops = [];
  for (let cur = resolve(path); stops.length < 40; ) {
    const above = [];
    for (let d = cur; dirname(d) !== d; d = dirname(d)) above.unshift(d);
    let next = null;
    for (const p of above) {
      const to = await readlink(p).catch(() => null);
      if (to === null) continue;
      next = join(resolve(dirname(p), to), relative(p, cur));
      break;
    }
    if (next === null) break;
    stops.push((cur = next));
  }
  return stops;
}

// Whether a program or a script has a second name. The system's own programs often do, so its folders are left out
// (on Windows the Program Files folders too, which only an administrator can write). So is a file that only the
// system's own account can change (root's, closed to group and others), when the gate itself isn't that account:
// whoever holds another name for such a file still can't write through it.
const SYSTEM_FOLDERS =
  process.platform === "win32"
    ? [process.env.SYSTEMROOT || process.env.WINDIR || "C:\\Windows", process.env.ProgramFiles, process.env["ProgramFiles(x86)"], process.env.ProgramW6432].filter(Boolean)
    : ["/usr", "/bin", "/sbin", "/lib", "/System"];
async function hasSecondName(path, systemFolders = SYSTEM_FOLDERS) {
  try {
    const st = await stat(path);
    if (!st.isFile() || st.nlink < 2) return false;
    if (process.platform !== "win32" && st.uid === 0 && !(st.mode & 0o022) && process.getuid() !== 0) return false;
    const windows = process.platform === "win32";
    const real = partsOf(await realpath(path), windows);
    return !systemFolders.some((folder) => partsOf(folder, windows).every((part, i) => part === real[i]));
  } catch {
    return false; // not there, or not to be read: the place was judged before this
  }
}

// How an argument's text reads as paths of this computer. A program can take a path anywhere in an argument: behind a
// flag's letter (-C/folder), behind "=", ":" or "@", in a list, in a command line, in a file: address. So the text is
// cut at the characters that end a path there, and a listed folder counts where its own path, cut the same way, starts
// at such a cut (or right behind one flag letter). What doesn't count: the folder's name inside a longer path
// (/opt/tool/work isn't /work), a bare relative path (docs/work), and a web address, whose path isn't this computer's.
const CUTS = "\"'`\\s;:,&|()<>=@";
const CUT_RUN = new RegExp(`[${CUTS}\\\\/]+`, "g");
const UNC = new RegExp(`(?:^|[${CUTS}]|^-[A-Za-z])[\\\\/]{2}[^\\\\/\\s]`);
const DRIVE_OWN_FOLDER = new RegExp(`(^|[${CUTS}]|^-[A-Za-z])([A-Za-z]):(?![\\\\/])`, "g");
function readable(s) {
  // %2F and the like, as a program that reads a file: address would; what isn't an escape stays as it is.
  const text = String(s).replace(/(?:%[0-9A-Fa-f]{2})+/g, (run) => {
    try {
      return decodeURIComponent(run);
    } catch {
      return run;
    }
  });
  // A web address's host isn't a folder of this computer: its "//" stops being the start of a path. file: stays one,
  // with its host left out where that is this computer or a drive's letter (file://localhost/x, file://C:/x).
  return text.replace(/\bfile:\/\/(?:localhost(?=[\\/])|(?=[A-Za-z]:[\\/]))/gi, "file:///").replace(/\b(?!file:)([A-Za-z][A-Za-z0-9+.-]*):\/\//g, "$1:\u0001");
}
function pathText(s, windows) {
  let text = readable(s);
  // On Windows "C:x" is x in the drive's own current folder; it is judged as if that were the drive's root.
  if (windows) text = text.replace(DRIVE_OWN_FOLDER, "$1$2:\\");
  // A run of cuts and slashes: a slash alone stays one; a cut starts a new piece, rooted if the run ends in a slash.
  return text.toLowerCase().replace(CUT_RUN, (run) => (/^[\\/]+$/.test(run) ? "/" : /[\\/]$/.test(run) ? "\n/" : "\n"));
}
const quoted = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** What in an argument's text can't be let through: "listed" (it names a folder of `folders`, the policy's
 * session_folders), "network" (a path that starts with two slashes), "dots" (a ".." part, which goes up from wherever
 * the path before it leads), or the code of the error that kept a listed folder from being judged. Otherwise null. */
export async function argumentProblem(arg, folders = [], { windows = process.platform === "win32", start = stepStart(windows) } = {}) {
  if (UNC.test(readable(arg))) return "network";
  let text = pathText(arg, windows);
  if (text.split(/[\n/]/).includes("..")) return "dots";
  // "./x" is x in the folder the step starts in; where that is the root, it is /x.
  if (start === "/") text = text.replace(/(^|\n)(?:\.\/)+/g, "$1/");
  text = text.replace(/\/(?:\.\/)+/g, "/");
  for (const folder of folders) {
    let real;
    try {
      real = await realOrNearest(folder);
    } catch (e) {
      return /^[A-Z0-9_]{1,40}$/.test(String(e?.code)) ? e.code : "error"; // the kind of error only, never the system's own words
    }
    for (const f of [folder, resolve(folder), real]) {
      const name = pathText(f, windows).replace(/[\n/]+$/, "");
      // A drive's letter can stand right behind a flag's (-CC:\work) or a file: address's slash (file:///C:/work).
      const drive = /^[a-z]\n\//.test(name);
      if (!drive && !name.startsWith("/")) continue;
      if (new RegExp(`(?:^|\\n)(?:${drive ? "/|" : ""}-[a-z])?${quoted(name)}(?=/|\\n|$)`).test(text)) return "listed";
    }
  }
  return null;
}

// An argument that is a full path, a flag's value that is one (--config=/etc/tool.json), or one right behind a flag's
// single letter (-C/work, -CC:\work).
const FULL_PATH = /^(?:-[^=]*=|-[A-Za-z](?=[\\/]|[A-Za-z]:[\\/]))?((?:[\\/]|[A-Za-z]:[\\/])[^]*)$/;

async function judge(full, what, windows, closed, file) {
  const parts = partsOf(full, windows);
  for (const part of parts) {
    if (USER_FOLDERS.has(part))
      return `${what} is under a ${USER_FOLDERS.get(part)} folder, which sessions and other programs can reach. Put it in a folder of its own, outside any team folder and outside Downloads, Documents and Desktop.`;
    if (SYNC_FOLDER.test(part)) return `${what} is under a folder that a cloud-sync program copies off this computer. Put it in a folder of its own that nothing syncs.`;
  }
  for (const [root, why] of closed)
    if (root.length <= parts.length && root.every((part, i) => part === parts[i]))
      return {
        session: `${what} is inside a folder the policy lists as one that sessions are given (session_folders). Put it in a folder of its own.`,
        sync: `${what} is under a folder that a cloud-sync program copies off this computer. Put it in a folder of its own that nothing syncs.`,
        temp: `${what} is in the temp folder, where every program of this user can write. Put it in a folder of its own.`,
      }[why];
  for (let d = full; ; d = dirname(d)) {
    if ((await isA(join(d, "messages"), "dir")) && (await isA(join(d, "SEALED-FILES.txt"), "file")))
      return `${what} is inside a team folder (a folder above it holds messages and SEALED-FILES.txt), which the sessions can reach. Put it in a folder of its own, outside the team folder.`;
    // A copy of a team folder without that list, and a folder of confirmed rules, which every session is given to read.
    if ((await isA(join(d, "messages"), "dir")) && (await isA(join(d, "AGENTS.md"), "file")))
      return `${what} is inside a team folder (a folder above it holds messages and AGENTS.md), which the sessions can reach. Put it in a folder of its own, outside the team folder.`;
    if ((await isA(join(d, "RULES.md"), "file")) && (await isA(join(d, "MANIFEST.txt"), "file")))
      return `${what} is inside a rules folder (a folder above it holds RULES.md and MANIFEST.txt), which every session is given to read. Put it in a folder of its own.`;
    if (file && ((await isA(join(d, ".git"), "dir")) || (await isA(join(d, ".git"), "file"))))
      return `${what} is inside a git repository, which sessions work in and which can be pushed. Put it in a folder of its own.`;
    if (dirname(d) === d) return null;
  }
}
