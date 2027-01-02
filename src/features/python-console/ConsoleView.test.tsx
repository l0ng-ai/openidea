import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { getAction } from "@/platform/actions";
import { setContext } from "@/platform/context";
import { appendSpans, spanStyle, type Span } from "@/ui/ansi";
import { ConsoleView } from "./ConsoleView";
import * as store from "./store";
import { useConsole, useShowVariables } from "./store";

vi.mock("@/ui/ansi", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/ui/ansi")>();
  return { ...real, spanStyle: vi.fn(real.spanStyle) };
});

const KEY = "openidea.pythonConsole.showVariables";

let dispose: (() => void) | undefined;
beforeAll(async () => {
  setContext("projectOpen", true);
  const { activate } = await import("./index");
  dispose = activate();
});
afterAll(() => {
  dispose?.();
  setContext("projectOpen", false);
});

async function renderView(view = { ConsoleView, useConsole }) {
  view.useConsole.setState({ status: "idle", variables: [{ name: "x", type: "int", value: "1" }] });
  await act(async () => void render(<view.ConsoleView />));
}

/** A fresh module, as after a restart: the stored choice is read when the store loads. */
async function renderReloaded() {
  vi.resetModules();
  const { ConsoleView } = await import("./ConsoleView");
  const { useConsole } = await import("./store");
  await renderView({ ConsoleView, useConsole });
}

const toggle = () => screen.getByRole("button", { name: "Show Variables" });
const variables = () => screen.queryByRole("list", { name: "Console variables" });

describe("Show Variables", () => {
  beforeEach(() => {
    useShowVariables.setState(true);
    localStorage.clear();
  });
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    localStorage.clear();
  });

  it("is a toggle action in Find Action", async () => {
    const action = getAction("python.console.showVariables");
    expect(action).toMatchObject({ title: "Show Variables", category: "Tools" });
    expect(action!.toggled!()).toBe(true);
    await action!.run({ ctx: {} });
    expect(action!.toggled!()).toBe(false);
    expect(localStorage.getItem(KEY)).toBe("false");
  });

  it("shows the variables pane by default", async () => {
    await renderView();
    expect(toggle()).toHaveAttribute("aria-pressed", "true");
    expect(variables()).toBeInTheDocument();
    expect(screen.getByRole("log", { name: "Python Console output" })).toBeInTheDocument();
  });

  it("hides and shows the pane, and remembers the choice", async () => {
    await renderView();
    await act(async () => void fireEvent.click(toggle()));
    expect(toggle()).toHaveAttribute("aria-pressed", "false");
    expect(variables()).not.toBeInTheDocument();
    expect(screen.queryByRole("separator")).not.toBeInTheDocument();
    expect(screen.getByRole("log", { name: "Python Console output" })).toBeInTheDocument();
    expect(localStorage.getItem(KEY)).toBe("false");

    await act(async () => void fireEvent.click(toggle()));
    expect(toggle()).toHaveAttribute("aria-pressed", "true");
    expect(variables()).toBeInTheDocument();
    expect(localStorage.getItem(KEY)).toBe("true");
  });

  it("still toggles when storage is unavailable", async () => {
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("blocked");
    });
    await renderView();
    await act(async () => void fireEvent.click(toggle()));
    expect(toggle()).toHaveAttribute("aria-pressed", "false");
    expect(variables()).not.toBeInTheDocument();
  });

  it("starts hidden when it was switched off before", async () => {
    localStorage.setItem(KEY, "false");
    await renderReloaded();
    expect(toggle()).toHaveAttribute("aria-pressed", "false");
    expect(variables()).not.toBeInTheDocument();
  });

  it("shows the pane when storage cannot be read", async () => {
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new Error("blocked");
    });
    await renderReloaded();
    expect(toggle()).toHaveAttribute("aria-pressed", "true");
    expect(variables()).toBeInTheDocument();
  });

  it("does not re-render output when variables or status change", async () => {
    useConsole.setState({ status: "idle", output: [{ text: "hi\n" }], variables: [] });
    await act(async () => void render(<ConsoleView />));
    expect(spanStyle).toHaveBeenCalled();
    vi.mocked(spanStyle).mockClear();
    await act(async () => {
      useConsole.setState({ status: "busy", variables: [{ name: "x", type: "int", value: "1" }] });
    });
    expect(spanStyle).not.toHaveBeenCalled();
    expect(variables()).toBeInTheDocument();
    expect(screen.getByRole("log", { name: "Python Console output" })).toHaveTextContent("hi");
  });

  it("treats an unknown stored value as shown", async () => {
    localStorage.setItem(KEY, "garbage");
    await renderReloaded();
    expect(toggle()).toHaveAttribute("aria-pressed", "true");
    expect(variables()).toBeInTheDocument();
  });
});

describe("output streaming", () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("re-renders only the new row when a line is appended to finalized output", async () => {
    const first: Span[] = [{ text: "one\ntwo\n", fg: "var(--ansi-red)" }];
    useConsole.setState({ status: "idle", output: first, variables: [] });
    await act(async () => void render(<ConsoleView />));
    expect(spanStyle).toHaveBeenCalledTimes(2);
    vi.mocked(spanStyle).mockClear();
    await act(async () => {
      useConsole.setState({ output: appendSpans(first, [{ text: "three\n", fg: "var(--ansi-red)" }]) });
    });
    expect(spanStyle).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("log", { name: "Python Console output" }).textContent).toBe("one\ntwo\nthree\n");
  });
});

