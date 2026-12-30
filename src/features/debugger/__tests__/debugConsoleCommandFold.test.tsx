import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { useProject } from "@/platform/project";
import { adoptSession, appendConsole, clearConsole, useDebug } from "../state";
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
  useProject.setState({ settings: { console: {} } as never });
});

const classpath = Array.from({ length: 900 }, (_, i) => `C:\\m2\\org\\example\\lib-${i}\\lib-${i}.jar`).join(";");
const command = `C:\\jdk-17\\bin\\java.exe -agentlib:jdwp=transport=dt_socket -cp ${classpath} com.example.App\n`;

describe("Debug console command line folding", () => {
  it("shows a long launch command line as its program, and all of it on a click", () => {
    const session = adoptSession(1);
    appendConsole(1, "system", "Starting debugger for App…\n");
    appendConsole(1, "console", command);
    appendConsole(1, "stdout", `${"=".repeat(1500)}\n`);
    const { container } = render(<DebugConsole session={session} />);

    const placeholder = screen.getByRole("button", { name: "C:\\jdk-17\\bin\\java.exe ..." });
    expect(container.textContent).not.toContain("lib-899.jar");
    // The program's own long line stays as it is.
    expect(container.textContent).toContain("=".repeat(1500));
    // The rows the long line was cut into take no rows of their own while it is folded: no gap.
    const rows = () => container.querySelectorAll("[data-index]").length;
    expect(rows()).toBe(3);

    fireEvent.click(placeholder);
    expect(container.textContent).toContain("lib-899.jar");
    expect(rows()).toBeGreaterThan(3);
    // Folded again from its start (the arrow before it) or from its end (after its last row).
    const [first, last] = screen.getAllByRole("button", { name: "Collapse folded lines" });
    // On the same row as the end of the text, as in the Run console: before the line break.
    expect(last!.previousSibling?.textContent ?? "").not.toContain("\n");
    expect(last!.closest("[data-index]")?.textContent).toMatch(/com\.example\.App\n$/);
    fireEvent.click(first!);
    expect(container.textContent).not.toContain("lib-899.jar");
    expect(rows()).toBe(3);

    fireEvent.click(screen.getByRole("button", { name: "C:\\jdk-17\\bin\\java.exe ..." }));
    fireEvent.click(screen.getAllByRole("button", { name: "Collapse folded lines" }).at(-1)!);
    expect(container.textContent).not.toContain("lib-899.jar");
    expect(rows()).toBe(3);
  });

  it("leaves a short command line alone", () => {
    const session = adoptSession(1);
    appendConsole(1, "console", "C:\\jdk-17\\bin\\java.exe @C:\\Temp\\cp.args com.example.App\n");
    render(<DebugConsole session={session} />);
    expect(screen.queryByRole("button", { name: /java\.exe \.\.\./ })).toBeNull();
    expect(screen.getByText(/cp\.args/)).toBeTruthy();
  });

  it("updates folds as a command line streams in and forgets them on Clear", () => {
    const session = adoptSession(1);
    appendConsole(1, "system", "Starting debugger for App…\n");
    render(<DebugConsole session={session} />);
    act(() => appendConsole(1, "console", command.slice(0, 100)));
    expect(screen.queryByRole("button", { name: "C:\\jdk-17\\bin\\java.exe ..." })).toBeNull();
    // The partial last row is cloned and grown in place (same id) until the command line ends.
    act(() => appendConsole(1, "console", command.slice(100)));
    expect(screen.getByRole("button", { name: "C:\\jdk-17\\bin\\java.exe ..." })).toBeTruthy();
    act(() => clearConsole(1));
    expect(screen.queryByRole("button", { name: "C:\\jdk-17\\bin\\java.exe ..." })).toBeNull();
  });
});
