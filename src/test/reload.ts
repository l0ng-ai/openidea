import { diff } from "@codemirror/merge";

/** One change without the text both ends share, as `Document::diff` sends for one changed region. */
export function changedRegion(old: string, text: string) {
  const max = Math.min(old.length, text.length);
  let head = 0;
  while (head < max && old[head] === text[head]) head++;
  let tail = 0;
  while (tail < max - head && old[old.length - 1 - tail] === text[text.length - 1 - tail]) tail++;
  return [{ from: head, to: old.length - tail, insert: text.slice(head, text.length - tail) }];
}

/**
 * What `Document::diff` (ide-text) sends: a change per run of changed lines, without the text both its ends share. The
 * text that the two files start and end with is cut off first, also inside a line.
 */
export function lineRegions(old: string, text: string) {
  const [rest] = changedRegion(old, text);
  const ids = new Map<string, number>();
  const parse = (all: string) => {
    const [starts, codes] = [[0], [] as string[]];
    for (const line of all.match(/[^\n]*\n|[^\n]+/g) ?? []) {
      starts.push(starts.at(-1)! + line.length);
      codes.push(String.fromCharCode(ids.get(line) ?? (ids.set(line, ids.size), ids.size - 1)));
    }
    return { all, starts, codes: codes.join("") };
  };
  const [a, b] = [parse(old.slice(rest!.from, rest!.to)), parse(rest!.insert)];
  return diff(a.codes, b.codes).map((c) => {
    const at = a.starts[c.fromA]!;
    const [part] = changedRegion(a.all.slice(at, a.starts[c.toA]), b.all.slice(b.starts[c.fromB], b.starts[c.toB]));
    return { ...part!, from: rest!.from + at + part!.from, to: rest!.from + at + part!.to };
  });
}
