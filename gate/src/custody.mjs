// Where the gate keeps what sessions must not reach (0.8.4, after the custody attack on it): its state folder and the
// steps' key files. A folder inside a team's shared folder (one that holds both a messages folder and SEALED-FILES.txt)
// or under a Downloads folder is one that sessions can reach, so the gate refuses to start with it. The answer names
// no path, so a home folder's name never lands in a log. Both spellings are judged: the path as written, and where it
// really leads (6.0's CU-1: a link or junction outside the team folder that points into it, or Windows' short name for
// Downloads, passed a check of the written path alone).
import { realpath, stat } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";

async function isA(p, kind) {
  try {
    const s = await stat(p);
    return kind === "dir" ? s.isDirectory() : s.isFile();
  } catch {
    return false;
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
    } catch {
      const up = dirname(cur);
      if (up === cur) return resolve(path);
      rest.push(basename(cur));
      cur = up;
    }
  }
}

/** Why `path` is a place sessions can reach (a sentence naming `what`), or null. */
export async function custodyProblem(path, what) {
  for (const full of new Set([resolve(path), await realOrNearest(path)])) {
    const problem = await judge(full, what);
    if (problem) return problem;
  }
  return null;
}

async function judge(full, what) {
  if (full.split(/[\\/]+/).some((part) => part.toLowerCase() === "downloads"))
    return `${what} is under a Downloads folder, which sessions and other programs can reach. Put it in a folder of its own, outside any team folder and outside Downloads.`;
  for (let d = full; ; d = dirname(d)) {
    if ((await isA(join(d, "messages"), "dir")) && (await isA(join(d, "SEALED-FILES.txt"), "file")))
      return `${what} is inside a team folder (a folder above it holds messages and SEALED-FILES.txt), which the sessions can reach. Put it in a folder of its own, outside the team folder.`;
    if (dirname(d) === d) return null;
  }
}
