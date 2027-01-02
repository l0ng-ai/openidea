import { afterEach, describe, expect, it } from "vitest";
import { _resetI18nForTests, setLocale } from "@/platform/i18n";
import { describeCron } from "./describe";

describe("Spring", () => {
  it.each([
    ["0 0 9 * * MON-FRI", "At 09:00, Monday–Friday"],
    ["0 0 9 * * mon-fri", "At 09:00, Monday–Friday"],
    ["0 0 9,17 * * 1-5", "At 09:00, 17:00, Monday–Friday"],
    ["30 5 0 * * ?", "At 00:05:30"],
    ["0 0 * * * *", "Every hour"],
    ["0 30 * * * *", "Every hour, at minute 30"],
    ["15 30 * * * *", "Every hour, at minute 30, second 15"],
    ["0 0 */2 * * *", "Every 2 hours"],
    ["0 30 */2 * * *", "Every 2 hours, 00:30–22:30"],
    ["0 0 */5 * * *", "Every 5 hours, 00:00–20:00"],
    ["0 0 9-17 * * *", "Every hour, 09:00–17:00"],
    ["* * * * * *", "Every second"],
    ["*/10 * * * * *", "Every 10 seconds"],
    ["*/10 5 * * * *", "Every 10 seconds, at minute 5"],
    ["0 * * * * *", "Every minute"],
    ["0 0/15 9-17 * * *", "Every 15 minutes, 09:00–17:59"],
    ["0 0,30 9 * * *", "Every 30 minutes, 09:00–09:59"],
    ["0 5/10 * * * *", "At minute 5, 15, 25, 35, 45, 55"],
    ["0 */7 * * * *", "At minute 0, 7, 14, 21, 28, 35, 42, 49, 56"],
    ["30 */5 * * * *", "Every 5 minutes, at second 30"],
    ["0 * 8,20 * * *", "Every minute, in hour 8, 20"],
    ["0 0 0 1 * *", "At 00:00, on day 1 of the month"],
    ["0 0 0 1-7,15 * *", "At 00:00, on day 1–7, 15 of the month"],
    ["0 0 0 */2 * *", "At 00:00, every 2 days from day 1 to 31 of the month"],
    ["0 0 0 13 * FRI", "At 00:00, on day 13 of the month, only if it is Friday"],
    ["0 0 0 1 1,2,3 *", "At 00:00, on day 1 of the month, only in January–March"],
    ["0 0 0 L * *", "At 00:00, on the last day of the month"],
    ["0 0 0 L-1 * *", "At 00:00, 1 day before the last day of the month"],
    ["0 0 0 L-3 * *", "At 00:00, 3 days before the last day of the month"],
    ["0 0 0 LW * *", "At 00:00, on the last weekday of the month"],
    ["0 0 0 15W * *", "At 00:00, on the weekday nearest to day 15 of the month"],
    ["0 0 0 ? * 5L", "At 00:00, on the last Friday of the month"],
    ["0 0 0 ? * MON#2", "At 00:00, on the second Monday of the month"],
    ["0 0 0 * * 0", "At 00:00, Sunday"],
    ["0 0 0 * * 7", "At 00:00, Sunday"],
    ["0 0 0 * * SAT,SUN", "At 00:00, Saturday, Sunday"],
    ["0 0 0 * * SUN-TUE", "At 00:00, Monday, Tuesday, Sunday"],
    ["0 0 0 * * 0-7", "At 00:00"],
    ["0 0 0 * * */2", "At 00:00, Monday, Wednesday, Friday, Sunday"],
    ["  0  0 9 * * *  ", "At 09:00"],
    ["@daily", "At 00:00"],
    ["@Hourly", "Every hour"],
    ["@weekly", "At 00:00, Sunday"],
    ["@yearly", "At 00:00, on day 1 of the month, only in January"],
  ])("%s", (expression, text) => expect(describeCron(expression, "spring")).toBe(text));

  it.each([
    "",
    "-",
    "${jobs.cleanup.cron}",
    "0 9 * * *",
    "0 0 9 * * * 2027",
    "60 0 9 * * *",
    "0 0 24 * * *",
    "0 0 9 0 * *",
    "0 0 9 * 13 *",
    "0 0 9 * * 8",
    "0 0 9 * * FRI-MON",
    "0 0 17-9 * * *",
    "0 */0 * * * *",
    "0 0 9 * * MONDAY",
    "0 0 9, * * *",
    "0 0 ? * * *",
    "0 0 9 L-0 * *",
    "0 0 9 32W * *",
    "0 0 9 * * L",
    "0 0 9 13 * FRI#2",
    "@reboot",
  ])("leaves %j alone", (expression) => expect(describeCron(expression, "spring")).toBeNull());
});

describe("Quartz", () => {
  it.each([
    ["0 15 10 * * ?", "At 10:15"],
    ["0 15 10 ? * MON-FRI", "At 10:15, Monday–Friday"],
    ["0 15 10 ? * SUN", "At 10:15, Sunday"],
    ["0 15 10 ? * FRIL", "At 10:15, on the last Friday of the month"],
    ["0 15 10 ? * FRI#3", "At 10:15, on the third Friday of the month"],
    ["0 15 10 * * ? 2027", "At 10:15, only in 2027"],
    ["0 15 10 * * ? *", "At 10:15"],
  ])("%s", (expression, text) => expect(describeCron(expression, "quartz")).toBe(text));

  // Without exactly one `?`; with weekday numbers, which another cron-type counts differently; not a cron expression.
  it.each([
    "0 15 10 * * *",
    "0 15 10 ? * ?",
    "0 15 10 ? * 2-6",
    "0 15 10 ? * MON,3",
    "0 15 10 ? * 6L",
    "0 15 10 ? * MON/2",
    "@daily",
    "{cleanup.cron}",
  ])("leaves %j alone", (expression) => expect(describeCron(expression, "quartz")).toBeNull());
});

describe("translation", () => {
  afterEach(() => _resetI18nForTests());

  it("names months and weekdays in the language of the sentence", async () => {
    await setLocale("zh");
    expect(describeCron("0 0 9 ? 1 MON-FRI", "spring")).toBe("在 09:00, 星期一–星期五, 仅限 一月");
    // No translation yet: all of it stays English.
    await setLocale("tr");
    expect(describeCron("0 0 9 ? 1 MON-FRI", "spring")).toBe("At 09:00, Monday–Friday, only in January");
  });
});
