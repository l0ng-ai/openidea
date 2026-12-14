import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { registerActions } from "@/platform/actions";
import { Composer } from "./Composer";
import { updateComposer } from "./store";

const KEY = "composer-optimize-test";
let dispose: (() => void) | undefined;

/** Stands in for the app's Optimize Prompt action, which the composer's button runs. */
function registerOptimize(run = vi.fn()) {
  dispose = registerActions([{ id: "agents.optimizePrompt", title: "Optimize Prompt", icon: "optimize-prompt", run }]);
  return run;
}

function renderComposer() {
  render(
    <Composer
      id={KEY}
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
  updateComposer(KEY, { text: "" });
  dispose?.();
  dispose = undefined;
});

describe("composer optimize prompt", () => {
  it("runs the action for this composer's draft", async () => {
    const run = registerOptimize();
    updateComposer(KEY, { text: "add logout" });
    renderComposer();
    fireEvent.click(screen.getByRole("button", { name: "Optimize Prompt" }));
    await waitFor(() => expect(run).toHaveBeenCalledTimes(1));
    expect(run).toHaveBeenCalledWith(expect.objectContaining({ arg: KEY }));
  });

  it("is disabled while the draft is empty", () => {
    registerOptimize();
    renderComposer();
    expect(screen.getByRole("button", { name: "Optimize Prompt" })).toBeDisabled();
  });

  it("is disabled while the composer is read-only", () => {
    registerOptimize();
    updateComposer(KEY, { text: "add logout" });
    render(
      <Composer
        id={KEY}
        placeholder="Reply"
        root="/p"
        projectRoot="/p"
        commands={[]}
        history={[]}
        config={[]}
        readOnly
        onSubmit={vi.fn()}
      />,
    );
    expect(screen.getByRole("button", { name: "Optimize Prompt" })).toBeDisabled();
  });
});
