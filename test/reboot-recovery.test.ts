import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { AuthorityStore, authorityPaths } from "../src/authority-store.js";
import { bootIdentityFromIds, Dispatcher, type Delivery, type OwnerConnection } from "../src/dispatcher.js";
import { ExecutionFailure, outcomeSummary } from "../src/outcome.js";
import { inspectWatchdog, reconcileAlerts } from "../src/watchdog.js";

const at = "2026-12-04T17:44:24.000Z";
const boot = (n: number, machine = "a") => `${machine.repeat(64)}:00000000-0000-0000-0000-${String(n).padStart(12, "0")}`;

it.each([
  { name: "new boot, same machine", current: boot(2), previous: boot(1), recover: true },
  { name: "same boot", current: boot(1), previous: boot(1) },
  { name: "different machine", current: boot(2, "b"), previous: boot(1) },
  { name: "invalid zero machine ID", current: bootIdentityFromIds("0".repeat(32), boot(2).split(":")[1]!), previous: boot(1) },
  { name: "same host with invalid zero kernel boot ID", current: bootIdentityFromIds("a".repeat(32), "00000000-0000-0000-0000-000000000000"), previous: bootIdentityFromIds("a".repeat(32), boot(1).split(":")[1]!) },
  { name: "unsupported boot identity", current: undefined, previous: boot(1) },
  { name: "legacy run without boot identity", current: boot(2), previous: undefined },
  { name: "not opted in", current: boot(2), previous: boot(1), disabled: true },
  { name: "persisted pause request", current: boot(2), previous: boot(1), recover: true, pause: true },
  { name: "daily slot with clock rollback", current: boot(2), previous: boot(1), recover: true, daily: true },
  { name: "manual run after recovery during clock rollback", current: boot(2), previous: boot(1), recover: true, daily: true, followUpManual: true },
  { name: "deliberate skip after recovery", current: boot(2), previous: boot(1), recover: true, skip: true },
  { name: "failed follow-up pauses itself", current: boot(2), previous: boot(1), recover: true, followUpPauses: true },
  { name: "early manual slot with clock rollback", current: boot(2), previous: boot(1), recover: true, daily: true, manual: true },
  { name: "invalid oversized receipt", current: boot(2), previous: boot(1), recover: true, failure: "oversized" },
  { name: "mismatched receipt", current: boot(2), previous: boot(1), recover: true, failure: "mismatched" },
  { name: "application failure with pause", current: boot(2), previous: boot(1), recover: true, pause: true, failure: "application" },
  { name: "notification failure with pause", current: boot(2), previous: boot(1), recover: true, pause: true, failure: "notification" },
  { name: "worker recorded execution failure", current: boot(2), previous: boot(1), recover: true, failure: "worker" },
  { name: "disabled manual attempt with invalid receipt", current: boot(2), previous: boot(1), recover: true, failure: "mismatched", preDisabled: true },
  { name: "next attempt overdue", current: boot(2), previous: boot(1), recover: true, checkOverdue: true },
])("recovers only eligible runs: $name", async ({ current, previous, recover, disabled, pause, daily, manual, followUpManual, skip, followUpPauses, failure, preDisabled, checkOverdue }) => {
  const home = mkdtempSync(join(tmpdir(), "pi-reboot-"));
  const localSlot = new Date(at);
  const dailyNext = new Date(localSlot);
  dailyNext.setDate(dailyNext.getDate() + 1);
  dailyNext.setSeconds(0, 0);
  let now = new Date(localSlot.getTime() + (daily ? -1 : 1) * 3600_000);
  const seed = new AuthorityStore(home);
  seed.addJob({ id: "job", name: "fixture", prompt: "synthetic", target: "background", executionCwd: home,
    action: "prompt", schedule: daily ? { type: "daily", hour: localSlot.getHours(), minute: localSlot.getMinutes(), at: "17:44" }
      : { type: "interval", everyMs: 4 * 3600_000, every: "4h" }, scope: "global", enabled: !preDisabled,
    missedWindow: followUpManual || skip ? "skip" : "catch_up_one", tier: "mutate", createdAt: at, updatedAt: at, lastRunAt: null, nextRunAt: at, runCount: 0, lastStatus: null });
  if (manual) {
    const completed = seed.claim("job", `job:${at}`, "prior", "fixture", at);
    seed.start(completed, at, previous);
    seed.acknowledge(completed, "completed", dailyNext.toISOString(), at);
  }
  const startedAt = manual ? new Date(Date.parse(at) - 30 * 60_000).toISOString() : at;
  const before = seed.claim("job", manual ? `manual:job:${dailyNext.toISOString()}` : preDisabled ? `manual:job:${at}` : `job:${at}`, "prior", "fixture", startedAt, manual || preDisabled);
  seed.start(before, startedAt, previous);
  seed.close();
  if (pause || failure) {
    const dir = join(authorityPaths(home).directory, "results", before.runId);
    mkdirSync(dir, { recursive: true });
    if (failure === "worker") writeFileSync(join(dir, "execution-error.json"), JSON.stringify({ runId: before.runId, jobId: "job", status: "error", error: "private" }));
    else writeFileSync(join(dir, "application.json"), failure === "oversized" ? " ".repeat(16_385) : JSON.stringify({ version: 1,
      runId: failure === "mismatched" ? "another" : before.runId, jobId: "job", application: failure === "application" ? "failed" : "escalated",
      notification: failure === "notification" ? "failed" : "sent", pauseAfterRun: pause }));
  }
  const execute = vi.fn(async ({ fence }: Delivery) => {
    if (followUpPauses) throw new ExecutionFailure("synthetic paused failure", {
      receipt: { version: 1, runId: fence.runId, jobId: fence.jobId, application: "failed", notification: "sent", pauseAfterRun: true },
    });
    throw new Error("synthetic next-run failure");
  });
  const openDispatcher = () => new Dispatcher({ home, now: () => now, bootIdentity: () => current,
    resumeAfterRebootJobIds: disabled ? [] : ["job"], execute });
  let dispatcher = openDispatcher();
  const jobObservation = () => inspectWatchdog(dispatcher.store.snapshot(), { checkedAt: now.toISOString() }, now).find((o) => o.jobId === "job");
  try {
    await dispatcher.start();
    expect(execute).not.toHaveBeenCalled();
    const snapshot = dispatcher.store.snapshot();
    const recoveryIndex = manual ? 1 : 0;
    expect(snapshot.runs).toHaveLength(recoveryIndex + 1);
    if (!recover) {
      expect(snapshot.runs[0]).toMatchObject({ state: "started", uncertainty: "executor_or_effect_unknown" });
      expect(jobObservation()?.status).toContain("unknown_execution");
      return;
    }
    expect(snapshot.runs[recoveryIndex]).toMatchObject({ runId: before.runId, state: "failed", recoveredAfterReboot: failure === "worker" ? "worker_error" : "interrupted" });
    expect(snapshot.jobs[0]?.job.lastSuccessfulCompletionAt).toBeUndefined();
    expect(outcomeSummary(snapshot.runs[recoveryIndex]!)).toContain("cadence advanced without replay");
    expect(JSON.stringify(snapshot)).not.toContain('"private"');
    expect(jobObservation()?.incident).toBe(Boolean(failure));
    const next = snapshot.jobs[0]!.job.nextRunAt;
    expect(next).toBe(daily ? dailyNext.toISOString() : "2026-12-04T22:44:24.000Z");
    if (pause) {
      await dispatcher.close();
      dispatcher = openDispatcher();
      await dispatcher.start();
      expect(dispatcher.store.snapshot()).toEqual(snapshot);
    }
    if (checkOverdue) {
      now = new Date(Date.parse(next) + 13 * 60_000);
      expect(jobObservation()?.status).toContain("completion_overdue");
      return;
    }
    if (skip) {
      now = new Date(Date.parse(next) + 16 * 60_000);
      dispatcher.scan();
      const skipped = dispatcher.store.snapshot();
      expect(skipped.jobs[0]?.job).toMatchObject({ lastStatus: "skipped", lastError: "missed_window", skippedSlotsThrough: next });
      const secondSlot = skipped.jobs[0]!.job.nextRunAt;
      expect(Date.parse(secondSlot)).toBeGreaterThan(now.getTime());
      now = new Date(Date.parse(secondSlot) + 16 * 60_000);
      dispatcher.scan();
      const skippedAgain = dispatcher.store.snapshot();
      expect(skippedAgain.jobs[0]?.job.skippedSlotsThrough).toBe(secondSlot);
      expect(skippedAgain.runs).toEqual(snapshot.runs);
      expect(execute).not.toHaveBeenCalled();
      expect(jobObservation()).toMatchObject({ status: "scheduled", incident: false });
      return;
    }
    if (manual) {
      expect(dispatcher.request({ op: "run_now", jobId: "job", cwd: home, nextRunAt: next })).toMatchObject({
        status: "superseded", reason: "manual_slot_consumed",
      });
      expect(dispatcher.store.snapshot().jobs[0]?.job.manualRequested).not.toBe(true);
      expect(execute).not.toHaveBeenCalled();
    }
    if (followUpManual) {
      dispatcher.request({ op: "run_now", jobId: "job", cwd: home, nextRunAt: next });
      await vi.waitFor(() => expect(dispatcher.store.snapshot().runs[1]?.state).toBe("failed"));
      expect(dispatcher.store.snapshot().jobs[0]?.job.nextRunAt).toBe(next);
      expect(dispatcher.request({ op: "run_now", jobId: "job", cwd: home, nextRunAt: next })).toMatchObject({
        status: "superseded", reason: "manual_slot_consumed",
      });
      expect(dispatcher.store.snapshot().jobs[0]?.job.manualRequested).not.toBe(true);
      now = new Date(Date.parse(next) + 61 * 60_000);
      dispatcher.scan();
      expect(dispatcher.store.snapshot().jobs[0]?.job.lastStatus).toBe("skipped");
      expect(dispatcher.store.snapshot().runs).toHaveLength(2);
      expect(execute).toHaveBeenCalledTimes(1);
      return;
    }
    now = new Date(next);
    dispatcher.scan();
    dispatcher.scan();
    if (pause || preDisabled) {
      expect(snapshot.jobs[0]?.job.enabled).toBe(false);
      expect(execute).not.toHaveBeenCalled();
      if (failure) {
        dispatcher.request({ op: "run_now", jobId: "job", cwd: home, nextRunAt: next });
        expect(jobObservation()?.status).toContain("failed_outcome");
        expect(jobObservation()?.slotId).toBe(before.slotId);
        await vi.waitFor(() => expect(dispatcher.store.snapshot().runs[1]?.state).toBe("failed"));
        expect(jobObservation()?.incident).toBe(true);
        const alerted = reconcileAlerts({ version: 1, incidents: {}, outbox: [] }, [jobObservation()!], now);
        expect(Object.keys(alerted.incidents)).toHaveLength(1);
        dispatcher.request({ op: "edit_job", action: "disable", jobId: "job", cwd: home });
        expect(jobObservation()).toMatchObject({ status: "disabled", incident: false });
        const resolved = reconcileAlerts(alerted, [jobObservation()!], now);
        expect(Object.keys(resolved.incidents)).toHaveLength(0);
        expect(resolved.outbox.at(-1)?.kind).toBe("recovery");
      }
      return;
    }
    const nextIndex = recoveryIndex + 1;
    await vi.waitFor(() => expect(dispatcher.store.snapshot().runs[nextIndex]?.state).toBe("failed"));
    expect(execute).toHaveBeenCalledTimes(1);
    expect(dispatcher.store.snapshot().runs[nextIndex]).toMatchObject({ slotId: `job:${next}`, bootIdentity: current });
    expect(jobObservation()).toMatchObject({ status: expect.stringMatching(/^failed_outcome/), incident: true, slotId: `job:${next}` });
    if (followUpPauses) {
      expect(dispatcher.store.snapshot().jobs[0]?.job.enabled).toBe(false);
      const observations = () => [jobObservation()!];
      const alerted = reconcileAlerts({ version: 1, incidents: {}, outbox: [] }, observations(), now);
      dispatcher.request({ op: "edit_job", action: "disable", jobId: "job", cwd: home });
      dispatcher.request({ op: "edit_job", action: "enable", jobId: "job", cwd: home });
      now = new Date(now.getTime() + 13 * 60_000);
      expect(jobObservation()).toMatchObject({ status: "scheduled", incident: false });
      const dismissed = reconcileAlerts(alerted, observations(), now);
      expect(dismissed.incidents).toEqual({});
      expect(dismissed.outbox.map(({ kind, status }) => [kind, status])).toEqual([
        ["incident", expect.stringMatching(/^failed_outcome/)], ["recovery", "disabled"],
      ]);
    }
  } finally {
    await dispatcher.close();
    rmSync(home, { recursive: true, force: true });
  }
});

