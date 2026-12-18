/**
 * Vue's Options API registers a template's components in `components: { … }`. For a tag Volar
 * maps through that object's type (Vue 2), the server may find no definition of the tag while the
 * registration resolves: Go to Declaration starts from the registration then.
 */

/** The component tag name (`ai-qa-entry`, `AiQaEntry`) whose name `offset` is in, if any. */
export function tagNameAt(text: string, offset: number): { name: string; from: number } | null {
  let start = offset;
  while (start > 0 && /[\w.-]/.test(text[start - 1]!)) start--;
  const open =
    text[start - 1] === "<" ? start - 1 : text[start - 1] === "/" && text[start - 2] === "<" ? start - 2 : -1;
  if (open < 0) return null;
  const name = /^[A-Za-z][\w.-]*/.exec(text.slice(start))?.[0];
  if (!name || offset > start + name.length) return null;
  return { name, from: start };
}

/** `ai-qa-entry`, `aiQaEntry` and `AiQaEntry` name the same component. */
const normalized = (name: string) => name.replace(/[-_]/g, "").toLowerCase();

/** The end of the `{ … }` block opening at `open`, counting nested braces and skipping strings. */
function blockEnd(text: string, open: number): number {
  let depth = 0;
  let quote: string | null = null;
  for (let i = open; i < text.length; i++) {
    const c = text[i]!;
    if (quote) {
      if (c === "\\") i++;
      else if (c === quote) quote = null;
    } else if (c === "'" || c === '"' || c === "`") quote = c;
    else if (c === "{") depth++;
    else if (c === "}" && --depth === 0) return i;
  }
  return -1;
}

/**
 * Where `components: { … }` registers the component `tag`: the value of `'ai-qa-entry': AiQaEntry`
 * or the shorthand `aiQaEntry` itself, inside a `<script>` block.
 */
export function componentRegistration(text: string, tag: string): { from: number; to: number } | null {
  const want = normalized(tag);
  const scripts = /<script\b[^>]*>([\s\S]*?)<\/script>/g;
  for (let script = scripts.exec(text); script; script = scripts.exec(text)) {
    const body = script.index + script[0].indexOf(">") + 1;
    const options = /\bcomponents\s*:\s*\{/g;
    options.lastIndex = body;
    const scriptEnd = body + script[1]!.length;
    for (let m = options.exec(text); m && m.index < scriptEnd; m = options.exec(text)) {
      const open = m.index + m[0].length - 1;
      const close = blockEnd(text, open);
      if (close < 0) break;
      // Top-level entries: `name`, `name: Value`, `'kebab-name': Value`.
      const entry = /(?:^|[{,])\s*(?:(['"])([^'"]+)\1|([A-Za-z_$][\w$]*))\s*(?::\s*([A-Za-z_$][\w$]*))?\s*(?=[,}])/g;
      const block = text.slice(open, close + 1);
      for (let e = entry.exec(block); e; e = entry.exec(block)) {
        const key = e[2] ?? e[3]!;
        if (normalized(key) !== want) continue;
        const value = e[4];
        const word = value ?? key;
        const at = open + e.index + e[0].lastIndexOf(word);
        return { from: at, to: at + word.length };
      }
    }
  }
  return null;
}


/**
 * Vue 2 also registers components globally: `Vue.component('tag', Component)` — in `main.js`,
 * or through a Vue plugin's `install()` — which no `components: { … }` entry and nothing the
 * server type-checks answers for. The registration's second argument is the binding whose
 * import names the component's file.
 */

/** `zhjm-cell-group` → `ZhjmCellGroup` — how Vue names a tag registered from a component. */
export function pascalCase(tag: string): string {
  return tag
    .split(/[-_.]+/)
    .filter(Boolean)
    .map((part) => part[0]!.toUpperCase() + part.slice(1))
    .join("");
}

/** The end of the `open` parenthesis, counting nesting and skipping strings. */
function parenEnd(text: string, open: number): number {
  let depth = 0;
  let quote: string | null = null;
  for (let i = open; i < text.length; i++) {
    const c = text[i]!;
    if (quote) {
      if (c === "\\") i++;
      else if (c === quote) quote = null;
    } else if (c === "'" || c === '"' || c === "`") quote = c;
    else if (c === "(") depth++;
    else if (c === ")" && --depth === 0) return i;
  }
  return -1;
}

/** Top-level argument spans of the call opening at `open`. */
function argumentSpans(text: string, open: number, close: number): Array<{ from: number; to: number }> {
  const spans: Array<{ from: number; to: number }> = [];
  let depth = 0;
  let start = open + 1;
  for (let i = open + 1; i < close; i++) {
    const c = text[i]!;
    if (c === "(" || c === "[" || c === "{") depth++;
    else if (c === ")" || c === "]" || c === "}") depth--;
    else if (c === "," && depth === 0) {
      spans.push({ from: start, to: i });
      start = i + 1;
    }
  }
  if (start < close) spans.push({ from: start, to: close });
  return spans;
}

/** The identifier a trimmed span holds, if it is exactly one. */
const identifier = (span: string) => (/^[A-Za-z_$][\w$]*$/.test(span) ? span : null);

/**
 * Where `text` registers the component `tag` globally: the first argument of
 * `Vue.component(…)` is the tag in any of the three spellings (a string literal), the
 * component's PascalCase identifier, or that identifier's `.name`; the second is the binding
 * the component is imported as. Returns that binding's range.
 */
export function globalComponentRegistration(text: string, tag: string): { from: number; to: number; binding: string } | null {
  const want = normalized(tag);
  for (const call of text.matchAll(/\bVue\s*\.\s*component\s*\(/g)) {
    const open = call.index + call[0].length - 1;
    const close = parenEnd(text, open);
    if (close < 0) continue;
    const spans = argumentSpans(text, open, close);
    if (spans.length !== 2) continue;
    const [first, second] = spans.map((s) => text.slice(s.from, s.to).trim());
    const literal = /^(['"`])([^'"`]+)\1$/.exec(first)?.[2];
    // `Vue.component(Name.name, Name)` registers by the component's PascalCase name.
    const named = /^[A-Za-z_$][\w$]*\s*\.\s*[\w$]+$/.exec(first)?.[0].split(/\s*\.\s*/)[0]!;
    const name = literal ?? named ?? identifier(first);
    if (!name || normalized(name) !== want) continue;
    const binding = identifier(second);
    if (!binding) continue;
    const raw = text.slice(spans[1]!.from, spans[1]!.to);
    const at = spans[1]!.from + raw.indexOf(binding);
    return { from: at, to: at + binding.length, binding };
  }
  return null;
}
