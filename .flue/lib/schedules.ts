import { createHash } from "node:crypto";
import { Redis } from "@upstash/redis";

// User reminders. The Monday admin digest is a separate QStash cron
// (deploy-cloudrun.sh digest-schedule → /internal/digest). This is the user's
// own clock: "text me at 8 to log dinner", daily or weekly or once.
//
// One QStash schedule (or one delayed message) per reminder, created when
// they ask and deleted when they cancel. There is no always-on poller, so
// an idle account still costs nothing. The text stored here is what gets
// sent — the model does not get another turn at fire time, so it cannot
// invent a different message later. Delivery goes back to the chat the
// reminder was created from.

let _redis: Redis | null = null;
const redis = (): Redis => {
  if (!_redis) _redis = Redis.fromEnv();
  return _redis;
};

export type Cadence = "once" | "daily" | "weekly";

export type ReplyRoute =
  | { channel: "telegram"; chatId: number }
  | { channel: "imessage"; spaceId: string; phone: string };

export type ScheduledJob = {
  id: string;
  message: string;
  cadence: Cadence;
  hour: number;
  minute: number;
  weekday?: number;
  date?: string;
  timezone: string;
  label: string;
  route: ReplyRoute;
  qstashKind: "schedule" | "message";
  qstashId: string;
  createdAt: string;
};

export const MAX_JOBS = 12;
export const MAX_MESSAGE = 400;
/**
 * How long a successful send suppresses a retry of the same reminder.
 * Shorter than a day, so tomorrow's fire is a new one. Long enough that a
 * QStash retry of today's fire is not.
 */
export const FIRE_CLAIM_TTL_S = 20 * 60 * 60;
const MIN_LEAD_MS = 60_000;
const MAX_ONCE_MS = 366 * 24 * 60 * 60 * 1000;

const WEEKDAYS = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"] as const;
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

const jobKey = (tenantId: string, jobId: string): string => `t:${tenantId}:job:${jobId}`;
const jobsIndex = (tenantId: string): string => `t:${tenantId}:jobs`;
const routeKey = (tenantId: string): string => `t:${tenantId}:reply-route`;

export function fireClaimKey(tenantId: string, jobId: string): string {
  return `t:${tenantId}:jobfire:${jobId}`;
}

export function scheduleIdFor(tenantId: string, jobId: string): string {
  return `sj${createHash("sha256").update(`${tenantId}:${jobId}`).digest("hex").slice(0, 20)}`;
}

