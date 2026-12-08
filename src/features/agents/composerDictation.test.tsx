import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { registerActions } from "@/platform/actions";
import { useProject } from "@/platform/project";
import { Composer } from "./Composer";

let dispose: (() => void) | undefined;

/** Stands in for the app's Edit › Start Dictation, which the composer's button runs. */
function registerDictation(enabled = true) {
  const run = vi.fn();
  dispose = registerActions([
    { id: "edit.startDictation", title: "Start Dictation", icon: "microphone", enabled: () => enabled, run },
  ]);
  return run;
}

function renderComposer() {
  render(
    <Composer
      id="composer-dictation-test"
      placeholder="Reply"
      root="/p"
      projectRoot="/p"
      commands={[]}
      history={[]}
      config={[]}
      onSubmit={vi.fn()}
    />,
  );
}

afterEach(() => {
  cleanup();
  useProject.setState({ settings: null });
  dispose?.();
  dispose = undefined;
});

describe("composer dictation", () => {
  it("puts the caret in the prompt and starts dictation", async () => {
    const run = registerDictation();
    renderComposer();
    const box = screen.getByRole("textbox", { name: "Message" });
    fireEvent.click(screen.getByRole("button", { name: "Start Dictation" }));
    await waitFor(() => expect(run).toHaveBeenCalledTimes(1));
    expect(box.contains(document.activeElement)).toBe(true);
  });

  it("has no button where the system has no dictation", () => {
    registerDictation(false);
    renderComposer();
    expect(screen.queryByRole("button", { name: "Start Dictation" })).toBeNull();
  });

  it("has no button when Settings › Agents › General hides it", () => {
    registerDictation();
    useProject.setState({ settings: { agents: { dictationButton: false } } as never });
    renderComposer();
    expect(screen.queryByRole("button", { name: "Start Dictation" })).toBeNull();
  });

  it("has no button without the action", () => {
    renderComposer();
    expect(screen.queryByRole("button", { name: "Start Dictation" })).toBeNull();
  });
});
