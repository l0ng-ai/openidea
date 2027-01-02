// @vitest-environment node
/**
 * Keeps the source-text catalogs (`locales/text/<locale>.json`) in step with the
 * English text written at call sites. Their keys are the English text itself, so
 * rewording a string at its call site silently drops its translation; these tests
 * fail instead, and also on catalog entries whose text no longer exists.
 *
 * Text counts as translatable when it is a literal (or a branch of `?:` / `??` /
 * `||` around one) that reaches the translation layer directly:
 *   - the first argument of `tx` / `txPart` / `txTemplate`, or of a function bound from
 *     `useTx()` / `useTxTemplate()` in the same file;
 *   - the plain-text children of `<T>` and the other `TEXT_CHILDREN` primitives;
 *   - a `TEXT_PROPS` attribute of a component (`<Row hint="…">`), and `data-tooltip`;
 *   - a `TEXT_PROPS` property of an object literal (`{ label: "…" }`): actions, menu
 *     items, select options, dialogs, notifications, settings pages, tool windows;
 *   - the text arguments of `showHint` and `showError`.
 * Text built at runtime is written with the `tx` tag (`` tx`Cannot open ${path}` ``),
 * which looks up `"Cannot open {path}"`; untagged template literals are checked
 * where the text is matched against `{name}` templates (`txTemplate`, hints,
 * notification titles). Elsewhere the lookup is exact, so an untagged template
 * literal can never be translated: it fails here unless `TEMPLATES_AS_WRITTEN` lists
 * it. Tagged or matched text must not splice in English words to be read as part of
 * the sentence (`${kind.toLowerCase()}`, `${n === 1 ? "" : "s"}`): those need one
 * text per variant.
 *
 * Not seen: text kept in a variable or built by a helper before it reaches `tx`,
 * and text sent by the backend. Their entries count as used (not stale) as long as
 * the text appears as a literal anywhere in `src/`, the Rust crates, `languages/` or `generators/`.
 *
 * Message keys are checked too: a literal key given to `t`, or to a function bound
 * from `useT()` in the same file, must exist in `en.json`; otherwise the UI shows the
 * raw key. Keys built at runtime or passed through a helper are not seen.
 */
import { readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import en from "./en.json";

const ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const TEXT_DIR = new URL("./text/", import.meta.url);

/** Props / object keys whose string value the UI passes through `tx`. */
const TEXT_PROPS = new Set([
  "aria-label",
  "body",
  "cancelLabel",
  "category",
  "checkbox",
  "description",
  "detail",
  "emptyLabel",
  "hint",
  "label",
  "message",
  "ok",
  "okLabel",
  "placeholder",
  "text",
  "title",
  "tooltip",
]);

/** Components whose plain-text children are translated. */
const TEXT_CHILDREN = new Set(["T", "Button", "Dialog"]);

const HINTS = new Set(["showHint"]);
const ERRORS = new Set(["showError"]);
const NOTIFY = new Set(["notify"]);

/** Code templates shown as written, and the in-memory backends of plain-browser development. */
const UNCHECKED_FILES = new Set([
  // Pre-module failure UI carries its own English/Chinese text when catalogs cannot load.
  "public/boot.js",
  "src/editor/core/backend.ts",
  "src/features/plugins/backend.ts",
  "src/features/tools/backend.ts",
  "src/features/templates/files/builtins.ts",
  "src/features/templates/live/builtins.ts",
  "src/features/templates/live/surrounders.ts",
  "src/features/templates/postfix/model.ts",
]);

/** Entries for text the code assembles from parts, which no literal spells out. */
const BUILT_AT_RUNTIME = new Set<string>([
  // crates/ide-tools/src/vue.rs, with the release of Vue 2 projects filled in.
  "This project needs Vue Language Server 3.0.x. Install it from the project's Settings › Languages & Frameworks › Language Servers.",
  // crates/ide-agent/src/skill_installer.rs and plugins/mod.rs, with "skill" or "plugin" filled in.
  "Preview the skill again before installing it",
  "{repository}: GitHub returned a truncated file listing; the skill cannot be verified",
  "{repository}: GitHub returned a truncated file listing; the plugin cannot be verified",
  "{path} is a symlink or file, not a skill folder",
  "{path} is a symlink or file, not a plugin folder",
  "Invalid plugin name `{name}`",
  "Invalid marketplace name `{name}`",
  "Invalid GitHub owner {name}",
  "Invalid GitHub repository {name}",
]);

/** Text that stays as written in every locale: names, code, formats, shortcuts. */
const UNTRANSLATED = new Set<string>([
  "dotnet test",
  "netcoredbg (.NET)",
  "php-debug (PHP)",
  "rdbg (Ruby)",
  // Product names
  "Cargo",
  "CMake",
  "Flutter",
  "Go Playground",
  "Prettier",
  "oxfmt",
  "Biome",
  "dprint",
  "Ruff",
  "Cypress",
  "IntelliJ IDEA",
  "GitHub",
  "Composer",
  "PHPStan",
  "PHP-CS-Fixer",
  "Laravel Pint",
  "Xdebug",
  "Zig",
  "YAML",
  // Resource kinds of a browser's network panel
  "Fetch/XHR",
  "JS",
  "CSS",
  "Chrome",
  "Edge",
  "Safari",
  "Firefox",
  "Electron",
  "JaCoCo",
  // Docker run target placeholder values
  "compose.yaml",
  "python:3.12",
  // The Laravel Pint configuration file placeholder.
  "pint.json",
  "composer.json",
  // Go environment variables and placeholder values
  "CGO",
  "GOPROXY",
  "GOPRIVATE",
  "GOFLAGS",
  "GONOPROXY",
  "GONOSUMDB",
  "GOSUMDB",
  "GOMODCACHE",
  "GOTOOLCHAIN",
  "GOWORK",
  "go1.22",
  "_test.go",
  "integration debug",
  "loopvar,rangefunc",
  // SSH and run-target placeholders
  "SSH",
  "WSL",
  "example.com",
  "proxy.example.com",
  // The WebDAV settings username placeholder.
  "user@example.com",
  "java",
  "node",
  "php",
  "python3",
  // Command Rules pattern placeholders
  "cargo test",
  "rm -rf *",
  // Agent Memory filenames, globs and CLI names
  "AGENTS.md",
  "Gemini CLI",
  "Hermes Agent",
  "rust-ipc-conventions",
  "crates/**/*.rs, src/**/*.tsx",
  "src/**/*.tsx",
  // Agent Automations cron, timezone and command syntax placeholders
  "0 9,15 * * MON-FRI",
  "America/Los_Angeles",
  "<10m|1h> <prompt>",
  "<15m|2h> <prompt>",
  "<prompt>",
  '---\nversion: 1\nname: "Morning Triage"\nschedule:\n  kind: cron\n  expression: "0 9 * * MON-FRI"\n  timeZone: "local"\n---\n\nCheck open PRs and CI status.',
  // Products, tools and formats
  "Amazon Aurora MySQL",
  "Amazon Redshift",
  "basedpyright",
  "Cargo Check",
  "Clippy",
  "ClickHouse",
  "CockroachDB",
  "CodeLLDB",
  "CodeLLDB (Rust, C, C++)",
  "CSV",
  "debugpy",
  "debugpy (Python)",
  "Delve",
  "Delve (Go)",
  "Docker",
  "Docker Compose",
  "Dockerfile",
  "Eclipse",
  "Eclipse (macOS)",
  "Eclipse Temurin",
  "EditorConfig",
  "Epytext",
  "Flutter",
  "Git",
  "GitHub",
  "github/awesome-copilot",
  "Go",
  "Godot",
  "Google",
  "Gradle",
  "GraphQL",
  "Greenplum",
  "Java",
  "java-debug (Java)",
  "js-debug (Node.js / TypeScript)",
  "JSON",
  "lldb-dap (C, C++, Swift)",
  "MariaDB",
  "Markdown",
  "Maven",
  "MySQL",
  "Neon",
  "Node.js",
  "NumPy",
  "PHP",
  "Python",
  "npm",
  "npx",
  "OpenIDEA",
  "Oracle",
  "Snowflake",
  "Spring",
  "Spring Boot",
  "PostgreSQL",
  "Pyrefly",
  "Pyright",
  "pytest",
  "reStructuredText",
  "Rust",
  "Rustfmt",
  "SingleStore",
  "SQLite",
  "StarRocks",
  "Supabase",
  "TiDB",
  "TimescaleDB",
  "TSV",
  "ty",
  "TypeScript",
  "Vim",
  "YugabyteDB",
  // Key names, shortcuts and terms that read the same in Chinese UIs
  "<null>",
  "Backspace",
  "Code Vision",
  "Enter",
  "Fixup",
  "Fixup…",
  "IDE",
  "localhost",
  "mod tests",
  "MongoDB",
  "Windows (\\r\\n)",
  // Terms, keywords and acronyms kept in English
  "DDL",
  "GOPATH",
  "GOROOT",
  "HEAD",
  "HTTP",
  "SOCKS5",
  "JAR",
  "JDK",
  "JDK 1.4.x",
  "JDK 5 - 8",
  "JPA",
  "JRE",
  "LTS",
  "NULL",
  "ORDER BY",
  "SDK",
  "SOCKS",
  "SSH/SSL",
  "SSL",
  "TODO",
  "URL",
  "VCS",
  "WAR",
  "Web",
  "WHERE",
  "WIP",
  // Code, commands and example values
  '"value"',
  "at org.example.",
  "bastion.example.com",
  "build --info",
  "className()",
  "claude, codex",
  "clean install -DskipTests",
  "com.example.* -com.example.generated.*",
  "com.example.Main",
  "com.example.Service#process, main.run, parse",
  "docker-compose.yml; docker-compose.override.yml",
  "file:src//*&&!file:*test*",
  "git pull --no-rebase --ff",
  "git pull --rebase",
  "go env GOPATH",
  "java.lang.IllegalStateException, com.example.Outer$Failure",
  "System.IO.IOException",
  "kebab-case",
  "KEY=value; OTHER=value",
  "main.py",
  "my-mcp-server",
  "mysite.settings_test",
  "NAME",
  "NAME=value; OTHER=value",
  "node_modules/typescript",
  "out",
  "PascalCase",
  "polls.tests",
  "CalculatorTest::testAdd",
  "phpunit.xml",
  "PHPUnit",
  "src/main/webapp",
  "target/classes",
  "target/test-classes",
  "tests/Unit",
  "vendor/bin/phpunit",
  "pylyzer --server",
  "pyproject.toml, .git",
  "run pytest",
  "run python",
  "snake_case",
  "tests",
  "uvicorn",
  '{ "section": { "key": "value" } }',
  // Identifiers that only look like text: icon names, error codes, categories, console output
  "app",
  "cancelled",
  "fileTypes/text",
  "info",
  "languageServer",
  "process",
  "Running processes requires the desktop app.\n",
  "text",
]);

/** Locales that must translate every UI text; the others show English for text they lack. */
const COMPLETE_LOCALES = new Set(["zh"]);

/**
 * Template literals that reach an exact lookup on purpose: the text around the
 * values is code or a format that reads the same in every locale.
 */
const TEMPLATES_AS_WRITTEN = new Set<string>([
  "{name} (#[cfg(test)])", // Rust attribute after a module name
  "HEAD ({renamedFrom})", // Git revision and a path
  "var({m}) = {fill}", // a CSS custom property and the color it resolves to
]);

/**
 * How a text is found in a catalog: as written (`exact`), by matching `{name}`
 * templates (`pattern`, see `txTemplate`), or by its literal parts (`shape`, the `tx` tag).
 */
type Match = "exact" | "pattern" | "shape";

interface Use {
  text: string;
  at: string;
  match: Match;
}

function walk(dir: string, accept: (path: string) => boolean, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = `${dir}/${entry.name}`;
    if (entry.isDirectory()) {
      if (entry.name !== "node_modules" && entry.name !== "target") walk(path, accept, out);
    } else if (accept(path)) out.push(path);
  }
  return out;
}

