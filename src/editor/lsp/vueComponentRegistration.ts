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
