// Where the gate keeps what sessions must not reach (0.8.4): its state folder and the
// steps' key files. A folder inside a team's shared folder (one that holds both a messages folder and SEALED-FILES.txt)
// or under a Downloads folder is one that sessions can reach, so the gate refuses to start with it. The answer names
// no path, so a home folder's name never lands in a log. Both spellings are judged: the path as written, and where it
// really leads (a link or junction outside the team folder that points into it, or Windows' short name for Downloads,
// would pass a check of the written path alone). fs/promises' realpath has the semantics of fs.realpath.native, so the
// system resolves links, junctions and short names. Only a part that doesn't exist yet is walked past; any other error
// (no access, a loop), a link that leads nowhere yet, and a path where nothing exists at all refuse, so the check never
// passes on a path it couldn't read.
import { lstat, realpath, stat } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";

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

/** Why `path` is a place sessions can reach (a sentence naming `what`), or null. With `file`, the path is a key file:
 * its own real place is judged (a key file that is itself a link is followed), and a second name (a hard link, which a
 * real path can't show) is refused. `windows` judges names as Windows reads them (trailing dots and spaces dropped). */
export async function custodyProblem(path, what, { file = false, windows = process.platform === "win32" } = {}) {
  // A ".." after a link goes up from where the link leads, while resolve() would drop it as text: refused outright.
  if (String(path).split(/[\\/]+/).includes("..")) return `${what} has a ".." part, which a link before it could send anywhere. Give the full path without one.`;
  if (file) {
    try {
      const st = await stat(path);
      if (st.nlink > 1) return `${what} has a second name (a hard link), so it may also sit somewhere sessions reach. Give the key a file with one name only.`;
    } catch (e) {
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
  for (const full of new Set([resolve(path), real])) {
    let problem;
    try {
      problem = await judge(full, what, windows);
    } catch (e) {
      return `${what} can't be checked: a folder above it couldn't be read (${String(e?.code ?? "error")}). Put it in a folder of its own that the gate can read, outside any team folder and outside Downloads.`;
    }
    if (problem) return problem;
  }
  return null;
}

async function judge(full, what, windows) {
  // Windows drops a name's trailing dots and spaces, so there "Downloads." and "Downloads " are Downloads.
  const name = (part) => (windows ? part.replace(/[. ]+$/, "") : part).toLowerCase();
  if (full.split(/[\\/]+/).some((part) => name(part) === "downloads"))
    return `${what} is under a Downloads folder, which sessions and other programs can reach. Put it in a folder of its own, outside any team folder and outside Downloads.`;
  for (let d = full; ; d = dirname(d)) {
    if ((await isA(join(d, "messages"), "dir")) && (await isA(join(d, "SEALED-FILES.txt"), "file")))
      return `${what} is inside a team folder (a folder above it holds messages and SEALED-FILES.txt), which the sessions can reach. Put it in a folder of its own, outside the team folder.`;
    if (dirname(d) === d) return null;
  }
}
