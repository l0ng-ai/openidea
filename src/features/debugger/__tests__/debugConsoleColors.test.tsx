import { beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import { useProject } from "@/platform/project";
import { adoptSession, appendConsole, useDebug } from "../state";
import { DebugConsole } from "../ui/DebugConsole";

vi.mock("@tanstack/react-virtual", () => ({
  useVirtualizer: ({ count }: { count: number }) => ({
    getTotalSize: () => count * 18,
    getVirtualItems: () =>
      Array.from({ length: count }, (_, index) => ({ index, start: index * 18, size: 18, key: index })),
    scrollToIndex: () => {},
    measureElement: () => {},
    measure: () => {},
  }),
}));

beforeEach(() => {
  useDebug.setState({ sessions: {}, console: {}, active: null });
  useProject.setState({ settings: { console: { logColors: { enabled: true } } } as never });
});

const rowOf = (text: string) => screen.getByText(text, { exact: false }).closest("[data-index]") as HTMLElement;

describe("Debug console log colours", () => {
  it("colours a plain line by its level", () => {
    const session = adoptSession(1);
    appendConsole(1, "stdout", "2026-11-05 10:42:39 ERROR plain failure\n");
    render(<DebugConsole session={session} />);
    expect(rowOf("plain failure").style.color).not.toBe("");
  });

  it("keeps the colours of a line the program coloured itself", () => {
    const session = adoptSession(1);
    appendConsole(1, "stdout", "\x1b[32m2026-11-05 10:42:39 | INFO | app:main:10 - done\x1b[0m\n");
    render(<DebugConsole session={session} />);
    const row = rowOf("app:main:10 - done");
    expect(row.style.color).toBe("");
    const span = Array.from(row.querySelectorAll("span")).find((s) => s.textContent?.includes("app:main:10"))!;
    expect(span.style.color).toBe("var(--ansi-green)");
  });
});
