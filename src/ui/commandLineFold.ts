/**
 * IDEA's command line folding (`ConsoleViewImpl.CommandLineFolding`): the launch command line the
 * IDE prints at the top of a run is folded to its program once it reaches 1000 characters, since
 * a long classpath fills screens with nothing to read. A click shows it all again.
 */

/** IDEA folds a command line of this many characters or more. */
export const COMMAND_LINE_FOLD_LENGTH = 1000;

/**
 * What a folded command line shows: its first word (a quoted program up to its closing quote,
 * else up to the first space) and ` ...`, as IDEA's placeholder does.
 */
export function commandLinePlaceholder(text: string): string {
  const line = text.replace(/[\r\n]+$/, "");
  let end: number;
  if (line.startsWith('"')) {
    const close = line.indexOf('"', 1);
    end = close < 0 ? line.length : close + 1;
  } else {
    const space = line.search(/\s/);
    end = space < 0 ? line.length : space;
  }
  return `${line.slice(0, end)} ...`;
}

/**
 * The command lines to fold among `lines`: the first row of each, with how many rows it takes
 * (a line cut at MAX_LINE_LENGTH continues on the next rows, `cut` says which). Only lines
 * `printed` says the IDE printed itself; one whose last row may still grow is left for later.
 */
export function commandLineFolds<L extends { text: string }>(
  lines: readonly L[],
  printed: (line: L) => boolean,
  cut: (line: L) => boolean,
): Map<number, number> {
  const folds = new Map<number, number>();
  for (let i = 0; i < lines.length; i++) {
    let end = i;
    let length = lines[i]!.text.length;
    while (cut(lines[end]!) && end + 1 < lines.length) length += lines[++end]!.text.length;
    if (printed(lines[i]!) && !cut(lines[end]!) && length >= COMMAND_LINE_FOLD_LENGTH) folds.set(i, end - i + 1);
    i = end;
  }
  return folds;
}

/**
 * `commandLineFolds` kept up to date as a console's output streams in.
 *
 * Output only grows at the end: rows are appended, the last one may be cloned and rewritten (a
 * partial line, or one replaced after `\r`), rows drop from the front. A call rescans only the cut
 * chain holding the previous last row and the rows after it, keeping the folds before that chain.
 * Any change at the front (trim, clear, prepend or a merge) or to the predicates falls back to the
 * full `commandLineFolds` scan. The returned map is never mutated afterwards.
 */
export class CommandLineFoldTracker<L extends { text: string; id?: number }> {
  private rows: readonly L[] | null = null;
  private lastId: number | undefined;
  private lastPrinted: ((line: L) => boolean) | null = null;
  private lastCut: ((line: L) => boolean) | null = null;
  private folds = new Map<number, number>();

  foldsFor(lines: readonly L[], printed: (line: L) => boolean, cut: (line: L) => boolean): Map<number, number> {
    if (lines === this.rows && printed === this.lastPrinted && cut === this.lastCut) return this.folds;
    const prev = this.rows;
    let from = -1;
    if (
      prev &&
      printed === this.lastPrinted &&
      cut === this.lastCut &&
      prev.length > 0 &&
      lines.length >= prev.length &&
      lines[0] === prev[0] &&
      // Every row before the last one is the one it was (a copied array keeps the row objects).
      (prev.length < 2 || lines[prev.length - 2] === prev[prev.length - 2])
    ) {
      const at = lines[prev.length - 1]!;
      // The last row is the same one, or the copy made when its text grew or was rewritten after `\r`.
      if (at === prev[prev.length - 1] || (this.lastId != null && at.id === this.lastId)) {
        from = prev.length - 1;
      }
    }
    let folds: Map<number, number>;
    if (from < 0) {
      // Front trim, clear, reset, a prepend/merge or new predicates: recompute from 0.
      folds = commandLineFolds(lines, printed, cut);
    } else {
      // The previous last row may have grown, been cloned or been rewritten: rescan from the start
      // of its cut chain, so folds before it are kept and any fold in the chain is recomputed.
      while (from > 0 && cut(lines[from - 1]!)) from--;
      folds = new Map();
      for (const [start, count] of this.folds) if (start < from) folds.set(start, count);
      for (let i = from; i < lines.length; i++) {
        let end = i;
        let length = lines[i]!.text.length;
        while (cut(lines[end]!) && end + 1 < lines.length) length += lines[++end]!.text.length;
        if (printed(lines[i]!) && !cut(lines[end]!) && length >= COMMAND_LINE_FOLD_LENGTH) {
          folds.set(i, end - i + 1);
        }
        i = end;
      }
    }
    this.rows = lines;
    this.lastId = lines.at(-1)?.id;
    this.lastPrinted = printed;
    this.lastCut = cut;
    this.folds = folds;
    return folds;
  }
}
