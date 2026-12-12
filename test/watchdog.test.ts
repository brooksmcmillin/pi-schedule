import { describe, expect, it } from "vitest";
import { mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AuthorityJob, AuthorityRun, AuthorityState } from "../src/authority-types.js";
import { emptyWatchdogState, inspectWatchdog, persistAlerts, readWatchdogState, reconcileAlerts } from "../src/watchdog.js";
const at = "2026-11-09T00:00:00.000Z";
const clock = (minutes: number) => new Date(Date.parse(at) + minutes * 60_000);
const job = (overrides: Partial<AuthorityJob> = {}): AuthorityJob => ({
  id: "job", name: "check", prompt: "inspect", target: "background", executionCwd: "/workspace", action: "prompt",
  schedule: { type: "interval", everyMs: 3600000, every: "1h" }, scope: "global", enabled: true,
  missedWindow: "catch_up_one", tier: "read_only", createdAt: at, updatedAt: at, lastRunAt: null,
  nextRunAt: at, runCount: 0, lastStatus: null, ...overrides,
});
const run = (overrides: Partial<AuthorityRun> = {}): AuthorityRun => ({
  storeId: "store", jobId: "job", slotId: `job:${at}`, runId: "run", generation: 1, ownerId: "dispatcher",
  state: "started", claimedAt: at, startedAt: at, updatedAt: at, protocolVersion: 2, buildId: "test", ...overrides,
});
const snapshot = (j = job(), runs: AuthorityRun[] = []): AuthorityState => ({ schemaVersion: 1, storeId: "store", jobs: [{ job: j, generation: runs.length }], runs });
const observe = (minutes: number, j = job(), runs: AuthorityRun[] = []) => inspectWatchdog(snapshot(j, runs), { checkedAt: clock(minutes).toISOString() }, clock(minutes));
const jobStatus = (minutes: number, j = job(), runs: AuthorityRun[] = []) => observe(minutes, j, runs)[1]!;
const receipt = { version: 1 as const, runId: "run", jobId: "job", application: "succeeded" as const, notification: "sent" as const };

