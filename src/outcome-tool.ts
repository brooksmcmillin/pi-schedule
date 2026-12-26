import { stripVTControlCharacters } from "node:util";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Box, Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { applicationReceiptSchema, pauseGuidance, type ApplicationReceipt } from "./outcome.js";
import { stripControlChars } from "./prompt.js";

function plain(value = ""): string {
  // Normalize 8-bit OSC/ST before stripping terminal formatting and remaining controls.
  const normalized = value.replaceAll("\x9d", "\x1b]").replaceAll("\x9c", "\x1b\\");
  return stripControlChars(stripVTControlCharacters(normalized)).replace(/\r\n?/g, "\n").trim();
}

const outcomeToolSchema = Type.Object({
  ...applicationReceiptSchema.properties,
  handoff: Type.Optional(Type.Object({
    summary: Type.String({ minLength: 1, maxLength: 2000 }),
    routine: Type.Optional(Type.Boolean({ description: "Only for unchanged housekeeping, never a final handoff" })),
    blocker: Type.String({ minLength: 1, maxLength: 200 }),
    nextAction: Type.String({ minLength: 1, maxLength: 300 }),
  }, { additionalProperties: false })),
}, { additionalProperties: false });

export function registerOutcomeTool(pi: ExtensionAPI,
  save: (receipt: ApplicationReceipt, ctx: ExtensionContext) => void,
  ownerSession = false): void {
  const cardType = "pi-schedule-handoff";
  const cards = ownerSession && typeof pi.registerEntryRenderer === "function";
  if (cards) pi.registerEntryRenderer<{ title: string; body: string; attention: boolean }>(cardType, ({ data }, _, theme) => {
    if (!data) return;
    const box = new Box(1, 1, (line) => theme.bg("customMessageBg", line));
    box.addChild(new Text(theme.bold(theme.fg(data.attention ? "warning" : "accent", data.title)), 0, 0));
    box.addChild(new Text(data.body, 0, 0));
    return box;
  });
  pi.registerTool({
    name: "schedule_outcome", label: "Schedule outcome",
    description: `Record the current scheduled run's application and notification outcomes and end this turn. For owner-session work, supply a concise sanitized handoff (summary, blocker or 'none', nextAction). It is displayed at this tool boundary; no later reply is assumed. ${pauseGuidance} The pause takes effect at acknowledgement. Not a certification of model judgments. Do not include private reports, credentials or repository contents.`,
    parameters: outcomeToolSchema,
    async execute(_id, { handoff, ...receipt }, _signal, _update, ctx) {
      save(receipt, ctx);
      const recorded = receipt.pauseAfterRun ? "Run-bound outcome recorded; schedule pause requested for acknowledgement" : "Run-bound outcome recorded";
      // Keep owner handoffs in the visible transcript, never in general scheduler history.
      const summary = plain(handoff?.summary);
      const blocker = plain(handoff?.blocker);
      const nextAction = plain(handoff?.nextAction);
      const text = ownerSession ? [
        `Scheduled outcome: ${receipt.application}`,
        `Summary: ${summary || "No work summary provided."}`,
        `Blocker: ${blocker || "Not provided."}`,
        `Next action: ${nextAction || "Not provided; inspect this run before continuing."}`,
        `External notification: ${receipt.notification} (not a chat reply). ${recorded}.`,
      ].join("\n") : recorded;
      let output = text;
      if (cards) {
        const attention = !(receipt.application === "succeeded" || receipt.application === "no_candidates") ||
          receipt.notification === "failed" || receipt.notification === "unverified" || !!receipt.pauseAfterRun ||
          blocker.toLowerCase() !== "none" || !summary || !nextAction;
        const routine = handoff?.routine && !attention && receipt.notification === "not_required";
        if (!routine) {
          try {
            pi.appendEntry(cardType, {
              title: `Scheduled update · ${receipt.application}${attention ? " · needs attention" : ""}`,
              body: text.slice(text.indexOf("\n") + 1), attention,
            });
          } catch {
            // The receipt was already accepted. Show the handoff instead of inviting a retry.
            return { content: [{ type: "text", text: `Card unavailable.\n${text}` }], details: receipt, terminate: true };
          }
        }
        if (ctx.mode === "tui") output = `${routine ? "Routine update" : "Scheduled outcome"}: ${receipt.application}. ${recorded}.`;
      }
      return { content: [{ type: "text", text: output }], details: receipt, terminate: true };
    },
  });
}
