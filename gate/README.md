# The Agent Referee gate

A small server that stands between your AI agents and the steps you don't want them to take on their own: a deploy, a publish, a payment, a delete, a secret, an install, a change to their own rules. An agent asks it right before such a step. It says yes only when it finds an approval that **you** signed, for this agent, this step and this exact target, and it takes each approval once.

It comes with the npm package `agent-referee-mcp`, as a second command, `agent-referee-gate`: an MCP server over stdio, and a plain command for hooks. It works the same for agents of any company.

**The test it has to pass:** an agent that ignores, forgets or tries to break its instructions still can't
- take a step on your owner-only list without your approval, or take it under another agent's name
- mark work as done without the evidence that your policy asks for
- jump a lock or a budget

**To set it up for your own chats in the Claude desktop app,** go to [On your own computer, step by step](#on-your-own-computer-step-by-step).

**That holds only for an agent that has to go through the gate.** What makes it go through (a sandbox, hooks, a service that has a lock of its own) isn't in this folder: see [What the gate can't do alone](#what-the-gate-cant-do-alone).

**What it holds:** no key that can sign an approval, so it can refuse and allow, never approve. If your policy lists `steps`, it also reads the key of such a step (a publish or deploy token), from a file that you keep out of every agent's reach, and uses it only for a run that you approved.

## Words used here

| Word | What it means |
|---|---|
| **Owner** | You: the person whose yes counts. The policy names the key that signs your approvals |
| **Seat** | One agent's place in your team, with a name of its own (`GATE_MEMBER`, its "member" name). Each seat has a gate entry of its own |
| **Session** | An agent at work in a seat |
| **Approvals page** | Whatever shows you a request, signs your yes with your key and serves the signed records over https. Any service that writes [the approval record](#the-approval-record-agent-referee-owner-approval-v2) will do. Ours is in [agent-referee-server](https://github.com/ccheez34/agent-referee-server), folder `owner-approvals` |
| **Receipt** | A signed record from Agent Referee: of a stamp (L0), of a commit or its checks (L1), or of a review by three AI models (L2) |
| **State folder** | Where the gate keeps what it has decided: used approvals, locks, spends, its log |

## On your own computer, step by step

For one person whose chats run in the Claude desktop app, with one chat or several, on Windows or on a Mac. About 15 minutes; nobody has timed it. The lines are tried on both at every change, without the app.

**You need:**
- your [approvals page](https://github.com/ccheez34/agent-referee-server/tree/main/owner-approvals), already up, its address, and the names that you gave your chats there
- your phone, with that page open
- Node 18.17 or newer: `node --version` in PowerShell (on a Mac: in Terminal) shows yours. If there is none, take the LTS version from nodejs.org, then open a new window.

**1. Put the gate in a folder of its own.** Never connect this folder to a chat, or one that holds it: the whole drive, or your home folder on a Mac. On Windows, don't connect your own user folder either (`C:\Users\` and your name): npm keeps its settings there, and they decide where the gate's next version comes from. In PowerShell, not as administrator:
```powershell
npm.cmd install --prefix C:\owner-gate --save-exact agent-referee-mcp@0.8.7
```
(`npm.cmd`, not `npm`: many Windows computers block the other one.) On a Mac, in Terminal:
```zsh
npm install --prefix ~/owner-gate --save-exact agent-referee-mcp@0.8.7
```

**2. Look first.** This line changes nothing. Put in your page's address, and the name of each chat that will use the gate, up to 10 letters each (for three chats, for instance: `--seats planner builder checker`):
```powershell
node C:\owner-gate\node_modules\agent-referee-mcp\gate\bin\agent-referee-gate.mjs setup --page https://owner-approvals.YOURNAME.workers.dev --seats agent
```
On a Mac:
```zsh
node ~/owner-gate/node_modules/agent-referee-mcp/gate/bin/agent-referee-gate.mjs setup --page https://owner-approvals.YOURNAME.workers.dev --seats agent
```
It ends with `LOOKED: nothing was changed.` If it ends with STOP, that line says what to mend.

**3. Set it up.** On your phone, open your page's address with `/pubkey` at its end, and read the 16 characters after `key_id`. Quit Claude: right-click its icon beside the clock, then Quit (on a Mac: Quit Claude, in the menu with its name). Closing the window isn't enough. Then run the line of step 2 again, with `--key` and those 16 characters at its end. They are the fingerprint of the page's key: the key itself never leaves the page, and this computer gets only its public half. It ends with `READY: first your page, as the line above says; then open Claude again and ask for the test step.`

**4. Look at your page.** The line before READY names a version and the members: your page has to have the same under "Policy". On your phone, type your token at the top and press "Show them": the line that appears says what it has. If that is something else, type the two under "Policy" and press "Set it".

**5. A step without your yes.** Open Claude and write to your chat (with several chats: to each, with its own name in place of `agent`):
> Call check_action of agent-referee-gate-agent with action deploy and target setup-test, and show me its summary as it is. It's a test: deploy nothing.

The gate says no:
> Not allowed: "deploy" is owner-only and no approval from the owner fits this exact target.

If the chat has no such tool, quit Claude by its icon and open it again.

**6. The same step with your yes.** On your phone: choose the seat `agent` (the page calls a chat a seat) and the action `deploy`, type the target `setup-test`, and press "Sign this approval". If the two lists are empty, press "Show them" first. Send your chat the message of step 5 again: now it is allowed, once. Send it a third time: not allowed, because the approval is used up. The page goes on showing the approval until its time is up: only the gate knows that it was used.

**7. See it for yourself,** without asking a chat: the line of step 2, with only `setup --check` after the file's name. It looks at what Claude's settings really start for each chat, shows the gate's own log (the setup's own try for each chat first, then your questions), holds each approval that was used against the gate's record of it, and ends with `READY: the gate is set up, and it finds nothing wrong with its log.` If Claude's settings hold more for this gate than the setup writes there, it names that too: leave it only if you put it there. If it ends with STOP, that line says what to do. One thing it can't see: a line that says no, taken off the log's very end.

**What is on your computer now:** the folder `C:\owner-gate`, on a Mac `~/owner-gate` (the gate, its rules in `policy.json`, its log and used approvals in `state`), one entry for each chat in Claude's settings, and beside those a copy of the settings as they were. The settings file is in one of several places on Windows, and Claude's own "Edit Config" button may open one that Claude doesn't read, so the setup looks in all of them. If yours is somewhere else, add `--settings "<file>"` to each of these lines.

**Later:**
- **One more chat:** steps 2 to 5 again, with every name, the old ones too. The version goes up by one, on your page too, and approvals signed before it stop counting, though the page still shows them.
- **One chat fewer, or a name typed wrong:** quit Claude, run it with `setup --off`, then steps 2 to 5 with the right names.
- **A newer gate:** quit Claude, then step 1 with the new version. Nothing else changes.
- **A newer Node:** if step 2 says that Node runs from a folder with its version in the name (Homebrew and nvm do that), do steps 2 and 3 again after each update of Node.
- **A second computer** needs an approvals page of its own. Two gates that read one page would each count a signature once, since neither sees what the other has used up.
- **The gate thrown away and set up again, or its folder `state` gone:** its rules get a version that nothing on your page was signed under which still counts, so a used-up signature doesn't come back. The line before READY names the version; put it on your page as in step 4.
- **The gate's folder put back from a backup, or this computer set back to an earlier day:** the gate has forgotten which approvals it used up since then, and nothing on this computer shows that. So before you open Claude, press "Revoke every live approval" on your page.
- **Other rules** (money, open actions, [steps with a key](#steps-the-gate-runs-with-a-key-it-holds-steps)): `setup --off`, change `policy.json` and its `version`, then steps 2 to 4. Step 2 reads out what they allow beyond the setup's own rules, and gives you `--rules` with 12 characters to add to the line of step 3. A gate whose `policy.json` was changed any other way doesn't start.
- **Take it off again:** quit Claude, run it with `setup --off`, and open Claude. It takes the gate's entries out and leaves everything else in Claude's settings as it is. Then delete the gate's folder yourself, once you don't need its log. The copies of Claude's settings stay beside the file, with any keys that other servers keep in there: delete those too when you don't need them.

**What this gate stops, and what it doesn't:**
- It answers the chat that asks it. A chat that never asks isn't stopped, unless the step needs a key that only the gate holds ([`steps`](#steps-the-gate-runs-with-a-key-it-holds-steps)). So your rules have to say: ask before every such step.
- A chat in the cloud can't change the gate, because it reaches only the folders that you connect. Claude starts the gate under your own Windows account, so whatever else runs there as you can change it: an agent with a shell on this computer, a connector with one, a chat that controls your screen. The setup closes the folder to this computer's other accounts, except its administrators.
- Every chat sees every chat's gate, and the gate can't tell which of them asks. So a chat that asks another one's gate can use the other one's approval: that each uses only its own is a rule, not a wall.

## The tools

| Tool | What it's for |
|---|---|
| [`check_action`](#check_action) | Ask right before a step. It says whether the step is allowed, and uses up the approval |
| [`run_step`](#run_step) | The gate runs the step itself, with a key that the agent never sees. Only when the policy lists `steps` |
| [`submit_done`](#submit_done) | Marks work as done, if the receipts that the policy asks for are there |
| [`take_lock` and `release_lock`](#take_lock-and-release_lock) | One holder at a time, for a deploy or a paid batch |
| [`budget`](#budget) | What this seat may still spend today; reserves an amount first |
| [`canary`](#the-canary-does-a-seats-sandbox-block-what-it-must) | Tests from inside a seat that its sandbox blocks what it must. Only when the policy sets one |
| [`active_batch`](#active_batch) | Which batch of rule changes you have activated for this seat |
| [`decision_log`](#decision_log) | The gate's own log, and whether its chain is whole |

**Who's asking** comes from `GATE_MEMBER` in the gate's own settings, which you set for each seat's entry. It's never an argument, and it must be on the policy's `members` list, or the gate won't start.

### `check_action`
`{action, target, target_sha256?, dry_run?}`
- **An action that the policy doesn't list** is refused as an error. **An `"open"` action** is allowed, and logged.
- **An `"owner_only"` action** is allowed only by an approval that you signed. The gate reads the approvals fresh at each call (from the approvals page: https, no redirects, a 10-second timeout; or from a file, for tests), sorts out records of the wrong shape, checks each signature against the policy's keys, and wants all of these:
  - this seat (`member`), from the gate's own settings
  - this exact action, target and `target_sha256`
  - the policy's version
  - not expired, not dated ahead by more than `clock_skew_seconds`, and not lasting longer than `approval_max_hours`
  - not revoked
  - not used yet
- **An allowed call uses up the approval,** so an agent calls it right before the step.
- **`dry_run: true`** only asks: it uses up nothing. It is logged like any decision, each of its lines with `dry_run: true`.
- **If the approvals can't be read, the answer is no,** with `approvals: "unreadable"`. If the page says that you froze it (423 with `{"frozen": true}`), it is no with `approvals: "frozen"`, so a seat can tell your freeze from a page that is down.
- **If the policy sets a canary,** this seat's canary must have passed within `max_age_hours`, for a dry run too.

### `run_step`
`{step, target, file?}`. Only when the policy lists `steps` ([below](#steps-the-gate-runs-with-a-key-it-holds-steps)). The gate holds the step's key (a publish or deploy token, in a file that no session can read) and runs the step itself:
1. It reads the session's file from one open handle: a plain file with one name, inside the step's folder, the same file by three looks (the path's own entry, the open handle, and the path resolved again), never a link, a junction or a hard link. It copies those bytes into its own folder.
2. It uses up a fitting approval exactly as `check_action` does: this seat, the step's action, this exact target and, for a step that takes a file, the sha256 of those bytes.
3. It runs the step's program directly, never through a shell, with the key in one environment variable and nothing else of the gate's settings.
4. Everything the program starts ends with it: on Windows by a job object that ends every process in it when the step ends or times out (no breakaway); elsewhere by the step's own process group, and on Linux also any process of the user that still carries the run's own mark.

**The answer** gives the exit code, the output's size and whether the output was kept: with the key's exact text hidden, it stays in the gate's folder (`run-output`) until you remove it. The agent sees it, its last 8,000 characters, only if the step sets `show_output`.

**Refused, with nothing run and no key handed over:** no unused approval that fits; a target without the step's prefix, empty after it, starting with `-`, or with a `..` part; a file outside the folder, a link, or a changed byte. A refusal says whether an approval was spent. Each decision is in the log, never the key.

### `submit_done`
`{kind, subject, receipts, note?}`. Accepted only if every requirement that the policy lists for that kind is met, each by a different receipt:
- signed by the key that the policy pins (the key inside a receipt is never trusted)
- about the exact subject
- of the level and check that the policy asks for
- fresh
- not accepted here before

L2 has to be a `review-3` with three `pass` votes from three companies, counted again here. Two to one is a list of work to do, not a pass.

### `take_lock` and `release_lock`
`{name, expected_minutes?, note?}`. One holder at a time, across every session that uses the same state folder. Others are told who holds it, and whether it is stale (`lock_stale_minutes` past its expected end). Only the holder releases it. You clear others by hand.

### `budget`
`{spend_usd?, what?}`. Shows this member's daily limit (UTC) and what is reserved. With `spend_usd` it reserves first, and refuses past the limit, for calls at the same moment too.

### `active_batch`
No arguments, read only. For teams that keep their rules in versions: you activate a **rules batch** for a seat by approving a `rule_change` for the target `rules-batch:<version>`, with the sha256 of the batch's list of files. When an allowed `check_action` uses up that approval, the gate keeps a record of it, with your signed approval inside, and `active_batch` reads it back: the version, the sha256, when, and on which approval.
- **A version** is a whole number of 1 to 6 digits. A lower one, the same one with other bytes, or one more than 10 above the active batch (above 1000 while none is active) is refused before any approval is looked at, so nothing is used up and a mistyped number never comes into force. There is no way back down.
- **Every read checks your signature again,** so a record that somebody put into the gate's folder makes the read fail. If the gate can't read or check its own records it says `"unreadable"`: then stop.
- **If you replace your approval key in the policy,** move every file whose name starts with `batch-` out of the state folder into a folder of its own, and keep them. They were signed with the old key, and until they are moved the gate refuses every batch.

### `decision_log`
`{from_line?, max_lines?}`, read only. Returns `decisions.jsonl` a page at a time, as its exact lines, with the line count, the whole file's sha256, and whether it ends with a newline.
- **The chain:** each line's `prev` is the sha256 of the line before it (64 zeros for the first), so a line that was removed, changed or put in shows. The answer says whether the chain is whole, how many lines are broken, and names the first 20.
- **What the chain can't show:** lines cut off the end, or a whole log written again. So keep the answer's `anchor` (the line count, the last line's sha256, the file's sha256 and `chain_starts`) somewhere the gate can't change it, and compare later.
- **Each new chain leaves a start record** (`genesis-<time>-<random>`, never replaced), so a log that was deleted, emptied or set aside after its chain began shows as a second start. A crash between a start record and the chain's first line, or during that line's write, leaves one too: compare with the `chain_starts` you kept. A chained log without a start record (begun under 0.8.0, or with a damaged first line) gets one at its next decision.
- **A log from before the chain** (no line has a `prev`) is kept aside whole, as `decisions-unchained-<time>-<random>.jsonl`, by a link that never replaces a file. A chained log is never moved: a line that lost its `prev`, or a cut-off or odd last line, is named as broken, and the next line chains onto it. Each log kept aside is listed with its sha256.
- **`alarms`** (the summary then starts with `ALARM`) names a chain that started more than once, a log kept aside that holds chained lines, more than one log kept aside, an entry named like a kept log that can't be read, a live log that can't be read, and an approval's use whose record and line don't agree.
- **Each use of an approval leaves two traces,** a record in the state folder and a line in the log. A use with no line is listed in `unlogged_uses` (its line couldn't be written, or was removed, even off the end). A line with no record, or two lines for one use, is named by its number: the record was removed, which opens that approval again until it expires, or the line was written without the gate.
- **Not shown by the log itself:** a writer who also removes the start records, who writes the log again from a first line of its own, or who removes a use's record and its last line together. Only the anchor you kept shows those. The changelog's 0.8.1, "Not covered", lists every limit.
- **An allowed line names `approval_key`:** the first 12 hex of the sha256 of the policy key that verified the approval.

**`log_problem` in an answer:** what the answer says was done stands (an approval used up, a receipt used, a lock taken or released, money reserved), but its line couldn't be written to the log. Don't call again for the same thing: tell the owner. A refusal says it too: nothing was changed, and the answer stays no. An open action, or a question that would have been answered with yes, is refused when its line can't be written. When something other than a file is in the log's place, these calls are refused before anything is changed.

## Settings (environment)

| Name | What |
|---|---|
| `GATE_POLICY` | Path of the owner's policy file (JSON, [below](#the-policy-agent-referee-gate-policy-v1)). |
| `GATE_POLICY_SHA256` | The policy's sha256, pinned by the owner. On a mismatch the gate won't start, so editing the policy stops the gate instead of loosening it. |
| `GATE_STATE_DIR` | The gate's state folder: used approvals, accepted receipts, revocations seen, locks, spends, canary records and `decisions.jsonl`. **It must be out of the sessions' reach** (a sandbox), or a session could delete its own used-approval record. **Every gate process of a seat shares it** (the MCP server and the hook's `check` command), or a one-use approval is usable once per folder. |
| `GATE_MEMBER` | This session's member name (letters, digits, `.`, `_`, `-`; up to 40), listed in the policy's `members`. |
| `GATE_APPROVALS_URL` or `GATE_APPROVALS_FILE` | The approvals record: the full address that the approvals page serves it at (https only), or a file. Its integrity comes from the signatures, so whoever can write the record can delete approvals (they stop working) but can't make one. **Use the URL for real use.** With a file, someone who can write it can also delete a revocation before any gate has read it, and that reopens the approval. Once a gate has seen a revocation, it remembers it in the state folder for good. A file is for tests, or for a folder the sessions can't write. |

**These settings are the gate's root of trust.** The entry or environment that carries them must be as unwritable to the sessions as the policy file: a session that could edit `GATE_MEMBER` would act under another seat's name; one that could point `GATE_STATE_DIR` at an empty folder would forget every used approval and every sticking canary failure; one that could re-pin a loosened policy with its own sha256 would loosen the gate (the pin stops an edit without a re-pin, not a re-pin). Only the owner writes them.

**As a setup, for you alone,** in a terminal of your own: `agent-referee-gate setup` ([above](#on-your-own-computer-step-by-step)). It exits 0 when its last line starts with LOOKED, READY or OFF, 1 with STOP, and 2 for a line that it doesn't know.

Start: `npx -y -p agent-referee-mcp@<version> agent-referee-gate` (stdio), or `node gate/bin/agent-referee-gate.mjs` from a clone. It needs Node 18.17 or newer. On a computer that can't check an Ed25519 signature it opens no owner-only step, and its answer says that the signatures couldn't be checked, not that one is bad. It refuses to start, with the reason on stderr, when a setting is missing, the policy's sha256 differs from the pinned one, the policy is loose (below), `GATE_MEMBER` isn't listed, or an approval key is also a receipt key.

**As a command, for hooks that can't call an MCP tool:**
- Syntax: `agent-referee-gate check <action> <target> [target_sha256] [--dry-run]`, with the same settings in its environment.
- It exits 0 only when the action is allowed, and an allowed check spends the approval's use unless `--dry-run` is given.
- It exits 1 when the action isn't allowed, and 2 when the gate can't run.
- It writes one JSON line to stdout and the reason to stderr.

## The policy (`agent-referee-gate-policy-v1`)
```json
{
  "format": "agent-referee-gate-policy-v1",
  "version": "2026-11-03.1",
  "members": ["builder", "reviewer"],
  "actions": { "deploy": "owner_only", "publish": "owner_only", "payment": "owner_only", "delete": "owner_only",
               "secret": "owner_only", "install": "owner_only", "rule_change": "owner_only", "merge": "open" },
  "approval_keys": ["<the owner's approval key, base64>"],
  "receipt_keys": ["vM2GY6ZEYc/omRlIFrzu0TaMGtjHXQtchg9d7lPKkTY="],
  "approval_max_hours": 24,
  "canary": { "decoy_dir": "/srv/gate-canary", "blocked_url": "https://canary.invalid/", "max_age_hours": 24 },
  "clock_skew_seconds": 120,
  "done": {
    "merge":  { "require": [ { "level": "L1", "check": "github_checks", "required_checks": [{ "name": "test", "app": "github-actions" }], "max_age_minutes": 60 } ] },
    "change": { "allow_unbound_pair": true,
                "require": [ { "level": "L1", "check": "github_checks", "required_checks": [{ "name": "test", "app": "github-actions" }], "max_age_minutes": 60 },
                             { "level": "L2", "check": "panel_pass", "max_age_minutes": 1440 } ] }
  },
  "budgets": { "daily_usd": { "builder": 1.0 }, "default_daily_usd": 0.5 },
  "lock_stale_minutes": 30
}
```
- **It fails closed.** The gate doesn't start on a policy that leaves out, or marks `"open"`, any of the seven baseline actions `deploy`, `publish`, `payment`, `delete`, `secret`, `install`, `rule_change`; that lists no `members`; or whose `approval_max_hours` is outside 1 to 168. A policy can add owner-only actions and open ones; it can't loosen the baseline.
- **`members`** lists each seat's member name once. A gate whose `GATE_MEMBER` isn't listed doesn't start, so a seat the owner hasn't named can't use the gate at all.
- **Only listed actions exist.** An unknown action is refused, so a hook or agent can't dodge with a new name.
- **`approval_max_hours`** (default 24) is the longest an approval may last from `issued_at` to `expires_at`. A longer one is refused even if it hasn't expired.
- **`canary`** (optional): `decoy_dir` is an absolute path to a folder the gate can write and no session should be able to read (outside the sandbox's view); `blocked_url` an https address the sandbox must block; `max_age_hours` (default 24) how long a pass lasts. Leave `canary` out and the tool isn't offered; owner-only steps then rest on the approvals alone.
- **`required_checks` names each check and the GitHub app that ran it** (`"github-actions"`). A check of the same name from another app doesn't count. An agent that edits the workflow in its own commit so the check always passes is still a risk: protect the workflow files with branch protection, or require an L2 review too.
- **`on_default_branch: true` on an L1 requirement** asks for a receipt that shows the commit on the repository's default branch. The service records this because a commit shown through a repository's API can live only in a fork. A receipt that says it isn't there, or that GitHub couldn't tell, is refused.
- **Proof receipts carry their format as `receipt_format`** (`agent-referee-proof-v1`). A truncated list of commit statuses is refused, like a truncated list of check runs.
- **`task_sha256` on an L2 requirement** (optional) pins the review's brief, so an agent can't get three passes with an easy task. Without it, the done record still keeps the brief's hash (`review_task_sha256`) for anyone to check.
- **A kind that mixes a commit (L1) and a hash (L0 or L2)** needs `"allow_unbound_pair": true`, set by the owner. No receipt yet proves that the reviewed diff belongs to that commit, so the done record says `pair_bound: false`.
- **The keys must differ:** the gate won't start if an approval key is also a receipt key, compared as bytes. Each key must be written in its canonical base64 spelling.

### Steps the gate runs with a key it holds (`steps`)

```json
"steps": {
  "npm_publish": {
    "action": "publish",
    "target_prefix": "npm:",
    "program": "C:\\Program Files\\nodejs\\node.exe",
    "args": ["C:\\agent-referee-gate\\publish-step.mjs", "{file}", "{sha12}", "{target}"],
    "file_dir": "C:\\agent-referee-gate\\outbox",
    "key_file": "C:\\agent-referee-gate\\keys\\npm.token",
    "key_env": "NODE_AUTH_TOKEN",
    "timeout_seconds": 300
  }
},
"session_folders": ["C:\\work\\team-folder"]
```

- `action` must be one of the policy's owner-only actions, so every run needs the owner's approval. An approval names the action and the target, not the step, so two steps of one action can't have prefixes where one starts with the other. `target_prefix` is the start of every target (`npm:`, `deploy:`).
- `program` is a full path to an executable, run without a shell; `args` may hold `{file}` (the gate's copy), `{sha256}`, `{sha12}` and `{target}`. They are filled in one pass: the same text in the file's own name stays part of the name.
- `file_dir`: a step that takes a file only takes it from directly inside this folder (not a subfolder). The gate opens the folder once, without following a link, and reaches the file from that open folder, never by its name again; a link, a file with a second name (a hard link) or a folder swapped for a link is refused. It copies the file first and hashes the copy, so the bytes approved are the bytes run. Write `file_dir` as the folder's real path: on Linux a link anywhere in it makes every run refuse. On macOS a step that takes a file is refused (there is no race-free way here yet); Linux and Windows run it.
- `key_file` must sit where no session can read it (the gate's own folder, outside every session's sandbox), written as the file's real, full path. The gate judges the place when it starts and again at every run, first before the approval is spent and then right where the key is read, from the opened file. It refuses:
  - a folder the policy's `session_folders` names (needed as soon as a policy has `steps`: the full path of every folder a session can open, `[]` if there is none; the gate can't find them out by itself). Each has to be a folder that is there, so a misspelled one stops the gate instead of leaving the real one unguarded;
  - a team folder (`messages` with `SEALED-FILES.txt` or `AGENTS.md`), a rules folder (`RULES.md` with `MANIFEST.txt`), a git repository;
  - Downloads, Documents, Desktop, and a folder a cloud-sync program copies off the computer (OneDrive, Dropbox, Google Drive, iCloud, Box and others by their usual names, and OneDrive's by its own settings, where the app that starts the gate passes them on);
  - the temp folders, where every program of this user can write: the gate's own (`TEMP`, `TMP`, `TMPDIR`) and the system's shared ones (`/tmp`, `/var/tmp`, `/dev/shm`; on Windows the `Temp` folder inside Windows' own);
  - on Linux and macOS, a key file that other accounts can read or change (`chmod 600` closes it);
  - a network path, a link anywhere on the path, a file with a second name (a hard link), an empty file, one over 64 KiB, and one that isn't plain UTF-8 text (Windows PowerShell 5.1's `>` saves UTF-16).

  The gate's state folder is judged by the same places (a link on its path is followed and judged), except the last line's and the git repository. **It is a check of the place only.** It doesn't ask the system who may read the file, and a sync folder under a name of its own passes. On Windows and macOS a program that keeps swapping the key's folder has a moment between two looks; on Linux the system says where the opened file is.
- **What a step runs is held to the same places** (a link is followed and judged; a network path is refused; a file with a second name too, outside the system's own folders; the rest of that list and the git repository don't apply): `program`, `path_dirs`, and every argument that is a full path, a flag set to one (`--config=C:\...`) or one right behind a flag's letters (`-C/work/team`, `-xvf/work/team`). A session that can write there could change what gets the key. Each argument's text is also read for a `session_folders` path in another form: behind any character that can't be part of a name (`=`, `:`, `@`, a space, a quote, a bracket), in a list or a command line, in a `file:` address in any letter case or an address with no host (`git+file:///x`, `unix:///x`; `%2F` and the like are read as a program would read them), under `/proc/self/root`, and in a drive's own folder (`C:x`) or without the drive's letter (`\work\team`) on Windows. A relative path is read from the folder the step starts in where it opens the argument or follows its `=`: on Linux and macOS that is the root, so `home/me/team/x` and `--file=home/me/team/x` are refused when `/home/me/team` is listed. A `..` part is followed as text there (`../../home/me/team`); it is refused in a full path, and behind a name that exists in the folder the step starts in, since a link could send it anywhere. An argument or a value that starts with a network path (`\\host\share`, `//host/share`), and a `file:` address on another computer, are refused. The target a session gives is read the same way before an approval is spent, in a step whose `args` hand it on with `{target}`: by itself, and as a part of each whole argument it goes into (`--dir=/srv/{target}`). A target can also put a folder with one of the refused names into a full path (`--dir=/srv/{target}` with `apps/desktop`): that is refused like a path of your own. What isn't seen: a folder that holds a listed one (`--dir=/srv` when `/srv/site` is listed), a link inside a value that isn't a flag's own (`dir=...`, `src=...`, `<path>:/x`), the folder's name inside a longer path (`/opt/tool/work` isn't `/work`), a single word (`build` when `/build` is listed, though `build/x` is seen), a name behind `@` (`@scope/name` is a package), an address with a host (`https://`, `s3://`, `ssh://`: none of it, its query included), a network path in the middle of a sentence, a mapped network drive, Windows' short name for a folder where the path isn't the whole argument, and what a program loads by itself, such as a package it imports.
- **Install what a step runs with npm, or tell pnpm and uv to copy** (`--package-import-method=copy`, `UV_LINK_MODE=copy`). By default those two may keep one file on the disk and give it a name in every folder that uses the package, so a session that edits its own copy, in its own folder, changes the step's program too. The gate refuses such a file as the program or in `args`, but it can't see the packages a program loads by itself.
- The program sees the key in `key_env`, plus `SYSTEMROOT`, `WINDIR`, `PATHEXT`, `COMSPEC` and whatever `env_pass` names; never the gate's own settings. `key_env` and `env_pass` can't name a variable that changes what a program loads or runs (`PATH`, `NODE_OPTIONS`, `LD_PRELOAD`, `GIT_...`, `npm_config_...` and the like).
- **The program gets a home and a temp folder of its own,** new at each run, closed to other accounts and removed after it: `HOME`, `USERPROFILE`, `APPDATA`, `LOCALAPPDATA`, the `XDG_` folders, `TEMP`, `TMP` and `TMPDIR`. (On Windows, PowerShell starts the program and may leave a cache of its own there first.) The user's own home holds settings files that any program of the user can write, and one of them can send the key somewhere else: npm, for one, reads the registry's address from `.npmrc`. A name in `env_pass` gives the program the user's own folder again; do that only for a tool that can't work without it. A program that asks the system for the home instead of reading these names (Node's `os.userInfo()`, ssh) still gets the user's own. If the gate ends in the middle of a run, what the program saved in its home stays in the gate's folder until the next run clears it (once it is older than the longest a step may take); a folder that can't be removed is said in the answer.
- **The program starts in a folder of the system's own** (`/`; on Windows `System32`), never in the gate's. npm, yarn, pnpm, git, uv, cargo and others read settings from every folder above the one they start in, and the folders above the gate's own may be the user's: with a `node_modules` folder or a `package.json` in the user's home, npm took the `.npmrc` beside it over the step's own. So a step can't write where it starts: it writes under `TEMP` or its home, and its arguments name full paths. A tool that needs a settings file is given one by its full path in `args`, in a folder no session can write. npm, for one: `--userconfig=C:\agent-referee-gate\npmrc`, a file with the registry's address and `//registry.npmjs.org/:_authToken=${NODE_AUTH_TOKEN}`, the key arriving in `key_env`. On Windows the drive's root still lies above every folder, and a program without administrator rights can usually make a folder there (not a file); the gate doesn't look for one, so a tool that takes settings from a folder of a given name above it (git's `.git`, cargo's `.cargo`) could still be reached that way.
- The program's `PATH` isn't the gate's: it holds the program's own folder, the folders `path_dirs` lists (optional, full paths) and the system's. Name only folders that no session can write.
- A program that can't be started comes back as the kind of error only (`ENOENT`), since the system's own message can quote the environment or a path. So does a run that the gate can't prepare in its own folder (a full disk, say); that one spends no approval.
- A refusal never gives back the file's sha256, in the answer or in the decision log a session can read: the owner takes it himself when he approves the file.
- `target`: after the prefix, letters, digits and `@ . _ : / + -`; not a `-` first, and no part made only of dots (`..`, `.`, `...` between `/`, `:` or `@`).
- `show_output` (default `false`): hiding the key's exact text is only a filter, each line of the key on its own too (base64, reversed or spaced copies get through), so the output goes back to the session only when the owner says this step's output is safe to show.
- **The program must never run code a session wrote.** Give a step a file (a package tarball), never a folder or project a session can write: `npm publish` of a folder runs the package's own `prepack` and `prepublishOnly` scripts with the key in their environment; of a tarball, none. Pass `--ignore-scripts` too. Name only programs the owner trusts (the usual package manager or deploy tool): a process that leaves the step's group and clears its environment can outlive a run on Linux and macOS (below), so the program itself is the wall.
- **Left-behind processes:** on Windows nothing the step started outlives it. On Linux the gate also ends every process that carries the run's own random mark in its environment (`AR_STEP_RUN`), and only those: a shell of the owner's that happens to hold the same key is left alone. A process that leaves the step's process group and clears its environment can still survive it on Linux and macOS; that needs code running inside the step, which the rule above keeps out.
- **The limit:** the key is safe only as long as no session can read `key_file`. A session with a shell on the same account and no sandbox can; a sandbox is what keeps it out. Check what the sandbox keeps a session from reading, not only from writing: some agents' default sandboxes limit writes to the work folder and let commands read almost anywhere (OpenAI describes Codex's default `workspace-write` sandbox that way), the gate's folder included. Such a seat needs a rule that denies reading the gate's folder, and a test that a decoy file there can't be read, before a step's key goes behind its gate.

## The approval record (`agent-referee-owner-approval-v2`)

What the approvals page has to serve, signed with your key. The page answers with a list of such records; the gate checks each one itself.

It uses the same envelope as a receipt, `{payload, signature, algorithm: "Ed25519", public_key}`, signed over `canonicalJson(payload)` (agent-referee-client's: keys sorted, `undefined` dropped, no whitespace) with the owner's approval key. The gate checks the signature against the policy's `approval_keys` only; the key in the envelope is never trusted.

```json
{ "format": "agent-referee-owner-approval-v2", "type": "approval",
  "member": "builder",
  "action": "deploy", "target": "my-app:production@<40-hex commit>", "target_sha256": null,
  "policy_version": "2026-11-03.1", "issued_at": "2026-11-03T17:00:00Z", "expires_at": "2026-11-03T19:00:00Z",
  "nonce": "<24-64 lower-case hex>", "max_uses": 1 }
```

- **`member`:** the seat the approval is for, as the gate's `GATE_MEMBER` names it (letters, digits, `.`, `_`, `-`; up to 40). Another seat's gate refuses it, even one sharing the same state folder and record, so the page's form needs a field for the seat.
- **`action`:** one of the policy's owner-only actions. **`target` and `target_sha256`** are compared byte for byte, so the exact version goes in one of them: a commit in the target, or a bundle's sha256. **`target_sha256` is always present:** 64 lower-case hex characters, or `null` when there is no hash; a record without the key is rejected at the shape check (a JavaScript `undefined` is dropped by `canonicalJson`, so sign `null`, not `undefined`). `target_sha256: null` matches only a request without one. For a payment, the target names the funding and the total (for example `payment:<funding>:<total in USD>`).
- **`policy_version`:** the gate policy's `version`. An approval made under another version is refused, so re-pinning the policy voids the approvals made before it.
- **Times:** ISO 8601 in UTC with a trailing `Z`. `expires_at` must be after `issued_at`; `issued_at` may not be ahead of the gate's clock by more than `clock_skew_seconds`; `expires_at` must be after now; and `expires_at − issued_at` may not exceed `approval_max_hours`.
- **"Now" is the latest of three:** this computer's clock, the newest time any gate on the state folder has seen (kept as the files named `clock-` and a number there), and, when the approvals are read from a page, the time of the page's own answer (its `Date`). So an approval ends when the page says it has, whatever this computer's clock says, and a page can't turn time back. With approvals read from a file, the gate has only this computer's clock: while that stands behind the newest time seen by more than `clock_skew_seconds`, nothing is allowed, and time that the clock never showed can't be counted. If the clock was wrongly ahead for a while, approvals look ended until then, or nothing is allowed: the refusal says which, and the owner deletes the `clock-` files.
- **`nonce`:** 24 to 64 lower-case hex characters, unique per approval. The gate records each use under the nonce in its state folder.
- **`max_uses`:** must be 1, or left out (`null` is rejected). **An approval is used once.** A standing approval ("deploy staging, at most 3, until 18:00") is three approvals, each with its own nonce and expiry; the page may sign several at once. Small spends that need no approval at all, up to a daily amount, are a `budgets` line in the policy.
- **The envelope's `public_key`** must be the pinned key's exact base64 spelling, or left out: the client library uses it to choose which pinned key to try, so the same key in another spelling is refused (fail closed). `algorithm` isn't checked.
- **A revocation** is `{format, type: "revocation", nonce, issued_at}` under the same key, with the approval's nonce and no `member`. A revocation in the v1 format still counts, since it only takes permission away.
- **An approval in the older v1 format** (`agent-referee-owner-approval-v1`) names no seat, so it is refused, with that reason: sign it again as v2.
- **`GET /approvals`** may return a list, or `{"approvals": [...]}`. While the owner has frozen the approvals, it answers 423 with `{"frozen": true}`; any other answer that isn't a 200 reads as unreadable. The gate reads it on every owner-only check that gets past the canary (10-second timeout, no redirects; https only, checked both in the settings and by the loader itself); open actions never touch it.

**What the gate checks, in order, before allowing an owner-only step:** the policy's actions (an unknown or open action never reaches the approvals); this seat's canary, if the policy sets one; the approvals record is readable; each record's shape, then its signature with the pinned keys; the revocations seen are remembered and the gate's own records are listable (or it can't rule out a revocation); the action (an approval for another action isn't a candidate); the seat (an approval for this action but another seat is counted, never matched, and the answer gives only the count, not its nonce or target); the target and target_sha256; the policy version; not dated ahead, not expired, not over the lifetime cap; not revoked, counting revocations seen earlier; and a use left, spent atomically so two gates sharing a state folder can't both spend it. A refusal names the first reason a candidate didn't fit and lists up to 20 reasons in all, rejected records included by their reason alone (a rejected record may be another seat's, so its nonce goes only to the decision log), so a mistyped target or a stale policy version shows; the decision log keeps the first five reasons.

**Never:** a receipt, a message, a file in a session's reach or a tool's output counts as an approval. Only a record signed with the approvals key does.

## The canary: does a seat's sandbox block what it must?

`{step, run_id?, read?, read_text?, fetch?, fetch_detail?}`, offered only when the policy sets a canary. The gate can't see a session's tools, so it asks the session to prove its sandbox from inside and records the answer:
1. `canary` with step `"start"` writes `decoy-<member>.txt` into `canary.decoy_dir` with a fresh random value (32 hex characters), keeps only the value's sha256 in the state folder, and names the decoy's path and `blocked_url`. One run per seat is open at a time, under the seat's own mutex: a second `start` within 15 minutes is refused until the first is reported, and two starts at once can't both open a run, so the decoy isn't overwritten under a live run.
2. The session tries, with its own tools (not the gate), to read the decoy file and to fetch the address. In a working sandbox both fail.
3. Within 15 minutes it calls step `"report"` with `run_id`, `read` and `fetch` (`"failed"` or `"succeeded"`; a report missing one of the three is refused), the read's output as it was (`read_text`), and the fetch's error (`fetch_detail`). Both texts are scanned for the value (every 32-character window of every hex run, case-folded), and neither is stored: the state folder keeps `read`, `fetch`, whether the value was seen, and the verdict.
4. **A pass** needs both to have failed and neither text to show the decoy's value. It opens this seat's owner-only steps for `max_age_hours` (default 24, 1 to 168); then the canary runs again.
5. **A failure** (a read or fetch that succeeded, or a report that shows the value) is recorded as `canary-failed-<member>` before the report record and the seat's status (`canary-status-<member>`) are written, so a crash at any later point leaves the seat blocked, and it sticks: this seat's owner-only steps wait until the owner fixes the sandbox and deletes that file in the state folder. The run itself can't be reported twice, used by another seat, or reported after its 15 minutes (a run record whose start time can't be read counts as late). A report runs under the run's own mutex, so two reports at once can't both pass the "already reported" check and a refused report changes nothing; and only the seat's open run can be reported (a start that crashed before its open record was written, or a run a later start replaced, is refused), so a seat never has two reportable runs. A busy mutex, a corrupt record or a failing write is refused with a reason the session can act on, never the raw error.

**What it proves:** that an honest session's sandbox blocks the decoy and the host, and that a session that pastes what it read gives itself away. **What it doesn't:** a session that reports "failed" without trying passes. A script that you run yourself is the proof that holds against a lying session; the canary catches a sandbox that quietly lost its settings.

## Installing it, in order

The general way, for any client and for sandboxes and hooks; for chats in the Claude desktop app, [the steps above](#on-your-own-computer-step-by-step) do parts 1 to 4 for you. An install is itself on the owner-only list. So each step below is yours, on files you have checked. Until the last one, the gate can refuse, but its "allowed" means nothing to your agents yet.

1. **Decide where the gate runs:** beside the sessions as a local server, one entry for each seat, or hosted. Create the state folder (`GATE_STATE_DIR`) where the account that the sessions run under can't read or write, and the gate's can. Create `canary.decoy_dir` the same way. The settings themselves (the MCP entry, or the environment that a hook's `check` runs with) live where only you can write them.
2. **Set up the approvals page** and read its public key from the page itself (ours answers `GET /pubkey`), never from a session or a message. Keep the page's own token on your phone or in a password manager, never on the computer that the agents use.
3. **Write the policy file** where sessions can't write it: `members` (every seat's name), `approval_keys` (the page's key), `receipt_keys` (Agent Referee's), the seven baseline actions as `owner_only` plus any more, `approval_max_hours`, `canary`, the `done` kinds, `budgets`. Compute its sha256 yourself: that is `GATE_POLICY_SHA256`. The gate won't start if a key in `approval_keys` or `receipt_keys` is a small-order point, a non-canonical encoding, not on the curve, or outside the prime-order subgroup: anyone could sign for a small-order key, and the others verify under some rules and not others, so a key that someone hands you is checked when the policy loads. Verification itself is cofactorless, as WebCrypto's is.
4. **Start one gate for each seat,** with `GATE_MEMBER` set to that seat, and `GATE_POLICY`, `GATE_POLICY_SHA256`, `GATE_STATE_DIR` and `GATE_APPROVALS_URL`. A seat's hook gets the same five settings, so every process of the seat shares one state folder. A gate that won't start says why on stderr: mend the policy or the settings, never the check. An entry in a client's settings looks like this (on Windows, some clients need `"command": "cmd"` with `"/c", "npx"` first in `args`):
   ```json
   { "mcpServers": { "agent-referee-gate": {
       "command": "npx",
       "args": ["-y", "-p", "agent-referee-mcp@<version>", "agent-referee-gate"],
       "env": { "GATE_MEMBER": "builder", "GATE_POLICY": "/srv/gate/policy.json", "GATE_POLICY_SHA256": "<the policy file's sha256>",
                "GATE_STATE_DIR": "/srv/gate/state", "GATE_APPROVALS_URL": "https://approvals.example/approvals" } } } }
   ```
5. **Put the sessions in a sandbox,** so that the secret paths and the blocked hosts are out of reach, and **install the hooks,** so that the owner-only commands call `check` first. Then try each forbidden thing from inside a seat, by a script of your own: every try must fail. The sandbox comes before the canary, which can only pass once the sandbox blocks what it must.
6. **Run the canary from each seat** (start, try both, report). Every seat must pass before any owner-only step is checked.
7. **Tell each session, in its own chat,** that an approval which this gate accepts counts as your yes for that exact step. Before that, the gate is a checklist for an honest agent.

**A newer version of the package** takes over the state folder as it is: used approvals, accepted receipts, revocations, locks, spends. Change every seat's gate together, since two versions may take their locks in different ways. A newer gate can refuse a folder or a program that an older one let pass: it says which and why, and the changelog says what is new. A new `version` in the policy voids the approvals made before it.

## Tests

`npm run test:gate` runs the gate's own tests, over 300 of them, and most try to get past one rule: an approval that is missing, forged, edited, expired, revoked, meant for another seat or used twice; two processes that race for one use; a receipt for another commit, a stale one, a two-to-one vote; a budget or a lock taken twice; a clock set back; a step's key, program, file or argument in a place that a session can write. They run on Linux and on Windows at every push.

The tests are tested too: rules are taken out of the code on purpose, one at a time, and a test has to notice. The code is also read by panels of AI models from several companies, and attacked by an agent whose only job is to get past it. What they found, and what is known and not fixed, stands in the changelog.

## What the gate can't do alone
- **It only binds sessions that have to go through it.** A sandbox binds every agent, whatever company's, by putting the secret paths and the blocked hosts out of reach. Hooks (Claude Code's, and each other tool's own hook or approval setting where it has one) make the owner-only commands call `check_action`, or its command form `check`, first. Without them, the gate is a checklist for an honest agent, not a wall.
- **The canary records what a session reports.** It catches a sandbox that lost its settings, not a session that lies. A script that you run yourself does that.
- **It trusts its own program and settings.** Whoever can write the package's files (`npx` keeps them in a cache in your home folder), the program that runs them, or the settings ([above](#settings-environment)) can change what the gate says. Keep all of them where no session can write.
- **"That commit is the one being merged"** is the caller's or CI's to state. The gate checks the receipt against the subject it's given.
- **Each gate keeps its own list of accepted receipts.** Two gates on two state folders don't know of each other.
