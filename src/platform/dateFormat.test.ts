import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_DATE_FORMAT,
  formatClock,
  formatDateTime,
  formatDay,
  formatPattern,
  formatPrettyDay,
  formatTimestamp,
} from "./dateFormat";

const HOUR = 3_600_000;

/** `Date` in New York during 2026, whatever the zone of the machine: the clocks change on 8 March and 1 November. */
class NewYorkDate extends Date {
  static offset(ms: number) {
    return (ms >= Date.UTC(2026, 2, 8, 7) && ms < Date.UTC(2026, 10, 1, 6) ? -4 : -5) * HOUR;
  }
  private wall() {
    const ms = this.getTime();
    return new Date(ms + NewYorkDate.offset(ms));
  }
  override getFullYear() {
    return this.wall().getUTCFullYear();
  }
  override getMonth() {
    return this.wall().getUTCMonth();
  }
  override getDate() {
    return this.wall().getUTCDate();
  }
  override setDate(day: number) {
    const wall = this.wall().setUTCDate(day);
    return this.setTime(wall - NewYorkDate.offset(wall - NewYorkDate.offset(this.getTime())));
  }
  override toDateString() {
    return this.wall().toUTCString().slice(0, 16);
  }
}

describe("dateFormat", () => {
  afterEach(() => vi.unstubAllGlobals());

  const d = new Date(2026, 10, 5, 9, 7);
  const system = { ...DEFAULT_DATE_FORMAT, overrideSystem: false };
  const long = { year: "numeric", month: "short", day: "numeric" } as const;

  it("formats like the locale methods it replaces", () => {
    expect(formatDay(d, system)).toBe(d.toLocaleDateString(undefined, long));
    expect(formatDay(d, system, true)).toBe(
      d.toLocaleDateString(undefined, { year: "2-digit", month: "2-digit", day: "2-digit" }),
    );
    expect(formatClock(d, system)).toBe(d.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" }));
    expect(formatPattern(d, "MMMM MMM dd.MM.yyyy")).toBe("November Nov 05.11.2026");
  });

  it.each([
    ["d 'de' MMMM yyyy", "5 de November 2026"],
    ["yyyy'y'M'm'd'd'", "2026y11m5d"],
    ["d MMM ''yy", "5 Nov '26"],
    ["'day''s' d", "day's 5"],
    ["'''d' d''", "'d 5'"],
    ["d ''''", "5 ''"],
  ])("reads the quotes in %s as SimpleDateFormat does", (pattern, text) => {
    expect(formatPattern(d, pattern)).toBe(text);
  });

  it("still formats the fields after a quote that is not closed", () => {
    expect(formatPattern(d, "d 'M yyyy")).toBe("5 '11 2026");
  });

  it("keeps the time of dates before yesterday, as IDEA's pretty date-time does", () => {
    const now = new Date(2026, 10, 13, 12, 0).getTime();
    const pretty = { ...system, pretty: true };
    const numeric = d.toLocaleDateString(undefined, { year: "numeric", month: "2-digit", day: "2-digit" });
    expect(formatTimestamp(d.getTime(), now, pretty)).toBe(`${numeric} ${formatClock(d, system)}`);
    expect(formatTimestamp(d.getTime(), now, { ...system, pretty: false })).toBe(formatDateTime(d, system));
    expect(formatTimestamp(new Date(2026, 10, 13, 9, 7).getTime(), now, pretty)).toMatch(/09:07|9:07/);
    const custom = { ...pretty, overrideSystem: true, pattern: "dd.MM.yyyy", use24Hour: true };
    expect(formatTimestamp(d.getTime(), now, custom)).toBe("05.11.2026 09:07");
  });

  it("shows Today/Yesterday without a clock time for blame, older dates keep the short date", () => {
    const now = new Date(2026, 10, 13, 12, 0).getTime();
    const pretty = { ...system, pretty: true };
    const older = new Date(2026, 10, 5, 9, 7);
    const short = { year: "2-digit", month: "2-digit", day: "2-digit" } as const;
    expect(formatPrettyDay(new Date(2026, 10, 13, 9, 7).getTime(), now, pretty)).toBe("Today");
    expect(formatPrettyDay(new Date(2026, 10, 12, 23, 30).getTime(), now, pretty)).toBe("Yesterday");
    expect(formatPrettyDay(older.getTime(), now, pretty)).toBe(older.toLocaleDateString(undefined, short));
    expect(formatPrettyDay(new Date(2026, 10, 13, 9, 7).getTime(), now, { ...system, pretty: false })).toBe(
      new Date(2026, 10, 13, 9, 7).toLocaleDateString(undefined, short),
    );
  });

  it.each([
    // The 25 hours of 1 November: 24 hours before 23:30 is still the same day.
    [
      "late on the day the clocks go back",
      "2026-11-01T23:30-05:00",
      "2026-10-31T12:00-04:00",
      "2026-10-30T12:00-04:00",
    ],
    // The 23 hours of 8 March: 24 hours before 00:30 the next day is already 7 March.
    [
      "just after the day the clocks go forward",
      "2026-03-09T00:30-04:00",
      "2026-03-08T12:00-04:00",
      "2026-03-07T23:45-05:00",
    ],
    ["across a new year", "2026-01-01T09:00-05:00", "2025-12-31T00:00-05:00", "2025-12-30T23:59-05:00"],
  ])("calls the previous calendar day Yesterday %s", (_, at, yesterday, earlier) => {
    vi.stubGlobal("Date", NewYorkDate);
    const now = Date.parse(at);
    const pretty = { ...system, pretty: true };
    expect(formatPrettyDay(Date.parse(yesterday), now, pretty)).toBe("Yesterday");
    expect(formatTimestamp(Date.parse(yesterday), now, pretty)).toMatch(/^Yesterday /);
    expect(formatPrettyDay(Date.parse(earlier), now, pretty)).not.toBe("Yesterday");
    expect(formatTimestamp(Date.parse(earlier), now, pretty)).not.toMatch(/^Yesterday /);
  });

  it("formats another date with the same cached formatter", () => {
    const e = new Date(2025, 0, 31);
    formatDay(d, system);
    expect(formatDay(e, system)).toBe(e.toLocaleDateString(undefined, long));
  });
});
