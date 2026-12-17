import type { AgentEntry } from "@/bindings";
import { provideEditorService, type EditorService } from "@/workbench/contributions";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PLAN_MODE_PROMPT } from "./composerModel";
import { PLAN_KIND, planKey } from "./model";
import { currentPlanDocument, isPlanFilePath, latestPlanDocument, openTaskPlan } from "./planDocument";

const user = (text: string): AgentEntry => ({
  type: "user",
  text,
  attachments: [],
  images: [],
  sentMs: 1,
  doneMs: 2,
  steered: false,
});

const tool = (title: string, path: string): AgentEntry => ({
  type: "tool",
  id: "t",
  title,
  kind: "edit",
  status: "completed",
  locations: [path],
  output: null,
  diffs: [],
});

afterEach(() => {
  provideEditorService(undefined);
});

describe("plan documents", () => {
  it("recognizes plan files across agents and ignores other markdown", () => {
    expect(isPlanFilePath("/Users/dev/.qoder/plans/plan.md")).toBe(true);
    expect(isPlanFilePath("/home/dev/.qoder-cn/plans/plan.md")).toBe(true);
    expect(isPlanFilePath("C:\\Users\\dev\\.qoder\\plans\\plan.md")).toBe(true);
    expect(isPlanFilePath("/home/dev/.claude/plans/refactor.md")).toBe(true);
    expect(isPlanFilePath("/home/dev/.codex/plans/fix-tests.md")).toBe(true);
    expect(isPlanFilePath("/repo/.cursor/plans/feature.md")).toBe(true);
    expect(isPlanFilePath("/repo/plans/release.md")).toBe(true);
    expect(isPlanFilePath("/home/dev/.codex/plan.md")).toBe(true);
    expect(isPlanFilePath("/repo/docs/plan.md")).toBe(false);
    expect(isPlanFilePath("/repo/README.md")).toBe(false);
  });

  it("finds the plan file written in the latest turn", () => {
    const entries = [
      user("Update dependencies"),
      tool("Write /Users/dev/.qoder/plans/plan.md", "/Users/dev/.qoder/plans/plan.md"),
      { type: "agent", text: "Plan ready" } as AgentEntry,
    ];
    const doc = currentPlanDocument(entries);
    expect(doc).toMatchObject({ path: "/Users/dev/.qoder/plans/plan.md", hasPlanFile: true });
  });

  it("uses the prompt-level plan reply when no plan file was written", () => {
    const entries = [
      user(`${PLAN_MODE_PROMPT}\n\nUpdate README`),
      { type: "agent", text: "# Plan\n\n1. Edit README." } as AgentEntry,
    ];
    const doc = currentPlanDocument(entries);
    expect(doc?.path).toBeNull();
    expect(doc?.fromPlanPrompt).toBe(true);
    expect(doc?.markdown).toContain("1. Edit README.");
  });

  it("does not treat the latest normal turn as a plan", () => {
    const entries = [user("Explain"), { type: "agent", text: "Here is an explanation." } as AgentEntry];
    expect(currentPlanDocument(entries)).toBeNull();
  });

  it("reopens the most recent plan after a later normal turn", () => {
    const entries = [
      user(`${PLAN_MODE_PROMPT}\n\nMake a plan`),
      { type: "agent", text: "# Plan\n\nStep one." } as AgentEntry,
      user("Explain the result"),
      { type: "agent", text: "The result is fine." } as AgentEntry,
    ];
    expect(latestPlanDocument(entries)?.markdown).toContain("Step one.");
  });

  it("opens the Plan tab with the task and document snapshot", () => {
    const openInput = vi.fn(async () => {});
    provideEditorService({ openInput } as unknown as EditorService);
    openTaskPlan("t1", { path: "/Users/dev/.qoder/plans/plan.md", markdown: "# Plan" }, { side: true, focus: false });
    expect(openInput).toHaveBeenCalledWith(
      {
        kind: PLAN_KIND,
        key: planKey("t1"),
        data: { task: "t1", path: "/Users/dev/.qoder/plans/plan.md", markdown: "# Plan" },
      },
      expect.objectContaining({ side: true, focus: false, singleton: true, refreshData: true }),
    );
  });
});