it.each([
  { name: "invalid Date", everyMs: 8_640_000_000_000_000 },
  { name: "expanded ISO year", everyMs: 251_605_872_000_000 },
])("starts other jobs when reboot cadence yields an unsupported timestamp: $name", async ({ everyMs }) => {
  const home = mkdtempSync(join(tmpdir(), "pi-reboot-overflow-"));
  const execute = vi.fn(async (_delivery: Delivery) => ({}));
  const dispatcher = new Dispatcher({ home, now: () => new Date("2026-12-06T17:44:24.000Z"), bootIdentity: () => boot(2),
    resumeAfterRebootJobIds: ["overflow"], execute });
  try {
    for (const id of ["overflow", "healthy"]) {
      dispatcher.store.addJob({ id, name: id, prompt: "synthetic", target: "background", executionCwd: home,
        action: "prompt", schedule: { type: "interval", everyMs: id === "overflow" ? everyMs : 3600_000, every: "fixture" },
        scope: "global", enabled: true, missedWindow: "catch_up_one", tier: "mutate", createdAt: at, updatedAt: at,
        nextRunAt: at, lastRunAt: null, runCount: 0, lastStatus: null });
    }
    const prior = dispatcher.store.claim("overflow", `overflow:${at}`, "prior", "fixture", at);
    dispatcher.store.start(prior, at, boot(1));
    await dispatcher.start();
    await vi.waitFor(() => expect(dispatcher.store.snapshot().runs.find((run) => run.jobId === "healthy")?.state).toBe("completed"));
    expect(dispatcher.store.snapshot().runs.find((run) => run.runId === prior.runId)).toMatchObject({
      state: "started", uncertainty: "executor_or_effect_unknown",
    });
    expect(execute.mock.calls.map(([{ fence }]) => fence.jobId)).toEqual(["healthy"]);
  } finally {
    await dispatcher.close();
    rmSync(home, { recursive: true, force: true });
  }
});

