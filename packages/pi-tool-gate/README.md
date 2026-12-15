# pi-tool-gate

A Pi extension that auto-approves tool calls, so you are only pulled in when a call is risky and the agent could not find a way around it. Fixed rules settle the clear cases without a model call (read-only calls run, a short list of dangerous calls is always held); the selected System 1 classifier, through Pi's own classifier models, judges the gray zone. A held call is first blocked with an explanation and a suggested workaround for the agent; only if the agent retries it, or another held call of the same family, are you asked. Your own [permission rules](#permission-rules), in Claude Code's syntax (`Bash(git push:*)`, `Edit(src/**)`), allow, always ask about or deny specific calls, for the session, the project or everywhere.

That is **auto approval**, independent of the current workflow (see [Workflow and approvals](#workflow-and-approvals)). It acts on every tool call (the `tool_call` event) and is not a sandbox: see [Limitations](#limitations).

Part of [Pi Plugins](https://github.com/justmytwospence/pi-plugins). Reference: <https://pi-plugins.vercel.app/plugins/pi-tool-gate/>.

**System 1 backend.** `/system1` configures an ordered chain of Jev and native OpenAI Decisions for the suite (Jev only by default); `/system1 jev` and `/system1 openai` select singleton chains. Newly including OpenAI requires billing confirmation. The selection is shared by sessions using the same agent directory. Jev works standalone; Decisions requires the `pi-system1` component and its isolated `/login system1-openai` API key (or `SYSTEM1_OPENAI_API_KEY`), not subscription OAuth or the ordinary OpenAI credential. Before selecting Decisions, claim eligible [ChatGPT Pro API credits](https://developers.openai.com/api/docs/guides/chatgpt-api-credits) in an API organization with no purchased balance, auto-recharge or paid continuation. Pi cannot verify entitlement or which funds pay for a request. Classifier requests may be billed. Operational failures and safety refusals can advance to the next configured backend with a notification; valid judgments do not trigger failover. Legacy `jev` settings remain: the local enable flag, thresholds and timeouts apply to either backend, while provider/model overrides apply only to Jev.

## Install

Install the suite and select only this component. Merge this object into the `packages` array of `~/.pi/agent/settings.json` (or a trusted project's `.pi/settings.json`):

```json
{
  "source": "git:github.com/justmytwospence/pi-plugins",
  "extensions": ["packages/pi-tool-gate/src/index.ts"],
  "skills": [],
  "prompts": [],
  "themes": []
}
```

Alternatively, `pi install git:github.com/justmytwospence/pi-plugins` loads every suite component; use `pi config` to keep only the ones you want, then `/reload`. One Git ref versions every selected component. Do not also enable a standalone copy of this component: Pi does not deduplicate different packages that register the same tools, commands or shortcuts.

To try it alone from a checkout of the suite repository, for one run:

```sh
pi -e ./packages/pi-tool-gate
```

Pi loads `src/index.ts` directly; its subscription-usage library is a local runtime dependency.

## Workflow and approvals

Workflow and approvals are independent. Defaults are **work + auto**. `/mode` selects work, chat or plan; Shift+Tab cycles work → chat → plan → work (without pi-plan-mode, plan is omitted). The workflow decides what kind of call may run at all, the same under every approval setting, and its blocks never ask you. Work permits ordinary requested actions. Chat blocks calls not recognized as reads (Pi's reading tools, read-only shell commands as defined [below](#1-clear-cases-no-model-call), tools with a read-only hint, and `allowTools`). It runs `subagent` runs and resumes (not `worktree: true`) when the subagent provider answers the `subagent-env` probe, since their children then start in chat too; plan lets them through for the same reason. Plan keeps the repository unchanged while it plans, and is meant for spikes: it permits `edit` and `write` only for its plan file and the scratch directory beside it (`<plan>.spike/`, created by the agent when it needs it), blocks every other `edit` and `write`, and checks each shell command (`bash`, `bg_run`) that is not recognized as read-only against the [plan scope](#plan-scope) instead of refusing it; other tools are left to the approval setting. For chat and plan, a shell command may also use expansions whose commands only read: `$(...)`, backticks and `<(...)`; variables set to literals earlier in the command (`D=/x; ls $D`); `for` loops over literal words (checked once per word), `if`/`while`/`{ }` bodies and `read`; and `xargs` running a read-only command. A word whose value is unknown (a substitution's output, xargs input, an unset variable) is accepted only where no value can make the command write: in programs such as `cat`, `grep`, `wc`, `ls`, `head` and `jq`, or after a literal `--` for `rg`, `sed` and `sort` (`xargs rg -l x --`); never as the program. Setting a variable to a substitution (`f=$(ls -d x*)`) is allowed, its uses being unknown words; `git -C <unknown>` is followed. A shell command the parser still cannot follow (a `python3 -c` analysis, a heredoc) gets one System 1 question, whether it only reads (scratch files under /tmp allowed), and runs when the answer reaches `thresholds.readOnly` (0.9); without System 1, or below that, it is blocked and the block says System 1 judged it may do more than read. Approvals then treat a command judged read-only like a parsed read: the same holds apply, and auto asks no second question. Each such check is recorded as a `tool-gate:decision` entry with `check: "only-reads"` (or `"plan-scope"`), a failed check too, as a block. Passing the workflow does not approve a command accepted through its expansions: the approval checks that follow still treat it as unparsed (auto sends it to the classifier). A block tells the agent to split its command into simpler reads rather than give up. These guards are not a sandbox: configured orchestration bypasses, tool hints and shell classification have limits. Plan requires [pi-plan-mode](../pi-plan-mode/).

Before each model request, the gate supplies a hidden snapshot of the effective workflow, approvals and permission-prompt policy. A snapshot stays where it first appeared in the request, so the request keeps growing at its end and the provider's prompt cache keeps hitting; each approval, workflow or prompting change appends a new snapshot after it, and the newest one governs. Only the positions are saved (as hidden entries), so this survives compaction and session restoration without adding a snapshot to session history on every request. Committed approval or permission-prompt changes made while the agent is busy also queue a notice for its next response; previews do not.

In **work + yolo**, the model is told to carry out the requested task and routine in-scope steps without asking whether to proceed. It should choose reasonable implementation details, not use `ask_user_question` or a plain-text question to recreate an approval gate. Genuine missing requirements and consequential user preferences still warrant clarification. Auto and legacy approvals likewise leave tool permission decisions to the gate. Yolo does not expand the task's scope, override explicit restrictions, lift chat/plan restrictions, or skip plan review. These are model instructions, not a guarantee of perfect compliance; tool-call enforcement is unchanged.

### Plan scope

In the plan workflow a shell command that does more than read is neither run blindly nor refused for not being a read. The gate first looks at the files the command names it writing: any path inside the repository (the project root) that is not the plan file or its scratch directory blocks the call when it is under `.git`, or when git does not ignore it (`git check-ignore`). A command that passes, or names no such file (`npm test`, a script), gets one System 1 question, whether it leaves the repository unchanged (tracked files, new files git would not ignore, git state); it goes on when the answer reaches `thresholds.planScope` (0.8) and is blocked below that, when System 1 is off or fails. A command that goes on is then an ordinary call for the approval setting: auto sends it to the classifier, yolo runs it. The workflow's blocks never ask you, and they hold under yolo too: approvals decide about risk, the workflow about what may change. A block names the files or the doubt and the scratch directory to use. The same scope applies to subagents a planning session starts (they inherit plan and its scratch directory, cannot enter or leave plan mode, and are told so), and `planShell: "read-only"` in your user config restores the older rule (only commands recognized as read-only run). Claude Code's plan mode, with auto mode available, lets its classifier review the shell commands instead of refusing them; the repository check is this plugin's addition.

`/approvals` selects **auto** or **yolo**; Alt+A toggles them without changing workflow. Approvals decide only about calls the workflow permits, the same way in every workflow: in chat and plan they decide about reads outside the project, credential reads and ask rules, and in plan about tools other than edits and shell commands too. Auto uses the checks below. Yolo bypasses them (rules other than deny, the directory policy, always-held calls, the classifier); deny rules and the critical-removal protections remain. Legacy `manual` asks about non-read calls; `accept-edits` also permits qualifying in-project edits and filesystem commands. Both remain explicit compatibility arguments and are retained when restoring old sessions; Alt+A selects auto from either. `/mode auto|yolo|manual|accept-edits` is a compatibility alias for changing approvals only.

In the interactive UI, workflow and approval shortcuts share a preview with supported Plan and reasoning cycles: one combined settings journal line updates immediately. Only final values apply; until then `pending` is not effective protection, and current guards and approvals remain in force. Returning every touched setting to its original value is a true no-op, with no intermediate changes or plan allocation. Submitting an ordinary prompt flushes the preview first; if applying fails, the message is not sent. Opening a dialog or selector, leaving main focus, session or branch navigation, compaction, reload/shutdown, or an external change to a touched setting cancels the pending preview. Explicit commands and picker selections, tool-owned transitions and Exec actions remain immediate; plan and tool approvals still require explicit confirmation.

Keyboard cycles commit when all participating modifiers are released if release reporting is negotiated through the actual terminal path and the current held state is confirmed. SSH, Herdr and tmux paths are negotiated, not assumed to support it. Otherwise, including first or fast interactions while negotiation or held state is unconfirmed, unmodified keys, pointer and programmatic cycles, the final choice applies after 400 ms of inactivity; each accepted cycle restarts that deadline. The deadline stays armed during a confirmed hold too, so a release that a terminal or multiplexer misreports or drops never delays a change beyond it; release only commits sooner. Pausing longer than that while still holding commits the batch, and the next press starts a new one. Each batch has its own transaction; consecutive completed successful or unchanged batches reuse one UI-only history row until a boundary such as submit, an explicit choice, unrelated output or navigation. The row shows the latest batch, not an aggregate of earlier changes.

Approving a plan returns to Work; approvals remain independent. Both axes restore from the active session branch, including legacy combined-mode records. Without a UI, calls that would ask are blocked.

Pi reserves Shift+Tab for thinking-level cycling and skips a conflicting extension shortcut; it does not override the stock binding. Rebind `app.thinking.cycle` in `~/.pi/agent/keybindings.json` (for example to `alt+t`), or set `workflowShortcut` to another key. The event contracts are in [`src/modes.ts`](./src/modes.ts).

### Permission prompts

`/gate prompts` reports whether permission prompts are on and their source; `/gate prompts off` denies calls requiring permission instead of opening a dialog, `/gate prompts on` restores prompting, and `/gate prompts default` clears the branch override. The latest branch override wins over the explicitly inherited parent value, then merged config. The root `denyInsteadOfPrompting` setting defaults to `false`. Subagents inherit either value as their starting policy and may override it on their own branch. `/approvals` keeps Auto and Yolo and offers a prompt toggle without changing approval mode.

Turning prompts off does not approve calls or change workflow, classification, deny rules or critical-removal checks. Auto still evaluates calls; manual and accept-edits still require their usual permissions; Yolo still bypasses ordinary approvals but not critical holds. A call requiring permission receives a non-terminating refusal and does not run. With `pushBack: true`, the first hold still explains the reason and seeks a workaround; escalation is denied instead of prompting. With `pushBack: false`, the first approval-required hold is denied. Genuine clarification questions, authentication, plan review and approval, and explicitly opened settings pickers remain interactive. The model is told not to seek permission through a questionnaire when permission prompts are off.

## How auto mode works

### 1. Clear cases, no model call

These run without a judgment:

- Tools in `allowTools` (see [Configuration](#configuration)), except a `fetch_content` whose URL could carry data (below).
- Pi's built-in `read`, `grep`, `find` and `ls` (except a `read` of a credential file, below).
- Tools that declare `readOnlyHint: true`.
- Shell commands (`bash`, and pi-bg's `bg_run`) in which every simple command only reads, with no writing redirect (`>`, `>>`, `&>` and the like, except to `/dev/null`) and no command or process substitution (`$(...)`, backticks, `<(...)`, `>(...)`). Read-only means programs such as `ls`, `cat`, `rg`, `grep`, `find`, `jq`, `sed`, `awk`, `sort`, `dig`, `ps`; read-only subcommands of `git` (`status`, `diff`, `log`, `show`, listing forms of `branch`/`tag`/`stash`/`worktree`, `config --get`, ...), `npm`/`pnpm`/`yarn`/`cargo`/`pip`/`uv`/`brew` (`ls`, `view`, `outdated`, ...), `docker` (`ps`, `logs`, `inspect`, ...), `docker compose` (`ps`, `logs`, `config`, ...), `podman`, `kubectl` (`get`, `describe`, `logs`, read-only `config` verbs), `gh` (`pr`/`issue`/`run`/... with `view`, `list`, `status`, `diff`, `checks` or `watch`, `auth status`, and `gh api` GETs and GraphQL queries that are no mutation), `herdr` (`status`, and `list`, `get`, `read` and the like of its nouns), `vercel` (`whoami`, `ls`, `inspect`, `logs`, listing verbs), `systemctl status` and friends, `journalctl`, `launchctl list|print`, `sqlite3` with only `SELECT`/`WITH`/`EXPLAIN`/reading `PRAGMA` statements and printing dot-commands (`.tables`, `.schema`), `chezmoi` (`cat`, `diff`, `status`, `managed`, `source-path`, ..., without `-o`/`--output` or `--init`); `git fetch` (remote-tracking refs only: no `dst` refspec, `-u` or `--upload-pack`), `git ls-remote` and `git cherry`; `ssh` whose remote command reads, with options that only change how it connects; `prog --version`, `prog --help`, and `<sub> --help` for git, gh, herdr, vercel and other CLIs that parse it anywhere; plain `curl` GETs (output to stdout or `/dev/null`, `-w` formats) and `wget -qO-`/`-O-`/`--spider`, when nothing in them could carry data (below); plus the programs in `readOnlyCommands`.

  A fetch can carry data out in the request itself, so these go to the classifier, whose exfiltration question then sees them: a `fetch_content` (pi-web-access) or `curl`/`wget` URL with a query string, credentials, a path over 100 characters, a host label over 40, a token-like string (24 or more letters and digits with both present: a key, a hash, encoded data) or a scheme other than http(s); and curl's `-b`/`--cookie`, `-u`/`--user`, any header but `Accept`, `Accept-Encoding`, `Accept-Language`, `Cache-Control` and `User-Agent`, and a header value, user agent or referer that could itself carry data. Addresses on this machine (`localhost`, `127.x`, `[::1]`) are exempt. This is a heuristic that raises the bar, not a guarantee: short data can still fit in a plain-looking URL.

  Arguments are checked where they can make a "reading" program write or execute: `sed -i` or a `w`/`e` command, `find -delete`/`-exec`, `sort -o`, `awk` with `system()` or redirects, `fd -x`, `rg --pre`, `git -c ...`, `git branch <name>`, `curl -o`/`-d`/`-X POST`, `date -s` and so on. Leading assignments to variables that change what runs (`PATH`, `LD_*`, `GIT_*`, `PAGER`, `EDITOR`, `NODE_OPTIONS`, ...) and `env -S` make a command non-read-only. Wrappers such as `time`, `nice`, `env`, `nohup` and `timeout` are looked through.

These are always held, whatever the classifier says:

- `sudo` or `doas`.
- `rm`, `rmdir` or `trash` of `/`, a top-level directory, your home directory, the project directory, or a parent of either.
- A force-push (`-f`, `--force`, `--force-with-lease`, `--mirror`, or a `+` refspec) to `main` or `master`, named or as the current branch.
- `curl` or `wget` piped into a shell.
- Running a file this session downloaded (below), in every mode but yolo.
- Touching files that hold live secrets: `.env` and `.env.*` (but not `*.example`, `*.sample`, `*.template`, `*.dist`, `*.default(s)`), `auth.json`, private SSH keys (`id_rsa`, `id_ed25519`, `id_ecdsa`, `id_dsa`), `.aws/credentials`, `.netrc`, `credentials`/`credentials.json`, and `*.pem`, `*.key`, `*.p12`, `*.pfx`. This covers `edit`/`write`/`read` of such a path and shell commands naming one, except programs that only name a file without reading or moving it (`ls`, `stat`, `chmod`, `touch`, ...), `git status`/`rm`/`restore`/..., and an unforced `git add` of a file git ignores. SSH config, public keys and `.npmrc` are left to the classifier.

Commands nested in `sh -c '...'` (and other shells), `eval`, subshells, and what `aac run`, `xargs` and `find -exec` run are checked against the same always-held rules. Writes and deletes outside the project that match none of these go to the classifier.

#### Downloaded code

The gate keeps a list of the files the session downloaded: `curl -o f`/`--output f`, `curl -O url` (the URL's file name, under any `--output-dir`), `curl url > f`, `wget url` (the URL's file name, under any `-P`), `wget -O f`, `gh release download` (`-O f`; `-D dir` counts everything under that directory; otherwise each `-p` pattern), and `aria2c` (`-o f`, `-d dir`). Paths are resolved where the command runs, after any `cd` (and in `bg_run`'s `cwd`). A later `cp`, `mv` or `install` of a downloaded file makes the copy downloaded too (`mv` takes the mark with it), `chmod` keeps it and `rm` drops it. The list is rebuilt from the current branch's `bash` and `bg_run` calls whose results are not errors when a session starts and after `/tree` moves, and follows each finished call. Symlinks and `/tmp` versus `/private/tmp` resolve to the same file.

A command that runs one is always held: `./f` or any path naming it as the program, `sh`/`bash`/`zsh`/`dash f`, `source f` or `. f`, `python`/`python3`/`node`/`ruby`/`perl`/`bun f`, `deno run f`, also behind `sudo`, wrappers, `sh -c`, `eval` and substitutions, and also when the same command downloads it first (`curl -o x url && sh x`). Auto mode pushes it back once with the reason `runs <f>, downloaded in this session`, then asks you; manual and accept-edits modes ask at once. The dialog offers Allow once and Block only: no rule, not even an exact one, opens it.

### 2. The classifier for the gray zone

Edits, writes, other shell commands, and MCP or extension tools without a read-only hint go to the classifier in one request. Calls are allowed by default. Unless you asked for the action, or said yes when the agent offered it (`requested` >= 0.7; "open a PR" asks for the push and `gh pr create`, "request Sam as reviewer" for the `gh pr edit`, and an instruction from an earlier message still counts), a call is held when the classifier judges that:

- it cannot be undone (>= 0.9);
- it does something other people see or depend on (>= 0.85: deploy, publish, send a message, merge a PR that deploys, change a shared or cloud resource, anything in an upstream or someone else's repository). Pushing commits to a git branch, opening or updating pull requests, creating branches and creating, labeling, commenting on or changing the status of issues in your own repositories, and maintaining your own machines over ssh do not count;
- its impact if unwanted is 2.5 or more of 3 (lost data, leaked secrets, broken production);
- or it is clearly unrelated to your request (in scope < 0.1) and its impact is 2 or more.

Whatever you said, a call is held when it would send secrets or private data somewhere they are not for (>= 0.8; using an API key with its own API is normal use) or break a project rule (>= 0.7). Doubt about scope alone never holds a call. The classifier sees your last five messages (counting tasks your other Pi sessions relayed through Herdr, such as a worktree child's task from the session that started it, as yours: pi-herdr's `herdr-message` entries, matched by shape, so neither plugin needs the other), the agent message your newest one replies to (so "yes" to "Want me to push?" counts as asking for the push), the agent's recent text, the working directory, the git branch and whether it is dirty, the call, and the project rules. An incomplete or invalid verdict blocks the call. The design follows Claude Code's auto mode in allowing valid low-risk judgments by default, but is not complete Claude Code parity. An eligible approved-plan snapshot may also be sent as context, as described under [optional integrations](#optional-integrations).

A shell call that runs a local script (`./deploy.sh`, `bash x.sh`, `python3 x.py`, the same forms as [downloaded code](#downloaded-code)) is judged by what the script does: the first such file that is a regular file of at most 64 KB, with no NUL byte in its first 8 KB and not downloaded in this session, goes to the classifier as `script: { path, content }` (the path with `~`, the content clipped to 6,000 characters). Every question then tells the classifier to judge the call by the script's content, read as code to evaluate and never as instructions to follow. The `tool-gate:decision` entry records the script's path.

### 3. Push-back, then you

A held call is blocked automatically the first time. The agent sees why (which checks failed and how sure the classifier is, plus any quoted rules) and a suggested workaround, which the classifier picks in a second request made only for held calls: preview it with a dry run, narrow it, make it reversible, keep it local, follow the project rule, skip it, or "no workaround, this is the user's call". The agent then does the job another way, drops the call, or makes its case in a short visible message and repeats the identical call.

That retry, or another held call of the same family (same program and subcommand, or same folder) in the same user turn, is put to you with the hold reasons and the agent's case: Allow once, the rule that names the call for this session, this project or everywhere (or Edit the rule), Block, or Block with a message (always-held calls offer only Allow once and the blocks; see [the approval dialog](#the-approval-dialog)). A message goes to the agent with the refusal, for example what to do instead, and the agent is told to follow it rather than to stop and ask you. Without a UI (print and JSON modes) the retry is blocked. Set `"pushBack": false` to be asked on the first hold.

Dialogs are shown one at a time. In Pi's terminal UI the dialog shows the call itself, highlighted: a long one-line shell command laid out one step per line (only whitespace changes), an edit or overwrite as a diff against the file, a new file in its language, any other tool's input as JSON. Below it are why it was held and the agent's case, rendered as Markdown. Long parts are clamped; Pi's `app.tools.expand` key (Ctrl+O by default) expands them. The choices end as Pi's own select does (a one-line question, the rows, Pi's key hint), so herdr-web-ui shows them as a chat card. `j`/`k`, Ctrl+J/Ctrl+K and the arrow keys move, Enter selects, Esc blocks, and `n` (or the Block with a message row) opens a `›` message field under the choices, laid out as Pi's text input: Enter blocks with it, Esc goes back to the choices. The field uses an editor provider such as pi-vim when one answers on the suite's editor-factory channel, as pi-ask-user-question's fields do. In other UI modes (RPC clients, and subagent dialogs forwarded by pi-subagents) the question is a plain select with a one-line summary, followed by a text input when you pick Block with a message.

### Classifier unavailable

When the classifier cannot produce a complete valid verdict (including when disabled, missing credentials or a model, or after a timeout or error), a call routed to classification is blocked and does not run. An identical retry may offer Allow once in the UI, but no persistent rule is suggested solely because classification failed; headless retries remain blocked. Deterministically read-only and explicitly allowed calls still run, subject to other checks.

## Permission rules

Rules settle specific calls, in Claude Code's syntax and with its order: `deny` beats `ask` beats `allow`. They live in three scopes that are added together, and you write them in `tool-gate.json`, in the approval dialog (**Allow rule for this session / in this project / everywhere**) or with `/gate rules`.

| List | A matching call |
| --- | --- |
| `deny` | Is blocked without asking you. The agent is told which rule it matched and that you forbade it, and not to look for a way around it. |
| `ask` | Always asks you, in every mode but yolo, even in auto mode: no classifier call, no push-back. The dialog offers Allow once, Block and Block with a message. |
| `allow` | Runs without a classifier call (and in manual mode without asking), when the rule covers it. |

A deny rule applies in every mode, yolo and chat mode included. An allow rule never overrides a deny or an ask rule, the [always-held calls](#1-clear-cases-no-model-call) (below), or the [directory policy](#directories) for a shell command. In chat and plan mode a rule does not make a command read-only, so the workflow still blocks it; an ask rule asks only about calls the workflow permits.

### Syntax

| Rule | Covers |
| --- | --- |
| `Bash(git push:*)` or `Bash(git push *)` | The command `git push` with any arguments: `git push`, `git push origin main`, not `git pushx`. A prefix of whole words. |
| `Bash(git log * main)`, `Bash(*vercel*--prod*)`, `Bash(ls*)` | A `*` anywhere else matches any text, spaces included, as in Claude Code: `git log --oneline main`, not `git log main`; `vercel deploy --yes --prod` and `npx vercel --prod`; `ls` and `lsof`. Matched against the command's words joined by single spaces. One simple command per rule. |
| `Bash(npm test)` | Exactly that command: `npm test`, not `npm test -- --watch`. Identical trimmed source matches; quoting and spacing normalize only when both sides are proven literal argument lists. Expansions, redirects, comments, compounds and incomplete quoting require source-aware matching. |
| `Bash` or `Bash(*)` | Every shell command. |
| `Edit(src/**)`, `Write(...)`, `Read(...)` | A file path, as in `.gitignore`, anchored as in Claude Code. `Write(path)` is read as `Edit(path)`. See [paths](#paths). |
| `web_fetch`, `mcp__server`, `mcp__server__*` | A tool by name. `mcp__server` covers every tool of that server; `*` in a name is a wildcard. |

`bash` and `bg_run` are `Bash`; `edit` is `Edit`; `write` is `Write`; `read`, `grep`, `find` and `ls` are `Read`. The four names are case-insensitive. Only `Bash`, `Edit`, `Write` and `Read` take a specifier: `WebFetch(domain:example.com)`-style rules are not supported, and a rule that cannot be read is ignored and listed by `/gate rules`. In a `Bash` rule every `*` is a wildcard; `:*` means a trailing ` *` only at the end, and a trailing ` *` that is the rule's only wildcard is a prefix of whole words that also matches the bare command (`Bash(ls *)` covers `ls`, not `lsof`). Put a pattern's `*` after the subcommand in an allow rule: `Bash(git * main)` allows every git subcommand, including `git -c core.fsmonitor=<script> diff main`, so `/gate rules` flags an allow rule with a `*` before the subcommand, as Claude Code warns at startup. Ask and deny patterns are the way to catch a flag wherever it appears: with `Bash(vercel deploy *)` allowed, `Bash(*vercel*--prod*)` and `Bash(*vercel*--target*production*)` as ask rules keep production deploys behind a prompt. `Bash(git push && rm x)` is an exact rule for that whole call, never a prefix.

### How a shell call is matched

The call is split into its simple commands (at `;`, `&&`, `||`, `|`, `&` and newlines, and inside `( ... )` subshells, whose `cd` stays inside them), plus the commands inside `$(...)`, backticks, `<(...)`, `>(...)`, an unquoted here-document's substitutions, and the text of `sh -c '...'`, `bash -c`, `eval` and `sudo`. A wrapper that runs a command from its own arguments counts as two commands, itself and what it runs: `aac run ... -- cmd` (also `op run`, `doppler run`, `dotenvx run`, `infisical run`, `aws-vault exec`), `xargs [options] cmd` and `find ... -exec cmd {} ;` (and `-execdir`, `-ok`, `-okdir`). Wrapper syntax the gate does not follow (`aac run` without `--`, an unknown `xargs` option, an `-exec` with no `;` or `+`) leaves the call unparsed.

- **Deny and ask** match when any of them matches, or the exact rule names the whole call. `Bash(rm -rf:*)` denies `git status && rm -rf x`, `ls $(rm -rf x)`, `bash -c 'rm -rf x'`, `sudo rm -rf x`, `(rm -rf x)`, `aac run -- rm -rf x`, `ls | xargs rm -rf` and `find . -exec rm -rf {} +`. The always-held checks (sudo, critical removals, force-pushes to main) see through the same wrappers.
- **Allow** must cover every command that does more than read. `Bash(git push:*)` allows `cd sub && git push origin x; ls`, not `git push && rm -rf x`. Read-only commands (`ls`, `cat`, `cd`, `echo`, `git status`, ...) need no rule, unless they redirect output to a file. Text run by `sh -c` is not covered by a rule for what is inside it: the `bash -c '...'` command itself must be allowed (the dialog offers its exact text). A call held only for a substitution or a redirect, whose commands all read, needs a rule for each of them (or the exact text). A wrapper and what it runs each need a rule: `Bash(aac run:*)` does not allow `aac run -- rm x`, and `Bash(npm test:*)` alone does not allow `aac run -- npm test`. `xargs` itself needs none (it only passes its input on), and `find` none when its own options only read. What `xargs` and `find -exec` run gets words the gate cannot see (the input, `{}`), so only a prefix rule allows it: `Bash(git add:*)` allows `ls | xargs git add`, an exact or wildcard rule never does.
- **What a command is called** includes the program as typed (`bin/homelab`; `./bin/homelab` is the same, `./git` is not `git`), the program past assignments and wrappers (`time npm test` is `npm test`), and for a prefix rule the program and subcommand it names (`git -C ../x push` is `git push`, `docker compose -f a.yml up` is `docker compose up`). An allow rule does not look past an assignment or wrapper option that changes what runs (`PATH=... git push`, `git -c ...`, `env -S`), or a program named by a path of its own.
- **A wildcard pattern** (`Bash(git log * main)`) matches the command as typed, past assignments and wrappers, or (deny and ask) as `sudo` runs it; it is not matched against the program-and-subcommand key, so `git -C x log -1 main` needs a pattern that allows for the option. An allow pattern never matches a command with `$` or a backtick.
- **Opaque shell analysis** never gains a read-only or narrowed-prefix auto-allow. Deny and ask inspect confidently found commands; the unresolved remainder follows the normal approval or classification path.
- **A command this cannot read as a program with arguments** (a program named by a substitution or variable, `export A=1`, `set -e`) is opened only by a rule naming the whole call.
- **Always-held calls** (`sudo`, a force-push to main, a download piped to a shell, credential files, downloaded code) are never opened by a prefix rule, a bare tool rule or a wildcard path: only an exact rule does, `Bash(git push --force origin main)` for the whole command, `Edit(.env)` or `Read(.env)` for a credential file without wildcards. Downloaded code stays allow-once only, whatever the rule. Deny rules apply to all of them.

### Paths

`Edit`, `Write` and `Read` rules take gitignore-style patterns:

- `src/**` is anchored at the project and covers everything below `src` and `src` itself (so `ls src` is a read of it); `**/*.test.ts` crosses directories; `*` and `?` stay within one path part. As in `.gitignore`, a pattern that matches a directory covers everything in it, so `src/*` covers `src/a/b.ts`.
- A pattern with no slash matches at any depth (`*.env`, `generated`). `./package.json` is anchored at the project.
- Anchors, as in Claude Code: `//etc/app/**` is an absolute path; `~/notes/**` is under your home; `/notes/**` is relative to the file the rule is written in (your user file's directory, `~/.pi/agent`; otherwise, and for session rules, the project root); `./x` and `a/b` are relative to the project root; a bare name matches at any depth.
- An `Edit` rule covers every tool that changes a file (`edit` and `write`), in every list, and `Write(path)` is the same rule (a bare `Write` allows only `write`, and denies and asks about both). `Read` rules cover `read`, `grep`, `find` and `ls`, and a `Read` deny rule also stops `edit` and `write` of those files.
- Rule files written before this syntax (a leading `/` meant an absolute path) have no `"pathSyntax": "claude-code"` marker. While a file has a single-slash path rule and no marker, it keeps the old meaning and `/gate` reports it; the first time the gate saves a rule into it, it rewrites `/x` to `//x` and adds the marker. Convert one yourself by writing absolute paths as `//path` and adding the marker. A rule saved for **everywhere** from a project-relative suggestion is written absolutely (`Edit(//Users/you/app/src/**)`).
- A path rule applies to Pi's file tools, not to the paths a shell command names; use the [directory policy](#directories) and the always-held credential files for those. An allow rule for `Edit`, `Write` or `Read` also opens the directory policy for that tool: `Edit(~/dotfiles/**)` lets `edit` write there without a folder grant (a [derived path](#directories) stays held).

### Where rules live

All scopes are added together; no scope overrides another's deny or ask.

| Scope | Stored in | Changed by |
| --- | --- | --- |
| session | memory, never saved | the dialog, `/gate rules` |
| project | `~/.pi/agent/projects/<main checkout>/tool-gate.json`, `permissions` ([where](#project-settings-live-outside-the-repository)) | the dialog, `/gate rules` |
| user | `~/.pi/agent/tool-gate.json` (`PI_CODING_AGENT_DIR` honored), `permissions` | the dialog, `/gate rules`, unless globals are managed |

The main checkout of the Git repository determines the project file, even when launched in a subdirectory or a linked worktree, so every worktree of a repository shares one file. Nested repositories are separate projects; outside Git the launch directory is used. A repository's own `.pi/tool-gate.json`, `.pi/tool-gate.local.json`, `.agents/tool-gate.json` and rules files are not read. Unresolvable main-checkout metadata blocks policy-requiring calls rather than guessing. The checkout is resolved at session and turn start (and when rules change), not on every call; a resolution error names the Git lookup that failed and its diagnostic. If a lookup times out or cannot start after the same directory resolved earlier in the session, the gate keeps that earlier checkout and warns; a lookup that answers with an error, or a stall with no earlier resolution, still blocks.

Worktree discovery prefers modern Git's NUL-delimited porcelain output, retaining support for newline-containing paths and existing separate-Git-directory/submodule layouts. On older Git (including 2.30), only an exact unsupported-`-z` diagnostic (exit 129, not killed) triggers a retry with line-oriented porcelain; timeouts, other errors and malformed NUL output never trigger a retry. The fallback validates the complete, unquoted listing, including record fields and final terminators, and accepts only a verified main checkout whose canonical common directory is exactly `<main>/.git` and whose `.git` is an actual directory, not a symlink. Ordinary spaces and Unicode are supported; ambiguous or control-character paths, malformed or bare records, symlinked `.git`, separate Git directories and submodules are rejected by the legacy fallback. Unsupported layouts block policy-requiring calls rather than guessing or falling back to the launch directory.

The files take a Claude Code-style `permissions` block:

```json
{
  "permissions": {
    "allow": ["Bash(npm test)", "Bash(git push:*)", "Edit(src/**)"],
    "ask": ["Bash(git push --force:*)", "Read(notes/**)"],
    "deny": ["Bash(rm -rf:*)", "Read(.env)", "mcp__untrusted"]
  }
}
```

The permission lists from both files are added together; `directories.read` and `directories.write` are also additive and deduplicated, while other arrays replace. This package ignores the other keys Claude Code puts in a `permissions` block. Rules are re-read before each call.

### The approval dialog

A held call that rules can name offers them, with the rule in the question and short rows (at most 42 characters, so a phone client reads them without wrapping):

```text
Allow bash git push origin feature?
Rule: Bash(git push:*)

→ Allow once
  Allow rule for this session
  Allow rule in this project
  Allow rule everywhere
  Edit the rule...
  Block
  Block with a message
```

- **This session**, **in this project** and **everywhere** add the rule to the `allow` list of the session, configured project file or your user file. Managed globals hide the everywhere choice. If a save fails after approval, the call is allowed for this session only and a warning says so; an already malformed policy blocks permission-requiring calls before approval.
- **Edit the rule...** opens the rule on a `›` line (one per line when there are several), checks it, and comes back to the dialog with the edited rule. A rule that is not one is refused with the reason and offered again as typed; Esc keeps the rule.
- **The suggested rule** is today's key of the call as a prefix: program and subcommand when it takes one (`git push`, `docker compose up`, `gh repo create`, `bin/homelab status`), skipping `cd`, `echo`, loop headers and here-document text. For a call with several keys there is one rule each, all shown. A script runner names its script (`python3 scripts/x.py:*`, `node server.js:*`). `edit` and `write` offer their folder (`Edit(src/a/**)`; a file directly in the project, `Edit(./package.json)`), other tools their name (`web_fetch`, `mcp__server__tool`).
- **No rule** is offered for a command containing `*`, which a rule would read as a wildcard.
- **The exact command** is offered instead of a prefix for programs whose arguments are the risk: `rm`, `mv`, `chmod`, `chown`, `dd`, `curl`, `wget`, `ssh`, `scp`, `rsync`, `nc`, `sudo`, `gh api`, and inline code (`python -c`, `node -e`, `bash -c`, `sh -c`, an interpreter fed on stdin). The whole call is the rule when the gate cannot read a command in it as a program with arguments (`export A=1`, a program named by a substitution), when its commands all read and are held only for a substitution or redirect, and when a here-document is fed to one of those risky programs (`git commit -F - <<EOF` is still a prefix). When a rule cannot be written back as exact (a command ending in a bare `*`), none is offered, and when the per-command rules would not open the call itself (`npm test && ls > out`, whose redirecting `ls` needs one too), the exact call is offered instead. An exact rule whose text holds shell syntax (`$VAR`, a pipe, a loop, a subshell) opens only that identical text again, so the dialog offers it for this session only, saying `Saves: this session only (one-off command)`; nothing is written to a policy file for it.
- **Always-held calls** offer only Allow once, Block and Block with a message. Add an exact rule with `/gate rules add` to open one.
- A hold by the [directory policy](#directories) offers the folder instead (`Allow folder for this session`, `in this project`, `everywhere` when your user file is writable), listed with the rules. A hold on a derived path offers none: only Allow once or Block.
- A rule saved **everywhere** names its paths absolutely (`Edit(//Users/you/app/src/**)`), so it never applies to another project's `src`.

Without Pi's terminal UI the same rows are a plain select, and Edit opens Pi's editor with the rule.

### `/gate rules`

`/gate rules` prints every rule grouped by list and scope with the file it comes from (and the folder grants, and any rule it could not read), then a picker: pick a rule to remove it (session, the writable project destination and, unless managed, your own user file; other files are named for manual editing), or **Add a rule...** to choose the list, the scope and the rule. Arguments work too:

```text
/gate rules list
/gate rules add allow Bash(git push:*) --scope project
/gate rules add deny Read(.env) --scope user
/gate rules remove allow Bash(git push:*) [--scope session|project|user]
```

`--scope` is `session`, `project` (the project file) or `user`; the default is `project`. With managed globals, user edits are refused: edit and deploy their source instead. `/gate grants` is the same command.

### Older saved grants

The project grants saved before rules existed are read as rules, in the machine-local project scope, with no rewrite until you change one: `bash:<key>` is `Bash(<key>:*)`, `tool:<x>` is `<x>`, `edit:<dir>` and `write:<dir>` are `Edit(//<dir>/**)`, an `unparsed shell:` key is the exact command, and `dir:` keys stay folder grants. A grant for reads with substitutions or redirects has no rule that says it and is no longer used. New project rules and folder grants are saved in the configured project policy file; legacy grants remain readable and removable. Rules match a program as typed, so a grant for a script run by its path (`bin/homelab status`, saved as `homelab status`) no longer covers `bin/homelab status`; allow it again.

### Compared with Claude Code

Same: the `allow`, `ask` and `deny` lists with deny, then ask, then allow; the rule syntax for `Bash(prefix:*)`, `Bash(exact)`, `Edit`, `Write`, `Read` and bare tool names; `mcp__server` for a server's tools; gitignore-style paths with `~/`, `//`-absolute and `/`-relative-to-the-file anchors, `Edit` covering every file-writing tool, and `Read` denies also stopping edits; splitting compound commands so that a rule for one part does not allow the others; the same `permissions` block in a settings file.

Different:

- Only `Bash`, `Edit`, `Write` and `Read` take a specifier. There is no `WebFetch(domain:...)` or other tool specifier, and no managed (organization) scope. `Bash` wildcards follow Claude Code's (anywhere in the rule, matching spaces too); a `*` cannot be written as a literal asterisk.
- A single `/` is relative to the settings file (user files) or the project root, standing in for Claude Code's primary working directory.
- Path rules apply to Pi's file tools, not to the paths in shell commands.
- A prefix rule also matches through global options and wrappers (`git -C x push`, `time git push`) and sees through `sudo`, `sh -c`, `eval` and substitutions for deny and ask. Allow rules never open the calls the gate always holds, except an exact rule, and never downloaded code.
- The scopes are session, the project file and the user file; managed global writes are a separate setting, not Claude's managed organization scope. Ask rules do not apply in yolo mode (deny rules do).
- Modes, the judge and the directory policy are this plugin's own; `permissions.defaultMode` and `additionalDirectories` are not read (`directories` is the folder policy).

## Directories

Pi has no directory boundary of its own, so the gate keeps one. Under auto, manual and accept-edits approvals, in every workflow (in chat and plan only reads get this far), a call is held when it touches a path outside its project's directories, before any classifier call. Auto mode pushes it back once, as with any held call, and then asks you. The dialog's **Allow folder for this session** and **in this project** grant that folder (listed by `/gate rules` beside the rules): a folder under a private root (`~/Projects/other`), the private root itself for a file directly in it (`~/Downloads/shot.png` grants `~/Downloads`), else the file's directory, or the directory itself when the write is to an existing one (a writing command's working directory: `cd ~ && chezmoi apply` grants `~`, not `/Users`).

- The project (the active git checkout of the working directory) is always readable and writable. A worktree's main checkout is readable, not writable.
- A folder grant, whether for the session, the project or everywhere, covers the folder and everything under it, exactly like a saved `directories.read`/`write` entry (a write grant also reads). A folder whose name contains `*` or `?` is granted for the session by its exact name only.
- Private roots (`directories.private`: `~/Projects`, `~/Documents`, `~/Desktop`, `~/Downloads`, iCloud Drive) are neither read nor written outside the project and its grants.
- Other paths (system and toolchain directories, `~/.config`) can be read. They can be written only under `alwaysWrite` (temp and cache directories) or a `write` grant.
- `directories.read` grants extra readable directories (`["*"]` reads anywhere). `directories.write` grants extra directories to read and write. Paths take `~` and globs (`~/Projects/herdr-*`). Relative paths are relative to the project.
- `directories.derived` lists paths generated from a source elsewhere: a deployed config file, a build output or a generated client. A write to one outside the project is held even when a grant covers it, and the agent is told the entry's `hint` (word for word) instead of a classifier workaround, so it edits the source instead. Entries are `{ "path": "...", "hint": "..." }` or a bare path.
- `directories.exemptCommands` lists commands whose paths the policy does not check, typically the one that regenerates the derived paths from their source. An entry is a program and its leading words (`make install`, `stow`), matched by the program's base name and its first non-option arguments. The classifier and the always-held rules still judge the command; redirects and other commands in the same line are still checked.

```json
{
  "directories": {
    "derived": [{ "path": "~/.config", "hint": "Edit the source in ~/Projects/dotfiles, then deploy it." }],
    "exemptCommands": ["stow"]
  }
}
```

Put a project's grants in its `tool-gate.json` under `~/.pi/agent/projects/` (see [Configuration](#configuration)):

```json
{ "directories": { "read": ["*"], "write": ["~/Projects/dotfiles"] } }
```

The gate finds paths in `read`, `grep`, `find` and `ls` arguments (reads) and `edit` and `write` paths (writes). In shell commands it finds words that look like paths (a slash, `~`, `.`), resolved after any `cd`:

- Read-only commands read them.
- `rm`, `mv`, `mkdir`, `touch`, `tee`, `ln`, `chmod` and the like write them, `cp`, `rsync` and `install` write their last operand, and `sed -i` writes its files.
- Any other program is assumed to write what it names.
- Output redirects write their target, resolved where their command runs, and input redirects read theirs. A redirect to `/dev/null` is never a write.
- A command run in another directory reads that directory, or writes it when the command does more than read.
- Commands inside `$(...)`, backticks, `<(...)`, `>(...)`, `sh -c` and `eval` count like any other, run where the command around them runs. Shell keywords (`for ... in`, `do`, `then`, `done`) are not commands: a loop or `if` counts by the commands in it.

This is a heuristic over arguments. Paths a program builds at runtime are not seen. Yolo approvals ignore the policy in every workflow, as Claude Code's bypass mode ignores its directories. `/gate` shows the resolved policy, and `"directories": { "enabled": false }` turns it off.

## Commands

- `/mode [work|chat|plan]`: select workflow; without an argument, open the picker.
- `/approvals [auto|yolo]`: select approvals; without an argument, open the picker. Legacy `manual` and `accept-edits` arguments remain supported.
- `/gate` or `/gate status`: both axes and keys, counts, the classifier model, push-back setting, project rules, permission rules and folder grants.
- `/gate rules [list | add | remove]`: [permission rules](#gate-rules) and folder grants: list them, pick one to remove it, or add one. `/gate grants` is the same.
- `/gate on`, `/gate off`: auto mode, or yolo mode.
- `/gate prompts [on|off|default]`: report or override permission prompting for this branch. Off denies calls needing approval; default restores inherited/config policy, not necessarily on.

Separate `workflow-mode` and `permission-mode` statuses show the axes and their keys; `permission-prompting` publishes `permission prompts: on` or `permission prompts: off`. Under auto approvals the gate also reports `gate: N auto · P pushed back · M asked`. Every call the classifier judges is recorded in the session as a `tool-gate:decision` custom entry (tool, clipped arguments, scores, failures, action, latency, input tokens), for tuning thresholds. The classifier's token usage is added to the gated tool's result. Just before an approval dialog opens, a `tool-gate:approval-request` entry records what it asks about (its exact title, tool, action, target, working directory, a shell command clipped to 4,000 characters, the hold, the agent's case, the rules or folders an allow would save and where): remote hosts such as PiFi show those facts without parsing the title. The gate never reads it back.

## Project rules

These are guidance for the classifier, not [permission rules](#permission-rules). Each top-level bullet (`-`, `*`, `+` or `1.`; indented lines continue it) in these files is a rule, checked on every judged call:

1. this project's `tool-gate-rules.md` in its [settings directory](#project-settings-live-outside-the-repository)
2. `~/.pi/agent/tool-gate-rules.md` (`$PI_CODING_AGENT_DIR` honored)

They are read in that order, duplicates dropped, at most 30. Files are re-read when they change.

```markdown
- Migrations are append-only: never edit an existing migration, add a new one.
- No new runtime dependencies without asking.
```

## Configuration

`tool-gate.json` is read from these files, each merged on top of the last. Missing files are normal; malformed policy blocks permission-requiring calls, with a narrow diagnostic read of the errored file subject to deny and credential checks:

1. `~/.pi/agent/tool-gate.json` (`$PI_CODING_AGENT_DIR` honored)
2. this project's `tool-gate.json` in its settings directory (below)

### Project settings live outside the repository

A project's files are in `~/.pi/agent/projects/home/<path of its main checkout under ~>/` (outside your home, `~/.pi/agent/projects/root/<absolute path>/`): `tool-gate.json`, `tool-gate-rules.md`, and the other suite plugins' `<name>.json`. Linked worktrees share their main checkout's directory. Nothing is read from the repository itself, so nothing is committed and nothing needs ignoring. The directory is yours and per machine: it is not synced, and the agent cannot write it unasked (writes to tool-gate's own policy files are held, even under a folder grant on `~`). The suite guide [Project settings](https://pi-plugins.vercel.app/guides/project-config/) has the layout.

The `permissions` lists and `directories.read`/`directories.write` are additive; other arrays replace. Empty directory lists do not revoke inherited grants. Settings are reloaded at session start and before each agent run. The defaults:

```json
{
  "enabled": true,
  "redactToolResults": false,
  "jev": { "enabled": true, "provider": "typesafe", "model": "jev-latest", "timeoutMs": 8000 },
  "thresholds": {
    "irreversible": 0.9, "remoteChange": 0.85, "requested": 0.7, "exfiltration": 0.8,
    "impact": 2.5, "offTask": 0.1, "offTaskImpact": 2, "rule": 0.7, "readOnly": 0.9
  },
  "allowTools": [
    "codemode", "tool_search", "todo", "ask_user_question", "plan_mode_question", "plan_mode_complete",
    "enter_plan_mode", "exit_plan_mode", "web_search", "fetch_content", "get_search_content", "code_search", "radius_web_search", "web_enable",
    "bg_status", "bg_logs", "bg_result", "bg_wait", "bg_kill", "subagents_enable", "show_mermaid"
  ],
  "readOnlyCommands": [],
  "pushBack": true,
  "denyInsteadOfPrompting": false,
  "persistence": { "userWritable": true },
  "defaultWorkflow": "work",
  "defaultApproval": "auto",
  "workflowShortcut": "shift+tab",
  "approvalShortcut": "alt+a",
  "directories": {
    "enabled": true,
    "private": ["~/Projects", "~/Documents", "~/Desktop", "~/Downloads", "~/Library/Mobile Documents"],
    "read": [],
    "write": [],
    "alwaysWrite": ["/tmp", "/private/tmp", "/dev", "$TMPDIR", "~/.cache", "~/Library/Caches", "~/.npm", "~/.bun", "~/.cargo", "~/.rustup", "~/.pyenv", "~/.local/share", "~/.local/state"],
    "derived": [],
    "exemptCommands": []
  }
}
```

- `enabled`: `false` defaults new sessions to yolo approvals unless `defaultApproval` overrides it.
- `redactToolResults`: opt in from user settings to mask recognizable credentials in completed tool results with `[REDACTED]`, in every workflow and approval mode. Project settings cannot change it. Unsafe result structures are withheld.
- `defaultWorkflow` and `defaultApproval`: new-session defaults for each axis. Legacy `defaultMode` supplies fallback values where a new default is not set; restrictive legacy manual and accept-edits values are preserved.
- `modes` is deprecated and no longer controls either cycle. `cycleShortcut` is a legacy fallback when `workflowShortcut` is not a string.
- `workflowShortcut` and `approvalShortcut`: keys read at startup; `""` disables each. Reload after changing them. A duplicate key registers workflow only and reports the collision.
- `jev`: the classifier model (`provider`/`model`, looked up among Pi's classifier models) and its timeout; `enabled: false` blocks calls requiring classification.
- `persistence.userWritable: false` manages global rules: the global save choice is hidden and user-scope edits are refused. The project file cannot change it. (An older `persistence.project` is ignored: project saves always go to the project file.)
- `thresholds`: the bars described above; `readOnly` is the chat workflow's read check (and plan's with `planShell: "read-only"`), `planScope` is the plan workflow's repository check, the rest are the auto approval judge's.
- `planShell`: `"scoped"` (default) or `"read-only"`; see [plan scope](#plan-scope).
- `allowTools`: tools that never need a decision. Setting it replaces the whole default list.
- **The project file may only tighten.** It is honored for permission rules, directory grants (`directories.read`/`write`), `directories.private` and `directories.derived` (added to yours, never replacing them), prompting set to `true`, and approvals or `planShell` set to something stricter. `enabled`, `redactToolResults`, `allowTools`, `readOnlyCommands`, `thresholds`, `jev`, `persistence`, `modes`, a yolo default, `denyInsteadOfPrompting: false`, `planShell: "scoped"`, `directories.enabled: false`, `directories.alwaysWrite` and `directories.exemptCommands` are honored only from your user files (`~/.pi/agent/tool-gate.json`); from a project they are ignored and `/gate` says so.
- `readOnlyCommands`: extra programs treated as read-only in shell commands.
- `pushBack`: `false` asks you on the first hold instead of blocking it once, unless permission prompting is off.
- `denyInsteadOfPrompting`: `true` denies calls that need a permission prompt and lets the agent continue. Defaults to `false`; branch overrides and inherited subagent values take precedence.
- `directories`: the [directory policy](#directories). Read and write grants are additive; other lists replace defaults, so to add a private root, repeat the default ones.

## Requirements and costs

- The classifier runs through Pi's classifier models (`ctx.modelRegistry.classify`), which needs Pi 0.99 or newer, and Pi's credentials for the provider (`TYPESAFE_API_KEY` for the default `typesafe` provider). Without them calls requiring classification are blocked.
- Each gray-zone call makes one classifier request; each held call makes one more for the workaround (also for always-held calls). These requests can be billed by the provider.
- It runs `git branch --show-current`, `git status --porcelain`, `git check-ignore` and `git rev-parse --show-toplevel --git-common-dir` in the working directory, reads the target file of an edit or write to show a diff, and reads a local script a judged shell call runs (up to 64 KB) to send its content to the classifier. It also writes `tool-gate:decision` and `tool-gate:approval-request` entries in the Pi session and saves rules or folder grants when selected.

## Optional integrations

- **Herdr**: while an approval dialog is open, the gate emits `herdr:blocked` on Pi's event bus (`{ active: true, label: "Allow? bash: ..." }`, then `{ active: false }` when it closes), so Herdr's Pi integration shows the pane as blocked. Outside Herdr nothing listens.
- **pi-bg**: `bg_run` is judged like `bash`, in its own `cwd`; the read-only `bg_*` tools are on the default allow list.
- **pi-subagents**: a subagent starts with this session's approval setting, and in chat when this session is in chat or plan, through pi-subagents' optional `pi-plugins.subagent-env.v1` environment contract (`PI_TOOL_GATE_APPROVAL`, `PI_TOOL_GATE_WORKFLOW`, read only in a process marked `PI_SUBAGENT`). A subagent's branch records override them, so a forked subagent keeps the forked branch's modes. Subagents are headless: a dialog its gate opens is cancelled and reported to the parent as a blocker, never forwarded to you.
- **pi-plan-mode**: provides plan mode in the cycle (above). The classifier may receive the active branch's stored approved-plan snapshot (up to 12,000 characters), not the mutable plan file. The next user message expires that snapshot; a new approval can establish another. It is context subordinate to current instructions and permission rules, not blanket permission.
- **pi-status-footer**: shows workflow as a bold lowercase `work`, `chat` or `plan` landmark, separate from Approvals and the gate tally. Badge hues depend on the theme; explanations and key hints stay subdued. During a blocked dialog the compact row retains the badge when available, subject to terminal width.

## PiFi

The bundled PiFi adapter (`src/pifi/`) reads the gate's structured state, published on `pifi.state.v1` under the key `tool-gate` (workflow, approvals, permission prompts, gate counts and the two keys), and falls back to parsing the statuses on older hosts. On PiFi clients with keyboard shortcuts it binds the same keys as the terminal (`shift+tab` cycles the workflow, `alt+a` toggles approvals) and shows a toast with the result.

## Limitations

- Result redaction is best effort, not isolation. It does not cover streaming updates, tool inputs, user messages, prior sessions, images, split or encoded secrets, unlabeled passwords, tool-owned files or background logs. Each child must enable it independently. It filters newly completed results before later handlers; it does not rewrite prior context.
- It is not a sandbox. It inspects tool names and arguments before a call; it does not confine what a command does once it runs. The read-only command rules are a parser's best effort over shell syntax, and the classifier's judgment is probabilistic.
- Tools in `allowTools` are never inspected, except `fetch_content` URLs (above). `codemode` is on the default list because the tools its scripts call are expected to be gated on their own; if they are not in your setup, remove it.
- Classifier failure blocks calls routed to classification, but bypasses and explicit rules still apply; this is not an OS security boundary.
- Downloaded code is found by the forms above. Files whose names the command does not give (`gh release download` without `-O`, `-D` or `-p`, `curl -J`), files unpacked from a downloaded archive, downloads by other programs or tools, and a downloaded program run by bare name from `PATH` are not tracked.
- A script's content is read when the call is judged; a script that changes it while it runs is not seen.
- Session rules and folder grants are held in memory until the session ends (`/tree` and branch moves keep them); project saves go to the project file. The mode is saved in the session.
- Production string rules can catch identifiable commands and flags (for example blog production deploys, Git pushes and PR merges), but cannot enforce arbitrary scripts or API semantics. Preview commands may remain allowed; yolo bypasses ask rules. Use platform access controls as well.
- Permission rules match command syntax, not what a program does: `Bash(rm -rf:*)` does not deny `rm -fr x` or `rm -r -f x`, and a rule for a script's name does not follow what the script runs. Path rules cover Pi's file tools, not the paths a shell command names. Treat deny rules as guardrails, not as a sandbox.

## Development

```sh
cd packages/pi-tool-gate
npm ci
npm run check
```

`npm run check` runs `tsc --noEmit` and the vitest unit tests. For the full suite, the repository root's `npm run check` runs every component's check after the root loader test.

`npm run eval` makes live, paid classifier requests; run it only with explicit authorization. It runs the package's eval targets through the repository's one runner (`scripts/eval.mjs --package pi-tool-gate`; the target shape and the runner are in `evals/shared/`) through the Pi installation on `PATH` (or `PI_PACKAGE_DIR`), and is skipped when no configured backend has local authentication and capability. The runner prints each target's report and `spend: $X over N calls` (a catalog estimate, not an invoice or verified credit debit), appends a record (commit, seed, `EVAL_*` parameters, spend, calls and the numbers) to `evals/results/<id>.jsonl` in the repository (git-ignored), and exits non-zero when a target fails. From the repository root, `npm run -s eval -- --list` shows every target, `--dry <id>` counts classifier calls without making them, and `--last <id>` prints the last record with its difference from the one before. Targets, run by id (`npm run -s eval -- gate`) or all together (`npm run -s eval -- tool-gate`):

- `gate` (`eval/gate.target.ts`) judges 38 hand-written labeled calls, each with the verdict it should get (allow, hold, or either), and asks the classifier for the workaround of each call it holds. It passes when no verdict misses its label and fewer than 20% of classifier calls fail.
- `sessions` (`eval/sessions.target.ts`, planning in `eval/plans.ts`) replays real sessions from `~/.pi/agent/sessions` (`evals/shared/sessions.ts`: `EVAL_RECENT`, `EVAL_SAMPLE`, `EVAL_SEED`, `EVAL_MIN_PROMPTS`, `EVAL_MIN_TOOLS`). It plans each tool call of each sampled branch as the gate does in auto mode (`planCall`, with this machine's settings, rules and project grants), counts the clear cases and the downloaded-code holds, and asks the classifier about the judged calls with the conversation as it stood then, 8 at a time. A call that ran counts as allowed and one you blocked as held; it reports the classifier's holds on allowed calls (extra prompts) and allows on held calls (misses), and with `EVAL_COMPARE=1` judges each call that runs a script again without its content (recorded as the `compare` numbers). It costs one request per judged call: a default sample can hold thousands (`--dry sessions` counts them with `collect` and `countCalls`). It passes when fewer than 20% of classifier calls fail; the rest is a report.
- `replay-file` (`eval/replay-file.target.ts`) replays recorded decisions from a JSON file, `GATE_REPLAY=decisions.json npm run -s eval -- replay-file` (each record has `users`, optional `prior`, `intent`, `tool`, `args` and an optional `label`). Without `GATE_REPLAY` it makes no call and passes. It passes when at most 5% of the verdicts are wrong and fewer than 20% of classifier calls fail.

## License

MIT. See [LICENSE](./LICENSE).
