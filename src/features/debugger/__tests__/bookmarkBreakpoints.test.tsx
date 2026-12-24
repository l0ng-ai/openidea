import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render, renderHook, within } from "@testing-library/react";
import type { ReactNode } from "react";
import { useProject } from "@/platform/project";
import { fileIconName } from "@/ui";
import { breakpointText, breakpointsBookmarkGroup, groupBreakpoints } from "../breakpoints/bookmarks";
import type { BreakpointEntry } from "../breakpoints/model";
import { useBreakpoints } from "../breakpoints/store";

const opened = vi.hoisted(() => [] as Array<{ path: string; options: unknown }>);
vi.mock("@/workbench/contributions", async (orig) => ({
  ...(await orig<typeof import("@/workbench/contributions")>()),
  maybeEditorService: () => ({
    openFile: async (path: string, options?: unknown) => void opened.push({ path, options }),
  }),
}));

const bp = (id: string, line: number, props: Partial<BreakpointEntry> = {}): BreakpointEntry => ({
  id,
  line,
  enabled: true,
  condition: null,
  logMessage: null,
  hitCondition: null,
  ...props,
});

const renderRow = (node: { render?: () => ReactNode }) => render(<>{node.render?.()}</>);

beforeEach(() => {
  opened.length = 0;
  useProject.setState({ project: { root: "/p" } as never });
  useBreakpoints.setState({ root: null, byFile: {}, lost: {}, status: {}, muted: false });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  opened.length = 0;
  useProject.setState({ project: null });
  useBreakpoints.setState({ root: null, byFile: {}, lost: {}, status: {}, muted: false });
});

