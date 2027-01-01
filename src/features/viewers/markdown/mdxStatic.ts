/**
 * Line-preserving static preprocessor and executable-construct detector for `.mdx` files.
 *
 * Safe mode renders `.mdx` through the sanitized Markdown pipeline without running any
 * JavaScript, while keeping every newline count intact so source-to-preview scroll sync,
 * Preview Only caret tracking, and Find in Preview align with exact source lines.
 */

export interface StaticMdxAnalysis {
  markdownText: string;
  hasExecutableCode: boolean;
}

const CALLOUT_TAGS: Record<string, string> = {
  Note: "note",
  Tip: "tip",
  Info: "info",
  Warning: "warning",
  Caution: "danger",
  Danger: "danger",
  Check: "check",
  Callout: "info",
};

const CALLOUT_DEFAULTS: Record<string, string> = {
  note: "Note",
  tip: "Tip",
  info: "Info",
  warning: "Warning",
  danger: "Warning",
  check: "Check",
};

const BUILTIN_DOC_TAGS = new Set([
  ...Object.keys(CALLOUT_TAGS),
  "Card",
  "CardGroup",
  "Cols",
  "Steps",
  "Step",
  "Tabs",
  "Tab",
  "CodeGroup",
  "Accordion",
  "AccordionGroup",
  "Expandable",
  "Frame",
  "Badge",
  "Update",
  "ParamField",
  "ResponseField",
  "Icon",
]);

const escapeHtml = (s: string) =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

const sameNewlines = (s: string) => "\n".repeat((s.match(/\n/g) ?? []).length);

function padNewlines(replacement: string, original: string): string {
  const want = (original.match(/\n/g) ?? []).length;
  const have = (replacement.match(/\n/g) ?? []).length;
  if (have === want) return replacement;
  if (have < want) return replacement + "\n".repeat(want - have);
  // Collapse excess newlines if replacement ever had more (should not happen).
  let extra = have - want;
  return replacement.replace(/\n/g, (m) => (extra-- > 0 ? " " : m));
}

