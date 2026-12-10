import { editorsFor } from "@/editor/api";
import { call, commands, isTauri } from "@/platform/ipc";
import { maybeEditorService } from "@/workbench/contributions";
import { isMarkdownPath } from "../fileKinds";
import { resolveDocsRootDocLink } from "../previewMedia";
import { headingLine, type LinkTarget } from "./render";

/**
 * Line of the heading `anchor` in the Markdown file `path`, from an open editor's text (unsaved
 * edits included) or else the file on disk; undefined when the file is not Markdown, cannot be
 * read or has no such heading.
 */
async function anchorLine(path: string, anchor: string): Promise<number | undefined> {
  if (!isMarkdownPath(path, "source")) return undefined;
  const open = editorsFor(path)[0];
  const text = open ? open.view.state.doc.toString() : await call(commands.fsReadText(path)).catch(() => null);
  return (text === null ? null : headingLine(text, anchor)) ?? undefined;
}

function openExternal(url: string) {
  if (isTauri()) void import("@tauri-apps/plugin-opener").then((m) => m.openUrl(url)).catch(() => {});
  else window.open(url, "_blank", "noopener");
}

export async function navigatePreviewLink(
  target: Extract<LinkTarget, { kind: "external" | "file" }>,
  current = () => true,
  docsLink?: { filePath: string; href: string; roots: readonly string[] },
) {
  if (target.kind === "external") {
    if (/^(?:https?|mailto):/i.test(target.url)) openExternal(target.url);
    return;
  }
  const resolved = docsLink && (await resolveDocsRootDocLink(docsLink.filePath, docsLink.href, docsLink.roots));
  const dest = resolved ?? target;
  const line = dest.line ?? (dest.anchor ? await anchorLine(dest.path, dest.anchor) : undefined);
  if (!current()) return;
  await maybeEditorService()?.openFile(dest.path, {
    focus: true,
    ...(line !== undefined ? { selection: { line, col: 0 } } : {}),
  });
}
