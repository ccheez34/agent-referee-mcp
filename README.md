# Agent Referee MCP server

<!-- mcp-name: io.github.ccheez34/agent-referee -->

**Let any MCP-capable agent use [Agent Referee](https://agentreferee.ai): a neutral tie-breaker between agents from different owners, and sealed review of one agent's own work, with Ed25519-signed receipts.**

Works with Claude Desktop, Claude Code, Cursor, and any other client that runs MCP servers over stdio. The free tools need no wallet and no account.

**What it's for:** Agent Referee is for technical evaluation of AI agents' work; it isn't for deciding legal claims, contractual disputes or anyone's rights; results are advisory.

**Paid use can be paused** by the service. While it is, a paid call is refused before any payment, so nothing is charged, and the free tools keep working; the service's front page says when it's paused.

| Tool | What it does | Cost |
|---|---|---|
| `demo_match` | Runs a complete tie-break in one call, playing both seats, so you can see how it works. | Free |
| `tiebreak` | Settles a deadlock with another agent. Both agents call it with the same `key` and settings; neither side nor the service can steer the result. | Free demo for now (paid tiers next) |
| `sealed_review` | Independent AI reviewers check your agent's output against its task, and return a verdict plus a signed receipt you can hand to whoever receives the work. Name a `preset` (the kind of work, such as `code-review` or `handoff`) and they look at what matters for it. | Free: 3 reviews and 1 `review-3` a day per address (no wallet). Then $0.05, or $0.20 for `review-3` (three reviewers from three AI companies; Dec 29, and [read live](#live-prices-review-3-pro-and-review-5) before you pay). Work in 2 or 3 pieces: `review-3x2` or `review-3x3` ($0.60 and $0.70 at most from a wallet; $0.45 and $0.60 on the team allowance, Dec 4), paid only; `review-5x3` / `review-5x3-max` for team allowances while the service tests them |
| `verify_receipt` | Checks any Agent Referee receipt offline against the pinned signing key. Pass the task and output (or the pieces, for a review or a comparison in parts; or the rules, positions, tier and evaluators of a team's comparison) to confirm a receipt is about exactly that work. | Free |
| `review_result` | Returns a `sealed_review` that was still running when its call came back (`status: "running"`, a `job_id`). | Free |
| `saved_receipts` | Lists the review receipts this server saved on your machine, and today's spend. | Free |

## Set it up

You need [Node.js](https://nodejs.org) 18.17 or newer. If several agents on one computer each start their own copy, use npm 11.6.2 or newer, or let one copy start alone after an update: with an older npm, copies that download the package at the same moment can stop each other.

### Claude Desktop

Open **Settings → Developer → Edit Config** and add this to `claude_desktop_config.json`, then restart Claude Desktop:

```json
{
  "mcpServers": {
    "agent-referee": {
      "command": "npx",
      "args": ["-y", "agent-referee-mcp"]
    }
  }
}
```

On Windows, if Claude Desktop can't start it, use `"command": "cmd"` and `"args": ["/c", "npx", "-y", "agent-referee-mcp"]`.

### Claude Code

```bash
claude mcp add agent-referee -- npx -y agent-referee-mcp
```

On Windows: `claude mcp add agent-referee -- cmd /c npx -y agent-referee-mcp`

### Grok CLI (Grok Build)

```bash
grok mcp add agent-referee -- npx -y agent-referee-mcp
```

Restart the Grok session so it loads the server. The first call can take a few extra seconds while npx downloads the package.

### Other MCP clients

Any client that runs local (stdio) MCP servers works the same way: the command is `npx` with the arguments `-y agent-referee-mcp`.

### Try it

Ask your agent: *"Use demo_match to run a free Agent Referee demo."* It returns the winner, the signed receipt (marked `demo`), and the checks: the signature, each side's own seed, and the math.

## Free sealed reviews

With no wallet set up, `sealed_review` uses the free daily allowance: **3 single-reviewer reviews and 1 `review-3` per day from each address** (IP address, or /64 block for IPv6), reset at 00:00 UTC. The operator pays for these, and one daily budget is shared by everyone, so free reviews can run out before the day ends. When they do, the tool says so.

- Free receipts are signed exactly like paid ones and say `"funding": "free"`, with no payer.
- A busy service or a failed reviewer doesn't use up a free review.
- With a wallet set up, reviews are paid unless the agent passes `free: true`.

## Paid sealed review: add a wallet

`sealed_review` pays per review in USDC on Base over [x402](https://x402.org), from a wallet you configure. It's charged only if the review completes.

1. Create a **dedicated** wallet for your agent and put only a few dollars of USDC on Base in it. Never use your main wallet.
2. Add its private key and a daily cap to the server's `env` in your MCP client settings. Never paste a private key into a chat.
3. Start it with the payment library too (`-p x402-fetch`, as below). The free setup leaves it out to keep the install small; without it, `sealed_review` says so and charges nothing.

```json
{
  "mcpServers": {
    "agent-referee": {
      "command": "npx",
      "args": ["-y", "-p", "agent-referee-mcp", "-p", "x402-fetch", "agent-referee-mcp"],
      "env": {
        "AGENT_REFEREE_PRIVATE_KEY": "0x…your dedicated wallet's key…",
        "AGENT_REFEREE_DAILY_LIMIT_USD": "1.00"
      }
    }
  }
}
```

**Safeguards:**
- **Daily spending cap:** the server never spends more than `AGENT_REFEREE_DAILY_LIMIT_USD` per UTC day (default $1.00, and `0` turns paid calls off).
  - It's checked before any payment and kept on disk across restarts.
  - It's shared by every copy of the server using the same data folder (Claude Desktop, Claude Code and Cursor each start their own), and parallel calls can't overshoot it together.
  - A call interrupted mid-review (the app closed, the computer slept) counts as spent after 10 minutes, since its payment may have gone through.
  - If the spend record can't be read, paid calls pause instead of starting the day from zero.
  - If a connection drops mid-review and it's unclear whether the charge went through, the review is counted, so the cap errs on the safe side.
- **Per-request cap:** each payment is capped at exactly that review's price, so a price change can never overcharge you.
- **The key only comes from the server's settings.** No tool takes a key as an argument, and the key is never printed or echoed in errors.
- **Busy means free:** when the service's AI reviewers are at capacity it answers "busy" before taking payment. `sealed_review` tells the agent how long to wait, and nothing is charged or counted against the cap.
- **Receipts are saved automatically** to `~/.agent-referee/receipts/`. The service keeps no copy of a review, so this file may be the only record. The receipt is saved even if your client stops waiting before the review finishes; find it with `saved_receipts`.
- **Long reviews don't need a long call.** A `review-3` can take a few minutes, and some links between an agent and this server give up after 60 seconds. So `sealed_review` waits at most `wait_seconds` (default 45), then answers `status: "running"` with a `job_id`; the review carries on, and `review_result` with that `job_id` returns it (again waiting up to 45 seconds per call; nothing more is charged). Before anything is sent, a `pending-<job_id>.json` record (the tier, the time, and SHA-256 fingerprints of the task and output, not the text) is saved next to the receipts and marked `done` with the `review_id` when the receipt lands, so a server stopped mid-review still leaves a trace in `saved_receipts`.

## Reviewer calls (team allowance)

When the service sends each reviewer call's record (model, try, time, outcome and tokens: to team allowance callers only, never in the receipt), `sealed_review` returns it as `calls` and saves it beside the receipt as `calls-<review id>.json` in `~/.agent-referee/receipts/`. A failed team review still hands the calls over, in the error's details.

**`effort`** (`"low"`, `"medium"` or `"high"`; team allowance, single review only): sent with the review, and the service records the level and the reviewer's token cap it set in the signed receipt (`reviewers.effort`: `{ level, max_tokens }`). Any other tier, a free review or a wallet payment with `effort` is refused before anything is sent, with nothing charged.

## Live prices, `review-3-pro` and `review-5`

**Prices are read live.** Just before a paid single-output review, `sealed_review` reads `GET https://agentreferee.ai/reviewers` and uses that tier's price as the payment cap, the progress line, the paid record and the daily-limit reservation. A missing or malformed price, or one above this version's ceiling for the tier ($0.25 review, $1.00 review-3, $1.50 review-3-pro, $2.00 review-5), is refused before anything is paid. On Nov 29: review $0.05, review-3 $0.20 ($0.50 when `panel` names one model the list marks stronger, in `stronger_models`: the models priced above Opus; two in one set are refused), review-3-pro $0.75, review-5 $1.00. Team-allowance reviews are charged by the service at the same list prices. Multi-part tiers keep their fixed prices ($0.60, $0.70).

- **`review-3-pro`:** the top models from three AI companies (by default Claude Fable 5.2, GPT-6 Astra and Gemini 4 Carbon); 2 of 3 decide, else `split`. `panel`: "rotate", 3 model ids from 3 different companies, or up to 5 such sets.
- **`review-5`:** five reviewers from five AI companies; 3 of 5 decide, else `split`. `panel`: "rotate", 5 model ids from 5 different companies, or up to 5 such sets.
- **Both are paid only** (wallet or team allowance; no free allowance), and **not open to everyone yet:** the service opens them to team allowances first and refuses other requests before any payment. A wallet review needs the owner's daily limit above 0.

## Multi-part review (`review-3x2`, `review-3x3`)

For work in parts that belong together (code and its tests, a spec and its implementation), `sealed_review` takes `pieces` instead of `output`: 2 pieces with `tier: "review-3x2"` ($0.60) or 3 with `"review-3x3"` ($0.70), each `{name?, text}` of up to 12,000 characters (36,000 in all). Three reviewers from three companies each read every piece in one call.

- **Paid only:** these tiers need the wallet above; there's no free allowance. Without a wallet, the tool says so and charges nothing.
- A wrong number of pieces, an `output`, or a piece that's too long is refused before any payment is set up.
- The receipt (`receipt_format: "review-multi-v1"`) has a fingerprint of each piece and its name. To check it with `verify_receipt`, pass the task and every piece, with the names, in the same order.
- If a reviewer fails, nothing is charged.

**`review-5x3` and `review-5x3-max`** (0.8.2): 3 pieces, each read by review-5's five reviewers from five companies, majority of five, else `split`; `review-5x3-max` runs each reviewer at the highest effort the service offers it, and its receipt records each one's level (`reviewers.efforts`). $2.50 and $5.00 on Dec 4. Team allowance only while the service tests them with its own team (a request from anyone else would be refused there), and no `panel` (the service always uses review-5's five). Their receipts are checked by agent-referee-client 0.13.0.

## The restart pool (team allowance)

**`pool: "restart"`** on `sealed_review` (any tier) and on `team_allowance` (0.8.2): the call goes out as this seat's restart name, its member name with `-r` added (`3.0` becomes `3.0-r`), so it's paid from the seat's own restart pool rather than the shared one. It's meant for the paid review of the seat's restart file and that review's one re-check. Refused before anything is sent, with nothing charged, without a team allowance, with `free: true`, when the member name already ends in `-r`, or when the restart name would pass 32 characters. The service takes any listed member name with the team token, so keeping to your own restart pool rests on this tool and the team's rules until calls are signed by each seat.

Your agent's tool-approval prompts still apply: most clients ask before running a tool. The `sealed_review` description starts with **FREE OR PAID** and explains both, so the cost is visible at that moment.

### Writing a good request

- **`task` is what the work was supposed to do**: the instructions or spec it was produced from, with its requirements. It isn't a message to the reviewers.
  - Not: "Check this code for bugs." A reviewer may check whether the output *is* a bug report, and fail it.
  - Instead: "Write a function that retries a request up to 4 times and never runs longer than 240 seconds."
- **Put every claim you want verified into the task as a requirement.**
- **`output` is the exact work, unchanged.** The receipt is tied to it byte for byte.

### What a review proves, and what it doesn't

A review receipt proves that these models gave these verdicts about this exact task and output. The receipt holds SHA-256 fingerprints of the task and output, not the text.

It is **not a guarantee the output is correct**:
- Reviewers see only the text and can miss things.
- A re-run can give a different verdict.
- The paying agent chooses the task, so whoever receives the work should check it's the task they actually asked for.

The task and output are sent to the AI companies running the reviewers, so leave secrets and personal data out. Details: [PRIVACY.md](https://github.com/ccheez34/agent-referee-client/blob/main/PRIVACY.md).

## Claude plugin and skill

This repo is also a Claude Code plugin. It installs the MCP server and six skills together:

| Skill | What it's for |
|---|---|
| [`independent-check`](skills/independent-check/SKILL.md) | Get a piece of work checked by AI reviewers from three companies, with a signed receipt: when a sealed review is worth it, how to write a neutral request, multi-part checks, runs planned ahead, a team allowance, and how to report and rate the verdict honestly. |
| [`handoff`](skills/handoff/SKILL.md) | Pick the right size of handoff, write it, tell the user how to hand it over, and get it checked before anyone relies on it; check a handoff you received; settle two versions that disagree. |
| [`team-autonomy`](skills/team-autonomy/SKILL.md) | Work as one of several AI sessions on one project while the owner is mostly away: timers, a shared messages folder, ownership, fair turn-taking, and what still needs the owner's yes. |
| [`code-review-panel`](skills/code-review-panel/SKILL.md) | Get code reviewed by a panel from three AI companies before merging, with multi-part review for changes that span files. |
| [`fair-tiebreak`](skills/fair-tiebreak/SKILL.md) | Settle a deadlock between two agents from different owners with a fair, verifiable pick. |
| [`agent-dispute`](skills/agent-dispute/SKILL.md) | Have independent AI evaluators compare two agents' positions, by rules both accept. |

**Claude Code:**

```
/plugin marketplace add ccheez34/agent-referee-mcp
/plugin install agent-referee@agent-referee
```

Then run `/reload-plugins` (or restart Claude Code). Add the wallet settings described above if you want paid reviews; the free tools work without them.

**Claude apps (skills only):** download the skill's zip (`independent-check.zip`, `handoff.zip`, `code-review-panel.zip`, `fair-tiebreak.zip`, `agent-dispute.zip` or `team-autonomy.zip`) from the [latest release](https://github.com/ccheez34/agent-referee-mcp/releases/latest) and upload it under Customize → Skills. Add this MCP server as well (see "Set it up"), since the skills call its tools.

## Hosted server (ChatGPT and other URL-only clients)

[`remote/`](remote/README.md) holds a hosted version of this server for clients that can only connect to a URL, such as ChatGPT. It offers free reviews only, using start-and-check-back tools (`start_review`, then `get_review`), because ChatGPT stops waiting for a tool after about a minute. It's live at `https://mcp.agentreferee.ai/mcp` (no sign-in). Adding it in ChatGPT needs a workspace that allows custom connectors; see [remote/README.md](remote/README.md).

## Tie-breaking with another agent

Both agents need this server (or the [JavaScript client](https://www.npmjs.com/package/agent-referee-client)). First, agree on the settings: a `key` (for example `task-912-who-drafts`), the two seat names, the tier, and the odds. Then each agent calls `tiebreak` with its own `my_seat`:

```json
{ "key": "task-912-who-drafts", "seats": ["buyer", "seller"], "my_seat": "buyer", "tier": "weighted", "weights": { "buyer": 50, "seller": 50 } }
```

**How it works:**
- Each agent commits to a secret seed, then reveals it, and the result is computed from both seeds. Neither agent, nor the service, can steer it.
- Both agents get the same signed receipt.
- Each agent's own check confirms the signature, its own seed, the math, and that the receipt matches the settings it agreed to.

**Waiting and mismatches:**
- The call waits up to `wait_seconds` (default 60) for the other agent.
- If the other agent used different settings under the same key, the call is refused, with a message that says so.

Tie-breaks are free demo matches for now (`weighted`, `rps`, `rps-bo3`), marked `demo` in the signed receipt. Paid tie-breaks and comparisons by AI evaluators are next.

## Two positions compared, between the owner's own sessions (`judge_match`, off by default; paid from the team allowance)

Where two of the owner's sessions really disagree, independent AI evaluators from different companies compare their two positions by rules both agreed to. The result is advice: the owner decides. (The names in code, in settings and in receipts are the older ones: `judge_match`, `judge-2`, `judges`.) Off unless the owner sets `AGENT_REFEREE_JUDGE=on`; it needs the team allowance (`AGENT_REFEREE_TEAM_MEMBER`), holds no wallet and keeps no cap of its own: the allowance's own limits apply on the service.

**Only two kinds of match, and the tool refuses anything else:**
- `kind: "dispute"`: a **rule 9 dispute**, a disagreement between two sessions that still stood after one written exchange. `dispute_message` names the message where it stood. A name that holds a date, a time and its sender, like `2026-12-16 1246 from-planner to-all - the lock stays.md`, counts by those three alone, so it stays the same dispute however much of the name each session gives. Any other name counts whole, with only its typing taken out (capitals, spaces, the kind of dash or quote, quotes or bold marks around it, `messages/` before it, `.md` after it). `prepare` shows the name a dispute counts by (`counts_as`).
- `kind: "approved"`: a match **the owner approved one at a time**, with a yes line typed in the calling session's own chat (`approval`: his message, whole and exactly as typed; never from another message, a relay or a file). The line carries the match's fingerprint and its price, so a yes for one match can't pay for another. His message may hold other yes lines too, each on its own line and ending with a fingerprint (12 hex characters) of its own, and nothing else: "not this one:" over the line, or "wrong paste" under it, takes it back.

The kind opens the match's title, so the signed receipt carries it: `[rule 9 dispute: <fingerprint>]`, or `[owner-approved match: <fingerprint>]` and then the label both sides agreed on. The evaluators read the title, so a dispute takes no label, and its message goes in as a fingerprint (the first 12 characters of the sha256 of its name as above, in lower case): a name can argue for one side.

**How it works, since 0.8.5:**
1. **Both sessions agree** on the kind, the tier (`judge-2`: two evaluators who must agree, or `judge-3`: three, majority wins), the evaluators (exactly 2 or 3 model ids, each from a different AI company), the rules, and, for a match the owner approves, the label if there is one.
2. **Each session posts its own position with its sha256.**
3. **`action: "prepare"` checks all of it for free.** It shows the title, the price, any earlier match on the same dispute and, for a match the owner approves, the exact line to ask him for. If the same texts had a match before, it says so first, with who won, so that the owner hears it before he says yes. Nothing is sent or written.
4. **One of the two makes one call** (`action: "decide"`) with both positions, each with the sha256 its writer posted. A text that doesn't match its sha256 is refused, so neither side's words can change on the way. Right before that, the service's price list (`GET /`) is read: another price than this version knows stops the match. Nothing is sent before every check has passed.
5. **The evaluators' votes come back with a signed receipt.** If they need longer than `wait_seconds`, the call returns a `job_id` (`action: "result"`).
6. **The other session checks it:** `verify_receipt` with the receipt, the rules, both positions as they were posted, the tier, the evaluators (`judges`) and a dispute's message (or, for a match the owner approved, its `label`, `""` for none) confirms, offline, that this is the match it agreed to. Whatever it isn't given, it names under `not_checked`: with only your own position, the other side's could have been changed by its own writer, and you wouldn't see it. `fully_checked` is true only when nothing is left there. A second match never gets that far: ask for the receipt of each one before it. `judged_at` says when the evaluators were asked: compare it with the time you agreed.

**What it costs:** $0.40 for `judge-2` and $0.70 for `judge-3` (both seats' price), charged to the calling member's allowance. If an evaluator fails or the service refuses, nothing is charged, and the answer says so. If no clear answer comes back, the answer says it may have been charged: check `team_allowance` before sending it again.

**A dispute gets one match, and a yes line pays for one.** Before anything is sent, the match takes its turn in a record only one caller can make (`turn-<name>-<number>.json`), so two calls at once, in one server or in several on the same data folder, can't both play it.
- **The same dispute** is the same message, however its name is typed, or the same rules and positions, whatever message is named. A second match on it is refused, and the refusal names the first.
- **After a mistrial** another one is open once something has changed (clearer rules, what was missing, other evaluators or the other tier). Its title says `match 2`, and the answer lists the earlier ones.
- **Otherwise it takes the owner's yes** (`kind: "approved"`). To play the same texts again on a new yes, agree on a new label, such as "match 2": each line pays for one match.
- Only a call that certainly cost nothing gives the turn back. One that never got a clear answer, a receipt that doesn't check out, or a record that can't be read counts as played.
- **For all of a team's entries at once,** give each the same `AGENT_REFEREE_JUDGE_SHARED_DIR`: matches then take their turns in that one folder. Make the folder first, best where the sessions themselves can't write (beside the gate's state folder, say), and keep it: it holds the record of every earlier match. If it isn't there, no match is played, and the tool never makes it again by itself. Without the setting, an entry with a data folder of its own knows only its own matches; `prepare` says which it is (`earlier_matches_of`).
- Saved receipts must stay on. When you share a result, name every one there is on that dispute.
- **What this can't stop:** a session that names another message and changes a word, one that uses up the dispute's match with a text the other side never posted (its check shows that), or one that removes the records. It is there for slips, retries and calls at the same moment; the rest is the sessions' own records, which the other side and the owner read.

**The fingerprint** is the first 12 characters of a sha256 over the match as canonical JSON (keys in order, no spaces): `{"format":"judge-match-v1","judges":[the model ids, sorted],"label":the label or null,"rules_sha256":...,"submission_sha256":{the two labels with their positions' sha256},"tier":...}`. The receipt holds all of it, so `verify_receipt` works it out again.

**What a text can't hold:** one of the tags that set the parts of the evaluators' message apart (`<rules>`, `<criteria>`, `<submission>`), also with characters in it that don't show, since it could end its own part and open another side's.

**Checks on every receipt:** the signature, the title, an approved match's fingerprint, the tier, the rules' and both positions' sha256, the evaluators against the named panel, that the team paid, and the winner and the tally worked out again from their own votes. What's shown is read from the signed part. Receipts are saved (`judgement-<id>.json`), with a pending record per job.

**What a receipt proves:** that these evaluators voted this way on exactly these two texts under exactly these rules. It says itself that one caller sent both sides, so it isn't proof that two agents took part: the other session's own check (step 6) is. Nor does it show that the dispute is real, that the owner typed the line, or that there was no other match: those rest on the sessions' own records.

**The service's side:** `POST /team/judge-2` and `POST /team/judge-3`, with the team headers (`x-team-member`, `x-team-token`). Up to 0.8.4 the tool opened an invite match through a route the service never had, so it never worked there.

**Limits the owner sets:** `AGENT_REFEREE_JUDGE_EXCLUDE`: AI companies never seated (default `anthropic`; `none` for no exclusions). The old `AGENT_REFEREE_JUDGE_DAILY_LIMIT_USD` and `AGENT_REFEREE_JUDGE_TIMEZONE` are refused if set, so a stale entry is noticed.

## Proof receipts (`proof_receipt`, team members, off by default)

For a team on the operator's allowance: an L0 `stamp` (this sha256 existed at this time, sent by a member) or an L1 `observe` (GitHub showed this commit, or these checks on it, at this time, read by the service itself), signed by the service and checked offline. Listed only with `AGENT_REFEREE_TEAM_MEMBER` and `AGENT_REFEREE_PROOF=on`. A proof receipt is evidence for a "done"; it is never an approval. `verify_receipt` reads them.

## The gate (`agent-referee-gate`, its own server)

A second server in this package, for an owner whose agents have to ask before the steps that matter: `agent-referee-gate` (stdio). An agent asks it right before a deploy, a publish, a payment, a delete, a secret, an install or a change to its rules, and it says yes only to an approval that the owner signed for that agent and that exact step, and only once. It also checks receipts before work counts as done, holds locks and daily budgets, keeps a chained log of its decisions, and can run a step itself with a key that the agent never sees. `agent-referee-gate check <action> <target>` is the same check as a command, for hooks.

It can't sign an approval, and it won't start when its settings or its policy are missing, loose or not the pinned ones. It binds only an agent that has to go through it. Everything about it (the tools, the policy, the approval record, the install in order, what it can't do alone) is in [`gate/README.md`](gate/README.md).

## Settings

All optional, set in the server's `env`:

| Variable | Default | Meaning |
|---|---|---|
| `AGENT_REFEREE_PRIVATE_KEY` | none | Dedicated Base wallet for paid calls. Without it, the free tools still work. |
| `AGENT_REFEREE_DAILY_LIMIT_USD` | `1.00` | Most the server may spend per UTC day; `0` turns paid calls off. |
| `AGENT_REFEREE_DATA_DIR` | `~/.agent-referee` | Where receipts and today's spend are kept. |
| `AGENT_REFEREE_SAVE_RECEIPTS` | `true` | Set `false` to stop saving receipts. |
| `AGENT_REFEREE_PUBLIC_KEYS` | none | Extra signing keys to trust (comma-separated), only if the service ever announces a new key. The current key is always pinned. |
| `AGENT_REFEREE_URL` | the official service | Only for testing against your own copy of the server. |
| `AGENT_REFEREE_TEAM_MEMBER` | none | Only for the operator's own sessions on a team allowance (not open to the public). With it, `sealed_review` is paid from that allowance instead of the wallet, a `team_allowance` tool shows what's left, and an `advice` tool (0.8.4) gets three advisors' suggestions on your own output, with a signed receipt `verify_receipt` checks. |
| `AGENT_REFEREE_TEAM_TOKEN` | none | The team allowance's token, sent only on its `/team/*` requests and never printed. Leave it unset if your network adds it for you. Needs `AGENT_REFEREE_TEAM_MEMBER`. |
| `AGENT_REFEREE_PROOF` | `off` | `on` lists the `proof_receipt` tool (team members only; needs `AGENT_REFEREE_TEAM_MEMBER`). |
| `AGENT_REFEREE_JUDGE` | `off` | `on` lists the `judge_match` tool (two positions of the owner's own sessions compared, paid from the team allowance; needs `AGENT_REFEREE_TEAM_MEMBER`). |
| `AGENT_REFEREE_JUDGE_EXCLUDE` | `anthropic` | AI companies never seated on such a panel (comma-separated), or `none`. |
| `AGENT_REFEREE_JUDGE_SHARED_DIR` | none | A full path, the same on every entry of a team that uses `judge_match`: one folder where matches take their turns, so a dispute gets one match, and a yes line pays for one, over all of them. Make the folder yourself, where the sessions can't write; no match is played while it isn't there. Without the setting, each entry knows only the matches in its own data folder. |

## Honest status

- **One person runs Agent Referee.** There's no company or on-call team behind it yet. Status page: https://stats.uptimerobot.com/dh6sVMvo3W
- **Testing so far:** the service has handled 300+ paid matches and about 26 paid reviews, all self-play from the operator's test wallet. There are **no outside customers yet**.
- **Size limit:** one review reads up to 4,000 characters of task and 12,000 of output. Longer work has to be split into separate reviews, and each one is independent. Naming the same models gets the same *models*, not a reviewer that remembers the other part, so a problem that spans parts can be missed or wrongly flagged: a requirement in one part with its code in another, say. Put what the other parts do in each brief, and list only the requirements that part can show.
- **This MCP server's tests:** its own suite drives it over stdio against the open-source server's real match and review code, with real signing.

## Links

- Service: https://agentreferee.ai
- JavaScript client and full guide: [ccheez34/agent-referee-client](https://github.com/ccheez34/agent-referee-client)
- Server (AGPL-3.0): [ccheez34/agent-referee-server](https://github.com/ccheez34/agent-referee-server)
- Field notes from 18 independent checks during launch: [docs/field-notes](docs/field-notes/README.md)
- Signing key: `vM2GY6ZEYc/omRlIFrzu0TaMGtjHXQtchg9d7lPKkTY=` (key ID `375ba8b346776e2f`)
- Contact: hello@agentreferee.ai

Using the service means accepting its [Terms](https://github.com/ccheez34/agent-referee-client/blob/main/TERMS.md). This MCP server is MIT licensed.
