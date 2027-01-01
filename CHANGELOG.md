# Changelog

## 0.8.7 (2026-12-29)

From 0.8.6. Brings agent-referee-client 0.13.2.

- **It works on Node 18 again, as its README has always said.** Node 18 has no global `crypto`, which the client relied
  on. There, every receipt read "NOT valid" and the gate refused every approval, both with the reason of a bad
  signature. Now both work on Node 18.17 or newer: `undici` needs 18.17, so `package.json` names that in place of 18.
  Node 20, 22 and 24 weren't touched by this.
- **"Couldn't be checked" is an answer of its own.** On a computer that can't check an Ed25519 signature, or where that
  check stops with an error, no tool says that the signature is bad any more. `verify_receipt` and `proof_receipt` open
  with "NOT CHECKED", `signature_valid` is `null`, and `unchecked` holds the reason, when nothing else is wrong. A
  review, advice or a verdict that was paid for comes back with its receipt and that note. `ok` is false in all of them. The
  next call of `judge_match` tells an earlier match whose receipt couldn't be checked apart from one whose receipt is bad.
- **The gate says so too, and still opens nothing.** `check_action`, `run_step` and `active_batch` answer that the owner's
  signatures can't be checked on this computer, that it says nothing against the approval, and that nothing was spent.
  The decision log's line has `why: "signature unchecked"`. `submit_done` says the same of a receipt.
