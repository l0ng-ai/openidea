import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useProject } from "@/platform/project";
import { maybeEditorService, provideEditorService, type EditorService } from "@/workbench/contributions";
import { ConsoleView } from "./ConsoleView";
import { useConsole } from "./store";

const openExternal = vi.hoisted(() => vi.fn(async () => {}));
vi.mock("@/platform/openUrl", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/platform/openUrl")>();
  return { ...actual, openExternalUrl: openExternal };
});

const openFile = vi.fn(async () => {});
let previousEditor: EditorService | undefined;
let previousProject: ReturnType<typeof useProject.getState>["project"] = null;

beforeEach(() => {
  openFile.mockClear();
  openExternal.mockClear();
  previousEditor = maybeEditorService();
  provideEditorService({ openFile } as unknown as EditorService);
  previousProject = useProject.getState().project;
  useProject.setState({ project: { root: "/proj" } as NonNullable<typeof previousProject> });
  useConsole.setState({ status: "idle", output: [], variables: [], noInterpreter: false });
  window.getSelection()?.removeAllRanges();
});

afterEach(() => {
  cleanup();
  provideEditorService(previousEditor);
  useProject.setState({ project: previousProject });
  useConsole.setState({ status: "idle", output: [], variables: [] });
  window.getSelection()?.removeAllRanges();
});

describe("Python Console output links", () => {
  it("opens a traceback file link at its line and column", async () => {
    useConsole.setState({
      status: "idle",
      output: [
        {
          text: 'Traceback (most recent call last):\n  File "/proj/app.py", line 12, in f\n',
          fg: "var(--ansi-red)",
        },
      ],
    });
    render(<ConsoleView />);
    fireEvent.click(screen.getByRole("link", { name: 'File "/proj/app.py", line 12' }));
    await waitFor(() =>
      expect(openFile).toHaveBeenCalledWith("/proj/app.py", { selection: { line: 11, col: 0 }, focus: true }),
    );
  });

  it("opens a path:line token relative to the project root", async () => {
    useConsole.setState({ status: "idle", output: [{ text: "path.py:12\n" }] });
    render(<ConsoleView />);
    fireEvent.click(screen.getByRole("link", { name: "path.py:12" }));
    await waitFor(() =>
      expect(openFile).toHaveBeenCalledWith("/proj/path.py", { selection: { line: 11, col: 0 }, focus: true }),
    );
  });

  it("renders plain output without links and keeps its exact text", () => {
    useConsole.setState({ status: "idle", output: [{ text: "plain text without links\n" }] });
    render(<ConsoleView />);
    expect(screen.queryAllByRole("link")).toHaveLength(0);
    expect(screen.getByRole("log", { name: "Python Console output" }).textContent).toBe("plain text without links\n");
  });

  it("keeps ANSI styles and line breaks across spans that contain newlines", () => {
    useConsole.setState({
      status: "idle",
      output: [
        { text: "first\nsec", fg: "var(--ansi-red)" },
        { text: "ond\n\nthird", fg: "var(--ansi-green)" },
      ],
    });
    render(<ConsoleView />);
    const log = screen.getByRole("log", { name: "Python Console output" });
    expect(log.textContent).toBe("first\nsecond\n\nthird");
    const spans = [...log.querySelectorAll("span")];
    expect(spans.map((s) => s.textContent)).toEqual(["first", "sec", "ond", "third"]);
    expect(spans.map((s) => s.style.color)).toEqual([
      "var(--ansi-red)",
      "var(--ansi-red)",
      "var(--ansi-green)",
      "var(--ansi-green)",
    ]);
  });

  it("does not open a link when text is selected", async () => {
    useConsole.setState({ status: "idle", output: [{ text: 'File "/proj/app.py", line 12\n' }] });
    render(<ConsoleView />);
    const link = screen.getByRole("link", { name: 'File "/proj/app.py", line 12' });
    window.getSelection()!.selectAllChildren(link);
    fireEvent.click(link);
    await Promise.resolve();
    expect(openFile).not.toHaveBeenCalled();
  });

  it("opens a URL link in the browser", () => {
    useConsole.setState({ status: "idle", output: [{ text: "see https://example.com/guide\n" }] });
    render(<ConsoleView />);
    const link = screen.getByRole("link", { name: "https://example.com/guide" });
    expect(link).toHaveAttribute("href", "https://example.com/guide");
    fireEvent.click(link);
    expect(openExternal).toHaveBeenCalledWith("https://example.com/guide", { allowHandlers: true });
  });

  it("ignores a relative file link without a project root", async () => {
    useProject.setState({ project: null });
    useConsole.setState({ status: "idle", output: [{ text: "path.py:12\n" }] });
    render(<ConsoleView />);
    fireEvent.click(screen.getByRole("link", { name: "path.py:12" }));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(openFile).not.toHaveBeenCalled();
  });
});
