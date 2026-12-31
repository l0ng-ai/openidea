import { ChangeSet, Text } from "@codemirror/state";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Diagnostic } from "@/platform/ipc";

const save = vi.fn(async (_options?: unknown): Promise<string | null> => "/tmp/results.html");
const writeDesktopText = vi.fn(async (_path: string, _text: string) => {});
const notify = vi.fn();
vi.mock(import("@/platform/dialog"), async (importOriginal) => ({ ...(await importOriginal()), save }));
vi.mock(import("@/platform/desktopFiles"), async (importOriginal) => ({
  ...(await importOriginal()),
  writeDesktopText,
}));
vi.mock(import("@/workbench/contributions"), async (importOriginal) => ({
  ...(await importOriginal()),
  notifications: () => ({ notify }) as never,
}));

const { problemId, resetInspection, useInspection } = await import("./inspect");
const { exportInspection } = await import("./inspectionExport");
const { useInspectionOptions } = await import("./inspectionOptions");
const { InspectionHeaderActions } = await import("./InspectionView");
const { followEdits, moveResults, resultAt } = await import("@/editor/resultPositions");
const { useProject } = await import("@/platform/project");

const diag = (line: number, over: Partial<Diagnostic> = {}): Diagnostic => ({
  range: { start: { line, col: 4 }, end: { line, col: 9 } },
  severity: "error",
  message: `Problem at ${line}`,
  source: "ts",
  code: "2304",
  unnecessary: false,
  deprecated: false,
  ...over,
});

const show = (files: Array<[string, Diagnostic[]]>, over: object = {}) =>
  act(() =>
    useInspection.setState({
      scopeLabel: "Whole project",
      summary: { files: 9, problems: 3, skipped: 0, failed: 0, cancelled: false, elapsedMs: 5 },
      files: new Map(files.map(([path, diagnostics]) => [path, { path, relPath: path, diagnostics }])),
      ...over,
    }),
  );

const exported = async (format: "html" | "xml") => {
  await exportInspection(format);
  const text = writeDesktopText.mock.lastCall![1];
  const doc = new DOMParser().parseFromString(text, format === "html" ? "text/html" : "text/xml");
  expect(doc.querySelector("parsererror")).toBeNull();
  return { text, doc };
};
const texts = (parent: ParentNode, selector: string) =>
  [...parent.querySelectorAll(selector)].map((e) => e.textContent);

const initialOptions = useInspectionOptions.getState();
beforeEach(() => useProject.setState({ project: { root: "/p" } as never }));
afterEach(() => {
  act(() => {
    resetInspection();
    useInspectionOptions.setState(initialOptions, true);
  });
  useProject.setState({ project: null });
  vi.clearAllMocks();
});

