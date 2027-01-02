import { expect, it } from "vitest";
import { renderHook } from "@testing-library/react";
import type { AgentProvider } from "@/bindings";
import { useSubagentMentions } from "./subagentMentions";

it("offers the session's subagents instead of the project's, but none a mention can't name", () => {
  const provider = { id: "claude", subagentTypes: [{ name: "code-reviewer", description: "" }] } as AgentProvider;
  const reported = ["test-runner", 'the "best" one'].map((name) => ({ name, description: "" }));
  const offered = (own?: typeof reported) =>
    renderHook(() => useSubagentMentions(undefined, provider, own)).result.current?.map((m) => m.insert);
  expect(offered(reported)).toEqual(["@agent-test-runner"]);
  expect(offered()).toEqual(["@agent-code-reviewer"]);
});
