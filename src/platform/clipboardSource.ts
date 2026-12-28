/**
 * Where the text last copied in the IDE came from (an editor's lines, a terminal), so a paste
 * of the same text can say so: the agent composer turns it into a reference or a terminal block.
 */
export type CopySource = { kind: "file"; path: string; from: number; to: number } | { kind: "terminal"; title: string };

function normalize(text: string, rendered: boolean) {
  const lines = text.replace(/\r\n?/g, "\n");
  // Browsers vary the spacing and blank lines between rendered blocks.
  return rendered
    ? lines
        .replace(/[^\S\n]+/g, " ")
        .replace(/ ?\n\s*/g, "\n")
        .trim()
    : lines.replace(/\s+$/, "");
}

let last: { text: string; source: CopySource; rendered: boolean } | null = null;

export function noteCopySource(text: string, source: CopySource | null, rendered = false) {
  const normalized = source && normalize(text, rendered);
  last = normalized ? { text: normalized, source, rendered } : null;
}

/** The source of `text` when it is what was last copied in the IDE. */
export function copySourceOf(text: string): CopySource | null {
  return last && last.text === normalize(text, last.rendered) ? last.source : null;
}
