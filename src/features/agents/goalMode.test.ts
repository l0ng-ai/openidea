import type { AgentEntry } from "@/bindings";
import { describe, expect, it } from "vitest";
import { userMessageText } from "./conversation";
import {
  GOAL_COMPLETE_MARKER,
  createGoal,
  currentTurnCompletedGoal,
  goalContinuationPrompt,
  goalObjectiveFromPrompt,
  goalPromptDisplayText,
  goalRoundLabel,
  goalStartPrompt,
  hasGoalCompleteMarker,
  parseGoalCommand,
} from "./goalMode";

const user = (text: string): AgentEntry => ({
  type: "user",
  text,
  attachments: [],
  images: [],
  sentMs: 1,
  doneMs: 2,
  steered: false,
});

describe("goal mode helpers", () => {
  it("wraps and unwraps goal prompts", () => {
    const prompt = goalStartPrompt("Fix the tests");
    expect(goalObjectiveFromPrompt(prompt)).toBe("Fix the tests");
    expect(goalPromptDisplayText(prompt)).toBe("Fix the tests");
    expect(userMessageText(prompt)).toBe("Fix the tests");
    const continuation = goalContinuationPrompt({ objective: "Fix the tests" });
    expect(goalPromptDisplayText(continuation)).toBe("Continue working toward the goal.");
    expect(userMessageText(continuation)).toBe("Continue working toward the goal.");
    expect(goalObjectiveFromPrompt("plain prompt")).toBeNull();
  });

  it("parses /goal objectives and local actions", () => {
    expect(parseGoalCommand("/goal Fix the tests")).toEqual({ kind: "objective", objective: "Fix the tests" });
    expect(parseGoalCommand("  /goal   Ship it  ")).toEqual({ kind: "objective", objective: "Ship it" });
    expect(parseGoalCommand("/goal pause")).toEqual({ kind: "action", action: "pause" });
    expect(parseGoalCommand("/goal resume")).toEqual({ kind: "action", action: "resume" });
    expect(parseGoalCommand("/goal clear")).toEqual({ kind: "action", action: "clear" });
    expect(parseGoalCommand("/goal")).toEqual({ kind: "action", action: "status" });
    expect(parseGoalCommand("/goals")).toBeNull();
    expect(parseGoalCommand("run /goal")).toBeNull();
  });

  it("detects completion only in the current turn's latest agent reply", () => {
    expect(hasGoalCompleteMarker(`Done ${GOAL_COMPLETE_MARKER}`)).toBe(true);
    expect(
      currentTurnCompletedGoal([user(goalStartPrompt("Ship")), { type: "agent", text: GOAL_COMPLETE_MARKER }]),
    ).toBe(true);
    expect(
      currentTurnCompletedGoal([
        user(goalStartPrompt("Ship")),
        { type: "agent", text: GOAL_COMPLETE_MARKER },
        user(goalStartPrompt("More")),
        { type: "agent", text: "Still working" },
      ]),
    ).toBe(false);
    expect(currentTurnCompletedGoal([user("plain"), { type: "agent", text: "Normal reply" }])).toBe(false);
    expect(currentTurnCompletedGoal([])).toBe(false);
  });

  it("creates goals with round labels", () => {
    const goal = createGoal("Ship", 20, 1000);
    expect(goal).toEqual({
      objective: "Ship",
      status: "active",
      rounds: 1,
      maxRounds: 20,
      startedAtMs: 1000,
      updatedAtMs: 1000,
    });
    expect(goalRoundLabel(goal)).toBe("1/20");
    expect(goalRoundLabel({ rounds: 3, maxRounds: 0 })).toBe("3/∞");
  });
});
