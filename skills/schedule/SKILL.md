---
name: schedule
description: 'Schedule recurring agent tasks and actions — POLLS (CI / build / deploy / test / PR status), periodic checks, security reviews, version checks, reminders, scans. Owns the `schedule` tool (create / list / cancel / run_now / history) AND the design choices: kind (prompt/shell/notify/message), every-vs-dailyAt, tier (read_only/suggest/mutate), wakeOn for shell, missed-window policy, session-owned vs isolated background execution, project-vs-global storage scope, and how to write a self-contained prompt that survives as an isolated run. Use when the user wants to POLL, WATCH, or CHECK something repeatedly — "poll the CI/build/deploy/tests", "check every N minutes", "check periodically", "watch for", "watch the", "keep an eye on", "monitor", "ping me when", "alert me if", "tell me if X", "see if it is done yet", "wait until" — or says "every day", "hourly", "daily at", "schedule", "recurring", "periodic", "remind me", "cron", or wants automated / repeating agent work.'
---

# Schedule — recurring agent tasks

This skill drives the **`schedule`** tool provided by the `pi-schedule` package.
The tool is purely mechanical (it stores and fires jobs). The *value* comes
from choosing the parameters well and writing a prompt that still makes sense
when it fires with zero chat context. That's what this file covers.

## Choose the execution target first

- **Current-task follow-up, claim keepalive, deferred continuation:** use
  `schedule target="session"` (the default). Ownership and workspace are captured
  from the creating session; no other session can run it, including `run_now`.
  Never use background execution for authority held by a particular session.
- **Independent recurring report, scan, or check:** use
  `schedule target="background"` explicitly. The external worker launches a fresh
  headless Pi process and saves its transcript/results outside interactive chats.
  Confirm the per-user dispatcher is running; see [dispatcher operation](../../docs/DISPATCHER.md).
- **Existing alternative:** if `schedule_prompt` is available, it can make
  session-bound reminders (`action=add,type=once,schedule="+20m"`). Verify the
  returned job's `session` equals the current session; its configurable default
  can be overridden. Do not set `model` for an owner-session continuation.
- `scope=global/project` selects **storage only**, not execution routing.
  A UUID written inside a prompt does not bind anything.
- Legacy JSON jobs are not scanned by the dispatcher. Migration is separate;
  recreate/import only inspected jobs with explicit ownership and current authorization.
- Dispatcher absence/incompatibility is visible; list/history show read-only
  persisted state. Never substitute interactive execution or edit authority files.
  `run_now` is an arbitrated request, not proof of completed execution.

## How firing works

What fires depends on **`kind`**:
- **prompt** — isolated agent turn (below)
- **shell** — runs `command` first; agent turn only if `wakeOn` says so
- **notify** / **message** — human-visible only; **no** agent turn

For **prompt** (and shell wakes), session-target jobs inject a message into the
owning conversation; they do not erase its prior context. Background-target jobs
start a fresh conversation, with normal workspace instructions and configured
extensions. Pi injects a contract header, then your instruction:

```
[scheduled-task]
runId: …  jobId: …  name: …  action: prompt  schedule: …  tier: read_only
## Task
<your prompt, verbatim>
## Contract
- Isolated run. Focus only on this task.
- If tools fail or data is missing, report it; do NOT invent findings.
- If nothing is actionable, say so (e.g. "No findings").
- Prefer evidence over unsupported claims.
- Don't touch other schedules.
PRIVILEGE: read_only   →  edit/write/bash are BLOCKED for this turn
```

Two consequences shape every decision below:

1. **Your prompt must be fully self-contained.** No "as we discussed". No
   references to earlier turns. State the goal, the scope, and the expected
   output in the prompt itself.
2. **Privilege is enforced structurally**, not just by wording. A fired turn
   literally cannot call the blocked tools (see the tier table). So pick the
   tier by what the task *actually needs to run*, not by vibe. Quiet shell /
   notify / message fires never arm the privilege fence. The fence covers
   only the scheduled turn itself — calling `run_now` from an interactive
   turn does not restrict that interactive turn.

The single dispatcher scans background jobs every **30s**. Session clients poll
only their exact-owner inbox while idle; they never scan or advance schedules.
Busy/closed owners stay pending, and reconnect follows missed-window policy.
An old connection generation cannot start or acknowledge replacement work.
Ambiguous started executions after restart require reconciliation, not replay.

## The tool at a glance

