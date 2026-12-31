/**
 * Compares two `.editorconfig` file patterns, read as `ide-workspace::editorconfig` reads them. Both
 * answers are "no" for a pattern this can't tell about: a character class, an escape, nested braces.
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
