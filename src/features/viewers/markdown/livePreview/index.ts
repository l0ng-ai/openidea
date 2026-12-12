/**
 * Markdown in-place rich Live Preview extension for CodeMirror 6.
 *
 * Combines:
 * - Phase 1: Inline & block syntax hiding with automatic cursor-scoped reveal + prose theme
 * - Phase 2: Interactive checkboxes, horizontal rules, CSP-safe images, KaTeX math, Mermaid diagrams
 * - Phase 3: Interactive in-place GFM table editing with cell navigation & floating table toolbar
 */
import type { Extension } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { editorsFor, registerEditorContribution } from "@/editor/api";
import { call, commands, isTauri } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { maybeEditorService } from "@/workbench/contributions";
import { isMarkdownPath, isMarkdownRevision, isMdxPath } from "../../fileKinds";
import { resolveDocsRootDocLink } from "../../previewMedia";
import { headingLine, resolveLink } from "../render";
import { blockDecorationsField, tableNavigationKeymap } from "./blockDecorations";
import { inlineDecorationsPlugin } from "./inlineDecorations";
import {
  activeTableCellField,
  livePreviewConfig,
  markdownLivePreviewField,
  rawTableField,
  setMarkdownLivePreview,
  type LivePreviewConfig,
} from "./state";
import { livePreviewTheme } from "./theme";

export {
  activeTableCellField,
  markdownLivePreviewField,
  setActiveTableCell,
  setMarkdownLivePreview,
  type LivePreviewConfig,
} from "./state";

function openExternalUrl(url: string) {
  if (isTauri()) void import("@tauri-apps/plugin-opener").then((m) => m.openUrl(url)).catch(() => {});
  else window.open(url, "_blank", "noopener");
}

function allowedRootsFor(filePath: string): string[] {
  const project = useProject.getState().project;
  if (!project) return [filePath.slice(0, Math.max(0, filePath.lastIndexOf("/"))) || "/"];
  const roots = [project.root];
  if (project.workspace?.projects) {
    for (const member of project.workspace.projects) {
      if (!roots.includes(member)) roots.push(member);
    }
  }
  return roots;
}

async function resolveAnchorLine(path: string, anchor: string): Promise<number | undefined> {
  if (!isMarkdownPath(path, "source")) return undefined;
  const open = editorsFor(path)[0];
  const text = open ? open.view.state.doc.toString() : await call(commands.fsReadText(path)).catch(() => null);
  return (text === null ? null : headingLine(text, anchor)) ?? undefined;
}

function openMarkdownLink(filePath: string, rawHref: string) {
  const target = resolveLink(filePath, rawHref);
  if (!target) return;
  if (target.kind === "external") {
    openExternalUrl(target.url);
    return;
  }
  const jumpInFile = (anchor: string) => {
    const ed = editorsFor(filePath)[0];
    if (!ed) return;
    const lineNo = headingLine(ed.view.state.doc.toString(), anchor);
    if (lineNo === null) return;
    const line = ed.view.state.doc.line(Math.min(lineNo + 1, ed.view.state.doc.lines));
    ed.view.dispatch({
      selection: { anchor: line.from },
      effects: EditorView.scrollIntoView(line.from, { y: "center" }),
    });
    ed.view.focus();
  };
  if (target.kind === "anchor") {
    jumpInFile(target.id);
    return;
  }
  if (target.path === filePath && target.anchor) {
    jumpInFile(target.anchor);
    return;
  }
  void (async () => {
    const docsTarget =
      isMdxPath(filePath) && rawHref.trim().startsWith("/")
        ? await resolveDocsRootDocLink(filePath, rawHref, allowedRootsFor(filePath))
        : null;
    const dest = docsTarget ?? target;
    const line = dest.line ?? (dest.anchor ? await resolveAnchorLine(dest.path, dest.anchor) : undefined);
    await maybeEditorService()?.openFile(dest.path, {
      focus: true,
      ...(line !== undefined ? { selection: { line, col: 0 } } : {}),
    });
  })();
}

/** Builds the complete CodeMirror 6 extension bundle for Markdown Live Preview. */
export function markdownLivePreview(config: LivePreviewConfig & { enabled?: boolean }): Extension {
  const { enabled = false, ...rest } = config;
  return [
    livePreviewConfig.of({
      ...rest,
      onOpenLink: rest.onOpenLink ?? ((href) => openMarkdownLink(rest.filePath, href)),
    }),
    enabled ? markdownLivePreviewField.init(() => true) : markdownLivePreviewField,
    activeTableCellField,
    rawTableField,
    blockDecorationsField,
    inlineDecorationsPlugin,
    tableNavigationKeymap,
    livePreviewTheme,
    EditorView.editorAttributes.compute([markdownLivePreviewField], (state) => ({
      class: state.field(markdownLivePreviewField, false) ? "cm-md-live" : "",
    })),
  ];
}

/** Synchronizes a view's Live Preview state with its tab's active layout mode. */
export function syncMarkdownLivePreview(view: EditorView, enabled: boolean): void {
  const current = view.state?.field(markdownLivePreviewField, false);
  if (current === undefined || current === enabled) return;
  view.dispatch({ effects: setMarkdownLivePreview.of(enabled) });
}

/** Registers the Markdown Live Preview editor contribution for Markdown and MDX documents. */
export function registerMarkdownLivePreview(): () => void {
  return registerEditorContribution({
    id: "viewers.markdownLivePreview",
    order: 120,
    extensions: (ctx) =>
      (ctx.virtual ? isMarkdownRevision(ctx.path) : ctx.language === "markdown" || ctx.language === "mdx")
        ? [markdownLivePreview({ filePath: ctx.path, readOnly: ctx.readOnly })]
        : [],
  });
}
