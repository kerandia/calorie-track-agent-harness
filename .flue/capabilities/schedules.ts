import type { ToolDef } from "@flue/runtime";
import { Type } from "@flue/runtime";
import { getProfile } from "../lib/redis.js";
import {
  cancelJob,
  createJob,
  listJobs,
  planSchedule,
  readReplyRoute,
  routeForScheduling,
  schedulesContext,
  type Cadence,
} from "../lib/schedules.js";

export function createSchedulesCapability(tenantId: string, channel: string | undefined) {
  const scheduleMessage: ToolDef = {
    name: "schedule_message",
    description:
      "Schedule a reminder Sezar will send this user later. Only when they just asked to be reminded or checked on. The message is delivered verbatim — write it as the text they should read, in their language, not as instructions to yourself. Times use their profile timezone (UTC if they haven't set one). once needs a date; weekly needs a weekday. Confirm the time back in your reply. Don't schedule anything they didn't ask for.",
    parameters: Type.Object({
      message: Type.String({ description: "The exact text to send. One or two short sentences." }),
      cadence: Type.Union([Type.Literal("once"), Type.Literal("daily"), Type.Literal("weekly")]),
      hour: Type.Number({ description: "Hour in their timezone, 0-23." }),
      minute: Type.Number({ description: "Minute, 0-59." }),
      weekday: Type.Optional(Type.String({ description: "For weekly: monday, tuesday, wednesday, thursday, friday, saturday, sunday." })),
      date: Type.Optional(Type.String({ description: "For once: the day to send it, YYYY-MM-DD, in their timezone." })),
    }),
    execute: async (args) => {
      const profile = await getProfile(tenantId);
      const plan = planSchedule(
        {
          message: String(args.message ?? ""),
          cadence: args.cadence as Cadence,
          hour: Number(args.hour),
          minute: Number(args.minute),
          weekday: args.weekday === undefined ? undefined : String(args.weekday),
          date: args.date === undefined ? undefined : String(args.date),
        },
        profile.timezone,
        new Date(),
      );
      if ("error" in plan) return plan.error;
      const route = routeForScheduling(await readReplyRoute(tenantId), tenantId, channel);
      if (!route) return "I don't know which chat to send that to yet. Ask again from the chat you want the reminder in.";
      const created = await createJob(tenantId, plan, route);
      if ("error" in created) return created.error;
      const utc = plan.fellBackToUtc ? " Their timezone isn't set, so this is UTC." : "";
      return `Scheduled [${created.job.id}] ${created.job.label}. I'll send: "${created.job.message}".${utc}`;
    },
  };

  const listSchedules: ToolDef = {
    name: "list_schedules",
    description: "List this user's reminders (id, when, and the text that will be sent). Use before cancelling if you don't already have the id.",
    parameters: Type.Object({}),
    execute: async () => {
      const jobs = await listJobs(tenantId);
      if (jobs.length === 0) return "No reminders.";
      return jobs.map((j) => `- [${j.id}] ${j.label} — "${j.message}"`).join("\n");
    },
  };

  const cancelSchedule: ToolDef = {
    name: "cancel_schedule",
    description: "Cancel one reminder. Only when they ask to stop it. Use the id from the context or from list_schedules.",
    parameters: Type.Object({
      id: Type.String({ description: "The reminder id, e.g. 'a1b2c3d4'." }),
    }),
    execute: async (args) => {
      const job = await cancelJob(tenantId, args.id.trim());
      if (!job) return `No reminder with id ${args.id}.`;
      return `Cancelled [${job.id}] ${job.label}.`;
    },
  };

  return {
    tools: [scheduleMessage, listSchedules, cancelSchedule],
    contextLine: () => schedulesContext(tenantId),
  };
}
