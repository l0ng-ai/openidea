import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { getAction } from "@/platform/actions";
import { setContext } from "@/platform/context";
import { spanStyle } from "@/ui/ansi";
import { ConsoleView } from "./ConsoleView";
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
