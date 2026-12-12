# Dispatcher operation

One long-lived dispatcher per user owns scheduling and all authority mutations.
Start the entry point with Node >=22.13 from an installed checkout:

```sh
npm run dispatcher
```

For continuous operation, `node docs/install-worker.mjs` now generates a systemd
user **dispatcher** service with absolute executable/loader/source paths, stable
HOME, `Restart=on-failure` and process-group shutdown. It generates only; it does
not start services or migrate live data. Follow [installation, migration and
rollback](MIGRATION.md) before activation. `npm run doctor` reports runtime and
registered-client identity, readiness and legacy-detection uncertainty.

The service holds a separate SQLite writer lock for its lifetime. A second
instance fails without stealing the live socket. After a crash, SQLite releases
the lock; its next holder may remove an unresponsive old socket. A responsive
foundation authority listener must be stopped first, never unlinked while live.
Active state lives only in `~/.pi-schedule-authority/v1/`. The explicit migration
command backs up and retires legacy JSON paths; the dispatcher never scans them.
This is cooperating same-user software, not containment against malicious code
running with the same UID. Unix sockets are required; Windows service support is
not supplied by this dispatcher transport.

## Clients, ownership and failures

- The extension registers only a schedule client and an owner receiver, not a
  local due-job ticker. The compatibility worker CLI requests dispatcher scans.
- Create sends definition fields only. Dispatcher time sets initial timing and
  IDs; create/edit/cancel/manual-run requests are centrally arbitrated. Scope
  limits and the create rate limit are enforced in the dispatcher.
- An unclaimed automatic project slot waiting for consent reports `waiting_for_project_trust`, not an owner or timing incident. Active and failed executions are still monitored.
- Global/project scope controls listing/edit visibility. Delivery additionally
  requires the explicit target, absolute execution workspace and, for session
  work, exact session ID plus current registration generation.
- Each idle receiver pulls one offer. The dispatcher claims it before offering;
  receiver checks current identity/idle state, requests a fenced begin, executes,
  then sends a fenced acknowledgment only after execution. Prompt handoff is
  recorded separately; the receiver waits for `agent_settled` before completion.
  Application and notification receipts remain separate from both. Becoming busy before any effect safely
  defers the offer. Busy/closed owners are never substituted or sent follow-ups.
- Reconnection revokes unstarted offers. Restart may reconcile claimed/pre-effect
  offers. **Started** runs remain active/ambiguous by default: inspect history,
  executor/results and external effects before explicit recovery. Elapsed time
  is not proof that an executor stopped. The Linux opt-in below advances cadence
  after a host reboot; it never replays the interrupted slot.
- `run_now` returns pending/superseded, not invented completion. It preserves
  manual override of disabled/nonterminal jobs and missed-window skip; automatic
  scans still ignore disabled jobs. Re-enabling clears a once/maxRuns terminal
  flag as before. Cancel retains a hidden definition for historical run fences.
- Missing/incompatible dispatcher gives actionable status. List/history use a
  read-only persisted authority view; no local JSON or scheduling fallback exists.
  A transport error can mean an unknown mutation result: inspect list/history
  before retrying. Execution acknowledgment is not application outcome certification.

## Opt in to cadence recovery after a Linux reboot

Use this only for recurring background jobs that start from fresh state and can
safely run again even if the previous external outcome is unknown. Evaluate
application side effects (including duplicate notifications) before opting in.
Add the exact job IDs, comma-separated, in a systemd user service drop-in:

```ini
[Service]
Environment=PI_SCHEDULE_RESUME_AFTER_REBOOT=<job-id>
```

Before opting in, check the dispatcher unit with `systemctl --user cat
pi-schedule-dispatcher.service` and, if installed, check the watchdog unit too.
Update old checkout paths rather than just restarting units. Upgrade and reload
all Pi clients using this authority while idle: even clients that do not use the
opted-in job read the full snapshot. Install the drop-in with `systemctl --user
edit pi-schedule-dispatcher.service`, then restart the service in an idle window.
Verify `schedule list` and `schedule history`. If the watchdog is installed,
verify its next result too (an incident is not an unreadable authority snapshot).
The dispatcher records the host/boot identity at the beginning of opted-in runs.
Use this only with host-local authority state and a unique, stable Linux machine
ID. Reconcile any copied or moved authority before enabling the opt-in. Only a
different boot on the same machine releases a started run automatically;
service-only restarts, missing identity, and jobs not opted in still require
[explicit reconciliation](OUTCOMES.md). If the next cadence timestamp is not
supported by the authority, the run stays unknown and other jobs can proceed.
Explicit reconciliation still requires a supported next cadence timestamp.
Pre-upgrade runs have no recorded boot identity and must be reconciled once by
an operator. Do not start a legacy timer
or edit authority state by hand. Inspect [outcome handling](OUTCOMES.md) before
downgrading: older builds may reject authority snapshots containing these fields.
A missed-window skip or dismissal of a self-paused failure can also write new
snapshot fields without reboot opt-in; coordinate reader upgrades before use.

## Lifecycle/consumer map and verification

| Transition | Producer → consumer / authority | Focused check |
| --- | --- | --- |
| Startup | `Dispatcher.start` → singleton lock/socket → background scan | Concurrent-start and restart tests |
| Wait | `SchedulerClient.listForCwd` / `OwnerReceiver.poll` → pending due definitions; no substitute owner | Busy/closed and offline tests |
| Dispatch | `Dispatcher.prepare` → persisted fence → background executor or exact receiver begin/finish | Six-process duplicate-slot benchmark and composed action tests |
| Restart | Authority runs → new dispatcher; claimed pre-effect recoverable, started ambiguous blocked unless opted-in Linux reboot is proven | Interrupted-run and reboot-recovery tests |
| Replay | Same captured slot → transactional claim; generation on every start/ack | Concurrent manual/timer and stale-connection tests |

`authority-protocol.ts` owns runtime TypeBox request schemas; `AuthorityRequest`
is derived from them, with no generated-client refresh. `tool.ts`, `client.ts`,
`receiver.ts`, `worker.ts` and the dispatcher are direct consumers. CI's build job
has no PR path filters and runs typecheck plus all `test/*.test.ts` through Vitest;
new dispatcher/client/receiver/worker tests are included. Local benchmarks use
real Unix sockets, SQLite and competing OS clients, with synthetic owner UI/model
and background executor seams. They do not prove deployed service supervision,
model behavior, application success, cross-host routing or a successful live cutover.
