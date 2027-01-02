import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { executeAction, executeActionFrom, getAction } from "@/platform/actions";
import { registerToolWindow } from "@/workbench/contributions";
import { InputDialogsHost } from "@/workbench/inputDialogs";
import { MessagesHost } from "@/workbench/messages";
import { installToolWindowActions } from "@/workbench/toolwindows/actions";
import {
  isToolWindowVisible,
  resetToolWindowLayout,
  showToolWindow,
  useToolWindowLayout,
} from "@/workbench/toolwindows/store";
import { ToolWindowStripe } from "@/workbench/toolwindows/ToolWindows";
import { activate } from ".";
import {
  _reloadMacros,
  recordStep,
  saveMacro,
  startRecording,
  stopRecording,
  STORAGE_KEY,
  useMacros,
  type MacroStep,
} from "./model";

const original: MacroStep[] = [{ kind: "text", text: "original" }];
const replacement: MacroStep[] = [{ kind: "text", text: "replacement" }];
const saved = () => useMacros.getState().saved;

describe("saving a macro recording", () => {
  let dispose: () => void;

  beforeEach(() => {
    localStorage.clear();
    _reloadMacros();
    saveMacro("Example", original);
    dispose = activate();
    render(
      <>
        <InputDialogsHost />
        <MessagesHost />
      </>,
    );
    act(() => {
      startRecording();
      replacement.forEach(recordStep);
      void executeAction("macro.stopRecording");
    });
  });

  afterEach(() => {
    cleanup();
    dispose();
  });

  function nameDialog() {
    return within(screen.getByRole("dialog", { name: "Enter Macro Name" }));
  }

  async function enterName(name: string) {
    const dialog = nameDialog();
    fireEvent.change(dialog.getByRole("textbox"), { target: { value: name } });
    await act(async () => void fireEvent.click(dialog.getByRole("button", { name: "OK" })));
  }

  it("keeps the original steps until the replacement is confirmed", async () => {
    await enterName(" Example ");
    expect(saved()).toEqual([{ name: "Example", steps: original }]);
    const prompt = within(screen.getByRole("dialog", { name: "Replace Macro?" }));
    expect(prompt.getByRole("button", { name: "Choose Another Name" })).toHaveFocus();
    await act(async () => void fireEvent.click(prompt.getByRole("button", { name: "Replace" })));
    _reloadMacros();
    expect(saved()).toEqual([{ name: "Example", steps: replacement }]);
  });

  it("can save under another name after declining to replace the original", async () => {
    await enterName("Example");
    await act(async () => void fireEvent.click(screen.getByRole("button", { name: "Choose Another Name" })));
    expect(nameDialog().getByRole("textbox")).toHaveValue("Example");
    await enterName("Another");
    expect(saved()).toEqual([
      { name: "Example", steps: original },
      { name: "Another", steps: replacement },
    ]);
  });

  it("cancels the save while keeping the last recording", async () => {
    await enterName("Example");
    await act(async () => void fireEvent.click(screen.getByRole("button", { name: "Cancel" })));
    _reloadMacros();
    expect(saved()).toEqual([{ name: "Example", steps: original }]);
    expect(useMacros.getState().last).toEqual(replacement);
    expect(screen.queryByRole("dialog")).toBeNull();
  });
});

describe("macros of a tool window", () => {
  const terminal = {
    id: "terminal",
    title: "Terminal",
    icon: "terminal",
    anchor: "bottom",
    component: () => null,
  } as const;
  let disposers: Array<() => void>;

  beforeEach(() => {
    localStorage.clear();
    _reloadMacros();
    resetToolWindowLayout();
    disposers = [installToolWindowActions(), registerToolWindow(terminal), activate()];
    render(<ToolWindowStripe side="left" windows={[terminal]} visible={useToolWindowLayout.getState().visible} />);
    showToolWindow("terminal");
  });

  afterEach(() => {
    cleanup();
    disposers.forEach((dispose) => dispose());
  });

  it.each([
    {
      recorded: "a click on its button hides it",
      run: () => fireEvent.click(screen.getByRole("button", { name: "Terminal" })),
      visibleAfterReplay: false,
    },
    {
      recorded: "its shortcut focuses it",
      run: () => void executeActionFrom("keyboard", "toolwindow.terminal"),
      visibleAfterReplay: true,
    },
  ])("replaying $recorded while it is open and not focused", async ({ run, visibleAfterReplay }) => {
    startRecording();
    run();
    expect(stopRecording()).toHaveLength(1);
    showToolWindow("terminal");
    const focusRequest = useToolWindowLayout.getState().focusRequest;

    await executeAction("macro.playBack");

    expect(isToolWindowVisible("terminal")).toBe(visibleAfterReplay);
    expect(useToolWindowLayout.getState().focusRequest !== focusRequest).toBe(visibleAfterReplay);
  });
});