describe("completion", () => {
  let complete: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    complete = vi.spyOn(store, "complete").mockResolvedValue({ start: 0, items: [] });
    useShowVariables.setState(true);
    useConsole.setState({ history: [] });
  });
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  const input = () => screen.getByRole("textbox", { name: "Python Console input" }) as HTMLTextAreaElement;
  const listbox = () => screen.queryByRole("listbox", { name: "Completions" });
  const type = (box: HTMLTextAreaElement, value: string) => fireEvent.change(box, { target: { value } });
  const press = async (box: HTMLElement, init: KeyboardEventInit) => {
    await act(async () => {
      fireEvent.keyDown(box, init);
      await Promise.resolve();
    });
  };

  it("opens on Tab, moves the selection with the arrows and accepts with Enter", async () => {
    complete.mockResolvedValue({ start: 0, items: ["print", "property"] });
    useConsole.setState({ status: "idle", history: ["x = 1", "y = 2"] });
    await renderView();
    const box = input();
    type(box, "pr");
    await press(box, { key: "Tab" });
    expect(complete).toHaveBeenCalledWith("pr", 2);
    const options = () => screen.getAllByRole("option");
    expect(screen.getByRole("listbox", { name: "Completions" })).toBeInTheDocument();
    expect(options().map((o) => o.textContent)).toEqual(["print", "property"]);
    expect(options()[0]).toHaveAttribute("aria-selected", "true");
    fireEvent.keyDown(box, { key: "ArrowDown" });
    expect(options()[1]).toHaveAttribute("aria-selected", "true");
    expect(box.value).toBe("pr");
    fireEvent.keyDown(box, { key: "ArrowUp" });
    expect(options()[0]).toHaveAttribute("aria-selected", "true");
    fireEvent.keyDown(box, { key: "Enter" });
    expect(box.value).toBe("print");
    expect(listbox()).toBeNull();
  });

  it("completes on Ctrl+Space, accepts with Tab, and closes on Escape, typing or clicking elsewhere", async () => {
    complete.mockResolvedValue({ start: 0, items: ["print", "property"] });
    await renderView();
    const box = input();
    type(box, "pr");
    await press(box, { key: " ", code: "Space", ctrlKey: true });
    expect(complete).toHaveBeenCalledWith("pr", 2);
    expect(listbox()).toBeInTheDocument();
    fireEvent.keyDown(box, { key: "ArrowDown" });
    fireEvent.keyDown(box, { key: "Tab" });
    expect(box.value).toBe("property");
    expect(complete).toHaveBeenCalledTimes(1);
    expect(listbox()).toBeNull();

    await press(box, { key: "Tab" });
    expect(listbox()).toBeInTheDocument();
    fireEvent.keyDown(box, { key: "Escape" });
    expect(listbox()).toBeNull();

    await press(box, { key: "Tab" });
    expect(listbox()).toBeInTheDocument();
    type(box, "pri");
    expect(listbox()).toBeNull();

    await press(box, { key: "Tab" });
    expect(listbox()).toBeInTheDocument();
    fireEvent.pointerDown(document.body);
    expect(listbox()).toBeNull();
  });

  it("replaces from the driver's start to the caret and keeps the rest of the line", async () => {
    complete.mockResolvedValue({ start: "x = os.".length, items: ["path"] });
    await renderView();
    const box = input();
    type(box, "x = os.pa + 1");
    const caret = "x = os.pa".length;
    box.setSelectionRange(caret, caret);
    await press(box, { key: "Tab" });
    expect(complete).toHaveBeenCalledWith("x = os.pa + 1", caret);
    fireEvent.keyDown(box, { key: "Enter" });
    expect(box.value).toBe("x = os.path + 1");
  });

  it("does not complete on Tab without text before the caret or while busy", async () => {
    complete.mockResolvedValue({ start: 0, items: ["print"] });
    await renderView();
    const box = input();
    fireEvent.keyDown(box, { key: "Tab" });
    expect(complete).not.toHaveBeenCalled();
    type(box, "  ");
    fireEvent.keyDown(box, { key: "Tab" });
    expect(complete).not.toHaveBeenCalled();
    await act(async () => {
      useConsole.setState({ status: "busy" });
    });
    type(box, "pr");
    fireEvent.keyDown(box, { key: "Tab" });
    fireEvent.keyDown(box, { key: " ", code: "Space", ctrlKey: true });
    expect(complete).not.toHaveBeenCalled();
  });

  it("recalls command history with the arrow keys when no completion list is open", async () => {
    useConsole.setState({ status: "idle", history: ["x = 1", "y = 2"] });
    await renderView();
    const box = input();
    fireEvent.keyDown(box, { key: "ArrowUp" });
    expect(box.value).toBe("y = 2");
    fireEvent.keyDown(box, { key: "ArrowUp" });
    expect(box.value).toBe("x = 1");
    fireEvent.keyDown(box, { key: "ArrowDown" });
    expect(box.value).toBe("y = 2");
  });
});
