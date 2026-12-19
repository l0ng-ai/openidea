import { describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import type { UnityConsoleEntry } from "@/platform/ipc";
import type { LogLevel } from "@/ui/logColors";
import { ConsoleModel } from "./console";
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
