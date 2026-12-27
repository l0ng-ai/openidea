/** A mark that a store keeps on a line of a file (a bookmark, a breakpoint); `lineMarks` in editor/core moves it. */
export interface LineMark {
  /** 0-based. */
  line: number;
  /** A reload took its line away: it waits until a text it `was` in is back. */
  lost?: true;
  /** Its line in the texts that reloads replaced, oldest first (`doc`: `contentKey`). `guess`: it was `stored` there. */
  was?: readonly { doc: string; line: number; guess?: true }[];
  /**
   * A reload left it on a line with another text: `was` does not get this place. `stored`: the file changed while nobody
   * saw it, and the mark kept its line number.
   */
  adrift?: true | "stored";
}

/** A line's text as far as it tells the line from another. */
export const clip = (text: string) => text.trim().slice(0, 200);

/** What a stored mark remembers of reloads. */
export function sanitizeLineMark(raw: { lost?: unknown; was?: unknown; adrift?: unknown }): Omit<LineMark, "line"> {
  const was = (Array.isArray(raw.was) ? raw.was : []).filter(
    (w) => typeof w?.doc === "string" && Number.isInteger(w.line) && w.line >= 0,
  );
  return {
    ...(raw.lost === true ? { lost: true } : {}),
    ...(raw.adrift === true || raw.adrift === "stored" ? { adrift: raw.adrift } : {}),
    ...(was.length ? { was } : {}),
  };
}

export const sameLineMark = (a: LineMark, b: LineMark) =>
  a.line === b.line && a.lost === b.lost && a.adrift === b.adrift && a.was === b.was;