describe("Breakpoints bookmark group", () => {
  it("groups breakpoints by file, sorted by path and line", () => {
    const nodes = groupBreakpoints(
      {
        "/p/src/b.ts": [bp("b2", 3), bp("b1", 1)],
        "/p/src/a.ts": [bp("a1", 7)],
        "/p/empty.ts": [],
      },
      false,
      "/p",
    );
    expect(nodes.map((file) => [file.key, file.label, file.title, file.detail, file.icon, file.path])).toEqual([
      ["debugger.breakpoints:bf:/p/src/a.ts", "a.ts", "/p/src/a.ts", "src", fileIconName("a.ts"), "/p/src/a.ts"],
      ["debugger.breakpoints:bf:/p/src/b.ts", "b.ts", "/p/src/b.ts", "src", fileIconName("b.ts"), "/p/src/b.ts"],
    ]);
    expect(nodes.map((file) => file.children?.map((child) => child.line))).toEqual([[7], [1, 3]]);
    expect(nodes[0]!.children![0]).toMatchObject({
      key: "debugger.breakpoints:bp:/p/src/a.ts:a1",
      label: "8",
      path: "/p/src/a.ts",
      line: 7,
    });
    expect(groupBreakpoints({}, false)).toEqual([]);
    expect(groupBreakpoints({ "/p/empty.ts": [] }, false)).toEqual([]);
  });

  it("shows a breakpoint's condition, log text or hit condition", () => {
    expect(breakpointText(bp("a", 0, { condition: " i == 3 " }))).toBe("i == 3");
    expect(breakpointText(bp("b", 0, { logMessage: "x={x}" }))).toBe("x={x}");
    expect(breakpointText(bp("c", 0, { logExpression: "order.total" }))).toBe("order.total");
    expect(breakpointText(bp("d", 0, { hitCondition: ">= 2" }))).toBe(">= 2");
    expect(breakpointText(bp("e", 0))).toBe("");
  });

  it("counts breakpoints in the group detail and is empty when there are none", () => {
    const hook = renderHook(() => breakpointsBookmarkGroup.useNodes());
    expect(hook.result.current).toEqual({ nodes: [], detail: "0 breakpoints" });
    act(() => useBreakpoints.setState({ byFile: { "/p/x.ts": [bp("one", 4)] } }));
    expect(hook.result.current.nodes).toHaveLength(1);
    expect(hook.result.current.detail).toBe("1 breakpoint");
    act(() => useBreakpoints.setState({ byFile: { "/p/x.ts": [bp("a", 0), bp("b", 1), bp("c", 2)] } }));
    expect(hook.result.current.detail).toBe("3 breakpoints");
  });

  it("renders breakpoint rows with enabled, disabled and muted states and their text", () => {
    useBreakpoints.setState({
      byFile: {
        "/p/lib/x.ts": [
          bp("one", 4, { condition: "i == 3" }),
          bp("two", 1, { enabled: false }),
          bp("three", 0, { logMessage: "x={x}" }),
        ],
      },
    });
    const hook = renderHook(() => breakpointsBookmarkGroup.useNodes());
    const nodeAt = (id: string) =>
      hook.result.current.nodes[0]!.children!.find(
        (child) => child.key === `debugger.breakpoints:bp:/p/lib/x.ts:${id}`,
      )!;

    const conditional = renderRow(nodeAt("one"));
    expect(nodeAt("one").label).toBe("i == 3");
    expect(conditional.container).toHaveTextContent("5:");
    expect(conditional.container).toHaveTextContent("i == 3");
    expect(within(conditional.container).getByRole("img", { name: "Enabled" })).toBeInTheDocument();
    expect(within(conditional.container).getByTitle("/p/lib/x.ts:5")).toBeInTheDocument();

    const disabled = renderRow(nodeAt("two"));
    expect(nodeAt("two").label).toBe("2");
    expect(disabled.container).toHaveTextContent("2:");
    expect(within(disabled.container).getByRole("img", { name: "Disabled" })).toBeInTheDocument();

    const logged = renderRow(nodeAt("three"));
    expect(nodeAt("three").label).toBe("x={x}");
    expect(logged.container).toHaveTextContent("1:");
    expect(logged.container).toHaveTextContent("x={x}");

    act(() => useBreakpoints.setState({ muted: true }));
    const muted = renderRow(nodeAt("one"));
    expect(within(muted.container).getByRole("img", { name: "Muted" })).toBeInTheDocument();
    const mutedDisabled = renderRow(nodeAt("two"));
    expect(within(mutedDisabled.container).getByRole("img", { name: "Disabled" })).toBeInTheDocument();
  });

  it("opens a breakpoint at its line, and previews it when autoscrolling", async () => {
    useBreakpoints.setState({ byFile: { "/p/lib/x.ts": [bp("one", 4, { condition: "i == 3" })] } });
    const hook = renderHook(() => breakpointsBookmarkGroup.useNodes());
    const node = hook.result.current.nodes[0]!.children![0]!;
    breakpointsBookmarkGroup.open!(node);
    expect(opened).toEqual([{ path: "/p/lib/x.ts", options: { focus: true, selection: { line: 4, col: 0 } } }]);
    opened.length = 0;
    breakpointsBookmarkGroup.open!(node, { preview: true });
    expect(opened).toEqual([
      { path: "/p/lib/x.ts", options: { focus: false, preview: true, selection: { line: 4, col: 0 } } },
    ]);
    await Promise.resolve();
  });

  it("greys out a breakpoint whose line is gone and opens its file without a line", () => {
    useBreakpoints.setState({ lost: { "/p/lib/x.ts": [bp("one", 4, { lost: true, condition: "i == 3" })] } });
    const hook = renderHook(() => breakpointsBookmarkGroup.useNodes());
    expect(hook.result.current.detail).toBe("1 breakpoint");
    const node = hook.result.current.nodes[0]!.children![0]!;
    const { container } = renderRow(node);
    expect(container).toHaveTextContent("5:i == 3unavailable");
    expect(within(container).getByTitle("/p/lib/x.ts:5 · unavailable")).toBeInTheDocument();
    breakpointsBookmarkGroup.open!(node);
    expect(opened).toEqual([{ path: "/p/lib/x.ts", options: { focus: true } }]);
  });

  it("toggles and removes selected breakpoint nodes", () => {
    useBreakpoints.setState({
      byFile: {
        "/p/lib/x.ts": [bp("one", 4, { condition: "i == 3" }), bp("two", 1, { enabled: false })],
      },
    });
    const hook = renderHook(() => breakpointsBookmarkGroup.useNodes());
    const file = hook.result.current.nodes[0]!;
    const nodes = file.children!;
    expect(breakpointsBookmarkGroup.toggle!([file])).toBeNull();
    expect(breakpointsBookmarkGroup.remove!([file])).toBeNull();

    const toggle = breakpointsBookmarkGroup.toggle!(nodes)!;
    expect(toggle.label).toBe("Toggle Breakpoint Enabled");
    toggle.run();
    expect(useBreakpoints.getState().byFile["/p/lib/x.ts"]!.map((b) => [b.line, b.enabled])).toEqual([
      [1, true],
      [4, false],
    ]);

    expect(breakpointsBookmarkGroup.remove!([nodes[0]!])!.label).toBe("Delete Breakpoint");
    const remove = breakpointsBookmarkGroup.remove!(nodes)!;
    expect(remove.label).toBe("Delete 2 Breakpoints");
    remove.run();
    expect(useBreakpoints.getState().byFile).toEqual({});
  });

  it("exports the contribution the debugger registers", () => {
    expect(breakpointsBookmarkGroup).toMatchObject({
      id: "debugger.breakpoints",
      label: "Breakpoints",
      icon: "breakpoint",
      order: 100,
    });
    expect(breakpointsBookmarkGroup.useNodes).toEqual(expect.any(Function));
    expect(breakpointsBookmarkGroup.open).toEqual(expect.any(Function));
    expect(breakpointsBookmarkGroup.toggle).toEqual(expect.any(Function));
    expect(breakpointsBookmarkGroup.remove).toEqual(expect.any(Function));
  });
});
