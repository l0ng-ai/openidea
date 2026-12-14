/**
 * Optimize Prompt: the coding agent the user works with rewrites the draft in the composer
 * into a clearer prompt. Like Generate Commit Message it runs as a short hidden task,
 * deleted once the text is back in the composer. The rewrite keeps the draft's language,
 * references and intent, and the previous text can be restored with Undo.
 */
import { useSyncExternalStore } from "react";
import { tx } from "@/platform/i18n";
import { notifications } from "@/workbench/contributions";
import { askingChoices, modelChoice, type CommitAgent } from "./commitMessage";
import { runOneShot } from "./oneShot";
import { composerDraft, draftConfig, updateComposer, useAgents } from "./store";

/** The longest draft sent for a rewrite; a longer one is refused rather than cut. */
export const MAX_OPTIMIZE_CHARS = 12_000;

/** The turn that rewrites `draft`; it must not answer the prompt or add requirements. */
export function optimizePromptPrompt(draft: string): string {
  return [
    "Rewrite the prompt below so a coding agent can act on it.",
    "",
    "Keep everything the draft asks for, and make it clear and actionable:",
    "- Keep the draft's language.",
    "- Keep @file references, /commands, paths, code and quoted text exactly as written.",
    "- Say what to change and where when the draft implies it, and how to check the result when that is obvious.",
    "- Do not add requirements, files or steps the draft does not imply.",
    "- Do not answer the prompt or do the work: only rewrite it.",
    "",
    "Reply with the rewritten prompt only: no preamble, no explanation, no code fence.",
    "",
    "<prompt>",
    draft.trimEnd(),
    "</prompt>",
  ].join("\n");
}

/** The rewritten prompt in a reply, without the fence, label or quotes an agent may wrap it in. */
export function optimizedPromptOf(reply: string): string {
  let text = reply.replace(/\r\n?/g, "\n").trim();
  const fenced = /^```[^\n]*\n([\s\S]*?)\n?```\s*$/.exec(text);
  if (fenced) text = fenced[1]!.trim();
  text = text.replace(/^(optimized|improved|rewritten) prompt\s*:\s*/i, "").trim();
  const quote = text[0];
  if (text.length > 1 && (quote === '"' || quote === "'" || quote === "`") && text.endsWith(quote)) {
    const inner = text.slice(1, -1).trim();
    if (!inner.includes(quote)) text = inner;
  }
  return text.trim();
}

/** The agent and settings a rewrite of composer `key` runs with: the task's own, else the New Task draft's. */
export function optimizerAgent(key: string): CommitAgent | null {
  const { tasks, providers, draft } = useAgents.getState();
  const installed = providers.filter((p) => p.installed);
  const task = tasks.get(key);
  if (task) {
    const provider = installed.find((p) => p.id === task.provider);
    if (!provider) return null;
    return { provider: provider.id, config: [...modelChoice(task.config), ...askingChoices(task.config)] };
  }
  const provider = installed.find((p) => p.id === draft.provider) ?? installed[0];
  if (!provider) return null;
  const options = draftConfig(provider, draft);
  return { provider: provider.id, config: [...modelChoice(options), ...askingChoices(options)] };
}

/** Composer a command with no argument acts on: the one typed in last. */
export function composerKeyOf(arg: unknown): string {
  return typeof arg === "string" ? arg : useAgents.getState().lastComposer;
}

export function canOptimizePrompt(arg: unknown): boolean {
  return composerDraft(composerKeyOf(arg)).text.trim().length > 0;
}

function notify(n: Parameters<ReturnType<typeof notifications>["notify"]>[0]) {
  notifications().notify({ key: "agents.optimizePrompt", userInitiated: true, ...n });
}

const running = new Set<string>();

/** Rewrites composer `key`'s draft with the agent; concurrent calls for one composer are dropped. */
export async function optimizePrompt(key: string): Promise<void> {
  if (running.has(key)) return;
  const before = composerDraft(key).text;
  if (!before.trim()) return;
  if (before.length > MAX_OPTIMIZE_CHARS) {
    notify({
      level: "warning",
      title: tx("The prompt is too long to optimize"),
      body: tx`Shorten it to ${MAX_OPTIMIZE_CHARS.toLocaleString()} characters and try again.`,
    });
    return;
  }
  const agent = optimizerAgent(key);
  if (!agent) {
    notify({
      level: "warning",
      title: tx("No coding agent available"),
      body: tx("Set one up in Settings › Agents. Agents don't run in projects you haven't trusted."),
    });
    return;
  }
  running.add(key);
  try {
    const reply = await runOneShot({
      prompt: optimizePromptPrompt(before),
      provider: agent.provider,
      config: agent.config,
    });
    const optimized = optimizedPromptOf(reply);
    if (!optimized) throw new Error(tx("The agent did not reply with an optimized prompt"));
    if (composerDraft(key).text !== before) {
      notify({
        level: "info",
        title: tx("Prompt not replaced"),
        body: tx("The prompt changed while it was being optimized."),
      });
      return;
    }
    rememberOptimization(key, { before, after: optimized });
    updateComposer(key, { text: optimized });
  } catch (e) {
    notify({
      level: "error",
      title: tx("Couldn't optimize the prompt"),
      body: e instanceof Error ? e.message : String(e),
    });
  } finally {
    running.delete(key);
  }
}

export interface PromptOptimization {
  before: string;
  after: string;
}

const optimizations = new Map<string, PromptOptimization>();
const listeners = new Set<() => void>();

function emit() {
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function rememberOptimization(key: string, optimization: PromptOptimization) {
  optimizations.set(key, optimization);
  emit();
}

export function lastOptimization(key: string): PromptOptimization | null {
  return optimizations.get(key) ?? null;
}

export function clearOptimization(key: string): void {
  if (optimizations.delete(key)) emit();
}

/** The rewrite still in composer `key`, for its Undo button; null once it is gone or edited. */
export function useLastOptimization(key: string): PromptOptimization | null {
  return useSyncExternalStore(subscribe, () => lastOptimization(key));
}

export function undoOptimization(key: string): void {
  const last = optimizations.get(key);
  if (!last) return;
  updateComposer(key, { text: last.before });
  clearOptimization(key);
}
