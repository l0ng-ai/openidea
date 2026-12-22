import { fireEvent, render, screen } from "@testing-library/react";
import { useState } from "react";
import { expect, it, vi } from "vitest";
import { finishedSubagents, type SubagentEntry } from "../model";
import { FinishedSubagents } from "./FinishedSubagents";

it("expands the chip and opens a finished conversation in latest-first order", () => {
  const older: SubagentEntry = {
    type: "subagent",
    id: "parser",
    status: "done",
    title: "Reviewer",
    description: "Review the parser",
    endedMs: 1,
    startedMs: null,
    prompt: null,
    reply: null,
    activity: null,
    error: null,
    tools: 0,
    cancellable: false,
  };
  const newer = { ...older, id: "tests", title: "Test runner", description: null, endedMs: 2 };
  const onOpen = vi.fn();
  function List() {
    const [expanded, setExpanded] = useState(false);
    return (
      <FinishedSubagents
        expanded={expanded}
        onToggle={() => setExpanded(!expanded)}
        agents={finishedSubagents([older, newer])}
        onOpen={onOpen}
      />
    );
  }
  render(<List />);
  const chip = screen.getByRole("button", { name: "Subagents · 2 finished" });
  expect(chip).toHaveAttribute("aria-expanded", "false");
  expect(screen.getAllByRole("button")).toEqual([chip]);
  fireEvent.click(chip);
  expect(chip).toHaveAttribute("aria-expanded", "true");
  const rows = screen.getAllByRole("button").slice(1);
  expect(rows[0]).toHaveTextContent("Test runner");
  expect(rows[0]?.textContent?.match(/Test runner/g)).toHaveLength(1);
  expect(rows[1]).toHaveTextContent("Review the parserReviewer");
  fireEvent.click(rows[0]!);
  expect(onOpen).toHaveBeenCalledWith("tests");
});
