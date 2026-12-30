import { describe, expect, it } from "vitest";
import type { AgentTask } from "@/bindings";
import { highlightRangesToIndices, shouldRunHistorySearch } from "./historySearch";
import { matchTask, parseTaskSearchQuery } from "./taskSearch";

function makeTask(overrides: Partial<AgentTask> = {}): AgentTask {
  return {
    id: "t1",
    title: "Fix Kubernetes deployment backoff",
    status: "ready",
    isolation: "local",
    provider: "claude",
    model: null,
    cwd: "/work/checkout-api",
    projectRoot: "/work/checkout-api",
    branch: "feat/retry-policy",
    base: null,
    baseCommit: null,
    error: null,
    createdMs: 0,
    updatedMs: 0,
    config: [],
    commands: [],
    usage: null,
    queue: [],
    ...overrides,
  };
}

describe("taskSearch (Layer 1)", () => {
  it("matches transposed or single-character typos on task title words and returns highlight indices", () => {
    const t = makeTask();
    const typo = matchTask(t, "kubernets deployemnt");
    expect(typo).not.toBeNull();
    expect(typo!.length).toBeGreaterThan(0);
    const highlighted = typo!.map((i) => t.title[i]).join("");
    expect(highlighted).toBe("Kubernetesdeployment");

    // Short 3-char words stay strict so unrelated titles are not matched by 1-char fuzzing.
    expect(matchTask(t, "fzx")).toBeNull();
  });

  it("respects structured operators for archived status, branch, and body-only queries", () => {
    const active = makeTask({ status: "ready" });
    const archived = makeTask({ status: "archived" });

    expect(matchTask(active, "is:archived kubernetes")).toBeNull();
    expect(matchTask(archived, "is:archived kubernetes")).not.toBeNull();
    expect(matchTask(archived, "-is:archived kubernetes")).toBeNull();
    expect(matchTask(active, "branch:retry deployment")).not.toBeNull();
    expect(matchTask(active, "branch:other deployment")).toBeNull();

    // Conversation-body operators bypass Layer 1 so Layer 2 shows exact filtered message hits.
    expect(parseTaskSearchQuery("from:me backoff").bodyOnly).toBe(true);
    expect(matchTask(active, "from:me deployment")).toBeNull();
    expect(matchTask(active, "file:auth.rs")).toBeNull();
    expect(matchTask(active, "in:tools panic")).toBeNull();
  });
});

describe("historySearch helpers", () => {
  it("converts UTF-16 highlight spans to character indices", () => {
    expect(
      highlightRangesToIndices([
        { start: 2, end: 5 },
        { start: 8, end: 10 },
      ]),
    ).toEqual([2, 3, 4, 8, 9]);
  });

  it("decides when to trigger Layer 2 backend queries", () => {
    expect(shouldRunHistorySearch("")).toBe(false);
    expect(shouldRunHistorySearch("a")).toBe(false);
    expect(shouldRunHistorySearch("ab")).toBe(true);
    expect(shouldRunHistorySearch("from:me")).toBe(true);
    expect(shouldRunHistorySearch("错")).toBe(true);
  });
});