- **The gate can be set up with one command,** for chats in the Claude desktop app, on Windows or a Mac: `agent-referee-gate
  setup` ([step by step](gate/README.md#on-your-own-computer-step-by-step)). It looks first and changes nothing, then
  writes the gate's rules, starts the gate once to see it refuse, and puts one entry for each chat into Claude's settings,
  with a copy of the old ones beside them; each file changes in one step, so a stop in the middle leaves the old one or
  the new one. `setup --check` holds every entry against what the setup writes, and the log against the gate's own
  records, and shows its last lines in plain words; `setup --off` takes the entries out again. It stops where a mistake
  would open something: a page whose key isn't the one on your phone, rules that something changed since, rules of your
  own that allow more than the usual until you have had them read out, a folder that chats are usually let into, a clock
  that isn't the page's. A gate that was thrown away and is set up again, or whose record is gone, gets a version that
  nothing on your page was signed under which still counts, so a signature that was used up doesn't open its step again.
- **A wallet can pay on Node 18 too.** `x402-fetch` 1.2.0 asks for a global `crypto`, which Node 18 lacks. A paid review
  stopped there with `Dynamic require of "crypto" is not supported`, before anything was paid, and still counted against
  the day's limit.
- **The day's spending record always gives an answer.** Where a wallet pays, every copy of the server writes the day's sum
  into one file, under a lock. On Windows that lock can answer "not permitted" for a moment while another copy is just
  letting go of it. That was taken for a refusal, so a review that had been paid for could stay in the record as one in
  progress. Now it is tried again for two seconds. And an old lock that couldn't be removed sent the server round in a
  circle at full speed, for good: now each wait ends, with the file's name and what to do. After a paid review the warning
  no longer says that nothing was charged.
- **Tested on more Nodes, and on a Mac.** Every push runs the package's and the gate's tests on Node 18.17.0, 20 and 24 as
  well as 22, on Linux and Windows, and the gate's on a Mac. One test of the gate was out of date on Node 24, where the platform itself now refuses a made-up
  signature that Node 22 takes; the gate has refused it on every Node since 0.8.4.
- **A review says how far its reviewers agreed.** A pass can have a warning in it: one of three reviewers asked for
  changes, or one said pass and listed problems. Where the service signs that beside the verdict (`result.agreement`),
  `sealed_review` and `verify_receipt` give it back, with the first problem that each of the others listed, and lead with
  its one line. Only a receipt whose signature holds is quoted.
- **Two gates can start at the same moment on a state folder that isn't there yet.** Now and then one of them refused to
  start and blamed a link that leads nowhere, because the other had made the folder between its two looks at the path. It
  looks again now, five times at most. A link that really leads nowhere is still refused.
- **A 404 from the service is told in the service's own words.** `proof_receipt` for a commit that doesn't exist said that
  the team allowance isn't switched on. It says that only where the service has the team routes off.
- **A step that can't start for lack of file handles is told as one that didn't run.** With none left (`EMFILE`), the
  approval was spent, the answer was an unexpected error, and the gate itself ended. Now the answer and the decision log
  say that the program couldn't be started and that the approval's use is spent, and the gate goes on.
- **The gate's own files are closed to every other account, whatever mask it is started with** (Linux and macOS). A gate
  that was started with the mask 777 left records that no later gate could read. A step's program still gets the mask
  that the gate was given, except one that takes away the account's own rights.
- **The pages say what `judge_match` does: it compares.** AI evaluators compare two positions by rules that both sides
  agreed to, and the result is advice to the owner. Only the words in the README and in the tools' titles and descriptions
  changed: every name in the code, in settings and in receipts is as it was.
- **A refusal names the reason of what you signed last.** With several approvals on the page for one step, the gate's
  short answer gave the reason of the oldest, which says nothing about the yes that you have just given.
- **A receipt that nobody signed can't speak in the service's name.** `verify_receipt` repeats a receipt's own words in its
  summary, and lists its note or its limits among what it vouches for, only once the service's signature holds. Before,
  whoever made a receipt up could write a whole sentence where its tier or its verdict belongs.

## 0.8.6 (2026-12-28)

From 0.8.5. Brings agent-referee-client 0.13.1 and undici 6.29.2, each by its exact version.

- **The two packages it brings in are named by their exact versions.** Until now a fresh install could bring a newer one,
  so the same version of this package wasn't always the same code.
- **A `SECURITY.md`** says how to report a weakness privately, and what counts as one.
- **`sealed_review` takes a `preset`,** the kind of work as the service names it (`code-review`, `handoff`, `fact-check`,
  `data-organization`, `writing`, `evidence`), as `advice` already did. It goes with every way a review can be paid for,
  with one output or with pieces. The receipt has to name the preset that was asked for, or its check fails.
- **`advice` says when a suggestion came without its snippet.** Where the service marks a suggestion
  `snippet_too_long: true` (an advisor's snippet was over the service's limit, so the service left the snippet out and
  kept the suggestion), the tool counts those suggestions (`counts.snippets_left_out`) and says so in its summary.
  The mark and a snippet are shown exactly as signed. An answer without the mark is as before.
- **The hosted server (for ChatGPT) keeps only the kind of a failure.** A failed review's record, kept for 24 hours, and
  the server's log lines no longer hold an error's own text, which could quote the text under review. A kind is a name
  that ends in Error or Exception; anything else is written as plain Error. A refusal in Agent Referee's own words is
  kept as before; since it can name the models asked for, `start_review` now sends on a model's name only when it is
  shaped like one (letters, digits and `. _ : / -`). The hashed id it sends on for a person now changes every day.
- **A step's key is guarded more closely.** `run_step` judges where the key file and the gate's state folder sit at every
  run, not only when the gate starts, and reads the key from the opened file. Before, a key folder swapped for a link
  after the start was used. A misplaced or missing key file is now refused before the approval is spent.
- **A key file that isn't plain UTF-8 text is refused before the approval is spent.** In 0.8.4 and 0.8.5, a key saved as
  UTF-16 (as Windows PowerShell 5.1's `>` does) made the program's start fail, and the error returned to the session held
  part of the key. A failed start now returns the kind of error only, and says that nothing ran. If a step of yours ever
  answered with an error about an invalid environment value, replace its key.
- **What a step runs is judged like its key's place:** `program`, `path_dirs` and the full paths in `args` can't sit in a
  folder sessions are given.
- **A step gets a home and a temp folder of its own,** new at each run, closed to other accounts, and cleared before the
  next run if the gate ended in the middle of one. Until now `env_pass` was the way to give npm its folders, and the
  README's example did: npm then read the user's `.npmrc`, which any program of the user can write, and which can name
  another address for the key. If your step has `USERPROFILE` or `APPDATA` in `env_pass`, take them out unless the tool
  needs them.
- **A step starts in a folder of the system's own** (`/`, or `System32` on Windows), not in the gate's. npm and other
  tools read settings from every folder above the one they start in; with the gate's folder inside the user's home and
  a `node_modules` folder there, the user's `.npmrc` still ranked above the step's own.
- **So a step no longer reads the user's own settings files** (`.npmrc`, `.gitconfig` and the like) unless `env_pass`
  names its home, and it can't write into the folder it starts in. A tool that needs a settings file is given one by its
  full path in `args` (npm: `--userconfig=...`); what a step writes goes under `TEMP` or its home.
- **Two steps of one action whose prefixes overlap don't start the gate:** one approval would have fitted both, and the
  caller picked which one ran.
- **An argument that names a listed folder is refused in more forms:** right behind a flag's letters, behind any
  character that can't be part of a name, in a list or a command line, in a `file:` address or an address with no host,
  escaped (`%2F`), and as a relative path from the folder the step starts in (on Linux and macOS the root). One that only
  looks like it passes: the folder's name inside a longer path, a single word, a package's `@scope/name`, an address with
  a host. A `..` part is refused in a full path and behind a folder that exists; an argument or a value that starts with
  a network path is refused. The target a session gives is read the same way where a step hands it to its program, by
  itself and as a part of the whole argument (`--dir=/srv/{target}`).
- **A file's own name can't change what a step's program is given.** The placeholders in `args` are now filled in one
  pass. Before, the text `{target}`, `{sha256}` or `{sha12}` in the name of the file was filled in too, so the program
  got a path that isn't there, after the approval was spent.
- **A run that the gate can't prepare in its own folder** (a full disk, say) is refused in a sentence, with the kind of
  error only and a line in the decision log, and no approval is spent. Before, the system's own message came back, with
  the gate's folder named in it. The answer also no longer says that an output was kept when it couldn't be written, and
  on Linux and macOS a name in `env_pass` that is `HOME` in other letters no longer takes the step's own home away.
- **After a paid review of the key's guard** (three reviewers from three companies): a key file is read no further than a
  key may be long, also where the system gives no size for it, and a program that can't be looked at for a second name
  (a hard link) is refused, where it used to pass.
- **No tool of the gate answers in the system's own words any more,** which name the gate's folder: one step later than
  the above, where an approval's use is written, a nearly full disk still sent them back. Such a call is refused with the
  kind of error only, and nothing is spent. A refusal whose own line couldn't be written to the decision log now says
  so (`log_problem`), as an allowed answer already did. On Windows the same holds for the program that reads a step's file
  (Windows PowerShell's own sentence came back before), and for the command `check` when it can't start.
- **A record that was written though the system reported an error counts as written.** A network folder can do that. An
  approval's use was then gone while the answer said that nothing was spent.
- **After a paid review of `run_step`** (five reviewers from five companies), none of it a way to a key or past an approval:
  every refusal before the decision says that no approval was spent; a step's file is copied into a folder of its own, so
  that on Windows it can't bear the name of one of the gate's own files there; on Windows a start that takes too long is
  told as "not run", and a program's own exit code 124 as its own, not as the time limit; an output that is shown is also
  said to be kept or not, with its whole size; a refusal names run folders that couldn't be removed, too.
- **Every stop of a chain of links is judged,** and a program or script with a second name (a hard link) is refused
  outside the system's own folders and, on Windows, the Program Files folders.
- **A clock that is set back no longer keeps an approval open or reopens one.** The gate keeps the newest time it has
  seen (the files named `clock-` and a number in its state folder). When the approvals come from a page, it also takes
  the time of the page's own answer, and the latest of the three judges an approval's end. With approvals read from a
  file, nothing is allowed while the computer's clock stands behind the newest time seen. If the clock was wrongly
  ahead for a while, the refusal says so, and the owner deletes those files.
- **The temp folders are refused** for keys, the state folder and what a step runs: the gate's own and the system's
  shared ones (`/tmp`, `/var/tmp`, `/dev/shm`, Windows' own `Temp`). On Linux and macOS so is a key file that other
  accounts can read or change.
- **On Windows, a program that can't be started is now reported as not run,** not as "ran" with exit code 252.
- **More places are refused** for a key file and the state folder: Documents, Desktop, cloud-sync folders, a rules folder,
  a team folder's copy, and every folder the policy's new `session_folders` names. A key file is also refused in a git
  repository, on a network path and behind any link. It stays a check of the place: it doesn't ask the system who may read
  the file.
- **To change when you update:** a policy with `steps` must now have `session_folders`, each a folder that exists,
  and a gate whose state folder sits in one of the places above won't start until it is moved. Move that folder whole: it
  holds the approvals already used. A key file on Linux or macOS needs `chmod 600`. A step that wrote into the folder
  it started in, or took a settings file from the user's home, needs its `args` changed (above). Policies without
  `steps` need no other change.
- **A step's program no longer gets the gate's own `PATH`,** which can hold folders any program can write, but its own
  folder, the system's and the ones the step's new `path_dirs` lists. `key_env` and `env_pass` can't name variables that
  change what a program loads or runs.
- `run_step`'s answer no longer says "the key stayed with the gate". It says what the gate knows: which program got the
  key, and whether its output is shown.
- **A dry run's line in the decision log always says `dry_run: true`,** a refused one's too. Before, only an allowed
  one's did, so somebody who read the log later couldn't tell a refused question from a refused try.
- **The gate says its package's version.** It called itself 0.2.1 in every release from 0.6.0 on, in its start line and to
  the program that connects to it.
- **`gate/README.md` is written for somebody who has never seen it:** what the gate is for, each tool with its own part,
  an entry to copy, and what it can't do alone, the gate's own program files included. It said until now that the gate
  wasn't in the npm package, where it has been since 0.6.0. A test holds the README's tools, settings, examples and links
  against the code. The checks of the first version moved to `gate/CHECKS.md`, unchanged.

## 0.8.5 (2026-12-17)

From 0.8.4. Needs agent-referee-client 0.13.1 or later.

- **The gate's state lock can't be held by two callers at once** (the limit 0.8.4 named). The lock is now a series of
  generations, `lk-<name>-<12 digits>` in the gate's state folder, each created once, so one caller wins each
  generation. Letting go writes `<generation>-done` and breaking a stale holder writes `<generation>-broken`: each
  acts on a name only that generation has, so neither can remove a lock another caller took in between. The holder
  refreshes its file's time while it works, so a holder that runs long keeps its lock; a lock counts as stale only
  when that time is older than the stale time and its holder's process is gone, or older than ten stale times (a
  frozen holder, or a process id another program has reused). If letting go can't write its mark (a full disk, a file
  another program holds for a moment), the holder's file gets the oldest time instead, so the next caller takes the
  lock at once, not after ten stale times; the file stays, so its number is never free for a second caller. After each
  release the files of all but the newest generation and the eight before it are removed; a number freed that way can
  come back only below newer generations, and whoever creates it steps back. A caller that can't list the folder right
  after it took a generation lets go of it, and a holder's record that can't be read for a moment doesn't count as a
  dead holder. A holder sets its file's time again right before it starts, and steps back if its way in took long or
  another caller marked its generation broken meanwhile: on a disk that stalled, the next caller could judge it stale
  at once. Tests pause a caller at each moment the old lock could be taken twice (a release between its check and its
  remove, two callers breaking one crashed holder's lock, a holder working past the stale time); each failed on
  0.8.4's code with two callers inside at once.
- **A change is never made in silence, and never answered as an error.** A call that changes the gate's state (an
  approval's use spent by `check_action` or `run_step`, a receipt used by `submit_done`, a lock taken or released, money
  reserved by `budget`, a canary's start or report) first looks whether the decision log can take its line: with
  anything but a file in the log's place it is refused, and nothing is changed. Once the change is made, its line waits
  up to 35 s for the log's lock (a crashed writer's lock is broken after 30 s). If the line still can't be written, the
  answer says what was done, with `log_problem` and a sentence telling you to tell the owner. Before, it came back as
  "busy; try again", so a second try reserved the money twice, or found its receipt already used. `run_step` also names
  a decision line that is missing when its own line was written, and adds no second long wait. A failed canary is
  recorded whatever the state of the log. `run_step` makes its program's folder before the approval is spent, and an
  error while `submit_done` records its receipts puts back the ones already recorded. Where nothing has changed, a
  refusal may still come back as the busy error: nothing is allowed either way.
- **`decision_log` compares the log with the approvals spent.** Each use of an approval leaves its own record in the
  gate's state folder and its line in the log, so one without the other is now an alarm:
  - a use with no line, listed in `unlogged_uses`: the line couldn't be written (the session was told, in `log_problem`,
    and may not have passed it on), or it was removed. This shows an allowed step's line cut off the end of the log,
    which the chain alone can't. A use within two minutes of now isn't counted yet, nor one from before the chain where
    that time's log was kept aside;
  - a line with no record, or two lines for one use: the record was removed, which opens that approval again until it
    expires, or the line was written without the gate.

  Someone who can change the gate's folder can still remove both the record and the line: only the recorded anchor
  shows that.
- **A planted lock file can't wedge a lock or make callers spin:** generation numbers of 12 to 15 digits are read, so
  one past 999999999999 still counts; the last possible number ends the lock with a plain error
  (`EGATELOCKSPENT`) instead of a wait; after a lost create a caller pauses before it looks again; and a link or a
  folder where a holder's file goes counts as stale by its own time, never its target's.
- **`judge_match` works now** (off by default, as before). Up to 0.8.4 it opened an invite match through
  `POST /team/host/join/<tier>`, a route the service never had: switched on, it could only answer 404. This package's own
  stand-in had that route, so its tests passed. The tool now makes one call (`action: "decide"`) to the service's team
  judging route, `POST /team/judge-2` or `/team/judge-3`:
  - both positions in one call, each with the sha256 its writer posted: a text that changed on the way is refused before
    anything is sent;
  - the same two kinds (a rule 9 dispute, or a match the owner approved with a yes line), the same named judges, the
    same price from the team allowance ($0.40 or $0.70), no wallet and no key;
  - the receipt is checked against what was sent, and the winner and the tally are worked out again from the votes;
  - `open`, `join` and the invite link are gone: one session calls, and the other checks the receipt with
    `verify_receipt`, which reads the service's team judgements now. It takes the rules, both posted positions, the tier,
    the judges, a dispute's message and an approved match's label, names whatever it wasn't given under `not_checked`
    (an earlier match of the dispute and criteria too), says `fully_checked` when nothing is left, and gives the time the
    judges were asked (`judged_at`);
  - the service's price list is read right before a match is sent, and another price than this version knows stops it.
- **A dispute gets one judge match.** The same message, or the same rules and positions, is refused a second one, and
  the refusal names the first and who won it. A message's name counts however it is typed, and one that holds a date,
  a time and its sender counts by those three alone, since long names get cut in many ways; `prepare` shows the name a
  dispute counts by (`counts_as`). After a mistrial another match is open once something has changed, and its title
  says `match 2`; otherwise it takes the owner's yes. Two calls at once can't both play: each match takes its turn,
  before anything is sent, in a record only one caller can make. A record that can't be read counts as played, and
  only a call that certainly cost nothing gives the turn back. With the new `AGENT_REFEREE_JUDGE_SHARED_DIR`, one
  folder for all of a team's entries, this holds over all of them; without it, over each entry's own data folder. The
  owner makes that folder: while it isn't there no match is played, and the tool never makes it, since an empty one
  would open every dispute again.
- **The owner's yes line fits one match.** `action: "prepare"` (free, sends nothing) shows the line to ask him for,
  and says first when the same texts had a match before, with who won. The line carries the match's fingerprint, over
  the tier, judges, rules, both positions and the label, and its price: the line for one match can't pay for another,
  and typing it differently doesn't make it a new one. Any other line of his message has to be a yes line that ends
  with its own fingerprint and doesn't name this match again: other words beside it could take it back. `verify_receipt`
  works the fingerprint out again from the receipt.
- **What the judges could be told besides the two positions is closed off:** a dispute takes no label and its message is
  named to them by a fingerprint alone, a title is one line, and a text that holds one of the tags of the judges' message
  is refused, hidden characters or not.
- **Tests run the service's own app** (`test/real-service.mjs`) for the judge tool and for every team route this package
  calls, so a route that exists only in a stand-in fails. CI installs the service's packages, and fails if its app
  doesn't load.
- **`saved_receipts`** returns a saved advice receipt, or a team judgement, by its id.
- **`sealed_review`** shows which of a vote's texts the service shortened at their limit (`cut_by_service`), once the
  service's receipts name them.
- **Install it on every gate entry at once** (a full restart of the app does that): a 0.8.4 gate keeps its lock in
  `mutex-<name>`, which this version neither uses nor waits on, so the two versions wouldn't keep each other out. A
  leftover `mutex-<name>` file can be removed by the owner, or left.
- **Docs:** a step's key is safe only from sessions that can't read its file, and some agents' default sandboxes limit
  writes, not reads: check what yours lets commands read (gate README, run_step's limit).
- **Known limits:** the tool can't check that a dispute's message exists: a made-up name, or one cut so that its date,
  its time or its sender is gone, gets a match of its own, though the same rules and positions count as the same
  dispute, whatever the name. The first session to call can use up a dispute's match with a text the other side never
  posted: the other side's check shows it. And the wallet's daily spending cap still breaks a stale lock by removing
  its file, as the gate's lock did up to 0.8.4, so in a narrow window two callers could both hold it; it gets the new
  lock in a later version. The gate's new lock can still let two callers in when the computer sleeps for more than
  five minutes while one of them holds it or is just taking it.

## 0.8.4 (2026-12-15)

From 0.8.3. Needs agent-referee-client 0.13.1 or later.

- **After two paid reviews of this release (five reviewers each):**
  - a C1 control character (U+0080 to U+009F) in a step's file name is refused, as C0 ones and DEL are;
  - run_step's file must be a full path: a relative or drive-relative one is refused before any reader;
  - each output stream is decoded as text on its own, so a key that isn't plain ASCII, split across two writes, is
    still found whole and hidden;
  - on Windows, a name passed twice (`PATH` and `Path`) goes into the step's environment once;
  - the custody check refuses a path whose real place it can't read (no access, a link loop) instead of passing it,
    judges a step's key file by its own real place (a key file that is a link is followed) and refuses one with a
    second name (a hard link), and refuses a path with a ".." part outright (after a link, ".." goes up from where
    the link leads);
  - a rules batch: the owner's signed approval is found before any use is spent (without it nothing is spent); a
    failed write or read-back after the spend is answered plainly instead of failing the call; only the batch lock's
    own busy answer is a "nothing spent" refusal; a record also needs a spent use of its approval; answers no longer
    carry the signed approval document, and the key they name is the one that verified it.
- **After a second look at those fixes:**
  - the custody check refuses a link (or junction) on the path that leads nowhere yet, as the folder itself, on its
    path or as a key file, instead of walking past it as a part that doesn't exist; refuses a path where nothing exists,
    not even its drive; refuses instead of passing when a team folder's marks can't be read (no access, a loop); and on
    Windows reads "Downloads." and "Downloads " as Downloads, as Windows does;
  - the gate won't start with a tool whose access entry is neither owner-only nor this seat's;
  - a rules batch's record counts as spent only when a use record of its approval names this seat, `rule_change`,
    and the record's own target and sha256; when the record can't be written or read back after the spend, the
    answer leaves `active_batch` out (with `record_problem`), so it can't be read as "none active"; and the batch
    lock's busy answer is told apart by its code and the lock's name, never by its words.
- **After a third review:** a record problem with no code and no message still reads as a problem; a second
  approval for the batch already active says it was already active and changes nothing; a record filed under another
  version's name makes the read fail. **Known, not changed here:** the state lock checks its holder and then acts, both
  when it breaks a crashed holder's lock and when it lets go, so in a narrow window two callers can hold it at once (a
  crashed holder's lock broken while two waiters contend, or a holder that runs past the stale time). A rules batch
  stays consistent through it: each version's record is written once, and the answer names the batch the read-back
  finds. A lock that can't be taken twice is planned for a later release.

- **The gate records which rules batch is active, per seat** (`active_batch`, a new read-only tool). The owner
  activates a batch of rule changes for a seat by approving a `rule_change` for `rules-batch:<version>` with the sha256
  of the batch's manifest; when an allowed `check_action` spends that approval, the gate writes a record once (the
  version, the sha256, the approval, its key, when, the policy version). A lower version, or the same version with
  other bytes, is refused before any approval is looked at, so it spends nothing. The checks, the spend and the record
  happen under the seat's own batch lock (a file in the gate's state), so two activations at once can't both pass, and
  the answer names the batch that is actually active once the record is written. Each record keeps the owner's signed
  approval, and every read verifies it with the policy's pinned keys and checks it names this seat's rule change with
  the record's own version and sha256: a record planted in the gate's folder, or one changed after it was written,
  makes the read fail rather than becoming the active batch. `active_batch` gives the newest record, says when there
  is none, and says "unreadable" when the gate can't read or verify its own records, so a start check can stop.
  A version is a whole number in one spelling (1 to 6 digits, no leading zero, no "v", no dots), so a version's name is
  its target string. A version more than 10 above the active one, or above 1000 with none active, is refused before
  any approval is looked at, so a mistyped number never comes into force: there is deliberately no way back down.
  **If you replace your approval key in the gate's policy,** move every file whose name starts with `batch-` out of the
  gate's state folder into a folder of its own (keep them): records signed with the old key no longer verify, so
  until they're moved the gate refuses every batch; once moved, it starts again from "none".

- **An authorization pass over the gate** (after a report on failures in MCP servers like this one, and the team's
  attack plan). Every tool the gate offers now has an entry saying who it is for (owner-only, or this seat's own
  bookkeeping): the gate won't start with a tool that has none, and a test fails if an entry names no tool. Every
  policy action is owner-only or open, as before, now checked tool by tool in a test.
- **A key written in pieces could show in a step's output (found by the new planted-key test).** The step's two output
  streams were merged as they arrived and the key hidden in the merged text, so a key written to one stream in two
  pieces, with the other stream's text arriving between them, was never whole and wasn't hidden. Each stream is now
  hidden on its own, a piece of the key at either edge of a stream is hidden too, and stderr follows stdout under a
  line of its own. A planted key is searched for in the answer, error text, the decision log and every file in the
  gate's folder. This mattered only for a step with `show_output` on; by default the output stays in the gate's folder.
- **On Windows the step's program now gets only the gate's own short list of environment variables.** It inherited the
  launcher's environment, which Windows PowerShell adds its own variables to (PSModulePath and the like): no secrets,
  but not the minimal set. The launcher now builds the program's environment from the names the gate chose; only the
  names are written to its file, never the values. A test checks the program's whole environment on every system.
- **The gate won't start with its state folder, or a step's key file, where sessions can reach them:** inside a
  team folder (one holding a `messages` folder and `SEALED-FILES.txt`, at any depth above) or under a Downloads
  folder. The message names no path. Both the path as written and where it really leads are judged, so a link or
  junction elsewhere that leads into either place, or Windows' short name for Downloads, is refused too. If your gate's
  folders sit in either place, move them to a folder of their own before installing this version.
- **File names Windows reads as something else are refused before the reader starts:** a `:` (a stream of a file, or
  a drive's own folder), a trailing dot or space (Windows drops them, so two spellings reach one file), device names
  such as CON, NUL, COM1 and LPT1 with or without an extension, and `< > " | ? *`. The first look at the folder folds
  only A to Z, so it never calls two folders one when NTFS would call them two (a Kelvin sign, a full-width letter, a
  decomposed accent); the reader's check of the file's true folder is still the wall behind it.

- **Needs agent-referee-client 0.13.1 or later.** That client release refuses weak keys in `verifySignature` itself,
  which the gate uses to check approvals and receipts, so a fresh install also gets the client-side check.
- **Weak keys refused (a gap from before 0.8.4, found by the team's attack).** The policy loader now refuses any
  key in `approval_keys` or `receipt_keys` that is one of Ed25519's eight small-order points, a non-canonical encoding
  or not on the curve. With such a key on the list, anyone could make an approval or receipt that verifies (R the
  identity, S zero), and nobody holds its private key. This matters before a second approver's key is added. Tests
  derive all eight small-order points by arithmetic and check each is refused in both lists.
- **Keys outside the prime-order subgroup refused too.** A real key with a small-order point added gives outsiders
  nothing, since only its holder can sign, but its signatures verify under some libraries' rules and not others'. The
  loader now checks that the group order times the key is the identity, and refuses the key otherwise.
- **Two process-cleanup tests get more room** (60 to 180 seconds): on GitHub's Windows runners they sometimes needed
  more than a minute to start and end their processes, and failed on time alone.
- **The gate can hold a step's key** (`run_step`, with `steps` in the policy). The owner lists a step (an owner-only
  action, a program, its arguments, a key file no session can read); `run_step {step, target, file?}` spends a fitting
  approval exactly as `check_action` does, then runs the program itself with the key in one environment variable and
  returns its exit code and output, the key hidden. Nothing runs without an unused approval for this seat, this exact
  target and, for a step that takes a file, the sha256 of the gate's own copy of it. A session that skips the gate has
  no key to do the step with, so the refusal no longer depends on the session asking. The key is safe only while no
  session can read its file (the sandbox's job).
- **After the team's attack on it:** the session's file is read from one open handle and checked three ways (no link,
  junction or hard link; still inside the folder after opening), so a file flipped to a link can't get another file
  read; everything the step starts ends with it (a job object on Windows; the process group, and on Linux any process
  still holding the run's mark, elsewhere); the output stays in the gate's folder unless the step sets `show_output`; a
  target can't be empty after the prefix or hold a `..` step.
- **After the second attack:** the file must sit directly in the step's folder, and the gate reaches it from the folder
  it opened, never by name again (Linux: the open folder's handle, as openat does; Windows: a small reader that checks
  both handles' true paths before and after the copy; macOS: a step that takes a file is refused), so swapping the
  folder, or one above it, for a link can't get the key's file read. On Linux the left-behind-process sweep now ends
  only processes carrying the run's own random mark, never another process that merely holds the same key. A refusal
  no longer returns or logs the file's sha256, and a target can't hold any part made only of dots.
- **Each allowed decision names the key that verified it.** An allowed `check_action` (dry run or real) and an allowed
  `run_step` now log and return `approval_key`: the first 12 hex of the sha256 of the policy key whose signature
  matched (a public key's fingerprint, not a secret). With two keys on the policy, the decision log shows which one
  signed each approval, so an owner can test a second approver and see any approval he didn't sign. A record no policy
  key verifies is still refused, and no key is named for it. Each policy key is tried on its own; only the policy's
  keys count, as before.
- **Docs:** a step's program should be one the owner trusts, since a process that hides from the gate can outlive a
  run on Linux and macOS.

- **New tool `advice`** (team allowance only): three advisors read the task and your output and each give up to five
  concrete suggestions (a title, where, an exact quote from the output, why, the suggestion, how to check it, must_fix
  or consider, and their confidence), through the service's advice tier (`POST /team/advice-3`). Advice scores
  nothing and is no verdict; criteria and a pre-judge brief can't be sent. The answer shown is the advice inside the
  signed receipt (format `agent-referee-advice-v1`), checked first: the pinned signature, type, format, tier, the
  task's and output's SHA-256 and team funding. It runs as a job like `sealed_review` (past `wait_seconds`, a `job_id`
  for `review_result`), waits as long as a review, and saves its receipt. `verify_receipt` now checks advice receipts
  too. Both advice formats are taken, `agent-referee-advice-v1` and `-v2` (the same payload from a service whose
  prompt fences the work with a random boundary token), so the tool keeps working across that deploy.

## 0.8.3 (2026-12-08)

From 0.8.2. Needs agent-referee-client 0.13.0 (no client change). New dependency: `undici` 6 (Node 18.17 or later).

**Install this before the service's longer review budget goes live:** 0.8.2 and earlier give up on a
review after 300 s, so a team review-5x3 or max running past that between the service's deploy and this install would
lose its receipt (the service keeps no copy).

- **Team review calls wait up to 660 s** for the service's answer (`REVIEW_WAIT_MS`). Node's own fetch gives up after
  300 s, which is where the five-reviewer tiers stopped on large input. The service allows a team review-5x3 or max
  600 s (a 630 s slot lease), so the MCP waits that long plus room for the answer. Only `/team/review` and
  `/team/review-…` calls wait longer, through undici's fetch with its own Agent; every other request, and every
  wallet-paid call (its payment window is 300 s), keeps Node's fetch. If undici can't be loaded, that review call
  fails, and the next one tries again.
- **The gate tells a frozen approvals page from one that's down:** a 423 answer with `{"frozen": true}` is refused as
  frozen (`approvals: "frozen"`, logged as "approvals frozen"); any other failure stays "can't be read"
  (`approvals: "unreadable"`). Both refuse every owner-only step, dry runs included.
- **An allowed dry run is logged** in the decision log (`dry_run: true`, the approval's nonce and the uses left), as
  refused ones always were. It still spends nothing.
- **The gate's decision log, after the team's probes and the review of 0.8.1:**
  - a live log whose first line matches no start record's time (or has no time) is an alarm: the log was started again
    from a first line the gate didn't write; so is a log with lines and no start record at all, until the next decision
    backfills one (N1);
  - only regular files are read as the live log, kept-aside logs and start records: each is opened without blocking or
    following a link, and the open file itself is checked, so nothing can be swapped in between; a named pipe, a
    folder or a link there is reported, and a decision with one in the live log's place fails closed instead of
    waiting; the log is appended to the same way (N3);
  - the whole log is read only when neither its first nor its last line carries a chain `prev`, so a chained log with a
    damaged first line isn't read in full on every decision (O1);
  - only a 64-hex `prev` counts as chained; a `prev` of `null` or anything else doesn't (O2);
  - a start record that can't be read, or isn't the gate's own shape (an object whose `chain_started_at` is a time or
    `null`), is an alarm.
- **`effort` on a wallet-paid single review** (the service takes it from any caller since Dec 5): sent in
  `POST /review`'s body and paid at most that level's live price (`GET /reviewers`, `tiers.review.effort.levels`; on
  Dec 8 low $0.05, medium $0.07, high $0.10), which is also what the daily cap counts. The service charges the
  standard price when the level is at or below the drawn model's usual one. The receipt must record the level asked
  for, or its check fails. Still refused on every other tier and on a free review.
- **Every refusal of bad arguments says nothing was sent or charged**, the schema's own included.
- **Not in this release:** async reviews (start, then poll), planned before the five-reviewer tiers open to paying
  callers.
- **Still not covered by the log itself** (left for a later release): a writer who reaches the gate's
  state folder can forge a first line with an existing start record's time; or move the start records aside and
  rewrite the log (or strip every prev), and the next decision backfills a start record, after which nothing alarms.
  Only the anchor, recorded outside the gate at each check-in and compared, shows it.

## 0.8.2 (2026-12-04)

From 0.8.1. Needs agent-referee-client 0.13.0 (which checks review-5x3 receipts).

- **`review-5x3` and `review-5x3-max` on `sealed_review`:** `pieces`, exactly 3, each read
  by review-5's five reviewers; majority of five. Sent to `POST /team/review-5x3` or `/team/review-5x3-max` on the team
  allowance only, while the service keeps them closed to everyone else; a wallet or free request, a `panel`, `output`,
  `effort` or a wrong number of pieces is refused before anything is sent, with nothing charged. $2.50 and $5.00 on Dec 4.
- **`pool: "restart"`** on `sealed_review` and `team_allowance` (a seat's own restart pool, $3 a seat): the call goes
  out under the seat's restart name, its member name with `-r` added, so it's paid from that seat's own restart pool.
  Refused before anything is sent without a team allowance, with `free: true`, when the member name already ends in
  `-r`, or when the restart name would pass 32 characters. The service takes any listed name with the team token, so
  "only your own restart pool" holds by this tool and the team's rules until seat keys sign the calls.
- **Text:** the multi-part tiers' prices are given as the service's live prices ($0.45 and $0.60 for review-3x2 and
  review-3x3 on Dec 4; a wallet still pays at most $0.60 and $0.70).
- **Not in this release** (0.8.3): `effort` on wallet calls with its price, and the gate's N1, N3, O1 and O2.

## 0.8.1 (2026-12-02)

From 0.8.0. Needs agent-referee-client 0.12.0 (no client change).

- **`effort` on `sealed_review`** (for the team's effort test): an optional `"low"`, `"medium"` or `"high"`, sent in
  the body of `POST /team/review` and recorded in the receipt by the service. It is taken only on a team-allowance
  single review (tier `review`); any other tier, a free review or a wallet payment is refused before anything is
  sent, with nothing charged, as the service refuses it there. The service signs `reviewers.effort`
  (`{ level, max_tokens }`) into the receipt; the client's check (0.12.0) accepts it, and its signature covers it
  (a test with a signed receipt).
- **The gate's decision log, after the team's attacks on its chain** (one on 0.8.0, two on this version) **and an
  outside review** (a review-3x3 of the fourth build):
  - a log is kept aside only when **no** line in it has a `prev` (a true pre-chain log), and then whatever its first
    line looks like (garbled, or not an object). A chained log whose first line lost its `prev` is chained onto as it
    is, and `decision_log` names line 1 as broken: no silent reset.
  - each new chain leaves a start record (`genesis-…`, added, never replaced); a chained log without one (begun under
    0.8.0, or with a damaged first line) gets one at its next decision. So a log deleted, emptied or set aside after
    the chain began shows: the chain started twice.
  - `decision_log` returns `alarms` (the summary then starts with `ALARM`): the chain started more than once; a
    kept-aside log holding chained lines; more than one kept-aside log; an entry named like a kept log that can't be
    read (a folder, or a name the gate refuses), reported instead of stopping the tool; a live log that can't be read.
    Kept logs are named in alarms by their sha256, never by their file names.
  - `decision_log` returns `anchor` (the line count, the last line's sha256, which is the next line's `prev`, the
    file's sha256, and `chain_starts`, the start records counted; `chain_starts` is also given on its own), for a
    record kept outside the gate: a chain alone can't show lines cut off its end, or a log written again in full,
    and a count above the recorded one means the chain started again since. A crash between a start record and the
    chain's first line, or during that line's write, also leaves a second record, so a second start can have an
    innocent cause: compare it with the anchor you recorded.
  - Not covered by the log itself: a writer who reaches the gate's state folder and also removes the start records
    (and any kept logs); who writes the log again from a first line of its own (a `prev` of 64 zeros), leaving the
    start records alone; or who acts on a chain begun under 0.8.0 before the gate's first decision under 0.8.1. Only
    the anchor, recorded where that writer can't reach, shows those. On Linux and macOS, a named pipe put in the
    state folder under a kept log's name can also stall `decision_log`.

## 0.8.0 (released Dec 1, 2026)

From 0.7.0. Needs agent-referee-client 0.12.0.

- **Live prices:** a paid single-output review reads `GET /reviewers` just before paying and uses that tier's price as
  the x402 cap, the progress line, the paid record and the daily-limit reservation. A missing or malformed price, or
  one above this version's ceiling for the tier ($0.25 review, $1.00 review-3, $1.50 review-3-pro, $2.00 review-5), is
  refused before payment. Paid calls with the owner's daily limit at 0 are refused before the list is read. (0.7.0
  used a fixed table as both cap and price.) On Nov 29 the list said: review $0.05, review-3 $0.20, review-3-pro
  $0.75, review-5 $1.00. Team-allowance reviews are charged by the service at its list prices; the multi-part tiers
  keep their fixed prices ($0.60, $0.70).
- **`review-3-pro`:** `tier: "review-3-pro"`, three reviewers from three companies (by default Claude Fable 5.2,
  GPT-6 Astra and Gemini 4 Carbon), 2 of 3 decide, else `split`; `panel` is "rotate", 3 model ids from 3 companies, or
  up to 5 such sets. Paid only (wallet or team allowance; no free allowance). review-5 can now be paid from the
  wallet too (0.7.0: team allowance only). Both stay closed to everyone but team allowances until the service opens
  them, and other requests are refused before payment. agent-referee-client 0.12.0 checks review-3-pro receipts.
- **review-3's plus price:** a review-3 panel naming one model the list marks stronger (`stronger_models`, the models
  priced above Opus) pays the plus price ($0.50 on Nov 29); two such models in one set are refused before payment.

- **The gate's decision log is chained:** each line of `decisions.jsonl` carries `prev`, the sha256 of the line
  before it (the first: 64 zeros), the timelines' rule, so a line removed from, changed in or added to the log
  shows. Parallel gate processes keep one chain (a mutex). A log from before the chain is kept aside whole, by a
  link that never replaces a file; a cut-off or odd last line is chained onto and named, never moved.
- **New gate tool `decision_log`** (read only): the log a page at a time, its sha256, line count, chain status and
  the kept-aside logs, for the audit export. Lines cut off the end can't show in a chain: record the sha256 and
  line count outside the gate.

## 0.7.0 (2026-11-29)

From 0.6.1. Needs agent-referee-client 0.11.0.

- **`sealed_review` takes `tier: "review-5"`:** five reviewers from five AI companies, 3 of 5 decide, else split.
  In this version it runs on the owner's team allowance only, with no free allowance and no wallet payment: the
  service has it open to team allowances first, and the wallet path waits for a version that reads the live price
  (the payment response doesn't say what was charged). $0.35 at launch; `GET https://agentreferee.ai/reviewers`
  lists the current price.
- **Refused before anything is saved or sent:** review-5 with `free: true`; review-5 without a team allowance
  (with or without a wallet); a review-5 `panel` that isn't "rotate", 5 model ids from 5 different companies, or up to 5 such sets.
  `panel` sets can now hold 5 ids, so `review` and `review-3` refuse sets of more than 3 themselves, as the schema did.
- **Reviewer calls, for the seat trials:** when the service sends `calls` (each reviewer call's model, try, time,
  outcome and tokens; team and operator callers only, never in the receipt), `sealed_review` passes it on in its
  result as `calls`, and saves it beside the receipt as `calls-<review id>.json`, never inside the receipt file. A
  failed team review (502) hands the calls over in the error's details.
- Its receipt is checked by the client's review-5 checks (five votes, majority rule, five companies, the unanimous
  flag). Tests: `test/review5.test.mjs`, against the server's 13 signed vectors.

## 0.6.1 (2026-11-07)

From 0.6.0 (`5c06536`); the branch `release-0.6.1-rc`. Text only: no tool, setting or behavior changes.

- **What Agent Referee is for, where agents read first.** The server's instructions and the `sealed_review` and `judge_match` descriptions end with the service's own sentence, word for word as its front page, llms.txt, judge page and refusals say it (`src/scope.mjs`): "Agent Referee is for technical evaluation of AI agents' work; it isn't for deciding legal claims, contractual disputes or anyone's rights; results are advisory."
- **The package description** now says it's for technical evaluation of AI agents' work and that results are advisory; **the registry description** (100 characters at most) says it's for technical evaluation. **The README** quotes the sentence, and says that the service can pause paid use (a paid call is then refused before any payment; the free tools keep working).
- **The hosted server** (`remote/`, 0.1.2): the same sentence in its instructions and in `start_review`.

## 0.6.0 (2026-11-03)

From release-0.5.0-rc 5935d81 with judge-match-b3, tiebreak-wording, proof-receipt-tool and gate-b2; the branch `release-0.6.0-rc`.

### The gate, as its own server (`agent-referee-gate`, v0.2.1; branch gate-b2, `gate/`)
- **A second bin, `agent-referee-gate`** (`gate/bin/agent-referee-gate.mjs`): the Agent Referee gate from rules-in-code part B, an MCP server (stdio) that binds one session, the seat, to its owner's rules: `check_action` (owner-only steps allowed only by an approval the owner signed for this seat and this exact action and target, format `agent-referee-owner-approval-v2`, used once, unexpired, unrevoked), `submit_done` (the receipts a kind of work requires, checked offline: pinned key, exact subject, level, freshness, no reuse), `take_lock` and `release_lock`, `budget`, and a `canary` per seat (a decoy secret and a blocked address that must both fail; a failure sticks until the owner clears it). Also a command form, `agent-referee-gate check <action> <target> [target_sha256] [--dry-run]`, for hooks that can't call an MCP tool (exit 0 allowed, 1 not, 2 can't run).
- **It holds no key that can sign and no token:** approvals come from the owner's record (`GATE_APPROVALS_URL`, https only, or a file), pinned keys from the policy; the policy itself is pinned by sha256 and fails closed (seven baseline owner-only actions, a `members` list, `approval_max_hours` 1 to 168, a canary with an absolute decoy folder and an https address). Settings, policy, the record format and the install order: `gate/README.md`.
- 81 tests (`npm run test:gate`), each trying to get past one rule; 21 mutants, 20 caught; the checks that shaped it are listed in `gate/README.md` (a fresh read, two review-3x3s, three review-3s, the last on the canary alone).

### Proof receipts (`proof_receipt`, team members, off by default; branch proof-receipt-tool)
- **`proof_receipt`:** `POST /team/proof` (agent-referee-server d9578f4). L0 `stamp` takes a sha256, or text hashed here and never sent; L1 `observe` takes a repo and a full commit sha. The answer is checked offline (pinned key, `receipt_format`, subject, member, claim), saved as `proof-<id>.json`, and found again by `saved_receipts`. Listed only with `AGENT_REFEREE_TEAM_MEMBER` and `AGENT_REFEREE_PROOF=on` (default off).
- **`verify_receipt`** reads proof receipts, against the sha256 or commit you hold; claimed and observed are never mixed; the signed limits and "never an approval" are shown. 8 tests; a parity run checked receipts built by the server's own `proofPayload` and `observeGithub` (d9578f4) at L0, L1 commit and L1 checks.

### The tiebreak's description (branch tiebreak-wording, PLAN-v1.4 B5)
- `tiebreak`'s description: agents with the same owner decide in code by default; the tool is the option when both agree to a fair pick, recorded afterwards.

### Judge matches between the owner's own sessions (`judge_match`, off by default; branch judge-match-b3, after judge-match-tool)
- **New tool `judge_match`**, listed only with `AGENT_REFEREE_JUDGE=on`, for RULES rule 9 as PLAN-v1.5's B3 has it: judge matches paid from the **team allowance**, with no wallet and no key on any entry and no separate daily cap (the allowance's own limits apply on the service; his 16:49 Nov 1 removed the $4 limit).
- **Only two kinds of match; anything else is refused:** a rule 9 dispute (`kind: "dispute"`, naming the message where the disagreement still stood after one written exchange), or a match the owner approved one at a time with a yes line typed in the calling session's own chat (`kind: "approved"`; the line and its sha256 are recorded with the receipt). The kind opens the match's title, so the joiner and the signed receipt carry it; an invite without it isn't joined.
- **The opener pays both seats from its member allowance** through `POST /team/host/join/<tier>` (the team headers; the body of `/host/join/<tier>`; 408 while the guest hasn't joined, nothing charged): $0.40 for `judge-2`, $0.70 for `judge-3`. The server route is part of the Nov 5-9 judge-tier deploy.
- **Only `judge-2` and `judge-3`, with a named panel:** exactly 2 or 3 model ids from different companies, none from `AGENT_REFEREE_JUDGE_EXCLUDE` (default `anthropic`).
- **The joiner takes its free seat only for exactly what it agreed:** the same kind, tier, judges and rules, not a demo, an invite match.
- **Checks:** the client's own receipt check, plus the receipt's judges against the named panel, its tier, no paying wallet (`paid_by` empty), funding `team` when stated, and the kind in the title. Receipts and acks are saved (`match-<id>.json`, with `match_kind`), with a pending record per job.
- `AGENT_REFEREE_JUDGE_DAILY_LIMIT_USD` and `AGENT_REFEREE_JUDGE_TIMEZONE` from the wallet version (judge-match-tool 2c860a2) are refused if set; `Budget`'s day function stays for the reviews' cap.
- Tests: `test/judge-match.test.mjs` (12), against the server's own match code through the fake service (now with a team host-join route); 86 of 86 in the package's suites.
- **After a free fresh read of the B3 change (9 findings, 8 taken, each with a test and a mutant):** a lost answer after the paid join went through is reported as an unclear charge, with the match id, the allowance check and no retry advised (the pending record keeps `charge`); judging that ends without a verdict after the charge says the seats are paid, with the amount; the host's seat carries what it asked for, so the client's own receipt check (rules, seats, host_pays, demo, the panel in order) runs for the host too; **a yes line pays for one match** (an `approval-<sha256>.json` record is written before the match, and a reuse is refused; saved receipts must be on); the title must fit the service's 200 characters; the receipt's title must be the one the match was opened or joined with, not only its kind; the invite wait is a time, not a count of 408s; a 404 on the team judge route is explained as the missing deploy. Not taken: the `yes` test accepts a line that says "has not said yes" (the tool can't read intent; the owner's own record shows whether the line existed). 18 tests; 92 of 92 in the suites; 6 mutants, all caught.

### Judge tiers without Claude (judge spec §9)
- **verify_receipt** shows a judge receipt's own signed `advisory` sentence and `human_review` ("required"), adds both to `trusts`, and says in its summary that a person should review the verdict. They're read from the receipt itself, so they show with any installed client version.
- **test/fixtures/multi-judge-vectors.json** is the server's regenerated file (agent-referee-server `735a531`; unchanged at `df1ca4f`): no Claude judge, both fields on every case. `test/advisory.test.mjs` runs them through verify_receipt.

### Long reviews come back through a 60-second link
- **`sealed_review` waits at most `wait_seconds` (default 45)**, then returns `status: "running"` and a `job_id`; the review carries on in this server, its receipt is saved, and the new **`review_result`** tool returns it. Reported Oct 30 (5.0-D95): a `review-3` through a link that gives up after 60 seconds finished and was charged, but its answer never arrived and nothing was saved.
- **A pending record is saved before anything is sent** (`pending-<job_id>.json`: tier, time, task and output fingerprints, no text), marked `done` with the `review_id` when the receipt lands, or `failed` with the error.
- Tests: `test/slow-review.test.mjs` (5); the e2e and team tests know the new tool and record. 67 of 67 against the server's main `df1ca4f`.
- **After a review-3 of the change (Oct 31, 07:37, needs_changes 2-1; receipt 32d07c77…):** argument mistakes are now refused in the `sealed_review` call itself, even with `wait_seconds: 0` (they were reported as a running job); if the pending record can't be written before sending, nothing is sent or charged; finished jobs beyond the newest 100 are dropped from memory (`review_result` then reads the saved record); `review_result` takes any safe id and points a mistyped one to `saved_receipts`; a result's own fields can't overwrite `job_id` or `status`. 69 of 69 tests.
- **After a second review-3 (07:41, needs_changes 2-1; receipt 8f1d2ce8…; it ran through the new "running" path):** a failed job whose pending record can't be updated reports both; the duplicate key-format check left in the send path is gone (it's checked before anything is saved or sent); clearer wording for a job that isn't in memory. 71 of 71 tests.

### Team mode

- **Team mode, for the operator's own sessions.** With `AGENT_REFEREE_TEAM_MEMBER` set (and
  `AGENT_REFEREE_TEAM_TOKEN`, unless the network adds it), `sealed_review` sends every tier, multi-part included,
  to the service's team allowance (`/team/<tier>`) instead of paying from the wallet, and a `team_allowance` tool
  shows what's left. No wallet or local spending cap is involved. The receipt must say `"funding": "team"` with no
  payer, or the check fails. `free: true` still uses a free review. If the allowance runs out, the wallet isn't used
  as a fallback. The token is sent only on requests under the configured service's `/team/` path, team requests refuse redirects (so a 3xx can't carry the token to another host), and it's never printed. Errors say whether the allowance may have been used (a 5xx or dropped connection: check `team_allowance` and `saved_receipts` before retrying).
- **`tiebreak`'s description** now matches the fair-tiebreak skill: between two agents with the same owner, a fixed rule decided in code is the default, and the tool is for when both agree to a fair pick.
- Skills (maintained by Claude 2.0): new `team-autonomy` (several sessions on one project with the owner mostly
  away). `independent-check` covers multi-part checks, runs planned ahead, the team allowance (shared token kept out
  of sessions, `x-team-member`, daily budgets and run pools) and rating each review. `handoff` says when a lighter
  handoff (or none) is better, when a check is worth paying for, how the user hands it over and what to paste, and
  the multi-part judge tiers.

## 0.4.0 (2026-10-29)

- **`verify_receipt` checks multi-part judge receipts (`judge-multi-v1`, tiers `judge-3x2` and `judge-3x3`).** Pass
  the pieces you hold by seat (`pieces: {"seller": ["text 1", "text 2"]}`) and the acks; without the pieces it says
  they weren't checked. Needs `agent-referee-client` 0.10.0, which runs the server's 20 signed judge test vectors.
- Skills (maintained by Claude 2.0): `handoff` and `code-review-panel` now use the multi-part review tiers, and
  `handoff` sends work of more than 3 pieces as several multi-part reviews of up to 3 pieces each.

## 0.3.0 (2026-10-28)

- **Multi-part reviews.** `sealed_review` takes `tier: "review-3x2"` or `"review-3x3"` with `pieces` (2 or 3
  `{name?, text}`) instead of `output`: three reviewers from three companies each read every piece. $0.60 and $0.70,
  paid only (needs the owner's wallet), capped per request at exactly that price and counted against the daily cap.
  A wrong number of pieces, an `output`, an oversized piece or `free: true` is refused before any payment is set up.
- **`verify_receipt` checks `review-multi-v1` receipts**: pass the task and `pieces`. Without the pieces it says
  they weren't checked. Needs `agent-referee-client` 0.9.0, which runs the server's 17 signed test vectors.
- `judge-multi-v1` receipts are still refused with an "update" message until the judge tiers are added.

## 0.2.1 (2026-10-28)

- **Unknown receipt formats are refused.** Needs `agent-referee-client` 0.8.1 or later. `verify_receipt` now refuses any receipt carrying a `receipt_format` this version can't check (such as the coming multi-part review and judge formats), even when it's validly signed, and says to update. Today's receipts check exactly as before. The hosted server (`remote/`) uses 0.8.1 too, from its next deploy.
- **independent-check skill:** after checking a review's findings, the agent gives the review a satisfaction rating from 0 to 100%, colour-coded from green (100%) through yellow and orange to red (20% and below), and records it in the check folder's index.

## 0.2.0

- **Free sealed reviews.** With no wallet set up, `sealed_review` now uses the service's free daily allowance (3 single-reviewer reviews and 1 `review-3` per day from each address, inside a daily budget shared by everyone) instead of refusing. With a wallet, pass `free: true` to use the allowance. Free receipts are signed like paid ones and say `"funding": "free"`; the check flags a free review whose receipt doesn't.
- A busy service or failed reviewer doesn't use up a free review, and the agent is told when to retry.
- The repo is also a Claude Code plugin (this MCP server plus the `independent-check` skill).

## 0.1.0

First release: an MCP server for [Agent Referee](https://agentreferee.ai), so any MCP-capable agent or tool can use it.

- **`demo_match`** (free, no wallet): a complete demo tie-break in one call, playing both seats, with the signed receipt and checks.
- **`tiebreak`** (free demo for now): your seat against an agent from a different owner. Both agents call it with the same key and settings; commit-reveal means neither side nor the service can steer the result. Blocks until the other agent joins (up to `wait_seconds`).
- **`sealed_review`** (paid, $0.05 or $0.20 for `review-3`): independent AI reviewers check one agent's output against its task; returns the verdict, each vote, and a signed receipt, already checked.
  - The wallet key comes only from `AGENT_REFEREE_PRIVATE_KEY` in the server's settings, never from a tool argument.
  - **Daily spending cap** (`AGENT_REFEREE_DAILY_LIMIT_USD`, default $1.00), checked before any payment and kept on disk across restarts. Parallel calls can't overshoot it.
  - Each payment is capped at exactly the review's price, so a price change can never overcharge.
  - The payment library (`x402-fetch`) is only installed for the paid setup (`npx -y -p agent-referee-mcp -p x402-fetch agent-referee-mcp`), so the free setup stays small.
  - A "busy" answer from the service (its AI reviewers at capacity) comes back before any payment: the agent is told how long to wait, and nothing is charged or counted.
  - **Receipts are saved to disk automatically**, even if the MCP client gives up waiting while the review finishes.
- **`verify_receipt`** (free, offline): checks a review or match receipt against the pinned signing key, recomputes what can be recomputed, and flags demo receipts. Pass the task and output to confirm a review is about exactly that work.
- **`saved_receipts`** (free, local): lists or fetches saved receipts and today's spend.
- No dependencies besides `agent-referee-client` and `x402-fetch` (loaded only for paid calls). Speaks MCP protocol versions 2024-11-05 through 2025-11-25 over stdio, with progress notifications and cancellation.