const isTest = (path: string) => /\.test\.tsx?$|\/__tests__\/|\/src\/test\//.test(path);

const ENTITIES: Record<string, string> = { amp: "&", apos: "'", quot: '"', lt: "<", gt: ">", nbsp: "\u00a0" };

function decodeEntities(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#\d+|\w+);/gi, (m, e: string) => {
    if (e[0] === "#")
      return String.fromCodePoint(e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : Number(e.slice(1)));
    return ENTITIES[e] ?? m;
  });
}

/** JSX text as React renders it: lines trimmed, blank ones dropped, the rest joined with a space. */
function jsxText(raw: string): string {
  const lines = raw.split(/\r?\n/);
  if (lines.length === 1) return decodeEntities(raw).trim();
  return decodeEntities(
    lines
      .map((l) => l.trim())
      .filter(Boolean)
      .join(" "),
  );
}

const unwrap = (e: ts.Expression): ts.Expression => (ts.isParenthesizedExpression(e) ? unwrap(e.expression) : e);

/**
 * Template literal text with each `${expr}` as `{name}`; a `${c ? "a" : "b"}` part
 * yields one text per branch (`Formatted {n} line` / `Formatted {n} lines`).
 */
function templateTexts(node: ts.TemplateExpression): string[] {
  let out = [node.head.text];
  for (const span of node.templateSpans) {
    const branches = stringBranches(span.expression);
    const parts = branches ?? [placeholder(span.expression)];
    out = out.flatMap((head) => parts.map((part) => head + part + span.literal.text));
  }
  return out;
}