```
schedule
  action: create | update | list | cancel | enable | disable | run_now | history | trust
  name          (create) short label
  kind          (create) prompt | shell | notify | message   (default prompt)
  prompt        (create) task/reminder text; optional shell follow-up
  command       (create, kind=shell) shell command via bash -lc
  wakeOn        (create, kind=shell) always | failure | success | never
  successPrompt / failurePrompt   (shell) outcome-specific agent text
  timeoutMs     (shell) default 60000, max 600000
  once          (create) one-shot delay ("10m"/"30s"), then terminate (xor every/dailyAt)
  maxRuns       (create) cap deliveries (ok+error) before auto-disable
  every         (create) "30m" | "2h" | "1d" | "2h at 09:00" (anchored; xor with dailyAt/once)
  dailyAt       (create) "09:00" local time   (xor with every/once)
  target        session | background          (default: session; owner captured automatically)
  scope         global | project              (storage only; background defaults global)
  tier          read_only | suggest | mutate  (default read_only; shell forces mutate)
  missedWindow  catch_up_one | skip           (default catch_up_one)
  id            (cancel/enable/disable/run_now/history)
  limit         (history, default 10, max 50)
```

**Interval rules:** min `1m`, max `90d`; `once` allows seconds (`30s`) up to `90d`.
**Always `list` before `create`** to avoid duplicate jobs (no auto-dedup).
**Terminated jobs** (once fired / maxRuns reached) are disabled and skipped by due scans; re-enable clears the flag, or cancel + recreate.

## Update a job without replacing it

Use `schedule action=update id=<id> prompt="<new text>"` to change only the
prompt. List/inspect the existing job first and retain its old prompt for rollback.
Do not include creation fields: update accepts only `id` and nonempty `prompt`.
It preserves cadence/next slot, disabled or terminal state, lifetime budget,
run history, target, owner, workspace and privilege tier. It does not enable or
run the job. Shell commands and explicit success/failure overrides are unchanged.

Active or ambiguous executions reject edits: inspect/reconcile history first,
never clear reservations or replace identities to bypass the fence. Upgrade and
restart the dispatcher and reload clients if update is unavailable; do not edit
the authority database. Roll back with the same action and saved old text.

## Decisions

### `kind` — what should fire?

| Want | kind | Notes |
|---|---|---|
| Agent does the work (review, summarize, draft) | **prompt** (default) | Isolated contract + tier enforcement |
| Run a command; wake agent only sometimes | **shell** | No model tokens on quiet success; use `wakeOn=failure` for CI |
| Nudge the human only | **notify** | UI/console; no agent turn |
| Drop a note into the session | **message** | Display-only custom message; no agent turn |

**Shell rules:**
- Requires `command`. Always stored as `tier=mutate`.
- `wakeOn` default: `always` if any follow-up text (`prompt` / `successPrompt` / `failurePrompt`) is set, else `never`.
- Prefer **`wakeOn=failure`** for polls (pipeline, deploy, tests) so green stays silent.
- Follow-up priority: `successPrompt` → `failurePrompt` → `prompt` → generic review text.
- **Windows shell:** jobs run via Git Bash (MSYS) — the bare `bash` is ambiguous (PATH can resolve to the WSL launcher, which exits non-zero with no execution when no distro is installed). Override the binary with `PI_SCHEDULE_SHELL=/absolute/path/to/bash`.

Do **not** use `kind=shell` for open-ended investigation — use `kind=prompt` with `tier=mutate` so the agent chooses commands.

### Lifecycle — `once` vs recurring vs `maxRuns`

| Want | Use |
|---|---|
| Fire one time, then stop | **`once="10m"`** (relative; seconds allowed) |
| Recurring heartbeat / review | **`every`/`dailyAt`** (open-ended) |
| Bounded poll — stop after N checks | **`every` + `maxRuns=N`** |

A job that reaches its end state is **terminated** (`once` → one fire; `maxRuns` → after N deliveries, counting ok+error). Terminated = disabled + excluded from due scans. `run_now` refuses a terminated job (recreate instead); `enable` clears the flag to resume a `maxRuns` job.

### `every` vs `dailyAt`

| Want | Use | Examples |
|---|---|---|
| Relative cadence / heartbeat | `every` | polls, health checks, heartbeats: `30m`, `2h`, `1d` |
| Fixed grid on the clock (round hours, :30, …) | `every` + anchor | `every="2h at 09:00"` → 09:00, 11:00, 13:00… |
| A specific wall-clock time | `dailyAt` | morning reviews, end-of-day reports: `09:00`, `17:30` |

