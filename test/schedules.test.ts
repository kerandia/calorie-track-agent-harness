import assert from "node:assert/strict";
import test from "node:test";
import { contextWindowFor, FALLBACK_MODEL, MAIN_MODEL, MAIN_MODEL_CONTEXT_WINDOW, WORKING_CONTEXT_TOKENS } from "../.flue/lib/models.js";
import {
  FIRE_CLAIM_TTL_S,
  fireClaimKey,
  formatScheduleContext,
  isUsableTimeZone,
  parseWeekday,
  planSchedule,
  routeForScheduling,
  utcInstantForLocal,
  type ScheduledJob,
} from "../.flue/lib/schedules.js";

test("wall-clock times convert in the user's zone, including daylight saving", () => {
  assert.equal(utcInstantForLocal({ year: 2026, month: 12, day: 7, hour: 9, minute: 0 }, "Asia/Tokyo").toISOString(), "2026-12-07T00:00:00.000Z");
  assert.equal(utcInstantForLocal({ year: 2026, month: 7, day: 1, hour: 9, minute: 0 }, "America/New_York").toISOString(), "2026-07-01T13:00:00.000Z");
  assert.equal(utcInstantForLocal({ year: 2026, month: 12, day: 7, hour: 9, minute: 0 }, "America/New_York").toISOString(), "2026-12-07T14:00:00.000Z");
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

test("a reminder has one claim, and it expires before the next day", () => {
  assert.equal(fireClaimKey("123", "abcd1234"), "t:123:jobfire:abcd1234");
  assert.ok(FIRE_CLAIM_TTL_S >= 60 * 60);
  assert.ok(FIRE_CLAIM_TTL_S < 24 * 60 * 60);
});

test("reminders go back to the chat they were asked from", () => {
  assert.deepEqual(routeForScheduling(null, "123456", "telegram"), { channel: "telegram", chatId: 123456 });
  assert.equal(routeForScheduling(null, "im:+491701234567", "imessage"), null);
  assert.deepEqual(
    routeForScheduling({ channel: "imessage", spaceId: "sp", phone: "+491701234567" }, "123", "telegram"),
    { channel: "imessage", spaceId: "sp", phone: "+491701234567" },
  );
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