/** Text of a `tx` tag as it looks it up: every `${expr}` is a placeholder. */
function tagText(node: ts.TemplateLiteral): string {
  if (ts.isNoSubstitutionTemplateLiteral(node)) return node.text;
  return node.head.text + node.templateSpans.map((s) => placeholder(s.expression) + s.literal.text).join("");
}

function placeholder(e: ts.Expression): string {
  const words = e.getText().match(/[A-Za-z_]\w*/g) ?? ["value"];
  return `{${words[words.length - 1]}}`;
}

/** The branches of `c ? "a" : "b"`. */
function stringBranches(expr: ts.Expression): string[] | undefined {
  const e = unwrap(expr);
  if (!ts.isConditionalExpression(e)) return undefined;
  const [a, b] = [unwrap(e.whenTrue), unwrap(e.whenFalse)];
  return ts.isStringLiteralLike(a) && ts.isStringLiteralLike(b) ? [a.text, b.text] : undefined;
}

/** A value that changes the case of English text, to splice it into a sentence. */
function changesCase(expr: ts.Expression): boolean {
  let found = false;
  const visit = (n: ts.Node) => {
    if (ts.isPropertyAccessExpression(n) && /^to(Lower|Upper)Case$/.test(n.name.text)) found = true;
    ts.forEachChild(n, visit);
  };
  visit(expr);
  return found;
}

/** `{anything}` → `{}`, so templates compare regardless of placeholder names. */
const shape = (text: string) => text.replace(/\{[^{}]*\}/g, "{}");

const tagName = (node: ts.JsxOpeningLikeElement) => node.tagName.getText();

const isComponent = (tag: string) => /^[A-Z]/.test(tag) || tag.includes(".");