Rule of thumb: **polls → `every`; clock-aligned intervals → `every … at HH:MM`;
reports/reviews → `dailyAt`.** `dailyAt` is local timezone and DST-safe.

**Anchored intervals:** plain `every` counts from creation (a job made at
10:37 with `every="2h"` fires 12:37, 14:37…). Append `at HH:MM` (or
`from HH:MM`) to pin the phase to a wall clock you choose; the first run is
the next anchored tick, even if less than one interval away. Ticks step in
fixed milliseconds like all intervals — on DST days the phase can shift an
hour, so use `dailyAt` for DST-exact daily times.

### `scope` — storage, not execution

Background jobs default to global scope with their creating workspace captured.
Project jobs are explicitly registered with that workspace in the dispatcher;
Automatic project jobs require `schedule action=trust` in the project, or an interactive project-job creation. Inspect registered jobs before granting trust. Manual `run_now` does not grant ongoing trust.
Legacy `--project` file discovery is retired, not a required admission command.

- **project** (default when `.pi/` exists in cwd): tied to this repo. Use for
  anything repo-specific (security review, deps, tests). Launch pi from the
  project root so the cwd is right.
- **global**: visible across projects; use for cross-project / personal reminders
  and checks. Both scopes live in `~/.pi-schedule-authority/v1/authority.sqlite`;
  visibility never changes execution ownership.

### `tier` — pick by what the task must *run*

| Tier | Tools blocked on the fired turn | Use when |
|---|---|---|
| **read_only** (default) | All but known read tools, `schedule` reads, and the run-bound `schedule_outcome` receipt | Read/search/analyze only — codebase retrieval, reading files, summarizing. **Cannot run shell commands.** |
| **suggest** | Shell/terminal execution, peer messaging, schedule mutations | Drafting patches or proposals in-message (edits/writes allowed) but not executing shell, not committing. |
| **mutate** | none | The task must change files **or run shell** (`git`, `npm`, `gh`, scripts). This is the **only** tier that allows `bash`; use sparingly — it runs unattended. |

> ⚠️ The biggest gotcha: a task that needs the **shell** (e.g. `npm outdated`,
> `git log`, running a script) **must be `tier="mutate"`**. Both `read_only`
> **and** `suggest` block `bash` — `suggest` only unlocks `edit`/`write` for
> drafting, it does **not** unlock the shell. Default to the **lowest tier the
> task can actually succeed at.**

### `missedWindow` — what happens when a fire is overdue

- **catch_up_one** (default): fire once for the missed slot, then reschedule.
  Right when you don't want to miss a beat (reviews, reports).
- **skip**: only fire if still within grace (interval: `max(2×tick, 25% of period)`,
  capped at 15m; daily: 1h); otherwise roll forward **without firing**. Right
  when stale results are useless (hourly status polls, heartbeats).

## Writing the prompt (the part that matters)

Each fire is isolated, so the prompt is the whole brief. Checklist:

- **Goal in one line.** What is this run trying to produce?
- **Scope & inputs.** Which files/paths/packages/commands? Don't assume cwd context.
- **Expected output.** "Summarize findings", "list outdated packages with current→latest", "report No findings if clean".
- **Constraints.** "Focus only on `src/auth/`", "ignore devDependencies".
- **Escape hatch.** Tell it to say "No findings" when there's nothing — otherwise the model may fabricate to seem useful.

Good prompt (self-contained):

```
Review the code in src/auth/ for security issues (injection, auth bypass,
secrets). Summarize concrete findings with file:line. If none, reply exactly
"No findings". Do not modify anything.
```