it("identifies a valid machine and boot without publishing the raw machine ID", () => {
  const machine = "a".repeat(32);
  const kernel = boot(1).split(":")[1]!;
  expect(bootIdentityFromIds(machine, kernel)).toMatch(new RegExp(`^[a-f0-9]{64}:${kernel}$`));
  expect(bootIdentityFromIds(machine, kernel)).not.toContain(machine);
  expect(bootIdentityFromIds("0".repeat(32), kernel)).toBeUndefined();
  expect(bootIdentityFromIds(machine, "00000000-0000-0000-0000-000000000000")).toBeUndefined();
});

it("records boot identity before execution only for env-allowlisted recurring background jobs", async () => {
  const home = mkdtempSync(join(tmpdir(), "pi-reboot-admission-"));
  vi.stubEnv("PI_SCHEDULE_RESUME_AFTER_REBOOT", " recurring , once, session ");
  const identity = boot(1);
  const execute = vi.fn(async () => ({}));
  const dispatcher = new Dispatcher({ home, now: () => new Date(at), bootIdentity: () => identity, execute });
  try {
    for (const id of ["recurring", "unlisted", "once", "session"]) {
      dispatcher.store.addJob({ id, name: id, prompt: "synthetic", target: id === "session" ? "session" : "background",
        ownerSessionId: id === "session" ? "owner" : undefined, executionCwd: home, action: "prompt",
        schedule: id === "once" ? { type: "once", delayMs: 1000, delay: "1s" } : { type: "interval", everyMs: 3600_000, every: "1h" },
        scope: "global", enabled: true, missedWindow: "catch_up_one", tier: "mutate", createdAt: at, updatedAt: at,
        lastRunAt: null, nextRunAt: at, runCount: 0, lastStatus: null });
    }
    execute.mockImplementation(async () => {
      expect(dispatcher.store.snapshot().runs.find((run) => run.jobId === "recurring")?.bootIdentity).toBe(identity);
      return {};
    });
    await dispatcher.start();
    const owner = dispatcher.request({ op: "register_owner", sessionId: "owner", cwd: home }) as OwnerConnection;
    const { fence } = dispatcher.request({ op: "receive", owner, idle: true }) as Delivery;
    dispatcher.request({ op: "begin_delivery", owner, fence });
    await vi.waitFor(() => expect(dispatcher.store.snapshot().runs.filter((run) => run.state === "completed" || run.state === "failed")).toHaveLength(3));
    expect(dispatcher.store.snapshot().runs.filter((run) => run.bootIdentity).map((run) => run.jobId)).toEqual(["recurring"]);
    expect(dispatcher.store.snapshot().runs.filter((run) => run.state === "failed")).toEqual([]);
  } finally {
    await dispatcher.close();
    vi.unstubAllEnvs();
    rmSync(home, { recursive: true, force: true });
  }
});
