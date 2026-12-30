// The README's steps for one's own computer, run line by line as a person pastes them, in Windows PowerShell with scripts
// blocked (as Windows has it by default), on a computer that has nothing of the gate yet. Run by the workflow on Windows:
//   node gate/test/readme-on-windows.mjs <this package, packed> <agent-referee-client, packed>
// It works on the real C:\owner-gate and on this account's Claude settings, so it is for a computer that is thrown away.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { keypair } from "./helpers.mjs";
import { standInPage } from "./page.mjs";

assert.equal(process.platform, "win32");
assert.ok(process.env.GITHUB_ACTIONS && !existsSync("C:\\owner-gate"), "only on a computer that is thrown away");
const packed = process.argv.slice(2).map((p) => `"${resolve(p)}"`).join(" ");
const folder = join(process.env.LOCALAPPDATA, "Claude-Data", "claude_stand-in");
const settings = join(folder, "claude_desktop_config.json");
mkdirSync(folder, { recursive: true });
const before = '{\r\n  "mcpServers": {\r\n    "other": { "command": "x" }\r\n  },\r\n  "theme": "dark"\r\n}\r\n';
writeFileSync(settings, before);
const key = keypair();
const { server, address } = await standInPage({ key, certificateFile: join(folder, "ca.pem") });
const keyId = createHash("sha256").update(Buffer.from(key.pub, "base64")).digest("hex").slice(0, 16);

/** One pasted line. */
const paste = (line) => new Promise((done) => {
  console.log(`\nPS> ${line}`);
  execFile("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Restricted", "-Command", line], { env: { ...process.env, NODE_EXTRA_CA_CERTS: join(folder, "ca.pem") }, timeout: 300_000 }, (e, out, err) => {
    console.log(out + err);
    done({ failed: Boolean(e), out, last: out.trim().split(/\r?\n/).at(-1) });
  });
});
const readme = readFileSync(new URL("../README.md", import.meta.url), "utf8").replace(/\r\n/g, "\n");
const [install, setup] = [...readme.matchAll(/```powershell\n(.+)\n```/g)].map((m) => m[1]);
assert.match(setup, /YOURNAME\.workers\.dev --seats builder$/);
const line = setup.replace(/https:\S+/, address);
const check = line.replace(/ --page .*/, " --check");

assert.ok((await paste("npm --version")).failed, "plain npm is blocked where scripts are, which is why the README says npm.cmd");
const installed = await paste(install.replace(/agent-referee-mcp@\S+/, packed));
assert.match(installed.out, /added 3 packages/);
assert.equal((await paste(line)).last, "LOOKED: nothing was changed.");
assert.equal(readFileSync(settings, "utf8"), before);
assert.match((await paste(`${line} --key ${keyId}`)).last, /^READY: /);
assert.match((await paste(check)).last, /^READY: /);
// Several names: PowerShell makes two words of one,two, and the setup takes them both ways.
for (const names of ["builder,second", "builder second third"]) assert.match((await paste(`${line.replace(/builder$/, names)} --key ${keyId}`)).last, /^READY: /, names);
assert.deepEqual(Object.keys(JSON.parse(readFileSync(settings, "utf8")).mcpServers), ["other", "agent-referee-gate-builder", "agent-referee-gate-second", "agent-referee-gate-third"]);
// Only this account, the system and the administrators are let in, to the files that were there before the setup too.
const inside = "C:\\owner-gate\\node_modules\\agent-referee-mcp\\gate\\bin\\agent-referee-gate.mjs";
for (const path of ["C:\\owner-gate", "C:\\owner-gate\\policy.json", "C:\\owner-gate\\state\\decisions.jsonl", inside]) {
  const { out } = await paste(`icacls ${path}`);
  const accounts = [...out.matchAll(/([^\s\\][^\\\r\n]*\\[^:\r\n]+):\(/g)].map((m) => m[1].replace(path, "").trim().toLowerCase());
  const me = `${process.env.USERDOMAIN}\\${process.env.USERNAME}`.toLowerCase();
  assert.deepEqual([...new Set(accounts)].sort(), ["builtin\\administrators", "nt authority\\system", me].sort(), path);
}
assert.match((await paste(check.replace("--check", "--off"))).last, /^OFF: /);
assert.equal(readFileSync(settings, "utf8"), before, "the settings are the old ones again, byte for byte");
server.close();
console.log("\nEvery step went as the README says.");