/** IANA names only. This string is placed in a QStash cron header. */
export function isUsableTimeZone(tz: string): boolean {
  if (!/^[A-Za-z0-9_+-]{1,32}(?:\/[A-Za-z0-9_+-]{1,32}){0,2}$/.test(tz)) return false;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

export function usableTimeZone(tz: string | undefined): { zone: string; fellBack: boolean } {
  if (tz && isUsableTimeZone(tz)) return { zone: tz, fellBack: false };
  return { zone: "UTC", fellBack: true };
}

export function parseWeekday(raw: string | undefined): number | null {
  if (!raw) return null;
  const name = raw.trim().toLowerCase();
  const idx = WEEKDAYS.findIndex((d) => d === name || d.startsWith(name));
  if (idx < 0 || name.length < 2) return null;
  // "t" would match tuesday via startsWith — require at least 2 letters, and
  // "su"/"sa"/"th"/"tu" are unambiguous. "s" and "t" are not.
  if (name.length < 3 && WEEKDAYS.filter((d) => d.startsWith(name)).length !== 1) return null;
  return idx;
}

type Civil = { year: number; month: number; day: number; hour: number; minute: number };

const partsOf = (instant: Date, timeZone: string): Record<string, string> => {
  const map: Record<string, string> = {};
  for (const p of new Intl.DateTimeFormat("en-US", {
    timeZone,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  }).formatToParts(instant)) {
    if (p.type !== "literal") map[p.type] = p.value;
  }
  return map;
};

/** Offset of `timeZone` at `instant`, in ms. Positive means the zone is ahead of UTC. */
function zoneOffsetMs(instant: Date, timeZone: string): number {
  const map = partsOf(instant, timeZone);
  const asUtc = Date.UTC(+map.year!, +map.month! - 1, +map.day!, +map.hour!, +map.minute!, +map.second!);
  return asUtc - instant.getTime();
}

/** UTC instant of a wall-clock time in `timeZone`. Two passes so a DST fold settles. */
export function utcInstantForLocal(civil: Civil, timeZone: string): Date {
  const guess = Date.UTC(civil.year, civil.month - 1, civil.day, civil.hour, civil.minute, 0);
  const offset1 = zoneOffsetMs(new Date(guess), timeZone);
  let utc = guess - offset1;
  const offset2 = zoneOffsetMs(new Date(utc), timeZone);
  if (offset2 !== offset1) utc = guess - offset2;
  return new Date(utc);
}

function civilOn(instant: Date, timeZone: string): { year: number; month: number; day: number } {
  const map = partsOf(instant, timeZone);
  return { year: +map.year!, month: +map.month!, day: +map.day! };
}

function addDays(date: { year: number; month: number; day: number }, days: number): { year: number; month: number; day: number } {
  const t = new Date(Date.UTC(date.year, date.month - 1, date.day + days));
  return { year: t.getUTCFullYear(), month: t.getUTCMonth() + 1, day: t.getUTCDate() };
}

function weekdayOf(date: { year: number; month: number; day: number }): number {
  return new Date(Date.UTC(date.year, date.month - 1, date.day)).getUTCDay();
}

function formatCivil(date: { year: number; month: number; day: number }): string {
  return `${date.day} ${MONTHS[date.month - 1]} ${date.year}`;
}

const clock = (hour: number, minute: number): string =>
  `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`;

export type ScheduleSpec = {
  message: string;
  cadence: Cadence;
  hour: number;
  minute: number;
  weekday?: string;
  date?: string;
};

export type SchedulePlan = {
  message: string;
  cadence: Cadence;
  hour: number;
  minute: number;
  weekday?: number;
  date?: string;
  timezone: string;
  label: string;
  /** Recurring jobs. Value of the Upstash-Cron header, timezone included. */
  cron?: string;
  /** One-shot jobs. Unix seconds for Upstash-Not-Before. */
  notBefore?: number;
  fellBackToUtc: boolean;
};

const bad = (error: string): { error: string } => ({ error });

/**
 * Turn a tool call into a concrete plan. The cron string and the not-before
 * timestamp are derived only from validated numbers — never from the message.
 */
export function planSchedule(
  spec: ScheduleSpec,
  timezone: string | undefined,
  now: Date,
): SchedulePlan | { error: string } {
  const message = spec.message.replace(/\s+/g, " ").trim();
  if (!message) return bad("The reminder needs the text to send.");
  if (message.length > MAX_MESSAGE) return bad(`That reminder is too long (max ${MAX_MESSAGE} characters).`);
  if (!Number.isInteger(spec.hour) || spec.hour < 0 || spec.hour > 23) return bad("Hour must be a whole number from 0 to 23.");
  if (!Number.isInteger(spec.minute) || spec.minute < 0 || spec.minute > 59) return bad("Minute must be a whole number from 0 to 59.");
  if (spec.cadence !== "once" && spec.cadence !== "daily" && spec.cadence !== "weekly") {
    return bad("Cadence must be once, daily or weekly.");
  }

  const { zone, fellBack } = usableTimeZone(timezone);
  const hm = clock(spec.hour, spec.minute);

  if (spec.cadence === "once") {
    if (!spec.date || !/^\d{4}-\d{2}-\d{2}$/.test(spec.date)) return bad("A one-time reminder needs a date, YYYY-MM-DD.");
    const [year, month, day] = spec.date.split("-").map(Number) as [number, number, number];
    const check = new Date(Date.UTC(year, month - 1, day));
    if (check.getUTCFullYear() !== year || check.getUTCMonth() !== month - 1 || check.getUTCDate() !== day) {
      return bad("That date isn't a real calendar day.");
    }
    const when = utcInstantForLocal({ year, month, day, hour: spec.hour, minute: spec.minute }, zone);
    const lead = when.getTime() - now.getTime();
    if (lead < MIN_LEAD_MS) return bad("That time is in the past or too soon. Pick a time at least a minute from now.");
    if (lead > MAX_ONCE_MS) return bad("One-time reminders can be at most a year out.");
    return {
      message,
      cadence: "once",
      hour: spec.hour,
      minute: spec.minute,
      date: spec.date,
      timezone: zone,
      label: `once on ${formatCivil({ year, month, day })} at ${hm} ${zone}`,
      notBefore: Math.floor(when.getTime() / 1000),
      fellBackToUtc: fellBack,
    };
  }

  if (spec.cadence === "weekly") {
    const weekday = parseWeekday(spec.weekday);
    if (weekday === null) return bad("A weekly reminder needs a weekday (monday … sunday).");
    const cron = `CRON_TZ=${zone} ${spec.minute} ${spec.hour} * * ${weekday}`;
    return {
      message,
      cadence: "weekly",
      hour: spec.hour,
      minute: spec.minute,
      weekday,
      timezone: zone,
      label: `weekly on ${WEEKDAYS[weekday]}s at ${hm} ${zone}`,
      cron,
      fellBackToUtc: fellBack,
    };
  }

  return {
    message,
    cadence: "daily",
    hour: spec.hour,
    minute: spec.minute,
    timezone: zone,
    label: `daily at ${hm} ${zone}`,
    cron: `CRON_TZ=${zone} ${spec.minute} ${spec.hour} * * *`,
    fellBackToUtc: fellBack,
  };
}

/** Where a reminder goes. A stored route wins; a Telegram DM's chat id is the user id. */
export function routeForScheduling(
  stored: ReplyRoute | null,
  tenantId: string,
  channel: string | undefined,
): ReplyRoute | null {
  if (stored?.channel === "telegram" && Number.isFinite(stored.chatId)) return stored;
  if (stored?.channel === "imessage" && stored.spaceId && stored.phone) return stored;
  if ((channel === "telegram" || channel === undefined) && /^\d{1,16}$/.test(tenantId)) {
    return { channel: "telegram", chatId: Number(tenantId) };
  }
  return null;
}

const toRoute = (row: Record<string, string> | null): ReplyRoute | null => {
  if (!row) return null;
  if (row.channel === "telegram" && row.chat_id && /^\d{1,16}$/.test(row.chat_id)) {
    return { channel: "telegram", chatId: Number(row.chat_id) };
  }
  if (row.channel === "imessage" && row.space_id && row.phone) {
    return { channel: "imessage", spaceId: row.space_id, phone: row.phone };
  }
  return null;
};

export async function rememberReplyRoute(tenantId: string, route: ReplyRoute, db: Redis = redis()): Promise<void> {
  const fields: Record<string, string> =
    route.channel === "telegram"
      ? { channel: "telegram", chat_id: String(route.chatId) }
      : { channel: "imessage", space_id: route.spaceId, phone: route.phone };
  await db.hset(routeKey(tenantId), fields);
}

export async function readReplyRoute(tenantId: string, db: Redis = redis()): Promise<ReplyRoute | null> {
  const row = await db.hgetall<Record<string, string>>(routeKey(tenantId));
  return toRoute(row && Object.keys(row).length > 0 ? row : null);
}

const toJob = (id: string, row: Record<string, string> | null): ScheduledJob | null => {
  if (!row || !row.message || !row.label) return null;
  const route = toRoute(row);
  if (!route) return null;
  const cadence = row.cadence as Cadence;
  if (cadence !== "once" && cadence !== "daily" && cadence !== "weekly") return null;
  return {
    id,
    message: row.message,
    cadence,
    hour: Number(row.hour),
    minute: Number(row.minute),
    weekday: row.weekday !== undefined && row.weekday !== "" ? Number(row.weekday) : undefined,
    date: row.date || undefined,
    timezone: row.timezone || "UTC",
    label: row.label,
    route,
    qstashKind: row.qstash_kind === "message" ? "message" : "schedule",
    qstashId: row.qstash_id || "",
    createdAt: row.created_at || "",
  };
};

export async function listJobs(tenantId: string, db: Redis = redis()): Promise<ScheduledJob[]> {
  const ids = (await db.zrange(jobsIndex(tenantId), 0, -1, { rev: true })) as string[];
  if (ids.length === 0) return [];
  const pipe = db.pipeline();
  for (const id of ids) pipe.hgetall(jobKey(tenantId, String(id)));
  const rows = await pipe.exec();
  return ids
    .map((id, i) => toJob(String(id), rows[i] as Record<string, string> | null))
    .filter((j): j is ScheduledJob => j !== null);
}

export function formatScheduleContext(jobs: ScheduledJob[]): string | undefined {
  if (jobs.length === 0) return undefined;
  return (
    "Reminders you will send, verbatim, on the schedule shown. Cancel with cancel_schedule and the id. Don't add another for the same ask:\n" +
    jobs.map((j) => `- [${j.id}] ${j.label} — "${j.message}"`).join("\n")
  );
}

export async function schedulesContext(tenantId: string): Promise<string | undefined> {
  return formatScheduleContext(await listJobs(tenantId));
}

const serviceUrl = (): string | null => {
  const url = process.env.SERVICE_URL?.replace(/\/+$/, "");
  if (!url || !/^https:\/\/[^\s]+$/.test(url)) return null;
  return url;
};

async function qstash(
  method: "POST" | "DELETE",
  url: string,
  headers: Record<string, string>,
  body?: string,
): Promise<{ status: number; body: string }> {
  const token = process.env.QSTASH_TOKEN;
  if (!token) throw new Error("QSTASH_TOKEN is not set");
  const res = await fetch(url, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      ...headers,
      ...(body ? { "Content-Type": "application/json" } : {}),
    },
    body,
  });
  return { status: res.status, body: await res.text() };
}

