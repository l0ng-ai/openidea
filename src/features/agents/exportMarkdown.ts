/**
 * Export an agent conversation to a Markdown file on the user's machine:
 * document header, prompts, agent replies, and a short line for each tool call.
 */
import type { AgentEntry, AgentTask, AgentToolDiff } from "@/bindings";
import { writeDesktopText } from "@/platform/desktopFiles";
import { tx } from "@/platform/i18n";
import { isTauri } from "@/platform/ipc";
import { basename } from "@/platform/project";
import { notifications } from "@/workbench/contributions";
import { formatTokensShort } from "./compareModel";
import { userMessageText } from "./conversation";
import { withHistoryTimeout } from "./historyPage";
import { branchLabel, subagentStatusLabel, subagentTitle } from "./model";
import { asksInCard, type PermissionEntry } from "./permission";
import { commandPreview, splitLeadingCd } from "./shellCommand";
import { providerName, sameFolder, shortTitle } from "./session/shared";
import { readEntries, useAgents } from "./store";
import { swarmNotice } from "./swarm";
import { toolRun } from "./timeline";

type ToolEntry = Extract<AgentEntry, { type: "tool" }>;
type SubagentEntry = Extract<AgentEntry, { type: "subagent" }>;
type AsyncQuestionEntry = Extract<AgentEntry, { type: "question" }>;
type Speaker = { kind: "user" } | { kind: "incoming" } | { kind: "swarm" } | { kind: "agent"; name: string } | null;

const MAX_TOOL_LINE_CHARS = 160;
const MAX_FILENAME_STEM_CHARS = 80;
const WINDOWS_RESERVED_NAME = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\s*\.|$)/i;
const QUESTION_REPLY_START = "<send_user_message_question_reply>";
const QUESTION_REPLY_END = "</send_user_message_question_reply>";
// Same Codex auto-approval review notice `messages.tsx` treats as permission status, not a failure.
const CODEX_APPROVED =
  /^Automatic approval review approved \(risk: (?:low|medium|high|critical), authorization: (?:unknown|low|medium|high)\)(?:: |$)/;

const activeExports = new Set<string>();

