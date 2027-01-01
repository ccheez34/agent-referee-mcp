// Where the gate keeps what sessions must not reach: its state folder, the steps' key files, and what a step runs. A
// folder inside a team's shared folder, say (one that holds both a messages folder and SEALED-FILES.txt), or under a
// Downloads folder is one that sessions can reach, so the gate refuses to start with it. The answer names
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
async function realOrNearest(path, looks = 5) {
  let cur = resolve(path);
  const rest = [];
  for (;;) {
    try {
      const real = await realpath(cur);
      return rest.length ? join(real, ...rest.reverse()) : real;
    } catch (e) {
      if (!ABSENT.has(e?.code)) throw e;
      // There, but not to be followed: a link (or junction) that leads nowhere yet. Where it will lead can't be judged
      // now, so it is refused, never walked past as a part that doesn't exist. Or a part that was made between the two
      // looks, by another gate that starts at this moment: so the whole path is looked at again, a few times at most.
      if (await present(cur)) {
        if (looks > 1) return realOrNearest(path, looks - 1);
        throw refusal("EDANGLING");
      }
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
    // The size above is what the system said a moment ago (nothing at all for some files of its own), so the read has an
    // end of its own.
    const room = Buffer.alloc(KEY_MAX_BYTES + 1);
    let got = 0;
    for (let n = -1; n !== 0 && got < room.length; got += n) n = (await fh.read(room, got, room.length - got, null)).bytesRead;
    if (got > KEY_MAX_BYTES) return { problem: `${what} is larger than a key should be (${KEY_MAX_BYTES} bytes at most).` };
    const key = room.toString("utf8", 0, got).trim();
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
 * readKeyFile). `systemFolders` and `statFile` stand in for the system's own in tests. */
export async function stepProblem(step, what, { key = true, ...opts } = {}) {
  if (key) {
    const p = await custodyProblem(step.key_file, `The key file of ${what}`, { ...opts, file: true });
    if (p) return p;
  }
  const places = [[step.program, "The program"], ...(step.path_dirs ?? []).map((d) => [d, "A folder in the path_dirs"])];
  for (const arg of step.args ?? []) {
    const path = FULL_PATH.exec(arg)?.[1];
    // Two slashes that no share's name follows aren't a path a program could open as one (npm's
    // //registry.example/:_authToken=...): such an argument is read as text below.
    if (path && (networkPath(path) || !/^[\\/]{2}/.test(path))) places.push([path, "A path in the args"]);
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
    const second = await hasSecondName(path, opts.systemFolders, opts.statFile);
    if (typeof second === "string") return `${it} can't be checked for a second name (${second}). Put it where the gate can read it. ${could}`;
    if (second) return `${it} has a second name (a hard link), so it may also sit somewhere sessions reach, where a change to it changes it here. Copy it to a file with one name only. ${could}`;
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
// whoever holds another name for such a file still can't write through it. A file that is there and can't be looked at
// gives the kind of error, and is refused.
const SYSTEM_FOLDERS =
  process.platform === "win32"
    ? [process.env.SYSTEMROOT || process.env.WINDIR || "C:\\Windows", process.env.ProgramFiles, process.env["ProgramFiles(x86)"], process.env.ProgramW6432].filter(Boolean)
    : ["/usr", "/bin", "/sbin", "/lib", "/System"];
async function hasSecondName(path, systemFolders = SYSTEM_FOLDERS, statFile = stat) {
  try {
    const st = await statFile(path);
    if (!st.isFile() || st.nlink < 2) return false;
    if (process.platform !== "win32" && st.uid === 0 && !(st.mode & 0o022) && process.getuid() !== 0) return false;
    const windows = process.platform === "win32";
    const real = partsOf(await realpath(path), windows);
    return !systemFolders.some((folder) => partsOf(folder, windows).every((part, i) => part === real[i]));
  } catch (e) {
    return ABSENT.has(e?.code) ? false : String(e?.code ?? "error"); // not there: nothing that could have a second name
  }
}

// How an argument's text reads as paths of this computer. A program can take a path anywhere in an argument: behind a
// flag's letters (-C/folder, -xvf/folder), behind "=", ":" or "@", in a list, in a command line, in a file: address. So
// the text is cut at the characters that end a path there, and a listed folder counts where its own path, cut the same
// way, starts at such a cut (or right behind a flag's letters). What doesn't count: the folder's name inside a longer
// path (/opt/tool/work isn't /work), and an address with a host (https://, s3://, ssh://), none of which is this
// computer's, its query included. A relative path is read from the folder the step starts in.
// The cuts: white space and control characters, quotes, and what a command line or a list puts before a path. Not among
// them, though no letter: ~ * ? + # % ^ $ { }. Before a slash those are a home's, a pattern's or a template's
// (~/build, **/src/**, ${HOME}/build, C#/build), and a step is started without a shell that would expand them.
const CUTS = "\"'`\\s\\u0000-\\u001f\\u007f;:,&|()<>=@\\[\\]!";
const CUT_RUN = new RegExp(`[${CUTS}\\\\/]+`, "g");
// A file: address, in any letter case and behind another scheme's name (git+file:, svn+file:).
const FILE_HERE = /\b(file):\/\/(?:(?:localhost|127\.0\.0\.1|\[::1\])(?=[\\/])|(?=[A-Za-z]:[\\/]))/gi;
const FILE_ELSEWHERE = /\bfile:\/\/[^\\/\s]/i;
// An address with a host, up to white space, a quote, or a list's "," ";" "|". A scheme has two letters or more: one
// letter and a colon is a drive (C://work is C:\work). A file: address on another computer is refused before this.
const ADDRESS = /\b[A-Za-z][A-Za-z0-9+.-]+:\/\/[^\\/\s"'`<>,;|][^\s"'`<>,;|]*/g;
// A network path: two slashes, a host (or Windows' "?" and "."), a slash, and a share's name, which never starts with a
// colon (npm's //registry.example/:_authToken isn't one).
const HOST_AND_SHARE = (slash) => `(?:[?.]|[^\\\\/\\s:*?"<>|]+)${slash}[^\\\\/\\s:]`;
const SHARE_FIRST = new RegExp(`^[\\\\/]{2}${HOST_AND_SHARE("[\\\\/]")}`);
// It counts where an argument or a value starts with one: at the start, behind a flag's letters, or behind a cut that
// isn't white space or a colon (a sentence that mentions //server/share isn't a path, and C:\\tools is a drive's own).
// Written with backslashes, as only Windows writes one, it counts behind white space too.
const NETWORK = new RegExp(`(?:^|[${CUTS.replace("\\s", "").replace(":", "")}]|^-[A-Za-z0-9]+)[\\\\/]{2}${HOST_AND_SHARE("[\\\\/]")}|(?:^|[${CUTS.replace(":", "")}])\\\\\\\\${HOST_AND_SHARE("\\\\")}`);
const DRIVE_OWN_FOLDER = new RegExp(`(^|[${CUTS}]|^-[A-Za-z0-9]*?)([A-Za-z]):(?![\\\\/])`, "g");
// Windows' own prefix for a path as the system holds it: \??\C:\work is C:\work.
const NT_PREFIX = new RegExp(`(^|[${CUTS}]|^-[A-Za-z0-9]+)[\\\\/]\\?\\?[\\\\/]`, "g");
// /proc/<a process>/root is the root again, and its cwd is the folder a step starts in.
const PROC_ROOT = /(^|\n)(-[a-z0-9]+)?\/proc\/(?:self|thread-self|[0-9]+)\/(?:root|cwd)(?:\/|(?=\n|$))/g;
function readable(s) {
  // %2F and the like, as a program that reads a file: address would; what isn't an escape stays as it is.
  const text = String(s).replace(/(?:%[0-9A-Fa-f]{2})+/g, (run) => {
    try {
      return decodeURIComponent(run);
    } catch {
      return run;
    }
  });
  // A file: address is this computer's own where its host is left out, is this computer, or is a drive's letter
  // (file://localhost/x, file://C:/x).
  return text.replace(FILE_HERE, "$1:///");
}
/** An argument's text as pieces, one a line: a piece that starts with "/" is rooted, and a drive's letter is a piece of
 * its own before one. Letter case is kept, and so are the dots that a name ends in (see dropDots). */
function cutPieces(s, windows) {
  let text = String(s);
  // On Windows "C:x" is x in the drive's own current folder; it is judged as if that were the drive's root.
  if (windows) text = text.replace(NT_PREFIX, "$1").replace(DRIVE_OWN_FOLDER, "$1$2:\\");
  // A run of cuts and slashes: a slash alone stays one; a cut starts a new piece, rooted if the run ends in a slash.
  return text.replace(CUT_RUN, (run) => (/^[\\/]+$/.test(run) ? "/" : /[\\/]$/.test(run) ? "\n/" : "\n"));
}
// Windows drops a name's trailing dots ("team." is team); a part made only of dots stays what it is.
const dropDots = (text) => text.replace(/([^./\n])\.+(?=\/|\n|$)/g, "$1");
const cutText = (s, windows) => (windows ? dropDots(cutPieces(s, windows)) : cutPieces(s, windows));
const pathText = (s, windows) => cutText(readable(s), windows).toLowerCase();
const quoted = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
/** Whether a path is a network path: \\host\share, or Windows' \\?\ and \\.\ forms. */
export const networkPath = (path) => SHARE_FIRST.test(String(path));

/** What in an argument's text can't be let through: "listed" (it names a folder of `folders`, the policy's
 * session_folders), "network" (it or a value in it starts with a network path, or a file: address names another
 * computer), "dots" (a ".." part in a full path, or behind a folder that exists: it goes up from wherever the path before
 * it really leads), or the code of the error that kept a listed folder from being judged. Otherwise null. `start` is the
 * folder the step starts in: relative paths are read from it. */
export async function argumentProblem(arg, folders = [], { windows = process.platform === "win32", start = stepStart(windows) } = {}) {
  const plain = readable(arg);
  if (FILE_ELSEWHERE.test(plain)) return "network";
  const local = plain.replace(ADDRESS, " ");
  if (NETWORK.test(local)) return "network";
  const cased = cutText(local, windows);
  let text = cased.toLowerCase();
  // The folder the step starts in: its drive's letter, if it has one, and its parts.
  const from = cutText(start, windows).toLowerCase().replace(/[\n/]+$/, "");
  const drive = /^([a-z])\n\//.exec(from)?.[1] ?? null;
  const dirs = (drive ? from.slice(2) : from).split("/").filter(Boolean);
  const atRoot = !drive && dirs.length === 0;
  // A ".." part. In a full path it is refused: a link before it could send it anywhere. In a relative path it is taken
  // from the folder the step starts in, as text; that holds unless the name before it is there and may be a link.
  const climbed = [];
  const unflagged = (piece) => piece.replace(/^-[A-Za-z0-9]+(?=\.{0,2}(?:\/|$))/, ""); // a flag's letters right before a path
  const bodies = cased.split("\n").map(unflagged);
  // On Windows the ".." of "-C..\team" looks like the dots that a name ends in, and those are dropped above. So there each
  // piece is read a second time, with the flag's letters taken off before the dots are dropped.
  if (windows) bodies.push(...cutPieces(local, windows).split("\n").map((piece) => dropDots(unflagged(piece))));
  for (const body of new Set(bodies)) {
    const parts = body.split("/").filter(Boolean);
    if (!parts.includes("..")) continue;
    if (body.startsWith("/")) return "dots";
    const out = [...dirs];
    let first = null;
    let behindAName = false;
    for (const part of parts) {
      if (part === ".") continue;
      if (part === "..") {
        if (first !== null) behindAName = true;
        out.pop(); // above the root is the root
      } else {
        first ??= part;
        out.push(part.toLowerCase());
      }
    }
    if (behindAName) {
      // The name may have a flag's letters before it (-Csub/../x): each reading of it is looked for.
      const names = [first, ...(/^-[A-Za-z0-9]/.test(first) ? Array.from(first.slice(1), (_, i) => first.slice(i + 1)) : [])];
      try {
        for (const name of names) if (await present(join(start, name))) return "dots";
      } catch {
        return "dots";
      }
    }
    climbed.push(`${drive ? `${drive}\n` : ""}/${out.join("/")}`);
  }
  if (climbed.length) text += `\n${climbed.join("\n")}`;
  // "./x" is x in the folder the step starts in; where that is the root, it is /x.
  if (atRoot) text = text.replace(/(^|\n)(-[a-z0-9]+)?(?:\.\/)+/g, "$1$2/");
  text = text.replace(/\/(?:\.\/)+/g, "/");
  if (!windows) for (let before = null; before !== text; ) [before, text] = [text, text.replace(PROC_ROOT, "$1$2/")];
  // What the argument opens with, and what stands right behind its "=": where a path that isn't a full one is read. From
  // the root, where the step starts there (work/team); on the drive the step starts on (\work\team).
  const value = /^[^=\s]*=([^]*)$/.exec(local)?.[1];
  const opens = [local, value].filter((candidate) => candidate !== undefined).map((candidate) => cutText(candidate, windows).toLowerCase());
  const end = "(?=/|\\n|$)";
  for (const folder of folders) {
    let real;
    try {
      real = await realOrNearest(folder);
    } catch (e) {
      return /^[A-Z0-9_]{1,40}$/.test(String(e?.code)) ? e.code : "error"; // the kind of error only, never the system's own words
    }
    for (const f of [folder, resolve(folder), real]) {
      const name = pathText(f, windows).replace(/[\n/]+$/, "");
      const onDrive = /^[a-z]\n\//.test(name);
      if (!onDrive && !name.startsWith("/")) continue;
      // At a piece's start, or behind a flag's letters (-C/work, -xvf/work). A drive's letter can also stand behind a
      // slash and a flag's letters (file:///C:/work, /IC:\work).
      if (new RegExp(`(?:^|\\n)(?:${onDrive ? "[-/]" : "-"}[a-z0-9]*?)?${quoted(name)}${end}`).test(text)) return "listed";
      // On the drive the step starts on, a path can leave the drive's letter out (\work\team, -C\work\team).
      if (onDrive && drive === name[0]) {
        const rooted = new RegExp(`^(?:-[a-z0-9]+)?${quoted(name.slice(2))}${end}`);
        if (opens.some((candidate) => rooted.test(candidate))) return "listed";
      }
      // From the root: the folder's path without its first slash, with something inside it or more than one part (one
      // word alone isn't read as a path).
      if (!onDrive && atRoot) {
        const inside = name.slice(1);
        const here = new RegExp(`^(?:-[a-z0-9]*?)?${quoted(inside)}${inside.includes("/") ? end : "(?=/)"}`);
        if (opens.some((candidate) => here.test(candidate))) return "listed";
      }
    }
  }
  return null;
}

// An argument that is a full path, a flag's value that is one (--config=/etc/tool.json), or one right behind a flag's
// letters (-C/work, -xvf/work, -CC:\work).
const FULL_PATH = /^(?:-[^=]*=|-[A-Za-z0-9]+?(?=[\\/]|[A-Za-z]:[\\/]))?((?:[\\/]|[A-Za-z]:[\\/])[^]*)$/;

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
