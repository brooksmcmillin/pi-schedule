import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { AuthorityClient } from "./authority-protocol.js";
import type { AuthorityJob } from "./authority-types.js";
import type { Delivery, OwnerConnection } from "./dispatcher.js";
import { boundReceipt, type ApplicationReceipt } from "./outcome.js";
import { registerOutcomeTool } from "./outcome-tool.js";
import { PrivilegeGuard } from "./privilege.js";
import { ScheduleRunner } from "./runner.js";
import { ScheduleStore } from "./store.js";

/** Polls only this owner's inbox. It cannot scan jobs, advance timing or claim runs. */
export class OwnerReceiver {
  private owner?: OwnerConnection;
  private timer?: ReturnType<typeof setInterval>;
  private epoch = 0;
  private polling = false;
  private readonly privilege = new PrivilegeGuard();
  private readonly runner: ScheduleRunner;
  private pending?: { delivery: Delivery; owner: OwnerConnection; receipt?: ApplicationReceipt;
    handedOff: boolean; agentStarted: boolean; settled: boolean; failed: boolean; lastShell?: AuthorityJob["lastShell"] };

  constructor(private readonly pi: ExtensionAPI, private readonly client: AuthorityClient, private readonly pollMs = 1000) {
    this.runner = new ScheduleRunner({ pi, store: new ScheduleStore(), privilege: this.privilege });
  }

  scheduledTurnActive(): boolean { return this.privilege.fenceActive(); }

  attach(): void {
    this.privilege.attach(this.pi);
    registerOutcomeTool(this.pi, (receipt, ctx) => {
      const pending = this.pending;
      if (!pending?.agentStarted || this.privilege.currentRunId() !== pending.delivery.fence.runId || ctx.sessionManager.getSessionId() !== pending.owner.sessionId || ctx.cwd !== pending.owner.cwd ||
          !boundReceipt(receipt, pending.delivery.fence.runId, pending.delivery.job.id)) {
        throw new Error("Outcome does not belong to the current scheduled run/session");
      }
      if (pending.receipt) throw new Error("Outcome already recorded for current scheduled run");
      pending.receipt = receipt;
    }, true);
    this.pi.on("message_start", (event) => {
      const pending = this.pending;
      if (event.message.role === "custom" && pending && this.privilege.currentRunId() === pending.delivery.fence.runId && !pending.agentStarted) {
        pending.agentStarted = true;
        pending.settled = false;
        pending.failed = false;
      }
    });
    this.pi.on("message_end", (event) => {
      if (this.pending?.agentStarted && event.message.role === "assistant") this.pending.failed = event.message.stopReason === "error" || event.message.stopReason === "aborted";
    });
    this.pi.on("agent_settled", async (event, ctx) => {
      if (!this.pending?.agentStarted) return;
      this.pending.settled = true;
      this.pending.failed ||= "aborted" in event && event.aborted === true;
      try { await this.finishSettled(ctx); }
      catch (error) { ctx.ui.setStatus("pi-schedule", `Completion unknown: ${String(error)}; inspect history before retry`); }
    });
    this.pi.on("session_start", async (_event, ctx) => {
      await this.stop();
      const epoch = this.epoch;
      this.timer = setInterval(() => { if (epoch === this.epoch) void this.poll(ctx); }, this.pollMs);
      this.timer.unref();
    });
    this.pi.on("session_shutdown", () => this.stop());
  }

  async stop(): Promise<void> {
    this.epoch++;
    clearInterval(this.timer);
    this.privilege.clear();
    const owner = this.owner;
    this.owner = undefined;
    this.pending = undefined;
    if (owner) {
      try { await this.client.request({ op: "unregister_owner", owner }); }
      catch { /* A closed generation cannot start or acknowledge work. */ }
    }
  }

  private async finishSettled(ctx: ExtensionContext): Promise<void> {
    const pending = this.pending;
    if (!pending?.handedOff || !pending.settled || pending.owner !== this.owner ||
        ctx.sessionManager.getSessionId() !== pending.owner.sessionId || ctx.cwd !== pending.owner.cwd) return;
    // Clear before the request: an ambiguous acknowledgment must never be blindly repeated.
    this.pending = undefined;
    await this.client.request({ op: "finish_delivery", owner: pending.owner, fence: pending.delivery.fence,
      outcome: pending.failed ? "failed" : "completed", detail: pending.failed ? "Agent aborted or failed" : "Agent settled",
      receipt: pending.receipt, lastShell: pending.lastShell });
  }

  async poll(ctx: ExtensionContext): Promise<void> {
    if (this.polling || this.pending) return;
    this.polling = true;
    const epoch = this.epoch;
    const sessionId = ctx.sessionManager?.getSessionId();
    const current = () => epoch === this.epoch && sessionId === ctx.sessionManager?.getSessionId();
    const idle = () => current() && ctx.isIdle() && !ctx.hasPendingMessages?.();
    try {
      if (!sessionId) throw new Error("Session identity unavailable; no owner inference or fallback");
      if (!this.owner) {
        const owner = await this.client.request({ op: "register_owner", sessionId, cwd: ctx.cwd }) as OwnerConnection;
        if (!current()) {
          await this.client.request({ op: "unregister_owner", owner });
          return;
        }
        this.owner = owner;
      }
      const owner = this.owner;
      const delivery = await this.client.request({ op: "receive", owner, idle: idle() }) as Delivery | null;
      if (!delivery) return;
      const matches = (job: AuthorityJob) => job.target === "session" && job.ownerSessionId === sessionId && job.executionCwd === ctx.cwd && delivery.fence.ownerId === owner.generation;
      if (!current() || !matches(delivery.job)) throw new Error("Delivery owner changed; not executed");
      if (!idle()) {
        await this.client.request({ op: "defer_delivery", owner, fence: delivery.fence });
        return;
      }
      await this.client.request({ op: "begin_delivery", owner, fence: delivery.fence });
      if (!idle()) {
        // We positively know no external effect was attempted in this receiver.
        await this.client.request({ op: "defer_delivery", owner, fence: delivery.fence });
        return;
      }
      this.pending = { delivery, owner, handedOff: false, agentStarted: false, settled: false, failed: false };
      let outcome: "completed" | "failed" = "completed";
      let result: { detail?: string; lastShell?: AuthorityJob["lastShell"]; wokeAgent?: boolean };
      try {
        result = await this.runner.executeClaimed(ctx, delivery.job, delivery.fence.runId,
          delivery.forced ? "run_now" : "tick", delivery.forced, () => {
            if (!idle() || !matches(delivery.job)) throw new Error("Owner became busy or changed during delivery; inspect execution history before retry");
          });
      } catch (error) { outcome = "failed"; result = { detail: String(error) }; }
      if (!current()) return; // Never acknowledge a replacement session's execution.
      if (outcome === "completed" && result.wokeAgent && this.pending) {
        await this.client.request({ op: "handoff_delivery", owner, fence: delivery.fence });
        this.pending.handedOff = true;
        this.pending.lastShell = result.lastShell;
        await this.finishSettled(ctx);
      } else {
        this.pending = undefined;
        await this.client.request({ op: "finish_delivery", owner, fence: delivery.fence, outcome, detail: result.detail ?? "", lastShell: result.lastShell });
      }
      ctx.ui.setStatus("pi-schedule", "dispatcher connected");
    } catch (error) {
      if (!current()) return;
      this.owner = undefined; // Re-register on next poll; never retry ambiguous execution.
      ctx.ui.setStatus("pi-schedule", `dispatcher unavailable: ${String(error)}; start/check service and reload`);
    } finally { this.polling = false; }
  }
}
