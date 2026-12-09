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
 * A worker holds this while it sends. Short on purpose: a crash after the
 * claim must not swallow QStash's later retry. Renewed once immediately
 * before the send. QStash's backoff (about 12s, then minutes) means a retry
 * that arrives while the lease is alive gets HTTP 500 and is tried again
 * after the lease expires, instead of being recorded as a duplicate.
 */
export const LEASE_TTL_S = 60;
/**
 * After a successful send, retries of the same fire are duplicates.
 * Shorter than a day, so tomorrow's fire is a new one.
 */
export const DONE_TTL_S = 20 * 60 * 60;
const MIN_LEAD_MS = 60_000;
const MAX_ONCE_MS = 366 * 24 * 60 * 60 * 1000;

const WEEKDAYS = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"] as const;
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

const jobKey = (tenantId: string, jobId: string): string => `t:${tenantId}:job:${jobId}`;
const jobsIndex = (tenantId: string): string => `t:${tenantId}:jobs`;
const jobsCountKey = (tenantId: string): string => `t:${tenantId}:jobs:count`;

/**
 * The slice of Redis these functions use. A test double can stand in for
 * Upstash; production passes the real client, which has the same methods.
 */
export type Kv = {
  get(key: string): Promise<unknown>;
  set(key: string, value: string | number, opts?: { nx?: boolean; ex?: number }): Promise<unknown>;
  del(...keys: string[]): Promise<unknown>;
  incr(key: string): Promise<unknown>;
  decr(key: string): Promise<unknown>;
  hgetall<T extends Record<string, unknown>>(key: string): Promise<T | null>;
  hset(key: string, value: Record<string, string>): Promise<unknown>;
  zadd(key: string, score: { score: number; member: string }): Promise<unknown>;
  zrange(key: string, start: number, stop: number, opts?: { rev?: boolean }): Promise<unknown>;
  zrem(key: string, member: string): Promise<unknown>;
  zcard(key: string): Promise<unknown>;
  expire?(key: string, seconds: number): Promise<unknown>;
  eval?(script: string, keys: string[], args: (string | number)[]): Promise<unknown>;
  scan?(cursor: string | number, opts: { match: string; count: number }): Promise<[unknown, unknown]>;
};

const kv = (): Kv => redis() as unknown as Kv;

const asList = (value: unknown): string[] => (Array.isArray(value) ? value.map(String) : []);
const asNum = (value: unknown): number => {
  const n = typeof value === "number" ? value : Number(value);
  return Number.isFinite(n) ? n : 0;
};
const reserved = (value: unknown): boolean => value === "OK" || value === true;

const RELEASE_LEASE =
  "if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('DEL', KEYS[1]) else return 0 end";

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

const civilMatches = (instant: Date, civil: Civil, timeZone: string): boolean => {
  const map = partsOf(instant, timeZone);
  const hour = map.hour === "24" ? 0 : +map.hour!;
  return (
    +map.year! === civil.year &&
    +map.month! === civil.month &&
    +map.day! === civil.day &&
    hour === civil.hour &&
    +map.minute! === civil.minute
  );
};

/**
 * UTC instant of a wall-clock time in `timeZone`.
 *
 * Spring-forward gaps (02:30 that never happens) return null — callers must
 * reject them rather than slide onto a different minute.
 * Fall-back folds happen twice. The earlier UTC instant is the one used, so
 * the reminder goes out the first time the clock shows that minute.
 * Any instant returned round-trips: formatting it in `timeZone` yields the
 * same civil time.
 */