/** Climbs through expressions that pass a string operand through unchanged. */
function passThrough(node: ts.Node): ts.Node {
  let n = node;
  for (;;) {
    const p = n.parent;
    if (
      p &&
      (ts.isParenthesizedExpression(p) ||
        ts.isAsExpression(p) ||
        ts.isSatisfiesExpression(p) ||
        (ts.isConditionalExpression(p) && p.condition !== n) ||
        (ts.isBinaryExpression(p) &&
          (p.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken ||
            p.operatorToken.kind === ts.SyntaxKind.BarBarToken ||
            (p.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken && p.right === n))))
    ) {
      n = p;
      continue;
    }
    return n;
  }
}

function propName(name: ts.PropertyName | ts.JsxAttributeName): string | undefined {
  return ts.isIdentifier(name) || ts.isStringLiteral(name) ? name.text : undefined;
}

type Sink = "exact" | "template";

const isCallTo = (call: ts.CallExpression, names: Set<string>) => {
  const callee = call.expression;
  const name = ts.isIdentifier(callee) ? callee.text : ts.isPropertyAccessExpression(callee) ? callee.name.text : "";
  return names.has(name);
};

/**
 * How the text at `node` is translated: `exact` (catalog lookup of the whole
 * text), `template` (also matches `{name}` templates, see `txTemplate`), or not at all.
 */
function sinkOf(node: ts.Node, exact: Set<string>, template: Set<string>): Sink | undefined {
  const top = passThrough(node);
  const p = top.parent;
  if (!p) return undefined;
  if (ts.isCallExpression(p)) {
    const i = p.arguments.indexOf(top as ts.Expression);
    if (i === 0 && isCallTo(p, template)) return "template";
    if (i === 0 && isCallTo(p, exact)) return "exact";
    if (i === 1 && isCallTo(p, HINTS)) return "template";
    if (i >= 0 && i <= 1 && isCallTo(p, ERRORS)) return "exact";
    return undefined;
  }
  if (ts.isPropertyAssignment(p)) {
    const name = propName(p.name) ?? "";
    if (p.initializer !== top || !TEXT_PROPS.has(name)) return undefined;
    const call = p.parent.parent;
    // Notification titles go through `txTemplate`.
    if (name === "title" && ts.isCallExpression(call) && isCallTo(call, NOTIFY)) return "template";
    return "exact";
  }
  let attr: ts.Node = p;
  if (ts.isJsxExpression(p)) {
    if (ts.isJsxElement(p.parent)) return TEXT_CHILDREN.has(tagName(p.parent.openingElement)) ? "exact" : undefined;
    attr = p.parent;
  }
  if (ts.isJsxAttribute(attr)) {
    const name = propName(attr.name) ?? "";
    if (name === "data-tooltip") return "exact";
    return TEXT_PROPS.has(name) && isComponent(tagName(attr.parent.parent)) ? "exact" : undefined;
  }
  if (ts.isJsxElement(p)) return TEXT_CHILDREN.has(tagName(p.openingElement)) ? "exact" : undefined;
  return undefined;
}

interface Scan {
  /** Literals that reach the translation layer. */
  translated: Use[];
  /** Every string literal and JSX text, in shape form. */
  literals: Set<string>;
  /** Template literals that reach an exact lookup, which can never match them. */
  untranslatable: Use[];
  /** Translated templates that splice English words into the sentence. */
  spliced: Use[];
  /** Literal message keys given to `t`. */
  keys: Use[];
}

/** Local names of `t` and of the functions bound from `useT()` in a file. */
function messageFunctions(source: string): Set<string> {
  const names = new Set<string>();
  for (const m of source.matchAll(/import\s*\{([^}]*)\}\s*from\s*"(?:@\/platform|\.)\/i18n"/g))
    for (const part of m[1]!.split(",")) {
      const named = /^\s*t(?:\s+as\s+(\w+))?\s*$/.exec(part);
      if (named) names.add(named[1] ?? "t");
    }
  for (const m of source.matchAll(/(?:const|let)\s+(\w+)\s*=\s*useT\(\)/g)) names.add(m[1]!);
  return names;
}

