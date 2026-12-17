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

  it("shows a custom icon cleanly on info/success and adds a corner severity dot on warning/error", () => {
    const { container } = render(
      <>
        <Toast level="info" icon="agent-copilot" title="Copilot finished" />
        <Toast level="success" icon="agent-claude" title="Claude succeeded" />
        <Toast level="warning" icon="agent-gemini" title="Gemini warning" />
        <Toast level="error" icon="agent-codex" title="Codex failed" />
      </>,
    );
    const toasts = container.querySelectorAll("[data-level]");
    expect(toasts).toHaveLength(4);
    for (const toast of toasts) {
      const svgClass = toast.querySelector("svg")?.getAttribute("class") ?? "";
      expect(svgClass).not.toMatch(/level-(info|success|warning|error)/);
    }
    expect(toasts[0]!.querySelector("[data-level-badge]")).toBeNull();
    expect(toasts[1]!.querySelector("[data-level-badge]")).toBeNull();
    expect(toasts[2]!.querySelector("[data-level-badge]")).toHaveAttribute("data-level-badge", "warning");
    expect(toasts[3]!.querySelector("[data-level-badge]")).toHaveAttribute("data-level-badge", "error");
  });
});
