import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { SchedulerClient } from "./client.js";
import { OwnerReceiver } from "./receiver.js";
import { registerScheduleTool } from "./tool.js";

/** Interactive processes manage schedules and receive only their exact-owner inbox. */
export default function piScheduleExtension(pi: ExtensionAPI): void {
  if (process.env["PI_SCHEDULE_WORKER_CHILD"] === "1") return;
  const client = new SchedulerClient();
  const receiver = new OwnerReceiver(pi, client.control);
  receiver.attach();
  registerScheduleTool(pi, client, undefined, undefined, undefined, () => receiver.scheduledTurnActive());
}