function scanTypeScript(): Scan {
  const translated: Use[] = [];
  const untranslatable: Use[] = [];
  const spliced: Use[] = [];
  const keys: Use[] = [];
  const literals = new Set<string>();
  const files = [
    ...walk(`${ROOT}src`, (p) => /\.tsx?$/.test(p) && !isTest(p) && !p.endsWith("/bindings.ts")),
    `${ROOT}public/boot.js`,
  ];
  for (const file of files) {
    const path = file.slice(ROOT.length);
    const source = readFileSync(file, "utf8");
    const sf = ts.createSourceFile(
      file,
      source,
      ts.ScriptTarget.Latest,
      true,
      file.endsWith("x") ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
    );
    const exact = new Set(["tx", "txPart"]);
    const template = new Set(["txTemplate"]);
    for (const m of source.matchAll(/(?:const|let)\s+(\w+)\s*=\s*useTx(Template)?\(\)/g))
      (m[2] ? template : exact).add(m[1]!);
    const checked = !UNCHECKED_FILES.has(path);
    const messages = messageFunctions(source);
    const where = (node: ts.Node) => `${path}:${sf.getLineAndCharacterOfPosition(node.getStart()).line + 1}`;
    const visit = (node: ts.Node) => {
      if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && messages.has(node.expression.text)) {
        const arg = node.arguments[0] && unwrap(node.arguments[0]);
        const literal = arg && ts.isStringLiteralLike(arg) ? [arg.text] : arg && stringBranches(arg);
        for (const text of literal ?? []) keys.push({ text, at: where(node), match: "exact" });
      }
      if (checked && ts.isTaggedTemplateExpression(node) && ts.isIdentifier(node.tag) && exact.has(node.tag.text)) {
        // Without `${}` the tag looks its text up as written.
        const match = ts.isNoSubstitutionTemplateLiteral(node.template) ? "exact" : "shape";
        const use: Use = { text: tagText(node.template), at: where(node), match };
        translated.push(use);
        if (
          ts.isTemplateExpression(node.template) &&
          node.template.templateSpans.some((s) => stringBranches(s.expression) || changesCase(s.expression))
        )
          spliced.push(use);
      }
      let texts: string[] | undefined;
      if (ts.isStringLiteral(node) && ts.isJsxAttribute(node.parent)) texts = [decodeEntities(node.text)];
      else if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) texts = [node.text];
      else if (ts.isTemplateExpression(node)) texts = templateTexts(node);
      else if (ts.isJsxText(node)) texts = [jsxText(node.text)].filter(Boolean);
      if (texts) {
        for (const text of texts) {
          literals.add(shape(text));
          literals.add(shape(text.trim()));
          // Color scheme trees display the individual segments of grouped attribute names.
          for (const part of text.split(" › ")) literals.add(shape(part));
        }
        const sink = checked ? sinkOf(node, exact, template) : undefined;
        if (sink) {
          const at = where(node);
          if (!ts.isTemplateExpression(node)) for (const text of texts) translated.push({ text, at, match: "exact" });
          else if (sink === "exact") for (const text of texts) untranslatable.push({ text, at, match: "exact" });
          else {
            for (const text of texts) translated.push({ text, at, match: "pattern" });
            if (node.templateSpans.some((s) => changesCase(s.expression)))
              spliced.push({ text: texts[0]!, at, match: "pattern" });
          }
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
  }
  return { translated, literals, untranslatable, spliced, keys };
}

/** Read strings without letting a Rust character literal open a string match. */
function backendLiterals(source: string): string[] {
  const out: string[] = [];
  for (const m of source.matchAll(/'(?:\\.|[^'\\\r\n])'|"((?:[^"\\]|\\[\s\S])*)"/g)) {
    if (m[1] !== undefined) out.push(m[1]);
  }
  return out;
}

