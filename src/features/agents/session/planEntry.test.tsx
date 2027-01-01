import type { AgentEntry, AgentPlanItem, AgentTask } from "@/bindings";
import { iconMarkup } from "@/ui";
import { fireEvent, render, screen, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import styles from "../Session.module.css";
import { useAgents } from "../store";
import { Stream } from "./Stream";
import { PlanEntry, PlanList } from "./toolEntries";

function makeTask(overrides: Partial<AgentTask> = {}): AgentTask {
  return {
    id: "t1",
    title: "Test task",
    provider: "claude",
    cwd: "/repo",
    status: "idle",
    isolation: "local",
    branch: "main",
    base: "main",
    error: null,
    createdMs: 1,
    updatedMs: 1,
    config: [],
    queue: [],
    ...overrides,
  } as AgentTask;
}

const sampleItems: AgentPlanItem[] = [
  { content: "Inspect backend", status: "completed" },
  { content: "Update UI", status: "in_progress" },
  { content: "Run tests", status: "pending" },
];

const sampleGoal = "Ship the goal view";

beforeEach(() => {
  useAgents.setState({ changes: new Map(), providers: [] });
  vi.restoreAllMocks();
});

describe("PlanEntry and PlanList", () => {
  it("renders a collapsed single-line summary and expands to show all steps", () => {
    render(<PlanEntry items={sampleItems} />);

    const summary = screen.getByText("Plan 1/3").closest("summary")!;
    expect(summary).toHaveTextContent("Update UI");
    expect(screen.queryByText("Inspect backend")).not.toBeInTheDocument();
    expect(screen.queryByText("Run tests")).not.toBeInTheDocument();

    fireEvent.click(summary);
    expect(screen.getByText("Inspect backend")).toBeInTheDocument();
    expect(screen.getByText("Run tests")).toBeInTheDocument();
  });

  it("shows the plan's goal in the summary and above the steps", () => {
    const goal = "Ship the goal view";
    render(<PlanEntry items={sampleItems} explanation={goal} />);

    const summary = screen.getByText("Plan 1/3").closest("summary")!;
    expect(summary).toHaveTextContent(goal);
    expect(summary).not.toHaveTextContent("Update UI");

    fireEvent.click(summary);
    const heading = screen.getByText(goal, { selector: `.${styles.planGoal}` });
    expect(heading).toHaveClass(styles.planGoal!);
    expect(heading.parentElement?.firstElementChild).toBe(heading);
    expect(heading.parentElement).toContainElement(screen.getByText("Inspect backend"));
  });

  it("renders the goal in the shared plan list, as the activity drawer does", () => {
    const goal = "Ship the goal view";
    render(<PlanList items={sampleItems} explanation={goal} />);

    const heading = screen.getByText(goal, { selector: `.${styles.planGoal}` });
    expect(heading).toBeInTheDocument();
    expect(heading.nextElementSibling).toHaveTextContent("Inspect backend");
  });

  it("uses check, step-active and step-pending icons for step statuses", () => {
    const { container } = render(<PlanList items={sampleItems} />);
    const items = [...container.querySelectorAll(`.${styles.planItem}`)];
    expect(items).toHaveLength(3);
    expect(items[0]).toHaveClass(styles.planDone!);
    expect(items[1]).toHaveClass(styles.planCurrent!);
    const svgs = items.map((item) => item.querySelector("svg"));
    expect(svgs[0]).toHaveClass(styles.planStepDone!);
    expect(svgs[1]).toHaveClass(styles.planStepActive!);
    const expected = (name: "check" | "step-active" | "step-pending") => {
      const host = document.createElement("div");
      host.innerHTML = iconMarkup(name)!;
      return host.querySelector("svg")!.innerHTML;
    };
    expect(svgs[0]?.innerHTML).toBe(expected("check"));
    expect(svgs[1]?.innerHTML).toBe(expected("step-active"));
    expect(svgs[2]?.innerHTML).toBe(expected("step-pending"));
  });

  it("keeps an opened plan expanded when a new tool call moves it into a process run", () => {
    const plan: AgentEntry = { type: "plan", items: sampleItems };
    const tool: AgentEntry = {
      type: "tool",
      id: "read",
      kind: "read",
      title: "Read fixture",
      status: "completed",
      locations: [],
      output: null,
      diffs: [],
    };
    const task = makeTask();
    const stream = (entries: AgentEntry[]) => (
      <Stream
        task={task}
        revision={entries.length}
        entries={entries}
        loadError={null}
        subagent={null}
        fontZoom={0}
        drafts={{ current: new Map() }}
        finding={false}
        findFocus={0}
        onCloseFind={() => {}}
        onOpenSubagent={() => {}}
      />
    );
    const { rerender } = render(stream([plan]));
    fireEvent.click(screen.getByText("Plan 1/3").closest("summary")!);
    expect(screen.getByText("Inspect backend")).toBeInTheDocument();

    rerender(stream([plan, tool]));
    fireEvent.click(screen.getByText("1/3 steps").closest("summary")!);
    const planDetails = screen.getByText("Plan 1/3").closest("details")!;
    expect(planDetails).toHaveAttribute("open");
    expect(within(planDetails).getByText("Inspect backend")).toBeInTheDocument();
  });

  it("folds plan updates inside a process run and keeps step progress on the run summary", () => {
    const entries: AgentEntry[] = [
      { type: "user", text: "Fix it", attachments: [], images: [], sentMs: 1000, steered: false },
      {
        type: "tool",
        id: "t1",
        kind: "read",
        title: "Read src/a.ts",
        status: "completed",
        locations: [],
        output: null,
        diffs: [],
      },
      { type: "plan", items: sampleItems, explanation: sampleGoal },
      {
        type: "tool",
        id: "t2",
        kind: "execute",
        title: "pnpm test",
        status: "completed",
        locations: [],
        output: null,
        diffs: [],
      },
      { type: "agent", text: "All done" },
    ];
    render(
      <Stream
        task={makeTask()}
        revision={0}
        entries={entries}
        loadError={null}
        subagent={null}
        fontZoom={0}
        drafts={{ current: new Map() }}
        finding={false}
        findFocus={0}
        onCloseFind={() => {}}
        onOpenSubagent={() => {}}
      />,
    );

    const runSummary = screen.getByText("1/3 steps").closest("summary")!;
    expect(screen.queryByText("Plan 1/3")).not.toBeInTheDocument();

    fireEvent.click(runSummary);
    const planSummary = screen.getByText("Plan 1/3").closest("summary")!;
    expect(planSummary).toHaveTextContent(sampleGoal);

    fireEvent.click(planSummary);
    const planDetails = planSummary.parentElement!;
    expect(within(planDetails).getByText(sampleGoal, { selector: `.${styles.planGoal}` })).toBeInTheDocument();
    expect(within(planDetails).getByText("Inspect backend")).toBeInTheDocument();
    expect(within(planDetails).getByText("Run tests")).toBeInTheDocument();
  });
});
