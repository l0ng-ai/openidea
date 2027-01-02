import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { registerActions } from "@/platform/actions";
import { useProject } from "@/platform/project";
import { Composer } from "./Composer";
import { updateComposer } from "./store";

const optimization = {
  provider: "codex",
  config: ["model", "mode"].map((category) => {
    const value = category === "model" ? "smart" : "read-only";
    return {
      id: category,
      category,
      name: category,
      description: null,
      current: value,
      values: [{ value, name: value, description: null }],
      via: "option" as const,
    };
  }),
};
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
      optimization={optimization}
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
  useProject.setState({ settings: null });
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

  it("explains why a provider without read-only mode is disabled", () => {
    registerOptimize();
    updateComposer(KEY, { text: "add logout" });
    render(
      <Composer
        id={KEY}
        optimization={{ ...optimization, config: optimization.config.slice(0, 1) }}
        placeholder="Reply"
        root="/p"
        projectRoot="/p"
        commands={[]}
        history={[]}
        config={[]}
        onSubmit={vi.fn()}
      />,
    );
    expect(
      screen.getByRole("button", { name: "Optimize Prompt requires an agent with a read-only mode" }),
    ).toBeDisabled();
  });

  it("is hidden when Settings › Agents › General turns it off", () => {
    registerOptimize();
    updateComposer(KEY, { text: "add logout" });
    useProject.setState({ settings: { agents: { optimizePromptButton: false } } as never });
    renderComposer();
    expect(screen.queryByRole("button", { name: "Optimize Prompt" })).toBeNull();
  });

  it("is disabled while the composer is read-only", () => {
    registerOptimize();
    updateComposer(KEY, { text: "add logout" });
    render(
      <Composer
        id={KEY}
        optimization={optimization}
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
