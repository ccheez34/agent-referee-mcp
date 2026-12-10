// run_step's two risky parts (0.8.4, after 6.0's RS1 and RS2): reading a session's file without being raced into
// reading another, and running the step so that nothing it starts outlives it holding the key.
import { lstat, stat, realpath, open, readdir, readFile, writeFile } from "node:fs/promises";
import { constants } from "node:fs";
import { sep, basename, join } from "node:path";
import { spawn } from "node:child_process";

export class StepFileError extends Error {}

// Reads a file that must be a plain file inside `dir`, from one open handle. Three looks must agree on the same file
// (by device and file number): the path's own entry (lstat, a link refused), the open handle, and the path resolved
// again after opening. A file with a second name (a hard link) is refused, since that name could be outside `dir`.
// The bytes come from the handle, so nothing can be swapped in between the checks and the read (6.0's RS1).
export async function readInsideFolder(file, dir) {
  const dirReal = await realpath(dir).catch(() => {
    throw new StepFileError("the step's folder can't be found.");
  });
  const inside = (p) => p.startsWith(dirReal + sep);
  const entry = await lstat(file, { bigint: true }).catch(() => {
    throw new StepFileError("the file can't be found.");
  });
  if (!entry.isFile()) throw new StepFileError("the file isn't a plain file (a link, a junction, a folder or a device).");
  if (entry.nlink !== 1n) throw new StepFileError("the file has more than one name (a hard link), so it may also live outside the step's folder.");
  const first = await realpath(file).catch(() => null);
  if (!first || !inside(first)) throw new StepFileError("the file isn't inside the folder the owner named for this step.");
  const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
  const fh = await open(file, flags).catch(() => {
    throw new StepFileError("the file changed while it was checked (it can't be opened as the same plain file).");
  });
  try {
    const held = await fh.stat({ bigint: true });
    const same = (a) => a.dev === held.dev && a.ino === held.ino;
    if (!held.isFile() || held.nlink !== 1n || !same(entry)) throw new StepFileError("the file changed while it was checked.");
    const again = await realpath(file).catch(() => null);
    const againStat = again ? await stat(again, { bigint: true }).catch(() => null) : null;
    if (!again || !inside(again) || !againStat || !same(againStat)) throw new StepFileError("the file changed while it was checked.");
    const bytes = await fh.readFile();
    const after = await fh.stat({ bigint: true });
    if (after.size !== BigInt(bytes.length) || after.mtimeNs !== held.mtimeNs) throw new StepFileError("the file changed while it was read.");
    return { bytes, name: basename(again) };
  } finally {
    await fh.close().catch(() => {});
  }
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

// Linux only: kill this user's processes whose environment still holds the key (a detached child the group kill
// missed). Reads /proc/<pid>/environ, which only the same user (or root) can read.
async function killKeyHolders(key, exceptPid) {
  if (process.platform !== "linux" || !key) return 0;
  let n = 0;
  const needle = Buffer.from(key);
  for (const name of await readdir("/proc").catch(() => [])) {
    if (!/^\d+$/.test(name) || Number(name) === process.pid || Number(name) === exceptPid) continue;
    const env = await readFile(`/proc/${name}/environ`).catch(() => null);
    if (env && env.includes(needle)) {
      try {
        process.kill(Number(name), "SIGKILL");
        n++;
      } catch {}
    }
  }
  return n;
}

export async function runContained({ program, args, env, cwd, timeoutMs, key, scratchDir = cwd, windows = process.platform === "win32" }) {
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
        await killKeyHolders(key, child.pid);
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
