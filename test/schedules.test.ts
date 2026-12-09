import assert from "node:assert/strict";
import test from "node:test";
import { contextWindowFor, FALLBACK_MODEL, MAIN_MODEL, MAIN_MODEL_CONTEXT_WINDOW, WORKING_CONTEXT_TOKENS } from "../.flue/lib/models.js";
import {
  DONE_TTL_S,
  LEASE_TTL_S,
  MAX_JOBS,
  cancelJob,
  cancelTenantJobs,
  createJob,
  fireClaimKey,
  formatScheduleContext,
  isReminderKey,
  isUsableTimeZone,
  keysToDelete,
  parseWeekday,
  pendingCancelKey,
  planSchedule,
  retryPendingCancels,
  routeForScheduling,
  runScheduledJob,
  utcInstantForLocal,
  type ReplyRoute,
  type SchedulePlan,
  type ScheduleRemote,
  type ScheduledJob,
} from "../.flue/lib/schedules.js";
import { MemoryKv } from "./memory-kv.js";

const iso = (civil: { year: number; month: number; day: number; hour: number; minute: number }, zone: string): string => {
  const instant = utcInstantForLocal(civil, zone);
  assert.ok(instant, `${zone} ${civil.year}-${civil.month}-${civil.day} ${civil.hour}:${civil.minute} should exist`);
  return instant.toISOString();
};

test("wall-clock times convert in the user's zone, including daylight saving", () => {
  assert.equal(iso({ year: 2026, month: 12, day: 7, hour: 9, minute: 0 }, "Asia/Tokyo"), "2026-12-07T00:00:00.000Z");
  assert.equal(iso({ year: 2026, month: 7, day: 1, hour: 9, minute: 0 }, "America/New_York"), "2026-07-01T13:00:00.000Z");
  assert.equal(iso({ year: 2026, month: 12, day: 7, hour: 9, minute: 0 }, "America/New_York"), "2026-12-07T14:00:00.000Z");
});

