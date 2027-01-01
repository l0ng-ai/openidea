import { activeEditor, type TextEditorHandle } from "@/editor/api";
import { isAbsolutePath, isArchiveEntryPath } from "@/platform/paths";
import { isMarkdownPath, isMdxPath } from "../fileKinds";

/** Whether Export Markdown File to HTML applies: a Markdown file on disk, not MDX, a revision or a library entry. */
export function canExportMarkdown(editor: TextEditorHandle | null = activeEditor()): editor is TextEditorHandle {
  if (!editor || editor.ctx.virtual) return false;
  const path = editor.tabPath ?? editor.ctx.path;
  return isAbsolutePath(path) && !isArchiveEntryPath(path) && isMarkdownPath(path) && !isMdxPath(path);
}
