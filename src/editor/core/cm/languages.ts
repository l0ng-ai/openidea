/**
 * Language support: backend `LanguageInfo` (from `languages()`, fetched once)
 * maps a document's language id to the exact `@codemirror/language-data` name
 * (`uiMode`); the CodeMirror mode is loaded lazily and cached. Comment tokens
 * and indentation fall back to the backend definition when the mode lacks them.
 */
import { EditorState, Prec, type Extension } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import {
  LRLanguage,
  LanguageDescription,
  LanguageSupport,
  StreamLanguage,
  delimitedIndent,
  foldInside,
  foldNodeProp,
  type Language,
  indentNodeProp,
  indentService,
  language as languageFacet,
  syntaxTree,
  type StreamParser,
  type StringStream,
} from "@codemirror/language";
import { NodeProp, type SyntaxNode } from "@lezer/common";
import { styleTags, tags as t } from "@lezer/highlight";
import { languages as languageData } from "@codemirror/language-data";
import type { DocBackend, LanguageInfo } from "../backend";
import type { BracketSyntax } from "./rainbowBrackets";
import { _languageMode, editorsFor } from "@/editor/api";
import { customFileType, customFileTypeForPath, wildcardMatch, type CustomFileType } from "@/platform/fileTypes";
import { JS_TAGS } from "./jsTags";
import { docCommentTags } from "./docCommentTags";
import type { FencedCodeMode } from "./markdown";

let infos: Map<string, LanguageInfo> | null = null;
let infosPromise: Promise<Map<string, LanguageInfo>> | null = null;
let infosBackend: DocBackend | null = null;

export function loadLanguageInfos(backend: DocBackend): Promise<Map<string, LanguageInfo>> {
  infosBackend = backend;
  return (infosPromise ??= backend
    .languages()
    .then((list) => (infos = new Map(list.map((l) => [l.id, l]))))
    .catch((e) => {
      console.warn("languages() failed", e);
      infosPromise = null;
      return (infos = new Map());
    }));
}

export function languageInfo(id: string): LanguageInfo | undefined {
  return infos?.get(id);
}

let syntaxOf: { infos: Map<string, LanguageInfo> | null; syntax: BracketSyntax } | null = null;

/**
 * Rainbow brackets' angle syntax: the `[rainbow-brackets]` node names of every language
 * definition, so embedded code (TypeScript in Vue, HTML in Markdown) is covered too.
 */
export function bracketSyntax(): BracketSyntax {
  if (syntaxOf && syntaxOf.infos === infos) return syntaxOf.syntax;
  const angle = new Set<string>();
  const tags = new Set<string>();
  for (const info of infos?.values() ?? []) {
    for (const name of info.rainbowBrackets?.angle ?? []) angle.add(name);
    for (const name of info.rainbowBrackets?.tags ?? []) tags.add(name);
  }
  syntaxOf = { infos, syntax: { angle: [...angle].sort(), tags: [...tags].sort() } };
  return syntaxOf.syntax;
}

/**
 * The language list changed (a plugin added or removed languages): fetch it
 * again. Open documents follow through their `docLanguage` events.
 */
export function refreshLanguageInfos(): Promise<unknown> {
  infosPromise = null;
  return infosBackend ? loadLanguageInfos(infosBackend) : Promise.resolve();
}

/** Test hook. */
export function _resetLanguages() {
  infos = null;
  infosPromise = null;
}

/**
 * `uiMode` of the backend language for a file name (longest extension first,
 * like the backend's detection); `undefined` when the languages are not loaded
 * or none matches.
 */
export function uiModeForPath(path: string): string | null | undefined {
  if (!infos) return undefined;
  let rest = path.slice(path.lastIndexOf("/") + 1).toLowerCase();
  for (let dot = rest.indexOf("."); dot >= 0; dot = rest.indexOf(".")) {
    rest = rest.slice(dot + 1);
    for (const info of infos.values()) if (info.extensions.includes(rest)) return info.uiMode;
  }
  return undefined;
}

let namesOf: {
  infos: Map<string, LanguageInfo>;
  byExtension: Map<string, LanguageInfo[]>;
  byName: Map<string, LanguageInfo[]>;
  patterns: Array<{ pattern: string; info: LanguageInfo }>;
} | null = null;

/**
 * The backend languages whose definition claims `path`'s file name (an `extension`, longest first, or
 * a `filenames` entry); empty when none does, `undefined` while the languages are not loaded. Settings
 * › File Types and the file's first line are not consulted.
 */
export function languagesForPath(path: string): readonly LanguageInfo[] | undefined {
  if (!infos) return undefined;
  if (namesOf?.infos !== infos) {
    namesOf = { infos, byExtension: new Map(), byName: new Map(), patterns: [] };
    const add = (m: Map<string, LanguageInfo[]>, key: string, info: LanguageInfo) =>
      m.set(key, [...(m.get(key) ?? []), info]);
    for (const info of infos.values()) {
      for (const ext of info.extensions) add(namesOf.byExtension, ext.toLowerCase(), info);
      for (const name of info.filenames ?? []) {
        if (/[*?]/.test(name)) namesOf.patterns.push({ pattern: name.toLowerCase(), info });
        else add(namesOf.byName, name.toLowerCase(), info);
      }
    }
  }
  const name = path.slice(path.lastIndexOf("/") + 1).toLowerCase();
  const found = new Set(namesOf.byName.get(name));
  for (const { pattern, info } of namesOf.patterns) if (wildcardMatch(pattern, name)) found.add(info);
  for (let rest = name, dot = rest.indexOf("."); dot >= 0; dot = rest.indexOf(".")) {
    rest = rest.slice(dot + 1);
    const claimed = namesOf.byExtension.get(rest);
    if (!claimed) continue;
    for (const info of claimed) found.add(info);
    break;
  }
  return [...found];
}