export function utcInstantForLocal(civil: Civil, timeZone: string): Date | null {
  const naive = Date.UTC(civil.year, civil.month - 1, civil.day, civil.hour, civil.minute, 0);
  const hits = new Set<number>();
  for (let hour = -3; hour <= 3; hour++) {
    const probe = new Date(naive + hour * 3_600_000);
    hits.add(naive - zoneOffsetMs(probe, timeZone));
  }
  const matched = [...hits]
    .map((ms) => new Date(ms))
    .filter((instant) => civilMatches(instant, civil, timeZone))
    .sort((a, b) => a.getTime() - b.getTime());
  return matched[0] ?? null;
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
    if (!when) {
      return bad(`That time doesn't exist in ${zone} — the clocks spring forward and skip it. Pick another minute.`);
    }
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

/**
 * Where a reminder goes: the chat this turn arrived on, frozen onto the job.
 * A route saved from an earlier turn is not consulted — a Telegram ask must
 * not be delivered to a previous iMessage chat. The numeric-tenant fallback
 * is only for the local long-polling bot, which doesn't pass a route; a
 * Telegram private chat's id is the user id.
 */
export function routeForScheduling(inbound: ReplyRoute | null | undefined, tenantId: string): ReplyRoute | null {
  if (inbound?.channel === "telegram" && Number.isSafeInteger(inbound.chatId) && inbound.chatId > 0) return inbound;
  if (inbound?.channel === "imessage" && inbound.spaceId && inbound.phone) return inbound;
  if (/^\d{1,16}$/.test(tenantId)) return { channel: "telegram", chatId: Number(tenantId) };
  return null;
}

/** Outside the tenant prefix, so account deletion can sweep `t:` keys and still retry this cancel. */
export function pendingCancelKey(tenantId: string, jobId: string): string {
  return `sched:cancel:${createHash("sha256").update(`${tenantId}\0${jobId}`).digest("hex").slice(0, 24)}`;
}

export function isReminderKey(key: string, tenantId: string): boolean {
  return key === `t:${tenantId}:jobs` || key === `t:${tenantId}:jobs:count` || key.startsWith(`t:${tenantId}:job:`);
}

/** When schedule ids couldn't be listed, keep the reminder keys so a retry can still cancel them. */
export function keysToDelete(keys: string[], tenantId: string, schedulesListed: boolean): string[] {
  if (schedulesListed) return keys;
  return keys.filter((key) => !isReminderKey(key, tenantId));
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

export async function listJobs(tenantId: string, db: Kv = kv()): Promise<ScheduledJob[]> {
  const ids = asList(await db.zrange(jobsIndex(tenantId), 0, -1, { rev: true }));
  if (ids.length === 0) return [];
  const out: ScheduledJob[] = [];
  for (const id of ids) {
    const row = await db.hgetall<Record<string, string>>(jobKey(tenantId, id));
    const job = toJob(id, row && Object.keys(row).length > 0 ? row : null);
    if (job) out.push(job);
  }
  return out;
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

export type ScheduleRemote = {
  publishOnce(body: string, notBefore: number): Promise<string>;
  scheduleRecurring(body: string, cron: string, scheduleId: string): Promise<void>;
  cancel(job: { qstashKind: "message" | "schedule"; qstashId: string }): Promise<void>;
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

async function cancelRemote(job: { qstashKind: "message" | "schedule"; qstashId: string }): Promise<void> {
  if (!job.qstashId) return;
  const path = job.qstashKind === "message" ? "messages" : "schedules";
  const res = await qstash("DELETE", `https://qstash.upstash.io/v2/${path}/${encodeURIComponent(job.qstashId)}`, {});
  if (res.status === 404) return;
  if (res.status >= 300) throw new Error(`QStash cancel ${res.status}`);
}

/** Null when QStash isn't configured. Callers then refuse to schedule rather than pretending. */
export function configuredRemote(): ScheduleRemote | null {
  const dest = serviceUrl();
  const secret = process.env.INTERNAL_API_SECRET;
  if (!dest || !process.env.QSTASH_TOKEN || !secret) return null;
  const forward = { "Upstash-Forward-x-process-secret": secret, "Upstash-Retries": "3" };
  return {
    publishOnce: async (body, notBefore) => {
      const res = await qstash("POST", `https://qstash.upstash.io/v2/publish/${dest}/internal/job`, { ...forward, "Upstash-Not-Before": String(notBefore) }, body);
      if (res.status >= 300) throw new Error(`QStash publish ${res.status}`);
      const parsed = JSON.parse(res.body) as { messageId?: string };
      if (!parsed.messageId) throw new Error("QStash publish returned no messageId");
      return parsed.messageId;
    },
    scheduleRecurring: async (body, cron, scheduleId) => {
      const res = await qstash(
        "POST",
        `https://qstash.upstash.io/v2/schedules/${dest}/internal/job`,
        { ...forward, "Upstash-Cron": cron, "Upstash-Schedule-Id": scheduleId },
        body,
      );
      if (res.status >= 300) throw new Error(`QStash schedule ${res.status}`);
    },
    cancel: cancelRemote,
  };
}

const routeFields = (route: ReplyRoute): Record<string, string> =>
  route.channel === "telegram"
    ? { channel: "telegram", chat_id: String(route.chatId) }
    : { channel: "imessage", space_id: route.spaceId, phone: route.phone };

async function reserveSlot(db: Kv, countKey: string, indexKey: string, max: number): Promise<boolean> {
  if ((await db.get(countKey)) == null) {
    await db.set(countKey, String(asNum(await db.zcard(indexKey))), { nx: true });
  }
  const n = asNum(await db.incr(countKey));
  if (n > max) {
    await db.decr(countKey);
    return false;
  }
  return true;
}

async function releaseSlot(db: Kv, countKey: string): Promise<void> {
  if ((await db.get(countKey)) == null) return;
  const n = asNum(await db.decr(countKey));
  if (n < 0) await db.set(countKey, "0");
}

async function rememberPending(
  db: Kv,
  tenantId: string,
  job: { id: string; qstashKind: "message" | "schedule"; qstashId: string },
): Promise<void> {
  if (!job.qstashId) return;
  await db.hset(pendingCancelKey(tenantId, job.id), {
    tenant_id: tenantId,
    job_id: job.id,
    qstash_kind: job.qstashKind,
    qstash_id: job.qstashId,
  });
}

async function readPending(
  db: Kv,
  tenantId: string,
  jobId: string,
): Promise<{ qstashKind: "message" | "schedule"; qstashId: string } | null> {
  const row = await db.hgetall<Record<string, string>>(pendingCancelKey(tenantId, jobId));
  if (!row?.qstash_id) return null;
  return {
    qstashKind: row.qstash_kind === "message" ? "message" : "schedule",
    qstashId: String(row.qstash_id),
  };
}

async function dropJob(db: Kv, tenantId: string, jobId: string): Promise<void> {
  await db.del(jobKey(tenantId, jobId));
  await db.zrem(jobsIndex(tenantId), jobId);
  await db.del(pendingCancelKey(tenantId, jobId));
  await releaseSlot(db, jobsCountKey(tenantId));
}

async function releaseLease(db: Kv, key: string, token: string): Promise<void> {
  const expected = `lease:${token}`;
  if (db.eval) {
    await db.eval(RELEASE_LEASE, [key], [expected]);
    return;
  }
  if ((await db.get(key)) === expected) await db.del(key);
}

const FULL = `They already have ${MAX_JOBS} reminders. Cancel one before adding another.`;
const NOT_CANCELLED =
  "That reminder is still scheduled — cancelling it didn't go through. It will be retried, and it won't be sent while that's pending. If one more text arrives, tell me.";

export async function createJob(
  tenantId: string,
  plan: SchedulePlan,
  route: ReplyRoute,
  db: Kv = kv(),
  remote: ScheduleRemote | null = configuredRemote(),
): Promise<{ job: ScheduledJob } | { error: string }> {
  if (!remote) return { error: "Reminders aren't available right now (scheduling isn't configured)." };
  if (!(await reserveSlot(db, jobsCountKey(tenantId), jobsIndex(tenantId), MAX_JOBS))) return { error: FULL };

  const id = crypto.randomUUID().split("-")[0]!;
  const createdAt = new Date().toISOString();
  const qstashKind: ScheduledJob["qstashKind"] = plan.cadence === "once" ? "message" : "schedule";
  let remoteId = plan.cadence === "once" ? "" : scheduleIdFor(tenantId, id);
  const payload = JSON.stringify({ tenantId, jobId: id });

  try {
    if (plan.cadence === "once") remoteId = await remote.publishOnce(payload, plan.notBefore!);
    else await remote.scheduleRecurring(payload, plan.cron!, remoteId);
  } catch (err) {
    console.warn("[schedules] create failed:", err instanceof Error ? err.message : err);
    await releaseSlot(db, jobsCountKey(tenantId));
    if (remoteId) {
      try {
        await remote.cancel({ qstashKind, qstashId: remoteId });
      } catch (cancelErr) {
        await rememberPending(db, tenantId, { id, qstashKind, qstashId: remoteId }).catch(() => {});
        console.warn("[schedules] rollback cancel failed:", cancelErr instanceof Error ? cancelErr.message : cancelErr);
      }
    }
    return { error: "Couldn't schedule that right now. Try again in a moment." };
  }

  const fields: Record<string, string> = {
    message: plan.message,
    cadence: plan.cadence,
    hour: String(plan.hour),
    minute: String(plan.minute),
    timezone: plan.timezone,
    label: plan.label,
    qstash_kind: qstashKind,
    qstash_id: remoteId,
    created_at: createdAt,
    ...routeFields(route),
  };
  if (plan.weekday !== undefined) fields.weekday = String(plan.weekday);
  if (plan.date) fields.date = plan.date;

  try {
    await db.hset(jobKey(tenantId, id), fields);
    await db.zadd(jobsIndex(tenantId), { score: Date.parse(createdAt), member: id });
  } catch (err) {
    console.warn("[schedules] save failed:", err instanceof Error ? err.message : err);
    await db.del(jobKey(tenantId, id)).catch(() => {});
    await db.zrem(jobsIndex(tenantId), id).catch(() => {});
    await releaseSlot(db, jobsCountKey(tenantId));
    try {
      await remote.cancel({ qstashKind, qstashId: remoteId });
    } catch (cancelErr) {
      await rememberPending(db, tenantId, { id, qstashKind, qstashId: remoteId }).catch(() => {});
      console.warn("[schedules] rollback cancel failed:", cancelErr instanceof Error ? cancelErr.message : cancelErr);
    }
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

export type CancelResult =
  | { ok: true; job: ScheduledJob }
  | { ok: false; error: string; pending: boolean };

/**
 * Cancels the remote schedule first. On a remote failure the job and a
 * pending-cancel record (outside the tenant prefix) both keep the QStash id,
 * and this returns an error rather than "Cancelled".
 */
export async function cancelJob(
  tenantId: string,
  jobId: string,
  db: Kv = kv(),
  remote: ScheduleRemote | null = configuredRemote(),
): Promise<CancelResult> {
  if (!/^[a-f0-9]{8}$/.test(jobId)) return { ok: false, error: "No reminder with that id.", pending: false };
  const row = await db.hgetall<Record<string, string>>(jobKey(tenantId, jobId));
  const job = toJob(jobId, row && Object.keys(row).length > 0 ? row : null);
  if (!job) return { ok: false, error: "No reminder with that id.", pending: false };
  if (!remote) return { ok: false, error: "Reminders aren't available right now (scheduling isn't configured).", pending: false };
  try {
    await remote.cancel(job);
  } catch (err) {
    console.warn("[schedules] cancel remote failed:", err instanceof Error ? err.message : err);
    await rememberPending(db, tenantId, job);
    await db.hset(jobKey(tenantId, jobId), { ...row!, cancel_pending: "1" });
    return { ok: false, error: NOT_CANCELLED, pending: true };
  }
  await dropJob(db, tenantId, jobId);
  return { ok: true, job };
}

/**
 * Best-effort remote cancel for account deletion. A failed delete is written
 * to the pending key before the caller sweeps tenant keys, so the QStash id
 * survives the sweep. Returns whether every remote cancel succeeded, and
 * whether the job list itself could be read.
 */
export async function cancelTenantJobs(
  tenantId: string,
  db: Kv = kv(),
  remote: ScheduleRemote | null = configuredRemote(),
): Promise<{ failed: number; listed: boolean }> {
  let jobs: ScheduledJob[];
  try {
    jobs = await listJobs(tenantId, db);
  } catch (err) {
    console.warn("[schedules] list for delete failed:", err instanceof Error ? err.message : err);
    return { failed: 1, listed: false };
  }
  let failed = 0;
  for (const job of jobs) {
    if (!remote || !job.qstashId) continue;
    try {
      await remote.cancel(job);
      await db.del(pendingCancelKey(tenantId, job.id));
    } catch (err) {
      failed++;
      console.warn("[schedules] cancel remote failed:", err instanceof Error ? err.message : err);
      try {
        await rememberPending(db, tenantId, job);
      } catch (writeErr) {
        // Without this record the key sweep would be the last copy of the QStash id.
        console.warn("[schedules] pending cancel save failed:", writeErr instanceof Error ? writeErr.message : writeErr);
        return { failed: failed + 1, listed: false };
      }
    }
  }
  return { failed, listed: true };
}

export type FireOutcome = "sent" | "duplicate" | "gone" | "cancelled";

async function finishPendingCancel(
  db: Kv,
  tenantId: string,
  jobId: string,
  remote: ScheduleRemote | null,
  pending: { qstashKind: "message" | "schedule"; qstashId: string },
): Promise<{ ok: true; outcome: "cancelled" } | { ok: false }> {
  if (!remote) return { ok: false };
  try {
    await remote.cancel(pending);
  } catch (err) {
    console.warn("[schedules] pending cancel failed:", err instanceof Error ? err.message : err);
    return { ok: false };
  }
  await dropJob(db, tenantId, jobId);
  return { ok: true, outcome: "cancelled" };
}

/**
 * One QStash delivery.
 *
 * A short lease is held only while sending. A crash after the lease is taken
 * leaves it to expire, and the next retry (which gets HTTP 500 while the
 * lease is alive) sends the reminder. A `done` marker is written only after
 * the send succeeds, and that retry is a duplicate. A cancel that is still
 * pending is not sent; the handler returns 500 until the remote delete works.
 */
export async function runScheduledJob(
  tenantId: string,
  jobId: string,
  deliver: (job: ScheduledJob) => Promise<void>,
  db: Kv = kv(),
  remote: ScheduleRemote | null = configuredRemote(),
): Promise<{ ok: true; outcome: FireOutcome } | { ok: false }> {
  if (!/^[a-f0-9]{8}$/.test(jobId)) return { ok: true, outcome: "gone" };
  const row = await db.hgetall<Record<string, string>>(jobKey(tenantId, jobId));
  const job = toJob(jobId, row && Object.keys(row).length > 0 ? row : null);
  const pending = await readPending(db, tenantId, jobId);
  if (!job || row?.cancel_pending === "1" || pending) {
    if (!pending && !job) return { ok: true, outcome: "gone" };
    const target = pending ?? (job ? { qstashKind: job.qstashKind, qstashId: job.qstashId } : null);
    if (!target) return { ok: true, outcome: "gone" };
    return finishPendingCancel(db, tenantId, jobId, remote, target);
  }

  const claim = fireClaimKey(tenantId, jobId);
  const token = crypto.randomUUID();
  const set = await db.set(claim, `lease:${token}`, { nx: true, ex: LEASE_TTL_S });
  if (!reserved(set)) {
    const cur = await db.get(claim);
    if (typeof cur === "string" && cur.startsWith("done:")) return { ok: true, outcome: "duplicate" };
    return { ok: false };
  }

  try {
    if (db.expire && (await db.get(claim)) === `lease:${token}`) await db.expire(claim, LEASE_TTL_S);
    await deliver(job);
    await db.set(claim, `done:${token}`, { ex: DONE_TTL_S });
  } catch (err) {
    await releaseLease(db, claim, token).catch(() => {});
    console.warn("[schedules] delivery failed:", err instanceof Error ? err.message : err);
    return { ok: false };
  }

  if (job.cadence === "once") await dropJob(db, tenantId, jobId);
  return { ok: true, outcome: "sent" };
}

/** Retries remote deletes that outlived the tenant's keys. Called from the Monday digest. */
export async function retryPendingCancels(db: Kv = kv(), remote: ScheduleRemote | null = configuredRemote()): Promise<number> {
  if (!db.scan || !remote) return 0;
  let cursor: string | number = "0";
  let cleared = 0;
  do {
    const [next, keys] = await db.scan(cursor, { match: "sched:cancel:*", count: 50 });
    cursor = String(next);
    for (const key of asList(keys)) {
      const row = await db.hgetall<Record<string, string>>(key);
      if (!row?.qstash_id || !row.tenant_id || !row.job_id) continue;
      try {
        await remote.cancel({
          qstashKind: row.qstash_kind === "message" ? "message" : "schedule",
          qstashId: String(row.qstash_id),
        });
        await db.del(key);
        await db.del(jobKey(String(row.tenant_id), String(row.job_id))).catch(() => {});
        cleared++;
      } catch (err) {
        console.warn("[schedules] pending cancel retry failed:", err instanceof Error ? err.message : err);
      }
    }
  } while (cursor !== "0");
  return cleared;
}
