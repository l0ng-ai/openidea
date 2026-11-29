import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { executeAction, getAction, isActionKeyEnabled } from "@/platform/actions";
import { getContext, setContext } from "@/platform/context";
import { IDEA_ACTIONS } from "@/platform/ideaActions";
import { intellijMacos } from "@/platform/keymaps/intellij-macos";
import { intellijWindows } from "@/platform/keymaps/intellij-windows";
import { registerHistoryActions } from "../historyActions";

let unregister: (() => void) | undefined;
const originalContext = getContext();

beforeEach(() => {
  setContext("vcsAvailable", true);
  setContext("activeToolWindow", "git");
  document.body.innerHTML = `
    <div data-vcs-log-filters><input aria-label="Filter by message" /></div>
    <div data-vcs-log-filters data-active>
      <button type="button">Branch</button>
      <input aria-label="Filter by message" />
    </div>
    <div data-vcs-log-commits data-active tabindex="0"></div>
  `;
  unregister = registerHistoryActions();
});

afterEach(() => {
  unregister?.();
  unregister = undefined;
  setContext("vcsAvailable", originalContext.vcsAvailable);
  setContext("activeToolWindow", originalContext.activeToolWindow);
  document.body.replaceChildren();
});

describe("Focus Text Filter", () => {
  it("maps IDEA's action and binds Ctrl+L only inside Git Log or File History", () => {
    const action = getAction("vcs.log.focusTextFilter")!;
    expect(action).toMatchObject({ title: "Focus Text Filter", category: "Git Log", keyWhen: expect.any(String) });
    expect(IDEA_ACTIONS["Vcs.Log.FocusTextFilter"]).toBe("vcs.log.focusTextFilter");
    expect(intellijWindows[action.id]).toEqual(["Ctrl+L"]);
    expect(intellijMacos[action.id]).toEqual(["Ctrl+L"]);
    expect(isActionKeyEnabled(action, { vcsAvailable: true, activeToolWindow: "git" })).toBe(true);
    expect(isActionKeyEnabled(action, { vcsAvailable: true, activeToolWindow: "editor", vcsLogFocus: true })).toBe(
      true,
    );
    expect(isActionKeyEnabled(action, { vcsAvailable: true, activeToolWindow: "editor", editorTextFocus: true })).toBe(
      false,
    );
    // A popup over the log (Find, a filter menu) keeps its own Ctrl+L.
    expect(isActionKeyEnabled(action, { vcsAvailable: true, activeToolWindow: "git", popupOpen: true })).toBe(false);
  });

  it("focuses the active log's message filter from outside its toolbar", async () => {
    const commits = document.querySelector<HTMLElement>("[data-vcs-log-commits][data-active]")!;
    commits.focus();
    await executeAction("vcs.log.focusTextFilter");
    expect(document.activeElement).toBe(
      document.querySelector("[data-vcs-log-filters][data-active] [aria-label='Filter by message']"),
    );
  });

  it("returns to the active commit list when focus is inside the filters toolbar", async () => {
    const button = document.querySelector<HTMLButtonElement>("[data-vcs-log-filters][data-active] button")!;
    button.focus();
    await executeAction("vcs.log.focusTextFilter");
    expect(document.activeElement).toBe(document.querySelector("[data-vcs-log-commits][data-active]"));
  });

  it("does nothing when no log view is active", async () => {
    document.body.replaceChildren();
    await executeAction("vcs.log.focusTextFilter");
    expect(document.activeElement).toBe(document.body);
  });
});
