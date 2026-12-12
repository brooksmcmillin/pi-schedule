import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { Type } from "typebox";
import { Value } from "typebox/value";
import type { AuthorityJob, AuthorityRun, AuthorityState } from "./authority-types.js";
import { applicationSucceeded, isDismissibleFailure, runFailedOutcome } from "./outcome.js";
import { idempotencyKeyFor } from "./policy.js";
import { writePrivateJson, type DispatcherHealth } from "./watchdog-health.js";

const MINUTE = 60_000;
export const WATCHDOG_LIMITS = { healthMs: 2 * MINUTE, startMs: 2 * MINUTE, completionMs: 12 * MINUTE };
export interface WatchdogConfig { maintenanceUntil?: string; maintenanceJobIds?: string[] }
type SettledRun = Pick<AuthorityRun, "generation" | "slotId">;
export interface Observation {
  key: string; status: string; incident: boolean; jobId?: string; slotId?: string; successfulRunId?: string;
  runGeneration?: number;
  skip?: { through: string; nextRunAt: string; startedSlots: string[] };
  dismissedFailures?: SettledRun[]; closedInterruptions?: SettledRun[];
  soleFailure?: { generation: number; endedAt: string };
}
export interface AlertEvent { id: string; key: string; kind: "incident" | "recovery"; status: string; at: string; attempts: number; delivered?: boolean }
interface OpenIncident {
  id: string; status: string; successfulRunId?: string; runGeneration?: number; slotId?: string;
  dismissibleFailureGeneration?: number; // Older persisted alerts only bound already-classified failures.
}
export interface WatchdogState { version: 1; incidents: Record<string, OpenIncident>; outbox: AlertEvent[] }
export const emptyWatchdogState = (): WatchdogState => ({ version: 1, incidents: {}, outbox: [] });
const stateSchema = Type.Object({
  version: Type.Literal(1),
  incidents: Type.Record(Type.String(), Type.Object({
    id: Type.String(), status: Type.String(), successfulRunId: Type.Optional(Type.String()), slotId: Type.Optional(Type.String()),
    runGeneration: Type.Optional(Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER })),
    dismissibleFailureGeneration: Type.Optional(Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER })),
  })),
  outbox: Type.Array(Type.Object({
    id: Type.String(), key: Type.String(), kind: Type.Union([Type.Literal("incident"), Type.Literal("recovery")]),
    status: Type.String(), at: Type.String(), attempts: Type.Integer({ minimum: 0 }), delivered: Type.Optional(Type.Boolean()),
  })),
});

export function readWatchdogState(path: string): WatchdogState {
  let value: unknown;
  try { value = JSON.parse(readFileSync(path, "utf8")); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return emptyWatchdogState();
    throw new Error("Cannot read watchdog state; preserve it and restore a compatible backup");
  }
  if (!Value.Check(stateSchema, value)) throw new Error("Unsupported watchdog state; preserve it and upgrade or restore a compatible backup");
  return value;
}

export function persistAlerts(path: string, observations: Observation[], now: Date): WatchdogState {
  const state = reconcileAlerts(readWatchdogState(path), observations, now);
  writePrivateJson(path, state);
  return state;
}

const active = (run: AuthorityRun) => run.state === "claimed" || run.state === "started";
const successful = (run: AuthorityRun) => run.state === "completed" && !run.receiptInvalid && applicationSucceeded(run.receipt) && run.receipt?.notification !== "failed";

/** slotId is jobId:scheduled ISO timestamp; forced early slots carry manual:. */
function slotTime(job: AuthorityJob, run: AuthorityRun): number {
  const prefix = `${job.id}:`;
  return run.slotId.startsWith(prefix) ? Date.parse(run.slotId.slice(prefix.length)) : Date.parse(run.claimedAt);
}

