// run_step's two risky parts (0.8.4, after 6.0's RS1 and RS2): reading a session's file without being raced into
// reading another, and running the step so that nothing it starts outlives it holding the key.
import { open, readdir, readFile, writeFile, readlink } from "node:fs/promises";
import { constants } from "node:fs";
import { basename, join, resolve, dirname } from "node:path";
import { spawn } from "node:child_process";

export class StepFileError extends Error {}

// Reads a session's file for a step (6.0's RS1 and RS6). The file must sit directly in the step's folder (no
// subfolders), and it is reached from a handle on that folder, never by its name again:
// - Linux: the folder is opened once (O_DIRECTORY, O_NOFOLLOW, so a folder swapped for a link is refused), its true
//   path read back from the handle, and the file opened through the handle (/proc/self/fd/<n>/<name>, as openat does)
//   with O_NOFOLLOW; a link, a second name (a hard link) or anything but a plain file is refused.
// - Windows: a small helper opens the folder without following a junction and the file without following a link,
//   asks Windows for both handles' true paths, and copies the file only if the file's true folder is the folder's.
// - Elsewhere (macOS): no race-free way here, so a step that takes a file is refused.
// The bytes are read from the handle, so the gate's copy is what was inside the folder when it was opened.
export async function readInsideFolder(file, dir, { scratchDir, windows = process.platform === "win32" } = {}) {
  const want = resolve(dir);
  const given = resolve(file);
  const norm = (p) => (windows ? p.toLowerCase() : p);
  if (norm(dirname(given)) !== norm(want)) throw new StepFileError("the file must sit directly in the folder the owner named for this step (no subfolders).");
  const name = basename(given);
  if (!name || name === "." || name === "..") throw new StepFileError("the file has no usable name.");
  if (windows) return await readInsideWindows(want, name, scratchDir);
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
    c.stdout.on("data", (b) => (out += b.toString("utf8")));
    c.stderr.on("data", (b) => (out += b.toString("utf8")));
    c.on("error", (e) => done({ code: null, out: String(e?.message ?? e) }));
    c.on("close", (code) => done({ code, out }));
  });
  if (r.code !== 0) {
    const m = /REFUSED: (.*)/.exec(r.out);
    // The reader never touches the key, so its own error line is safe to show; it says what failed.
    const why = r.out.split(/\r?\n/).map((l) => l.trim()).find((l) => l && !/^At |^\+ |CategoryInfo|FullyQualifiedErrorId/.test(l)) ?? "";
    throw new StepFileError(m ? m[1].trim() : `the gate's reader on Windows failed; nothing was read${why ? ` (${why.slice(0, 200)})` : ""}.`);
  }
  return { bytes: await readFile(copy), name, copied: copy };
}

// ---------- running the step ----------
// Windows: the program runs inside a job object that kills every process in it when the job's last handle closes
// (JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE, no breakaway allowed), created by a small launcher in Windows PowerShell 5.1
// that starts the program suspended, puts it in the job, then lets it run; the launcher waits for the program and
// exits with its code, which closes the job, so nothing the step started, detached or not, outlives it (6.0's RS2).
// Elsewhere: the program leads its own process group, which is killed when it exits or times out; on Linux, any
// process of this user still holding the key in its environment is killed too. A process that leaves the group and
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
  public static int Run(string program, string[] args, string dir, uint timeoutMs) {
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
    // CREATE_SUSPENDED | CREATE_UNICODE_ENVIRONMENT | CREATE_NO_WINDOW; the environment is this launcher's own
    if (!CreateProcessW(program, cmd, IntPtr.Zero, IntPtr.Zero, true, 0x4 | 0x400 | 0x08000000, IntPtr.Zero, dir, ref si, out pi)) return 252;
    if (!AssignProcessToJobObject(job, pi.hProcess)) { TerminateProcess(pi.hProcess, 253); return 253; }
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
async function windowsLauncher({ program, args, cwd, timeoutMs, scratchDir }) {
  const spec = Buffer.from(JSON.stringify({ program, args, cwd, timeoutMs })).toString("base64");
  const script = [
    "$ErrorActionPreference = 'Stop'",
    `$s = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${spec}')) | ConvertFrom-Json`,
    "Add-Type -TypeDefinition @'",
    JOB_LAUNCHER_CS.trim(),
    "'@",
    "$a = [string[]]@($s.args)",
    "$code = [ArGateJob]::Run([string]$s.program, $a, [string]$s.cwd, [uint32]$s.timeoutMs)",
    "exit $code",
    "",
  ].join("\r\n");
  const file = join(scratchDir, "ar-gate-launch.ps1");
  await writeFile(file, "\ufeff" + script, { encoding: "utf8", flag: "wx" });
  const root = process.env.SYSTEMROOT || process.env.WINDIR || "C:\\Windows";
  return { file: join(root, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"), argv: ["-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", file] };
}

// Linux only: kill the processes that carry this run's own mark in their environment (a detached child the group kill
// missed), never a process just because it holds the key: the owner's own shell may hold it too (6.0's RS7). The mark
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

export async function runContained({ program, args, env, cwd, timeoutMs, mark, scratchDir = cwd, windows = process.platform === "win32" }) {
  let launch;
  try {
    launch = windows ? await windowsLauncher({ program, args, cwd, timeoutMs, scratchDir }) : { file: program, argv: args };
  } catch (e) {
    return { code: null, error: `the launcher could not be written: ${String(e?.message ?? e)}`, out: "", timed_out: false };
  }
  return await new Promise((resolve) => {
    let out = "";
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
      resolve({ ...r, out, timed_out: timedOut });
    };
    try {
      // The Windows launcher kills the job itself at the timeout, counted from when the program starts; the outer timer
      // is a backstop, with two minutes more for the launcher's own start (its first compile on a cold machine is slow).
      child = spawn(launch.file, launch.argv, { env, cwd, shell: false, windowsHide: true, detached: !windows, stdio: ["ignore", "pipe", "pipe"] });
    } catch (e) {
      resolve({ code: null, error: String(e?.message ?? e), out, timed_out: false });
      return;
    }
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        if (windows) child.kill();
        else process.kill(-child.pid, "SIGKILL");
      } catch {}
    }, timeoutMs + (windows ? 120_000 : 0));
    const take = (b) => {
      out += b.toString("utf8");
      if (out.length > 400_000) out = out.slice(-200_000);
    };
    child.stdout.on("data", take);
    child.stderr.on("data", take);
    child.on("error", (e) => finish({ code: null, error: String(e?.message ?? e) }));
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
        finish({ code: windows && code === 124 ? null : code, signal });
      }, 2000);
      child.on("close", () => {
        clearTimeout(t);
        finish({ code: windows && code === 124 ? null : code, signal });
      });
      if (windows && code === 124) timedOut = true;
    });
  });
}
