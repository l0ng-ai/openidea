import { afterEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen } from "@testing-library/react";
import type { Usage, UsageSearch } from "./usages";

const openCodeLocation = vi.fn(async (..._args: unknown[]) => {});
vi.mock(import("@/platform/ipc"), async (importOriginal) => ({
  ...(await importOriginal()),
  commands: { fsReadText: (path: string) => path } as never,
  call: (async () => "") as never,
}));
vi.mock(import("@/editor/api"), async (importOriginal) => ({
  ...(await importOriginal()),
  editorsFor: () => [],
  openCodeLocation: openCodeLocation as never,
}));

const { UsagesView } = await import("./UsagesView");
const { useUsagesHeaderMenu } = await import("./usagesOptionsMenu");
const { useUsages, useUsagesOptions } = await import("./usages");

const usage = (path: string, line: number, text: string): Usage => ({
  path,
  line,
  col: text.indexOf("total"),
  endCol: text.indexOf("total") + 5,
  text,
});

const SEARCH: UsageSearch = {
  id: 9,
  symbol: "total",
  loading: false,
  error: null,
  note: null,
  rerun: null,
  scope: "project",
  pinned: false,
  groups: [
    {
      path: "/p/src/cart.ts",
      usages: [usage("/p/src/cart.ts", 3, "total = 0;"), usage("/p/src/cart.ts", 11, "return total;")],
    },
  ],
};

function MenuProbe() {
  const items = useUsagesHeaderMenu();
  const item = items.find((i) => "id" in i && i.id === "autoscroll");
  return item && "run" in item ? (
    <button type="button" aria-pressed={!!item.checked} onClick={() => item.run?.()}>
      {item.label}
    </button>
  ) : null;
}

/** The innermost tree row showing `text` (a usage's preview text is split into tokens). */
const row = (text: string) =>
  screen
    .getAllByRole("treeitem")
    .filter((el) => el.textContent?.includes(text))
    .sort((a, b) => a.textContent!.length - b.textContent!.length)[0]!;

afterEach(() => {
  useUsages.setState({ tabs: [], active: null });
  useUsagesOptions.setState({ autoscroll: false });
  localStorage.clear();
  openCodeLocation.mockClear();
});

describe("Autoscroll to Source", () => {
  it("is off by default, a ⋮ menu toggle saved with the view options", () => {
    expect(useUsagesOptions.getState().autoscroll).toBe(false);
    render(<MenuProbe />);
    const toggle = screen.getByRole("button", { name: "Autoscroll to Source" });
    expect(toggle).toHaveAttribute("aria-pressed", "false");
    fireEvent.click(toggle);
    expect(useUsagesOptions.getState().autoscroll).toBe(true);
    expect(JSON.parse(localStorage.getItem("openidea.usages.view.v1") ?? "{}")).toMatchObject({ autoscroll: true });
    expect(screen.getByRole("button", { name: "Autoscroll to Source" })).toHaveAttribute("aria-pressed", "true");
  });

  it("when on, selecting a usage shows it in the editor without taking focus", () => {
    useUsagesOptions.setState({ autoscroll: true });
    useUsages.setState({ tabs: [SEARCH], active: SEARCH.id });
    render(<UsagesView />);
    fireEvent.mouseDown(row("return total;"));
    expect(openCodeLocation).toHaveBeenCalledTimes(1);
    expect(openCodeLocation).toHaveBeenLastCalledWith("/p/src/cart.ts", { line: 11, col: 7 }, { focus: false });
  });

  it("when on, moving through the usages with the arrow keys shows each one", () => {
    useUsagesOptions.setState({ autoscroll: true });
    useUsages.setState({ tabs: [SEARCH], active: SEARCH.id });
    render(<UsagesView />);
    fireEvent.mouseDown(row("total = 0;"));
    fireEvent.keyDown(screen.getByRole("tree", { name: "Usages" }), { key: "ArrowDown" });
    expect(openCodeLocation).toHaveBeenCalledTimes(2);
    expect(openCodeLocation).toHaveBeenLastCalledWith("/p/src/cart.ts", { line: 11, col: 7 }, { focus: false });
  });

  it("does nothing for the file and summary rows", () => {
    useUsagesOptions.setState({ autoscroll: true });
    useUsages.setState({ tabs: [SEARCH], active: SEARCH.id });
    render(<UsagesView />);
    fireEvent.mouseDown(row("cart.ts"));
    fireEvent.mouseDown(row("Found usages"));
    expect(openCodeLocation).not.toHaveBeenCalled();
  });

  it("when off, selecting a usage leaves the editor alone", () => {
    useUsages.setState({ tabs: [SEARCH], active: SEARCH.id });
    render(<UsagesView />);
    fireEvent.mouseDown(row("return total;"));
    expect(openCodeLocation).not.toHaveBeenCalled();
  });

  it("follows the toggle while the view is open", () => {
    useUsages.setState({ tabs: [SEARCH], active: SEARCH.id });
    render(<UsagesView />);
    act(() => useUsagesOptions.setState({ autoscroll: true }));
    fireEvent.mouseDown(row("total = 0;"));
    expect(openCodeLocation).toHaveBeenLastCalledWith("/p/src/cart.ts", { line: 3, col: 0 }, { focus: false });
  });
});