async function cancelRemote(job: Pick<ScheduledJob, "qstashKind" | "qstashId">): Promise<void> {
  if (!job.qstashId || !process.env.QSTASH_TOKEN) return;
  const path = job.qstashKind === "message" ? "messages" : "schedules";
  const res = await qstash("DELETE", `https://qstash.upstash.io/v2/${path}/${encodeURIComponent(job.qstashId)}`, {});
  if (res.status === 404) return;
  if (res.status >= 300) throw new Error(`QStash cancel ${res.status}`);
}

export async function cancelTenantJobs(tenantId: string): Promise<number> {
  const jobs = await listJobs(tenantId);
  let failed = 0;
  for (const job of jobs) {
    try {
      await cancelRemote(job);
    } catch (err) {
      failed++;
      console.warn("[schedules] cancel remote failed:", err instanceof Error ? err.message : err);
    }
  }
  return failed;
}

const routeFields = (route: ReplyRoute): Record<string, string> =>
  route.channel === "telegram"
    ? { channel: "telegram", chat_id: String(route.chatId) }
    : { channel: "imessage", space_id: route.spaceId, phone: route.phone };

export async function createJob(
  tenantId: string,
  plan: SchedulePlan,
  route: ReplyRoute,
  db: Redis = redis(),
): Promise<{ job: ScheduledJob } | { error: string }> {
  if ((await db.zcard(jobsIndex(tenantId))) >= MAX_JOBS) {
    return { error: `They already have ${MAX_JOBS} reminders. Cancel one before adding another.` };
  }
  const dest = serviceUrl();
  if (!dest || !process.env.QSTASH_TOKEN || !process.env.INTERNAL_API_SECRET) {
    return { error: "Reminders aren't available right now (scheduling isn't configured)." };
  }

  const id = crypto.randomUUID().split("-")[0]!;
  const createdAt = new Date().toISOString();
  const qstashId = plan.cadence === "once" ? "" : scheduleIdFor(tenantId, id);
  const qstashKind: ScheduledJob["qstashKind"] = plan.cadence === "once" ? "message" : "schedule";
  const fields: Record<string, string> = {
    message: plan.message,
    cadence: plan.cadence,
    hour: String(plan.hour),
    minute: String(plan.minute),
    timezone: plan.timezone,
    label: plan.label,
    qstash_kind: qstashKind,
    qstash_id: qstashId,
    created_at: createdAt,
    ...routeFields(route),
  };
  if (plan.weekday !== undefined) fields.weekday = String(plan.weekday);
  if (plan.date) fields.date = plan.date;

  const secret = process.env.INTERNAL_API_SECRET;
  const payload = JSON.stringify({ tenantId, jobId: id });
  const forward = { "Upstash-Forward-x-process-secret": secret, "Upstash-Retries": "3" };

  let remoteId = qstashId;
  try {
    if (plan.cadence === "once") {
      const res = await qstash(
        "POST",
        `https://qstash.upstash.io/v2/publish/${dest}/internal/job`,
        { ...forward, "Upstash-Not-Before": String(plan.notBefore) },
        payload,
      );
      if (res.status >= 300) throw new Error(`QStash publish ${res.status}`);
      const parsed = JSON.parse(res.body) as { messageId?: string };
      if (!parsed.messageId) throw new Error("QStash publish returned no messageId");
      remoteId = parsed.messageId;
      fields.qstash_id = remoteId;
    } else {
      const res = await qstash(
        "POST",
        `https://qstash.upstash.io/v2/schedules/${dest}/internal/job`,
        { ...forward, "Upstash-Cron": plan.cron!, "Upstash-Schedule-Id": qstashId },
        payload,
      );
      if (res.status >= 300) throw new Error(`QStash schedule ${res.status}`);
    }
  } catch (err) {
    console.warn("[schedules] create failed:", err instanceof Error ? err.message : err);
    if (remoteId) await cancelRemote({ qstashKind, qstashId: remoteId }).catch(() => {});
    return { error: "Couldn't schedule that right now. Try again in a moment." };
  }

  try {
    const pipe = db.pipeline();
    pipe.hset(jobKey(tenantId, id), fields);
    pipe.zadd(jobsIndex(tenantId), { score: Date.parse(createdAt), member: id });
    await pipe.exec();
  } catch (err) {
    console.warn("[schedules] save failed:", err instanceof Error ? err.message : err);
    await cancelRemote({ qstashKind, qstashId: remoteId }).catch(() => {});
    return { error: "Couldn't schedule that right now. Try again in a moment." };
  }

  return {
    job: {
      id,
      message: plan.message,
      cadence: plan.cadence,
      hour: plan.hour,
      minute: plan.minute,
      weekday: plan.weekday,
      date: plan.date,
      timezone: plan.timezone,
      label: plan.label,
      route,
      qstashKind,
      qstashId: remoteId,
      createdAt,
    },
  };
}