export function inspectWatchdog(snapshot: AuthorityState, health: DispatcherHealth | undefined, now: Date, config: WatchdogConfig = {}, isTrusted: (path: string) => boolean = () => false): Observation[] {
  const at = now.getTime();
  const maintenance = Date.parse(config.maintenanceUntil ?? "") > at;
  const healthAge = at - Date.parse(health?.checkedAt ?? "");
  const healthy = Number.isFinite(healthAge) && healthAge <= WATCHDOG_LIMITS.healthMs;
  const observations: Observation[] = [{ key: `${snapshot.storeId}:dispatcher`, status: maintenance ? "maintenance" : healthAge < 0 ? "clock_adjustment" : healthy ? "healthy" : "dispatcher_unavailable: inspect pi-schedule-dispatcher.service and dispatcher-health.json", incident: !maintenance && !healthy }];
  for (const { job } of snapshot.jobs) {
    const key = `${snapshot.storeId}:job:${job.id}`;
    let successfulRunId: string | undefined;
    const runs = snapshot.runs.filter((run) => run.jobId === job.id);
    const through = job.skippedSlotsThrough;
    const skip = through ? { through, nextRunAt: job.nextRunAt,
      startedSlots: runs.filter((run) => run.startedAt && run.slotId.startsWith(`${job.id}:`) &&
        slotTime(job, run) <= Date.parse(through)).map((run) => run.slotId) } : undefined;
    const dismissedFailures = runs
      .filter((run) => run.generation <= (job.recoveredFailuresDismissedThrough ?? 0) && isDismissibleFailure(run))
      .map(({ generation, slotId }) => ({ generation, slotId }));
    const dismissedGenerations = new Set(dismissedFailures.map((run) => run.generation));
    const closedInterruptions = runs
      .filter((run) => run.recoveredAfterReboot === "interrupted" && !runFailedOutcome(run))
      .map(({ generation, slotId }) => ({ generation, slotId }));
    runs.sort((a, b) => b.generation - a.generation);
    const success = runs.find(successful);
    const [failure, otherFailure] = runs.filter((run) =>
      run.generation > (success?.generation ?? 0) && runFailedOutcome(run));
    const add = (status: string, incident = false, run?: AuthorityRun) => observations.push({
      key, jobId: job.id, status, incident, slotId: run?.slotId ?? (incident ? idempotencyKeyFor(job) : undefined), successfulRunId,
      dismissedFailures: dismissedFailures.length ? dismissedFailures : undefined,
      closedInterruptions: closedInterruptions.length ? closedInterruptions : undefined,
      skip,
      soleFailure: !otherFailure && failure?.endedAt ? { generation: failure.generation, endedAt: failure.endedAt } : undefined,
      runGeneration: incident && run?.state !== "claimed" ? run?.generation : undefined,
    });
    if (maintenance || config.maintenanceJobIds?.includes(job.id)) { add("maintenance"); continue; }
    if (job.cancelled) { add("disabled"); continue; }
    successfulRunId = success?.runId;
    const latest = runs[0];
    const running = runs.find(active);
    // A new attempt does not erase a previous failed/overdue outcome until success or explicit dismissal.
    const unresolved = runs.slice(0, runs.findIndex(successful) < 0 ? runs.length : runs.findIndex(successful))
      .filter((run) => (run.state !== "interrupted" || run.startedAt) &&
        !dismissedGenerations.has(run.generation));
    const disabled = !job.enabled && !job.terminated;
    const bad = unresolved.find(disabled ? isDismissibleFailure : runFailedOutcome);
    if (bad) {
      add(disabled && bad.recoveredAfterReboot ? "failed_outcome: inspect recovered run/application/notification receipt" :
        "failed_outcome: inspect run/application/notification receipt; reconcile before any replay", true, bad);
      continue;
    }
    if (disabled) { add("disabled"); continue; }
    if (running?.uncertainty) { add("unknown_execution: reconcile executor and external effects; do not retry blindly", true, running); continue; }
    if (running?.startedAt && at - Date.parse(running.startedAt) > WATCHDOG_LIMITS.completionMs && job.action === "prompt") {
      add("stale_running: inspect executor; watchdog never stops or retries it", true, running); continue;
    }
    const overdue = unresolved.find((run) => !run.recoveredAfterReboot && at - slotTime(job, run) > WATCHDOG_LIMITS.completionMs);
    if (overdue) { add("completion_overdue: no successful application receipt by slot+12m", true, overdue); continue; }
    if (running) {
      if (!running.startedAt && at - slotTime(job, running) > WATCHDOG_LIMITS.startMs) add("start_overdue: claimed slot has no start", true, running);
      else add("running", false, running);
      continue;
    }
    if (job.terminated) { add(latest && successful(latest) ? "terminated_success" : "terminated_outcome_pending"); continue; }
    if (at > Date.parse(job.nextRunAt)) {
      if (job.scope === "project" && !job.manualRequested && (!job.projectPath || !isTrusted(job.projectPath))) {
        add("waiting_for_project_trust"); continue;
      }
      // Owner availability is deliberately not inferred from background receipts.
      if (job.target === "session") { add("owner_unavailable_or_busy: waiting for exact idle session"); continue; }
      if (at - Date.parse(job.nextRunAt) > WATCHDOG_LIMITS.completionMs) add("completion_overdue: due slot has no successful completion", true);
      else if (at - Date.parse(job.nextRunAt) > WATCHDOG_LIMITS.startMs) add("start_overdue: due slot has no start", true);
      else add("due");
    } else add(latest && successful(latest) ? "scheduled_success" : "scheduled");
  }
  return observations;
}

