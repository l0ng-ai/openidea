/**
 * Optimize Prompt: the coding agent the user works with rewrites the draft in the composer
 * into a clearer prompt. Like Generate Commit Message it runs as a short hidden task,
 * deleted once the text is back in the composer. The rewrite keeps the draft's language,
 * references and intent, and the previous text can be restored with Undo.
 */
import { useSyncExternalStore } from "react";
import type { AgentConfigOption } from "@/bindings";
import { tx } from "@/platform/i18n";
import { notifications } from "@/workbench/contributions";
import { modelChoice, type CommitAgent } from "./commitMessage";
import { runOneShot } from "./oneShot";
import { isMentioned, messageTokens, modeOption, type ComposerDraft } from "./composerModel";
import { composerDraft, updateComposer, useAgents } from "./store";

/** The longest draft sent for a rewrite; a longer one is refused rather than cut. */
export const MAX_OPTIMIZE_CHARS = 12_000;

/** The turn that rewrites `draft`; it must not answer the prompt or add requirements. */
export function optimizePromptPrompt(draft: string): string {
  return [
    "Rewrite the prompt below so a coding agent can act on it.",
    "",
    "Keep everything the draft asks for, and make it clear and actionable:",
    "- Keep the draft's language.",
    "- Keep @file references, /commands, [Image #n] placeholders, paths, code and quoted text exactly as written.",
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

export interface OptimizationTarget {
  provider: string;
  config: readonly AgentConfigOption[];
}

type Optimizer = CommitAgent & { projectRoot: string };

/**
 * Claude Code has no mode called read-only: `plan`, offered next to `acceptEdits`, is the one that
 * edits nothing. The host accepts the same modes (`is_read_only_mode`).
 */
export function readOnlyChoice(config: readonly AgentConfigOption[]) {
  const mode = modeOption(config);
  const value =
    mode?.values.find((v) => /^read-?only$/i.test(v.value)) ??
    (mode?.values.some((v) => v.value === "acceptEdits") && mode.values.find((v) => v.value === "plan"));
  return mode && value ? { id: mode.id, value: value.value } : null;
}

/** Use the pickers' actual selection, including any pending handoff. Never pick a fallback. */
export function optimizerAgent(target: OptimizationTarget, projectRoot: string): Optimizer | null {
  const { provider, config } = target;
  const [model] = modelChoice(config);
  const readOnly = readOnlyChoice(config);
  if (
    !provider ||
    !model ||
    !readOnly ||
    config.filter((o) => o.category === "model" || o.category === "mode").length !== 2
  )
    return null;
  return { provider, projectRoot, config: [model, readOnly] };
}

const targets = new Map<string, { agent: Optimizer; visible: () => boolean }>();
const running = new Map<string, AbortController>();

export function registerOptimizer(key: string, agent: Optimizer, visible: () => boolean) {
  const target = { agent, visible };
  targets.set(key, target);
  return () => {
    if (targets.get(key) === target) targets.delete(key);
  };
}

export function composerKeyOf(arg: unknown): string {
  return typeof arg === "string" ? arg : useAgents.getState().lastComposer;
}

function visibleTarget(key: string) {
  const target = targets.get(key);
  return target?.visible() ? target.agent : null;
}

export function canOptimizePrompt(arg: unknown): boolean {
  const key = composerKeyOf(arg);
  const draft = composerDraft(key);
  return !!draft.text.trim() && !draft.text.startsWith("!") && !running.has(key) && !!visibleTarget(key);
}

function notify(n: Parameters<ReturnType<typeof notifications>["notify"]>[0]) {
  notifications().notify({ key: "agents.optimizePrompt", userInitiated: true, ...n });
}

function references(text: string, files: ComposerDraft["files"]) {
  const tokens = messageTokens(text)
    .filter((t) => t.kind !== "text")
    .map((t) => t.value);
  const mentioned = files.filter((f) => !f.attached && isMentioned(text, f.rel)).map((f) => f.rel);
  return JSON.stringify([tokens, mentioned, text.match(/\[Image #[1-9]\d*\]/g), text.trimStart().startsWith("/")]);
}

export async function optimizePrompt(key: string): Promise<void> {
  const agent = visibleTarget(key);
  if (!agent || !canOptimizePrompt(key)) return;
  const before = composerDraft(key);
  if (before.text.length > MAX_OPTIMIZE_CHARS) {
    notify({
      level: "warning",
      title: tx("The prompt is too long to optimize"),
      body: tx`Shorten it to ${MAX_OPTIMIZE_CHARS.toLocaleString()} characters and try again.`,
    });
    return;
  }
  const controller = new AbortController();
  running.set(key, controller);
  emit();
  try {
    const reply = await runOneShot({
      prompt: optimizePromptPrompt(before.text),
      ...agent,
      signal: controller.signal,
    });
    if (controller.signal.aborted) return;
    const optimized = optimizedPromptOf(reply);
    if (!optimized) throw new Error(tx("The agent did not reply with an optimized prompt"));
    if (composerDraft(key) !== before || JSON.stringify(targets.get(key)?.agent) !== JSON.stringify(agent)) {
      notify({
        level: "info",
        title: tx("Prompt not replaced"),
        body: tx("The prompt changed while it was being optimized."),
      });
      return;
    }
    if (optimized.startsWith("!") || references(optimized, before.files) !== references(before.text, before.files)) {
      throw new Error(tx("The rewrite changed a reference, command or image placeholder."));
    }
    if (optimized === before.text) return;
    updateComposer(key, { text: optimized });
    rememberOptimization(key, { before, after: composerDraft(key) });
  } catch (e) {
    if (controller.signal.aborted) return;
    notify({
      level: "error",
      title: tx("Couldn't optimize the prompt"),
      body: e instanceof Error ? e.message : String(e),
    });
  } finally {
    running.delete(key);
    emit();
  }
}

export function isOptimizing(key: string): boolean {
  return running.has(key);
}

export function useOptimizing(key: string): boolean {
  return useSyncExternalStore(subscribe, () => isOptimizing(key));
}

export function cancelOptimization(key: string) {
  running.get(key)?.abort();
}

interface PromptOptimization {
  before: ComposerDraft;
  after: ComposerDraft;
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
  // Release the original draft (including image data) on the next change, even if the editor was closed.
  const off = useAgents.subscribe(() => {
    if (composerDraft(key) === optimization.after) return;
    off();
    optimizations.delete(key);
    emit();
  });
  emit();
}

export function canUndoOptimization(key: string) {
  return optimizations.get(key)?.after === composerDraft(key) && !!visibleTarget(key);
}

export function useLastOptimization(key: string) {
  return useSyncExternalStore(subscribe, () => optimizations.get(key));
}

export function undoOptimization(key: string): void {
  const last = optimizations.get(key);
  if (last && canUndoOptimization(key)) updateComposer(key, last.before);
}