export async function cancelJob(tenantId: string, jobId: string, db: Redis = redis()): Promise<ScheduledJob | null> {
  if (!/^[a-f0-9]{8}$/.test(jobId)) return null;
  const row = await db.hgetall<Record<string, string>>(jobKey(tenantId, jobId));
  const job = toJob(jobId, row && Object.keys(row).length > 0 ? row : null);
  if (!job) return null;
  await cancelRemote(job).catch((err) => {
    console.warn("[schedules] cancel remote failed:", err instanceof Error ? err.message : err);
  });
  const pipe = db.pipeline();
  pipe.del(jobKey(tenantId, jobId));
  pipe.zrem(jobsIndex(tenantId), jobId);
  await pipe.exec();
  return job;
}

export type FireOutcome = "sent" | "duplicate" | "gone";

/**
 * One QStash delivery. The claim makes a retry a no-op and expires before
 * the next day's fire. A failed send releases the claim so QStash can retry.
 */
export async function runScheduledJob(
  tenantId: string,
  jobId: string,
  deliver: (job: ScheduledJob) => Promise<void>,
  db: Redis = redis(),
): Promise<{ ok: true; outcome: FireOutcome } | { ok: false }> {
  if (!/^[a-f0-9]{8}$/.test(jobId)) return { ok: true, outcome: "gone" };
  const row = await db.hgetall<Record<string, string>>(jobKey(tenantId, jobId));
  const job = toJob(jobId, row && Object.keys(row).length > 0 ? row : null);
  if (!job) return { ok: true, outcome: "gone" };

  const claim = fireClaimKey(tenantId, jobId);
  const set = await db.set(claim, "1", { nx: true, ex: FIRE_CLAIM_TTL_S });
  if (set !== "OK") return { ok: true, outcome: "duplicate" };

  try {
    await deliver(job);
  } catch (err) {
    await db.del(claim).catch(() => {});
    console.warn("[schedules] delivery failed:", err instanceof Error ? err.message : err);
    return { ok: false };
  }

  if (job.cadence === "once") {
    const pipe = db.pipeline();
    pipe.del(jobKey(tenantId, jobId));
    pipe.zrem(jobsIndex(tenantId), jobId);
    await pipe.exec();
  }
  return { ok: true, outcome: "sent" };
}