function readAttr(attrs: string, name: string): string | null {
  const dq = new RegExp(`(?:^|\\s)${name}\\s*=\\s*"([^"]*)"`).exec(attrs);
  if (dq) return dq[1]!;
  const sq = new RegExp(`(?:^|\\s)${name}\\s*=\\s*'([^']*)'`).exec(attrs);
  if (sq) return sq[1]!;
  const exprStart = new RegExp(`(?:^|\\s)${name}\\s*=\\s*\\{`).exec(attrs);
  if (exprStart) {
    let depth = 1;
    let i = exprStart.index + exprStart[0].length;
    const start = i;
    while (i < attrs.length && depth > 0) {
      const ch = attrs[i]!;
      if (ch === '"' || ch === "'") {
        i++;
        while (i < attrs.length && attrs[i] !== ch) {
          if (attrs[i] === "\\") i++;
          i++;
        }
      } else if (ch === "{") {
        depth++;
      } else if (ch === "}") {
        depth--;
        if (depth === 0) {
          return attrs
            .slice(start, i)
            .trim()
            .replace(/^["']|["']$/g, "");
        }
      }
      i++;
    }
  }
  return null;
}

function transformDocTag(closing: boolean, tagName: string, attrs: string, selfClosing: boolean): string | null {
  if (!BUILTIN_DOC_TAGS.has(tagName)) return null;

  if (tagName in CALLOUT_TAGS) {
    if (closing) return "</aside>";
    const rawType = readAttr(attrs, "type")?.toLowerCase();
    const kind =
      rawType && rawType in CALLOUT_DEFAULTS ? rawType : rawType === "error" ? "danger" : CALLOUT_TAGS[tagName]!;
    const title = readAttr(attrs, "title") ?? CALLOUT_DEFAULTS[kind] ?? "Note";
    const head = `<aside data-mdx-callout="${escapeHtml(kind)}"><p data-mdx-callout-title="">${escapeHtml(title)}</p>`;
    return selfClosing ? `${head}</aside>` : head;
  }

  switch (tagName) {
    case "CardGroup":
    case "Cols": {
      if (closing) return "</div>";
      const colsNum = Math.max(1, Math.min(4, Number.parseInt(readAttr(attrs, "cols") ?? "2", 10) || 2));
      return selfClosing ? `<div data-mdx-cards="${colsNum}"></div>` : `<div data-mdx-cards="${colsNum}">`;
    }
    case "Card": {
      if (closing) return "</div>";
      const title = readAttr(attrs, "title");
      const href = readAttr(attrs, "href");
      const titleMarkup = title
        ? `<p data-mdx-card-title="">${href ? `<a href="${escapeHtml(href)}">${escapeHtml(title)}</a>` : escapeHtml(title)}</p>`
        : "";
      return selfClosing ? `<div data-mdx-card="">${titleMarkup}</div>` : `<div data-mdx-card="">${titleMarkup}`;
    }
    case "Steps":
      return closing ? "</div>" : selfClosing ? '<div data-mdx-steps=""></div>' : '<div data-mdx-steps="">';
    case "Step": {
      if (closing) return "</div>";
      const title = readAttr(attrs, "title");
      const titleMarkup = title ? `<p data-mdx-step-title="">${escapeHtml(title)}</p>` : "";
      return selfClosing ? `<div data-mdx-step="">${titleMarkup}</div>` : `<div data-mdx-step="">${titleMarkup}`;
    }
    case "Tabs":
    case "CodeGroup":
      return closing ? "</div>" : selfClosing ? '<div data-mdx-tabs=""></div>' : '<div data-mdx-tabs="">';
    case "Tab": {
      if (closing) return "</section>";
      const label = readAttr(attrs, "title") ?? readAttr(attrs, "label") ?? readAttr(attrs, "value");
      const head = `<section data-mdx-tab="">${label ? `<p data-mdx-tab-title="">${escapeHtml(label)}</p>` : ""}`;
      return selfClosing ? `${head}</section>` : head;
    }
    case "AccordionGroup":
      return closing ? "</div>" : selfClosing ? '<div data-mdx-accordions=""></div>' : '<div data-mdx-accordions="">';
    case "Accordion":
    case "Expandable": {
      if (closing) return "</details>";
      const title = readAttr(attrs, "title") ?? "Details";
      const open = /\bdefaultOpen(?:\s*=\s*(?:\{true\}|"true"))?(?=\s|\/|>|$)/.test(attrs) ? " open" : "";
      const head = `<details${open}><summary>${escapeHtml(title)}</summary>`;
      return selfClosing ? `${head}</details>` : head;
    }
    case "Frame": {
      if (closing) return "</figure>";
      const caption = readAttr(attrs, "caption");
      const cap = caption ? `<figcaption>${escapeHtml(caption)}</figcaption>` : "";
      return selfClosing ? `<figure data-mdx-frame="">${cap}</figure>` : `<figure data-mdx-frame="">${cap}`;
    }
    case "Badge":
      return closing ? "</span>" : selfClosing ? '<span data-mdx-badge=""></span>' : '<span data-mdx-badge="">';
    case "Update": {
      if (closing) return "</section>";
      const label = readAttr(attrs, "label") ?? "";
      const desc = readAttr(attrs, "description") ?? "";
      const head =
        label || desc
          ? `<p data-mdx-update-head=""><strong>${escapeHtml(label)}</strong>${desc ? ` <span>${escapeHtml(desc)}</span>` : ""}</p>`
          : "";
      return selfClosing ? `<section data-mdx-update="">${head}</section>` : `<section data-mdx-update="">${head}`;
    }
    case "ParamField":
    case "ResponseField": {
      if (closing) return "</div>";
      const name =
        readAttr(attrs, "name") ??
        readAttr(attrs, "path") ??
        readAttr(attrs, "body") ??
        readAttr(attrs, "query") ??
        readAttr(attrs, "header") ??
        "param";
      const type = readAttr(attrs, "type");
      const required = /\brequired(?:\s*=\s*(?:\{true\}|"true"))?(?=\s|\/|>|$)/.test(attrs);
      const head = `<p data-mdx-param-head=""><code>${escapeHtml(name)}</code>${type ? ` <span>${escapeHtml(type)}</span>` : ""}${required ? ' <strong data-mdx-badge="">required</strong>' : ""}</p>`;
      return selfClosing ? `<div data-mdx-param="">${head}</div>` : `<div data-mdx-param="">${head}`;
    }
    case "Icon":
      return closing || selfClosing ? "" : "";
    default:
      return null;
  }
}

/** Strips inline backtick spans from a prose line so code samples don't trigger JSX detection. */
function withoutInlineCode(line: string): string {
  let out = "";
  let i = 0;
  while (i < line.length) {
    if (line[i] === "`") {
      let ticks = 1;
      while (i + ticks < line.length && line[i + ticks] === "`") ticks++;
      const delim = "`".repeat(ticks);
      const close = line.indexOf(delim, i + ticks);
      if (close >= 0) {
        i = close + ticks;
        continue;
      }
    }
    out += line[i]!;
    i++;
  }
  return out;
}

function hasJsxOrExpression(segment: string): boolean {
  const lines = segment.split("\n");
  for (const rawLine of lines) {
    const clean = withoutInlineCode(rawLine);
    // Any UpperCase JSX component (`<CardGroup>`, `<Steps>`, `<Note>`, `<MyWidget>`, etc.)
    if (/<\/?[A-Z][\w.]*(?=[\s/>]|$)/.test(clean)) {
      return true;
    }
    for (let i = 0; i < clean.length; i++) {
      if (clean[i] === "{" && (i === 0 || clean[i - 1] !== "\\")) {
        const close = clean.indexOf("}", i + 1);
        if (close > i + 1) return true;
      }
    }
  }
  return false;
}

function processNonFenceChunk(chunk: string): { out: string; executable: boolean } {
  let executable = false;

  // 1. Strip `{/* ... */}` MDX comments while preserving exact line count. One around another reopens after its
  // end, `*//*/}`, and goes on.
  let text = chunk.replace(/\{\/\*(?:\*\/\/\*|(?!\*\/\/\*)[\s\S])*?\*\/\}/g, (m) => sameNewlines(m));

  // 2. Strip top-level ESM `import ...` and `export ...` blocks while preserving exact line count.
  const lines = text.split("\n");
  let i = 0;
  while (i < lines.length) {
    const trimmed = lines[i]!.trim();
    const isImport = /^import\s+(?:[\w*{]|["'])/.test(trimmed) && !trimmed.startsWith("import(");
    const isExport = /^export\s+(?:\*|default\b|const\b|let\b|var\b|function\b|class\b|\{)/.test(trimmed);

    if (isImport || isExport) {
      executable = true;
      let braceDepth = 0;
      let parenDepth = 0;
      let inFromClause = isImport && !/\bfrom\s+["']/.test(trimmed) && !/^import\s+["']/.test(trimmed);
      while (i < lines.length) {
        const l = lines[i]!;
        for (const ch of l) {
          if (ch === "{") braceDepth++;
          else if (ch === "}") braceDepth = Math.max(0, braceDepth - 1);
          else if (ch === "(") parenDepth++;
          else if (ch === ")") parenDepth = Math.max(0, parenDepth - 1);
        }
        if (inFromClause && /\bfrom\s+["'][^"']+["']/.test(l)) {
          inFromClause = false;
        }
        lines[i] = "";
        i++;
        if (braceDepth === 0 && parenDepth === 0 && !inFromClause) break;
      }
      continue;
    }
    i++;
  }
  text = lines.join("\n");

  // 3. Detect JSX component tags or `{expr}` expressions before rewriting built-in doc tags for safe preview.
  if (hasJsxOrExpression(text)) {
    executable = true;
  }

  // 4. Rewrite built-in documentation MDX tags (`<Note>`, `<CardGroup>`, `<Steps>`, `<Tabs>`, etc.)
  // into sanitized container HTML while keeping exact newline counts.
  text = text.replace(
    /([ \t]*)<(\/?)([A-Z][A-Za-z0-9]*)((?:\s+[A-Za-z_][\w:-]*(?:\s*=\s*(?:"[^"]*"|'[^']*'|\{(?:[^{}"']|"[^"]*"|'[^']*'|\{[^{}]*\})*\}|[^\s"'=<>`]+))?)*\s*)(\/?)>/g,
    (full, leadSpaces: string, slash: string, tagName: string, attrs: string, selfSlash: string) => {
      const html = transformDocTag(slash === "/", tagName, attrs ?? "", selfSlash === "/");
      if (html === null) return full;
      // Cap leading indentation at 2 spaces so nested tags never become 4-space indented code blocks.
      const safeIndent = leadSpaces.length > 2 ? "  " : leadSpaces;
      return padNewlines(`${safeIndent}${html}`, full);
    },
  );

  // 5. Normalize JSX HTML media/container attributes (`className`, `playsInline`, `autoPlay`,
  // `<video ... />` self-closing tags, and `<video><source src="..." /></video>`) for HTML5 + DOMPurify.
  text = text.replace(
    /<(video|audio)\b([^/>]*)>([\s\S]*?)<\/\1>/g,
    (full, tag: string, attrs: string, inner: string) => {
      if (/\bsrc\s*=/.test(attrs)) return full;
      const srcMatch = /<source\b[^>]*\bsrc\s*=\s*(?:"([^"]*)"|'([^']*)')/.exec(inner);
      const foundSrc = srcMatch?.[1] ?? srcMatch?.[2];
      if (!foundSrc) return full;
      const cleanedInner = inner.replace(/<source\b[^>]*\/?>(?:<\/source>)?/g, (m) => sameNewlines(m));
      return padNewlines(`<${tag}${attrs} src="${escapeHtml(foundSrc)}">${cleanedInner}</${tag}>`, full);
    },
  );

  text = text.replace(
    /<(video|audio|img|div|span|figure)\b((?:\s+[A-Za-z_][\w:-]*(?:\s*=\s*(?:"[^"]*"|'[^']*'|\{[^{}]*\}|[^\s"'=<>`]+))?)*\s*)(\/?)>/g,
    (full, tag: string, rawAttrs: string, selfSlash: string) => {
      const normalizedAttrs = (rawAttrs ?? "")
        .replace(/\bclassName(?=\s*=)/g, "class")
        .replace(/\bautoPlay(?=\s|\/|>|=)/g, "autoplay")
        .replace(/\bplaysInline(?=\s|\/|>|=)/g, "playsinline")
        .replace(/\b(controls|autoplay|loop|muted|playsinline)\s*=\s*\{true\}/g, "$1")
        .replace(/\s+\b(?:controls|autoplay|loop|muted|playsinline)\s*=\s*\{false\}/g, "");
      if (selfSlash === "/" && (tag === "video" || tag === "audio")) {
        return padNewlines(`<${tag}${normalizedAttrs}></${tag}>`, full);
      }
      return padNewlines(`<${tag}${normalizedAttrs}${selfSlash}>`, full);
    },
  );

  return { out: text, executable };
}

export function analyzeAndPreprocessMdx(source: string): StaticMdxAnalysis {
  const lines = source.split("\n");
  const outParts: string[] = [];
  let hasExecutableCode = false;
  let idx = 0;

  // Preserve YAML frontmatter (`--- ... ---`) at the top verbatim.
  if (lines[0] !== undefined && /^---[ \t]*\r?$/.test(lines[0])) {
    let end = 1;
    while (end < lines.length && !/^(?:---|\.\.\.)[ \t]*\r?$/.test(lines[end]!)) {
      end++;
    }
    if (end < lines.length) {
      outParts.push(lines.slice(0, end + 1).join("\n"));
      idx = end + 1;
    }
  }

  let proseStart = idx;
  while (idx < lines.length) {
    const fenceMatch = /^[ \t]{0,3}(`{3,}|~{3,})/.exec(lines[idx]!);
    if (!fenceMatch) {
      idx++;
      continue;
    }

    if (idx > proseStart) {
      const processed = processNonFenceChunk(lines.slice(proseStart, idx).join("\n"));
      if (processed.executable) hasExecutableCode = true;
      outParts.push(processed.out);
    }

    const marker = fenceMatch[1]!;
    const fenceChar = marker[0]!;
    const fenceLen = marker.length;
    const closeRe = new RegExp(`^[ \\t]{0,3}${fenceChar}{${fenceLen},}[ \\t]*\\r?$`);
    const fenceStart = idx;
    idx++;
    while (idx < lines.length && !closeRe.test(lines[idx]!)) {
      idx++;
    }
    if (idx < lines.length) idx++;
    outParts.push(lines.slice(fenceStart, idx).join("\n"));
    proseStart = idx;
  }

  if (proseStart < lines.length) {
    const processed = processNonFenceChunk(lines.slice(proseStart).join("\n"));
    if (processed.executable) hasExecutableCode = true;
    outParts.push(processed.out);
  }

  return {
    markdownText: outParts.join("\n"),
    hasExecutableCode,
  };
}
