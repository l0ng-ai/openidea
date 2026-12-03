import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, createEvent, fireEvent, render, screen } from "@testing-library/react";
import { registerAction } from "@/platform/actions";
import { TEXT_WHEN } from "@/editor/core/actions";
import { clearContext, setContext } from "@/platform/context";
import type { Settings } from "@/platform/ipc";
import { useProject } from "@/platform/project";

const savedProject = useProject.getState();
const offs: Array<() => void> = [];

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
});

afterEach(() => {
  offs
    .splice(0)
    .reverse()
    .forEach((f) => f());
  clearContext("editorTextFocus");
  useProject.setState(savedProject);
});

describe("main toolbar action buttons", () => {
  it("keep the editor's focus on mousedown, so a text action's click still runs", async () => {
    const run = vi.fn();
    offs.push(registerAction({ id: "test.foldAll", title: "Collapse All", when: TEXT_WHEN, run }));
    act(() =>
      useProject.setState({
        project: { root: "/work/fold", name: "fold-demo", trusted: true, isGit: false, settings: {} },
        settings: {
          appearance: { mainToolbar: { left: ["action:test.foldAll"], right: [], hidden: [] } },
        } as unknown as Settings,
      }),
    );
    const { Workbench } = await import("./Workbench");
    const { unmount } = render(<Workbench />);
    const button = await screen.findByRole("button", { name: "Collapse All" });
    // The editor is focused when the user presses the toolbar button. A press that
    // moves focus blurs the editor, and the action's `editorTextFocus` guard then
    // rejects the click: the button silently does nothing.
    setContext("editorTextFocus", true);
    const down = createEvent.mouseDown(button);
    fireEvent(button, down);
    expect(down.defaultPrevented).toBe(true);
    fireEvent.click(button);
    expect(run).toHaveBeenCalledTimes(1);
    unmount();
    useProject.setState({ project: null });
  });
});
