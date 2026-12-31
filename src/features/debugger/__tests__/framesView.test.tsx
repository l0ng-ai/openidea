import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/platform/ipc", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/platform/ipc")>();
  return {
    ...real,
    commands: { ...real.commands, debugScopes: async () => ({ status: "ok" as const, data: [] }) },
  };
});
const writeClipboardText = vi.hoisted(() => vi.fn(async (_text: string) => {}));
vi.mock("@/platform/clipboard", async (orig) => ({
  ...(await orig<typeof import("@/platform/clipboard")>()),
  writeClipboardText,
}));

import type { MenuItem } from "@/ui";
import { hideContextMenu, useContextMenuStore } from "@/ui/Menu";
import { FRAMES_VIEW_KEY, loadFramesView, useFramesView } from "../framesView";
import { useDebug, type DebugSession } from "../state";
import { DebugToolWindow } from "../ui/DebugToolWindow";

const frame = (id: number, name: string, path: string | null, line = 0) => ({
  id,
  name,
  path,
  line,
  column: 0,
  presentationHint: null,
});

const session: DebugSession = {
  id: 1,
  name: "Cart",
  adapter: "java",
  parent: null,
  launch: null,
  process: null,
  status: "paused",
  stoppedThread: 1,
  stopReason: "breakpoint",
  stopDescription: null,
  threads: [{ id: 1, name: "main" }],
  selectedThread: 1,
  frames: [frame(7, "Cart.add(Item,int)", "/p/Cart.java", 11), frame(8, "Cart.main(String[])", "/p/Cart.java", 4)],
  selectedFrame: 7,
  hits: 1,
  stops: 0,
  exitCode: null,
  caps: null,
};

type Item = Extract<MenuItem, { kind?: "item" }>;

function menuOfTopFrame(): Item[] {
  fireEvent.contextMenu(screen.getAllByRole("option")[0]!);
  const items = useContextMenuStore.getState().menu!.items as Item[];
  act(() => hideContextMenu());
  return items;
}
const viewOptions = () => menuOfTopFrame().find((i) => i.label === "Customize Threads View")!.submenu as Item[];
const toggle = (label: string) => act(() => viewOptions().find((i) => i.label === label)!.run!());
const rows = () => screen.getAllByRole("option").map((o) => o.textContent);

beforeEach(() => {
  localStorage.removeItem(FRAMES_VIEW_KEY);
  useFramesView.setState(loadFramesView());
  useDebug.setState({ sessions: { 1: session }, active: 1 });
});
afterEach(() => act(() => useDebug.setState({ sessions: {}, active: null })));

describe("Customize Threads View", () => {
  it("shows everything until something is turned off", () => {
    render(<DebugToolWindow />);
    expect(rows()).toEqual(["Cart.add(Item,int):12, Cart.java", "Cart.main(String[]):5, Cart.java"]);
    expect(viewOptions().map((i) => [i.label, i.checked, !!i.disabled])).toEqual([
      ["Show Line Numbers", true, false],
      ["Show Source File Names", true, false],
      ["Show Argument Types", true, false],
    ]);
  });

  it.each([
    ["Show Line Numbers", "Cart.add(Item,int), Cart.java"],
    ["Show Source File Names", "Cart.add(Item,int):12"],
    ["Show Argument Types", "Cart.add:12, Cart.java"],
  ])("%s hides its part of every row and brings it back", (label, row) => {
    render(<DebugToolWindow />);
    const before = rows();
    toggle(label);
    expect(rows()[0]).toBe(row);
    expect(viewOptions().find((i) => i.label === label)!.checked).toBe(false);
    toggle(label);
    expect(rows()).toEqual(before);
  });

  it("shows the names alone with everything off, and the whole frame in the tooltip and the copied stack", () => {
    render(<DebugToolWindow />);
    ["Show Line Numbers", "Show Source File Names", "Show Argument Types"].forEach(toggle);
    expect(rows()).toEqual(["Cart.add", "Cart.main"]);
    expect(screen.getAllByRole("option")[0]!.title).toBe("Cart.add(Item,int):12, Cart.java");
    menuOfTopFrame().find((i) => i.label === "Copy Stack")!.run!();
    expect(writeClipboardText).toHaveBeenCalledWith(
      "Cart.add(Item,int):12, Cart.java\nCart.main(String[]):5, Cart.java",
    );
  });

  it("hides the position kotlin-lsp puts in the name", () => {
    const frames = [frame(7, "AppKt.main(App.kt:13)", "/p/App.kt", 12)];
    useDebug.setState({ sessions: { 1: { ...session, frames } } });
    render(<DebugToolWindow />);
    toggle("Show Line Numbers");
    expect(rows()).toEqual(["AppKt.main, App.kt"]);
    toggle("Show Source File Names");
    expect(rows()).toEqual(["AppKt.main"]);
  });

  it("is remembered", () => {
    render(<DebugToolWindow />);
    toggle("Show Source File Names");
    expect(loadFramesView()).toEqual({ lineNumbers: true, fileNames: false, argumentTypes: true });
  });

  it.each(["{", "null", "[]", "3", '{"lineNumbers":"no"}'])("shows everything when %s is stored", (stored) => {
    localStorage.setItem(FRAMES_VIEW_KEY, stored);
    expect(loadFramesView()).toEqual({ lineNumbers: true, fileNames: true, argumentTypes: true });
  });

  it("disables Show Argument Types when no frame has any", () => {
    useDebug.setState({ sessions: { 1: { ...session, frames: [frame(7, "main", "/p/main.py", 11)] } } });
    render(<DebugToolWindow />);
    expect(viewOptions().find((i) => i.label === "Show Argument Types")!.disabled).toBe(true);
  });
});
