/** Cron expressions of Spring and Quarkus in words: `0 0 9 * * MON-FRI` is "At 09:00, Monday–Friday". */
import { tx, useI18n } from "@/platform/i18n";

/** Quartz, the default of Quarkus, wants `?` for exactly one of the two day fields and may name years. */
export type CronDialect = "spring" | "quartz";

const MONTHS = "JAN FEB MAR APR MAY JUN JUL AUG SEP OCT NOV DEC".split(" ");
const DAYS = "MON TUE WED THU FRI SAT SUN".split(" ");

const SPRING_MACROS: Record<string, string> = {
  "@yearly": "0 0 0 1 1 *",
  "@annually": "0 0 0 1 1 *",
  "@monthly": "0 0 0 1 * *",
  "@weekly": "0 0 0 * * 0",
  "@daily": "0 0 0 * * *",
  "@midnight": "0 0 0 * * *",
  "@hourly": "0 0 * * * *",
};

interface FieldSpec {
  min: number;
  max: number;
  /** What `*` starts from, when that isn't `min`. */
  first?: number;
  /** Names of the values from 1. */
  names?: string[];
}

const SECOND_OR_MINUTE: FieldSpec = { min: 0, max: 59 };
const HOUR: FieldSpec = { min: 0, max: 23 };
const DAY: FieldSpec = { min: 1, max: 31 };
const MONTH: FieldSpec = { min: 1, max: 12, names: MONTHS };
const YEAR: FieldSpec = { min: 1970, max: 2099 };
/** Sunday is 0 or 7. */
const WEEKDAY: FieldSpec = { min: 0, max: 7, first: 1, names: DAYS };

function parseValue(text: string, { min, max, names }: FieldSpec): number | null {
  const named = names?.indexOf(text) ?? -1;
  const value = named >= 0 ? named + 1 : /^\d+$/.test(text) ? Number(text) : NaN;
  return value >= min && value <= max ? value : null;
}

/** The values a field matches, in order; null when it isn't a plain list of values, ranges and steps. */
function parseField(text: string, spec: FieldSpec): number[] | null {
  const values = new Set<number>();
  for (const item of text.split(",")) {
    const [, range = "", from = "", to, stepText] = /^(\*|(\w+)(?:-(\w+))?)(?:\/(\d+))?$/.exec(item) ?? [];
    let first: number | null = spec.first ?? spec.min;
    let last: number | null = spec.max;
    if (range !== "*") {
      first = parseValue(from, spec);
      last = to !== undefined ? parseValue(to, spec) : stepText ? spec.max : first;
      // Spring reads a range that starts on Sunday as 0.
      if (spec === WEEKDAY && first === 7 && last !== 7 && to !== undefined) first = 0;
    }
    const step = stepText === undefined ? 1 : Number(stepText);
    if (first === null || last === null || first > last || step < 1) return null;
    for (let v = first; v <= last; v += step) values.add(v);
  }
  return [...values].sort((a, b) => a - b);
}

/** `values` with runs of three or more as `a–b`. */
function listed(values: readonly number[], name: (value: number) => string = String): string {
  const out: string[] = [];
  for (let i = 0; i < values.length; i++) {
    let end = i;
    while (values[end + 1] === values[end]! + 1) end++;
    if (end - i >= 2) {
      out.push(`${name(values[i]!)}–${name(values[end]!)}`);
      i = end;
    } else out.push(name(values[i]!));
  }
  return out.join(", ");
}

/** The common distance of three or more values, else null. */
function stepOf(values: readonly number[]): number | null {
  const step = values[1]! - values[0]!;
  return values.length > 2 && values.every((v, i) => v === values[0]! + i * step) ? step : null;
}

/** The step of values that repeat evenly past the end of their unit too (`0,30` of 60), else null. */
function cycleOf(values: readonly number[], size: number): number | null {
  const step = size / values.length;
  return values.length > 1 && values.every((v, i) => v === i * step) ? step : null;
}

const pad = (n: number) => String(n).padStart(2, "0");

function describeSeconds(seconds: number[]): string {
  const cycle = cycleOf(seconds, 60);
  if (cycle === 1) return tx`Every second`;
  if (cycle) return tx`Every ${cycle} seconds`;
  return tx`At second ${listed(seconds)}`;
}

function describeMinutes(minutes: number[]): string {
  const cycle = cycleOf(minutes, 60);
  if (cycle === 1) return tx`Every minute`;
  if (cycle) return tx`Every ${cycle} minutes`;
  return tx`At minute ${listed(minutes)}`;
}

