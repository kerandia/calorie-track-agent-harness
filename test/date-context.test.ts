import assert from "node:assert/strict";
import test from "node:test";
import { formatDateContext, localCalendarDate } from "../.flue/lib/dateContext.js";

const noonUtc = new Date("2026-12-29T12:33:00.000Z");

test("formatDateContext includes weekday, ISO date, and the UTC meal-log day", () => {
  const line = formatDateContext(noonUtc);
  assert.match(line, /Current date: Tue, 2026-12-29 UTC/);
  assert.match(line, /UTC meal-log date: 2026-12-29/);
  assert.match(line, /2026-12-29T12:33:00.000Z/);
  assert.match(line, /today\/tomorrow/);
});

test("formatDateContext adds local calendar date and time when the timezone is valid", () => {
  const line = formatDateContext(noonUtc, "Europe/Berlin", "2026-12-29");
  assert.match(line, /Current date: Tue, 2026-12-29 \(Europe\/Berlin\)/);
  assert.match(line, /Local time: Tue,? 13:33 Europe\/Berlin/);
  assert.equal(localCalendarDate(noonUtc, "Europe/Berlin"), "2026-12-29");
});

test("formatDateContext falls back when timezone is omitted or invalid", () => {
  const omitted = formatDateContext(noonUtc, undefined, "2026-12-29");
  assert.match(omitted, /UTC/);
  assert.doesNotMatch(omitted, /Local time:/);

  const invalid = formatDateContext(noonUtc, "Not/AZone", "2026-12-29");
  assert.match(invalid, /Current date: Tue, 2026-12-29 UTC/);
  assert.equal(localCalendarDate(noonUtc, "Not/AZone"), undefined);
});

test("local calendar date can differ from the UTC meal-log day", () => {
  const late = new Date("2026-12-29T23:30:00.000Z");
  assert.equal(localCalendarDate(late, "Europe/Berlin"), "2026-12-30");
  const line = formatDateContext(late, "Europe/Berlin", "2026-12-29");
  assert.match(line, /Current date: Wed, 2026-12-30 \(Europe\/Berlin\)/);
  assert.match(line, /UTC meal-log date: 2026-12-29/);
});
