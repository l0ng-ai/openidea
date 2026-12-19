import { describe, expect, it } from "vitest";
import { render } from "@testing-library/react";
import { Toast } from "./Feedback";

describe("Toast", () => {
  it("renders the default level icon without a corner badge when no custom icon is given", () => {
    const { container } = render(
      <>
        <Toast level="info" title="Info" />
        <Toast level="warning" title="Warning" />
        <Toast level="error" title="Error" />
      </>,
    );
    const toasts = container.querySelectorAll("[data-level]");
    expect(toasts).toHaveLength(3);
    expect(toasts[0]!.querySelector("svg")?.getAttribute("class")).toContain("level-info");
    expect(toasts[1]!.querySelector("svg")?.getAttribute("class")).toContain("level-warning");
    expect(toasts[2]!.querySelector("svg")?.getAttribute("class")).toContain("level-error");
    expect(container.querySelectorAll("[data-level-badge]")).toHaveLength(0);
  });

  it("overlays the level's mini severity icon at the top-right corner when a custom icon is given", () => {
    const { container } = render(
      <>
        <Toast level="info" icon="agent-copilot" title="Copilot finished" />
        <Toast level="warning" icon="agent-claude" title="Claude warning" />
        <Toast level="error" icon="agent-codex" title="Codex failed" />
        <Toast level="success" icon="agent-gemini" title="Gemini succeeded" />
      </>,
    );
    const toasts = container.querySelectorAll("[data-level]");
    expect(toasts).toHaveLength(4);
    const expectedLevels = ["info", "warning", "error", "success"] as const;
    for (let i = 0; i < expectedLevels.length; i++) {
      const toast = toasts[i]!;
      const primarySvg = toast.querySelector("svg");
      expect(primarySvg?.getAttribute("class") ?? "").not.toMatch(/level-(info|success|warning|error)/);
      const badge = toast.querySelector("[data-level-badge]");
      expect(badge).toHaveAttribute("data-level-badge", expectedLevels[i]);
      expect(badge?.querySelector("svg")).not.toBeNull();
    }
  });
});