Bad prompt (depends on context that won't exist):

```
check the thing we talked about and tell me if it's still broken
```

## Recipes

**`kind=prompt` + `read_only` — pure read/search, no shell (no `git`/`npm`/`gh`):**

```text
# Daily STATIC security review of auth code (no git → read_only is valid)
schedule action=create name="security-review"
  prompt="Review the code under src/auth/ for security issues (injection, auth bypass, exposed secrets). Cite file:line. If none, reply 'No findings'. Do not modify anything."
  dailyAt="09:00" target="background" tier="read_only"

# Daily scan for hardcoded secrets across src/ (read/search only)
schedule action=create name="secret-scan"
  prompt="Search src/ for hardcoded secrets, API keys, passwords, and credentials. List each hit as path:line with the token redacted. If none, reply 'No findings'."
  every="1d" target="background" tier="read_only" missedWindow="catch_up_one"
```

**`kind=shell` — direct command, wake only when useful:**

```text
# Poll CI every 5m; wake agent only on failure (quiet when green)
schedule action=create name="ci-poll" kind="shell"
  command="gh run list --limit 1 --json conclusion -q '.[0].conclusion' | grep -vq failure"
  wakeOn="failure"
  failurePrompt="Latest CI run failed. Inspect jobs/logs and propose or apply fixes."
  every="5m" target="background" missedWindow="skip"

# Run tests later and always review output
schedule action=create name="test-pass" kind="shell"
  command="npm test"
  wakeOn="always"
  prompt="Review this test output. If failed, fix; if passed, summarize."
  every="1d" target="background"
```

**`kind=notify` — human reminder, zero agent tokens:**

```text
schedule action=create name="stretch" kind="notify"
  prompt="Stand up and stretch for 2 minutes." every="1h"
```

**`kind=prompt` + `mutate` — agent must drive the shell:**

```text
# Daily dependency check — agent runs `npm outdated`, so tier=mutate
schedule action=create name="pkg-outdated"
  prompt="Run `npm outdated` for prod deps. Report meaningful updates as current→latest with a one-line rationale. If nothing meaningful, reply 'No findings'."
  every="1d" target="background" tier="mutate" missedWindow="skip"

# Morning standup prep — reads git log, so tier=mutate
schedule action=create name="standup-prep"
  prompt="Read recent git log (last ~2 days) and draft 3 standup bullets: done, next, blockers. One line each."
  dailyAt="09:15" target="background" tier="mutate"
```

## Guardrails & verification

- **Limits:** max 50 jobs per scope; max 10 creates/minute; at most 3 automatic
  background starts per dispatcher scan and one offer per idle receiver poll.
  Tight loops (e.g. `every 1m`) can still create noise.
- **Verify a job works before trusting it:**
  - `schedule action=run_now id=<id>` requests dispatcher arbitration. Session jobs
    require their requester owner/workspace; background jobs stay background.
    `pending` or `superseded` is request status, **not completed execution**.
  - Background CLI trigger: run the installed package's `src/worker.ts --job <id>`
    through its Node/tsx launcher. It only requests the dispatcher; no local scanner
    or `--project` discovery fallback exists.
  - `schedule action=history id=<id>` shows durable run states and execution details
    linking logs and `result.json`. Owner handoff is not settlement. A completed process is not application success.
  - `schedule action=list` shows jobs, timing, run count and pending/due owner status,
    including manual requests for disabled jobs. Offline views are read-only.
- **Privilege failures are silent-ish.** If a `read_only` job tries to run
  `bash`, the call is blocked and the run likely errors. Check `history` if a
  job's `lastStatus` is `error`.
- **Stop noise:** `action=disable` pauses a job (keeps it); `action=cancel`
  removes it from active listings while retaining historical run references.
  Don't leave noisy jobs running.
- **Visible owner closeout:** `schedule_outcome` ends the turn. Include a sanitized
  `handoff={summary,blocker,nextAction}` (use `blocker="none"` when appropriate).
  The owner card is the final handoff; do not assume a later reply. Set
  `handoff.routine=true` only for unchanged housekeeping such as lease renewals,
  never for material changes or a final assignment report.
  `notification=sent` means external delivery, not a chat reply. Background reports
  stay private; do not copy them into handoffs. See [outcome examples](../../docs/OUTCOMES.md#visible-owner-session-closeout).
- **Pause from an active run:** ordinary disable/cancel rejects active executors.
  Instead, call `schedule_outcome` as your final action with the current `runId`
  and `jobId`, actual application/notification outcomes, and `pauseAfterRun=true`.
  The dispatcher disables this job atomically at acknowledgement, preserving its
  run history and fencing. The receipt records a request, not proof of a pause;
  verify `enabled=false` in `schedule list` after settlement. Resume explicitly
  with `schedule action=enable id=<id>` once the blocker is resolved.
- **Authorization-blocked observers:** request a pause only when the entire job
  cannot make useful progress in future runs without human intervention. Report
  that blocker once and wait for human renewal/manual resume. Escalate blocked
  individual items without pausing; keep scanning even if all current items are blocked.
  On unchanged blocked state, do not repeat the notice; record `notification=not_required`
  if no new notification was needed. Notify again only when the blocker changes.
  Do not bypass authorization or modify unrelated schedules. Ordinary future-slot
  waits and transient failures a monitor should keep checking do not require a pause.

## Reference

- Reliability deep-dive (missed-window math, locks, ledger, fire caps):
  [../../docs/RELIABILITY.md](../../docs/RELIABILITY.md)
- Package README: [../../README.md](../../README.md)
