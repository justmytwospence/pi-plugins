---
title: pi-bg
description: Run shell jobs and services with lifecycle management, searchable logs, and waits that keep the agent working.
plugin: pi-bg
---

## PiFi

pi-bg records each task's state as a `pi-bg:task` session entry when it starts, becomes ready, ends, and when its measured progress reaches another tenth (id, name, kind, state, origin, the command clipped to 500 characters, working directory, log path, start and end times, exit code, progress). It never reads them back; they exist so remote hosts get the tasks as data.

On hosts with adapter contract v2 the optional adapter turns those entries into a **Background** tracker above the input (`Background 2 running · train 42%`) that opens to one row per task: its name, state (`42%`, `ready`, `done`, `failed (exit 2)`, `stopped`), and kind and time. Ended tasks stay listed until nothing has run for five minutes. The session's row in PiFi's list carries a short badge while work is live there (`train 42%`, `2 tasks`) or when the last task failed (`build failed`). `bg_run`, `bg_wait`, `bg_logs` and `bg_kill` are one-line rows (`Started train · job`, `Waited on train · done`). Older hosts get a **Background** session panel and a noninteractive composer pill from Pi's current background status, with the existing custom task-list renderer on desktop; there, fractions and percentages in the status become progress values and unmeasured progress remains text, never an invented percentage.

Running `/tasks` from PiFi opens a view instead of the terminal dialog: the list with progress, **Output** for each task (`/tasks output <id>`: state, progress, command and the end of its log), **Stop** and **Clear ended**. Stops and Clear from PiFi, including the tracker's Stop button, add `--ask`: pi-bg confirms in a dialog, then reads the tasks again, so one that already ended is left alone. Typed without `--ask`, `/tasks kill`, `/tasks clear` and `/stop` act at once as before. The tracker does not drop cleared tasks early; they leave it after the usual five minutes.

Adapter reload reconstructs only persisted display. It does not poll processes, restart jobs, infer completion when a status disappears, or manage host services. Terminal activity rows and footer geometry are unchanged.

On hosts with adapter contract `adapter.ui.v3` each row of the Background chip also has **Output**, which opens the **Background** tab of PiFi's inspector (Details on a phone): the task's command, state and directory, a Stop button while it runs, and its log updating live, with a switcher when there are several tasks. The host reads the log file only because the panel names it.

See the [PiFi integration contract](/architecture/pifi/).

## Quick reference

