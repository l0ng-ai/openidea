/** The agent's subagents as `@` mentions of a composer. */
import { useMemo } from "react";
import type { AgentProvider, AgentSubagentType } from "@/bindings";
import type { ComposerMention } from "./Composer";
import { subagentMention } from "./composerModel";
import { providerLogo } from "./model";

/**
 * `mentions` (a swarm's), then the subagents a message to `provider` can name: those its session
 * `reported`, or without a report yet the ones it offered last time in the project. One whose name
 * no mention can hold is left out.
 */
export function useSubagentMentions(
  mentions: readonly ComposerMention[] | undefined,
  provider: AgentProvider | undefined,
  reported?: readonly AgentSubagentType[],
): readonly ComposerMention[] | undefined {
  const subagents = reported ?? provider?.subagentTypes;
  const icon = provider && providerLogo(provider);
  return useMemo(
    () =>
      subagents?.length
        ? [
            ...(mentions ?? []),
            ...subagents.flatMap(({ name, description }) => {
              const insert = subagentMention(name);
              return insert
                ? { group: "subagents" as const, name, insert, detail: description || undefined, icon }
                : [];
            }),
          ]
        : mentions,
    [mentions, subagents, icon],
  );
}