it("reads backend messages after quote character literals", () => {
  expect(
    backendLiterals(`let quote = '"'; let message = "Select a .NET project"; let detail = "Expected 'x'";`),
  ).toEqual(["Select a .NET project", "Expected 'x'"]);
});

it("reads backend messages continued over a line", () => {
  expect(backendLiterals('let m = "can\'t rename; \\\n    half renamed"; let n = "Next";')).toEqual([
    "can't rename; \\\n    half renamed",
    "Next",
  ]);
});

/** String literals of the Rust crates and language definitions (backend messages). */
function scanBackend(literals: Set<string>) {
  const files = [
    ...walk(`${ROOT}crates`, (p) => p.endsWith(".rs")),
    ...walk(`${ROOT}src-tauri/src`, (p) => p.endsWith(".rs")),
    ...walk(`${ROOT}languages`, (p) => p.endsWith(".toml")),
    ...walk(`${ROOT}generators`, (p) => p.endsWith(".toml")),
  ];
  for (const file of files)
    for (const literal of backendLiterals(readFileSync(file, "utf8"))) literals.add(shape(literal));
}

/** Text that needs no translation: no words, a path / glob / option, or listed in `UNTRANSLATED`. */
function needsTranslation(text: string): boolean {
  if (UNTRANSLATED.has(text)) return false;
  const words = text.replace(/\{[^{}]*\}/g, "");
  if (!/[A-Za-z]{2}/.test(words)) return false;
  return !/^[-.*~/$#@]|:\/\//.test(words);
}

const scan = scanTypeScript();
scanBackend(scan.literals);

const catalogs = Object.fromEntries(
  readdirSync(TEXT_DIR)
    .filter((f) => f.endsWith(".json"))
    .map((f) => [f.slice(0, -5), JSON.parse(readFileSync(new URL(f, TEXT_DIR), "utf8")) as Record<string, string>]),
);

/** Keys a JSON file defines more than once (at any depth); `JSON.parse` keeps only the last. */
function duplicateKeys(url: URL): string[] {
  const file = ts.parseJsonText(url.pathname, readFileSync(url, "utf8"));
  const duplicates: string[] = [];
  const visit = (node: ts.Node, path: string) => {
    if (ts.isObjectLiteralExpression(node)) {
      const seen = new Set<string>();
      for (const property of node.properties) {
        if (!ts.isPropertyAssignment(property) || !ts.isStringLiteral(property.name)) continue;
        const key = path + property.name.text;
        if (seen.has(key)) duplicates.push(key);
        seen.add(key);
        visit(property.initializer, `${key}.`);
      }
    }
  };
  file.statements.forEach((statement) => visit(statement.expression, ""));
  return duplicates;
}

/** `{name}` templates of a catalog, as `txTemplate` matches them. */
function templatePatterns(catalog: Record<string, string>): RegExp[] {
  return Object.keys(catalog)
    .filter((key) => /\{\w+\}/.test(key))
    .map((key) => {
      const parts = key.split(/\{\w+\}/).map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
      return new RegExp(`^${parts.join("(.+?)")}$`, "s");
    });
}

const report = (uses: Use[]) =>
  [...new Map(uses.map((u) => [u.at, u.text]))].map(([at, text]) => `${at}  ${JSON.stringify(text)}`);

it("passes no template literal UI text to an exact lookup; tag it as tx`…`", () => {
  expect(
    report(scan.untranslatable.filter(({ text }) => needsTranslation(text) && !TEMPLATES_AS_WRITTEN.has(text))),
  ).toEqual([]);
});

it("translates built text as whole sentences, one per variant", () => {
  expect(report(scan.spliced)).toEqual([]);
});

it("reads the imported and bound names of the message function", () => {
  expect(messageFunctions(`import { t, tx } from "@/platform/i18n";`)).toEqual(new Set(["t"]));
  expect(messageFunctions(`import { t as translate, useT } from "./i18n"; const tr = useT();`)).toEqual(
    new Set(["translate", "tr"]),
  );
  // `t` bound from `useTx()` takes English text, not a key.
  expect(messageFunctions(`import { useTx } from "@/platform/i18n"; const t = useTx();`)).toEqual(new Set());
});

it("uses only message keys of the English catalog", () => {
  // Ensure the check cannot pass because the scanner stopped finding keys.
  expect(scan.keys.some((use) => use.text === "app.unsaved.title")).toBe(true);
  expect(report(scan.keys.filter(({ text }) => !Object.hasOwn(en, text)))).toEqual([]);
});

const CATALOG_DIRS: [prefix: string, dir: URL][] = [
  ["", new URL("./", import.meta.url)],
  ["text/", TEXT_DIR],
];

it.each(
  CATALOG_DIRS.flatMap(([prefix, dir]) =>
    readdirSync(dir)
      .filter((f) => f.endsWith(".json"))
      .map((f) => ({ name: `${prefix}${f}`, url: new URL(f, dir) })),
  ),
)("defines each key once in $name", ({ url }) => {
  expect(duplicateKeys(url)).toEqual([]);
});

describe.each(Object.keys(catalogs))("source-text catalog %s", (locale) => {
  const catalog = catalogs[locale]!;
  const patterns = templatePatterns(catalog);
  const shapes = new Set(Object.keys(catalog).map(shape));
  const has = (text: string) => Object.hasOwn(catalog, text);
  // Placeholders of the source stand for any text, as the runtime values would.
  const matchesTemplate = (text: string) => patterns.some((p) => p.test(text.replace(/\{[^{}]*\}/g, "\u0001")));
  const found = ({ text, match }: Use) =>
    has(text) || (match === "pattern" && matchesTemplate(text)) || (match === "shape" && shapes.has(shape(text)));

  it.runIf(COMPLETE_LOCALES.has(locale))("translates every literal UI text", () => {
    const missing = new Map<string, string>();
    for (const use of scan.translated)
      if (!found(use) && needsTranslation(use.text) && !missing.has(use.text)) missing.set(use.text, use.at);
    expect([...missing].map(([text, at]) => `${at}  ${JSON.stringify(text)}`)).toEqual([]);
  });

  it("has one entry per template, whatever its placeholder names", () => {
    const byShape = new Map<string, string[]>();
    for (const key of Object.keys(catalog))
      if (/\{\w+\}/.test(key)) byShape.set(shape(key), [...(byShape.get(shape(key)) ?? []), key]);
    expect([...byShape.values()].filter((keys) => keys.length > 1)).toEqual([]);
  });

  it("has no entries whose text no longer appears in the source", () => {
    const stale = Object.keys(catalog).filter((key) => !scan.literals.has(shape(key)) && !BUILT_AT_RUNTIME.has(key));
    expect(stale).toEqual([]);
  });
});

it("translates the Invert Boolean menu and hint text in Chinese", () => {
  const zh = catalogs.zh as Record<string, string>;
  expect(zh["Invert Boolean…"]).toBe("反转布尔值…");
  expect(zh["Invert Boolean is not supported for {name}"]).toBe("{name} 不支持反转布尔值");
  expect(zh["Caret should be on a boolean variable, parameter, attribute or method"]).toBe(
    "光标应位于布尔变量、参数、属性或方法上",
  );
  expect(zh["Selected code should contain a boolean variable, parameter, attribute or method"]).toBe(
    "所选代码应包含布尔变量、参数、属性或方法",
  );
  expect(zh["A use through an unresolved receiver may refer to this boolean"]).toBe(
    "通过未解析接收者的用法可能指向此布尔值",
  );
  expect(zh["A decorator target may refer to this boolean"]).toBe("装饰器目标可能指向此布尔值");
});
