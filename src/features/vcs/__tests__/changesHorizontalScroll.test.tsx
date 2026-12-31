import { act, createEvent, fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/platform/ipc", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/platform/ipc")>();
  return { ...real, call: vi.fn() };
});

vi.mock("../DiffEditor", () => ({ DiffEditor: () => <div /> }));

import { ChangesTree } from "../CommitView";
import { useVcs } from "../store";
import { useProject } from "@/platform/project";

const NAME = "some_long_service_implementation_with_a_very_long_name.ts";

describe("changes tree width (#6080)", () => {
  beforeEach(() => {
    localStorage.clear();
    vi.restoreAllMocks();
    useProject.setState({
      project: { name: "p", root: "/p", trusted: true, isGit: true, settings: {} } as never,
      settings: { vcs: { git: { stagingArea: true }, commit: { nonModal: true } } } as never,
    });
    useVcs.setState({
      root: "/p",
      repo: "/p",
      roots: ["/p"],
      status: [
        {
          path: `/p/src/features/some_long_module_name/${NAME}`,
          relPath: `src/features/some_long_module_name/${NAME}`,
          staged: null,
          unstaged: "modified" as const,
          renamedFrom: null,
        },
      ],
    });
  });

  it.each(["commit", "local"] as const)("scrolls horizontally in %s mode instead of clipping rows", (mode) => {
    render(<ChangesTree mode={mode} />);
    const tree = screen.getByRole("tree", { name: "Changes" });
    // The rows keep their natural width and the tree tracks the widest one for its scroll range.
    expect(tree.querySelector("[data-content-width]")).not.toBeNull();
    const row = screen.getByText(NAME).closest("[data-row]") as HTMLElement;
    expect(row.className).toMatch(/wideRow/);
  });

  it("breaks any clipped row out of the pane while hovered, without selecting it", () => {
    mockRects();
    render(<ChangesTree mode="commit" />);
    const tree = screen.getByRole("tree", { name: "Changes" });
    const row = screen.getByText(NAME).closest("[data-row]") as HTMLElement;
    expect(row).toHaveAttribute("aria-selected", "false");
    fireEvent.pointerEnter(row, { clientX: 60, clientY: 50 });
    expect(row).toHaveAttribute("data-tree-popout");
    expect(row.className).toMatch(/popout/);
    expect(tree.parentElement).toHaveAttribute("data-row-popout");
    fireEvent.pointerLeave(row);
    expect(row).not.toHaveAttribute("data-tree-popout");
    expect(tree.parentElement).not.toHaveAttribute("data-row-popout");
  });

  it("breaks a clipped row out before the hover frame paints, so the row action never flashes", () => {
    mockRects();
    render(<ChangesTree mode="commit" />);
    const row = screen.getByText(NAME).closest("[data-row]") as HTMLElement;
    const over = createEvent.pointerOver(row, { clientX: 60, clientY: 50 });
    act(() => {
      row.dispatchEvent(over);
      expect(row).toHaveAttribute("data-tree-popout");
    });
  });

  it("drops row tooltips where a clipped row breaks out on hover instead", () => {
    render(<ChangesTree mode="commit" />);
    const row = screen.getByText(NAME).closest("[data-row]") as HTMLElement;
    expect(row.querySelector("[data-no-tooltip]")).not.toBeNull();
    expect(row.querySelector("[data-tooltip-clipped]")).toBeNull();
    expect(screen.getByText(NAME)).not.toHaveAttribute("data-tooltip");
  });

  it("keeps the stage action in its place and reveals it when hovered there", () => {
    mockRects();
    render(<ChangesTree mode="commit" />);
    const row = screen.getByText(NAME).closest("[data-row]") as HTMLElement;
    const action = row.querySelector("[data-row-action]") as HTMLElement;
    expect(action).not.toBeNull();
    expect(action).toHaveAttribute("data-tooltip-delay", "full");
    // Hovering the row body breaks it out.
    fireEvent.pointerEnter(row, { clientX: 60, clientY: 50 });
    expect(row).toHaveAttribute("data-tree-popout");
    // Moving onto the action's place retracts the row instead of hiding the action behind it.
    fireEvent.pointerMove(row, { clientX: 220, clientY: 50 });
    expect(row).not.toHaveAttribute("data-tree-popout");
    // Entering the row at the action's place shows the action without breaking out first.
    fireEvent.pointerLeave(row);
    fireEvent.pointerEnter(row, { clientX: 220, clientY: 50 });
    expect(row).not.toHaveAttribute("data-tree-popout");
    // Moving back into the row body breaks it out again.
    fireEvent.pointerMove(row, { clientX: 60, clientY: 50 });
    expect(row).toHaveAttribute("data-tree-popout");
    expect(action).toBeInTheDocument();
  });

  it("keeps a clipped row anchored at its scrolled horizontal position and clips left overflow", () => {
    mockRects({ treeLeft: 100, rowLeft: 72, actionLeft: 310 });
    render(<ChangesTree mode="commit" />);
    const tree = screen.getByRole("tree", { name: "Changes" });
    tree.style.paddingLeft = "12px";
    Object.defineProperty(tree, "scrollLeft", { value: 40, configurable: true });
    const row = screen.getByText(NAME).closest("[data-row]") as HTMLElement;

    fireEvent.pointerEnter(row, { clientX: 160, clientY: 50 });

    expect(row).toHaveAttribute("data-tree-popout");
    expect(row.style.left).toBe("72px");
    expect(row.style.clipPath).toBe("inset(-16px -16px -16px 28px)");
  });

  it("does not clamp a far-scrolled row left edge to 0px", () => {
    mockRects({ treeLeft: 100, rowLeft: -38, actionLeft: 310 });
    render(<ChangesTree mode="commit" />);
    const tree = screen.getByRole("tree", { name: "Changes" });
    tree.style.paddingLeft = "12px";
    Object.defineProperty(tree, "scrollLeft", { value: 150, configurable: true });
    const row = screen.getByText(NAME).closest("[data-row]") as HTMLElement;

    fireEvent.pointerEnter(row, { clientX: 160, clientY: 50 });

    expect(row).toHaveAttribute("data-tree-popout");
    expect(row.style.left).toBe("-38px");
    expect(row.style.clipPath).toBe("inset(-16px -16px -16px 138px)");
  });

  it("leaves clipPath unset when the tree is not horizontally scrolled", () => {
    mockRects({ treeLeft: 100, rowLeft: 112, actionLeft: 310 });
    render(<ChangesTree mode="commit" />);
    const tree = screen.getByRole("tree", { name: "Changes" });
    tree.style.paddingLeft = "12px";
    const row = screen.getByText(NAME).closest("[data-row]") as HTMLElement;

    fireEvent.pointerEnter(row, { clientX: 160, clientY: 50 });

    expect(row).toHaveAttribute("data-tree-popout");
    expect(row.style.left).toBe("112px");
    expect(row.style.clipPath).toBe("");
  });
});

/** A clipped file row in a 240px tree with its stage button at the pane's right edge. */
function mockRects({ treeLeft = 0, rowLeft = 12, actionLeft = 210 } = {}) {
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    if (this.getAttribute("role") === "tree") return new DOMRect(treeLeft, 0, 240, 300);
    if (this.hasAttribute("data-row-action")) return new DOMRect(actionLeft, 42, 20, 20);
    if (this.hasAttribute("data-row")) return new DOMRect(rowLeft, 40, 600, 24);
    return new DOMRect(0, 0, 0, 0);
  });
}