/** One open incident per job, not one per reason/slot. Persist before attempting delivery. */
export function reconcileAlerts(previous: WatchdogState, observations: Observation[], now: Date): WatchdogState {
  const state = structuredClone(previous);
  const current = new Map(observations.map((entry) => [entry.key, entry]));
  const openings = new Map(state.outbox.filter((event) => event.kind === "incident").map((event) => [event.id, event]));
  for (const [key, incident] of Object.entries(state.incidents)) {
    const observed = current.get(key);
    const generation = incident.runGeneration ?? incident.dismissibleFailureGeneration;
    const opening = openings.get(incident.id);
    const openedAt = Date.parse(opening?.at ?? "");
    const hasBinding = generation !== undefined || incident.slotId !== undefined;
    const matches = (run: SettledRun) => generation !== undefined
      ? run.generation === generation : run.slotId === incident.slotId;
    // The legacy opening timestamp predates its authority read and cannot rank competing failures.
    const soleFailure = observed?.soleFailure;
    const legacyFailure = !hasBinding && opening?.status.startsWith("failed_outcome:") &&
      soleFailure && Date.parse(soleFailure.endedAt) <= openedAt ? soleFailure : undefined;
    const dismissed = observed?.dismissedFailures?.some((run) => hasBinding ? matches(run) :
      !observed.incident && run.generation === legacyFailure?.generation);
    const interruptionClosed = hasBinding && observed?.closedInterruptions?.some(matches);
    const skip = observed?.skip;
    const prefix = `${observed?.jobId}:`;
    const slotAt = incident.slotId?.startsWith(prefix) ? Date.parse(incident.slotId.slice(prefix.length)) : NaN;
    // A skip advances past older unstarted slots, but cannot resolve an attempted slot or one currently due.
    const skipped = generation === undefined && incident.slotId !== undefined && skip &&
      slotAt <= Date.parse(skip.through) && slotAt < Date.parse(skip.nextRunAt) && !skip.startedSlots.includes(incident.slotId);
    const newSuccess = observed?.successfulRunId && observed.successfulRunId !== incident.successfulRunId;
    if (!dismissed && !interruptionClosed && !skipped && !newSuccess) {
      if (observed?.incident) {
        incident.status = observed.status;
        if (legacyFailure && legacyFailure.generation === observed.runGeneration) {
          incident.runGeneration = legacyFailure.generation;
        }
        continue;
      }
      // A new attempt or clock rollback is not recovery on its own.
      if (observed && ["running", "scheduled", "due", "terminated_outcome_pending", "clock_adjustment"].includes(observed.status)) continue;
    }
    const status = dismissed ? "disabled" : newSuccess ? "successful_application_completion" :
      interruptionClosed ? "reboot_interruption_closed" : skipped ? "missed_window_skipped" : observed?.status ?? "job_removed";
    state.outbox.push({ id: randomUUID(), key, kind: "recovery", status, at: now.toISOString(), attempts: 0 });
    delete state.incidents[key];
  }
  for (const observed of observations) {
    if (!observed.incident || state.incidents[observed.key]) continue;
    const id = randomUUID();
    state.incidents[observed.key] = {
      id, status: observed.status, successfulRunId: observed.successfulRunId,
      runGeneration: observed.runGeneration, slotId: observed.slotId,
    };
    state.outbox.push({ id, key: observed.key, kind: "incident", status: observed.status, at: now.toISOString(), attempts: 0 });
  }
  return state;
}
