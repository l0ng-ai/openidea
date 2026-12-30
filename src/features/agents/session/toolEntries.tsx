import type { AgentEntry, AgentPlanItem, AgentToolDiff } from "@/bindings";
import { useFormFactor } from "@/platform/formFactor";
import { useTx } from "@/platform/i18n";
import { basename, useProject } from "@/platform/project";
import { Icon, IconButton, Popup, Spinner, T, copyText, fileIconName, tooltipAttrs } from "@/ui";
import { AnsiStream, spanStyle } from "@/ui/ansi";
import clsx from "clsx";
import { Lexer, type Token } from "marked";
import { memo, type Ref, useEffect, useLayoutEffect, useRef, useState } from "react";
import { AgentReply } from "../AgentReply";
import styles from "../Session.module.css";
import { useAgentSettings } from "@/platform/agentSettings";
import { formatTokensShort } from "../compareModel";
import { meterTone, tokenCount, usageLabel } from "../composerModel";
import { formatClockTooltip, formatDuration } from "../conversation";
import { Markdown, openPathLink } from "../Markdown";
import { modelShortName, subagentTitle, subagentWorking, type SubagentEntry } from "../model";
import { referenceHover } from "../ReferenceChip";
import { useRevealedText } from "../reveal";
import { toolDuration, toolRun } from "../timeline";
import { cancelTask, useAgents } from "../store";
import { isReadOnlyChange } from "../worktreePath";
import { acceptTaskFile, openChangeDiff, rollbackTaskFile } from "./ChangesTab";
import { EditPreview } from "./EditPreview";
import { Fold } from "./Folds";
import { liveTool, type ToolEntryData } from "./conversationRows";
import {
  claudeWorktreeLabel,
  commandTitle,
  parseClaudeWorktreePath,
  resolveToolPath,
  type RowTask,
  sameFolder,
  shortTitle,
  useNow,
} from "./shared";

const TOOL_ICONS: Record<string, string> = {
  read: "file",
  edit: "edit",
  delete: "minus",
  move: "edit",
  search: "search",
  execute: "terminal",
  fetch: "web",
  think: "todo",
};

// Marked can rescan unmatched emphasis delimiters quadratically. Show longer lines as plain text.
const MAX_THOUGHT_MARKDOWN_LENGTH = 256;

