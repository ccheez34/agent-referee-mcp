// run_step's two risky parts (0.8.4): reading a session's file without being raced into
// reading another, and running the step so that nothing it starts outlives it holding the key.
import { open, readdir, readFile, writeFile, readlink, stat } from "node:fs/promises";
import { constants } from "node:fs";
import { join, win32, posix } from "node:path";
import { spawn } from "node:child_process";

export class StepFileError extends Error {}

// A file name the gate won't read for a step, whatever folder it names (0.8.4's authorization pass: path checks fooled
// by another spelling of the same name are a known way past servers like this one). Windows reads some names as
// something else: ":" opens a stream of a file or a path on a drive's own folder; it drops a trailing dot or space, so
// two spellings reach one file; and CON, NUL, COM1 and the like are devices in any folder, with or without an
// extension (and with a superscript digit, as COM followed by a superscript 1). These are refused before the reader starts, with a plain reason; the reader's own check
// of the file's true folder stays the wall behind it. A control character (C0, DEL or C1) is refused everywhere.
const WIN_DEVICE = /^(con|prn|aux|nul|conin\$|conout\$|clock\$|com[0-9\u00b9\u00b2\u00b3]|lpt[0-9\u00b9\u00b2\u00b3])\s*(\..*)?$/i;
export function fileNameProblem(name, { windows = process.platform === "win32" } = {}) {
  if (!name || name === "." || name === "..") return "the file has no usable name.";
  if (/[\u0000-\u001f\u007f-\u009f]/.test(name)) return "the file's name holds a control character.";
  if (!windows) return null;
  if (/[<>:"|?*]/.test(name)) return 'the file\'s name holds a character Windows reads as a stream, a drive or a pattern (< > : " | ? *).';
  if (/[. ]$/.test(name)) return "the file's name ends in a dot or a space, which Windows drops, so another spelling would reach the same file.";
  if (WIN_DEVICE.test(name)) return "the file's name is a Windows device name (CON, PRN, AUX, NUL, COM0 to COM9, LPT0 to LPT9, either with a superscript 1, 2 or 3, CONIN$, CONOUT$ or CLOCK$), with or without an extension.";
  return null;
}

// Windows compares names without letter case; the gate's first look folds only A to Z, never other letters, so it
// never calls two folders one when NTFS would call them two (a Kelvin sign is not a K there). Other letters in another
// case are refused here, on the safe side; the reader's check of true paths decides the rest.
const foldAscii = (p) => p.replace(/[A-Z]/g, (c) => c.toLowerCase());

// Reads a session's file for a step. The file must sit directly in the step's folder (no
// subfolders), and it is reached from a handle on that folder, never by its name again:
// - Linux: the folder is opened once (O_DIRECTORY, O_NOFOLLOW, so a folder swapped for a link is refused), its true
//   path read back from the handle, and the file opened through the handle (/proc/self/fd/<n>/<name>, as openat does)
//   with O_NOFOLLOW; a link, a second name (a hard link) or anything but a plain file is refused.
// - Windows: a small helper opens the folder without following a junction and the file without following a link,
//   asks Windows for both handles' true paths, and copies the file only if the file's true folder is the folder's.
// - Elsewhere (macOS): no race-free way here, so a step that takes a file is refused.
// The bytes are read from the handle, so the gate's copy is what was inside the folder when it was opened.
export async function readInsideFolder(file, dir, { scratchDir, windows = process.platform === "win32", readWindows = readInsideWindows } = {}) {
  const P = windows ? win32 : posix;
  // A full path only: a relative or drive-relative name ("C:step.tgz") would be resolved against the gate's own folder
  // before its name is checked.
  if (!P.isAbsolute(file) || (windows && /^[A-Za-z]:(?![\\/])/.test(file))) throw new StepFileError("the file must be given as a full path, from the drive or the root.");
  const want = P.resolve(dir);
  const given = P.resolve(file);
  const norm = (p) => (windows ? foldAscii(p) : p);
  if (norm(P.dirname(given)) !== norm(want)) throw new StepFileError("the file must sit directly in the folder the owner named for this step (no subfolders).");
  const name = P.basename(given);
  const bad = fileNameProblem(name, { windows });
  if (bad) throw new StepFileError(bad);
  // From here only the policy's folder and the bare name are used: whatever folder the session spelled, the bytes come
  // from the folder the owner named.
  if (windows) return await readWindows(want, name, scratchDir);
  if (process.platform !== "linux") throw new StepFileError("this computer has no race-free way for the gate to read a file inside a folder; a step that takes a file runs on Linux or Windows.");
  const dflags = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;
  const d = await open(want, dflags).catch(() => {
    throw new StepFileError("the step's folder can't be opened as a plain folder (a link is refused).");
  });
  try {
    const truePath = await readlink(`/proc/self/fd/${d.fd}`).catch(() => null);
    if (truePath !== want) throw new StepFileError("the step's folder isn't where the policy says (a folder above it was swapped).");
    const fflags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
    const fh = await open(`/proc/self/fd/${d.fd}/${name}`, fflags).catch(() => {
      throw new StepFileError("the file can't be opened as a plain file in the step's folder (missing, or a link).");
    });
    try {
      const held = await fh.stat({ bigint: true });
      if (!held.isFile()) throw new StepFileError("the file isn't a plain file.");
      if (held.nlink !== 1n) throw new StepFileError("the file has more than one name (a hard link), so it may also live outside the step's folder.");
      const bytes = await fh.readFile();
      const after = await fh.stat({ bigint: true });
      if (after.size !== BigInt(bytes.length) || after.mtimeNs !== held.mtimeNs) throw new StepFileError("the file changed while it was read.");
      return { bytes, name };
    } finally {
      await fh.close().catch(() => {});
    }
  } finally {
    await d.close().catch(() => {});
  }
}

const READ_HELPER_CS = String.raw`
using System;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using Microsoft.Win32.SafeHandles;
public static class ArGateRead {
  [StructLayout(LayoutKind.Sequential)] struct FT { public uint lo, hi; }
  [StructLayout(LayoutKind.Sequential)] struct INFO { public uint Attributes; public FT Created, Accessed, Written; public uint Volume, SizeHigh, SizeLow, Links, IndexHigh, IndexLow; }
  [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)] static extern SafeFileHandle CreateFileW(string name, uint access, uint share, IntPtr sa, uint disp, uint flags, IntPtr tmpl);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool GetFileInformationByHandle(SafeFileHandle h, out INFO info);
  [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)] static extern uint GetFinalPathNameByHandleW(SafeFileHandle h, StringBuilder buf, uint len, uint flags);
  static string TruePath(SafeFileHandle h) { var sb = new StringBuilder(2048); uint n = GetFinalPathNameByHandleW(h, sb, 2048, 0); return (n == 0 || n >= 2048) ? null : sb.ToString(); }
  // The folder part of a true path, by hand: Windows PowerShell 5.1's Path methods refuse the \\?\ form these paths take.
  static string Parent(string p) { int i = p.LastIndexOf('\\'); return i > 0 ? p.Substring(0, i) : null; }
  public static string Read(string dir, string name, string copyTo) {
    // the folder: FILE_READ_ATTRIBUTES, share all, OPEN_EXISTING, BACKUP_SEMANTICS (a folder) and OPEN_REPARSE_POINT
    using (var d = CreateFileW(dir, 0x80, 7, IntPtr.Zero, 3, 0x02000000 | 0x00200000, IntPtr.Zero)) {
      if (d.IsInvalid) return "the step's folder can't be opened.";
      INFO di;
      if (!GetFileInformationByHandle(d, out di)) return "the step's folder can't be read.";
      if ((di.Attributes & 0x400) != 0) return "the step's folder is a link or a junction.";
      if ((di.Attributes & 0x10) == 0) return "the step's folder isn't a folder.";
      string dt = TruePath(d);
      if (dt == null) return "the step's folder's true path can't be read.";
      // the file: GENERIC_READ, FILE_SHARE_READ only (no writer while it's read), OPEN_EXISTING, OPEN_REPARSE_POINT
      using (var f = CreateFileW(Path.Combine(dir, name), 0x80000000, 1, IntPtr.Zero, 3, 0x00200000, IntPtr.Zero)) {
        if (f.IsInvalid) return "the file can't be opened (missing, or being written).";
        INFO fi;
        if (!GetFileInformationByHandle(f, out fi)) return "the file can't be read.";
        if ((fi.Attributes & 0x400) != 0) return "the file is a link.";
        if ((fi.Attributes & 0x10) != 0) return "the file is a folder.";
        if (fi.Links != 1) return "the file has more than one name (a hard link), so it may also live outside the step's folder.";
        string ft = TruePath(f);
        if (ft == null) return "the file's true path can't be read.";
        if (!string.Equals(Parent(ft), dt, StringComparison.OrdinalIgnoreCase)) return "the file isn't inside the folder the owner named for this step.";
        string moved = null;
        // the FileStream owns the file's handle and closes it, so the second look happens inside, before that
        using (var src = new FileStream(f, FileAccess.Read))
        using (var dst = new FileStream(copyTo, FileMode.CreateNew, FileAccess.Write)) {
          src.CopyTo(dst);
          // the same look again once the bytes are copied: a folder or file moved during the read refuses the run
          if (TruePath(d) != dt || TruePath(f) != ft) moved = "the step's folder or file moved while it was read.";
        }
        if (moved != null) { try { File.Delete(copyTo); } catch {} return moved; }
        return "";
      }
    }
  }
}
`;

async function powershellFile(scratchDir, fileName, lines) {
  const file = join(scratchDir, fileName);
  await writeFile(file, "\ufeff" + lines.join("\r\n") + "\r\n", { encoding: "utf8", flag: "wx" });
  const root = process.env.SYSTEMROOT || process.env.WINDIR || "C:\\Windows";
  return { file: join(root, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"), argv: ["-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", file] };
}

async function readInsideWindows(dir, name, scratchDir) {
  if (!scratchDir) throw new StepFileError("the gate has no folder of its own to copy the file into.");
  const copy = join(scratchDir, "in-" + name);
  const spec = Buffer.from(JSON.stringify({ dir, name, copy })).toString("base64");
  const launch = await powershellFile(scratchDir, "ar-gate-read.ps1", [
    "$ErrorActionPreference = 'Stop'",
    `$s = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${spec}')) | ConvertFrom-Json`,
    "Add-Type -TypeDefinition @'",
    READ_HELPER_CS.trim(),
    "'@",
    "$r = [ArGateRead]::Read([string]$s.dir, [string]$s.name, [string]$s.copy)",
    "if ($r -ne '') { [Console]::Out.Write('REFUSED: ' + $r); exit 2 }",
    "exit 0",
  ]);
  const env = {};
  for (const k of ["SYSTEMROOT", "WINDIR", "TEMP", "TMP", "PATH", "PATHEXT", "COMSPEC"]) if (process.env[k] !== undefined) env[k] = process.env[k];
  const r = await new Promise((done) => {
    let out = "";
    const c = spawn(launch.file, launch.argv, { env, cwd: scratchDir, shell: false, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    c.stdout?.on("data", (b) => (out += b.toString("utf8"))); // no streams at all when no file handle was left for them
    c.stderr?.on("data", (b) => (out += b.toString("utf8")));
    c.on("error", (e) => done({ code: null, out: String(e?.message ?? e) }));
    c.on("close", (code) => done({ code, out }));
  });
  if (r.code !== 0) {
    // Only the reader's own refusals go back, and it ends those with 2: what Windows PowerShell says by itself can name
    // the gate's folder.
    const m = r.code === 2 ? /REFUSED: (.*)/.exec(r.out) : null;
    throw new StepFileError(m ? m[1].trim() : `the gate's reader on Windows failed (${r.code === null ? "it couldn't be started" : `exit ${r.code}`}); nothing was read.`);
  }
  return { bytes: await readFile(copy), name, copied: copy };
}

// ---------- running the step ----------
// Windows: the program runs inside a job object that kills every process in it when the job's last handle closes
// (JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE, no breakaway allowed), created by a small launcher in Windows PowerShell 5.1
// that starts the program suspended, puts it in the job, then lets it run; the launcher waits for the program and
// exits with its code, which closes the job, so nothing the step started, detached or not, outlives it.
// Elsewhere: the program leads its own process group, which is killed when it exits or times out; on Linux, any
// process of this user that still carries the run's own mark in its environment is killed too. A process that leaves the group and
// scrubs its environment can survive on Linux and macOS: the README says so, and a step's program must never run code
// a session wrote.

const JOB_LAUNCHER_CS = String.raw`
using System;
using System.Runtime.InteropServices;
using System.Text;
public static class ArGateJob {
  [StructLayout(LayoutKind.Sequential)] struct IO_COUNTERS { public ulong a, b, c, d, e, f; }
  [StructLayout(LayoutKind.Sequential)] struct BASIC_LIMIT { public long PerProcessUserTimeLimit, PerJobUserTimeLimit; public uint LimitFlags; public UIntPtr MinimumWorkingSetSize, MaximumWorkingSetSize; public uint ActiveProcessLimit; public UIntPtr Affinity; public uint PriorityClass, SchedulingClass; }
  [StructLayout(LayoutKind.Sequential)] struct EXTENDED_LIMIT { public BASIC_LIMIT Basic; public IO_COUNTERS Io; public UIntPtr ProcessMemoryLimit, JobMemoryLimit, PeakProcessMemoryUsed, PeakJobMemoryUsed; }
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)] struct STARTUPINFO { public int cb; public string lpReserved, lpDesktop, lpTitle; public int dwX, dwY, dwXSize, dwYSize, dwXCountChars, dwYCountChars, dwFillAttribute, dwFlags; public short wShowWindow, cbReserved2; public IntPtr lpReserved2, hStdInput, hStdOutput, hStdError; }
  [StructLayout(LayoutKind.Sequential)] struct PROCESS_INFORMATION { public IntPtr hProcess, hThread; public int dwProcessId, dwThreadId; }
  [DllImport("kernel32.dll", SetLastError = true)] static extern IntPtr CreateJobObjectW(IntPtr a, IntPtr name);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool SetInformationJobObject(IntPtr job, int cls, ref EXTENDED_LIMIT info, uint len);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool AssignProcessToJobObject(IntPtr job, IntPtr proc);
  [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)] static extern bool CreateProcessW(string app, StringBuilder cmd, IntPtr pa, IntPtr ta, bool inherit, uint flags, IntPtr env, string dir, ref STARTUPINFO si, out PROCESS_INFORMATION pi);
  [DllImport("kernel32.dll", SetLastError = true)] static extern uint ResumeThread(IntPtr t);
  [DllImport("kernel32.dll", SetLastError = true)] static extern uint WaitForSingleObject(IntPtr h, uint ms);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool GetExitCodeProcess(IntPtr h, out uint code);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool TerminateProcess(IntPtr h, uint code);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool TerminateJobObject(IntPtr job, uint code);
  [DllImport("kernel32.dll", SetLastError = true)] static extern IntPtr GetStdHandle(int n);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool CloseHandle(IntPtr h);
  static string Quote(string a) {
    if (a.Length > 0 && a.IndexOfAny(new[] { ' ', '\t', '"' }) < 0) return a;
    var sb = new StringBuilder("\"");
    int bs = 0;
    foreach (char c in a) {
      if (c == '\\') { bs++; continue; }
      if (c == '"') { sb.Append('\\', bs * 2 + 1); sb.Append('"'); bs = 0; continue; }
      sb.Append('\\', bs); bs = 0; sb.Append(c);
    }
    sb.Append('\\', bs * 2); sb.Append('"');
    return sb.ToString();
  }
  // The program's environment is built here from the names the gate chose, each read from this launcher's own
  // environment, so nothing Windows PowerShell adds to its own (PSModulePath and the like) reaches the step. Only the
  // names travel in the launcher's file; the values, the key's among them, never touch the disk.
  static IntPtr EnvBlock(string[] names) {
    var sorted = (string[])names.Clone();
    Array.Sort(sorted, StringComparer.OrdinalIgnoreCase);
    var sb = new StringBuilder();
    var seen = new System.Collections.Generic.HashSet<string>(StringComparer.OrdinalIgnoreCase);
    foreach (var n in sorted) {
      if (string.IsNullOrEmpty(n) || n.IndexOf('=') >= 0 || !seen.Add(n)) continue;
      var v = Environment.GetEnvironmentVariable(n);
      if (v == null) continue;
      sb.Append(n); sb.Append('='); sb.Append(v); sb.Append('\0');
    }
    sb.Append('\0');
    return Marshal.StringToHGlobalUni(sb.ToString());
  }
  public static int Run(string program, string[] args, string dir, uint timeoutMs, string[] envNames, string started) {
    IntPtr job = CreateJobObjectW(IntPtr.Zero, IntPtr.Zero);
    if (job == IntPtr.Zero) return 250;
    var info = new EXTENDED_LIMIT();
    info.Basic.LimitFlags = 0x2000; // JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE; no BREAKAWAY_OK
    if (!SetInformationJobObject(job, 9, ref info, (uint)Marshal.SizeOf(typeof(EXTENDED_LIMIT)))) return 251;
    var cmd = new StringBuilder(Quote(program));
    foreach (var a in args) { cmd.Append(' '); cmd.Append(Quote(a)); }
    var si = new STARTUPINFO();
    si.cb = Marshal.SizeOf(typeof(STARTUPINFO));
    si.dwFlags = 0x100; // STARTF_USESTDHANDLES
    si.hStdInput = GetStdHandle(-10); si.hStdOutput = GetStdHandle(-11); si.hStdError = GetStdHandle(-12);
    PROCESS_INFORMATION pi;
    // CREATE_SUSPENDED | CREATE_UNICODE_ENVIRONMENT | CREATE_NO_WINDOW; the environment holds only the gate's names
    IntPtr env = EnvBlock(envNames);
    bool made;
    try { made = CreateProcessW(program, cmd, IntPtr.Zero, IntPtr.Zero, true, 0x4 | 0x400 | 0x08000000, env, dir, ref si, out pi); }
    finally { Marshal.FreeHGlobal(env); }
    if (!made) return 252;
    if (!AssignProcessToJobObject(job, pi.hProcess)) { TerminateProcess(pi.hProcess, 253); return 253; }
    System.IO.File.WriteAllText(started, ""); // from here on an exit code is the program's own
    ResumeThread(pi.hThread);
    uint w = WaitForSingleObject(pi.hProcess, timeoutMs);
    uint code = 254;
    if (w != 0) TerminateJobObject(job, 124); else GetExitCodeProcess(pi.hProcess, out code);
    TerminateJobObject(job, code); // every process the step started ends with it
    CloseHandle(pi.hThread); CloseHandle(pi.hProcess); CloseHandle(job);
    return w != 0 ? 124 : (int)code;
  }
}
`;

// The launcher is written into the run's own folder (in the gate's folder) and run with -File: an -EncodedCommand of
// this size passes Windows' 32,767-character command line.
async function windowsLauncher({ program, args, cwd, timeoutMs, scratchDir, envNames = [] }) {
  const started = join(scratchDir, "ar-gate-started"); // made by the launcher once the program is there
  const spec = Buffer.from(JSON.stringify({ program, args, cwd, timeoutMs, envNames, started })).toString("base64");
  const script = [
    "$ErrorActionPreference = 'Stop'",
    `$s = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${spec}')) | ConvertFrom-Json`,
    "Add-Type -TypeDefinition @'",
    JOB_LAUNCHER_CS.trim(),
    "'@",
    "$a = [string[]]@($s.args)",
    "$n = [string[]]@($s.envNames)",
    "$code = [ArGateJob]::Run([string]$s.program, $a, [string]$s.cwd, [uint32]$s.timeoutMs, $n, [string]$s.started)",
    "exit $code",
    "",
  ].join("\r\n");
  const file = join(scratchDir, "ar-gate-launch.ps1");
  await writeFile(file, "\ufeff" + script, { encoding: "utf8", flag: "wx" });
  const root = process.env.SYSTEMROOT || process.env.WINDIR || "C:\\Windows";
  return { started, file: join(root, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"), argv: ["-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", file] };
}

// Linux only: kill the processes that carry this run's own mark in their environment (a detached child the group kill
// missed), never a process just because it holds the key: the owner's own shell may hold it too. The mark
// is a random value only this run's processes inherit. Reads /proc/<pid>/environ, which only the same user can read.
async function killMarked(mark, exceptPid) {
  if (process.platform !== "linux" || !mark) return 0;
  let n = 0;
  const needle = Buffer.from(`${RUN_MARK}=${mark}\0`);
  for (const name of await readdir("/proc").catch(() => [])) {
    if (!/^\d+$/.test(name) || Number(name) === process.pid || Number(name) === exceptPid) continue;
    const env = await readFile(`/proc/${name}/environ`).catch(() => null);
    if (env && Buffer.concat([env, Buffer.from("\0")]).includes(needle)) {
      try {
        process.kill(Number(name), "SIGKILL");
        n++;
      } catch {}
    }
  }
  return n;
}

export const RUN_MARK = "AR_STEP_RUN";

// The mask that new files get. Whoever starts the gate chooses the one it starts with: one that takes away the account's
// own rights (777) made records that no gate could read again, and an open one left them open to other accounts. So the
// gate closes its own files to every other account, whatever it was given. A step's program still starts with the mask
// the gate was given, since the files it makes are its own business; only one that takes away the account's own rights
// is 077 there too. Windows has no such mask.
let givenMask = null;
export function closeOwnFiles({ windows = process.platform === "win32" } = {}) {
  if (windows || givenMask !== null) return;
  const given = process.umask(0o077);
  givenMask = given & 0o700 ? 0o077 : given;
}
/** Starts a program with the mask the gate was given. The program has its own copy once spawn() returns. */
function spawnStep(...args) {
  if (givenMask === null) return spawn(...args);
  const own = process.umask(givenMask);
  try {
    return spawn(...args);
  } finally {
    process.umask(own);
  }
}

// Hides the key in one stream's text (0.8.4's authorization pass). Each stream is hidden on its own: merged as the
// chunks arrive, a key written in two pieces to one stream, with the other stream's text arriving between them, never
// appears whole, and a filter on the merged text missed it (a test with a planted key found this). A piece of the key at
// either edge of a stream, where the stream was cut short at its start or stopped in the middle of the key, is hidden
// too (four characters or more). This is still only a filter: a program that prints the key in another form shows it,
// so a step's output stays in the gate's folder unless the owner sets show_output.
export function hideKey(text, key, { minPiece = 4 } = {}) {
  let t = String(text ?? "");
  if (!key) return t;
  t = t.split(key).join("[key hidden]");
  for (let n = Math.min(key.length - 1, t.length); n >= minPiece; n--)
    if (t.startsWith(key.slice(-n))) {
      t = "[key hidden]" + t.slice(n);
      break;
    }
  for (let n = Math.min(key.length - 1, t.length); n >= minPiece; n--)
    if (t.endsWith(key.slice(0, n))) {
      t = t.slice(0, t.length - n) + "[key hidden]";
      break;
    }
  return t;
}

// Only the kind of a start error: the system's own message can quote the environment (the key in it) or a path.
const startError = (what, e) => `${what} (${/^[A-Z0-9_]{1,40}$/.test(String(e?.code)) ? e.code : "error"})`;

export async function runContained({ program, args, env, cwd, timeoutMs, mark, scratchDir = cwd, windows = process.platform === "win32", launcherMs = 120_000 }) {
  let launch;
  try {
    launch = windows ? await windowsLauncher({ program, args, cwd, timeoutMs, scratchDir, envNames: Object.keys(env) }) : { file: program, argv: args };
  } catch (e) {
    return { code: null, error: startError("the launcher could not be written", e), not_started: true, out: "", timed_out: false };
  }
  return await new Promise((resolve) => {
    // Each stream kept on its own (see hideKey), each cut to its last 200,000 characters past 400,000.
    const buf = { stdout: "", stderr: "" };
    const both = () => buf.stdout + buf.stderr;
    let settled = false;
    let timedOut = false;
    let child;
    const finish = async (r) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (!windows && child?.pid) {
        try {
          process.kill(-child.pid, "SIGKILL");
        } catch {}
        await killMarked(mark, child.pid);
      }
      resolve({ ...r, out: both(), stdout: buf.stdout, stderr: buf.stderr, timed_out: timedOut && !r.not_started });
    };
    const began = performance.now();
    try {
      // The Windows launcher kills the job itself at the timeout, counted from when the program starts; the outer timer
      // is a backstop, with two minutes more for the launcher's own start (its first compile on a cold machine is slow).
      // Never through a shell: a step's arguments are checked as they are written (argumentProblem in custody.mjs), and a
      // shell would expand a "~", a brace or a "*" into a path after that check. If that ever changes, the check has to
      // read those forms first.
      child = spawnStep(launch.file, launch.argv, { env, cwd, shell: false, windowsHide: true, detached: !windows, stdio: ["ignore", "pipe", "pipe"] });
    } catch (e) {
      resolve({ code: null, error: startError("the program couldn't be started", e), not_started: true, out: both(), stdout: buf.stdout, stderr: buf.stderr, timed_out: false });
      return;
    }
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        if (windows) child.kill();
        else process.kill(-child.pid, "SIGKILL");
      } catch {}
    }, timeoutMs + (windows ? launcherMs : 0));
    const take = (which) => (b) => {
      buf[which] += String(b);
      if (buf[which].length > 400_000) buf[which] = buf[which].slice(-200_000);
    };
    // Decoded as text per stream, so a character split across two chunks stays whole and a key that isn't plain ASCII
    // is still found whole.
    // With no file handle left for them (EMFILE), a program that couldn't be started has no streams at all; its error
    // comes a moment later, through the listener below.
    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    child.stdout?.on("data", take("stdout"));
    child.stderr?.on("data", take("stderr"));
    child.on("error", (e) => finish(child.pid ? { code: null, error: startError("the program had an error", e) } : { code: null, error: startError("the program couldn't be started", e), not_started: true }));
    // On Windows the launcher starts first: until it has started the program, an exit code is the launcher's (250 to 253,
    // or 1 if Windows PowerShell itself failed), and the program never ran.
    const ended = async (code, signal) => {
      if (windows && !(await stat(launch.started).then(() => true, () => false))) return finish({ code: null, error: `the program couldn't be started (${timedOut ? "the launcher took too long" : `launcher ${code}`})`, not_started: true });
      return finish({ code: windows && code === 124 && timedOut ? null : code, signal });
    };
    child.on("exit", (code, signal) => {
      if (!windows && child.pid) {
        try {
          process.kill(-child.pid, "SIGKILL");
        } catch {}
      }
      // A process that kept the output pipes open would hold "close" back: give it a moment, then go on without it.
      const t = setTimeout(() => {
        child.stdout.destroy();
        child.stderr.destroy();
        ended(code, signal);
      }, 2000);
      child.on("close", () => {
        clearTimeout(t);
        ended(code, signal);
      });
      // The launcher ends with 124 at the time limit. A program can end with 124 of its own, but then the limit isn't up.
      if (windows && code === 124 && performance.now() - began >= timeoutMs) timedOut = true;
    });
  });
}