describe("watchdog detection", () => {
  it.each(["session", "background"] as const)("distinguishes automatic %s trust waits from unresolved outcomes", (target) => {
    const project = job({ target, scope: "project", projectPath: "/workspace" });
    expect(jobStatus(15, project)).toMatchObject({ status: "waiting_for_project_trust", incident: false });
    expect(jobStatus(15, { ...project, manualRequested: true }).status).not.toBe("waiting_for_project_trust");
    expect(inspectWatchdog(snapshot(project), { checkedAt: at }, clock(15), {}, () => true)[1]?.status).not.toBe("waiting_for_project_trust");
    expect(jobStatus(15, project, [run({ state: "failed" })]).incident).toBe(true);
    expect(jobStatus(15, project, [run()]).incident).toBe(true);
  });
  it("uses strict 2m health/start and 12m slot deadlines", () => {
    expect(inspectWatchdog(snapshot(), { checkedAt: at }, clock(2))[0]?.incident).toBe(false);
    expect(inspectWatchdog(snapshot(), { checkedAt: at }, clock(2.01))[0]?.incident).toBe(true);
    expect(inspectWatchdog(snapshot(), undefined, clock(0))[0]?.incident).toBe(true);
    expect(jobStatus(2).incident).toBe(false);
    expect(jobStatus(2.01).status).toMatch(/^start_overdue/);
    expect(jobStatus(12).status).toMatch(/^start_overdue/);
    expect(jobStatus(12.01).status).toMatch(/^completion_overdue/);
  });
  it("detects late starts separately from running prompts and successful execution without an app receipt", () => {
    const j = job({ nextRunAt: clock(60).toISOString() });
    expect(jobStatus(3, j, [run({ state: "claimed", startedAt: undefined })]).status).toMatch(/^start_overdue/);
    expect(jobStatus(12, j, [run()]).incident).toBe(false);
    expect(jobStatus(12.01, j, [run()]).status).toMatch(/^stale_running/);
    expect(jobStatus(13, j, [run({ state: "completed" })]).status).toMatch(/^completion_overdue/);
    // Late start at 11m still has the original slot+12m completion budget.
    expect(jobStatus(13, j, [run({ startedAt: clock(11).toISOString() })]).status).toMatch(/^completion_overdue/);
    expect(jobStatus(13, j, [run({ state: "completed", receipt })]).incident).toBe(false);
  });
  it.each(["failed", "blocked_before_scan", "partial"] as const)("alerts on %s receipt on the next check", (application) => {
    expect(jobStatus(1, job(), [run({ state: "completed", receipt: { ...receipt, application } })]).status).toMatch(/^failed_outcome/);
  });
  it("alerts immediately for process failure, invalid receipt, notification failure and ambiguous executors", () => {
    for (const r of [run({ state: "failed" }), run({ state: "completed", receiptInvalid: true }), run({ receipt: { ...receipt, notification: "failed" } })]) {
      expect(jobStatus(1, job(), [r]).status).toMatch(/^failed_outcome/);
    }
    expect(jobStatus(1, job(), [run({ uncertainty: "executor_or_effect_unknown" })]).status).toMatch(/^unknown_execution/);
  });
  it("distinguishes disabled, maintenance, exact-owner waiting and automatic termination outcomes", () => {
    expect(jobStatus(90, job({ enabled: false })).status).toBe("disabled");
    expect(jobStatus(90, job({ target: "session", ownerSessionId: "owner" })).status).toMatch(/^owner_unavailable_or_busy/);
    expect(inspectWatchdog(snapshot(), undefined, clock(90), { maintenanceUntil: clock(100).toISOString() }).every((o) => o.status === "maintenance")).toBe(true);
    expect(inspectWatchdog(snapshot(), { checkedAt: at }, clock(90), { maintenanceJobIds: ["job"] })[1]?.status).toBe("maintenance");
    for (const terminated of ["once", "maxRuns"] as const) {
      expect(jobStatus(13, job({ enabled: false, terminated }), [run({ state: "completed" })]).incident).toBe(true);
      expect(jobStatus(13, job({ enabled: false, terminated }), [run({ state: "completed", receipt })]).status).toBe("terminated_success");
    }
  });
  it("ignores proven pre-effect interruptions awaiting the owner", () => {
    expect(jobStatus(13, job({ target: "session", ownerSessionId: "owner" }), [run({ state: "interrupted", startedAt: undefined })]).incident).toBe(false);
  });
});

