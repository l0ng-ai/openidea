import { describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import type { UnityConsoleEntry } from "@/platform/ipc";
import type { LogLevel } from "@/ui/logColors";
import { ConsoleModel, MAX_LINE_LENGTH } from "./console";
import { ConsoleView } from "./ConsoleView";
import { unityConsoleLines } from "./unityConsole";

vi.mock("@tanstack/react-virtual", () => ({
  useVirtualizer: ({ count }: { count: number }) => ({
    getTotalSize: () => count * 20,
    getVirtualItems: () => Array.from({ length: count }, (_, index) => ({ index, start: index * 20, key: index })),
    scrollToIndex: () => {},
    measureElement: () => {},
    measure: () => {},
  }),
}));

const entry = (
  seq: number,
  level: UnityConsoleEntry["level"],
  message: string,
  stackTrace: string | null = null,
): UnityConsoleEntry => ({
  seq,
  level,
  message,
  stackTrace,
  timestamp: null,
  location: null,
});

function model() {
  const m = new ConsoleModel();
  const entries = [
    entry(1, "warning", "Player health is low", "Player.Update () (at Assets/Scripts/Player.cs:25)"),
    entry(2, "error", "NullReferenceException: Boom", "Player.Throw () [0x00000] in /Game/Assets/Scripts/Player.cs:12"),
    entry(3, "log", "Ready"),
  ];
  for (const e of entries) {
    for (const line of unityConsoleLines(e)) m.append({ kind: line.kind, text: line.text }, line.level);
  }
  m.flush();
  return m;
}

describe("console level filters", () => {
  const renderWith = (levels: ReadonlySet<LogLevel>) => {
    const m = model();
    const view = (next: ReadonlySet<LogLevel>) => (
      <ConsoleView
        model={m}
        version={1}
        softWrap={false}
        follow={false}
        onFollowChange={() => {}}
        cwd="/Game"
        levels={next}
      />
    );
    const result = render(view(levels));
    return { ...result, rerenderWith: (next: ReadonlySet<LogLevel>) => result.rerender(view(next)) };
  };

  it("filters Unity output by level and keeps each stack frame with its entry's level", () => {
    const { rerenderWith } = renderWith(new Set<LogLevel>(["error"]));
    const log = () => screen.getByRole("log");
    expect(log().textContent).toContain("NullReferenceException: Boom");
    expect(log().textContent).toContain("Player.Throw () [0x00000] in /Game/Assets/Scripts/Player.cs:12");
    expect(log().textContent).not.toContain("Player health is low");
    expect(log().textContent).not.toContain("Player.Update ()");
    expect(log().textContent).not.toContain("Ready");

    rerenderWith(new Set<LogLevel>(["warn", "info"]));
    expect(log().textContent).toContain("Player health is low");
    expect(log().textContent).toContain("Player.Update ()");
    expect(log().textContent).toContain("Ready");
    expect(log().textContent).not.toContain("NullReferenceException");
  });

  it("hides a .NET entry together with its message lines", () => {
    const m = new ConsoleModel();
    const text = [
      "info: Shop.Api[0]",
      "      Now listening",
      "      after an ERROR",
      "fail: Shop.Api[0]",
      "      Boom",
      "plain output",
      "      indented output",
      "info: Shop.Api[0] single line",
      "      a table row",
    ];
    m.append({ kind: "stdout", text: `${text.join("\n")}\n` });
    const view = (levels: LogLevel[]) => (
      <ConsoleView
        model={m}
        version={1}
        softWrap={false}
        follow={false}
        onFollowChange={() => {}}
        cwd="/"
        levels={new Set(levels)}
      />
    );
    const { rerender } = render(view(["error"]));
    const shown = () =>
      Array.from(screen.getByRole("log").querySelectorAll("[data-index]"), (row) => row.textContent!.trimEnd()).filter(
        Boolean,
      );
    expect(shown()).toEqual([...text.slice(3, 7), text[8]]);
    rerender(view(["info"]));
    expect(shown()).toEqual([...text.slice(0, 3), ...text.slice(5)]);
  });

  it("keeps a .NET entry whole across stderr output and a cut line", () => {
    const m = new ConsoleModel();
    m.append({ kind: "stdout", text: "info: Shop.Api[0]\n      first\n" });
    m.append({ kind: "stderr", text: "from stderr\n" });
    m.append({ kind: "stdout", text: `      ${"x".repeat(MAX_LINE_LENGTH)} ERROR\n      last\ndone\n` });
    render(
      <ConsoleView
        model={m}
        version={1}
        softWrap={false}
        follow={false}
        onFollowChange={() => {}}
        cwd="/"
        levels={new Set<LogLevel>(["error"])}
      />,
    );
    expect(screen.getByRole("log").textContent!.trim()).toBe("from stderr\ndone");
  });

  it("re-filters the open line as it grows or is overwritten in place", () => {
    const m = new ConsoleModel();
    const view = (version: number) => (
      <ConsoleView
        model={m}
        version={version}
        softWrap={false}
        follow={false}
        onFollowChange={() => {}}
        cwd="/"
        levels={new Set<LogLevel>(["error"])}
      />
    );
    const { rerender } = render(view(1));
    const log = () => screen.getByRole("log");
    // A line that becomes an error as it grows.
    m.append({ kind: "stdout", text: "ERROR: bo" });
    rerender(view(2));
    expect(log().textContent).toContain("ERROR: bo");
    // Overwritten in place by a line of another level: hidden again.
    m.append({ kind: "stdout", text: "\r[INFO] ok" });
    rerender(view(3));
    expect(log().textContent).not.toContain("[INFO] ok");
    expect(log().textContent).not.toContain("ERROR: bo");
    // A .NET header streamed in pieces keeps its indented message with it.
    m.append({ kind: "stdout", text: "\ninfo: Shop.Api[0]" });
    rerender(view(4));
    m.append({ kind: "stdout", text: "\n      message ERROR\n      next\n" });
    rerender(view(5));
    expect(log().textContent).not.toContain("message ERROR");
    expect(log().textContent).not.toContain("next");
    // A following non-indented error is shown.
    m.append({ kind: "stdout", text: "ERROR: later\n" });
    rerender(view(6));
    expect(log().textContent).toContain("ERROR: later");
    expect(log().textContent).not.toContain("info: Shop.Api[0]");
  });

  it("colours Unity warning and error lines by their level", () => {
    renderWith(new Set<LogLevel>(["warn", "error", "info"]));
    const row = (text: string) =>
      Array.from(screen.getByRole("log").querySelectorAll<HTMLElement>("[data-index]")).find((d) =>
        d.textContent?.includes(text),
      )!;
    expect(row("Player health is low").style.color).toBe("var(--warning)");
    expect(row("NullReferenceException").style.color).toBe("var(--danger)");
  });
});

describe("Run console toolbar level filters", () => {
  it("hides and shows lines by level for a Run session console", async () => {
    const { fireEvent } = await import("@testing-library/react");
    const { SessionPanel } = await import("./RunView");
    const { openSampleConsoleSession, resetRuns, runtime, useRun } = await import("./store");
    resetRuns(false);
    const id = openSampleConsoleSession("no-lf");
    const rt = runtime(id)!;
    rt.console.append({ kind: "stdout", text: "warn line\n" }, "warn");
    rt.console.append({ kind: "stderr", text: "error line\n" }, "error");
    const session = useRun.getState().sessions.find((s) => s.id === id)!;
    render(<SessionPanel session={session} showLifecycle={false} />);
    const log = () => screen.getByRole("log");
    expect(log().textContent).toContain("warn line");
    expect(log().textContent).toContain("error line");

    fireEvent.click(screen.getByRole("button", { name: "Filter Levels" }));
    fireEvent.click(screen.getByRole("menuitemcheckbox", { name: "Warning" }));
    expect(log().textContent).not.toContain("warn line");
    expect(log().textContent).toContain("error line");

    fireEvent.click(screen.getByRole("menuitemcheckbox", { name: "Error" }));
    expect(log().textContent).not.toContain("error line");

    fireEvent.click(screen.getByRole("menuitemcheckbox", { name: "Warning" }));
    expect(log().textContent).toContain("warn line");
    resetRuns(false);
  });
});
