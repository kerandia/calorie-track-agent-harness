/**
 * Per-turn clock for Sezar. Meal logging still keys days by the UTC date;
 * everything else (trips, "tomorrow", seasons, opening status) needs a
 * weekday and, when we know it, the user's local calendar date.
 */

const utcDate = (d: Date): string => d.toISOString().slice(0, 10);

const formatInZone = (
  d: Date,
  timeZone: string,
  opts: Intl.DateTimeFormatOptions,
): string | undefined => {
  try {
    return new Intl.DateTimeFormat("en-GB", { timeZone, ...opts }).format(d);
  } catch {
    return undefined;
  }
};

/** Local calendar date YYYY-MM-DD, or undefined if the zone is missing/invalid. */
export function localCalendarDate(d: Date, timeZone?: string): string | undefined {
  if (!timeZone) return undefined;
  try {
    return new Intl.DateTimeFormat("en-CA", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).format(d);
  } catch {
    return undefined;
  }
}

/**
 * One context line. `utcMealDate` is the meal-database day (UTC); pass it
 * when the caller already computed `todayUTC()`.
 */
export function formatDateContext(now: Date, timeZone?: string, utcMealDate = utcDate(now)): string {
  const utcWeekday = formatInZone(now, "UTC", { weekday: "short" }) ?? "";
  const localDate = localCalendarDate(now, timeZone);
  const localStamp =
    timeZone && localDate
      ? formatInZone(now, timeZone, {
          weekday: "short",
          hour: "2-digit",
          minute: "2-digit",
          hour12: false,
        })
      : undefined;

  const current =
    localDate && timeZone
      ? `Current date: ${formatInZone(now, timeZone, { weekday: "short" }) ?? utcWeekday}, ${localDate} (${timeZone}).`
      : `Current date: ${utcWeekday}, ${utcMealDate} UTC.`;

  const localBit = localStamp && timeZone ? ` Local time: ${localStamp} ${timeZone}.` : "";
  return (
    `${current}${localBit} UTC meal-log date: ${utcMealDate}. Now: ${now.toISOString()}. ` +
    `Use the current date for seasons, schedules, prices, opening status, and words like today/tomorrow. ` +
    `Meal logging still keys days by the UTC meal-log date.`
  );
}