describe("macros of another window", () => {
  let dispose: () => void;
  const other: MacroStep[] = [{ kind: "key", key: "Enter" }];

  /** Another window writes the shared storage; this one gets the event. */
  function otherWindowSaves(macros: { last: MacroStep[] | null; saved: { name: string; steps: MacroStep[] }[] }) {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(macros));
    window.dispatchEvent(new StorageEvent("storage", { key: STORAGE_KEY }));
  }

  beforeEach(() => {
    localStorage.clear();
    _reloadMacros();
    saveMacro("Mine", original);
    dispose = activate();
  });

  afterEach(() => dispose());

  it("keeps a macro saved in another window when this one saves its own", () => {
    otherWindowSaves({
      last: other,
      saved: [
        { name: "Mine", steps: original },
        { name: "Theirs", steps: other },
      ],
    });
    saveMacro("Second", replacement);
    _reloadMacros();
    expect(saved().map((m) => m.name)).toEqual(["Mine", "Theirs", "Second"]);
    expect(useMacros.getState().last).toEqual(other);
  });

  it("still replaces the confirmed macro when another window changed a different one", () => {
    const confirmed = saved()[0];
    otherWindowSaves({
      last: null,
      saved: [
        { name: "Mine", steps: original },
        { name: "Theirs", steps: other },
      ],
    });
    expect(saveMacro("Mine", replacement, confirmed)).toBe(true);
    // Changed over there after the question was asked: not the one confirmed.
    const stale = saved()[0];
    otherWindowSaves({ last: null, saved: [{ name: "Mine", steps: other }] });
    expect(saveMacro("Mine", replacement, stale)).toBe(false);
  });

  it("takes in a macro saved elsewhere before this window started listening", () => {
    dispose();
    localStorage.setItem(STORAGE_KEY, JSON.stringify({ last: null, saved: [{ name: "Theirs", steps: other }] }));
    dispose = activate();
    expect(getAction("macros.play.Theirs")).toBeDefined();
  });

  it("does not bring back a macro deleted in another window", () => {
    otherWindowSaves({ last: null, saved: [] });
    saveMacro("Second", replacement);
    _reloadMacros();
    expect(saved().map((m) => m.name)).toEqual(["Second"]);
  });

  it("offers the other window's macros as actions and drops the ones it renamed", () => {
    otherWindowSaves({ last: null, saved: [{ name: "Renamed", steps: original }] });
    expect(getAction("macros.play.Renamed")).toBeDefined();
    expect(getAction("macros.play.Mine")).toBeUndefined();
  });

  it("goes on recording while another window saves a macro", () => {
    startRecording();
    replacement.forEach(recordStep);
    otherWindowSaves({ last: other, saved: [{ name: "Theirs", steps: other }] });
    expect(useMacros.getState().recording).toEqual(replacement);
  });

  it("ignores other storage keys and stops listening when the feature is off", () => {
    localStorage.setItem(STORAGE_KEY, JSON.stringify({ last: null, saved: [] }));
    window.dispatchEvent(new StorageEvent("storage", { key: "unrelated" }));
    expect(saved().map((m) => m.name)).toEqual(["Mine"]);
    dispose();
    window.dispatchEvent(new StorageEvent("storage", { key: STORAGE_KEY }));
    expect(saved().map((m) => m.name)).toEqual(["Mine"]);
  });
});
