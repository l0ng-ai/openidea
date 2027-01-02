/**
 * Takes `.editorconfig` file patterns apart and compares two of them, read as
 * `ide-workspace::editorconfig` reads them. Both comparisons answer "no" for a pattern this can't tell
 * about: a character class, an escape, nested braces.
 */

interface Pattern {
  text: string;
  /** Null when this can't tell what the pattern matches. */
  names: Name[] | null;
}

/** One of the names `*.{js,ts}` stands for. */
interface Name {
  text: string;
  /** Matched against the file name at any depth, not against the path from the `.editorconfig`. */
  anywhere: boolean;
}

const MAX_NAMES = 500;
const MAX_COMPARISONS = 100_000;

export function parsePattern(source: string): Pattern {
  const text = source.trim();
  if (/[\\[\]]/.test(text)) return { text, names: null };
  let names = [""];
  // Odd parts are what the braces hold.
  for (const [i, part] of text
    .replace(/^\//, "")
    .split(/\{([^{}]*)\}/)
    .entries()) {
    // `{js}` and `{1..3}` are read differently by other tools and a stray brace makes the pattern invalid.
    if (i % 2 ? !part.includes(",") : /[{}]/.test(part)) return { text, names: null };
    const options = i % 2 ? part.split(",") : [part];
    if (names.length * options.length > MAX_NAMES) return { text, names: null };
    names = names.flatMap((name) => options.map((option) => (i ? `${name}\0${option}` : option)));
  }
  // The stars of `{*,a}*` are not a `**`, and one at the edge of the braces doesn't always cross folders.
  if (names.some((name) => /\*\0+\*|\*\*\0|\0\*\*/.test(name))) return { text, names: null };
  const anywhere = !text.includes("/");
  return {
    text,
    names: names.map((marked) => {
      const name = marked.replaceAll("\0", "");
      const file = name.replace(/^(\*\*\/)+/, "");
      return file !== name && !file.includes("/") ? { text: file, anywhere: true } : { text: name, anywhere };
    }),
  };
}

/** Whether every file `b` matches is one `a` matches. */
export function covers(a: Pattern, b: Pattern): boolean {
  if (!a.names || !b.names) return a.text === b.text && !a.names === !b.names;
  return b.names.every((name) => a.names!.some((wider) => nameCovers(wider, name)));
}

function nameCovers(a: Name, b: Name): boolean {
  if (a.text === b.text && a.anywhere === b.anywhere) return true;
  // `*`, `*.js`
  if (a.anywhere) {
    const ending = /^\*+([^*?]*)$/.exec(a.text)?.[1];
    return ending !== undefined && b.text.endsWith(ending);
  }
  // `docs/**`
  const folder = /^([^*?]+\/)\*\*$/.exec(a.text)?.[1];
  return folder !== undefined && !b.anywhere && b.text.startsWith(folder);
}

/** Whether no file can match both: their names end differently, as those of `*.js` and `*.ts` do. */
export function disjoint(a: Pattern, b: Pattern): boolean {
  if (!a.names || !b.names) return false;
  const endings = (names: Name[]) => names.map(({ text }) => /[^*?]*$/.exec(text)![0]);
  const others = endings(b.names);
  return endings(a.names).every((x) => others.every((y) => !x.endsWith(y) && !y.endsWith(x)));
}

/** Escapes, character classes, spaces, names, and each brace and comma of a file pattern. */
export const patternTokens = (pattern: string) => [
  ...pattern.matchAll(/\\.|\[(?:[!^]?\]|[!^]?[^\]!^]|[!^][!^])[^\]]*\]|\s+|[^\\[{},\s]+|./g),
];

/** Offsets in the pattern: the braces included, the alternatives as they are written. */
export interface BraceGroup {
  from: number;
  to: number;
  alternatives: { from: number; to: number }[];
}

/** The `{…}` of a pattern, nested ones too; none when the IDE can't read the pattern. */
export function braceGroups(pattern: string): BraceGroup[] {
  const out: BraceGroup[] = [];
  const open: BraceGroup[] = [];
  for (const { 0: token, index } of patternTokens(pattern)) {
    if (token === "[" || token === "\\" || (token === "}" && !open.length)) return [];
    if (token === "{") {
      open.push({ from: index, to: index, alternatives: [{ from: index + 1, to: index + 1 }] });
      continue;
    }
    const group = open.at(-1);
    if (!group || (token !== "," && token !== "}")) continue;
    group.alternatives.at(-1)!.to = index;
    if (token === ",") group.alternatives.push({ from: index + 1, to: index + 1 });
    else out.push({ ...open.pop()!, to: index + 1 });
  }
  return open.length ? [] : out;
}

/** The alternatives another one makes superfluous: the same text earlier in the list, or `*` next to `*.js`. */
export function redundantAlternatives(pattern: string, group: BraceGroup): { index: number; other: number }[] {
  const names = group.alternatives.map((a) => pattern.slice(a.from, a.to));
  // Still in braces: a `**` there doesn't cross folders as it does without them.
  const alone = (name: string) =>
    parsePattern(`${pattern.slice(0, group.from)}{${name},${name}}${pattern.slice(group.to)}`);
  // With a `/` in one of them, or a space at its edge, they don't mean on their own what they mean in the list.
  const wide = names.some((name) => name.includes("/") || name !== name.trim())
    ? []
    : names
        .flatMap((name, index) => (name.includes("*") ? [{ index, name, pattern: alone(name) }] : []))
        .filter((w) => w.pattern.names);
  const comparisons = wide.length * names.length * (wide[0]?.pattern.names?.length ?? 0);
  return names.flatMap((name, index) => {
    // An empty one is still being typed, or stands for "nothing" in `*.ts{,x}`.
    if (!name.trim()) return [];
    const same = names.indexOf(name);
    if (same < index) return [{ index, other: same }];
    if (!comparisons || comparisons > MAX_COMPARISONS) return [];
    const own = alone(name);
    const wider = wide.find(
      (w) => w.name !== name && covers(w.pattern, own) && (w.index < index || !covers(own, w.pattern)),
    );
    return wider ? [{ index, other: wider.index }] : [];
  });
}
