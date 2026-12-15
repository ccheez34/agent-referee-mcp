// Where the gate keeps what sessions must not reach (0.8.4, after the custody attack on it): its state folder and the
// steps' key files. A folder inside a team's shared folder (one that holds both a messages folder and SEALED-FILES.txt)
// or under a Downloads folder is one that sessions can reach, so the gate refuses to start with it. The answer names
// no path, so a home folder's name never lands in a log.
import { stat } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";

async function isA(p, kind) {
  try {
    const s = await stat(p);
    return kind === "dir" ? s.isDirectory() : s.isFile();
  } catch {
    return false;
  }
}

/** Why `path` is a place sessions can reach (a sentence naming `what`), or null. */
export async function custodyProblem(path, what) {
  const full = resolve(path);
  if (full.split(/[\\/]+/).some((part) => part.toLowerCase() === "downloads"))
    return `${what} is under a Downloads folder, which sessions and other programs can reach. Put it in a folder of its own, outside any team folder and outside Downloads.`;
  for (let d = full; ; d = dirname(d)) {
    if ((await isA(join(d, "messages"), "dir")) && (await isA(join(d, "SEALED-FILES.txt"), "file")))
      return `${what} is inside a team folder (a folder above it holds messages and SEALED-FILES.txt), which the sessions can reach. Put it in a folder of its own, outside the team folder.`;
    if (dirname(d) === d) return null;
  }
}