describe("Export Inspection Results", () => {
  it("writes XML with the elements of IDEA's reports", async () => {
    show([["/p/src/a.ts", [diag(2, { message: 'Type "A<B>" & more' })]]]);
    const { text } = await exported("xml");
    expect(text).toBe(`<?xml version="1.0" encoding="UTF-8"?>
<!-- Whole project: 3 problems in 9 files -->
<problems>
  <problem>
    <file>file://$PROJECT_DIR$/src/a.ts</file>
    <line>3</line>
    <problem_class severity="ERROR">ts(2304)</problem_class>
    <description>Type &quot;A&lt;B&gt;&quot; &amp; more</description>
    <offset>4</offset>
    <length>5</length>
  </problem>
</problems>
`);
    expect(save).toHaveBeenCalledWith(
      expect.objectContaining({
        defaultPath: "Inspection Results.xml",
        filters: [{ name: "XML", extensions: ["xml"] }],
      }),
    );
  });

  it("tells the four severities apart in XML", async () => {
    show([["/p/a.ts", (["error", "warning", "info", "hint"] as const).map((severity, i) => diag(i, { severity }))]]);
    const { doc } = await exported("xml");
    expect([...doc.querySelectorAll("problem_class")].map((e) => e.getAttribute("severity"))).toEqual([
      "ERROR",
      "WARNING",
      "WEAK WARNING",
      "INFORMATION",
    ]);
  });

  it("gives no length to a problem over several lines, and a file outside the project its full path", async () => {
    show([["/project-two/a.ts", [diag(0, { range: { start: { line: 0, col: 8 }, end: { line: 2, col: 20 } } })]]]);
    const { doc } = await exported("xml");
    expect(texts(doc, "file")).toEqual(["file:///project-two/a.ts"]);
    expect(texts(doc, "offset")).toEqual(["8"]);
    expect(doc.querySelector("length")).toBeNull();
  });

  it("drops characters that XML can't hold and keeps line breaks and non-ASCII text", async () => {
    show([["/p/a.ts", [diag(0, { message: "bad \u0000\u001b char\nпривет 🙂 ]]>" })]]]);
    const { doc } = await exported("xml");
    expect(texts(doc, "description")).toEqual(["bad  char\nпривет 🙂 ]]>"]);
  });

  it("writes an HTML page grouped as the results, by severity only when they are", async () => {
    show([
      ["/p/src/a.ts", [diag(2), diag(0, { severity: "warning", code: "6133" })]],
      ["/p/b.ts", [diag(5, { message: "<img src=x onerror=alert(1)>" })]],
    ]);
    const { doc } = await exported("html");
    expect(texts(doc, ".summary")).toEqual(["Whole project: 3 problems in 9 files"]);
    expect(texts(doc, "summary")).toEqual([
      "ts(2304) 2 problems",
      "b.ts 1 problem",
      "src/a.ts 1 problem",
      "ts(6133) 1 problem",
      "src/a.ts 1 problem",
    ]);
    expect(texts(doc, ".at")).toEqual(["6:5", "3:5", "1:5"]);
    expect(texts(doc, "li li li:not(:has(details)) > .error, li li li > .warning")).toEqual([
      "Error",
      "Error",
      "Warning",
    ]);
    expect(texts(doc, ".message")[0]).toBe("<img src=x onerror=alert(1)>");
    expect(doc.querySelector("img")).toBeNull();

    act(() => useInspectionOptions.setState({ groupBySeverity: true }));
    const bySeverity = await exported("html");
    expect(texts(bySeverity.doc, "body > ul > li > details > summary")).toEqual([
      "Errors 2 problems",
      "Warnings 1 problem",
    ]);
  });

  it("leaves out excluded problems, and the groups that have no others", async () => {
    const [kept, dropped, alone] = [diag(1), diag(2), diag(3, { code: "7006" })];
    const id = (d: Diagnostic) => problemId({ path: "/p/a.ts", relPath: "/p/a.ts", d });
    show([["/p/a.ts", [kept, dropped, alone]]], { excluded: new Set([id(dropped), id(alone)]) });
    expect(texts((await exported("xml")).doc, "line")).toEqual(["2"]);
    const { doc } = await exported("html");
    expect(texts(doc, "summary")).toEqual(["ts(2304) 1 problem", "a.ts 1 problem"]);
  });

  it("gives a problem the line its code is on after an edit", async () => {
    const d = diag(1);
    show([["/p/a.ts", [d]]]);
    const results = [resultAt(d.range)];
    followEdits((path) => (path === "/p/a.ts" ? [results] : []));
    const before = Text.of(["one", "    two;", "three"]);
    const changes = ChangeSet.of({ from: 0, insert: "zero\n" }, before.length);
    moveResults(["/p/a.ts"], before, changes, changes.apply(before), { id: 1, version: null });
    expect(texts((await exported("xml")).doc, "line")).toEqual(["3"]);
    expect(texts((await exported("html")).doc, ".at")).toEqual(["3:5"]);
  });

  it("says that a run was stopped or failed, as the tool window does", async () => {
    const summary = { files: 5, problems: 1, skipped: 2, failed: 3, cancelled: true, elapsedMs: 5 };
    show([["/p/a.ts", [diag(0)]]], { summary, scopeLabel: "Directory 'a--b---<c>'", excluded: new Set(["gone"]) });
    const text = ": 1 problem in 5 files, 2 without a language server, 3 failed (stopped), 1 excluded";
    expect(texts((await exported("html")).doc, ".summary")).toEqual([`Directory 'a--b---<c>'${text}`]);
    expect((await exported("xml")).doc.firstChild!.textContent).toBe(` Directory 'a- -b- - -&lt;c&gt;'${text} `);

    show([["/p/a.ts", [diag(0)]]], { summary: null, error: "server exited" });
    expect(texts((await exported("html")).doc, ".summary")).toEqual(["Whole project: server exited"]);
  });

  it("writes nothing when the dialog is cancelled, and reports a failed write", async () => {
    show([["/p/a.ts", [diag(0)]]]);
    save.mockResolvedValueOnce(null);
    await exportInspection("html");
    expect(writeDesktopText).not.toHaveBeenCalled();

    writeDesktopText.mockRejectedValueOnce(new Error("disk full"));
    await exportInspection("html");
    expect(notify).toHaveBeenCalledWith(
      expect.objectContaining({ level: "error", title: "Cannot export the inspection results", body: "disk full" }),
    );
  });

  it("is off during a run, without problems and when all of them are excluded", async () => {
    render(<InspectionHeaderActions />);
    const button = screen.getByRole("button", { name: "Export Inspection Results" });
    expect(button).toBeDisabled();
    show([["/p/a.ts", []]]);
    expect(button).toBeDisabled();
    const d = diag(0);
    show([["/p/a.ts", [d]]], { running: true });
    expect(button).toBeDisabled();
    await exportInspection("xml");
    expect(save).not.toHaveBeenCalled();
    act(() => useInspection.setState({ running: false }));
    expect(button).toBeEnabled();
    act(() => useInspection.setState({ excluded: new Set([problemId({ path: "/p/a.ts", relPath: "/p/a.ts", d })]) }));
    expect(button).toBeDisabled();
  });

  it("runs from the toolbar's menu", async () => {
    const { activate } = await import("./index");
    const { setContext } = await import("@/platform/context");
    const dispose = activate();
    setContext("projectOpen", true);
    show([["/p/a.ts", [diag(0)]]]);
    render(<InspectionHeaderActions />);
    fireEvent.click(screen.getByRole("button", { name: "Export Inspection Results" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Export Inspection Results to XML…" }));
    await vi.waitFor(() => expect(writeDesktopText).toHaveBeenCalledTimes(1));
    expect(writeDesktopText.mock.calls[0]![1]).toContain("<problems>");
    dispose();
    setContext("projectOpen", false);
  });
});
