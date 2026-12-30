/** Go string literals and the Go-syntax representation fmt prints with %#v. */
const ESCAPES: Record<string, number> = { a: 7, b: 8, t: 9, n: 10, v: 11, f: 12, r: 13, '"': 34, "\\": 92 };

export function goString(value: string): string | null {
  if (/^`[^`]*`$/.test(value)) return value.slice(1, -1);
  if (!value.startsWith('"') || !value.endsWith('"') || value.length < 2) return null;
  // Octal and \x escapes are bytes, including when several of them encode one character.
  const encoder = new TextEncoder();
  const bytes: number[] = [];
  for (const [part, escape] of value
    .slice(1, -1)
    .matchAll(/\\(x[\da-fA-F]{2}|u[\da-fA-F]{4}|U[\da-fA-F]{8}|[0-7]{3}|.)|[^"\\]+|./gs)) {
    if (!escape) {
      if (part === '"' || part === "\\") return null;
      for (const byte of encoder.encode(part)) bytes.push(byte);
    } else if (escape.length === 1) {
      const byte = ESCAPES[escape];
      if (byte === undefined) return null;
      bytes.push(byte);
    } else if (escape.length === 3) {
      const byte = escape[0] === "x" ? Number.parseInt(escape.slice(1), 16) : Number.parseInt(escape, 8);
      if (byte > 255) return null;
      bytes.push(byte);
    } else {
      const code = Number.parseInt(escape.slice(1), 16);
      if (code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) return null;
      for (const byte of encoder.encode(String.fromCodePoint(code))) bytes.push(byte);
    }
  }
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(new Uint8Array(bytes));
  } catch {
    return null;
  }
}

interface Group {
  close: string;
  composite: boolean;
  bytes: boolean;
  count: number;
}

/** Only reflow separators directly inside a composite, never inside a type, call or quoted value. */
export function goValue(value: string): { text: string; pointer: boolean } {
  const groups: Group[] = [];
  let depth = 0;
  let pointer = false;
  let from = 0;
  const out: string[] = [];
  const newline = () => "\n" + "\t".repeat(depth);

  for (let i = 0; i < value.length; i++) {
    const c = value[i]!;
    if (c === '"' || c === "'" || c === "`") {
      while (++i < value.length && value[i] !== c) {
        if (value[i] === "\\" && c !== "`") i++;
      }
      if (i >= value.length) return { text: value, pointer };
      continue;
    }
    if (
      c === "0" &&
      value[i + 1] === "x" &&
      (!i || /[(:,{\s]/.test(value[i - 1]!)) &&
      /^(?:0xc[\da-f]{7,}\b|0x[\da-f]+\))/i.test(value.slice(i))
    )
      pointer = true;
    const group = groups.at(-1);
    if (c === "{" || c === "(" || c === "[") {
      const prefix = value.slice(from, i);
      const composite = c === "{" && !/\b(?:struct|interface)\s*$/.test(prefix) && value[i + 1] !== "}";
      groups.push({
        close: c === "{" ? "}" : c === "(" ? ")" : "]",
        composite,
        bytes: composite && /\[\](?:byte|uint8)$/.test(prefix),
        count: 0,
      });
      if (composite) {
        if (++depth > 100) return { text: value, pointer };
        out.push(prefix.trimStart(), "{", newline());
        from = i + 1;
      }
    } else if (c === ")" || c === "]" || c === "}") {
      if (!group || groups.pop()!.close !== c) return { text: value, pointer };
      if (group.composite) {
        const last = value.slice(from, i).trim().replace(/,$/, "").trimEnd();
        if (!last && out.at(-1) !== "}") return { text: value, pointer };
        depth--;
        out.push(last, ",", newline(), "}");
        from = i + 1;
      }
    } else if (group?.composite && (c === "," || c === ":")) {
      if (c === "," && /^\s*}/.test(value.slice(i + 1))) continue;
      const part = value.slice(from, i).trim();
      if (!part && out.at(-1) !== "}") return { text: value, pointer };
      out.push(part, c, c === ":" || (group.bytes && ++group.count % 16 !== 0) ? " " : newline());
      from = i + 1;
    }
  }
  return { text: groups.length ? value : out.join("") + value.slice(from), pointer };
}