/**
 * Folds the SELECT part of a multi-line SQL statement: from the end of the line with the
 * statement's own `SELECT` keyword (not one inside a subquery) to the statement's end, so the
 * `SELECT …` line and an `INSERT … SELECT`'s INSERT line stay visible.
 */
function foldSelectPart(node: SyntaxNode, state: EditorState) {
  let select: SyntaxNode | null = null;
  for (let child = node.firstChild; child && !select; child = child.nextSibling)
    if (child.name === "Keyword" && state.sliceDoc(child.from, child.to).toLowerCase() === "select") select = child;
  if (!select) return null;
  const line = state.doc.lineAt(select.from);
  return line.to < node.to && line.number !== state.doc.lineAt(node.to).number ? { from: line.to, to: node.to } : null;
}

const supports = new WeakMap<LanguageDescription, Promise<LanguageSupport | null>>();

/** Frontend modes that extend or replace the bundled parsers. */
const OWN_MODES = [
  LanguageDescription.of({
    name: "SQL",
    extensions: ["sql"],
    load: async () => {
      const { sql, StandardSQL } = await import("@codemirror/lang-sql");
      const support = sql({ dialect: StandardSQL });
      // lang-sql tags `"public"."t"` like a string; it names a schema and a table, as IDEA colours it.
      // Its `Parens` node wraps every parenthesised expression (subqueries, `IN (...)`, `VALUES (...)`),
      // which has no backend tree-sitter grammar, so fold it like IDEA folds a bracket block.
      const language = (support.language as LRLanguage).configure({
        props: [
          styleTags({ QuotedIdentifier: t.name }),
          foldNodeProp.add({ Parens: foldInside, Statement: foldSelectPart }),
        ],
      });
      return new LanguageSupport(language, support.support);
    },
  }),
  LanguageDescription.of({
    name: "Julia",
    extensions: ["jl"],
    load: async () => {
      const { julia } = await import("@plutojl/lang-julia");
      const support = julia();
      // The package's call rule matches VariableName nodes, but its grammar
      // represents ordinary call targets as Identifier nodes. Cover those too
      // so a call is not colored like an uncalled variable.
      const language = support.language as LRLanguage;
      return new LanguageSupport(
        language.configure({ props: [styleTags({ "CallExpression/Identifier": t.function(t.variableName) })] }),
        support.support,
      );
    },
  }),
  LanguageDescription.of({
    name: "CMake",
    extensions: ["cmake", "cmake.in"],
    filename: /^(?:CMakeLists\.txt|.*\.cmake(?:\.in)?)$/,
    load: async () => new LanguageSupport((await import("./cmake")).cmakeLanguage),
  }),
  LanguageDescription.of({
    name: "AsciiDoc",
    extensions: ["adoc", "asciidoc"],
    load: () => import("./asciidoc").then((m) => new LanguageSupport(m.asciidocLanguage)),
  }),
  LanguageDescription.of({
    name: "reStructuredText",
    extensions: ["rst"],
    load: () => import("./restructuredtext").then((m) => new LanguageSupport(m.restructuredtextLanguage)),
  }),
  LanguageDescription.of({
    name: "Typst",
    extensions: ["typ"],
    load: async () => new LanguageSupport(StreamLanguage.define((await import("./typst")).typstParser)),
  }),
  LanguageDescription.of({
    name: "Gherkin",
    extensions: ["feature"],
    load: () => import("./gherkin").then((m) => m.gherkinSupport()),
  }),
  LanguageDescription.of({
    name: "Log",
    extensions: ["log"],
    load: () => import("./log").then((m) => new LanguageSupport(m.logLanguage)),
  }),
  LanguageDescription.of({
    name: "Shell",
    load: async () => {
      const { shell } = await import("@codemirror/legacy-modes/mode/shell");
      const { shellInterpolation } = await import("./shellInterpolation");
      return new LanguageSupport(StreamLanguage.define(shellInterpolation(shell)));
    },
  }),
  ...(["Kotlin", "Scala", "Dart", "Groovy", "C#"] as const).map((name) =>
    LanguageDescription.of({
      name,
      load: async () => {
        const { interpolationParser } = await import("./interpolation");
        const modes = await import("@codemirror/legacy-modes/mode/clike");
        const base =
          name === "Groovy"
            ? (await import("@codemirror/legacy-modes/mode/groovy")).groovy
            : modes[name === "C#" ? "csharp" : (name.toLowerCase() as "kotlin" | "scala" | "dart")];
        return new LanguageSupport(StreamLanguage.define(interpolationParser(base, name)));
      },
    }),
  ),
  // CSS, GraphQL, SQL and HTML in tagged template literals (`styled.div`, `gql`, `sql`, `html`).
  ...(
    [
      ["JavaScript", { jsx: true }],
      ["TypeScript", { typescript: true }],
      ["JSX", { jsx: true }],
      ["TSX", { jsx: true, typescript: true }],
    ] as const
  ).map(([name, config]) =>
    LanguageDescription.of({
      name,
      load: () => import("./templateLanguages").then((m) => m.javascriptWithTemplates(config, templateLanguage)),
    }),
  ),
  // JPQL / SQL in `@Query`, SpEL and property placeholders in Spring annotation strings.
  LanguageDescription.of({
    name: "Java",
    load: () => import("./javaInjections").then((m) => m.javaWithInjections()),
  }),
  // Only for template literals: `.graphql` files keep the backend's tree-sitter highlighting.
  LanguageDescription.of({
    name: "GraphQL",
    load: async () => new LanguageSupport(StreamLanguage.define((await import("./graphql")).graphqlParser)),
  }),
  LanguageDescription.of({
    name: "Angular TypeScript",
    load: () => import("./angular/inline").then((m) => m.angularTypescript(templateLanguage)),
  }),
  LanguageDescription.of({ name: "Angular Template", load: () => import("./angular").then((m) => m.angular()) }),
  LanguageDescription.of({ name: "Thymeleaf", load: () => import("./thymeleaf").then((m) => m.thymeleafSupport()) }),
  LanguageDescription.of({
    name: "ERB",
    alias: ["erb", "rhtml"],
    extensions: ["erb", "rhtml"],
    load: () => import("./erb").then((m) => m.erb()),
  }),
  LanguageDescription.of({
    name: "Blade",
    alias: ["blade"],
    extensions: ["blade.php"],
    load: () => import("./blade").then((m) => m.blade()),
  }),
  LanguageDescription.of({
    name: "Twig",
    alias: ["twig"],
    extensions: ["twig"],
    load: () => import("./twig").then((m) => m.twig()),
  }),
  LanguageDescription.of({
    name: "FreeMarker",
    alias: ["freemarker", "ftl"],
    extensions: ["ftl", "ftlh", "ftlx"],
    load: () => import("./freemarker").then((m) => m.freemarker()),
  }),
  LanguageDescription.of({ name: "JSP", load: () => import("./jsp").then((m) => m.jsp()) }),
  LanguageDescription.of({
    name: "Razor",
    alias: ["razor", "cshtml", "aspnetcorerazor"],
    extensions: ["cshtml", "razor"],
    load: () => import("./razor").then((m) => m.razor()),
  }),
  LanguageDescription.of({
    name: "Django Template",
    alias: ["django-html", "djhtml"],
    extensions: ["djhtml"],
    load: () => import("./django").then((m) => m.django()),
  }),
  // No extensions: a `.j2` file typed as another language (Override File Type) drops the mode.
  LanguageDescription.of({ name: "Jinja", load: () => import("./jinja").then((m) => m.jinja()) }),
  LanguageDescription.of({ name: "Jinja HTML", load: () => import("./jinja").then((m) => m.jinjaHtml()) }),
  LanguageDescription.of({
    name: "Go Template",
    alias: ["gotmpl", "tmpl"],
    extensions: ["gotmpl", "tmpl"],
    load: () => import("./helm").then((m) => m.goTemplate()),
  }),
  LanguageDescription.of({
    name: "Helm Template",
    alias: ["helm-template"],
    load: () => import("./helm").then((m) => m.helmTemplate()),
  }),
  LanguageDescription.of({
    name: "Astro",
    extensions: ["astro"],
    load: () => import("./astro").then((m) => m.astro()),
  }),
  // Overrides the language-data HTML mode so versioned `<script>` types highlight as JavaScript.
  LanguageDescription.of({
    name: "HTML",
    alias: ["xhtml"],
    extensions: ["html", "htm", "handlebars", "hbs"],
    load: async () => {
      const [{ html }, { HTML_SCRIPT_TYPES }] = await Promise.all([
        import("@codemirror/lang-html"),
        import("./htmlScripts"),
      ]);
      return html({ nestedLanguages: HTML_SCRIPT_TYPES });
    },
  }),
  // Overrides the language-data Vue mode so `<style lang="scss">` highlights.
  LanguageDescription.of({
    name: "Vue",
    extensions: ["vue"],
    load: () => import("./vue").then((m) => m.vueLanguage()),
  }),
  LanguageDescription.of({
    name: "YAML",
    alias: ["yml"],
    extensions: ["yaml", "yml"],
    load: async () => {
      const support = await languageData.find((l) => l.name === "YAML")!.load();
      // @lezer/yaml can give a mapping that follows comment lines an inverted range when it
      // lands on a tree buffer boundary (1024 entries by default); highlighting then skips
      // the whole mapping. Larger buffers keep ordinary YAML files in one.
      return new LanguageSupport(
        (support.language as LRLanguage).configure({ bufferLength: 1 << 16 }),
        support.support,
      );
    },
  }),
  LanguageDescription.of({
    name: "TOML",
    load: async () => new LanguageSupport(StreamLanguage.define((await import("./toml")).tomlParser)),
  }),
  LanguageDescription.of({
    name: "Properties files",
    load: async () => new LanguageSupport((await import("./properties")).propertiesLanguage),
  }),
  LanguageDescription.of({
    name: "Markdown",
    extensions: ["md", "markdown", "mkd"],
    load: () => import("./markdown").then((m) => m.markdownSupport(fencedCodeMode)),
  }),
  LanguageDescription.of({
    name: "GoMod",
    alias: ["gomod", "gowork"],
    extensions: ["mod", "work"],
    filename: /^(?:go\.mod|go\.work)$/,
    load: async () => new LanguageSupport((await import("./gomod")).goModLanguage),
  }),
];