/** The first line of reasoning, without its Markdown emphasis: what a folded thought was about. */
function thoughtPreview(text: string): string {
  const line = text.split("\n").find((l) => l.trim()) ?? "";
  const content = line.replace(/^\s*(#+\s*|[-*]\s+)?/, "");
  if (/^[*_`\s]*$/.test(content)) return "";
  if (content.length > MAX_THOUGHT_MARKDOWN_LENGTH) return content.trim();

  function inlineText(token: Token): string {
    if ((token.type === "em" || token.type === "strong") && token.tokens) return token.tokens.map(inlineText).join("");
    return token.type === "codespan" ? token.text : token.raw;
  }
  return Lexer.lexInline(content).map(inlineText).join("").trim();
}

/** The agent's reasoning: open while it streams, folded after, as Settings › Agents › Chat says. */
export const ThoughtEntry = memo(function ThoughtEntry({
  task,
  sessionKey,
  entryIndex,
  text,
  startedMs,
  took,
  working,
  onDiagramDrawn,
}: {
  task: RowTask;
  sessionKey?: string;
  entryIndex?: number;
  text: string;
  /** When the reasoning started (epoch ms), when known. */
  startedMs?: number | null;
  /** How long the finished thought took, when its times are known. */
  took: number | null;
  working: boolean;
  onDiagramDrawn: () => void;
}) {
  const { thinking, smoothText } = useAgentSettings();
  const open = thinking === "expanded" || (thinking === "auto" && working);
  // Streaming reasoning in view is revealed at the reply's pace; folded, nothing is painted.
  const shown = useRevealedText(text, working && smoothText && open);
  const clockTooltip =
    startedMs != null ? formatClockTooltip(startedMs, took != null ? startedMs + took : null) : undefined;
  useLayoutEffect(() => {
    if (working && open) onDiagramDrawn();
  }, [shown, working, open, onDiagramDrawn]);
  return (
    <div className={clsx(styles.process, styles.thoughtEntry)} data-entry-index={entryIndex}>
      <Fold
        className={clsx(styles.thought, thinking === "auto" && working && styles.thoughtLive)}
        open={open}
        summary={
          <summary>
            <Icon name="chevron-right" size={12} className={styles.thoughtChevron} />
            {working ? (
              <span className={styles.shimmer}>
                <T>Thinking</T>
              </span>
            ) : (
              <span className={styles.thoughtPreview}>{thoughtPreview(text) || <T>Reasoning</T>}</span>
            )}
            {!working && took != null && took >= 1000 && (
              <span className={styles.thoughtTook} {...tooltipAttrs(clockTooltip, undefined, true)}>
                {formatDuration(took)}
              </span>
            )}
          </summary>
        }
      >
        <div className={styles.thoughtBody}>
          <Markdown
            text={shown}
            streaming={working}
            cwd={task.cwd}
            projectRoot={task.projectRoot}
            isolation={task.isolation}
            sessionKey={sessionKey ?? task.id}
            entryIndex={entryIndex}
            onDiagramDrawn={onDiagramDrawn}
          />
        </div>
      </Fold>
    </div>
  );
});

/**
 * Where the title names `path`: the whitespace-delimited word that ends with its file name
 * ("Read src/pom.xml:12" → `src/pom.xml:12`), or null when the title doesn't name it.
 */
export function pathInTitle(title: string, path: string): { from: number; to: number } | null {
  const name = basename(path);
  const wtLabel = claudeWorktreeLabel(path);
  const needle =
    name && title.lastIndexOf(name) >= 0 ? name : wtLabel && title.lastIndexOf(wtLabel) >= 0 ? wtLabel : "";
  if (!needle) return null;
  const at = title.lastIndexOf(needle);
  if (at < 0) return null;
  const before = title.slice(0, at);
  const from = Math.max(before.lastIndexOf(" "), before.lastIndexOf("\t")) + 1;
  const rest = title.slice(at + needle.length);
  const end = rest.search(/\s/);
  return { from, to: at + needle.length + (end < 0 ? rest.length : end) };
}

export function ToolOutput({ text }: { text: string }) {
  if (!text.includes("\x1b")) return text;
  return new AnsiStream().parse(text).map((span, index) => (
    // oxlint-disable-next-line react/no-array-index-key -- ANSI spans follow their order in the output.
    <span key={index} style={spanStyle(span)}>
      {span.text}
    </span>
  ));
}

/** Extracts the new-file starting line from a unified diff hunk header (`@@ -a,b +c,d @@`). */
function hunkNewLine(line: string): number | null {
  const m = /^@@\s+-\d+(?:,\d+)?\s+\+(\d+)(?:,\d+)?\s+@@/.exec(line);
  if (!m) return null;
  const n = Number(m[1]);
  return Number.isFinite(n) && n > 0 ? n : null;
}

/** Renders unified diff lines from tool output with theme diff tokens; falls back to plain output. */
export function InlineDiffOutput({ text, onOpenLine }: { text: string; onOpenLine?: (line: number) => void }) {
  const tx = useTx();
  const lines = text.split("\n");
  const looksLikeDiff = lines.some((l) => l.startsWith("@@ ") || l.startsWith("+++ ") || l.startsWith("--- "));
  if (!looksLikeDiff) {
    return (
      <pre className={styles.toolCardOutput}>
        <ToolOutput text={text} />
      </pre>
    );
  }
  return (
    <div className={styles.inlineDiff}>
      {lines.map((line, i) => {
        const isAdd = line.startsWith("+") && !line.startsWith("+++");
        const isDel = line.startsWith("-") && !line.startsWith("---");
        const isHunk = line.startsWith("@@ ");
        const hunkLine = isHunk && onOpenLine ? hunkNewLine(line) : null;
        if (hunkLine !== null && onOpenLine) {
          return (
            <button
              // oxlint-disable-next-line react/no-array-index-key -- diff lines follow their order in output.
              key={i}
              type="button"
              className={clsx(styles.inlineDiffLine, styles.inlineDiffHunk, styles.inlineDiffHunkBtn)}
              title={tx`Open at line ${hunkLine}`}
              onClick={() => onOpenLine(hunkLine)}
            >
              {line}
            </button>
          );
        }
        return (
          <div
            // oxlint-disable-next-line react/no-array-index-key -- diff lines follow their order in output.
            key={i}
            className={clsx(
              styles.inlineDiffLine,
              isAdd && styles.inlineDiffAdd,
              isDel && styles.inlineDiffDel,
              isHunk && styles.inlineDiffHunk,
            )}
          >
            {line || " "}
          </div>
        );
      })}
    </div>
  );
}

/** Parses `path:line:snippet` search output lines into clickable IDE jump rows when structured. */
function SearchOutput({ text, task, scopeDir }: { text: string; task: RowTask; scopeDir?: string | null }) {
  const rawLines = text.split("\n").filter((l) => l.trim().length > 0);
  const parsed: Array<{ path: string; line: number; snippet: string }> = [];
  for (const raw of rawLines.slice(0, 200)) {
    const m = /^((?:[A-Za-z]:)?[^\s:][^:\n]*):(\d+):(.*)$/.exec(raw);
    if (!m) break;
    parsed.push({ path: m[1]!, line: Number(m[2]), snippet: m[3]!.trim() });
  }
  // Lines past the parsed matches (a summary, a cap, an unparsable tail) stay as plain output.
  const rest = rawLines.slice(parsed.length).join("\n");
  if (parsed.length === 0 || parsed.length < Math.min(rawLines.length, 3)) {
    return (
      <pre className={styles.output}>
        <ToolOutput text={text} />
      </pre>
    );
  }
  return (
    <div className={styles.searchMatches}>
      {parsed.map((item, i) => {
        const full = resolveToolPath(task, item.path, scopeDir);
        return (
          <button
            // oxlint-disable-next-line react/no-array-index-key -- search results follow output order.
            key={`${item.path}:${item.line}:${i}`}
            type="button"
            className={styles.searchMatchRow}
            title={`${full}:${item.line}`}
            onClick={() => openPathLink({ path: full, line: item.line })}
          >
            <span className={styles.searchMatchLoc}>
              {basename(full)}:{item.line}
            </span>
            <span className={styles.searchMatchText}>{item.snippet}</span>
          </button>
        );
      })}
      {rest && (
        <pre className={styles.searchMatchRest}>
          <ToolOutput text={rest} />
        </pre>
      )}
    </div>
  );
}

export function EditCards({
  task,
  diffs,
  entry,
  entryIndex,
  live = false,
  isFailed = false,
}: {
  task: RowTask;
  diffs: AgentToolDiff[];
  entry?: Extract<AgentEntry, { type: "tool" }>;
  entryIndex?: number;
  live?: boolean;
  isFailed?: boolean;
}) {
  const tx = useTx();
  const projectRoot = useProject((s) => s.project?.root ?? null);
  const { expandToolOutput } = useAgentSettings();
  const liveChanges = useAgents((s) => s.changes.get(task.id));
  const openLocation = (path: string, line?: number) =>
    openPathLink({
      path: resolveToolPath(task, path),
      line,
    });

  const renderEdit = (diff: AgentToolDiff, index: number) => {
    const foldId = entry ? `edit:${entry.id}:${index}:${diff.path}` : `observed:${entryIndex}:${diff.path}`;
    const output = index === diffs.length - 1 ? entry?.output : null;
    const fullPath = resolveToolPath(task, diff.path);
    const fileName = basename(fullPath);
    const openDiff = () => {
      void openChangeDiff(task, fullPath);
    };
    const relFull = shortTitle(task, diff.path);
    const normRel = relFull.replace(/\\/g, "/");
    const slash = normRel.lastIndexOf("/");
    const relDir = slash > 0 ? normRel.slice(0, slash) : "";
    const liveChange = liveChanges?.find(
      (c) => c.path === diff.path || c.path === fullPath || sameFolder(c.path, fullPath) || c.relPath === normRel,
    );
    const deleted = entry?.kind === "delete" || liveChange?.kind === "deleted";
    const canQuickReview = !!entry && diffs.length === 1 && !live && !isFailed && !!liveChange;
    const cardHead = (
      <>
        <Icon name={fileIconName(fileName, fullPath)} size={14} className={styles.toolKindIcon} />
        <button
          type="button"
          className={styles.toolCardFile}
          title={diff.path}
          onClick={(e) => {
            e.preventDefault();
            if (deleted) openDiff();
            else openLocation(diff.path);
          }}
        >
          {fileName}
        </button>
        {relDir && <span className={styles.toolCardDir}>{relDir}</span>}
        {(diff.added > 0 || diff.removed > 0) && (
          <button
            type="button"
            className={styles.toolDiff}
            title={tx("Open Diff")}
            onClick={(e) => {
              e.preventDefault();
              openDiff();
            }}
          >
            {diff.added > 0 && <span className={styles.added}>+{diff.added}</span>}{" "}
            {diff.removed > 0 && <span className={styles.removed}>−{diff.removed}</span>}
          </button>
        )}
        <span className={styles.toolEnd}>
          {live && <Spinner size={10} className={styles.toolSpinner} label={tx("Running")} />}
          {!live && isFailed && <Icon name="error" size={12} className={styles.toolFailedIcon} />}
          <span className={styles.toolCardAction}>
            {canQuickReview && task.isolation === "worktree" && (
              <IconButton
                size="small"
                icon="check"
                title="Accept Changes"
                onClick={(e) => {
                  e.preventDefault();
                  e.stopPropagation();
                  void acceptTaskFile(task, liveChange.relPath);
                }}
              />
            )}
            {canQuickReview && !isReadOnlyChange(task, liveChange, projectRoot) && (
              <IconButton
                size="small"
                icon="revert"
                title={
                  task.expiredCheckpoints?.baseline
                    ? "File rollback is unavailable because this checkpoint expired."
                    : "Rollback Changes"
                }
                disabled={task.expiredCheckpoints?.baseline}
                onClick={(e) => {
                  e.preventDefault();
                  e.stopPropagation();
                  void rollbackTaskFile(task, liveChange.relPath);
                }}
              />
            )}
            <IconButton
              size="small"
              icon="external-link"
              title="Open Diff"
              onClick={(e) => {
                e.preventDefault();
                e.stopPropagation();
                openDiff();
              }}
            />
          </span>
        </span>
      </>
    );
    const cardClass = clsx(styles.process, styles.toolEntry, styles.toolCard, isFailed && styles.toolCardFailed);
    const showOutput = output && output.trim() !== diff.preview?.patch.trim();
    const body = diff.preview || showOutput;
    return (
      <div className={cardClass} data-entry-index={entryIndex} key={foldId}>
        {!body ? (
          <div className={styles.toolCardHeader}>{cardHead}</div>
        ) : (
          <Fold
            className={styles.toolDetails}
            id={foldId}
            open={expandToolOutput || (live && !!showOutput)}
            summary={
              <summary className={styles.toolCardHeader}>
                <Icon name="chevron-right" size={12} className={styles.toolChevron} />
                {cardHead}
              </summary>
            }
          >
            {diff.preview && (
              <EditPreview path={fullPath} preview={diff.preview} openDiff={openDiff} deleted={deleted} />
            )}
            {showOutput && (
              <InlineDiffOutput
                text={output}
                onOpenLine={diffs.length === 1 ? (line) => openLocation(diff.path, line - 1) : undefined}
              />
            )}
          </Fold>
        )}
      </div>
    );
  };
  return <>{diffs.map(renderEdit)}</>;
}

/** A compaction of the conversation: how it stands, what it freed and how long it took. */
function CompactionEntry({ entry, entryIndex }: { entry: ToolEntryData; entryIndex?: number }) {
  const { expandToolOutput } = useAgentSettings();
  const tx = useTx();
  const { preTokens, postTokens, stopped } = entry.compaction!;
  const live = liveTool(entry);
  const took = toolDuration(entry);
  const title = live
    ? tx("Compacting conversation…")
    : entry.status === "completed"
      ? tx("Conversation compacted")
      : stopped
        ? tx("Compaction stopped")
        : tx("Compaction failed");
  const tokens =
    entry.status === "completed" && preTokens && postTokens
      ? tx`${formatTokensShort(preTokens)} → ${formatTokensShort(postTokens)} tokens`
      : null;
  const head = (
    <>
      {live ? (
        <Spinner size={13} className={styles.toolSpinner} />
      ) : entry.status === "completed" ? (
        <Icon name="check" size={13} className={styles.done} />
      ) : stopped ? (
        <Icon name="minus" size={13} className={styles.muted} />
      ) : (
        <Icon name="error" size={13} className={styles.toolFailedIcon} />
      )}
      <span className={styles.toolTitle} title={title}>
        {title}
      </span>
      {tokens && (
        <span className={styles.compactionTokens} title={tokens}>
          {tokens}
        </span>
      )}
      {took != null && took >= 1000 && (
        <span className={styles.toolEnd}>
          <span
            className={styles.muted}
            title={entry.startedMs != null ? formatClockTooltip(entry.startedMs, entry.endedMs) : undefined}
          >
            {formatDuration(took)}
          </span>
        </span>
      )}
    </>
  );
  return (
    <div className={clsx(styles.process, styles.toolEntry)} data-entry-index={entryIndex}>
      {entry.output ? (
        <Fold
          className={styles.toolDetails}
          open={live || expandToolOutput}
          summary={
            <summary className={styles.tool}>
              <Icon name="chevron-right" size={12} className={styles.toolChevron} />
              {head}
            </summary>
          }
        >
          <pre className={styles.output}>
            <ToolOutput text={entry.output} />
          </pre>
        </Fold>
      ) : (
        <div className={styles.tool}>
          <span className={styles.toolChevronSpacer} aria-hidden="true" />
          {head}
        </div>
      )}
    </div>
  );
}

export const ToolEntry = memo(function ToolEntry({
  task,
  entry,
  entryIndex,
}: {
  task: RowTask;
  entry: Extract<AgentEntry, { type: "tool" }>;
  entryIndex?: number;
}) {
  const { expandToolOutput } = useAgentSettings();
  const tx = useTx();
  const live = liveTool(entry);
  const took = toolDuration(entry);
  const run = entry.kind === "execute" ? toolRun(entry) : null;
  // Commands lose the `cd <dir> &&` agents start them with; another folder shows as a tag.
  const commandText = entry.command?.trim() || run?.command || null;
  // Copy Command and the tooltip keep the full line the agent ran, shell wrapper included.
  const fullTitle =
    (entry.kind === "execute" && (entry.rawCommand?.trim() || commandText)) || entry.title || entry.kind;
  const { title, dir } =
    entry.kind === "execute"
      ? commandTitle(task, commandText, entry.title || fullTitle)
      : { title: shortTitle(task, entry.title || entry.kind), dir: null };
  const isExecuteCard = entry.kind === "execute";
  const isEditCard = entry.diffs.length > 0;
  const isCard = isExecuteCard || isEditCard;
  const isFailed = entry.status === "failed" || (run?.exitCode != null && run.exitCode !== 0);
  const quietRef = useRef<HTMLDivElement>(null);
  const hasQuietLocations = !isCard && entry.locations.length > 0;
  useEffect(
    () => (hasQuietLocations && quietRef.current ? referenceHover(quietRef.current) : undefined),
    [hasQuietLocations],
  );
  const openLocation = (path: string, line?: number) =>
    openPathLink({
      path: resolveToolPath(task, path),
      line,
    });

  if (entry.compaction) return <CompactionEntry entry={entry} entryIndex={entryIndex} />;

  if (isEditCard) {
    return (
      <EditCards
        task={task}
        diffs={entry.diffs}
        entry={entry}
        entryIndex={entryIndex}
        live={live}
        isFailed={isFailed}
      />
    );
  }

  // Weight 2B: Execute / Terminal card (command header, exit code, duration, Open in Terminal action).
  if (isExecuteCard) {
    const termHead = (
      <>
        <Icon name="terminal" size={14} className={styles.toolKindIcon} />
        {dir && !entry.description && (
          <span className={styles.toolDir} title={dir}>
            <Icon name="folder" size={11} className={styles.toolDirIcon} />
            {claudeWorktreeLabel(dir) ?? basename(dir)}
          </span>
        )}
        <span
          className={clsx(styles.toolTitle, !entry.description && styles.toolCardCommand)}
          title={entry.description || fullTitle}
        >
          {entry.description || title}
        </span>
        {run?.exitCode != null && run.exitCode !== 0 && (
          <span className={styles.exitCode} title={tx("Exit code")}>
            {run.exitCode}
          </span>
        )}
        <span className={styles.toolEnd}>
          {took != null && took >= 1000 && (
            <span
              className={styles.muted}
              title={entry.startedMs != null ? formatClockTooltip(entry.startedMs, entry.endedMs) : undefined}
            >
              {formatDuration(took)}
            </span>
          )}
          {live && <Spinner size={10} className={styles.toolSpinner} label={tx("Running")} />}
          {!live && isFailed && <Icon name="error" size={12} className={styles.toolFailedIcon} />}
          {(!entry.description || commandText) && (
            <span className={styles.toolCardAction}>
              <IconButton
                size="small"
                icon="copy"
                title="Copy Command"
                onClick={(e) => {
                  e.preventDefault();
                  e.stopPropagation();
                  void copyText(fullTitle);
                }}
              />
            </span>
          )}
        </span>
      </>
    );
    const cardClass = clsx(
      styles.process,
      styles.toolEntry,
      styles.toolCard,
      styles.commandCard,
      isFailed && styles.toolCardFailed,
    );
    if (!commandText && !entry.output) {
      return (
        <div className={cardClass} data-entry-index={entryIndex}>
          <div className={styles.toolCardHeader}>{termHead}</div>
        </div>
      );
    }
    return (
      <div className={cardClass} data-entry-index={entryIndex}>
        <Fold
          className={styles.toolDetails}
          id={`command:${entry.id}`}
          open={expandToolOutput}
          // A `!` command the user ran from the composer: its output is what they asked for.
          defaultOpen={entry.id.startsWith("shell-")}
          summary={
            <summary className={styles.toolCardHeader}>
              <Icon name="chevron-right" size={12} className={styles.toolChevron} />
              {termHead}
            </summary>
          }
        >
          <div className={styles.terminalBlock}>
            {commandText && (
              <pre className={styles.terminalCommand}>
                <span className={styles.prompt}>$</span> {commandText}
              </pre>
            )}
            {run?.output && (
              <pre className={styles.terminalOutput}>
                <ToolOutput text={run.output} />
              </pre>
            )}
          </div>
        </Fold>
      </div>
    );
  }

  // Weight 1: Quiet single-line tool (read, search, fetch, think, other).
  // No completed checkmark, duration tucked into tooltip, hover-only chevron.
  const locations = entry.locations.slice(0, 3);
  const resolveAbs = (path: string) => resolveToolPath(task, path);
  const named = locations.map((path) => ({ path, span: pathInTitle(title, resolveAbs(path)) }));
  const inTitle = named.find((n) => n.span);
  const links = named.filter((n) => !n.span).map((n) => n.path);
  const clock = entry.startedMs != null ? formatClockTooltip(entry.startedMs, entry.endedMs) : null;
  const timingMeta = [took != null ? formatDuration(took) : null, clock].filter(Boolean).join(" · ");
  const rowTooltip = timingMeta ? `${fullTitle} (${timingMeta})` : fullTitle;
  const resolveRel = (path: string) => {
    const abs = resolveAbs(path);
    const short = shortTitle(task, abs);
    if (short !== abs) return short;
    return basename(abs.replace(/[\\/]+$/, "")) || path;
  };
  const searchScopeDir =
    entry.kind === "search" && locations[0] && parseClaudeWorktreePath(locations[0])
      ? resolveToolPath(task, locations[0])
      : null;
  const quietIcon = (() => {
    const primaryLoc = locations[0];
    if (
      primaryLoc &&
      (entry.kind === "read" || entry.kind === "edit" || entry.kind === "delete" || entry.kind === "move")
    ) {
      const isDir = primaryLoc.endsWith("/") || primaryLoc.endsWith("\\");
      const clean = resolveAbs(primaryLoc).replace(/[\\/]+$/, "");
      return isDir ? "folder" : fileIconName(basename(clean), clean);
    }
    return TOOL_ICONS[entry.kind] ?? "run";
  })();
  const head = (
    <>
      <Icon name={quietIcon} size={13} className={styles.toolKindIcon} />
      <span className={styles.toolTitle} title={rowTooltip}>
        {inTitle?.span ? (
          <>
            {title.slice(0, inTitle.span.from)}
            <button
              type="button"
              className={styles.toolTitlePath}
              title={inTitle.path}
              data-ref-path={resolveAbs(inTitle.path)}
              data-ref-rel={resolveRel(inTitle.path)}
              onClick={(e) => {
                e.preventDefault();
                openLocation(inTitle.path);
              }}
            >
              {title.slice(inTitle.span.from, inTitle.span.to)}
            </button>
            {title.slice(inTitle.span.to)}
          </>
        ) : (
          title
        )}
      </span>
      {links.map((path) => (
        <button
          key={path}
          type="button"
          className={styles.toolPath}
          title={path}
          data-ref-path={resolveAbs(path)}
          data-ref-rel={resolveRel(path)}
          onClick={(e) => {
            e.preventDefault();
            openLocation(path);
          }}
        >
          {basename(resolveAbs(path))}
        </button>
      ))}
      <span className={styles.toolEnd}>
        {live && <Spinner size={10} className={styles.toolSpinner} label={tx("Running")} />}
        {!live && isFailed && <Icon name="error" size={12} className={styles.toolFailedIcon} />}
      </span>
    </>
  );
  const className = clsx(styles.process, styles.toolEntry, !isCard && styles.toolQuiet);
  if (!entry.output)
    return (
      <div ref={quietRef} className={className} data-entry-index={entryIndex}>
        <div className={styles.tool}>
          <span className={styles.toolChevronSpacer} aria-hidden="true" />
          {head}
        </div>
      </div>
    );
  return (
    <div ref={quietRef} className={className} data-entry-index={entryIndex}>
      <Fold
        className={styles.toolDetails}
        open={live || expandToolOutput}
        summary={
          <summary className={styles.tool}>
            <Icon name="chevron-right" size={12} className={clsx(styles.toolChevron, styles.toolChevronHover)} />
            {head}
          </summary>
        }
      >
        {entry.kind === "search" ? (
          <SearchOutput text={entry.output} task={task} scopeDir={searchScopeDir} />
        ) : (
          <pre className={styles.output}>
            <ToolOutput text={entry.output} />
          </pre>
        )}
      </Fold>
    </div>
  );
});

function SubagentStatusIcon({ status }: { status: SubagentEntry["status"] }) {
  switch (status) {
    case "running":
      return <Spinner size={11} />;
    case "needsInput":
      return <Icon name="warning" size={13} label="Needs input" />;
    case "done":
      return <Icon name="check" size={13} className={styles.done} label="Done" />;
    case "cancelled":
      return <Icon name="minus" size={13} className={styles.muted} label="Stopped" />;
    case "failed":
      return <Icon name="close" size={13} className={styles.removed} label="Failed" />;
  }
}

/** A subagent in its parent's conversation: what it does, its latest step, what it was asked and answered. */
export function SubagentCard({
  task,
  sessionKey,
  entryIndex,
  entry,
  onOpen,
  onDiagramDrawn,
}: {
  task: RowTask;
  sessionKey?: string;
  entryIndex?: number;
  entry: SubagentEntry;
  onOpen: () => void;
  onDiagramDrawn: () => void;
}) {
  const tx = useTx();
  const working = subagentWorking(entry.status);
  const now = useNow(working ? 1000 : 60_000);
  const time = entry.startedMs == null ? null : (entry.endedMs ?? now) - entry.startedMs;
  const title = subagentTitle(entry);
  return (
    <div className={styles.subagent}>
      <div className={styles.subagentHead}>
        <button
          type="button"
          className={styles.subagentOpen}
          onClick={onOpen}
          title={tx("Open the subagent's conversation")}
        >
          <SubagentStatusIcon status={entry.status} />
          <Icon name="toolwindow-agents" size={14} className={styles.muted} />
          <span className={styles.subagentTitle}>{title}</span>
          {entry.description && entry.description !== title && (
            <span className={styles.subagentDescription}>{entry.description}</span>
          )}
          <span className={styles.subagentMeta}>
            {[
              entry.tools > 0 && `${entry.tools} ${tx(entry.tools === 1 ? "tool call" : "tool calls")}`,
              time != null && formatDuration(Math.max(0, time)),
            ]
              .filter(Boolean)
              .join(" · ")}
          </span>
          <Icon name="chevron-right" size={12} className={styles.muted} />
        </button>
        {working && entry.cancellable && (
          <IconButton
            icon="stop"
            title="Stop Subagent"
            size="small"
            onClick={() => void cancelTask(task.id, entry.id)}
          />
        )}
      </div>
      {working && entry.activity && (
        <div className={styles.subagentActivity} title={entry.activity}>
          {shortTitle(task, entry.activity)}
        </div>
      )}
      {entry.error && (
        <div className={styles.error} role="alert">
          <Icon name="error" size={14} />
          <span>{entry.error}</span>
        </div>
      )}
      {entry.prompt && (
        <Fold
          className={styles.subagentSection}
          summary={
            <summary>
              <T>Task</T>
            </summary>
          }
        >
          <div className={styles.thoughtText}>{entry.prompt}</div>
        </Fold>
      )}
      {entry.reply && (
        <Fold
          className={styles.subagentSection}
          summary={
            <summary>
              <T>Result</T>
            </summary>
          }
        >
          <div className={styles.subagentReply}>
            <AgentReply
              text={entry.reply}
              streaming={working}
              cwd={task.cwd}
              task={task}
              sessionKey={sessionKey}
              entryIndex={entryIndex}
              onDiagramDrawn={onDiagramDrawn}
            />
          </div>
        </Fold>
      )}
    </div>
  );
}

/** Steps of an agent plan, shared between the inline fold and the composer activity drawer. */
export function PlanList({ items, explanation }: { items: readonly AgentPlanItem[]; explanation?: string | null }) {
  return (
    <div className={styles.planList}>
      {explanation && <div className={styles.planGoal}>{explanation}</div>}
      {items.map((item, i) => (
        <div
          // oxlint-disable-next-line react/no-array-index-key -- plan items can repeat; position is the identity
          key={i}
          className={clsx(
            styles.planItem,
            item.status === "completed" && styles.planDone,
            item.status === "in_progress" && styles.planCurrent,
          )}
        >
          <Icon
            name={
              item.status === "completed" ? "check" : item.status === "in_progress" ? "step-active" : "step-pending"
            }
            size={12}
            className={clsx(
              styles.planStepIcon,
              item.status === "in_progress" && styles.planStepActive,
              item.status === "completed" && styles.planStepDone,
            )}
          />
          <span className={styles.planStepText}>{item.content}</span>
        </div>
      ))}
    </div>
  );
}

/** A quiet collapsible row for an agent's plan update, expandable to inspect every step. */
export const PlanEntry = memo(function PlanEntry({
  items,
  explanation,
  foldId,
}: {
  items: readonly AgentPlanItem[];
  explanation?: string | null;
  foldId?: string;
}) {
  const tx = useTx();
  if (!items.length) return null;
  const done = items.filter((item) => item.status === "completed").length;
  const current =
    items.find((item) => item.status === "in_progress") ?? items.find((item) => item.status !== "completed") ?? null;
  const label = tx`Plan ${done}/${items.length}`;
  const headline = explanation ?? current?.content ?? null;
  const fullSummary = headline ? `${label} · ${headline}` : label;
  return (
    <div className={styles.toolEntry}>
      <Fold
        id={foldId}
        className={styles.toolDetails}
        summary={
          <summary className={styles.tool}>
            <Icon name="chevron-right" size={12} className={styles.toolChevron} />
            <Icon name="todo" size={13} className={styles.toolKindIcon} />
            <span className={styles.planSummaryLabel}>{label}</span>
            {headline && (
              <>
                <span className={styles.planSummarySep} aria-hidden="true">
                  ·
                </span>
                <span className={styles.planSummaryCurrent} title={fullSummary}>
                  {headline}
                </span>
              </>
            )}
          </summary>
        }
      >
        <div className={styles.planBody}>
          <PlanList items={items} explanation={explanation} />
        </div>
      </Fold>
    </div>
  );
});

/** Elapsed time of a subagent, live while it works. */
function subagentElapsed(entry: SubagentEntry, now: number): number | null {
  if (entry.startedMs == null) return null;
  return Math.max(0, (entry.endedMs ?? now) - entry.startedMs);
}

/** The model and elapsed time of a working subagent, as its chip shows them. */
function subagentChipSummary(entry: SubagentEntry, now: number): string[] {
  const parts: string[] = [];
  if (entry.model) parts.push(modelShortName(entry.model));
  const elapsed = subagentElapsed(entry, now);
  if (elapsed != null) parts.push(formatDuration(elapsed));
  return parts;
}

/** The tone of a context percentage that nears its window, as Session Info shows it. */
function contextToneClass(percent: number): string | undefined {
  const tone = meterTone(percent);
  return tone === "danger" ? styles.meterDanger : tone === "warning" ? styles.meterWarning : undefined;
}

function SubagentChip({
  taskId,
  entry,
  now,
  onOpen,
}: {
  taskId: string;
  entry: SubagentEntry;
  now: number;
  onOpen: (id: string) => void;
}) {
  const tx = useTx();
  const [open, setOpen] = useState(false);
  const anchor = useRef<HTMLButtonElement>(null);
  const chip = useRef<HTMLDivElement>(null);
  const info = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    const el = chip.current;
    const area = el?.closest<HTMLElement>(`.${styles.composerArea}`);
    if (!el || !area) return;
    const doc = el.ownerDocument;
    return () => {
      const active = doc.activeElement;
      // eslint-disable-next-line react-hooks/exhaustive-deps -- The popup portal can open after the effect runs.
      if (!el.contains(active) && !info.current?.closest("[data-popup]")?.contains(active)) return;
      // Wait for React to finish removing the chip, before the editor's focus timer runs.
      queueMicrotask(() => {
        if (!area.isConnected || (doc.activeElement && doc.activeElement !== doc.body)) return;
        // The same update may have archived the task.
        const task = useAgents.getState().tasks.get(taskId);
        const input = area.querySelector<HTMLElement>("[data-agent-composer] .cm-content");
        if (!input || !task || task.status === "archived") return;
        // On touch, focus the surrounding area to avoid opening the keyboard.
        const touch = useFormFactor.getState().touch;
        if (touch) area.tabIndex = -1;
        (touch ? area : input).focus({ preventScroll: true });
      });
    };
  }, [taskId]);

  const name = entry.description || subagentTitle(entry);
  const summary = subagentChipSummary(entry, now).join(" · ");
  return (
    <div ref={chip} className={styles.subagentChip}>
      <button
        type="button"
        className={styles.subagentChipMain}
        onClick={() => onOpen(entry.id)}
        title={[entry.description, entry.activity].filter(Boolean).join("\n") || undefined}
      >
        <SubagentStatusIcon status={entry.status} />
        <span className={styles.subagentChipTitle}>{name}</span>
        {entry.description && entry.title && entry.title !== entry.description && (
          <span className={styles.subagentChipType}>{entry.title}</span>
        )}
      </button>
      <button
        type="button"
        ref={anchor}
        className={styles.subagentChipDetails}
        aria-label={tx`Subagent Info for ${name}`}
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={() => {
          // Keep focus here so Escape returns to this button, also after a mouse click.
          anchor.current?.focus();
          setOpen((shown) => !shown);
        }}
      >
        {summary ? <span className={styles.subagentChipDetailsText}>{summary}</span> : <Icon name="info" size={11} />}
      </button>
      <Popup
        open={open}
        onClose={() => setOpen(false)}
        anchor={anchor}
        placement="top-end"
        trapFocus={open}
        role="dialog"
        aria-label={tx("Subagent Info")}
        className={styles.contextPopover}
      >
        <SubagentInfo ref={info} entry={entry} now={now} />
      </Popup>
    </div>
  );
}

function SubagentInfo({ ref, entry, now }: { ref: Ref<HTMLDivElement>; entry: SubagentEntry; now: number }) {
  const tx = useTx();
  const model = entry.model ? modelShortName(entry.model) : null;
  const context = entry.context ?? null;
  const usage =
    context && context.size != null && context.size > 0
      ? usageLabel({ used: context.used, size: context.size, cost: null })
      : null;
  const percent = usage?.percent ?? null;
  const contextDetail = usage
    ? usage.detail
    : context
      ? tx("{tokens} tokens").replace("{tokens}", tokenCount(context.used))
      : null;
  const elapsed = subagentElapsed(entry, now);
  return (
    <div ref={ref} className={styles.contextDetails}>
      <div className={styles.sessionInfoHeader}>
        <strong>
          <T>Subagent Info</T>
        </strong>
        {model && (
          <span className={styles.sessionInfoModel} title={entry.model ?? undefined}>
            {model}
          </span>
        )}
      </div>
      {contextDetail != null && (
        <div className={styles.sessionInfoSection}>
          <div className={styles.sessionInfoSectionTitle}>
            <T>Context Window</T>
          </div>
          <div
            className={clsx(styles.sessionInfoRow, percent != null && contextToneClass(percent))}
            data-tone={percent != null ? meterTone(percent) : undefined}
          >
            <span>{contextDetail}</span>
            {percent != null && <span className={styles.sessionInfoPercent}>{percent}%</span>}
          </div>
          {percent != null && (
            <div className={styles.contextProgressTrack} aria-hidden>
              <span
                className={clsx(styles.contextProgressFill, contextToneClass(percent))}
                style={{ width: `${percent}%` }}
              />
            </div>
          )}
        </div>
      )}
      {elapsed != null && (
        <div className={styles.sessionInfoRow}>
          <span>
            <T>Elapsed</T>
          </span>
          <span className={styles.sessionInfoValue}>{formatDuration(elapsed)}</span>
        </div>
      )}
      <div className={styles.sessionInfoRow}>
        <span>
          <T>Tool calls</T>
        </span>
        <span className={styles.sessionInfoValue}>{entry.tools}</span>
      </div>
      {entry.activity && (
        <div className={styles.sessionInfoRow}>
          <span>
            <T>Current activity</T>
          </span>
          <span className={clsx(styles.sessionInfoValue, styles.subagentInfoActivity)} title={entry.activity}>
            {entry.activity}
          </span>
        </div>
      )}
    </div>
  );
}

/** The subagents of the conversation still at work, to look in on. */
export function WorkingSubagents({
  taskId,
  entries,
  onOpen,
}: {
  taskId: string;
  entries: AgentEntry[] | null;
  onOpen: (id: string) => void;
}) {
  const working = (entries ?? []).filter((e): e is SubagentEntry => e.type === "subagent" && subagentWorking(e.status));
  if (!working.length) return null;
  return <WorkingSubagentStrip taskId={taskId} working={working} onOpen={onOpen} />;
}

function WorkingSubagentStrip({
  taskId,
  working,
  onOpen,
}: {
  taskId: string;
  working: SubagentEntry[];
  onOpen: (id: string) => void;
}) {
  const tx = useTx();
  const now = useNow(1000);
  return (
    <div className={styles.subagentStrip} aria-label={tx("Subagents at work")}>
      {working.map((entry) => (
        <SubagentChip key={entry.id} taskId={taskId} entry={entry} now={now} onOpen={onOpen} />
      ))}
    </div>
  );
}