/** Collapses line breaks and runs of whitespace into a single trimmed line. */
function singleLine(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

/** Slices by Unicode code points so surrogate pairs (emoji, non-BMP CJK) are never split. */
function sliceCodePoints(text: string, max: number): string {
  const chars = Array.from(text);
  return chars.length > max ? chars.slice(0, max).join("") : text;
}

function truncateLine(text: string, max = MAX_TOOL_LINE_CHARS): string {
  const chars = Array.from(text);
  return chars.length > max
    ? `${chars
        .slice(0, max - 1)
        .join("")
        .trimEnd()}…`
    : text;
}

/** CommonMark-safe inline code span for arbitrary paths or shell commands. */
function inlineCode(text: string): string {
  const runs = text.match(/`+/g);
  const longest = runs ? Math.max(...runs.map((r) => r.length)) : 0;
  const fence = "`".repeat(longest + 1);
  const pad = text.startsWith("`") || text.endsWith("`") || (text.startsWith(" ") && text.endsWith(" ") && text.trim());
  return pad ? `${fence} ${text} ${fence}` : `${fence}${text}${fence}`;
}

/** Closes any unclosed fenced code block so interrupted/streaming replies cannot swallow later sections. */
function closeOpenCodeFence(text: string): string {
  let open: { char: "`" | "~"; len: number } | null = null;
  for (const line of text.split("\n")) {
    if (!open) {
      const m = /^[ ]{0,3}(`{3,}|~{3,})(.*)$/.exec(line);
      if (m) {
        const fence = m[1]!;
        const char = fence[0] as "`" | "~";
        if (char === "`" && m[2]!.includes("`")) continue;
        open = { char, len: fence.length };
      }
    } else {
      const m = /^[ ]{0,3}(`{3,}|~{3,})[ \t]*$/.exec(line);
      if (m && m[1]![0] === open.char && m[1]!.length >= open.len) open = null;
    }
  }
  return open ? `${text}\n${open.char.repeat(open.len)}` : text;
}

/** Strip blank lines, keeping the indentation that makes the first line a Markdown code block. */
function messageBody(text: string): string {
  return closeOpenCodeFence(
    text
      .replace(/\r\n?/g, "\n")
      .trimEnd()
      .replace(/^(?:[ \t]*\n)+/, ""),
  );
}

function blockquote(label: string, body: string): string {
  const lines = closeOpenCodeFence(body.replace(/\r\n?/g, "\n").trim()).split("\n");
  return lines.map((line, i) => (i === 0 ? `> **${label}:** ${line}` : line ? `> ${line}` : ">")).join("\n");
}

function relativeLocation(task: Pick<AgentTask, "cwd">, rawPath: string): string {
  const clean = singleLine(rawPath);
  const trimmed = clean.replace(/[\\/]+$/, "");
  if (!trimmed) return clean;
  if (task.cwd && sameFolder(trimmed, task.cwd)) return ".";
  return singleLine(shortTitle(task, trimmed)) || trimmed;
}

function questionReplyIds(text: string): string[] | null {
  if (!text.startsWith(QUESTION_REPLY_START) || !text.endsWith(QUESTION_REPLY_END)) return null;
  try {
    const replies: unknown = JSON.parse(text.slice(QUESTION_REPLY_START.length, -QUESTION_REPLY_END.length));
    if (
      !Array.isArray(replies) ||
      replies.length === 0 ||
      !replies.every(
        (reply) =>
          reply &&
          typeof reply.questionItemId === "string" &&
          typeof reply.question === "string" &&
          typeof reply.answer === "string",
      )
    ) {
      return null;
    }
    return replies.map((reply) => reply.questionItemId as string);
  } catch {
    return null;
  }
}

function formatQuestionBlock(task: Pick<AgentTask, "cwd">, entry: AsyncQuestionEntry | PermissionEntry): string | null {
  const chosen = entry.chosen?.trim();
  if (!chosen) return null;

  const questions = entry.questions ?? [];
  let answer: string;
  if (entry.type === "question") {
    if (chosen === "Skipped") {
      answer = "Skipped";
    } else if (questions.length === 1) {
      const single = questions[0]!.question;
      answer = chosen.startsWith(`${single}: `) ? chosen.slice(single.length + 2) : chosen;
    } else {
      answer = chosen;
    }
  } else {
    const declined = entry.options.some((o) => o.name === chosen && o.kind.startsWith("reject"));
    const baseAnswer =
      chosen === "Cancelled"
        ? "Cancelled"
        : chosen === "Skipped"
          ? "Skipped"
          : chosen === "Opened link"
            ? "Opened link"
            : declined
              ? "Declined"
              : chosen;
    if (questions.length === 1 && !declined && baseAnswer === chosen) {
      const single = questions[0]!.question;
      answer = chosen.startsWith(`${single}: `) ? chosen.slice(single.length + 2) : chosen;
    } else {
      answer = baseAnswer;
    }
  }

  let questionBlock = "";
  const prompts = questions.map((q) => singleLine(shortTitle(task, q.question))).filter(Boolean);
  if (prompts.length === 1) {
    questionBlock = blockquote("Question", prompts[0]!);
  } else if (prompts.length > 1) {
    questionBlock = ["> **Questions:**", ...prompts.map((p, i) => `> ${i + 1}. ${p}`)].join("\n");
  } else {
    const fallback =
      singleLine(shortTitle(task, entry.title)) ||
      (entry.type === "permission" && entry.form?.fields.length
        ? entry.form.fields
            .map((f) => singleLine(shortTitle(task, f.title || f.name)))
            .filter(Boolean)
            .join(", ")
        : "") ||
      (entry.type === "permission" && entry.urlElicitation?.url
        ? inlineCode(singleLine(entry.urlElicitation.url))
        : "");
    if (fallback) questionBlock = blockquote("Question", fallback);
  }

  const parts = questionBlock ? [questionBlock, blockquote("Answer", answer)] : [blockquote("Answer", answer)];
  return parts.join("\n>\n");
}

function providerBase(id: string): string {
  return useAgents.getState().providers.find((p) => p.id === id)?.base ?? id;
}

function entryAuthor(task: Pick<AgentTask, "provider" | "previousAgents">, index: number): string {
  return task.previousAgents?.find((segment) => index < segment.endEntry)?.provider ?? task.provider;
}

function taskModel(task: Pick<AgentTask, "model" | "config">): string | null {
  const configured = task.config.find((option) => option.category === "model");
  const current = configured?.current?.trim();
  const label = current ? configured?.values.find((v) => v.value === current)?.name || current : null;
  const model = label || task.model;
  return model?.trim() || null;
}

function taskAgents(
  task: Pick<AgentTask, "provider" | "previousAgents">,
  resolveProvider: (id: string) => string,
): string {
  const ids = [...new Set([...(task.previousAgents?.map((s) => s.provider) ?? []), task.provider])];
  return ids.map(resolveProvider).join(", ");
}

function formatDiffSummary(task: Pick<AgentTask, "cwd">, diff: AgentToolDiff): string {
  const path = relativeLocation(task, diff.path);
  const parts: string[] = [];
  if (diff.added > 0) parts.push(`+${diff.added}`);
  if (diff.removed > 0) parts.push(`-${diff.removed}`);
  const label = path ? inlineCode(path) : "file";
  return parts.length ? `${label} (${parts.join(" / ")})` : label;
}

/** Formats one tool entry as a concise single line (without a leading bullet). */
export function formatToolCallLine(task: Pick<AgentTask, "cwd">, entry: ToolEntry): string {
  if (entry.compaction) {
    const { preTokens, postTokens, stopped } = entry.compaction;
    if (entry.status === "pending" || entry.status === "running") return "Compacting conversation…";
    if (entry.status === "completed") {
      if (preTokens && postTokens) {
        return `Compacted conversation (${formatTokensShort(preTokens)} → ${formatTokensShort(postTokens)} tokens)`;
      }
      return "Compacted conversation";
    }
    return stopped ? "Compaction stopped" : "Compaction failed";
  }

  const run = entry.kind === "execute" ? toolRun(entry) : null;
  const isFailed = entry.status === "failed" || (run?.exitCode != null && run.exitCode !== 0);

  if (entry.diffs.length > 0) {
    const verb = entry.kind === "delete" ? "Delete" : "Edit";
    const summary = entry.diffs.map((diff) => formatDiffSummary(task, diff)).join(", ");
    return `${verb} ${summary}${isFailed ? " (failed)" : ""}`;
  }

  if (entry.kind === "execute") {
    const commandText = entry.command?.trim() || run?.command || null;
    const status =
      run?.exitCode != null && run.exitCode !== 0 ? ` (exit ${run.exitCode})` : isFailed ? " (failed)" : "";
    if (commandText) {
      const { command, dir } = splitLeadingCd(commandText);
      const preview = commandPreview(shortTitle(task, command));
      const cmd = truncateLine(singleLine(preview || shortTitle(task, commandText)));
      const relDir = dir && dir !== "." && !sameFolder(dir, task.cwd) ? relativeLocation(task, dir) : "";
      const where = relDir ? ` (in ${inlineCode(relDir)})` : "";
      return `Run ${inlineCode(cmd)}${where}${status}`;
    }
    const title = truncateLine(singleLine(shortTitle(task, entry.title || entry.kind)));
    return `${title}${status}`;
  }

  const base = truncateLine(singleLine(shortTitle(task, entry.title || entry.kind)));
  const status = isFailed ? " (failed)" : "";
  if (entry.locations.length > 0) {
    const mentionsLocation = entry.locations.some((loc) => {
      const rel = relativeLocation(task, loc);
      const name = basename(loc.replace(/[\\/]+$/, ""));
      return (rel && base.includes(rel)) || (name && base.includes(name));
    });
    if (!mentionsLocation) {
      const first = relativeLocation(task, entry.locations[0]!);
      if (first) {
        const extra = entry.locations.length > 1 ? ` (+${entry.locations.length - 1} more)` : "";
        return `${base} ${inlineCode(first)}${extra}${status}`;
      }
    }
  }
  return `${base}${status}`;
}

function formatSubagentLine(entry: SubagentEntry): string {
  const title = truncateLine(singleLine(subagentTitle(entry)));
  const details: string[] = [];
  if (entry.tools > 0) details.push(`${entry.tools} ${entry.tools === 1 ? "tool" : "tools"}`);
  if (entry.status === "failed" || entry.status === "cancelled") {
    details.push(subagentStatusLabel(entry.status).toLowerCase());
  }
  return details.length ? `Subagent: ${title} (${details.join(", ")})` : `Subagent: ${title}`;
}

/**
 * Formats a conversation's prompts, replies and tool calls as Markdown.
 * Returns `null` when the conversation has no exportable messages or tool calls.
 */
export function formatConversationMarkdown(
  task: Pick<AgentTask, "title" | "provider" | "previousAgents" | "model" | "config" | "cwd" | "branch">,
  entries: readonly AgentEntry[],
  resolveProvider: (id: string) => string = providerName,
): string | null {
  type Block = { kind: "heading" | "text" | "bullets"; lines: string[] };
  const blocks: Block[] = [];
  let speaker: Speaker = null;

  // Codex async questions record both the settled `question` entry and a synthetic wire-reply `user` entry.
  const answeredQuestionIds = new Set<string>();
  for (const entry of entries) {
    if (entry.type === "question" && entry.chosen?.trim() && entry.chosen.trim() !== "Skipped") {
      for (const q of entry.questions) {
        if (q.answerKey) answeredQuestionIds.add(q.answerKey);
      }
    }
  }

  const ensureAgentSpeaker = (name: string) => {
    if (speaker?.kind === "agent" && speaker.name === name) return;
    speaker = { kind: "agent", name };
    blocks.push({ kind: "heading", lines: [`## ${name}`] });
  };

  const pushText = (text: string) => {
    blocks.push({ kind: "text", lines: [text] });
  };

  const pushBullet = (line: string) => {
    const prev = blocks.at(-1);
    if (prev?.kind === "bullets") prev.lines.push(`- ${line}`);
    else blocks.push({ kind: "bullets", lines: [`- ${line}`] });
  };

  for (let index = 0; index < entries.length; index++) {
    const entry = entries[index]!;
    switch (entry.type) {
      case "user": {
        if (entry.recovery) break;
        const swarm = swarmNotice(entry.text);
        if (swarm !== null) {
          if (!swarm.trim()) break;
          speaker = { kind: "swarm" };
          pushText(blockquote("Swarm", swarm));
          break;
        }
        const replyIds = questionReplyIds(entry.text);
        if (replyIds && replyIds.every((id) => answeredQuestionIds.has(id))) break;
        const body = messageBody(userMessageText(entry.text));
        const explicitAttachments = entry.attachments.filter((name) => name.trim().length > 0);
        const attachments =
          explicitAttachments.length > 0
            ? explicitAttachments
            : (entry.images?.map((img) => img.name?.trim() || "image") ?? []);
        if (!body && attachments.length === 0) break;
        speaker = { kind: "user" };
        blocks.push({ kind: "heading", lines: ["## You"] });
        if (body) pushText(body);
        if (attachments.length > 0) {
          pushText(`_Attachments: ${attachments.map((name) => inlineCode(singleLine(name))).join(", ")}_`);
        }
        break;
      }
      case "agent": {
        const body = messageBody(entry.text);
        if (!body) break;
        ensureAgentSpeaker(resolveProvider(entryAuthor(task, index)));
        pushText(body);
        break;
      }
      case "tool": {
        ensureAgentSpeaker(resolveProvider(entryAuthor(task, index)));
        pushBullet(formatToolCallLine(task, entry));
        break;
      }
      case "subagent": {
        ensureAgentSpeaker(resolveProvider(entryAuthor(task, index)));
        pushBullet(formatSubagentLine(entry));
        break;
      }
      case "question": {
        const qa = formatQuestionBlock(task, entry);
        if (!qa) break;
        ensureAgentSpeaker(resolveProvider(entryAuthor(task, index)));
        pushText(qa);
        break;
      }
      case "permission": {
        if (!asksInCard(entry)) break;
        const qa = formatQuestionBlock(task, entry);
        if (!qa) break;
        ensureAgentSpeaker(resolveProvider(entryAuthor(task, index)));
        pushText(qa);
        break;
      }
      case "error": {
        const message = entry.message.replace(/\r\n?/g, "\n").trim();
        if (!message) break;
        const author = entryAuthor(task, index);
        if (providerBase(author) === "codex" && CODEX_APPROVED.test(message)) break;
        ensureAgentSpeaker(resolveProvider(author));
        pushText(blockquote(entry.warning ? "Warning" : "Error", message));
        break;
      }
      case "message": {
        const body = messageBody(entry.text);
        if (!body) break;
        if (entry.incoming) {
          speaker = { kind: "incoming" };
          blocks.push({ kind: "heading", lines: ["## Message"] });
        } else {
          ensureAgentSpeaker(resolveProvider(entryAuthor(task, index)));
        }
        pushText(body);
        break;
      }
      case "thought":
      case "plan":
      case "notice":
        break;
    }
  }

  if (blocks.length === 0) return null;

  const heading = singleLine(task.title) || "Untitled conversation";
  const meta: string[] = [`- **Agent:** ${taskAgents(task, resolveProvider)}`];
  const model = taskModel(task);
  if (model) meta.push(`- **Model:** ${singleLine(model)}`);
  const branch = branchLabel(task.branch);
  if (branch) meta.push(`- **Branch:** ${singleLine(branch)}`);

  const sections = [`# ${heading}`, meta.join("\n"), ...blocks.map((block) => block.lines.join("\n"))];
  return `${sections.join("\n\n")}\n`;
}

/** Suggests a cross-platform filename ending in `.md` from a task's title. */
export function defaultExportFilename(title: string): string {
  const withoutExt = title.trim().replace(/\.md$/i, "");
  let stem = [...withoutExt]
    .map((char) => (char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127 ? "-" : char))
    .join("")
    .replace(/[/\\:*?"<>|]+/g, "-")
    .replace(/\s+/g, " ")
    .replace(/-+/g, "-")
    .replace(/^[\s.-]+|[\s.-]+$/g, "");
  if (Array.from(stem).length > MAX_FILENAME_STEM_CHARS) {
    stem = sliceCodePoints(stem, MAX_FILENAME_STEM_CHARS).replace(/[\s.-]+$/g, "");
  }
  if (!stem) stem = "conversation";
  if (WINDOWS_RESERVED_NAME.test(stem)) stem = stem.replace(/^([^.\s]+)/, "$1-chat");
  return `${stem}.md`;
}

async function loadExportEntries(taskId: string): Promise<AgentEntry[]> {
  if (isTauri()) return withHistoryTimeout(readEntries(taskId, null));
  return useAgents.getState().entries.get(taskId) ?? [];
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Exports `task` to a Markdown file chosen in the local save dialog. */
export async function exportTaskAsMarkdown(task: AgentTask): Promise<boolean> {
  if (activeExports.has(task.id)) return false;
  activeExports.add(task.id);
  try {
    let entries: AgentEntry[];
    try {
      entries = await loadExportEntries(task.id);
    } catch (error) {
      notifications().notify({
        level: "error",
        title: tx("Cannot export conversation"),
        body: errorMessage(error),
        key: "agents.export",
      });
      return false;
    }

    // Re-read the task after loading entries so provider handoffs or title updates aren't stale.
    const current = useAgents.getState().tasks.get(task.id) ?? task;
    const markdown = formatConversationMarkdown(current, entries);
    if (!markdown) {
      notifications().notify({
        level: "info",
        title: tx("This task has no messages to export"),
        key: "agents.export",
      });
      return false;
    }

    let path: string | null;
    try {
      // Lazy on purpose: loading platform/dialog starts its GTK capability probe at module load.
      const { save } = await import("@/platform/dialog");
      path = await save({
        title: tx("Export Conversation as Markdown"),
        defaultPath: defaultExportFilename(current.title),
        filters: [{ name: tx("Markdown File"), extensions: ["md"] }],
      });
      if (!path) return false;
      await writeDesktopText(path, markdown);
    } catch (error) {
      notifications().notify({
        level: "error",
        title: tx("Cannot export conversation"),
        body: errorMessage(error),
        key: "agents.export",
      });
      return false;
    }

    notifications().notify({
      level: "info",
      title: tx("Conversation exported"),
      body: path,
      key: "agents.export",
    });
    return true;
  } finally {
    activeExports.delete(task.id);
  }
}