/** The time of day, as the parts of the sentence. */
function describeTime(seconds: number[], minutes: number[], hours: number[]): string[] {
  const [second, minute, hour] = [seconds[0]!, minutes[0]!, hours[0]!];
  if (seconds.length === 1 && minutes.length === 1) {
    const time = (h: number) => `${pad(h)}:${pad(minute)}${second ? `:${pad(second)}` : ""}`;
    if (hours.length === 24) {
      if (second) return [tx`Every hour`, tx`at minute ${minute}, second ${second}`];
      return minute ? [tx`Every hour`, tx`at minute ${minute}`] : [tx`Every hour`];
    }
    const step = stepOf(hours);
    if (!step) return [tx`At ${hours.map(time).join(", ")}`];
    const every = step === 1 ? tx`Every hour` : tx`Every ${step} hours`;
    // On the hour all day long, the first and last time say nothing new.
    return !second && !minute && cycleOf(hours, 24) ? [every] : [every, `${time(hour)}–${time(hours.at(-1)!)}`];
  }
  const parts: string[] = [];
  if (seconds.length > 1) {
    parts.push(describeSeconds(seconds));
    if (minutes.length < 60) parts.push(tx`at minute ${listed(minutes)}`);
  } else {
    parts.push(describeMinutes(minutes));
    if (second) parts.push(tx`at second ${second}`);
  }
  if (hours.length === 24) return parts;
  const together = hours.at(-1)! - hour === hours.length - 1;
  parts.push(together ? `${pad(hour)}:00–${pad(hours.at(-1)!)}:59` : tx`in hour ${listed(hours)}`);
  return parts;
}

/** The locale of month and weekday names: English along with a sentence that has no translation. */
const nameLocale = () => {
  const { locale, texts } = useI18n.getState();
  return texts["Every minute"] ? locale : "en";
};
const monthName = (month: number) =>
  new Date(Date.UTC(2024, month - 1)).toLocaleDateString(nameLocale(), { month: "long", timeZone: "UTC" });
// 1 January 2024 is a Monday.
const dayName = (day: number) =>
  new Date(Date.UTC(2024, 0, day)).toLocaleDateString(nameLocale(), { weekday: "long", timeZone: "UTC" });

/** The day-of-month field; "" for every day, null when unreadable. */
function describeDays(text: string): string | null {
  if (text === "?") return "";
  if (text === "L") return tx`on the last day of the month`;
  if (text === "LW") return tx`on the last weekday of the month`;
  const beforeLast = /^L-([1-9]\d?)$/.exec(text)?.[1];
  if (beforeLast) {
    if (Number(beforeLast) > 30) return null;
    return beforeLast === "1"
      ? tx`1 day before the last day of the month`
      : tx`${beforeLast} days before the last day of the month`;
  }
  const nearest = /^(\d+)W$/.exec(text)?.[1];
  if (nearest) {
    const day = parseValue(nearest, DAY);
    return day === null ? null : tx`on the weekday nearest to day ${day} of the month`;
  }
  const days = parseField(text, DAY);
  if (!days) return null;
  if (days.length === 31) return "";
  const step = stepOf(days);
  if (step && step > 1) return tx`every ${step} days from day ${days[0]} to ${days.at(-1)} of the month`;
  return tx`on day ${listed(days)} of the month`;
}

/** The day-of-week field, which narrows the days of the month down when `filter`. */
function describeWeekdays(text: string, dialect: CronDialect, filter: boolean): string | null {
  if (text === "?") return "";
  // The number of a weekday depends on `quarkus.scheduler.cron-type`: only names are certain.
  if (dialect === "quartz" && /(?:^|[,-])\d|\//.test(text)) return null;
  const [, dayText = "", nth] = /^(\w+)(?:L|#([1-5]))$/.exec(text) ?? [];
  const special = parseValue(dayText, WEEKDAY);
  if (special !== null) {
    if (filter) return null;
    const day = dayName(special || 7);
    if (nth === "1") return tx`on the first ${day} of the month`;
    if (nth === "2") return tx`on the second ${day} of the month`;
    if (nth === "3") return tx`on the third ${day} of the month`;
    if (nth === "4") return tx`on the fourth ${day} of the month`;
    if (nth === "5") return tx`on the fifth ${day} of the month`;
    return tx`on the last ${day} of the month`;
  }
  const values = parseField(text, WEEKDAY);
  if (!values) return null;
  const days = [...new Set(values.map((v) => v || 7))].sort((a, b) => a - b);
  if (days.length === 7) return "";
  const names = listed(days, dayName);
  return filter ? tx`only if it is ${names}` : names;
}

/** `expression` in words, or null when it isn't a valid cron expression of that dialect (or is a placeholder). */
export function describeCron(expression: string, dialect: CronDialect): string | null {
  const trimmed = expression.trim();
  const macro = dialect === "spring" ? SPRING_MACROS[trimmed.toLowerCase()] : undefined;
  const fields = (macro ?? trimmed).toUpperCase().split(/\s+/);
  if (fields.length !== 6 && !(dialect === "quartz" && fields.length === 7)) return null;
  const [s = "", m = "", h = "", dayField = "", monthField = "", weekdayField = "", yearField = "*"] = fields;
  if (dialect === "quartz" && (dayField === "?") === (weekdayField === "?")) return null;

  const seconds = parseField(s, SECOND_OR_MINUTE);
  const minutes = parseField(m, SECOND_OR_MINUTE);
  const hours = parseField(h, HOUR);
  const months = parseField(monthField, MONTH);
  const years = parseField(yearField, YEAR);
  const days = describeDays(dayField);
  if (!seconds || !minutes || !hours || !months || !years || days === null) return null;
  const weekdays = describeWeekdays(weekdayField, dialect, days !== "");
  if (weekdays === null) return null;

  const parts = [...describeTime(seconds, minutes, hours), days, weekdays];
  if (months.length < 12) parts.push(tx`only in ${listed(months, monthName)}`);
  if (yearField !== "*") parts.push(tx`only in ${listed(years)}`);
  return parts.filter(Boolean).join(", ");
}
