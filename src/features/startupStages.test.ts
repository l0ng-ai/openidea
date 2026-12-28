/**
 * What holds between the two stages of a launch, with the real features: the first-interaction
 * ones are active while the rest are still loading.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { registerAction } from "@/platform/actions";
import { dispatchAfterFeatureStages } from "@/platform/dispatcherStages";
import { useKeymap } from "@/platform/keymap";
import { featuresReady, interactiveFeaturesReady } from "@/platform/startupReadiness";
import { activateFeaturesInStages } from "./index";

// The terminal's key handler needs a session under the key: one lives in the `.xterm` element.
const terminal = vi.hoisted(() => ({
  session: {
    hasSelection: false,
    tracksMouse: false,
    hasRecognisedCommand: false,
    completion: { key: () => false, open: () => false },
    send: vi.fn(),
    clear: vi.fn(),
  },
}));
vi.mock("./terminal/loader", async (original) => ({
  ...(await original<typeof import("./terminal/loader")>()),
  terminalRuntime: () => ({
    sessionFromElement: (el: Element | null) => (el?.closest?.(".xterm") ? terminal.session : null),
    cliSessionFromElement: () => undefined,
    isCliSession: () => false,
    unbindTerminals: () => {},
  }),
}));

const initialKeymap = useKeymap.getState();
let cleanups: Array<() => void> = [];

afterEach(() => {
  cleanups.forEach((d) => d());
  cleanups = [];
});

describe("split feature activation", () => {
  const starts: Array<() => void> = [];
  let dispose: () => void = () => {};
  let stopDispatcher: () => void = () => {};
  let restStarted = false;
  /** The first frame's settle time is over: the other features load. Once. */
  const startRest = () => {
    if (restStarted) return;
    restStarted = true;
    starts[1]!();
  };

  beforeAll(async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    dispose = activateFeaturesInStages({
      interactive: (run) => {
        starts.push(run);
        return () => {};
      },
      background: (run) => {
        starts.push(run);
        return () => {};
      },
    });
    // For the whole file: the dispatcher follows both stages.
    stopDispatcher = dispatchAfterFeatureStages(() => {});
    // The first frame is painted: the first-interaction features load.
    starts[0]!();
    await interactiveFeaturesReady();
  });

  afterAll(() => {
    cleanups.forEach((d) => d());
    cleanups = [];
    stopDispatcher();
    dispose();
    useKeymap.setState(initialKeymap);
    vi.restoreAllMocks();
  });

  it("keeps a shortcut for a feature that is still loading until that feature is in", async () => {
    // Pressed now, for an action a later feature registers (Terminal, Commit and Run do).
    useKeymap.setState({ ...initialKeymap, overrides: { "test.laterFeatureAction": ["F15"] } });
    const run = vi.fn();
    const delivered = vi.fn();
    window.addEventListener("keydown", delivered);
    cleanups.push(() => window.removeEventListener("keydown", delivered));
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "F15", code: "F15", bubbles: true, cancelable: true }));
    await new Promise((r) => setTimeout(r, 20));
    expect(run).not.toHaveBeenCalled();
    expect(delivered).not.toHaveBeenCalled();
    // The rest of the features load; one of them registers the action.
    startRest();
    cleanups.push(registerAction({ id: "test.laterFeatureAction", title: "Later", run }));
    await featuresReady();
    await vi.waitFor(() => expect(run).toHaveBeenCalledOnce());
    expect(delivered).not.toHaveBeenCalled();
  });

  it("lets the terminal's key handler run ahead of the dispatcher once all features are in", async () => {
    startRest();
    await featuresReady();
    // What the keymap would do with the key in a terminal, given the dispatcher's order.
    const seen: string[] = [];
    useKeymap.setState({
      ...initialKeymap,
      preset: "intellij-macos",
      overrides: { "test.ideAction": ["Meta+K"] },
    });
    cleanups.push(
      registerAction({
        id: "test.ideAction",
        title: "IDE",
        run: () => void seen.push("IDE action"),
      }),
    );
    const xterm = document.createElement("div");
    xterm.className = "xterm";
    const field = document.createElement("textarea");
    xterm.appendChild(field);
    document.body.appendChild(xterm);
    cleanups.push(() => xterm.remove());
    const event = new KeyboardEvent("keydown", {
      key: "k",
      code: "KeyK",
      metaKey: true,
      bubbles: true,
      cancelable: true,
    });
    field.dispatchEvent(event);
    expect(terminal.session.clear).toHaveBeenCalledOnce();
    expect(event.defaultPrevented).toBe(true);
    expect(seen).toEqual([]);
  });
});
