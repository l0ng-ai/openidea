import { afterEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { inForeground } from "@/editor/lsp/foreground";

const calls: string[] = [];
/** The editor at the caret (`null`: none, as for a search from outside an editor). */
let caretView: import("@codemirror/view").EditorView | null = null;
let caretPath = "/p/a.ts";
const referenceResponse = vi.fn(
  async (): Promise<{ locations: (typeof loc)[]; incomplete: null; librariesSkipped?: boolean }> => ({
    locations: [loc],
    incomplete: null,
  }),
);
const loc = { path: "/p/b.ts", range: { start: { line: 1, col: 4 }, end: { line: 1, col: 8 } } };
const lspReferences = vi.fn(async () => ({ status: "ok", data: null }));
const cancelRequest = vi.fn(async () => {});
vi.mock("@/platform/ipc", async (orig) => {
  const actual = await orig<typeof import("@/platform/ipc")>();
  return { ...actual, commands: { ...actual.commands, lspReferences, cancelRequest } };
});
vi.mock("@/workbench/contributions", async (orig) => ({
  ...(await orig<typeof import("@/workbench/contributions")>()),
  toolWindowService: () => ({ show: () => {} }),
}));
vi.mock("@/platform/keymap", async (orig) => ({
  ...(await orig<typeof import("@/platform/keymap")>()),
  shortcutLabel: (id: string) => (id === "find.showUsages" ? "⌥⌘F7" : ""),
}));
vi.mock("./ipc", async (orig) => ({
  ...(await orig<typeof import("./ipc")>()),
  caretContext: () => ({ doc: 1, path: caretPath, line: 0, col: 0, word: "used", view: caretView }),
  lspRequest: (request: () => unknown) => {
    request();
    return referenceResponse();
  },
  readLinesAt: async () => new Map([["/p/b.ts", ["", "    used();"]]]),
  readManyFileLines: async () => new Map([["/p/b.ts", ["", "    used();"]]]),
  openLocation: async (path: string, line: number) => void calls.push(`open ${path}:${line}`),
  hint: (text: string) => void calls.push(`hint ${text}`),
}));
/** The partial-results channels of the searches, newest last. */
const channels: { onmessage: (refs: unknown) => void }[] = [];
vi.mock("@tauri-apps/api/core", async (orig) => ({
  ...(await orig<object>()),
  Channel: class {
    onmessage = () => {};
    constructor() {
      channels.push(this);
    }
  },
}));
const showUsageResults = vi.fn();
vi.mock("./usages", async (orig) => ({
  ...(await orig<typeof import("./usages")>()),
  showUsageResults: (a: unknown) => showUsageResults(a),
}));

const { IpcError } = await import("@/platform/ipc");
const { UsagesPopup, filterUsages, searchableUsages, setUsagesPopupPreview, usageLocations } =
  await import("./UsagesPopup");
const { findUsages, showUsagesPopup, useUsagesPopup, dismissUsagesPopup, setUsagesPopupScope, resetUsages } =
  await import("./usages");

const usage = (path: string, line: number, text: string) => ({ path, line, col: 0, endCol: 3, text });
const groups = [
  { path: "/p/a.ts", usages: [usage("/p/a.ts", 2, "foo(order)"), usage("/p/a.ts", 5, "foo(cart)")] },
  { path: "/p/b.ts", usages: [usage("/p/b.ts", 1, "foo(order, 2)")] },
];

function open() {
  render(<UsagesPopup />);
  act(() => useUsagesPopup.setState({ open: true, anchor: { x: 0, y: 0 }, symbol: "foo", groups, note: null }));
  return screen.getByRole("dialog", { name: "Usages" }).querySelector<HTMLElement>("[tabindex='0']")!;
}

const { useUsageAccessOptions, useUsageFileSets } = await import("./UsageAccessFilter");
const { useProject } = await import("@/platform/project");
const { useProjectRoots } = await import("@/platform/projectRoots");
afterEach(() => {
  act(() => {
    useUsageFileSets.setState({}, true);
    useProject.setState({ project: null });
    useProjectRoots.setState({ root: null, detected: [], attached: [] });
    localStorage.removeItem("openidea.usages.fileSet.v1");
    dismissUsagesPopup();
    useUsageAccessOptions.setState({ read: true, write: true, imports: true });
    localStorage.removeItem("openidea.usages.accessFilter.v1");
  });
  localStorage.removeItem("openidea.usages.popupSize.v1");
});

describe("Show Usages popup", () => {
  it("filters by typing; Esc clears the filter, then closes", () => {
    const body = open();
    expect(screen.getAllByRole("option")).toHaveLength(3);
    for (const key of "cart") fireEvent.keyDown(body, { key });
    expect(screen.getAllByRole("option")).toHaveLength(1);
    expect(screen.getByText("1 of 3 found")).toBeInTheDocument();
    fireEvent.keyDown(body, { key: "Escape" });
    expect(screen.getAllByRole("option")).toHaveLength(3);
    expect(useUsagesPopup.getState().open).toBe(true);
    fireEvent.keyDown(body, { key: "Escape" });
    expect(useUsagesPopup.getState().open).toBe(false);
  });

  it("limits the list to the chosen file set without searching again", async () => {
    useProject.setState({ project: { root: "/p" } as never });
    useProjectRoots.setState({
      root: "/p",
      detected: [
        { path: "src/main/java", kind: "source", detectedFrom: null },
        { path: "src/test/java", kind: "test", detectedFrom: null },
      ],
    });
    render(<UsagesPopup />);
    const files = [
      usage("/p/src/main/java/A.java", 1, "foo()"),
      usage("/p/src/test/java/ATest.java", 2, "foo()"),
      usage("/elsewhere/Lib.java", 3, "foo()"),
    ];
    act(() =>
      useUsagesPopup.setState({
        open: true,
        anchor: { x: 0, y: 0 },
        symbol: "foo",
        groups: files.map((u) => ({ path: u.path, usages: [u] })),
        note: null,
      }),
    );
    expect(screen.getAllByRole("option")).toHaveLength(3);
    const calls = lspReferences.mock.calls.length;
    fireEvent.click(screen.getByRole("button", { name: "Scope" }));
    fireEvent.click(screen.getByRole("option", { name: "Project Test Files" }));
    expect(screen.getAllByRole("option")).toHaveLength(1);
    expect(screen.getByText("1 of 3 found")).toBeInTheDocument();
    expect(lspReferences.mock.calls.length).toBe(calls);
    expect(useUsageFileSets.getState()).toEqual({ "/p": "test" });
    fireEvent.click(screen.getByRole("button", { name: "Scope" }));
    fireEvent.click(screen.getByRole("option", { name: "Project Production Files" }));
    expect(screen.getAllByRole("option")).toHaveLength(1);
    expect(lspReferences.mock.calls.length).toBe(calls);
  });

  it("applies the speed search to the access- and file-set-filtered usages", () => {
    useProject.setState({ project: { root: "/p" } as never });
    useProjectRoots.setState({
      root: "/p",
      detected: [
        { path: "src/main/java", kind: "source", detectedFrom: null },
        { path: "src/test/java", kind: "test", detectedFrom: null },
      ],
    });
    useUsageFileSets.setState({ "/p": "test" });
    render(<UsagesPopup />);
    const testPath = "/p/src/test/java/ATest.java";
    const mainPath = "/p/src/main/java/A.java";
    act(() =>
      useUsagesPopup.setState({
        open: true,
        anchor: { x: 0, y: 0 },
        symbol: "foo",
        groups: [
          {
            path: testPath,
            usages: [
              { ...usage(testPath, 1, "foo.readOrder()"), access: "read" },
              { ...usage(testPath, 2, "foo.writeOrder()"), access: "write" },
            ],
          },
          { path: mainPath, usages: [{ ...usage(mainPath, 3, "foo.writeOrder()"), access: "write" }] },
        ],
        note: null,
      }),
    );
    // Project Test Files excludes the production usage before the speed search runs.
    expect(screen.getAllByRole("option")).toHaveLength(2);
    const body = screen.getByRole("dialog", { name: "Usages" }).querySelector<HTMLElement>("[tabindex='0']")!;
    for (const key of "WRITE") fireEvent.keyDown(body, { key });
    expect(screen.getAllByRole("option")).toHaveLength(1);
    expect(screen.getByText("1 of 3 found")).toBeInTheDocument();
    // Hiding write accesses re-runs the access filter; the active speed search still applies.
    fireEvent.click(screen.getByRole("button", { name: "Show write accesses" }));
    expect(screen.queryAllByRole("option")).toHaveLength(0);
    expect(screen.getByText("0 of 3 found")).toBeInTheDocument();
    // Clearing the speed search shows the remaining read usage of the test file.
    fireEvent.keyDown(body, { key: "Escape" });
    expect(screen.getAllByRole("option")).toHaveLength(1);
    expect(screen.getByText("1 of 3 found")).toBeInTheDocument();
    expect(useUsagesPopup.getState().open).toBe(true);
  });

  it("matches file names and line text", () => {
    const usages = groups.flatMap((g) => g.usages);
    const all = searchableUsages(usages);
    expect(filterUsages(all, "b.ts")).toHaveLength(1);
    expect(filterUsages(all, "ORDER")).toHaveLength(2);
    expect(filterUsages(all, "")).toEqual(usages);
  });

  it("does not re-run the access filter when the speed search changes", () => {
    let accessReads = 0;
    const read = { ...usage("/p/a.ts", 1, "foo.read()"), access: "read" as const };
    const write = { ...usage("/p/a.ts", 2, "foo.write()"), access: "write" as const };
    Object.defineProperty(write, "access", {
      get() {
        accessReads += 1;
        return "write";
      },
    });
    render(<UsagesPopup />);
    act(() =>
      useUsagesPopup.setState({
        open: true,
        anchor: { x: 0, y: 0 },
        symbol: "foo",
        groups: [{ path: "/p/a.ts", usages: [read, write] }],
        note: null,
      }),
    );
    expect(screen.getAllByRole("option")).toHaveLength(2);
    const body = screen.getByRole("dialog", { name: "Usages" }).querySelector<HTMLElement>("[tabindex='0']")!;
    accessReads = 0;
    for (const key of "write") fireEvent.keyDown(body, { key });
    expect(screen.getAllByRole("option")).toHaveLength(1);
    // The access filter is the only thing that reads `write.access`; typing must not run it again.
    expect(accessReads).toBe(0);
  });

  it("Open in Find Window moves the found usages instead of searching again", () => {
    open();
    fireEvent.click(screen.getByRole("button", { name: "Open in Find Tool Window" }));
    expect(useUsagesPopup.getState().open).toBe(false);
    expect(showUsageResults).toHaveBeenCalledWith({
      symbol: "foo",
      note: null,
      classified: expect.arrayContaining([expect.objectContaining({ kind: "unknown" })]),
      locations: [
        { path: "/p/a.ts", range: { start: { line: 2, col: 0 }, end: { line: 2, col: 3 } } },
        { path: "/p/a.ts", range: { start: { line: 5, col: 0 }, end: { line: 5, col: 3 } } },
        { path: "/p/b.ts", range: { start: { line: 1, col: 0 }, end: { line: 1, col: 3 } } },
      ],
    });
  });

  it("Open in Find Window hands over the usages of the chosen file set", () => {
    useProject.setState({ project: { root: "/p" } as never });
    useUsageFileSets.setState({ "/p": "test" });
    useProjectRoots.setState({ root: "/p", detected: [{ path: "a.ts", kind: "test", detectedFrom: null }] });
    open();
    showUsageResults.mockClear();
    fireEvent.click(screen.getByRole("button", { name: "Open in Find Tool Window" }));
    const sent = showUsageResults.mock.calls[0]![0] as { locations: { path: string }[]; classified: unknown[] };
    expect(sent.locations.map((l) => l.path)).toEqual(["/p/a.ts", "/p/a.ts"]);
    expect(sent.classified).toHaveLength(2);
  });

  it("recalculates size from results instead of locking future popups to saved width", () => {
    localStorage.setItem("openidea.usages.popupSize.v1", JSON.stringify({ w: 900, h: 720 }));
    try {
      open();
      expect(screen.getByRole("separator", { name: "Resize" })).toBeInTheDocument();
      const popup = screen.getByRole("dialog", { name: "Usages" });
      expect(popup).not.toHaveAttribute("data-resized");
      const width = parseFloat(popup.style.getPropertyValue("--usages-width"));
      expect(width).toBeGreaterThanOrEqual(360);
      expect(width).toBeLessThan(900);
      expect(popup.style.getPropertyValue("--usages-popup-height")).toBe("160px");
    } finally {
      localStorage.removeItem("openidea.usages.popupSize.v1");
    }
  });

  it("does not clip the code column to a previously saved narrow width", () => {
    localStorage.setItem("openidea.usages.popupSize.v1", JSON.stringify({ w: 360, h: 160 }));
    try {
      render(<UsagesPopup />);
      const path = "/p/TransportPlanConfigurationService.ts";
      act(() =>
        useUsagesPopup.setState({
          open: true,
          anchor: { x: 0, y: 0 },
          symbol: "run",
          groups: [
            {
              path,
              usages: [
                usage(path, 1, "run(configuration, currentUser, transportPlan, approvalStatus, tenantContext);"),
              ],
            },
          ],
          note: null,
        }),
      );
      const popup = screen.getByRole("dialog", { name: "Usages" });
      // AbstractPopup restores the old size on show, then setPopupSize replaces
      // it with the natural width: the last (code) column keeps its measurement.
      const content = popup.querySelector<HTMLElement>("[data-testid='usages-popup']")!;
      expect(parseFloat(content.style.getPropertyValue("--usages-code-width"))).toBeGreaterThan(360);
      expect(parseFloat(popup.style.getPropertyValue("--usages-width"))).toBeGreaterThan(360);
    } finally {
      localStorage.removeItem("openidea.usages.popupSize.v1");
    }
  });

  it("keeps width and columns fixed while growing height downward during streaming", () => {
    render(<UsagesPopup />);
    // Opening empty while loading does not lock yet (all-at-once searches stay smart-sized).
    act(() =>
      useUsagesPopup.setState({
        open: true,
        anchor: { x: 0, y: 0 },
        symbol: "LocalPlayer",
        loading: true,
        groups: [],
        note: null,
      }),
    );
    const popup = screen.getByRole("dialog", { name: "Usages" });
    const content = popup.querySelector<HTMLElement>("[data-testid='usages-popup']")!;
    expect(popup.style.getPropertyValue("--usages-width")).toBe("360px");
    expect(popup.style.getPropertyValue("--usages-popup-height")).toBe("160px");

    // First partial batch arrives while still loading: width and columns lock; height fits the batch.
    act(() =>
      useUsagesPopup.setState({
        groups: [{ path: "/p/A.cs", usages: [usage("/p/A.cs", 10, "foo(LocalPlayer)")] }],
        loading: true,
      }),
    );
    const lockedW = popup.style.getPropertyValue("--usages-width");
    const batch1H = parseFloat(popup.style.getPropertyValue("--usages-popup-height"));
    const lockedFileW = content.style.getPropertyValue("--usages-file-width");
    const lockedLineW = content.style.getPropertyValue("--usages-line-width");
    expect(parseFloat(lockedW)).toBeGreaterThanOrEqual(360);
    expect(batch1H).toBe(160);
    expect(content.style.getPropertyValue("--usages-code-width")).toBe("");

    // Large batch with long filenames and long code lines arrives: width/columns stay fixed, height grows.
    const many = Array.from({ length: 40 }, (_, i) => ({
      path: `/p/VeryLongGeneratedSystemFileNameNumber${i}.cs`,
      usages: [
        usage(
          `/p/VeryLongGeneratedSystemFileNameNumber${i}.cs`,
          i + 1,
          `var filter${i} = World.Filter.With<Player>().With<LocalPlayer>().With<AccessLevelChanged>().Build();`,
        ),
      ],
    }));
    act(() => useUsagesPopup.setState({ groups: many, loading: true }));
    expect(popup.style.getPropertyValue("--usages-width")).toBe(lockedW);
    expect(content.style.getPropertyValue("--usages-file-width")).toBe(lockedFileW);
    expect(content.style.getPropertyValue("--usages-line-width")).toBe(lockedLineW);
    expect(content.style.getPropertyValue("--usages-code-width")).toBe("");
    const grownH = parseFloat(popup.style.getPropertyValue("--usages-popup-height"));
    expect(grownH).toBeGreaterThan(batch1H);

    // Search completes: size stays as-is (no refit) and never shrinks when fewer rows match.
    act(() => useUsagesPopup.setState({ loading: false }));
    expect(popup.style.getPropertyValue("--usages-width")).toBe(lockedW);
    expect(parseFloat(popup.style.getPropertyValue("--usages-popup-height"))).toBe(grownH);
    expect(content.style.getPropertyValue("--usages-file-width")).toBe(lockedFileW);
    expect(content.style.getPropertyValue("--usages-code-width")).toBe("");

    // Closing without manually resizing never writes the automatic size to localStorage.
    act(() => dismissUsagesPopup());
    expect(localStorage.getItem("openidea.usages.popupSize.v1")).toBeNull();
  });

  it("keeps smart sizing for a search that opens loading and answers all at once", () => {
    render(<UsagesPopup />);
    act(() =>
      useUsagesPopup.setState({
        open: true,
        anchor: { x: 0, y: 0 },
        symbol: "foo",
        loading: true,
        groups: [],
        note: null,
      }),
    );
    const popup = screen.getByRole("dialog", { name: "Usages" });
    act(() =>
      useUsagesPopup.setState({
        loading: false,
        groups: [{ path: "/p/A.ts", usages: [usage("/p/A.ts", 1, "foo()"), usage("/p/A.ts", 2, "foo()")] }],
      }),
    );
    const width = parseFloat(popup.style.getPropertyValue("--usages-width"));
    expect(width).toBeGreaterThanOrEqual(360);
    expect(width).toBeLessThan(600);
    expect(popup.style.getPropertyValue("--usages-popup-height")).toBe("160px");
    act(() => dismissUsagesPopup());
    expect(localStorage.getItem("openidea.usages.popupSize.v1")).toBeNull();
  });

  it("respects a saved size during streaming and keeps columns calm across scope switches", () => {
    localStorage.setItem("openidea.usages.popupSize.v1", JSON.stringify({ w: 500, h: 240 }));
    const { unmount } = render(<UsagesPopup />);
    act(() =>
      useUsagesPopup.setState({
        open: true,
        anchor: { x: 0, y: 0 },
        symbol: "LocalPlayer",
        loading: true,
        groups: [{ path: "/p/A.cs", usages: [usage("/p/A.cs", 1, "LocalPlayer")] }],
        note: null,
      }),
    );
    const popup = screen.getByRole("dialog", { name: "Usages" });
    expect(popup.style.getPropertyValue("--usages-width")).toBe("500px");
    expect(popup.style.getPropertyValue("--usages-popup-height")).toBe("240px");
    unmount();
    act(() => dismissUsagesPopup());
    // Saved size is preserved and not overwritten by automatic layout.
    expect(JSON.parse(localStorage.getItem("openidea.usages.popupSize.v1")!)).toEqual({ w: 500, h: 240 });
    localStorage.removeItem("openidea.usages.popupSize.v1");

    // Non-streaming popup whose scope switches keeps current columns while waiting, then locks on new partial batch.
    render(<UsagesPopup />);
    act(() =>
      useUsagesPopup.setState({
        open: true,
        anchor: { x: 0, y: 0 },
        symbol: "foo",
        loading: false,
        groups,
        note: null,
      }),
    );
    const reopenedPopup = screen.getByRole("dialog", { name: "Usages" });
    const reopenedContent = reopenedPopup.querySelector<HTMLElement>("[data-testid='usages-popup']")!;
    const widthBeforeScopeSwitch = reopenedPopup.style.getPropertyValue("--usages-width");
    const heightBeforeScopeSwitch = parseFloat(reopenedPopup.style.getPropertyValue("--usages-popup-height"));
    const fileWBeforeScopeSwitch = reopenedContent.style.getPropertyValue("--usages-file-width");
    const lineWBeforeScopeSwitch = reopenedContent.style.getPropertyValue("--usages-line-width");

    // Switching scope sets loading: true while keeping previous groups — columns must not jump yet.
    act(() => useUsagesPopup.setState({ loading: true, scope: "libraries" }));
    expect(reopenedPopup.style.getPropertyValue("--usages-width")).toBe(widthBeforeScopeSwitch);
    expect(reopenedContent.style.getPropertyValue("--usages-file-width")).toBe(fileWBeforeScopeSwitch);
    expect(reopenedContent.style.getPropertyValue("--usages-line-width")).toBe(lineWBeforeScopeSwitch);

    // First real partial batch for the new scope arrives: width stays stable and height grows downward.
    act(() =>
      useUsagesPopup.setState({
        loading: true,
        groups: Array.from({ length: 30 }, (_, i) => ({
          path: `/p/ScopeExpandedFileName${i}.cs`,
          usages: [usage(`/p/ScopeExpandedFileName${i}.cs`, i + 1, "veryLongScopeExpandedUsageCall(foo, bar, baz);")],
        })),
      }),
    );
    expect(reopenedPopup.style.getPropertyValue("--usages-width")).toBe(widthBeforeScopeSwitch);
    expect(parseFloat(reopenedPopup.style.getPropertyValue("--usages-popup-height"))).toBeGreaterThanOrEqual(
      heightBeforeScopeSwitch,
    );
  });

  it("keeps column widths intact when manually resizing a popup", () => {
    render(<UsagesPopup />);
    // Start in non-streaming mode so the test specifically proves manuallyResized protects column CSS vars.
    act(() =>
      useUsagesPopup.setState({
        open: true,
        anchor: { x: 0, y: 0 },
        symbol: "LocalPlayer",
        loading: false,
        groups: [{ path: "/p/A.cs", usages: [usage("/p/A.cs", 1, "LocalPlayer")] }],
        note: null,
      }),
    );
    const popup = screen.getByRole("dialog", { name: "Usages" });
    const content = popup.querySelector<HTMLElement>("[data-testid='usages-popup']")!;
    const fileWBefore = content.style.getPropertyValue("--usages-file-width");
    const lineWBefore = content.style.getPropertyValue("--usages-line-width");
    const codeWBefore = content.style.getPropertyValue("--usages-code-width");

    // Popup triggers onResizeStart on the first pointermove with buttons=1.
    const handle = screen.getByRole("separator", { name: "Resize" });
    fireEvent.pointerDown(handle, { clientX: 600, clientY: 300, pointerId: 1 });
    fireEvent.pointerMove(window, { clientX: 660, clientY: 340, buttons: 1, pointerId: 1 });
    expect(popup).toHaveAttribute("data-resized");

    act(() =>
      useUsagesPopup.setState({
        groups: [
          { path: "/p/A.cs", usages: [usage("/p/A.cs", 1, "LocalPlayer")] },
          {
            path: "/p/MuchLongerFileNameAfterResizeStart.cs",
            usages: [
              usage(
                "/p/MuchLongerFileNameAfterResizeStart.cs",
                12345,
                "veryLongLineAfterManualResizeStarted(LocalPlayer, a, b, c, d, e);",
              ),
            ],
          },
        ],
        loading: true,
      }),
    );
    expect(content.style.getPropertyValue("--usages-file-width")).toBe(fileWBefore);
    expect(content.style.getPropertyValue("--usages-line-width")).toBe(lineWBefore);
    expect(content.style.getPropertyValue("--usages-code-width")).toBe(codeWBefore);
    fireEvent.pointerUp(window, { pointerId: 1 });
  });

  it("recovers streaming file column width when a narrow viewport is enlarged", () => {
    const originalInnerWidth = window.innerWidth;
    Object.defineProperty(window, "innerWidth", { configurable: true, value: 480 });
    localStorage.setItem("openidea.usages.popupSize.v1", JSON.stringify({ w: 900, h: 400 }));
    try {
      render(<UsagesPopup />);
      act(() =>
        useUsagesPopup.setState({
          open: true,
          anchor: { x: 0, y: 0 },
          symbol: "LocalPlayer",
          loading: true,
          groups: [{ path: "/p/A.cs", usages: [usage("/p/A.cs", 1, "LocalPlayer")] }],
          note: null,
        }),
      );
      const popup = screen.getByRole("dialog", { name: "Usages" });
      const content = popup.querySelector<HTMLElement>("[data-testid='usages-popup']")!;
      expect(popup.style.getPropertyValue("--usages-width")).toBe("468px");
      expect(parseFloat(content.style.getPropertyValue("--usages-file-width"))).toBeLessThanOrEqual(211);

      // Enlarging the window recovers both the saved popup width (900) and its target file column width (252).
      Object.defineProperty(window, "innerWidth", { configurable: true, value: 1600 });
      act(() => {
        window.dispatchEvent(new Event("resize"));
      });
      expect(popup.style.getPropertyValue("--usages-width")).toBe("900px");
      expect(parseFloat(content.style.getPropertyValue("--usages-file-width"))).toBe(252);
    } finally {
      Object.defineProperty(window, "innerWidth", { configurable: true, value: originalInnerWidth });
    }
  });

  it("restores focus to the previous element after toggling preview and closing", () => {
    const opener = document.createElement("button");
    document.body.appendChild(opener);
    opener.focus();
    try {
      open();
      fireEvent.click(screen.getByRole("button", { name: "Show Preview" }));
      expect(screen.getByRole("region", { name: "Preview" })).toBeInTheDocument();
      fireEvent.keyDown(document.activeElement!, { key: "Escape" });
      expect(useUsagesPopup.getState().open).toBe(false);
      expect(document.activeElement).toBe(opener);
    } finally {
      act(() => setUsagesPopupPreview(false));
      localStorage.removeItem("openidea.usages.popupPreview.v1");
      opener.remove();
    }
  });

  it("the preview pane toggles", () => {
    open();
    expect(screen.queryByRole("region", { name: "Preview" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Show Preview" }));
    expect(screen.getByRole("region", { name: "Preview" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Show Preview" }));
  });

  it("with the preview shown, a click selects and only a double click opens (#10824)", () => {
    calls.length = 0;
    open();
    act(() => setUsagesPopupPreview(true));
    const rows = () => screen.getAllByRole("option");
    // On its way to the preview the pointer crosses other rows: they stay unselected.
    fireEvent.pointerMove(rows()[2]!);
    expect(rows()[0]).toHaveAttribute("aria-selected", "true");
    fireEvent.mouseDown(rows()[1]!, { button: 0 });
    fireEvent.click(rows()[1]!, { detail: 1 });
    expect(rows()[1]).toHaveAttribute("aria-selected", "true");
    expect(useUsagesPopup.getState().open).toBe(true);
    fireEvent.click(rows()[1]!, { detail: 2 });
    expect(calls).toEqual(["open /p/a.ts:5"]);
    act(() => setUsagesPopupPreview(false));
  });

  it("without the preview, the hovered row is selected and a click opens it", () => {
    calls.length = 0;
    open();
    act(() => setUsagesPopupPreview(false));
    fireEvent.pointerMove(screen.getAllByRole("option")[2]!);
    expect(screen.getAllByRole("option")[2]).toHaveAttribute("aria-selected", "true");
    fireEvent.click(screen.getAllByRole("option")[2]!, { detail: 1 });
    expect(calls).toEqual(["open /p/b.ts:1"]);
  });

  it("a single usage is opened with a hint in its editor", async () => {
    calls.length = 0;
    await showUsagesPopup();
    expect(calls).toEqual(["open /p/b.ts:1", "hint Only one usage in Project Files"]);
    expect(useUsagesPopup.getState().open).toBe(false);
  });
});

describe("semantic usage categories", () => {
  it("separates calls on the same line and preserves categories when opening the Find window", () => {
    open();
    const text = "b.setName(b.getName())";
    act(() =>
      useUsagesPopup.setState({
        groups: [
          {
            path: "/p/Bean.java",
            usages: [
              { path: "/p/Bean.java", line: 2, col: 2, endCol: 9, text, kind: "setter", access: "write" },
              { path: "/p/Bean.java", line: 2, col: 12, endCol: 19, text, kind: "getter", access: "read" },
              { path: "/p/Bean.java", line: 3, col: 0, endCol: 4, text: "name", kind: "field", access: "readWrite" },
              { path: "/p/Bean.java", line: 4, col: 0, endCol: 4, text: "other" },
            ],
          },
        ],
      }),
    );
    expect(screen.queryByRole("combobox")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Show write accesses" }));
    expect(screen.getByText("3 of 4 found")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Show read accesses" }));
    expect(screen.getByRole("button", { name: "Show write accesses" })).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByText("3 of 4 found")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Open in Find Tool Window" }));
    expect(showUsageResults).toHaveBeenLastCalledWith(
      expect.objectContaining({
        classified: expect.arrayContaining([
          expect.objectContaining({ kind: "getter", access: "read" }),
          expect.objectContaining({ kind: "setter", access: "write" }),
          expect.objectContaining({ kind: "field", access: "readWrite" }),
          expect.objectContaining({ kind: "unknown" }),
        ]),
      }),
    );
  });
});

it("keeps unknown results visible after classified results are replaced", () => {
  open();
  act(() =>
    useUsagesPopup.setState({
      groups: [
        { path: "/Bean.java", usages: [{ ...usage("/Bean.java", 1, "getName()"), kind: "getter", access: "read" }] },
      ],
    }),
  );
  fireEvent.click(screen.getByRole("button", { name: "Show write accesses" }));
  act(() => useUsagesPopup.setState({ groups }));
  expect(screen.queryByRole("toolbar", { name: "Usage access filters" })).toBeNull();
  expect(screen.getAllByRole("option")).toHaveLength(3);
});

it("filters import statements of a target without read/write classification", () => {
  open();
  act(() =>
    useUsagesPopup.setState({
      groups: [
        {
          path: "/p/Service.java",
          usages: [
            usage("/p/Service.java", 0, "import com.baomidou.mybatisplus.core.mapper.BaseMapper;"),
            usage("/p/Service.java", 5, "public interface Service extends BaseMapper<Entity> {}"),
          ],
        },
      ],
    }),
  );
  expect(screen.queryByRole("button", { name: "Show read accesses" })).toBeNull();
  expect(screen.getAllByRole("option")).toHaveLength(2);
  fireEvent.click(screen.getByRole("button", { name: "Show import statements" }));
  expect(screen.getByRole("button", { name: "Show import statements" })).toHaveAttribute("aria-pressed", "false");
  expect(screen.getByText("1 of 2 found")).toBeInTheDocument();
  expect(screen.getAllByRole("option")).toHaveLength(1);
  fireEvent.click(screen.getByRole("button", { name: "Show import statements" }));
  expect(screen.getAllByRole("option")).toHaveLength(2);
});

it("preserves an exact multiline semantic range when transferring to Find", () => {
  const sourceLocation = { path: "/Bean.java", range: { start: { line: 1, col: 0 }, end: { line: 2, col: 10 } } };
  expect(
    usageLocations([{ path: "/Bean.java", usages: [{ ...usage("/Bean.java", 1, "b.value()"), sourceLocation }] }]),
  ).toEqual([sourceLocation]);
});

it.each([
  ["Find Usages", findUsages],
  ["Show Usages", showUsagesPopup],
])("%s holds foreground priority until the search settles", async (_, run) => {
  let finish!: () => void;
  referenceResponse.mockReturnValueOnce(
    new Promise((resolve) => {
      finish = () => resolve({ locations: [loc], incomplete: null });
    }),
  );
  const started = lspReferences.mock.calls.length;
  const pending = run();
  try {
    await vi.waitFor(() => expect(lspReferences).toHaveBeenCalledTimes(started + 1));
    expect(inForeground()).toBe(true);
  } finally {
    finish();
    await pending;
    resetUsages();
  }
  expect(inForeground()).toBe(false);
});

it("stops loading when the current Show Usages request is cancelled", async () => {
  let cancel!: (error: unknown) => void;
  referenceResponse.mockReturnValueOnce(
    new Promise((_, reject) => {
      cancel = reject;
    }),
  );
  const pending = showUsagesPopup();
  try {
    await vi.waitFor(() => expect(useUsagesPopup.getState()).toMatchObject({ open: true, loading: true }));
  } finally {
    cancel(new IpcError({ kind: "cancelled", message: "cancelled", data: null }));
    await pending;
  }
  expect(useUsagesPopup.getState()).toMatchObject({ open: false, loading: false });
});

it("does not reopen after dismissal or let a superseded response replace a newer popup", async () => {
  const result = {
    locations: [loc, { ...loc, range: { start: { line: 2, col: 0 }, end: { line: 2, col: 4 } } }],
    incomplete: null,
  };
  let oldResolve!: (value: typeof result) => void;
  referenceResponse.mockReturnValueOnce(
    new Promise((resolve) => {
      oldResolve = resolve;
    }),
  );
  const old = showUsagesPopup();
  const fresh = showUsagesPopup({ doc: 1, path: "/p/a.ts", line: 1, col: 0, word: "other", view: null });
  await fresh;
  dismissUsagesPopup();
  oldResolve(result);
  await old;
  expect(useUsagesPopup.getState().open).toBe(false);
});

it("keeps the same in-flight search when Show Usages is invoked again at the same caret", async () => {
  const locations = [loc, { ...loc, path: "/p/other.ts" }];
  let answer!: () => void;
  referenceResponse.mockReturnValueOnce(
    new Promise((resolve) => {
      answer = () => resolve({ locations, incomplete: null });
    }),
  );
  const sent = lspReferences.mock.calls.length;
  const cancelled = cancelRequest.mock.calls.length;
  const first = showUsagesPopup();
  const repeated = showUsagesPopup();
  answer();
  await Promise.all([first, repeated]);
  expect(lspReferences).toHaveBeenCalledTimes(sent + 1);
  expect(cancelRequest).toHaveBeenCalledTimes(cancelled);
  expect(useUsagesPopup.getState()).toMatchObject({ open: true, loading: false });
  expect(useUsagesPopup.getState().groups).toHaveLength(2);
});

it("keeps filter controls available when all classified rows are hidden", () => {
  open();
  act(() =>
    useUsagesPopup.setState({
      groups: [
        {
          path: "/Bean.java",
          usages: [
            { ...usage("/Bean.java", 1, "b.count"), access: "read" },
            { ...usage("/Bean.java", 2, "b.count"), access: "read" },
          ],
        },
      ],
    }),
  );
  fireEvent.click(screen.getByRole("button", { name: "Show read accesses" }));
  expect(screen.getByText("No usages match the filters")).toBeInTheDocument();
  expect(screen.queryAllByRole("option")).toHaveLength(0);
  fireEvent.click(screen.getByRole("button", { name: "Show read accesses" }));
  expect(screen.getAllByRole("option")).toHaveLength(2);
});

it("opens with the usages found first and fills in the rest", async () => {
  render(<UsagesPopup />);
  const at = (line: number) => ({ ...loc, range: { start: { line, col: 4 }, end: { line, col: 8 } } });
  let resolve!: (value: { locations: (typeof loc)[]; incomplete: null }) => void;
  referenceResponse.mockReturnValueOnce(
    new Promise((r) => {
      resolve = r;
    }),
  );
  const before = calls.length;
  const requested = lspReferences.mock.calls.length;
  const pending = showUsagesPopup();
  await act(async () => {
    await vi.waitFor(() => expect(lspReferences).toHaveBeenCalledTimes(requested + 1));
    channels.at(-1)!.onmessage({ locations: [at(1)], incomplete: null });
  });
  // Not before the rest had a moment to arrive.
  expect(useUsagesPopup.getState().open).toBe(false);
  await act(() => new Promise((r) => setTimeout(r, 350)));
  expect(useUsagesPopup.getState()).toMatchObject({ open: true, loading: true });
  expect(screen.getByRole("status", { name: "Searching for more usages" })).toBeInTheDocument();
  expect(screen.getAllByRole("option")).toHaveLength(1);
  await act(async () => channels.at(-1)!.onmessage({ locations: [at(1), at(2)], incomplete: null }));
  expect(screen.getAllByRole("option")).toHaveLength(2);
  await act(async () => {
    resolve({ locations: [at(1), at(2), at(3)], incomplete: null });
    await pending;
  });
  expect(useUsagesPopup.getState()).toMatchObject({ open: true, loading: false });
  expect(screen.queryByRole("status", { name: "Searching for more usages" })).toBeNull();
  expect(screen.getAllByRole("option")).toHaveLength(3);
  expect(calls.slice(before)).toEqual([]);
  act(() => dismissUsagesPopup());
});

it("says at the caret that it is searching until the popup shows", async () => {
  const { EditorState } = await import("@codemirror/state");
  const { EditorView } = await import("@codemirror/view");
  const { PENDING_HINT_DELAY_MS } = await import("@/editor/lsp/hint");
  render(<UsagesPopup />);
  caretView = new EditorView({ state: EditorState.create({ doc: "used();" }), parent: document.body });
  const hint = () => document.querySelector(".cm-lsp-hint")?.textContent ?? null;
  const at = (line: number) => ({ ...loc, range: { start: { line, col: 4 }, end: { line, col: 8 } } });
  let resolve!: (value: { locations: (typeof loc)[]; incomplete: null }) => void;
  referenceResponse.mockReturnValueOnce(
    new Promise((r) => {
      resolve = r;
    }),
  );
  try {
    const pending = showUsagesPopup();
    expect(hint()).toBeNull();
    await act(() => new Promise((r) => setTimeout(r, PENDING_HINT_DELAY_MS + 10)));
    expect(hint()).toBe("Searching for usages…");
    await act(async () => {
      resolve({ locations: [at(1), at(2)], incomplete: null });
      await pending;
    });
    expect(useUsagesPopup.getState().open).toBe(true);
    expect(hint()).toBeNull();
  } finally {
    caretView.destroy();
    caretView = null;
    act(() => dismissUsagesPopup());
  }
});

it("jumps to a single usage when all arrive quickly, and otherwise stays open", async () => {
  render(<UsagesPopup />);
  let resolve!: (value: { locations: (typeof loc)[]; incomplete: null }) => void;
  const respond = () =>
    referenceResponse.mockReturnValueOnce(
      new Promise((r) => {
        resolve = r;
      }),
    );
  respond();
  let before = calls.length;
  let requested = lspReferences.mock.calls.length;
  let pending = showUsagesPopup();
  await act(async () => {
    await vi.waitFor(() => expect(lspReferences).toHaveBeenCalledTimes(requested + 1));
    channels.at(-1)!.onmessage({ locations: [loc], incomplete: null });
  });
  await act(async () => {
    resolve({ locations: [loc], incomplete: null });
    await pending;
  });
  expect(useUsagesPopup.getState().open).toBe(false);
  expect(calls.slice(before)).toEqual(["open /p/b.ts:1", "hint Only one usage in Project Files"]);
  respond();
  before = calls.length;
  requested = lspReferences.mock.calls.length;
  pending = showUsagesPopup();
  await act(async () => {
    await vi.waitFor(() => expect(lspReferences).toHaveBeenCalledTimes(requested + 1));
    channels.at(-1)!.onmessage({ locations: [loc], incomplete: null });
  });
  await act(() => new Promise((r) => setTimeout(r, 350)));
  await act(async () => {
    resolve({ locations: [loc], incomplete: null });
    await pending;
  });
  expect(useUsagesPopup.getState()).toMatchObject({ open: true, loading: false });
  expect(screen.getAllByRole("option")).toHaveLength(1);
  expect(calls.slice(before)).toEqual([]);
  act(() => dismissUsagesPopup());
});

it("opens while a slow search has found nothing yet, and closes when it ends with none or one", async () => {
  render(<UsagesPopup />);
  const at = (line: number) => ({ ...loc, range: { start: { line, col: 4 }, end: { line, col: 8 } } });
  let resolve!: (value: { locations: (typeof loc)[]; incomplete: null }) => void;
  const slow = async (locations: (typeof loc)[]) => {
    referenceResponse.mockReturnValueOnce(new Promise((r) => (resolve = r)));
    const pending = showUsagesPopup();
    await act(() => new Promise((r) => setTimeout(r, 350)));
    expect(useUsagesPopup.getState()).toMatchObject({ open: true, loading: true, groups: [] });
    expect(screen.getByText("Searching for usages…")).toBeInTheDocument();
    expect(screen.queryByText("0 found")).not.toBeInTheDocument();
    await act(async () => {
      resolve({ locations, incomplete: null });
      await pending;
    });
  };
  let before = calls.length;
  await slow([at(1), at(2)]);
  expect(useUsagesPopup.getState()).toMatchObject({ open: true, loading: false });
  expect(screen.getAllByRole("option")).toHaveLength(2);
  expect(calls.slice(before)).toEqual([]);
  act(() => dismissUsagesPopup());

  before = calls.length;
  await slow([loc]);
  expect(useUsagesPopup.getState().open).toBe(false);
  expect(calls.slice(before)).toEqual(["open /p/b.ts:1", "hint Only one usage in Project Files"]);

  before = calls.length;
  await slow([]);
  expect(useUsagesPopup.getState().open).toBe(false);
  expect(calls.slice(before)).toEqual(["hint No usages of 'used' found"]);
});

it("shows the count once a search in the open popup ends with none", async () => {
  render(<UsagesPopup />);
  const at = (line: number) => ({ ...loc, range: { start: { line, col: 4 }, end: { line, col: 8 } } });
  referenceResponse.mockResolvedValueOnce({ locations: [], incomplete: null, librariesSkipped: true });
  await showUsagesPopup();
  referenceResponse.mockResolvedValueOnce({ locations: [at(1), at(2)], incomplete: null });
  await act(() => showUsagesPopup());
  expect(useUsagesPopup.getState()).toMatchObject({ open: true, scope: "libraries" });
  expect(screen.getByText("2 found")).toBeInTheDocument();
  referenceResponse.mockResolvedValueOnce({ locations: [], incomplete: null, librariesSkipped: true });
  await act(async () => setUsagesPopupScope("project"));
  await vi.waitFor(() => expect(useUsagesPopup.getState()).toMatchObject({ loading: false, scope: "project" }));
  expect(useUsagesPopup.getState().open).toBe(true);
  expect(screen.getByText("0 found")).toBeInTheDocument();
  expect(screen.getByText("No usages found")).toBeInTheDocument();
  expect(screen.queryByText("No usages match the filters")).toBeNull();
  act(() => dismissUsagesPopup());
});

it("keeps the chosen scope while the scope chooser's search takes a while", async () => {
  render(<UsagesPopup />);
  const at = (line: number) => ({ ...loc, range: { start: { line, col: 4 }, end: { line, col: 8 } } });
  referenceResponse.mockResolvedValueOnce({ locations: [], incomplete: null, librariesSkipped: true });
  await showUsagesPopup();
  referenceResponse.mockResolvedValueOnce({ locations: [at(1), at(2)], incomplete: null });
  await act(() => showUsagesPopup());
  expect(useUsagesPopup.getState()).toMatchObject({ open: true, scope: "libraries" });
  let finish!: (value: { locations: (typeof loc)[]; incomplete: null; librariesSkipped: boolean }) => void;
  referenceResponse.mockReturnValueOnce(new Promise((r) => (finish = r)));
  await act(async () => setUsagesPopupScope("project"));
  // Past the early-open delay, the chooser still names the scope being searched.
  await act(() => new Promise((r) => setTimeout(r, 350)));
  expect(useUsagesPopup.getState()).toMatchObject({ loading: true, scope: "project" });
  expect(screen.getByRole("button", { name: "Scope" })).toHaveTextContent("Project Files");
  await act(async () => finish({ locations: [at(1)], incomplete: null, librariesSkipped: true }));
  await vi.waitFor(() => expect(useUsagesPopup.getState()).toMatchObject({ loading: false, scope: "project" }));
  act(() => dismissUsagesPopup());
});

it("widens when invoked again while the scope chooser's Project Files search takes a while", async () => {
  render(<UsagesPopup />);
  const at = (line: number) => ({ ...loc, range: { start: { line, col: 4 }, end: { line, col: 8 } } });
  const libraries = () => (lspReferences.mock.lastCall as unknown[])[5];
  referenceResponse.mockResolvedValueOnce({ locations: [], incomplete: null, librariesSkipped: true });
  await showUsagesPopup();
  referenceResponse.mockResolvedValueOnce({ locations: [at(1), at(2)], incomplete: null });
  await act(() => showUsagesPopup());
  referenceResponse.mockReturnValueOnce(new Promise(() => {}));
  await act(async () => setUsagesPopupScope("project"));
  await act(() => new Promise((r) => setTimeout(r, 350)));
  expect(libraries()).toBe(false);
  referenceResponse.mockResolvedValueOnce({ locations: [at(1), at(2), at(3)], incomplete: null });
  await act(() => showUsagesPopup());
  expect(libraries()).toBe(true);
  expect(useUsagesPopup.getState()).toMatchObject({ loading: false, scope: "libraries" });
  act(() => dismissUsagesPopup());
});

it("offers no libraries option while a search that can't be widened takes a while", async () => {
  render(<UsagesPopup />);
  const at = (line: number) => ({ ...loc, range: { start: { line, col: 4 }, end: { line, col: 8 } } });
  referenceResponse.mockResolvedValueOnce({ locations: [at(1), at(2)], incomplete: null });
  await act(() => showUsagesPopup());
  expect(useUsagesPopup.getState()).toMatchObject({ open: true, scope: null });
  // Invoked again: the chooser shows while it searches, and picks Project and Libraries.
  referenceResponse.mockReturnValueOnce(new Promise(() => {}));
  await act(() => void showUsagesPopup());
  let finish!: (value: { locations: (typeof loc)[]; incomplete: null }) => void;
  referenceResponse.mockReturnValueOnce(new Promise((r) => (finish = r)));
  await act(async () => setUsagesPopupScope("libraries"));
  await act(() => new Promise((r) => setTimeout(r, 350)));
  expect(useUsagesPopup.getState()).toMatchObject({ loading: true, scope: null });
  fireEvent.click(screen.getByRole("button", { name: "Scope" }));
  expect(screen.queryByRole("option", { name: "Project and Libraries" })).toBeNull();
  await act(async () => finish({ locations: [at(1), at(2)], incomplete: null }));
  act(() => dismissUsagesPopup());
});

it("shows a library class's usages in Project and Libraries, and can leave the libraries while they are searched", async () => {
  render(<UsagesPopup />);
  const { markLibraryFile } = await import("@/editor/api");
  const at = (line: number) => ({ ...loc, range: { start: { line, col: 4 }, end: { line, col: 8 } } });
  const libraries = () => (lspReferences.mock.lastCall as unknown[])[5];
  markLibraryFile("/lib/List.java");
  caretPath = "/lib/List.java";
  try {
    referenceResponse.mockReturnValueOnce(new Promise(() => {}));
    channels.length = 0;
    await act(async () => void showUsagesPopup());
    await vi.waitFor(() => expect(libraries()).toBe(true));
    act(() => channels.at(-1)!.onmessage({ locations: [at(1), at(2)], incomplete: null, librariesSearched: true }));
    await act(() => new Promise((r) => setTimeout(r, 350)));
    expect(useUsagesPopup.getState()).toMatchObject({ open: true, loading: true, scope: "libraries" });
    expect(screen.getAllByRole("option")).toHaveLength(2);
    referenceResponse.mockResolvedValueOnce({ locations: [at(1), at(2)], incomplete: null, librariesSkipped: true });
    await act(async () => setUsagesPopupScope("project"));
    await vi.waitFor(() => expect(useUsagesPopup.getState()).toMatchObject({ loading: false, scope: "project" }));
    expect(libraries()).toBe(false);
  } finally {
    caretPath = "/p/a.ts";
    act(() => dismissUsagesPopup());
  }
});

it("searches Project Files, and Project and Libraries when invoked again", async () => {
  render(<UsagesPopup />);
  const at = (line: number) => ({ ...loc, range: { start: { line, col: 4 }, end: { line, col: 8 } } });
  const libraries = () => (lspReferences.mock.lastCall as unknown[])[5];
  const widen = "Press ⌥⌘F7 again to search in 'Project and Libraries'";
  // Nothing in Project Files: the hint offers the libraries, searched when invoked again meanwhile.
  let before = calls.length;
  referenceResponse.mockResolvedValueOnce({ locations: [], incomplete: null, librariesSkipped: true });
  await showUsagesPopup();
  expect(libraries()).toBe(false);
  expect(calls.slice(before)).toEqual([`hint No usages found in Project Files. ${widen}`]);
  referenceResponse.mockResolvedValueOnce({ locations: [at(1), at(2)], incomplete: null });
  await act(() => showUsagesPopup());
  expect(libraries()).toBe(true);
  expect(useUsagesPopup.getState()).toMatchObject({ open: true, scope: "libraries" });
  expect(screen.getByRole("button", { name: "Scope" })).toHaveTextContent("Project and Libraries");
  // The scope chooser searches Project Files again.
  referenceResponse.mockResolvedValueOnce({ locations: [at(1), at(2)], incomplete: null, librariesSkipped: true });
  await act(async () => setUsagesPopupScope("project"));
  await vi.waitFor(() => expect(useUsagesPopup.getState()).toMatchObject({ loading: false, scope: "project" }));
  expect(libraries()).toBe(false);
  expect(screen.getByRole("button", { name: "Scope" })).toHaveTextContent("Project Files");
  // Switched while Project and Libraries are still searched: that search gives way.
  let finish!: (value: { locations: (typeof loc)[]; incomplete: null }) => void;
  referenceResponse.mockReturnValueOnce(new Promise((r) => (finish = r)));
  await act(async () => setUsagesPopupScope("libraries"));
  expect(libraries()).toBe(true);
  expect(useUsagesPopup.getState()).toMatchObject({ loading: true, scope: "libraries" });
  referenceResponse.mockResolvedValueOnce({ locations: [at(1), at(2)], incomplete: null, librariesSkipped: true });
  await act(async () => setUsagesPopupScope("project"));
  await vi.waitFor(() => expect(useUsagesPopup.getState()).toMatchObject({ loading: false, scope: "project" }));
  expect(libraries()).toBe(false);
  await act(async () => finish({ locations: [at(1), at(2), at(3), at(4)], incomplete: null }));
  expect(screen.getAllByRole("option")).toHaveLength(2);
  // Invoked again while it shows Project Files: Project and Libraries.
  referenceResponse.mockResolvedValueOnce({ locations: [at(1), at(2), at(3)], incomplete: null });
  await act(() => showUsagesPopup());
  expect(libraries()).toBe(true);
  expect(screen.getAllByRole("option")).toHaveLength(3);
  act(() => dismissUsagesPopup());
  // The only usage in Project Files is opened; the hint offers the libraries too.
  before = calls.length;
  referenceResponse.mockResolvedValueOnce({ locations: [at(1)], incomplete: null, librariesSkipped: true });
  await showUsagesPopup();
  expect(calls.slice(before)).toEqual(["open /p/b.ts:1", `hint Only one usage in Project Files. ${widen}`]);
  referenceResponse.mockResolvedValueOnce({ locations: [at(1)], incomplete: null });
  before = calls.length;
  await showUsagesPopup();
  expect(libraries()).toBe(true);
  expect(calls.slice(before)).toEqual(["open /p/b.ts:1", "hint Only one usage in Project and Libraries"]);
  // Without a hint showing, it searches the symbol at the caret in Project Files again.
  referenceResponse.mockResolvedValueOnce({ locations: [at(1)], incomplete: null, librariesSkipped: true });
  await showUsagesPopup();
  expect(libraries()).toBe(false);
});

it("widens to Project and Libraries from the file set combo and narrows back when a file set is chosen", async () => {
  useProject.setState({ project: { root: "/p" } as never });
  render(<UsagesPopup />);
  const at = (line: number) => ({ ...loc, range: { start: { line, col: 4 }, end: { line, col: 8 } } });
  const libraries = () => (lspReferences.mock.lastCall as unknown[])[5];
  referenceResponse.mockResolvedValueOnce({ locations: [at(1), at(2)], incomplete: null, librariesSkipped: true });
  await act(() => showUsagesPopup());
  expect(useUsagesPopup.getState()).toMatchObject({ open: true, scope: "project" });
  useUsageFileSets.setState({ "/p": "test" });
  referenceResponse.mockResolvedValueOnce({ locations: [at(1), at(2), at(3)], incomplete: null });
  fireEvent.click(screen.getByRole("button", { name: "Scope" }));
  await act(async () => void fireEvent.click(screen.getByRole("option", { name: "Project and Libraries" })));
  await vi.waitFor(() => expect(useUsagesPopup.getState()).toMatchObject({ loading: false, scope: "libraries" }));
  expect(libraries()).toBe(true);
  expect(useUsageFileSets.getState()).toEqual({ "/p": "all" });
  referenceResponse.mockResolvedValueOnce({ locations: [at(1), at(2)], incomplete: null, librariesSkipped: true });
  fireEvent.click(screen.getByRole("button", { name: "Scope" }));
  await act(async () => void fireEvent.click(screen.getByRole("option", { name: "Project Production Files" })));
  await vi.waitFor(() => expect(useUsagesPopup.getState()).toMatchObject({ loading: false, scope: "project" }));
  expect(libraries()).toBe(false);
  expect(useUsageFileSets.getState()).toEqual({ "/p": "production" });
  act(() => dismissUsagesPopup());
});

it("jumps to the only usage in the chosen file set and gives the no-usages hint when it has none", async () => {
  useProject.setState({ project: { root: "/p" } as never });
  useProjectRoots.setState({
    root: "/p",
    detected: [
      { path: "src/main/java", kind: "source", detectedFrom: null },
      { path: "src/test/java", kind: "test", detectedFrom: null },
    ],
  });
  useUsageFileSets.setState({ "/p": "test" });
  render(<UsagesPopup />);
  const main = { path: "/p/src/main/java/A.java", range: { start: { line: 1, col: 0 }, end: { line: 1, col: 3 } } };
  const test = { path: "/p/src/test/java/ATest.java", range: { start: { line: 4, col: 0 }, end: { line: 4, col: 3 } } };
  let before = calls.length;
  referenceResponse.mockResolvedValueOnce({ locations: [main, test], incomplete: null, librariesSkipped: true });
  await showUsagesPopup();
  expect(useUsagesPopup.getState().open).toBe(false);
  expect(calls.slice(before)).toEqual([
    "open /p/src/test/java/ATest.java:4",
    "hint Only one usage in Project Test Files",
  ]);
  act(() => dismissUsagesPopup());
  before = calls.length;
  referenceResponse.mockResolvedValueOnce({ locations: [main], incomplete: null, librariesSkipped: true });
  await showUsagesPopup();
  expect(useUsagesPopup.getState().open).toBe(false);
  expect(calls.slice(before)).toEqual(["hint No usages found in Project Test Files"]);
});

it("discards a pending response after the current popup is dismissed", async () => {
  let resolve!: (value: { locations: (typeof loc)[]; incomplete: null }) => void;
  referenceResponse.mockReturnValueOnce(
    new Promise((r) => {
      resolve = r;
    }),
  );
  const pending = showUsagesPopup();
  dismissUsagesPopup();
  resolve({ locations: [loc, { ...loc, path: "/p/other.ts" }], incomplete: null });
  await pending;
  expect(useUsagesPopup.getState().open).toBe(false);
});

it("clears speed search before closing when Escape comes from an access button", () => {
  const body = open();
  act(() =>
    useUsagesPopup.setState({
      groups: groups.map((g) => ({ ...g, usages: g.usages.map((u) => ({ ...u, access: "read" as const })) })),
    }),
  );
  for (const key of "cart") fireEvent.keyDown(body, { key });
  const button = screen.getByRole("button", { name: "Show write accesses" });
  fireEvent.click(button);
  button.focus();
  fireEvent.keyDown(button, { key: "Escape" });
  expect(useUsagesPopup.getState().open).toBe(true);
  expect(screen.getAllByRole("option")).toHaveLength(3);
  fireEvent.keyDown(button, { key: "Escape" });
  expect(useUsagesPopup.getState().open).toBe(false);
});
