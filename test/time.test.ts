import { test, describe } from "node:test"
import assert from "node:assert/strict"

import {
  dayLabel,
  istDateKey,
  istWindowStart,
  lastIstDayKeys,
  startOfIstDay,
} from "../src/utils/time.js"
import { zipArchiveName } from "../src/utils/zipNames.js"

// 20:00 UTC on Dec 15 is already 01:30 on Dec 16 in India.
const lateUtc = new Date("2026-12-15T20:00:00Z")
// 18:00 UTC on Dec 15 is 23:30 on Dec 15 in India.
const beforeIstMidnight = new Date("2026-12-15T18:00:00Z")

describe("IST day helpers", () => {
  test("istDateKey uses the India calendar day, not UTC", () => {
    assert.equal(istDateKey(lateUtc), "2026-12-16")
    assert.equal(istDateKey(beforeIstMidnight), "2026-12-15")
  })

  test("startOfIstDay is IST midnight (18:30 UTC the day before)", () => {
    assert.equal(startOfIstDay(lateUtc).toISOString(), "2026-12-15T18:30:00.000Z")
    assert.equal(
      startOfIstDay(beforeIstMidnight).toISOString(),
      "2026-12-14T18:30:00.000Z",
    )
  })

  test("lastIstDayKeys lists N days oldest first, ending today (IST)", () => {
    const keys = lastIstDayKeys(14, lateUtc)
    assert.equal(keys.length, 14)
    assert.equal(keys[0], "2026-12-03")
    assert.equal(keys[13], "2026-12-16")
    assert.equal(new Set(keys).size, 14)
  })

  test("lastIstDayKeys crosses month / year boundaries", () => {
    const keys = lastIstDayKeys(3, new Date("2027-01-01T00:00:00Z"))
    assert.deepEqual(keys, ["2026-12-30", "2026-12-31", "2027-01-01"])
  })

  test("istWindowStart is the IST midnight that opens the window", () => {
    assert.equal(
      istWindowStart(14, lateUtc).toISOString(),
      "2026-12-02T18:30:00.000Z",
    )
    assert.equal(istDateKey(istWindowStart(14, lateUtc)), lastIstDayKeys(14, lateUtc)[0])
  })

  test("dayLabel formats a key without a timezone shift", () => {
    assert.equal(dayLabel("2026-12-16"), "Dec 16")
    assert.equal(dayLabel("2027-01-01"), "Jan 1")
  })

  test("zipArchiveName still dates in India time", () => {
    assert.equal(zipArchiveName(undefined, lateUtc), "Makphalt-Documents-2026-12-16.zip")
  })
})
