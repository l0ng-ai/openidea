import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { AgentConfigOption } from "@/bindings";
import { Composer } from "./Composer";
import { PLAN_MODE_PROMPT, planModeChoice, toPrompt } from "./composerModel";
import { composerDraft, updateComposer } from "./store";

const KEY = "composer-plan-test";

function modeOption(category: string, values: string[], current: string): AgentConfigOption {
  return {
    id: category === "mode" ? "mode" : "collaboration_mode",
    name: category === "mode" ? "Mode" : "Collaboration mode",
    description: null,
    category,
    current,
    via: "option",
    values: values.map((value) => ({ value, name: value, description: null })),
  };
}

function renderComposer(config: AgentConfigOption[], onConfig = vi.fn()) {
  render(
    <Composer
      id={KEY}
      placeholder="Reply"
      root="/p"
      projectRoot="/p"
      commands={[]}
      history={[]}
      config={config}
      onConfig={onConfig}
      onSubmit={vi.fn()}
    />,
  );
  return onConfig;
}

afterEach(() => {
  cleanup();
  updateComposer(KEY, { text: "", planMode: false });
});

describe("composer plan mode", () => {
  it("finds Plan in either mode or collaboration mode configs", () => {
    const mode = modeOption("mode", ["default", "plan"], "default");
    expect(planModeChoice([mode])?.value).toBe("plan");
    const collaboration = modeOption("collaboration_mode", ["default", "plan"], "default");
    expect(planModeChoice([collaboration])?.value).toBe("plan");
    expect(planModeChoice([modeOption("mode", ["default", "acceptEdits"], "default")])).toBeNull();
  });

  it("turns plan mode on from the Add Context menu", () => {
    const onConfig = renderComposer([modeOption("mode", ["default", "plan"], "default")]);
    fireEvent.click(screen.getByRole("button", { name: "Add Context" }));
    fireEvent.click(screen.getByRole("menuitemcheckbox", { name: /^Plan/ }));
    expect(onConfig).toHaveBeenCalledWith("mode", "plan");
  });

  it("uses a prompt-level plan mode when the agent has no native plan option", () => {
    renderComposer([modeOption("mode", ["default", "acceptEdits"], "default")]);
    fireEvent.click(screen.getByRole("button", { name: "Add Context" }));
    fireEvent.click(screen.getByRole("menuitemcheckbox", { name: /^Plan/ }));
    expect(composerDraft(KEY).planMode).toBe(true);
    expect(screen.getByRole("button", { name: "Turn off plan mode" })).toBeInTheDocument();
    updateComposer(KEY, { text: "add logout" });
    expect(toPrompt(composerDraft(KEY)).text).toBe(`${PLAN_MODE_PROMPT}\n\nadd logout`);

    fireEvent.click(screen.getByRole("button", { name: "Turn off plan mode" }));
    expect(composerDraft(KEY).planMode).toBe(false);
    expect(toPrompt(composerDraft(KEY)).text).toBe("add logout");
    expect(screen.queryByRole("button", { name: "Turn off plan mode" })).toBeNull();
  });

  it("shows Turn off plan mode while active and restores the previous mode", () => {
    function Harness() {
      const [config, setConfig] = useState([modeOption("mode", ["default", "acceptEdits", "plan"], "acceptEdits")]);
      return (
        <>
          <span data-testid="mode">{config[0]!.current}</span>
          <Composer
            id={KEY}
            placeholder="Reply"
            root="/p"
            projectRoot="/p"
            commands={[]}
            history={[]}
            config={config}
            onConfig={(id, value) =>
              setConfig((options) =>
                options.map((option) => (option.id === id ? { ...option, current: value } : option)),
              )
            }
            onSubmit={vi.fn()}
          />
        </>
      );
    }
    render(<Harness />);
    expect(screen.queryByRole("button", { name: "Turn off plan mode" })).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Add Context" }));
    fireEvent.click(screen.getByRole("menuitemcheckbox", { name: /^Plan/ }));
    expect(screen.getByTestId("mode")).toHaveTextContent("plan");
    expect(screen.getByRole("button", { name: "Turn off plan mode" })).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Turn off plan mode" }));
    expect(screen.getByTestId("mode")).toHaveTextContent("acceptEdits");
    expect(screen.queryByRole("button", { name: "Turn off plan mode" })).toBeNull();
  });
});
