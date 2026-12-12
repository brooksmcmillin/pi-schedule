import { Type, type Static } from "typebox";
import { Value } from "typebox/value";
import type { AuthorityRun } from "./authority-types.js";

export const pauseGuidance = "Set pauseAfterRun=true only when the job as a whole cannot make further useful progress in future runs without human authorization or intervention. Escalating individual items is not a reason to pause, even if every item in the current batch needs human action: keep scanning for new or changed items.";

/** Only bounded classifications enter general history; reports and credentials stay private. */
export const applicationReceiptSchema = Type.Object({
  version: Type.Literal(1),
  pauseAfterRun: Type.Optional(Type.Boolean({ description: "Disable this job's automatic schedule when this run is acknowledged; resume explicitly with schedule enable." })),
  runId: Type.String({ minLength: 1 }),
  jobId: Type.String({ minLength: 1 }),
  application: Type.Union([
    Type.Literal("succeeded"), Type.Literal("no_candidates"), Type.Literal("escalated"),
    Type.Literal("blocked_before_scan"), Type.Literal("partial"), Type.Literal("failed"), Type.Literal("unverified"),
  ]),
  notification: Type.Union([
    Type.Literal("sent"), Type.Literal("not_required"), Type.Literal("failed"), Type.Literal("unverified"),
  ]),
}, { additionalProperties: false });
export type ApplicationReceipt = Static<typeof applicationReceiptSchema>;
export interface ExecutionResult {
  detail?: string;
  receipt?: unknown;
  receiptInvalid?: boolean;
  processExit?: { code: number; killed: boolean };
}

export class ExecutionFailure extends Error {
  constructor(message: string, public readonly result: ExecutionResult) { super(message); }
}

export function boundReceipt(value: unknown, runId: string, jobId: string): ApplicationReceipt | undefined {
  if (!Value.Check(applicationReceiptSchema, value) || value.runId !== runId || value.jobId !== jobId) return;
  return structuredClone(value);
}

export function applicationSucceeded(receipt: ApplicationReceipt | undefined): boolean {
  return receipt !== undefined && ["succeeded", "no_candidates", "escalated"].includes(receipt.application);
}

export function runFailedOutcome(run: AuthorityRun): boolean {
  return (run.state === "failed" && run.recoveredAfterReboot !== "interrupted") || Boolean(run.receiptInvalid) ||
    run.receipt?.notification === "failed" || (run.receipt !== undefined && !applicationSucceeded(run.receipt) && run.receipt.application !== "unverified");
}

export function isDismissibleFailure(run: AuthorityRun): boolean {
  return runFailedOutcome(run) && Boolean(run.recoveredAfterReboot || (!run.receiptInvalid && run.receipt?.pauseAfterRun));
}

export function outcomeSummary(run: {
  state: string; uncertainty?: string; recoveredAfterReboot?: "interrupted" | "worker_error"; receipt?: ApplicationReceipt; receiptInvalid?: boolean;
}): string {
  const execution = run.uncertainty ? "unknown (reconciliation required)" :
    run.recoveredAfterReboot === "worker_error" ? "failed (worker error before reboot; cadence advanced without replay)" :
    run.recoveredAfterReboot ? "interrupted (host reboot; cadence advanced without replay)" : run.state;
  return `execution-${execution}; outcome-${run.receipt?.application ?? "unverified"}; notification-${run.receipt?.notification ?? "unverified"}${run.receiptInvalid ? "; invalid/mismatched receipt" : ""}`;
}
