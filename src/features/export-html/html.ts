import { forceParsing, language } from "@codemirror/language";
import type { EditorView } from "@codemirror/view";
import { eachColoredText } from "@/editor/core/cm/prefs";

/** Longest wait for the parser; what it has not reached by then is exported without colours. */
const PARSE_LIMIT_MS = 10_000;

/** Parses up to `to` in short steps, stopping early when `cancelled` says so: the editor itself only parses around the visible lines. */
export async function parseUpTo(view: EditorView, to: number, cancelled?: () => boolean): Promise<void> {
  if (!view.state.facet(language)) return;
  const deadline = Date.now() + PARSE_LIMIT_MS;
  while (!cancelled?.() && !forceParsing(view, to, 50) && Date.now() < deadline)
    // oxlint-disable-next-line no-await-in-loop -- one step after another, letting the UI run in between
    await new Promise((r) => setTimeout(r));
}

const escapeHtml = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/**
 * A page with `[from, to)` in the editor's colours, as Copy as Rich Text gives them. It loads nothing.
 * Line numbers are the file's; as generated content they stay out of text copied from the page.
 */
export function htmlPage(
  view: EditorView,
  from: number,
  to: number,
  { title, lineNumbers }: { title: string; lineNumbers: boolean },
): string {
  const { doc, tabSize } = view.state;
  let code = "";
  const style = eachColoredText(view, from, to, (text, color) => {
    // A token can span lines; each line is an element of its own.
    text.split(/\r\n?|\n/).forEach((part, i) => {
      if (i > 0) code += '\n</span><span class="line">';
      if (part) code += color ? `<span style="${color}">${escapeHtml(part)}</span>` : escapeHtml(part);
    });
  });
  const first = doc.lineAt(from).number;
  const digits = String(doc.lineAt(to).number).length;
  // The numbers hang in the padding: tab stops count from where the text starts.
  const numbers = lineNumbers
    ? `
pre { counter-reset: line ${first - 1}; padding-left: calc(12px + ${digits + 2}ch); }
.line::before { counter-increment: line; content: counter(line); display: inline-block; width: ${digits}ch; margin: 0 2ch 0 -${digits + 2}ch; text-align: right; opacity: 0.5; user-select: none; -webkit-user-select: none; }`
    : "";
  return `<!DOCTYPE html>
<html>
<head>
<meta charset="utf-8">
<title>${escapeHtml(title)}</title>
<style>
body { margin: 0; }
pre { box-sizing: border-box; min-width: max-content; min-height: 100vh; margin: 0; padding: 12px; tab-size: ${tabSize}; print-color-adjust: exact; -webkit-print-color-adjust: exact; }${numbers}
</style>
</head>
<body>
<pre style="${style}"><span class="line">${code}</span></pre>
</body>
</html>
`;
}
