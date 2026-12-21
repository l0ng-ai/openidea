import { describe, expect, it } from "vitest";
import { agentsFor } from "./agentProtocols";

describe("agentsFor", () => {
  it("names only the agents that accept the protocol", () => {
    expect(agentsFor("anthropic")).toBe("Claude Code, OpenCode");
    expect(agentsFor("anthropicBearer")).toBe("Claude Code");
    expect(agentsFor("responses")).toBe("Codex, OpenCode");
    expect(agentsFor("chatCompletions")).toBe("Qwen Code, OpenCode");
    expect(agentsFor("gemini")).toBe("Gemini CLI");
  });
});