describe("durable incident reconciliation", () => {
  it("does not recover a dispatcher incident from a future heartbeat after clock rollback", () => {
    let state = reconcileAlerts(emptyWatchdogState(), inspectWatchdog(snapshot(), { checkedAt: at }, clock(3)), clock(3));
    const count = state.outbox.length;
    state = reconcileAlerts(state, inspectWatchdog(snapshot(), { checkedAt: at }, clock(-5)), clock(-5));
    expect(state.outbox).toHaveLength(count);
    expect(state.incidents["store:dispatcher"]).toBeDefined();
  });
  it("persists private state before delivery and reloads one incident across checks", () => {
    const root = mkdtempSync(join(tmpdir(), "watchdog-state-"));
    try {
      const path = join(root, "alerts.json");
      persistAlerts(path, observe(3), clock(3));
      persistAlerts(path, observe(200), clock(200));
      expect(readWatchdogState(path).outbox).toHaveLength(1);
      expect(statSync(path).mode & 0o777).toBe(0o600);
      const success = observe(201, job({ nextRunAt: clock(260).toISOString() }), [run({ state: "completed", receipt })]);
      persistAlerts(path, success, clock(201));
      persistAlerts(path, success, clock(202));
      expect(readWatchdogState(path).outbox.map((e) => e.kind)).toEqual(["incident", "recovery"]);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
  it("deduplicates across slots/reasons/restarts, sleep catch-up and clock rollback; recovers once", () => {
    let state = reconcileAlerts(emptyWatchdogState(), observe(3), clock(3));
    expect(state.outbox).toHaveLength(1);
    state = reconcileAlerts(JSON.parse(JSON.stringify(state)), observe(200), clock(200));
    state = reconcileAlerts(state, observe(-5), clock(-5));
    state = reconcileAlerts(state, observe(3), clock(3));
    expect(state.outbox).toHaveLength(1);
    // New in-flight work cannot recover a failed/overdue previous incident.
    state = reconcileAlerts(state, observe(4, job(), [run()]), clock(4));
    expect(state.outbox).toHaveLength(1);
    const success = observe(5, job({ nextRunAt: clock(60).toISOString() }), [run({ state: "completed", receipt })]);
    state = reconcileAlerts(state, success, clock(5));
    state = reconcileAlerts(state, success, clock(6));
    expect(state.outbox.map((e) => e.kind)).toEqual(["incident", "recovery"]);
    expect(state.incidents).toEqual({});
  });
  it.each(["due", "active"])("recovers an intervening successful generation with the next short-cadence slot %s", (next) => {
    const failed = run({ state: "failed" });
    let state = reconcileAlerts(emptyWatchdogState(), observe(1, job(), [failed]), clock(1));
    const succeeded = run({ runId: "success", generation: 2, state: "completed", receipt: { ...receipt, runId: "success" } });
    const pending = run({ runId: "pending", generation: 3, slotId: `job:${clock(4).toISOString()}`, startedAt: clock(4).toISOString() });
    const j = job({ schedule: { type: "interval", everyMs: 60_000, every: "1m" }, nextRunAt: clock(4).toISOString() });
    const runs = next === "active" ? [failed, succeeded, pending] : [failed, succeeded];
    state = reconcileAlerts(state, observe(5, j, runs), clock(5));
    state = reconcileAlerts(JSON.parse(JSON.stringify(state)), observe(5, j, runs), clock(5));
    expect(state.outbox.map((e) => e.kind)).toEqual(["incident", "recovery"]);
    expect(state.outbox[1]?.status).toBe("successful_application_completion");
    const nextFailure = run({ ...pending, state: "failed" });
    state = reconcileAlerts(state, observe(6, j, [failed, succeeded, nextFailure]), clock(6));
    state = reconcileAlerts(state, observe(7, j, [failed, succeeded, nextFailure]), clock(7));
    expect(state.outbox.map((e) => e.kind)).toEqual(["incident", "recovery", "incident"]);
  });
  it("rejects an otherwise successful receipt marked invalid", () => {
    expect(jobStatus(1, job(), [run({ state: "completed", receipt, receiptInvalid: true })]).status).toMatch(/^failed_outcome/);
  });
  it("keeps failure visible during a new attempt until a successful result", () => {
    const failed = run({ state: "failed" });
    const newer = run({ runId: "next", generation: 2, startedAt: clock(10).toISOString() });
    expect(jobStatus(11, job(), [failed, newer]).status).toMatch(/^failed_outcome/);
  });
  it.each(["scheduled", "next failure"])("retires a recovered generation dismissed between samples: %s", (firstSample) => {
    const root = mkdtempSync(join(tmpdir(), "watchdog-dismissal-"));
    try {
      const path = join(root, "alerts.json");
      const key = "store:job:job";
      const recovered = run({ state: "failed", recoveredAfterReboot: "worker_error" });
      const next = run({ runId: "later", slotId: `job:${clock(5).toISOString()}`, generation: 2, state: "failed", recoveredAfterReboot: "worker_error" });
      const scheduled = job({ nextRunAt: clock(60).toISOString() });
      const initial = persistAlerts(path, observe(3, scheduled, [recovered]), clock(3));
      const original = initial.incidents[key]!;
      expect(readWatchdogState(path).incidents[key]).toMatchObject({ id: original.id, runGeneration: 1 });
      const reenabled = { ...scheduled, recoveredFailuresDismissedThrough: 1 };
      if (firstSample === "scheduled") {
        const resolved = persistAlerts(path, observe(4, reenabled, [recovered]), clock(4));
        expect(resolved.incidents).toEqual({});
        expect(resolved.outbox.map((event) => event.kind)).toEqual(["incident", "recovery"]);
      }
      const observations = observe(6, reenabled, [recovered, next]);
      persistAlerts(path, observations, clock(6));
      const state = persistAlerts(path, observations, clock(7));
      expect(state.outbox.map((event) => event.kind)).toEqual(["incident", "recovery", "incident"]);
      expect(state.outbox[1]).toMatchObject({ key, status: "disabled" });
      expect(state.incidents[key]).toMatchObject({ id: state.outbox[2]?.id, runGeneration: 2 });
      expect(state.incidents[key]?.id).not.toBe(original.id);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
  it.each([true, false])("only retires an unknown execution if that generation became a dismissed failure (%s)", (dismissed) => {
    const root = mkdtempSync(join(tmpdir(), "watchdog-unknown-dismissal-"));
    try {
      const path = join(root, "alerts.json");
      const key = "store:job:job";
      const scheduled = job({ nextRunAt: clock(60).toISOString() });
      const unknown = run({ generation: 2, uncertainty: "executor_or_effect_unknown" });
      const original = persistAlerts(path, observe(3, scheduled, [unknown]), clock(3)).incidents[key]!;
      expect(original.status).toMatch(/^unknown_execution/);
      const resolved = run({ generation: 2, state: "failed", recoveredAfterReboot: dismissed ? "worker_error" : undefined });
      const older = run({ generation: 1, runId: "older", state: "failed", recoveredAfterReboot: "worker_error" });
      const next = run({ generation: 3, runId: "next", slotId: `job:${clock(5).toISOString()}`, state: "failed" });
      const reenabled = { ...scheduled, recoveredFailuresDismissedThrough: 2 };
      const observations = observe(6, reenabled, [older, resolved, next]);
      expect(JSON.parse(JSON.stringify(observations))[1]?.dismissedFailures.map((entry: AuthorityRun) => entry.generation))
        .toEqual(dismissed ? [1, 2] : [1]);
      persistAlerts(path, observations, clock(6));
      const state = persistAlerts(path, observations, clock(7));
      expect(state.outbox.map((event) => event.kind)).toEqual(dismissed ? ["incident", "recovery", "incident"] : ["incident"]);
      expect(state.incidents[key]?.id).toBe(dismissed ? state.outbox[2]?.id : original.id);
      if (dismissed) expect(state.outbox[1]).toMatchObject({ key, status: "disabled" });
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
  it.each([true, false])("closes a clean reboot interruption without recording success (intermediate sample: %s)", (sample) => {
    const scheduled = job({ nextRunAt: clock(60).toISOString() });
    const unknown = run({ uncertainty: "executor_or_effect_unknown" });
    let state = reconcileAlerts(emptyWatchdogState(), observe(3, scheduled, [unknown]), clock(3));
    const interrupted = run({ state: "failed", recoveredAfterReboot: "interrupted" });
    if (sample) {
      state = reconcileAlerts(state, observe(4, scheduled, [interrupted]), clock(4));
      expect(state.incidents).toEqual({});
    }
    const next = run({ state: "failed", generation: 2, runId: "next", slotId: `job:${clock(60).toISOString()}` });
    const observations = observe(61, scheduled, [interrupted, next]);
    state = reconcileAlerts(reconcileAlerts(state, observations, clock(61)), observations, clock(62));
    expect(state.outbox.map((event) => event.kind)).toEqual(["incident", "recovery", "incident"]);
    expect(state.outbox[1]?.status).toBe("reboot_interruption_closed");
  });
  it.each([true, false])("only retires the overdue slot that was dismissed (%s)", (sameSlot) => {
    const key = "store:job:job";
    const initial = reconcileAlerts(emptyWatchdogState(), observe(13), clock(13));
    expect(initial.incidents[key]?.status).toMatch(/^completion_overdue/);
    const dismissed = run({ slotId: `job:${clock(sameSlot ? 0 : -60).toISOString()}`,
      state: "failed", claimedAt: clock(14).toISOString(), recoveredAfterReboot: "worker_error" });
    const next = run({ generation: 2, runId: "next", slotId: `job:${clock(60).toISOString()}`, state: "failed" });
    const reenabled = job({ nextRunAt: clock(120).toISOString(), recoveredFailuresDismissedThrough: 1 });
    const observations = observe(61, reenabled, [dismissed, next]);
    const state = reconcileAlerts(JSON.parse(JSON.stringify(initial)), observations, clock(61));
    expect(state.outbox.map((event) => event.kind)).toEqual(sameSlot ? ["incident", "recovery", "incident"] : ["incident"]);
    expect(state.incidents[key]?.id).toBe(sameSlot ? state.outbox[2]?.id : initial.incidents[key]?.id);
  });
  it.each([false, true])("two skipped slots retire the original overdue alert only if it never started (%s)", (started) => {
    let state = reconcileAlerts(emptyWatchdogState(), observe(13), clock(13));
    const first = started ? [run({ state: "completed", startedAt: clock(14).toISOString() })] : [];
    const unknown = run({ generation: 2, runId: "unknown", slotId: `job:${clock(60).toISOString()}`,
      claimedAt: clock(60).toISOString(), startedAt: clock(60).toISOString(), uncertainty: "executor_or_effect_unknown" });
    const nextJob = job({ nextRunAt: clock(60).toISOString(), skippedSlotsThrough: clock(30).toISOString() });
    state = reconcileAlerts(state, observe(61, nextJob, [...first, unknown]), clock(61));
    const closed = { ...unknown, state: "failed" as const, recoveredAfterReboot: "interrupted" as const, uncertainty: undefined };
    const failed = run({ generation: 3, runId: "failed", slotId: `job:${clock(120).toISOString()}`, state: "failed" });
    state = reconcileAlerts(state, observe(121, { ...nextJob, nextRunAt: clock(180).toISOString() }, [...first, closed, failed]), clock(121));
    expect(state.outbox.map(({ kind }) => kind)).toEqual(started ? ["incident"] : ["incident", "recovery", "incident", "recovery", "incident"]);
    if (!started) {
      expect(state.outbox[1]?.status).toBe("missed_window_skipped");
      expect(state.outbox[2]?.status).toMatch(/^unknown_execution:/);
      expect(state.outbox[3]?.status).toBe("reboot_interruption_closed");
      expect(state.outbox[4]?.status).toMatch(/^failed_outcome:/);
    }
  });
  it("keeps a due-slot alert bound to its slot across replacement of an unstarted claim", () => {
    const slotId = `job:${at}`;
    const claim = run({ slotId, state: "claimed", claimedAt: clock(14).toISOString(), startedAt: undefined });
    let state = reconcileAlerts(emptyWatchdogState(), observe(13), clock(13));
    state = reconcileAlerts(state, observe(15, job(), [claim]), clock(15));
    const abandoned = { ...claim, state: "interrupted" as const };
    const replacement = run({ slotId, generation: 2, runId: "replacement", state: "failed", recoveredAfterReboot: "worker_error" });
    const next = run({ generation: 3, runId: "next", state: "failed", slotId: `job:${clock(60).toISOString()}` });
    const reenabled = job({ nextRunAt: clock(120).toISOString(), recoveredFailuresDismissedThrough: 2 });
    state = reconcileAlerts(state, observe(61, reenabled, [abandoned, replacement, next]), clock(61));
    expect(state.outbox.map((event) => event.kind)).toEqual(["incident", "recovery", "incident"]);
  });
  it.each([true, false])("closes a legacy alert only when the dismissed failure can be identified (sole failure: %s)", (soleFailure) => {
    const key = "store:job:job";
    const status = "failed_outcome: inspect run/application/notification receipt; reconcile before any replay";
    const legacy = { version: 1 as const, incidents: { [key]: { id: "original", status } },
      outbox: [{ id: "original", key, kind: "incident" as const, status, at: clock(3).toISOString(), attempts: 1 }] };
    const dismissed = run({ state: "completed", endedAt: clock(1).toISOString(),
      receipt: { ...receipt, application: "failed", pauseAfterRun: true } });
    // The second failure can commit after the opening timestamp but before the snapshot is read.
    const concurrent = run({ generation: 2, runId: "concurrent", slotId: `job:${clock(2).toISOString()}`,
      state: "failed", claimedAt: clock(2).toISOString(), endedAt: clock(3.001).toISOString() });
    const later = run({ generation: 3, runId: "later", slotId: `job:${clock(60).toISOString()}`,
      state: "failed", claimedAt: clock(60).toISOString(), endedAt: clock(61).toISOString() });
    const reenabled = job({ nextRunAt: clock(120).toISOString(), recoveredFailuresDismissedThrough: 1 });
    const state = reconcileAlerts(legacy, observe(61, reenabled, soleFailure ? [dismissed] : [dismissed, concurrent, later]), clock(61));
    expect(state.outbox.map((event) => event.kind)).toEqual(soleFailure ? ["incident", "recovery"] : ["incident"]);
    expect(state.incidents[key]?.id).toBe(soleFailure ? undefined : "original");
  });
  it.each(["interrupted", "worker_error"] as const)("does not recover a legacy failure alert for an unrelated %s", (outcome) => {
    const key = "store:job:job";
    const scheduled = job({ nextRunAt: clock(120).toISOString() });
    const failed = run({ state: "failed", endedAt: at });
    const active = run({ generation: 2, runId: "active", slotId: `job:${clock(1).toISOString()}`,
      claimedAt: clock(1).toISOString(), startedAt: clock(1).toISOString() });
    const initial = reconcileAlerts(emptyWatchdogState(), observe(3, scheduled, [failed, active]), clock(3));
    delete initial.incidents[key]!.runGeneration;
    delete initial.incidents[key]!.slotId;
    const closed = { ...active, state: "failed" as const, recoveredAfterReboot: outcome, endedAt: clock(4).toISOString() };
    scheduled.recoveredFailuresDismissedThrough = 2;
    const later = run({ generation: 3, runId: "later", slotId: `job:${clock(60).toISOString()}`,
      claimedAt: clock(60).toISOString(), state: "failed" });
    const state = reconcileAlerts(initial, observe(61, scheduled, [failed, closed, later]), clock(61));
    expect(state.outbox).toEqual(initial.outbox);
    expect(state.incidents[key]?.id).toBe(initial.incidents[key]?.id);
  });
  it("reads a legacy open incident and binds it when its recovered failure is observed", () => {
    const root = mkdtempSync(join(tmpdir(), "watchdog-legacy-"));
    try {
      const path = join(root, "alerts.json");
      const key = "store:job:job";
      const status = "failed_outcome: inspect run/application/notification receipt; reconcile before any replay";
      const legacy = { version: 1, incidents: { [key]: { id: "original", status } },
        outbox: [{ id: "original", key, kind: "incident", status, at, attempts: 1, delivered: true }] };
      writeFileSync(path, JSON.stringify(legacy));
      expect(readWatchdogState(path)).toEqual(legacy);
      const recovered = run({ state: "failed", recoveredAfterReboot: "worker_error", endedAt: at });
      const scheduled = job({ nextRunAt: clock(60).toISOString() });
      const rebound = persistAlerts(path, observe(3, scheduled, [recovered]), clock(3));
      expect(rebound.outbox).toEqual(legacy.outbox);
      expect(rebound.incidents[key]).toMatchObject({ id: "original", runGeneration: 1 });
      const resolved = persistAlerts(path, observe(4, { ...scheduled, recoveredFailuresDismissedThrough: 1 }, [recovered]), clock(4));
      expect(resolved.incidents).toEqual({});
      expect(resolved.outbox[1]).toMatchObject({ kind: "recovery", status: "disabled" });
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
  it("emits one maintenance/disabled recovery, not a false success claim", () => {
    let state = reconcileAlerts(emptyWatchdogState(), observe(3), clock(3));
    const disabled = observe(4, job({ enabled: false }));
    state = reconcileAlerts(state, disabled, clock(4));
    expect(state.outbox[1]).toMatchObject({ kind: "recovery", status: "disabled" });
  });
});