- **Use it for:** Run a long command while the agent continues other work; distinguish finite jobs from ready services.
- **Enable:** Select `packages/pi-bg/src/index.ts` with [`pi config`](/guides/install/#enable-an-explicit-subset).
- **Controls:** `bg_run`, `bg_wait`, `bg_logs`, `bg_kill`; `/tasks` (aliases `/bg`, `/bashes`, `/ps`), `/stop`. No global shortcut; dialog keys below.
- **Settings:** No JSON settings. Wait: 1800 s (max 3600); logs: 60 lines (max 400). `PI_BG_DIR` relocates logs.
- **Requirements, cost & privacy:** Bash and your command's own dependencies. No inference calls itself; commands and wake-up turns can cost money. Logs remain on disk.
- **Integrations & limits:** Optional shared activities, notebook waits, Herdr log splits and footer wait priority. `/stop` stops only pi-bg's tasks; Esc ends a wait, not a process.

Use pi-bg when a command needs to continue while the agent does something else. It distinguishes finite **jobs**, whose outcomes matter, from persistent **services**, whose readiness matters. Waiting is an explicit tool call, not repeated log polling.

## Enable and requirements

Follow the [suite installation guide](/guides/install/) and select `packages/pi-bg/src/index.ts`. The suite loads every entry by default; every selected extension shares one Git pin.

Commands run through `bash -c` in separate process groups. Bash and the programs named in your commands must be available, and the process needs permission to write its logs. This is process management, not a sandbox: commands inherit Pi's operating-system access.

**Costs:** pi-bg makes no classifier or model requests itself. Commands can consume compute or call paid services, and a completion wake-up can start another normal agent turn. No sibling plugin or Herdr installation is required.

## Tools and examples

| Tool | Arguments and behavior |
| --- | --- |
| `bg_run` | Required `command` and `kind` (`job` or `service`); optional `name`, `cwd`, service `ready` and `keep`, job `timeout` in seconds, `heavy`, `workers`, `bounded` (job only: host capacity), and `progress` (see [Progress](#progress)). |
| `bg_wait` | Optional `id` and `timeout`; waits inside the turn, default 1800 seconds, maximum 3600. Without an ID, waits for the next running agent-started job to finish. |
| `bg_logs` | Optional `id`, `lines`, `grep`, `head`. Omit the ID to list tasks; log reads default to 60 lines, maximum 400. |
| `bg_kill` | Required `id`; sends SIGTERM to the process group, then SIGKILL after three seconds if necessary. |

IDs may also be task names or unique ID prefixes. For example, give `bg_run` these arguments in a project with a test script:

```json
{
  "command": "npm test",
  "kind": "job",
  "name": "tests",
  "timeout": 600
}
```

Continue independent work, then call `bg_wait`:

```json
{
  "id": "tests",
  "timeout": 600
}
```

For a development server, use a pattern matching its actual readiness output:

```json
{
  "command": "npm run dev",
  "kind": "service",
  "name": "dev",
  "ready": "Local:",
  "keep": false
}
```

Plain readiness patterns are case-insensitive; `/pattern/flags` supplies explicit regex flags. A service without a readiness pattern has no readiness event to wait for. Recognized marimo server commands receive an automatic name and readiness pattern unless overridden.

## Heavy jobs and host capacity

Finite jobs that put substantial local load on this host use `heavy: true`. Leave remote CI waits, small checks and services unmarked. Admission is coordinated between Pi sessions under the same OS user on this host. It does not cover services, plain shell commands, hooks or unmarked jobs, although their load affects admission.

| Declaration | What it means |
| --- | --- |
| `heavy: true` | Unknown parallelism: use the full bulk sizing reference. Use for unrestricted fits, builds and suites. |
| `heavy: true, workers: N` | Bulk job with a real command-wide worker limit. Other bulk jobs can run when measured headroom permits. |
| `heavy: true, bounded: true` | Modest RAM and disk use with one CPU worker, including children. Uses the protected small lane. |
| `heavy: true, bounded: true, workers: N` | Same promise with N workers. Routed to bulk if too wide for the small lane. |

Workers are a cooperative declaration, **not an enforced limit**. Supply the tool's supported limits in the command itself. Count all CPU workers, including nested fan-out: `-j2` is not a two-worker limit when both children also run parallel computations. If you cannot bound the whole tree, omit `workers` and `bounded`. Never omit `heavy` to skip a wait. The accepted worker range is 1–65535; unknown or oversized bulk requests use the full bulk sizing reference.

Examples (the build's recipes and test workers here are themselves single-threaded):

```js
bg_run({ kind: "job", heavy: true, bounded: true, name: "Docs", command: "make -j1 docs" })
bg_run({ kind: "job", heavy: true, workers: 8, name: "Build", command: "make -j8 build" })
bg_run({ kind: "job", heavy: true, workers: 4, name: "Tests", command: "npx vitest run --maxWorkers=4" })
```

**Admission.** The available CPU count determines the protected small-lane allowance (half the square root of the CPU count, rounded down, minimum one); the remaining units are the bulk sizing reference. The separate bulk allowance is the reference minus one quarter of CPUs (rounded down), minimum one. Each bulk holder is charged the smaller of its declared workers (or the reference if unknown), one quarter of CPUs rounded up, and the bulk allowance. These are admission units, not reserved or enforced CPU cores; the small allowance is not lent to bulk.

On 18 CPUs the small allowance is two workers, the bulk reference is 16, the bulk allowance is 12, and a bulk job is charged at most five units. Two bounded single-worker jobs can share the small lane; two wide bulk jobs leave room for two one-worker bulk jobs, but not a third wide job. On one CPU the classes are exclusive. Existing holders are not revoked if capacity shrinks.

An eligible lane head takes priority. When a bulk head is blocked by CPU or the bulk allowance, another bulk job is already running, and the head has waited less than 60 seconds, the oldest fitting later bulk request with declared workers no wider than the small lane may start if its own pressure checks pass. At 60 seconds further bulk bypasses stop until that head starts, expires or is cancelled; this is not a start deadline. The small lane remains independent.

One waiter checks pressure every two seconds when a head or possible bulk follower can fit structurally. Memory warning or critical pressure blocks new heavy starts, even on an empty host. The first bulk job waits out sustained CPU usage of 90% or more; missing-sensor fallback is limited to the first bulk job on an empty host. Expansion requires two consecutive valid intervals with healthy memory. An overlapping bulk start also needs four seconds since the previous bulk start and idle cores at least equal to its bulk charge in both intervals. On 18 CPUs, a wide or unknown candidate needs five idle cores; a one-worker candidate needs one. On multicore hosts only the first bounded one-worker holder can bypass CPU saturation with two healthy intervals; a bounded pair or additional bounded holder needs measured idle cores for its workers. On one CPU a bounded request also requires readings. Pressure gates do not relax with age.

This is admission headroom, not a runtime CPU limit or dedicated cores: sleeping jobs can wake together, and there is no preemption or enforced worker cap. Memory pressure, missing readings and competing load can still cause long waits. Unmanaged load affects measurements but is not controlled.

Jobs get a task ID and log at submission. Execution time and `timeout` start only at spawn. `bg_logs`, `/tasks` and wait rows show the reason; live queue clocks slow down during long waits, but final durations remain precise. `bg_wait` includes queue time; Esc stops waiting, not the job. `bg_kill` cancels a queued job without starting it. Reload keeps pending requests on their original policy; quitting or changing sessions cancels them. Expired waiter registrations rejoin at the end after 15 seconds without renewal. Live permits are kernel locks, not timed leases. macOS uses `/usr/bin/lockf`; Linux requires util-linux `flock`. Unsafe or unavailable locks fail closed. Daemonizing and deliberately closing inherited descriptors fall outside the guarantee. During rollout an older slot holder counts as unknown bulk work and may not report details. Older clients may miss backfill opportunities and can still admit work under their old rules until reloaded; pending requests keep their original policy. Clients predating the observer must reload for coordinated scheduling.

## Host queue

The existing task indicator adds host context only when this session has an active finite job. `Queued build · 2 ahead` counts waiting predecessors in its effective lane, not running jobs or a prediction of launch order. `2 earlier` only describes submission order on legacy clients (examples). The read-only detail view separates each job’s request, current CPU use and blocking reason. Enter on a queued job's indicator opens Host queue. Use Tab to switch between **This session** and **Host queue** in `/tasks`, or open it directly with `/tasks host` even when this session is idle.

Host queue is read-only. It lists finite pi-bg jobs reported by this machine for your OS user, including unmarked jobs shown as unmanaged. Ready services, notebooks, shell hooks, older sessions and other programs may consume resources without appearing as jobs. CPU is recent, approximate core-equivalents across a job's process group; short-lived or detached children can be missed. Missing readings are unavailable, not zero. Progress and remaining time are shown only when the job reports enough evidence. No queue wait is predicted. The terminal view shows estimated **Managed** CPU and **Outside** CPU (everything else, including Pi itself and unmarked jobs) when the attribution sample is complete. These are host aggregates, not individual process details or enforcement limits.

Other sessions' jobs show a short project label and a sanitized explicit job name (otherwise an opaque ID), never their command, logs, environment or absolute paths. Do not put secrets in job names. Terminal screen mirrors can see what the terminal displays. With a compatible PiFi host and client, the signed-in owner can open **Host queue** from the session's activity detail or the host's settings. The data is fetched on demand, not placed in session history or sent to agents. Older clients, stale reports and unavailable monitors do not affect local job execution.

### Local scheduling history

From a pi-plugins checkout, `node packages/pi-bg/scripts/history.mjs` prints an aggregate JSON summary of the last six hours on this host. It separates bounded, one- or two-worker bulk, and other bulk jobs; reports never-started outcomes separately; and includes sampled queue length, blocking reasons, memory pressure and outside CPU. Samples are approximate, incomplete and not a record of every job. The CLI reads without creating or changing history.

History stays under `activity-v1/history-v1` inside the private admission cache. It records timestamps, job class and outcome, and aggregate measurements, never job identifiers, names, commands, paths, logs or per-process details. It uses 8,192 replaceable outcome slots and 2,160 ten-second host-sample slots. Collisions replace records, and older outcome slots may remain until reused even though the summary excludes them. To clear it, remove only the `activity-v1/history-v1` directory while the host's pi-bg jobs are idle; leave the admission locks and activity directory intact.

## Progress

A task shows a progress bar only when pi-bg knows its progress from one of three sources, highest priority first:

1. **The progress file.** Every task gets `PI_BG_PROGRESS`, a file path. A command or script writes `450/1000`, `45%`, or either followed by a note (`3/5 fitting fold 3`); the last line counts.
2. **A declared format.** `bg_run`'s `progress` names a format below, a generic `percent` or `fraction`, or a regex: one capture group is a percent, two are done and total, or use named groups `pct`, or `done` and `total`. A regex without a group is rejected. `"none"` turns detection off.
3. **Detection.** Standard output pi-bg recognizes without being asked: `tqdm`, `pytest`, `cargo`, `keras`, `rich` (pip), `wget` (dot progress) and `rsync`. A detected bar shows only once it looks live: a line redrawn in place with `\r`, or three matches whose value never went down. A drop hides it until it qualifies again, interleaved bars hide it, and a finished bar that goes quiet for 30 seconds is hidden.

Many tools draw bars only on a terminal; in a log file, tqdm, pytest, wget and rsync still report. For example, a job driven by a script the agent wrote:

```json
{
  "command": "python fit.py  # writes \"$i/$n fold $k\" to $PI_BG_PROGRESS",
  "kind": "job",
  "name": "fit"
}
```

Progress appears as a bar, percent and ETA in the `/tasks` row (`45% · ~3m · 2:14 ████░░░░░░`, bar flush right, example), in the pill when exactly one task has progress (`2 tasks · fit 45%`), in `bg_wait`'s transcript row while it waits (`↳ fit running · 45% ███░░░░░ · 2:14`, while its working message just says `Waiting on fit…`), in the working message of the wait at the turn's end, which has no row (`Waiting on fit ███░░░░░ 45% · 2:14…`), and in the agent's text (`45% (450/1000, ~3m left, detected: tqdm)`). A task that ends short of done reports `last progress 87%`.

## Transcript rows

A task reads as a Bash call that runs in the background (example):

```text
✓ Bash npm run fit · background job
   ↳ fit running · 45% ████░░░░ · 2:14
✓ Background job fit (ab12c) ended: exit 0 after 3:02. · ctrl+o to expand
```

The result line follows the task while it runs and keeps its outcome afterwards. `bg_wait`, `bg_logs` and `bg_kill` show as `Wait`, `Task log` and `Stop` rows with their first line collapsed. With pi-cc-render, call rows take its style and the result line stays pi-bg's.

## Completion and cancellation

When the agent ends its turn with a job it started still running, pi-bg waits for it at Pi's `agent_before_settle` boundary (same message and interruptions as `bg_wait`, but without a timeout; it also covers outside work marked `settle`, such as async subagent calls), so the session stays working in Pi (its spinner shows the `Waiting on …` message), Herdr and tmux and the outcome continues the run. With pi-herdr, a `$wait` pane token meanwhile tells clients such as herdr-web-ui that typing ends the wait. Typing or Esc ends the wait; the job then wakes the agent later. Jobs wake the agent on exit; services can wake it when ready and again when they exit. Notifications wait until the agent is idle, and accumulated outcomes are combined. Results already consumed through waiting, log inspection, or stopping are not owed again. A command failing within 1.5 seconds is reported directly in `bg_run`'s result.

Concurrent waits on the same task each receive its outcome. A later named wait also returns an outcome already delivered through a wait; neither case causes an extra automatic wake-up.

During `bg_wait`, its `Waiting on…` message (example) takes priority over pi-status-footer's token/time decoration through an optional event-bus claim. The latest active wait wins; updating its text preserves priority, and releasing an older wait cannot clear a newer one. Completion, timeout, interruption, user input, errors and teardown release ownership. pi-bg still paints the native message without the footer; neither requires the other.

Typing a message, pressing Esc, or reaching a `bg_wait` timeout (the turn-end wait has none) stops **waiting**, not the task. Call `bg_kill` to stop the process. Service lifetime is not bounded by the job-only `timeout` argument.

Tasks survive `/reload`. Quitting or changing sessions through `/new`, `/resume`, or `/fork` stops ordinary tasks, including descendants in their process group. Use `keep: true` only for services you intend to keep using outside this session. A later Pi started in, above or below the service directory, in the same Git checkout, can adopt them; a worktree counts as its own checkout, so its services and the main checkout's never cross.

## Commands, views, and storage

`/tasks` opens the background-task view; `/bashes`, `/ps`, and `/bg` are aliases. Useful command forms are:

```text
/tasks run npm test
/tasks kill tests
/tasks clear
/stop
```

A manually started task notifies you on completion rather than waking the agent. `/tasks clear` hides ended tasks. `/stop` stops only pi-bg's running tasks that this Pi process started; it leaves kept services adopted from an earlier session alone and never stops subagents, notebooks, planners or Herdr children.

In the view, use arrows or `j`/`k`, Enter for logs, `x` twice to stop the selected running entry, `x` once to dismiss an ended one, and `r` to rerun a task. Double-`x` works per entry for any listed source that supports stopping, such as a subagent run. The prompt pill opens the same view. With [pi-select-nav](/plugins/pi-select-nav/), Tab selects it when no next-prompt is accepted, preserving drafts. Enter opens it, Esc returns to the editor, and repeated Tab keeps the single pill selected. In a log viewer, Ctrl+U/Ctrl+D scroll half a page; PageUp/PageDown remain optional full-page aliases. The viewer has no text field. RPC hosts receive a footer status instead of the TUI controls.

There is no JSON settings file. Logs normally live at `~/.pi/agent/bg/<session>/<id>.log`; `PI_BG_DIR` changes the storage root. Logs exceeding 64 MB are reduced to their final megabyte, and logs older than a week are removed. Do not treat them as a durable archive or print secrets unnecessarily.

## Optional integrations and limitations

After recording a task transition, this plugin optionally emits `execution:work:v1` on the local event bus with the session ID, producer, full run ID and status, kind, readiness and available exit code. The fact contains no command, task text, output or paths. It is observational only: it does not change wake-ups, result delivery or acceptance, and works without a listener. Existing PiFi views remain unchanged.

`/tasks` combines every offered activity source: pi-bg tasks, subagent runs, followed notebooks, planners/scouts and Herdr children, according to enabled plugins. FleetView can host their pills, or pi-bg can aggregate them without FleetView. Double-`x` delegates to the owner only when the entry can be stopped; a Herdr-child stop interrupts an awaited turn and **never closes the pane**.

With pi-subagents, the prompt UI is shared. `bg_wait` can await `subagent:<id>` and returns its bounded result directly, suppressing a duplicate completion message. With pi-marimo, notebook runs become waitable as `marimo:<path>`, and an already-ready server can wait for its active cells rather than immediately returning. With pi-herdr, every reply it awaits (from a Herdr child, or from any agent sent to with `await_reply`) is waitable as `herdr:<name>`, and a reply `bg_wait` hands over is not delivered again as a message.

While a marimo-pair client job keeps a followed notebook busy, the notebook's row stands for it in the TUI: the job leaves `/tasks` and the pill until it ends, and waiting on `marimo:<path>` waits on the job and returns its output. Stopping such a job also interrupts the kernel it drives, so the cells stop too. With pi-herdr active, `f` follows a log in a split and pending work can appear in the `$bg` token; this does not replace Herdr's own pane-state reporting.

See [background workflows](/recipes/background-work/), the [activity protocol](/architecture/activity/), and [troubleshooting](/guides/troubleshooting/). The [package source and tests](https://github.com/justmytwospence/pi-plugins/tree/main/packages/pi-bg) define lifecycle and notification behavior.
