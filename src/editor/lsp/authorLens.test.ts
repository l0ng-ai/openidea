import { afterEach, describe, expect, it } from "vitest";
import type { BlameLine } from "@/platform/ipc";
import { _resetI18nForTests, setLocale } from "@/platform/i18n";
import { dateFormatOptions, formatDay } from "@/platform/dateFormat";
import { authorLabel, authorSummary, authorTooltip } from "./authorLens";

const { useProject } = await import("@/platform/project");

const line = (author: string, timeMs: number | null, commit = "a".repeat(40)): BlameLine => ({
  commit,
  author,
  timeMs,
  summary: "",
});
const UNCOMMITTED = "0".repeat(40);

/** What the app renders for `ms`: the same call the blame gutter and the hints make. */
const appDate = (ms: number, short = false) => formatDay(new Date(ms), dateFormatOptions(), short);

describe("code vision author", () => {
  afterEach(() => _resetI18nForTests());

  const blame = [
    line("Ann", 100),
    line("Thomas", 300),
    line("Bob", 200),
    line("Ann", 50),
    line("Not Committed Yet", 250, UNCOMMITTED),
    line("Carol", 900),
  ];

  it("names the latest author of a committed range and counts the others", () => {
    const s = authorSummary(blame, 0, 3)!;
    expect(s.status).toBe("committed");
    expect(s.authors).toEqual(["Thomas", "Bob", "Ann"]);
    expect(s.timeMs).toBe(300);
    expect(authorLabel(s)).toBe(`Thomas +2 ${appDate(300, true)}`);
    expect(authorTooltip(s)).toBe(`Last changed by Thomas on ${appDate(300)}; also Bob, Ann`);
  });

  it("shows a single author without a count", () => {
    const s = authorSummary(blame, 3, 3)!;
    expect(s.status).toBe("committed");
    expect(s.timeMs).toBe(50);
    expect(authorLabel(s)).toBe(`Ann ${appDate(50, true)}`);
    expect(authorTooltip(s)).toBe(`Last changed by Ann on ${appDate(50)}`);
  });

  it("marks a range with uncommitted lines as modified and keeps the committed author", () => {
    const s = authorSummary(blame, 0, 4)!;
    expect(s.status).toBe("modified");
    expect(s.authors).toEqual(["Thomas", "Bob", "Ann"]);
    expect(s.timeMs).toBe(300);
    expect(authorLabel(s)).toBe(`Thomas +2 ${appDate(300, true)} · Modified`);
    expect(authorTooltip(s)).toBe(
      `Last changed by Thomas on ${appDate(300)}; also Bob, Ann · Modified in the current revision`,
    );
  });

  it("marks an all-uncommitted range as new instead of hiding the hint", () => {
    const s = authorSummary(blame, 4, 4)!;
    expect(s).toMatchObject({ status: "new", author: "", authors: [], others: 0, timeMs: 0 });
    expect(authorLabel(s)).toBe("New");
    expect(authorTooltip(s)).toBe("New in the current revision, not committed yet");
    const lines = [
      line("Not Committed Yet", null, UNCOMMITTED),
      line("Not Committed Yet", null, UNCOMMITTED),
    ];
    expect(authorSummary(lines, 0, 1)?.status).toBe("new");
  });

  it("classifies uncommitted lines beside a committed author as modified", () => {
    const s = authorSummary(blame, 4, 99)!;
    expect(s.status).toBe("modified");
    expect(s.authors).toEqual(["Carol"]);
    expect(authorLabel(s)).toBe(`Carol ${appDate(900, true)} · Modified`);
    expect(authorTooltip(s)).toBe(`Last changed by Carol on ${appDate(900)} · Modified in the current revision`);
  });

  it("returns null when the range is empty or outside the blame", () => {
    expect(authorSummary(blame, 10, 12)).toBeNull();
    expect(authorSummary(blame, 3, 2)).toBeNull();
  });

  it("uses the Date Formats override pattern when enabled", () => {
    useProject.setState({
      settings: { general: { dateFormat: { overrideSystem: true, pattern: "yyyy/MM/dd" } } } as never,
    });
    try {
      expect(authorLabel(authorSummary(blame, 3, 3)!)).toBe("Ann 1970/01/01");
      expect(authorTooltip(authorSummary(blame, 3, 3)!)).toBe("Last changed by Ann on 1970/01/01");
    } finally {
      useProject.setState({ settings: null });
    }
  });

  it("leaves the date off when the latest change has no timestamp", () => {
    const s = authorSummary([line("Carol", null, "c".repeat(40))], 0, 0)!;
    expect(s.status).toBe("committed");
    expect(s.timeMs).toBe(0);
    expect(authorLabel(s)).toBe("Carol");
    expect(authorTooltip(s)).toBe("Last changed by Carol");
  });

  it("translates the author, status and tooltip", async () => {
    await setLocale("zh");
    const committed = authorSummary(blame, 3, 3)!;
    const modified = authorSummary(blame, 0, 4)!;
    const added = authorSummary(blame, 4, 4)!;
    expect(authorLabel(committed)).toBe(`Ann ${appDate(50, true)}`);
    expect(authorTooltip(committed)).toBe(`最近由 Ann 于 ${appDate(50)} 更改`);
    expect(authorLabel(modified)).toBe(`Thomas +2 ${appDate(300, true)} · 已修改`);
    expect(authorTooltip(modified)).toBe(
      `最近由 Thomas 于 ${appDate(300)} 更改；另有 Bob, Ann · 当前修订版中已修改`,
    );
    expect(authorLabel(added)).toBe("新建");
    expect(authorTooltip(added)).toBe("当前修订版中新增，尚未提交");
  });
});