test("spring-forward gaps are rejected and fall-back folds use the earlier instant", () => {
  assert.equal(utcInstantForLocal({ year: 2027, month: 3, day: 14, hour: 2, minute: 30 }, "America/New_York"), null);
  assert.equal(utcInstantForLocal({ year: 2027, month: 3, day: 28, hour: 2, minute: 30 }, "Europe/Berlin"), null);
  // 01:30 the first time, while New York is still on EDT (UTC-4).
  assert.equal(iso({ year: 2027, month: 11, day: 7, hour: 1, minute: 30 }, "America/New_York"), "2027-11-07T05:30:00.000Z");
  // 02:30 the first time, while Berlin is still on CEST (UTC+2).
  assert.equal(iso({ year: 2027, month: 10, day: 31, hour: 2, minute: 30 }, "Europe/Berlin"), "2027-10-31T00:30:00.000Z");

  const gap = planSchedule(
    { message: "stretch", cadence: "once", hour: 2, minute: 30, date: "2027-03-14" },
    "America/New_York",
    new Date("2027-03-01T00:00:00.000Z"),
  );
  assert.ok("error" in gap);
  if ("error" in gap) assert.match(gap.error, /doesn't exist/);
});

test("a reminder plan is a cron or a timestamp, never the message text", () => {
  const now = new Date("2026-12-07T00:00:00.000Z");
  const daily = planSchedule(
    { message: "log dinner\nplease", cadence: "daily", hour: 8, minute: 30 },
    "Asia/Tokyo",
    now,
  );
  assert.ok(!("error" in daily));
  if ("error" in daily) return;
  assert.equal(daily.cron, "CRON_TZ=Asia/Tokyo 30 8 * * *");
  assert.equal(daily.message, "log dinner please");
  assert.equal(daily.notBefore, undefined);
  assert.doesNotMatch(daily.cron!, /dinner/);

  const weekly = planSchedule(
    { message: "weigh in", cadence: "weekly", hour: 9, minute: 0, weekday: "mon" },
    "Asia/Tokyo",
    now,
  );
  assert.ok(!("error" in weekly));
  if ("error" in weekly) return;
  assert.equal(weekly.cron, "CRON_TZ=Asia/Tokyo 0 9 * * 1");
  assert.equal(weekly.weekday, 1);

  const once = planSchedule(
    { message: "call mom", cadence: "once", hour: 18, minute: 0, date: "2026-12-07" },
    "Asia/Tokyo",
    now,
  );
  assert.ok(!("error" in once));
  if ("error" in once) return;
  // 18:00 JST is 09:00 UTC.
  assert.equal(once.notBefore, Date.parse("2026-12-07T09:00:00.000Z") / 1000);
  assert.equal(once.cron, undefined);
});

test("bad times and injected timezones never reach the scheduler", () => {
  const now = new Date("2026-12-07T00:00:00.000Z");
  assert.match(String(("error" in planSchedule({ message: "x", cadence: "once", hour: 0, minute: 0, date: "2020-01-01" }, "UTC", now) && (planSchedule({ message: "x", cadence: "once", hour: 0, minute: 0, date: "2020-01-01" }, "UTC", now) as { error: string }).error) || ""), /past|too soon/);
  assert.ok("error" in planSchedule({ message: "x", cadence: "once", hour: 0, minute: 0, date: "2026-02-31" }, "UTC", now));
  assert.ok("error" in planSchedule({ message: "  ", cadence: "daily", hour: 8, minute: 0 }, "UTC", now));
  assert.ok("error" in planSchedule({ message: "x", cadence: "daily", hour: 24, minute: 0 }, "UTC", now));
  assert.ok("error" in planSchedule({ message: "x", cadence: "weekly", hour: 8, minute: 0 }, "UTC", now));
  assert.equal(parseWeekday("t"), null);
  assert.equal(parseWeekday("s"), null);
  assert.equal(parseWeekday("tu"), 2);
  assert.equal(parseWeekday("th"), 4);
  assert.equal(isUsableTimeZone("Asia/Tokyo\nX-Injected: yes"), false);
  const injected = planSchedule({ message: "x", cadence: "daily", hour: 8, minute: 0 }, "Asia/Tokyo\nX-Injected: yes", now);
  assert.ok(!("error" in injected));
  if (!("error" in injected)) {
    assert.equal(injected.timezone, "UTC");
    assert.equal(injected.cron, "CRON_TZ=UTC 0 8 * * *");
    assert.equal(injected.fellBackToUtc, true);
    assert.doesNotMatch(injected.cron!, /\n/);
  }
});

test("a reminder's send lease is short and the done marker expires before the next day", () => {
  assert.equal(fireClaimKey("123", "abcd1234"), "t:123:jobfire:abcd1234");
  assert.ok(LEASE_TTL_S >= 15);
  assert.ok(LEASE_TTL_S <= 90);
  assert.ok(DONE_TTL_S >= 60 * 60);
  assert.ok(DONE_TTL_S < 24 * 60 * 60);
});

test("a reminder is delivered to the chat that asked, not a previous one", () => {
  assert.deepEqual(routeForScheduling(null, "123456"), { channel: "telegram", chatId: 123456 });
  assert.equal(routeForScheduling(null, "im:+491701234567"), null);
  assert.deepEqual(
    routeForScheduling({ channel: "imessage", spaceId: "sp", phone: "+491701234567" }, "123456"),
    { channel: "imessage", spaceId: "sp", phone: "+491701234567" },
  );
  assert.deepEqual(routeForScheduling({ channel: "telegram", chatId: 999 }, "123456"), {
    channel: "telegram",
    chatId: 999,
  });
});

test("the reminder list is the text that will actually be sent", () => {
  const job = {
    id: "abcd1234",
    message: "log dinner",
    cadence: "daily",
    hour: 8,
    minute: 30,
    timezone: "Asia/Tokyo",
    label: "daily at 08:30 Asia/Tokyo",
    route: { channel: "telegram", chatId: 1 },
    qstashKind: "schedule",
    qstashId: "sjabc",
    createdAt: "2026-12-07T00:00:00.000Z",
  } satisfies ScheduledJob;
  const line = formatScheduleContext([job]);
  assert.match(line!, /\[abcd1234\] daily at 08:30 Asia\/Tokyo — "log dinner"/);
  assert.equal(formatScheduleContext([]), undefined);
});

test("compaction stays at the working-context cap on either provider", () => {
  for (const model of [MAIN_MODEL, FALLBACK_MODEL]) {
    const reserve = contextWindowFor(model) - WORKING_CONTEXT_TOKENS;
    assert.ok(reserve > 0);
    assert.equal(contextWindowFor(model) - reserve, WORKING_CONTEXT_TOKENS);
  }
  assert.ok(MAIN_MODEL_CONTEXT_WINDOW < contextWindowFor(FALLBACK_MODEL));
});

const route: ReplyRoute = { channel: "telegram", chatId: 42 };

const oncePlan = (): SchedulePlan => {
  const plan = planSchedule(
    { message: "call mom", cadence: "once", hour: 18, minute: 0, date: "2026-12-08" },
    "UTC",
    new Date("2026-12-07T00:00:00.000Z"),
  );
  if ("error" in plan) throw new Error(plan.error);
  return plan;
};

const remote = (over: Partial<ScheduleRemote> = {}): ScheduleRemote => ({
  publishOnce: async () => "msg-1",
  scheduleRecurring: async () => {},
  cancel: async () => {},
  ...over,
});

async function seedJob(db: MemoryKv, id = "abcd1234"): Promise<void> {
  await db.hset(`t:123:job:${id}`, {
    message: "log dinner",
    cadence: "daily",
    hour: "8",
    minute: "30",
    timezone: "UTC",
    label: "daily at 08:30 UTC",
    channel: "telegram",
    chat_id: "42",
    qstash_kind: "schedule",
    qstash_id: "sj-1",
    created_at: "2026-12-07T00:00:00.000Z",
  });
  await db.zadd("t:123:jobs", { score: 1, member: id });
  await db.set("t:123:jobs:count", "1");
}

test("a crash after the claim still sends on a later retry", async () => {
  const clock = { t: 1_000 };
  const db = new MemoryKv(() => clock.t);
  await seedJob(db);
  await db.set(fireClaimKey("123", "abcd1234"), "lease:dead-worker", { ex: LEASE_TTL_S });
  let sent = 0;
  const busy = await runScheduledJob("123", "abcd1234", async () => { sent++; }, db, remote());
  assert.equal(busy.ok, false);
  assert.equal(sent, 0);

  clock.t += (LEASE_TTL_S + 1) * 1000;
  const again = await runScheduledJob("123", "abcd1234", async () => { sent++; }, db, remote());
  assert.deepEqual(again, { ok: true, outcome: "sent" });
  assert.equal(sent, 1);

  const duplicate = await runScheduledJob("123", "abcd1234", async () => { sent++; }, db, remote());
  assert.deepEqual(duplicate, { ok: true, outcome: "duplicate" });
  assert.equal(sent, 1);
});

test("a failed send releases only this worker's lease", async () => {
  const db = new MemoryKv();
  await seedJob(db);
  let sent = 0;
  const failed = await runScheduledJob(
    "123",
    "abcd1234",
    async () => {
      sent++;
      throw new Error("telegram down");
    },
    db,
    remote(),
  );
  assert.equal(failed.ok, false);
  const retried = await runScheduledJob("123", "abcd1234", async () => { sent++; }, db, remote());
  assert.deepEqual(retried, { ok: true, outcome: "sent" });
  assert.equal(sent, 2);

  const db2 = new MemoryKv();
  await seedJob(db2);
  const claim = fireClaimKey("123", "abcd1234");
  const crashed = await runScheduledJob(
    "123",
    "abcd1234",
    async () => {
      await db2.set(claim, "lease:newer", { ex: LEASE_TTL_S });
      throw new Error("died after a new owner");
    },
    db2,
    remote(),
  );
  assert.equal(crashed.ok, false);
  assert.equal(await db2.get(claim), "lease:newer");
  const blocked = await runScheduledJob("123", "abcd1234", async () => { sent++; }, db2, remote());
  assert.equal(blocked.ok, false);
  assert.equal(sent, 2);
});

test("a failed QStash delete keeps the schedule id and does not report success", async () => {
  for (const message of ["QStash cancel 500", "QStash cancel timed out"]) {
    const db = new MemoryKv();
    const created = await createJob("123", oncePlan(), route, db, remote());
    assert.ok("job" in created);
    if (!("job" in created)) return;
    const result = await cancelJob(
      "123",
      created.job.id,
      db,
      remote({ cancel: async () => { throw new Error(message); } }),
    );
    assert.equal(result.ok, false);
    if (result.ok) return;
    assert.equal(result.pending, true);
    assert.match(result.error, /still scheduled/);
    const row = await db.hgetall<Record<string, string>>(`t:123:job:${created.job.id}`);
    assert.equal(row?.qstash_id, created.job.qstashId);
    assert.equal(row?.cancel_pending, "1");
    const pendingKey = pendingCancelKey("123", created.job.id);
    assert.equal(pendingKey.startsWith("t:"), false);
    const pending = await db.hgetall<Record<string, string>>(pendingKey);
    assert.equal(pending?.qstash_id, created.job.qstashId);
    assert.equal(pending?.tenant_id, "123");

    let sent = 0;
    const held = await runScheduledJob("123", created.job.id, async () => { sent++; }, db, remote({
      cancel: async () => { throw new Error(message); },
    }));
    assert.equal(held.ok, false);
    assert.equal(sent, 0);
  }
});

test("account deletion keeps schedule ids when the remote cancel or the listing fails", async () => {
  const db = new MemoryKv();
  const created = await createJob("123", oncePlan(), route, db, remote());
  assert.ok("job" in created);
  if (!("job" in created)) return;
  const failed = await cancelTenantJobs("123", db, remote({ cancel: async () => { throw new Error("QStash cancel 500"); } }));
  assert.deepEqual(failed, { failed: 1, listed: true });
  const pending = await db.hgetall<Record<string, string>>(pendingCancelKey("123", created.job.id));
  assert.equal(pending?.qstash_id, created.job.qstashId);

  const tenantKeys = ["t:123:job:" + created.job.id, "t:123:jobs", "t:123:jobs:count", "t:123:profile"];
  for (const key of keysToDelete(tenantKeys, "123", true)) await db.del(key);
  const survived = await db.hgetall<Record<string, string>>(pendingCancelKey("123", created.job.id));
  assert.equal(survived?.qstash_id, created.job.qstashId);

  const cleared = await retryPendingCancels(db, remote());
  assert.equal(cleared, 1);
  assert.equal(await db.hgetall(pendingCancelKey("123", created.job.id)), null);

  const blind = new MemoryKv();
  blind.zrange = async () => { throw new Error("redis down"); };
  const listed = await cancelTenantJobs("123", blind, remote());
  assert.deepEqual(listed, { failed: 1, listed: false });
  const kept = keysToDelete(
    ["t:123:job:abcd1234", "t:123:jobs", "t:123:jobs:count", "t:123:profile"],
    "123",
    false,
  );
  assert.deepEqual(kept, ["t:123:profile"]);
  assert.equal(isReminderKey("t:123:job:abcd1234", "123"), true);
  assert.equal(isReminderKey("sched:cancel:abc", "123"), false);

  const unrecordable = new MemoryKv();
  const job = await createJob("123", oncePlan(), route, unrecordable, remote());
  assert.ok("job" in job);
  const write = unrecordable.hset.bind(unrecordable);
  unrecordable.hset = async (key, value) => {
    if (key.startsWith("sched:cancel:")) throw new Error("pending write failed");
    return write(key, value);
  };
  const lost = await cancelTenantJobs("123", unrecordable, remote({ cancel: async () => { throw new Error("QStash cancel 500"); } }));
  assert.equal(lost.listed, false);
  const keptJob = keysToDelete(
    ["t:123:job:" + ("job" in job ? job.job.id : ""), "t:123:jobs", "t:123:profile"],
    "123",
    lost.listed,
  );
  assert.deepEqual(keptJob, ["t:123:profile"]);
});

test("two creates at the last slot produce one schedule, and a failed save rolls the slot back", async () => {
  const db = new MemoryKv();
  await db.set(`t:123:jobs:count`, String(MAX_JOBS - 1));
  let publishes = 0;
  let release: () => void = () => {};
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const slow = remote({
    publishOnce: async () => {
      publishes++;
      await gate;
      return "msg-" + publishes;
    },
  });
  const first = createJob("123", oncePlan(), route, db, slow);
  const second = createJob("123", oncePlan(), route, db, slow);
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(publishes, 1);
  release();
  const results = await Promise.all([first, second]);
  assert.equal(results.filter((r) => "job" in r).length, 1);
  assert.equal(results.filter((r) => "error" in r).length, 1);

  const broken = new MemoryKv();
  broken.failHset = 1;
  let cancelled: string | null = null;
  const saved = await createJob("123", oncePlan(), route, broken, remote({
    publishOnce: async () => "msg-orphan",
    cancel: async (job) => { cancelled = job.qstashId; },
  }));
  assert.ok("error" in saved);
  assert.equal(cancelled, "msg-orphan");
  assert.equal(await broken.get("t:123:jobs:count"), "0");
  assert.equal(await broken.zcard("t:123:jobs"), 0);
  assert.equal([...broken.hashes.keys()].some((key) => key.includes(":job:")), false);

  const stuck = new MemoryKv();
  stuck.failHset = 1;
  const orphan = await createJob("123", oncePlan(), route, stuck, remote({
    publishOnce: async () => "msg-stuck",
    cancel: async () => { throw new Error("QStash cancel 500"); },
  }));
  assert.ok("error" in orphan);
  assert.equal(await stuck.get("t:123:jobs:count"), "0");
  const pendingKeys = [...stuck.hashes.keys()].filter((key) => key.startsWith("sched:cancel:"));
  assert.equal(pendingKeys.length, 1);
  assert.equal((await stuck.hgetall<Record<string, string>>(pendingKeys[0]!))?.qstash_id, "msg-stuck");
});
