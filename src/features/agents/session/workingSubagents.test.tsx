import { describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import type { SubagentEntry } from "../model";
import { WorkingSubagents } from "./toolEntries";

const running: SubagentEntry = {
  type: "subagent",
  id: "agent-1",
  title: "Explorer",
  description: null,
  status: "running",
  error: null,
  prompt: null,
  reply: null,
  tools: 0,
  activity: null,
  startedMs: null,
  endedMs: null,
  cancellable: false,
};

describe("WorkingSubagents", () => {
  it("distinguishes tasks of the same type and shows their full descriptions in tooltips", () => {
    const description = "Trace how a remote session restores its workspace after reconnecting";
    const entries = [
      { ...running, description, activity: "Reading session state" },
      { ...running, id: "agent-2", description: "Inspect startup" },
    ];
    render(<WorkingSubagents entries={entries} onOpen={vi.fn()} />);

    const [restore, startup] = screen.getAllByRole("button");
    expect(restore).toHaveAccessibleName(new RegExp(description + "\\s*Explorer$"));
    expect(startup).toHaveAccessibleName(/Inspect startup\s*Explorer$/);
    expect(restore).toHaveAttribute("title", description + "\nReading session state");
    expect(startup).toHaveAttribute("title", "Inspect startup");
  });

  it.each([
    { title: "Explorer", description: null, activity: "Reading files", label: "Explorer" },
    { title: "Explorer", description: "Explorer", activity: null, label: "Explorer" },
    { title: null, description: null, activity: null, label: "Subagent" },
  ])(
    "shows a single label for title=$title and description=$description",
    ({ title, description, activity, label }) => {
      render(<WorkingSubagents entries={[{ ...running, title, description, activity }]} onOpen={vi.fn()} />);

      const chip = screen.getByRole("button");
      expect(chip.textContent).toBe(label);
      expect(chip.getAttribute("title")).toBe(description ?? activity);
    },
  );
});
