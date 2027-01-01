import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/platform/ipc", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/platform/ipc")>();
  return { ...real, call: vi.fn(async () => null) };
});

vi.mock("../DiffEditor", () => ({ DiffEditor: () => <div /> }));

import { CHANGES_DRAG, registerDropTarget } from "@/ui";
import { ChangesTree } from "../CommitView";
import { initialChangelists, useChangelists } from "../changelists";
import { useCommit } from "../commitStore";
import { useVcs } from "../store";

const change = (path: string) => ({
  path,
  relPath: path.replace(/^\/p\//, ""),
  staged: null,
  unstaged: "modified" as const,
  renamedFrom: null,
});

/** The `.nodeRow` carrying a label (the drag source). */
function row(name: string): HTMLElement {
  const label = screen.getByText(name, { exact: true });
  const r = label.closest("span[class*='nodeRow']");
  if (!r) throw new Error(`no node row for ${name}`);
  return r as HTMLElement;
}

function treeItem(name: string): HTMLElement {
  return screen.getByText(name, { exact: true }).closest('[role="treeitem"]') as HTMLElement;
}

describe("dragging changed files out of the Changes tree", () => {
  const originalElementFromPoint = document.elementFromPoint;

  beforeEach(() => {
    localStorage.clear();
    useCommit.setState({ groupByDir: false, checks: new Map(), selection: [] });
    useChangelists.setState({
      state: {
        ...initialChangelists(),
        lists: [{ id: "default", name: "Changes", comment: "" }],
        files: { "docs/a.md": "default", "docs/b.md": "default", "docs/c.md": "default" },
      },
    });
    useVcs.setState({
      root: "/p",
      repo: "/p",
      roots: ["/p"],
      heads: {},
      status: [change("/p/docs/a.md"), change("/p/docs/b.md"), change("/p/docs/c.md")],
    });
  });

  afterEach(() => {
    document.elementFromPoint = originalElementFromPoint;
  });

  /** A target elsewhere in the window (an agent composer) that takes what the tree drags. */
  function outside() {
    const host = document.createElement("div");
    document.body.appendChild(host);
    const dropped: Array<{ type: string; payload: string }> = [];
    const unregister = registerDropTarget(host, {
      accepts: (type) => type === CHANGES_DRAG,
      over: () => {},
      leave: () => {},
      drop: (data) => dropped.push(data),
    });
    document.elementFromPoint = () => host;
    return { dropped, dispose: () => (unregister(), host.remove()) };
  }

  const drag = (source: HTMLElement) => {
    fireEvent(source, new MouseEvent("pointerdown", { bubbles: true, button: 0, clientX: 10, clientY: 10 }));
    act(() => {
      window.dispatchEvent(new MouseEvent("pointermove", { bubbles: true, buttons: 1, clientX: 60, clientY: 60 }));
    });
    act(() => {
      window.dispatchEvent(new MouseEvent("pointerup", { bubbles: true, clientX: 60, clientY: 60 }));
    });
  };

  it("carries every selected file of a multi-selection", () => {
    render(<ChangesTree mode="commit" />);
    const target = outside();
    try {
      act(() => fireEvent.mouseDown(treeItem("a.md")));
      act(() => fireEvent.mouseDown(treeItem("b.md"), { metaKey: true }));
      drag(row("b.md"));
    } finally {
      target.dispose();
    }
    expect(target.dropped).toEqual([
      { type: CHANGES_DRAG, payload: "/p/docs/a.md\n/p/docs/b.md", paths: ["/p/docs/a.md", "/p/docs/b.md"] },
    ]);
  });

  it("carries the pressed row alone when it is not part of the selection", () => {
    render(<ChangesTree mode="commit" />);
    const target = outside();
    try {
      act(() => fireEvent.mouseDown(treeItem("a.md")));
      act(() => fireEvent.mouseDown(treeItem("b.md"), { metaKey: true }));
      drag(row("c.md"));
    } finally {
      target.dispose();
    }
    expect(target.dropped).toEqual([{ type: CHANGES_DRAG, payload: "/p/docs/c.md", paths: ["/p/docs/c.md"] }]);
  });

  it("stays out of targets that take only Project view files", () => {
    render(<ChangesTree mode="commit" />);
    const host = document.createElement("div");
    document.body.appendChild(host);
    const dropped = vi.fn();
    const unregister = registerDropTarget(host, {
      accepts: (type) => type !== CHANGES_DRAG,
      over: () => {},
      leave: () => {},
      drop: dropped,
    });
    document.elementFromPoint = () => host;
    try {
      drag(row("a.md"));
    } finally {
      unregister();
      host.remove();
    }
    expect(dropped).not.toHaveBeenCalled();
    // Nothing moved between change lists either.
    expect(useChangelists.getState().state.files).toMatchObject({ "docs/a.md": "default" });
  });
});
