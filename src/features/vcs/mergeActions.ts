/** Commands target the merge editor that opened a toolbar menu or Find Action. */
import { registerActions, type Action } from "@/platform/actions";
import type { MergeOptions } from "./mergeOptions";
import { setContext } from "@/platform/context";

const COMMANDS = [
  ["applyLeft", "Apply Non-Conflicting Changes from the Left Side", "diff-apply-left"],
  ["applyAll", "Apply All Non-Conflicting Changes", "diff-apply-all"],
  ["applyRight", "Apply Non-Conflicting Changes from the Right Side", "diff-apply-right"],
  ["resolveSimple", "Resolve Simple Conflicts", "diff-magic-toolbar"],
  ["revert", "Revert Conflict Resolution", "diff-revert"],
  ["acceptYours", "Accept Yours"],
  ["acceptTheirs", "Accept Theirs"],
  ["apply", "Apply Merge Result"],
  ["cancel", "Cancel Merge"],
  ["reload", "Reload from Disk", "refresh"],
  ["compare", "Compare Contents", "diff"],
  ["settings", "Merge Settings", "settings"],
  ["collapse", "Collapse Unchanged Fragments", "collapse-all"],
  ["syncScroll", "Synchronize Scrolling"],
  ["ignoreNone", "Do Not Ignore Whitespaces"],
  ["ignoreTrim", "Trim whitespaces"],
  ["ignoreWhitespace", "Ignore whitespaces"],
  ["highlightLines", "Highlight Differences by Lines"],
  ["highlightWords", "Highlight Differences by Words"],
  ["showWhitespaces", "Show Whitespaces"],
  ["showLineNumbers", "Show Line Numbers"],
  ["showIndentGuides", "Show Indent Guides"],
  ["breadcrumbsTop", "Show Breadcrumbs at Top"],
  ["breadcrumbsBottom", "Show Breadcrumbs at Bottom"],
  ["breadcrumbsHidden", "Hide Breadcrumbs"],
  ["autoApply", "Automatically Apply Non-Conflicting Changes"],
  ["resolveImportConflicts", "Resolve Conflicts in Import Statements"],
  ["compareYoursResult", "Yours and Result"],
  ["compareResultTheirs", "Result and Theirs"],
  ["compareYoursTheirs", "Yours and Theirs"],
  ["compareBaseYours", "Base and Yours"],
  ["compareBaseResult", "Base and Result"],
  ["compareBaseTheirs", "Base and Theirs"],
  ["acceptLeft", "Accept Left Side", "arrow-right"],
  ["acceptRight", "Accept Right Side", "arrow-left"],
  ["accept", "Accept"],
  ["resolveUsingYours", "Resolve Using Yours"],
  ["resolveUsingTheirs", "Resolve Using Theirs"],
  ["ignore", "Ignore", "diff-remove"],
  ["resolveAutomatically", "Resolve Automatically", "diff-magic"],
  ["annotate", "Annotate with Git Blame", "changelist"],
  ["cut", "Cut"],
  ["copy", "Copy", "copy"],
  ["paste", "Paste"],
  ["selectAll", "Select All"],
  ["change", "Resolve Merge Change"],
] as const;

export type MergeCommand = (typeof COMMANDS)[number][0];

export interface MergeActionHost {
  enabled(command: MergeCommand): boolean;
  run(command: MergeCommand, arg?: unknown): void | Promise<void>;
  options(): MergeOptions;
  autoApply(): boolean;
  resolveImportConflicts(): boolean;
}

let focused: MergeActionHost | null = null;

export function setFocusedMergeEditor(host: MergeActionHost | null) {
  focused = host;
  setContext("mergeEditorFocus", !!host);
  for (const [command] of COMMANDS) setContext(`merge.${command}`, host?.enabled(command) ?? false);
}

export function refreshMergeActions(host: MergeActionHost) {
  if (focused === host) setFocusedMergeEditor(host);
}

export function clearFocusedMergeEditor(host: MergeActionHost) {
  if (focused === host) setFocusedMergeEditor(null);
}

const toggles: Partial<Record<MergeCommand, (host: MergeActionHost) => boolean>> = {
  collapse: (h) => h.options().collapse,
  syncScroll: (h) => h.options().syncScroll,
  ignoreNone: (h) => h.options().ignore === "none",
  ignoreTrim: (h) => h.options().ignore === "trim",
  ignoreWhitespace: (h) => h.options().ignore === "whitespace",
  highlightLines: (h) => h.options().highlight === "lines",
  highlightWords: (h) => h.options().highlight === "words",
  showWhitespaces: (h) => h.options().showWhitespaces,
  showLineNumbers: (h) => h.options().showLineNumbers,
  showIndentGuides: (h) => h.options().showIndentGuides,
  breadcrumbsTop: (h) => h.options().breadcrumbs === "top",
  breadcrumbsBottom: (h) => h.options().breadcrumbs === "bottom",
  breadcrumbsHidden: (h) => h.options().breadcrumbs === "hidden",
  autoApply: (h) => h.autoApply(),
  resolveImportConflicts: (h) => h.resolveImportConflicts(),
};

export function registerMergeActions(): () => void {
  return registerActions(
    COMMANDS.map(([command, title, icon]): Action => ({
      id: `merge.${command}`,
      title,
      icon,
      category: "Merge",
      when: `mergeEditorFocus && merge.${command}`,
      visibleWhen:
        command === "resolveImportConflicts" ? "mergeEditorFocus && merge.resolveImportConflicts" : undefined,
      keywords: ["merge", "conflict"],
      hidden: command === "change",
      toggled: toggles[command] ? () => !!focused && toggles[command]!(focused) : undefined,
      run: ({ arg }) => focused?.run(command, arg),
    })),
  );
}
