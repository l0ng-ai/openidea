import type { AiProtocol } from "@/bindings";

/** The protocols each provider-backed coding agent accepts (`ide-agent` `model_services`). */
export const agentProtocols: Record<
  string,
  {
    name: string;
    protocols: [AiProtocol, ...AiProtocol[]];
    needs: string;
    emptyHint: string;
  }
> = {
  claude: {
    name: "Claude Code",
    protocols: ["anthropic", "anthropicBearer"],
    needs: "Needs Anthropic Messages",
    emptyHint: "Requires an Anthropic Messages model in Providers.",
  },
  codex: {
    name: "Codex",
    protocols: ["responses"],
    needs: "Needs OpenAI Responses",
    emptyHint: "Requires an OpenAI Responses model in Providers.",
  },
  gemini: {
    name: "Gemini CLI",
    protocols: ["gemini"],
    needs: "Needs Gemini",
    emptyHint: "Requires a Gemini model in Providers.",
  },
  qwen: {
    name: "Qwen Code",
    protocols: ["chatCompletions"],
    needs: "Needs OpenAI Chat Completions",
    emptyHint: "Requires an OpenAI Chat Completions model in Providers.",
  },
  opencode: {
    name: "OpenCode",
    protocols: ["chatCompletions", "responses", "anthropic"],
    needs: "Needs OpenAI or Anthropic",
    emptyHint: "Requires an OpenAI or Anthropic model in Providers.",
  },
};

/** The coding agents that accept `protocol`, for the Providers page. */
export function agentsFor(protocol: AiProtocol): string {
  return Object.values(agentProtocols)
    .filter((a) => a.protocols.includes(protocol))
    .map((a) => a.name)
    .join(", ");
}
