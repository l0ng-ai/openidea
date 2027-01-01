/**
 * Writes the non-ASCII characters of built scripts as `\uXXXX`. An engine keeps a script's text for
 * its functions, one byte a character while all of them fit and two for the whole script otherwise:
 * a single `…` doubled a chunk's share of the window's memory. WebKit also reads an all-ASCII file
 * without a decoded copy.
 */
import type { Plugin } from "vite";

const NON_ASCII = /[\u0080-\uffff]/;

/**
 * `code` with the same values and no non-ASCII character, or unchanged where the escapes would take
 * more memory than they save (a translation in another script). An escaped character
 * (`"\…"`) means the character itself, so its backslash goes with it.
 */
export function asciiSource(code: string): string {
  let count = 0;
  for (let i = 0; i < code.length; i++) if (code.charCodeAt(i) > 0x7f) count++;
  // Six characters for one, against a second byte for each.
  if (!count || count * 5 >= code.length) return code;
  return code.replace(/\\([^])|[\u0080-\uffff]/g, (match, escaped: string | undefined) =>
    escaped !== undefined && !NON_ASCII.test(escaped)
      ? match
      : `\\u${(escaped ?? match).charCodeAt(0).toString(16).padStart(4, "0")}`,
  );
}

interface Node {
  type: string;
  start: number;
  end: number;
}

/** Tagged templates of `code` with a non-ASCII character: a tag may read the text as written (`.raw`). */
export function taggedNonAscii(code: string, parse: (code: string) => unknown): Array<{ tag: string; text: string }> {
  // Most modules have none; parsing every one would double the build time.
  if (!/[\w$)\]]\s*`[^]*?[\u0080-\uffff]/.test(code)) return [];
  const found: Array<{ tag: string; text: string }> = [];
  const visit = (value: unknown) => {
    if (Array.isArray(value)) value.forEach(visit);
    else if (value && typeof value === "object") {
      const node = value as Node & { tag?: Node; quasi?: Node & { quasis: Node[] } };
      if (node.type === "TaggedTemplateExpression")
        for (const part of node.quasi!.quasis) {
          const text = code.slice(part.start, part.end);
          if (NON_ASCII.test(text)) found.push({ tag: code.slice(node.tag!.start, node.tag!.end), text });
        }
      Object.values(node).forEach(visit);
    }
  };
  visit(parse(code));
  return found;
}

export function asciiSourcePlugin(): Plugin {
  return {
    name: "ascii-source",
    apply: "build",
    // The app's own tags (`tx`) read the cooked text; a package's may not.
    transform: {
      filter: { id: /\.[cm]?[jt]sx?$/, code: /[\u0080-\uffff]/ },
      handler(code, id) {
        if (!id.includes("node_modules") && !code.includes(".raw`")) return;
        const vendored = id.includes("node_modules");
        const unsafe = taggedNonAscii(code, (text) => this.parse(text)).find((t) => vendored || t.tag.endsWith(".raw"));
        if (unsafe)
          this.error(`${unsafe.tag}\`${unsafe.text}\` may be read as written: escape its non-ASCII characters`);
      },
    },
    generateBundle: {
      order: "post",
      handler(_, bundle) {
        for (const file of Object.values(bundle)) {
          if (file.type === "chunk") file.code = asciiSource(file.code);
          else if (/\.m?js$/.test(file.fileName))
            file.source = asciiSource(
              typeof file.source === "string" ? file.source : new TextDecoder().decode(file.source),
            );
        }
      },
    },
  };
}
