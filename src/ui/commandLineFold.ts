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
