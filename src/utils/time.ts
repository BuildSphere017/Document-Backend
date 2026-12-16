/**
 * India-time (Asia/Kolkata) day helpers. The business runs on IST, so
 * "today", daily buckets and day labels are computed in IST regardless of
 * the server's TZ. IST is a fixed UTC+05:30 offset (no DST), which keeps
 * day arithmetic exact. Pure functions; see test/time.test.ts.
 */

export const BUSINESS_TZ = "Asia/Kolkata"

const DAY_MS = 24 * 60 * 60 * 1000

const istDateFormat = new Intl.DateTimeFormat("en-CA", {
  timeZone: BUSINESS_TZ,
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
})

/** "YYYY-MM-DD" of `date` in India time. */
export function istDateKey(date: Date = new Date()): string {
  // en-CA formats as YYYY-MM-DD.
  return istDateFormat.format(date)
}

/** The instant at which the IST calendar day containing `now` started. */
export function startOfIstDay(now: Date = new Date()): Date {
  return new Date(`${istDateKey(now)}T00:00:00+05:30`)
}

/** The last `days` IST day keys, oldest first, ending with today. */
export function lastIstDayKeys(days: number, now: Date = new Date()): string[] {
  const today = startOfIstDay(now).getTime()
  const keys: string[] = []
  for (let i = days - 1; i >= 0; i--) {
    keys.push(istDateKey(new Date(today - i * DAY_MS)))
  }
  return keys
}

/** Start of the IST day `days - 1` days before today (window of `days` days incl. today). */
export function istWindowStart(days: number, now: Date = new Date()): Date {
  return new Date(startOfIstDay(now).getTime() - (days - 1) * DAY_MS)
}

/** Chart label for a "YYYY-MM-DD" key, e.g. "Dec 16" (no TZ shift). */
export function dayLabel(key: string): string {
  return new Date(`${key}T00:00:00Z`).toLocaleDateString("en-US", {
    month: "short",
    day: "numeric",
    timeZone: "UTC",
  })
}
