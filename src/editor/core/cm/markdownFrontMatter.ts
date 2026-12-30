import type { EditorState } from "@codemirror/state";

/** The end of the YAML between `---` lines at the start of the file, which the parser reads as Markdown. */
export function frontMatterEnd(state: EditorState): number {
  const { doc } = state;
  if (doc.line(1).text.trimEnd() !== "---") return -1;
  for (let n = 2; n <= doc.lines; n++) {
    const line = doc.line(n);
    if (/^(---|\.\.\.)\s*$/.test(line.text)) return line.to;
  }
  return -1;
}