const BATCH_KEYWORDS = new Set([
  "echo",
  "set",
  "if",
  "else",
  "goto",
  "call",
  "for",
  "in",
  "do",
  "exit",
  "setlocal",
  "endlocal",
  "not",
  "exist",
  "defined",
  "errorlevel",
  "shift",
  "pushd",
  "popd",
  "cd",
  "start",
  "pause",
  "title",
  "cls",
]);

const batchParser: StreamParser<null> = {
  name: "bat",
  startState: () => null,
  token(stream) {
    if (stream.eatSpace()) return null;
    const lineStart = /^\s*$/.test(stream.string.slice(0, stream.start));
    if (lineStart) {
      if (stream.match(/^@?::.*$/)) return "comment";
      if (stream.match(/^@?rem(?:\s.*|$)/i)) return "comment";
      if (stream.match(/^:[A-Za-z0-9_.-]+/)) return "labelName";
    }
    if (stream.match(/^::.*$/)) return "comment";
    if (stream.match(/^"(?:[^"]|"")*(?:"|$)/)) return "string";
    if (
      stream.match(/^%%(?:~[a-zA-Z]*)?[a-zA-Z0-9_]|^%[^%\s]+%|^%(?:~[a-zA-Z]*[0-9]|\*|[0-9])|^![A-Za-z_][A-Za-z0-9_]*!/)
    )
      return "variableName";
    if ((lineStart || /\s/.test(stream.string[stream.start - 1]!)) && stream.match(/^:[A-Za-z0-9_.-]+/))
      return "labelName";
    if (stream.eat("@")) return "punctuation";
    if (stream.match(/^\d+\b/)) return "number";
    const word =
      (stream.start === 0 || !/[A-Za-z0-9_.]/.test(stream.string[stream.start - 1]!)) &&
      stream.match(/^[A-Za-z_][A-Za-z0-9_]*/);
    if (word) {
      const lower = (typeof word === "object" ? word[0] : "").toLowerCase();
      return BATCH_KEYWORDS.has(lower) ? "keyword" : null;
    }
    stream.next();
    return null;
  },
  languageData: { commentTokens: { line: "@REM" } },
};

export const batchLanguage = StreamLanguage.define(batchParser);

const batchLanguageDescription = LanguageDescription.of({
  name: "Batch",
  alias: ["bat", "cmd"],
  extensions: ["bat", "cmd"],
  support: new LanguageSupport(batchLanguage),
});

const BUILTIN_MODES: readonly LanguageDescription[] = [...languageData, batchLanguageDescription];

export function findLanguageDescription(uiMode: string | null, path: string): LanguageDescription | null {
  if (uiMode?.startsWith("Custom File Type")) {
    const custom = customFileTypeForPath(path);
    return custom ? customFileTypeDescription(custom) : null;
  }
  if (uiMode) {
    const contributed = _languageMode(uiMode) ?? OWN_MODES.find((l) => l.name === uiMode);
    if (contributed) return contributed;
    const exact = BUILTIN_MODES.find((l) => l.name === uiMode);
    if (exact) return exact;
    const loose = LanguageDescription.matchLanguageName(BUILTIN_MODES, uiMode, false);
    if (loose) return OWN_MODES.find((l) => l.name === loose.name) ?? loose;
  }
  const own = LanguageDescription.matchFilename(OWN_MODES, path.slice(path.lastIndexOf("/") + 1));
  if (own) return own;
  if (uiMode === null && infos) return null;
  const matched = LanguageDescription.matchFilename(BUILTIN_MODES, path.slice(path.lastIndexOf("/") + 1));
  return OWN_MODES.find((l) => l.name === matched?.name) ?? matched;
}

const customDescriptions = new Map<string, { key: string; description: LanguageDescription }>();

function customFileTypeDescription(custom: CustomFileType): LanguageDescription {
  const key = JSON.stringify(custom);
  const cached = customDescriptions.get(custom.id);
  if (cached?.key === key) return cached.description;
  const words = custom.keywords.map(
    (group) => new Set(group.map((word) => (custom.ignoreCase ? word.toLowerCase() : word))),
  );
  const lineComment = custom.lineComment;
  const block = custom.blockComment;
  const parser: StreamParser<{ blockComment: boolean; quote: string | null }> = {
    startState: () => ({ blockComment: false, quote: null }),
    copyState: (state) => ({ ...state }),
    token(stream: StringStream, state) {
      if (state.blockComment) {
        if (block && stream.skipTo(block[1])) {
          stream.match(block[1]);
          state.blockComment = false;
        } else stream.skipToEnd();
        return "blockComment";
      }
      if (state.quote) {
        while (!stream.eol()) {
          const ch = stream.next();
          if (ch === "\\") stream.next();
          else if (ch === state.quote) {
            state.quote = null;
            break;
          }
        }
        if (stream.eol()) state.quote = null;
        return "string";
      }
      if (lineComment && stream.match(lineComment)) {
        stream.skipToEnd();
        return "lineComment";
      }
      if (block && stream.match(block[0])) {
        state.blockComment = true;
        if (stream.skipTo(block[1])) {
          stream.match(block[1]);
          state.blockComment = false;
        } else stream.skipToEnd();
        return "blockComment";
      }
      const ch = stream.peek();
      if (ch === "'" || ch === '"') {
        state.quote = ch;
        stream.next();
        return "string";
      }
      if (stream.match(/^(?:0[xX][0-9a-fA-F]+|\d+(?:\.\d+)?)/)) return "number";
      if (stream.match(/^[_$\p{L}][_$\p{L}\p{N}]*/u)) {
        const word = stream.current();
        const compared = custom.ignoreCase ? word.toLowerCase() : word;
        const group = words.findIndex((set) => set.has(compared));
        return ["keyword", "atom", "typeName", "meta"][group] ?? null;
      }
      if (stream.match(/^[-+*/%=<>!&|^~:;,()[\]{}]+/)) return "operator";
      stream.next();
      return null;
    },
    languageData: {
      commentTokens: {
        ...(lineComment ? { line: lineComment } : {}),
        ...(block ? { block: { open: block[0], close: block[1] } } : {}),
      },
    },
  };
  const desc = LanguageDescription.of({
    name: `Custom: ${custom.name}`,
    support: new LanguageSupport(StreamLanguage.define(parser)),
  });
  customDescriptions.set(custom.id, { key, description: desc });
  return desc;
}

/**
 * The language `path` is shown with outside its editor tab (previews, diffs), resolved as
 * the editor's: an open editor's mode, else the backend's detection on opening (Override
 * File Type, File Types patterns, the hashbang of `firstLine` or of the file, framework
 * modes), else the extension.
 */
export async function languageDescriptionFor(
  path: string,
  firstLine?: string,
  backend: DocBackend | null = infosBackend,
): Promise<LanguageDescription | null> {
  const open = editorsFor(path)[0]?.ctx;
  if (open) return findLanguageDescription(open.uiMode, path);
  const detected = await backend?.languageOf?.(path, firstLine).catch(() => null);
  const uiMode = detected
    ? (detected.uiMode ?? languageInfo(detected.language)?.uiMode ?? null)
    : (uiModeForPath(path) ?? null);
  return findLanguageDescription(uiMode, path);
}

/** Supports `patchSupport` produced; `desc.support` is the unpatched one when its `load()` ran elsewhere. */
const patched = new WeakMap<LanguageDescription, LanguageSupport>();
const fencedProxies = new WeakMap<LanguageDescription, LanguageDescription>();

/**
 * The mode for a Markdown fenced block's info string: a mode name or alias (`shell`, `bash`,
 * `json`, `yml`), else a backend language id or file extension (`shellscript`, `py`, `kt`).
 * The block gets the same mode and tag patches as a file of that language; a language without
 * a mode (`text`) stays plain.
 */
export function fencedCodeMode(info: string): FencedCodeMode | null {
  const name = info.toLowerCase();
  if (!name) return null;
  let desc = findLanguageDescription(name, "");
  if (!desc) {
    const uiMode = infos?.has(name) ? infos.get(name)!.uiMode : uiModeForPath(`.${name}`);
    desc = uiMode ? findLanguageDescription(uiMode, "") : null;
  }
  return desc ? patchedMode(desc) : null;
}

/** The mode named `name` (`CSS`, `GraphQL`) for a template literal, with the tag patches of a file in it. */
function templateLanguage(name: string): Language | LanguageDescription | null {
  const desc = findLanguageDescription(name, "");
  return desc ? patchedMode(desc).language : null;
}

/** `desc` with the same tag patches as a file of that language, loaded on first use. */
function patchedMode(desc: LanguageDescription): FencedCodeMode {
  const ready = patched.get(desc);
  if (ready) return { name: desc.name, language: ready.language };
  // Markdown parses the block once the proxy has loaded the patched support.
  let proxy = fencedProxies.get(desc);
  if (!proxy)
    fencedProxies.set(
      desc,
      (proxy = LanguageDescription.of({
        name: desc.name,
        load: async () => {
          const support = await loadSupport(desc);
          if (!support) throw new Error(`failed to load language ${desc.name}`);
          return support;
        },
      })),
    );
  return { name: desc.name, language: proxy };
}

/** Loads (once) the CodeMirror language for `desc`. */
export function loadSupport(desc: LanguageDescription): Promise<LanguageSupport | null> {
  let p = supports.get(desc);
  if (!p) {
    p = desc
      .load()
      .then((support) => patchSupport(desc, support))
      .catch((e) => {
        console.warn(`failed to load language ${desc.name}`, e);
        supports.delete(desc);
        return null;
      });
    supports.set(desc, p);
  }
  return p;
}

/**
 * PyCharm CSS colours: selectors fall back to HTML tag name, property names to
 * HTML attribute name, values and units to HTML attribute value.
 */
const CSS_TAGS: Parameters<typeof styleTags>[0] = {
  "FeatureName PropertyName": t.attributeName,
  "ValueName FontName Unit": t.attributeValue,
  "ClassName IdName PseudoClassName ColorLiteral CallTag": t.tagName,
};

// @lezer/java tags annotations as plain identifiers, `this` as `self` (Python's `self` colour) and
// primitive types as built-in types; IntelliJ colours `this` and `int`, `boolean`… as keywords.
export const JAVA_TAGS: Parameters<typeof styleTags>[0] = {
  "MarkerAnnotation/Identifier Annotation/Identifier MarkerAnnotation Annotation": t.annotation,
  "this PrimitiveType": t.keyword,
  // IntelliJ has no Java label colour: `outer:` stays plain text, like `break outer`.
  Label: t.variableName,
};

const GO_TAGS: Parameters<typeof styleTags>[0] = {
  default: t.controlKeyword,
  "PackageClause/DefName ImportSpec/DefName QualifiedType/VariableName": t.namespace,
  "MethodDecl/FieldName MethodElem/FieldName": t.function(t.definition(t.variableName)),
  "CallExpr/SelectorExpr/FieldName": t.function(t.propertyName),
  "ConstSpec/DefName": t.constant(t.variableName),
  "make new": t.standard(t.function(t.variableName)),
};

/** Highlighting the stock grammars lack or colour unlike IntelliJ. */
const EXTRA_TAGS: Record<string, Parameters<typeof styleTags>[0]> = {
  JavaScript: JS_TAGS,
  TypeScript: JS_TAGS,
  "Angular TypeScript": JS_TAGS,
  JSX: JS_TAGS,
  TSX: JS_TAGS,
  Java: JAVA_TAGS,
  // CLion colours `this` as a keyword, RustRover `self`.
  "C++": { this: t.keyword },
  Rust: { self: t.keyword },
  PHP: {
    "; ,": t.separator,
    "ClassDeclaration/Name BaseClause/Name InterfaceClause/Name": t.className,
    "MethodDeclaration/Name FunctionDefinition/Name": t.function(t.definition(t.variableName)),
    "PropertyDeclaration/VariableDeclarator/VariableName": t.definition(t.propertyName),
  },
  Go: GO_TAGS,
  CSS: CSS_TAGS,
  SCSS: CSS_TAGS,
  Sass: CSS_TAGS,
  // YAML keys are keywords in IntelliJ.
  YAML: { "Key/Literal Key/QuotedLiteral": t.keyword },
};

const bracedIndent = delimitedIndent({ closing: "}" });

/**
 * JSX tags pair up as HTML's do: Enter between `<div>` and `</div>` puts the caret on an
 * indented line of its own with the closing tag below, and the tags match each other.
 */
const JSX_TAG_PAIRS = [
  NodeProp.closedBy.add({ JSXOpenTag: ["JSXCloseTag"] }),
  NodeProp.openedBy.add({ JSXCloseTag: ["JSXOpenTag"] }),
];

/** Grammar props the stock languages lack: indentation that follows the language's usual style, JSX tag pairs. */
const EXTRA_PROPS: Record<string, NonNullable<Parameters<LRLanguage["configure"]>[0]["props"]>> = {
  JSX: JSX_TAG_PAIRS,
  TSX: JSX_TAG_PAIRS,
  // clang-format's built-in styles (NamespaceIndentation: None, no extern block indent) keep the
  // contents of `namespace x { … }` and `extern "C" { … }` at the level of the braces' line.
  "C++": [
    indentNodeProp.add({
      // The stock rule for every `{ … }` body, except the bodies of these two.
      CompoundStatement: (cx) =>
        cx.node.parent?.name === "NamespaceDefinition" || cx.node.parent?.name === "LinkageSpecification"
          ? cx.baseIndent
          : bracedIndent(cx),
    }),
  ],
};

/** An annotation usage (`@Ann`, `@a.b.Ann(…)`, with an optional trailing comment), not `@interface`. */
const JAVA_ANNOTATION = /^@(?!interface\b)[\w$.]+(?:\s*\([\s\S]*\))?\s*(?:\/\/[^\n]*|\/\*[\s\S]*?\*\/)?$/;

/**
 * An annotation line ends the declaration it annotates, so Enter after it keeps the line's
 * indentation. The stock grammar gets this wrong: an annotation, or an unfinished annotation
 * type declaration, is a `Statement`, which indents one level deeper.
 */
const annotationIndent = indentService.of((cx, pos) => {
  if (cx.simulatedBreak == null) return undefined;
  const state = cx.state;
  const tree = syntaxTree(state);
  if (tree.length < pos) return undefined;
  for (let node: SyntaxNode | null = tree.resolveInner(pos, -1); node; node = node.parent) {
    if (node.name !== "Annotation" && node.name !== "MarkerAnnotation") continue;
    // The break must follow the whole annotation, with at most whitespace or a comment between.
    if (node.to > pos || !/^(?:\s|\/\/[^\n]*|\/\*[\s\S]*?\*\/)*$/.test(state.sliceDoc(node.to, pos))) return undefined;
    if (!JAVA_ANNOTATION.test(state.sliceDoc(node.from, node.to))) return undefined;
    const line = state.doc.lineAt(node.from);
    return cx.countColumn(line.text, line.text.search(/\S|$/));
  }
  return undefined;
});

/**
 * Python, as PyCharm: Enter after a statement that ends its block (`return`, `pass`, `raise`,
 * `break`, `continue`) goes one level out, and a bare `except:` is realigned with its `try`.
 */
const pythonDedent = [
  indentService.of((cx, pos) => {
    if (cx.simulatedBreak == null) return bareExceptIndent(cx.state, pos);
    if (cx.textAfterPos(pos).trim()) return undefined;
    const line = cx.state.doc.lineAt(pos);
    const before = line.text.slice(0, pos - line.from);
    const code = indentationCode(before, "#");
    if (!dedentsAfter(code, "python") || unbalanced(code)) return undefined;
    return Math.max(0, cx.countColumn(before, before.search(/\S|$/)) - cx.unit);
  }),
  EditorState.languageData.of(() => [{ indentOnInput: /^\s*except:$/ }]),
];

/** The indentation of the `try:` (or earlier `except`) a bare `except:` line at `pos` belongs to. */
function bareExceptIndent(state: EditorState, pos: number): number | undefined {
  const line = state.doc.lineAt(pos);
  if (!/^\s*except:/.test(line.text)) return undefined;
  const own = line.text.search(/\S/);
  for (let n = line.number - 1; n >= 1; n--) {
    const text = state.doc.line(n).text;
    const indent = text.search(/\S/);
    if (indent < 0 || indent >= own) continue;
    return /^\s*(try|except\b.*|else):\s*(#.*)?$/.test(text) ? indent : undefined;
  }
  return undefined;
}

/** Whether `code` leaves a bracket open (the statement continues on the next line). */
function unbalanced(code: string): boolean {
  let depth = 0;
  for (const c of code) depth += "([{".includes(c) ? 1 : ")]}".includes(c) ? -1 : 0;
  return depth > 0;
}

/** Enter after a `case 1:` / `default:` label with nothing after the caret: the branch body goes one level deeper. */
const caseBodyIndent = indentService.of((cx, pos) => {
  if (cx.simulatedBreak == null || cx.textAfterPos(pos).trim()) return undefined;
  const line = cx.state.doc.lineAt(pos);
  const before = line.text.slice(0, pos - line.from);
  const code = indentationCode(before, "//").trimEnd();
  if (!/^\s*(case\b[^;{}]*|default\s*):$/.test(code) || /::$/.test(code)) return undefined;
  return cx.countColumn(before, before.search(/\S|$/)) + cx.unit;
});

/**
 * Kotlin: Enter after a `when` branch's `->` or an assignment's `=` with nothing after it
 * continues one level deeper (the branch body or the assigned expression follows), as IDEA does.
 */
const kotlinContinuation = indentService.of((cx, pos) => {
  if (cx.simulatedBreak == null || cx.textAfterPos(pos).trim()) return undefined;
  const line = cx.state.doc.lineAt(pos);
  const before = line.text.slice(0, pos - line.from);
  const code = indentationCode(before, "//");
  if (!/(->|[^=!<>]=)$/.test(code) || unbalanced(code)) return undefined;
  return cx.countColumn(before, before.search(/\S|$/)) + cx.unit;
});

const ACCESS_SPECIFIER = /^\s*(public|protected|private)\s*:(?!:)/;

/**
 * C++: an access specifier (`public:`) lines up with its class, not with the members below it, and
 * moves there as its `:` is typed.
 */
const cppAccessSpecifierIndent = [
  indentService.of((cx, pos) => {
    const line = cx.state.doc.lineAt(pos);
    if (pos !== line.from || !ACCESS_SPECIFIER.test(cx.textAfterPos(pos))) return undefined;
    const at = line.from + /^\s*/.exec(line.text)![0].length;
    for (let n: SyntaxNode | null = syntaxTree(cx.state).resolveInner(at, 1); n; n = n.parent)
      if (n.name === "FieldDeclarationList") return cx.lineIndent(n.from, 1);
    return undefined;
  }),
  EditorState.languageData.of(() => [{ indentOnInput: /^\s*(public|protected|private)\s*:$/ }]),
];

/** Extensions the stock modes lack, by CodeMirror language name. */
const EXTRA_SUPPORT: Record<string, Extension[]> = {
  Java: [annotationIndent],
  Python: pythonDedent,
  C: [caseBodyIndent],
  "C++": [...cppAccessSpecifierIndent, caseBodyIndent],
  PHP: [caseBodyIndent],
  Kotlin: [kotlinContinuation],
};

function patchSupport(desc: LanguageDescription, support: LanguageSupport): LanguageSupport {
  const extra = EXTRA_TAGS[desc.name];
  const props = [...(extra ? [styleTags(extra)] : []), ...(EXTRA_PROPS[desc.name] ?? [])];
  const language =
    props.length && support.language instanceof LRLanguage ? support.language.configure({ props }) : support.language;
  const result = new LanguageSupport(language, [
    support.support,
    ...(EXTRA_SUPPORT[desc.name] ?? []),
    docCommentTags(desc.name),
    EditorView.editorAttributes.of({ "data-language": desc.name }),
  ]);
  // `loadedSupport` reads `desc.support` synchronously; keep it on the patched instance.
  (desc as { support: LanguageSupport | undefined }).support = result;
  patched.set(desc, result);
  return result;
}

/** Already-loaded support (synchronous), so reopening a file paints highlighted at once. */
export function loadedSupport(desc: LanguageDescription | null): LanguageSupport | null {
  return desc?.support ?? null;
}

const COLON_INDENT_LANGS = new Set(["gdscript", "python"]);
const DEDENT_STATEMENT = /^\s*(?:pass|break|continue|return|raise)\b/;
const KEYWORD_OPEN_LANGS = new Set(["elixir", "ruby", "lua"]);
const KEYWORD_OPEN =
  /\b(?:do(?:\s*\|[^|]*\|)?|then|->)$|^\s*(?:def|defp|defmodule|class|module|function|local\s+function|if|unless|elsif|elseif|else|while|until|for|case|begin|cond|with|receive|try)\b/;
const NO_INDENT_LANGS = new Set([
  "plaintext",
  "markdown",
  "mdx",
  "asciidoc",
  "restructuredtext",
  "log",
  "diff",
  "ignore",
  "gitattributes",
]);

/**
 * Languages highlighted by a borrowed mode whose own indentation doesn't fit them: Slint's
 * element blocks (`Text { … }` without a `;`) read as unfinished C statements, so Enter after
 * one lands at the wrong column. These use the brace-based fallback indentation instead.
 */
const BRACE_INDENT_OVER_MODE = new Set(["slint"]);

/** The definition's `[editing]` rules (plugin languages, data-only languages). */
function editingRules(language: string | undefined) {
  return language ? languageInfo(language)?.editing : undefined;
}

const escapeRegExp = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const dedentPatterns = new Map<string, RegExp>();
function dedentPattern(words: readonly string[]): RegExp {
  const key = words.join("\n");
  let re = dedentPatterns.get(key);
  if (!re) dedentPatterns.set(key, (re = new RegExp(`^\\s*(?:${words.map(escapeRegExp).join("|")})\\b`)));
  return re;
}

function opensBlock(code: string, language: string | undefined): boolean {
  if (!code) return false;
  if (/[{([]$/.test(code)) return true;
  if (COLON_INDENT_LANGS.has(language ?? "") && code.endsWith(":")) return true;
  if (editingRules(language)?.indentAfter?.some((end) => code.endsWith(end))) return true;
  if (language === "elixir") return /\bdo$|->$/.test(code);
  if (KEYWORD_OPEN_LANGS.has(language ?? "") && !/\bend$/.test(code) && KEYWORD_OPEN.test(code)) return true;
  return false;
}

function dedentsAfter(code: string, language: string | undefined): boolean {
  if (/[,\\]$/.test(code)) return false;
  if (COLON_INDENT_LANGS.has(language ?? "")) return DEDENT_STATEMENT.test(code);
  const words = editingRules(language)?.dedentAfter;
  return !!words?.length && dedentPattern(words).test(code);
}

/** Hide literal contents before interpreting punctuation as block syntax. */
function indentationCode(text: string, lineComment: string | undefined): string {
  let code = "";
  let quote: string | null = null;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (quote) {
      if (ch === "\\") i++;
      else if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'" || ch === "`") {
      quote = ch;
      code += "x";
    } else if (lineComment && text.startsWith(lineComment, i)) break;
    else code += ch;
  }
  return code.trimEnd();
}

/**
 * Fallback indentation for languages without a CodeMirror mode (GDScript, Zig,
 * Elixir, HCL, Terraform…): preserves the previous line's indentation and
 * indents one unit deeper after a block opener (`:`, `{`, `(`, `[` or keyword).
 */
export function fallbackIndent(language?: string): Extension {
  return indentService.of((cx, pos) => {
    if (cx.state.facet(languageFacet) && !BRACE_INDENT_OVER_MODE.has(language ?? "")) return undefined;
    const lineComment = cx.state.languageDataAt<{ line?: string }>("commentTokens", pos)[0]?.line;
    const stripComment = (text: string) => indentationCode(text, lineComment);

    const after = cx.textAfterPos(pos);
    const closingBracket = /^\s*[}\])]/.test(after);

    if (cx.simulatedBreak != null) {
      const line = cx.state.doc.lineAt(pos);
      const before = line.text.slice(0, pos - line.from);
      const base = cx.countColumn(before, before.search(/\S|$/));
      if (/\S/.test(before)) {
        const code = stripComment(before);
        if (closingBracket) return /[{([]$/.test(code) ? base : Math.max(0, base - cx.unit);
        if (opensBlock(code, language)) return base + cx.unit;
        if (dedentsAfter(code, language)) return Math.max(0, base - cx.unit);
        return base;
      }
      return base;
    }

    const curLine = cx.state.doc.lineAt(pos);
    for (let n = curLine.number - 1; n >= 1; n--) {
      const prev = cx.state.doc.line(n);
      if (!/\S/.test(prev.text)) continue;
      const base = cx.countColumn(prev.text, prev.text.search(/\S|$/));
      const code = stripComment(prev.text);
      if (closingBracket) return /[{([]$/.test(code) ? base : Math.max(0, base - cx.unit);
      if (opensBlock(code, language)) return base + cx.unit;
      if (dedentsAfter(code, language)) return Math.max(0, base - cx.unit);
      return base;
    }
    return 0;
  });
}

/** Comment tokens and fallback indentation from the backend definition, below the mode's own data. */
export function commentTokens(info: LanguageInfo | undefined, language = info?.id): Extension {
  const lang = language ?? info?.id;
  const custom = lang?.startsWith("custom-file-type-") ? customFileType(lang) : undefined;
  const lineComment = custom ? custom.lineComment : info?.lineComment;
  const blockComment = custom ? custom.blockComment : info?.blockComment;
  const hasComments = !!(lineComment || blockComment);
  const needsIndent = !!lang && !NO_INDENT_LANGS.has(lang);
  if (!hasComments && !needsIndent) return [];
  const data: Record<string, unknown> = {};
  if (hasComments) {
    const tokens: { line?: string; block?: { open: string; close: string } } = {};
    if (lineComment) tokens.line = lineComment;
    if (blockComment) tokens.block = { open: blockComment[0], close: blockComment[1] };
    data.commentTokens = tokens;
  }
  if (needsIndent) data.indentOnInput = /^\s*[}\])]$/;
  const out: Extension[] = [Prec.lowest(EditorState.languageData.of(() => [data]))];
  if (needsIndent) out.push(Prec.lowest(fallbackIndent(lang)));
  return out;
}
