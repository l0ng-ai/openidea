/**
 * Editor › Code Style (General, Other File Types, one page per language from
 * `languages/*.toml`) and Editor › File Encodings. Indentation feeds the
 * editor's effective indent (EditorConfig › detected › language override ›
 * language definition › Other File Types); line separator and encodings feed
 * new-file creation in the backend (`ide-workspace::FileDefaults`). The
 * Scheme (Default / Project) is the scope these pages share; the Formatter tab
 * feeds `platform/formatGuard`.
 */
import { useId, useState } from "react";
import { Button, Checkbox, Input, type SelectOption, T } from "@/ui";
import { commands, isTauri, type LanguageInfo_Serialize as LanguageInfo } from "@/platform/ipc";
import { choosePath } from "@/platform/choosePath";
import {
  ENCODING_CHOICES,
  lineCommentDefaults,
  sqlStyleOf,
  type LanguageCodeStyle,
  type SqlWordCase,
} from "@/platform/editorSettings";
import { NATIVE_TO_ASCII_ACTION } from "../../nativeToAscii";
import { FormGroup, GlobListEditor, NumberInput, Row, Select, Toggle } from "../../components/Form";
import { useSetting } from "../../components/context";
import type { PageSpec } from "../spec";
import {
  CODE_STYLE_SCOPE,
  CodeStyleMain,
  CodeStyleTabs,
  SchemeRow,
  formatterLabels,
  type CodeStyleTab,
} from "./codeStyleScheme";
import { editorPage, sectionLabels, type EditorSection } from "./kit";
import styles from "./Editor.module.css";
import { tx } from "@/platform/i18n";

function VisualGuidesRow() {
  const [guides, setGuides] = useSetting<number[]>("editor.codeStyle.visualGuides");
  const [draft, setDraft] = useState<string | null>(null);
  const id = useId();
  const parse = (t: string) =>
    t
      .split(/[,\s]+/)
      .filter(Boolean)
      .map(Number);
  const text = draft ?? guides.join(", ");
  const invalid = draft !== null && parse(draft).some((n) => !Number.isInteger(n) || n < 1 || n > 999);
  return (
    <Row label="Visual guides" htmlFor={id} hint="Comma-separated column numbers, e.g. 80, 100.">
      <Input
        id={id}
        className={styles.guides}
        value={text}
        invalid={invalid}
        placeholder="Optional"
        onChange={(e) => {
          setDraft(e.target.value);
          const nums = parse(e.target.value);
          if (nums.every((n) => Number.isInteger(n) && n >= 1 && n <= 999)) setGuides(nums);
        }}
        onBlur={() => setDraft(null)}
      />
      <span className={styles.suffix}>
        <T>columns</T>
      </span>
    </Row>
  );
}

const LINE_SEPARATORS: SelectOption[] = [
  { value: "system", label: "System-Dependent" },
  { value: "lf", label: "Unix and macOS (\\n)" },
  { value: "crlf", label: "Windows (\\r\\n)" },
  { value: "cr", label: "Classic Mac OS (\\r)" },
];

const GENERAL_SECTIONS: EditorSection[] = [
  {
    items: [
      {
        t: "select",
        key: "editor.codeStyle.lineSeparator",
        label: "Line separator",
        options: LINE_SEPARATORS,
        hint: "Used for new files.",
      },
      { t: "number", key: "editor.codeStyle.hardWrapAt", label: "Hard wrap at", min: 1, max: 999, unit: "columns" },
      { t: "custom", label: "Visual guides", component: VisualGuidesRow },
    ],
  },
  {
    title: "Indents Detection",
    items: [
      {
        t: "check",
        key: "editor.codeStyle.detectIndents",
        label: "Detect and use existing file indents for editing",
      },
    ],
  },
  {
    title: "EditorConfig",
    items: [
      {
        t: "check",
        key: "editor.codeStyle.editorconfig",
        label: "Enable EditorConfig support",
        hint: ".editorconfig files override indentation, line separators, encodings and save options.",
      },
    ],
  },
];

/** Shared by Code Style and its sub-pages: the scheme is one scope. */
const SCHEME_SCOPE = { projectScope: true, scopeGroup: CODE_STYLE_SCOPE, ownScopeSwitch: true } as const;

const CODE_STYLE: PageSpec = {
  id: "editor.codeStyle",
  title: "Code Style",
  group: "Editor",
  order: 24,
  ...SCHEME_SCOPE,
  keywords: ["indent", "indentation", "tabs", "line separator", "editorconfig", "right margin", "scheme", "formatter"],
  component: () => <CodeStyleMain general={GENERAL_SECTIONS} />,
  dynamicLabels: () => [...sectionLabels(GENERAL_SECTIONS), ...formatterLabels()],
};

const OTHER = {
  ...editorPage({
    id: "editor.codeStyle.other",
    title: "Other File Types",
    order: 1000,
    keywords: ["tab size", "indent"],
    sections: [
      { items: [{ t: "custom", label: "Scheme", component: SchemeRow }] },
      {
        title: "Tabs and Indents",
        items: [
          { t: "check", key: "editor.insertSpaces", label: "Use tab character", invert: true },
          { t: "number", key: "editor.tabSize", label: "Tab size", min: 1, max: 16 },
        ],
      },
    ],
  }),
  ...SCHEME_SCOPE,
};

const INDENTS = {
  id: "indents",
  label: "Tabs and Indents",
  keywords: ["Tab size", "Indent", "Use tab character"],
};
const WRAPPING = { id: "wrapping", label: "Wrapping", keywords: ["Hard wrap at"] };
const COMMENTS = {
  id: "comments",
  label: "Comment Code",
  keywords: ["Line comment at first column", "Add a space at line comment start"],
};
const SQL_INDENTATION: SelectOption<"align" | "indent">[] = [
  { value: "align", label: "Align after opening parenthesis" },
  { value: "indent", label: "Indent" },
];
const SQL_INDENTS = {
  ...INDENTS,
  keywords: [
    ...INDENTS.keywords,
    "Indent size",
    "Subquery indentation",
    "CTE indentation",
    "Closing parenthesis",
    "JOIN indentation",
  ],
};
const SQL_WRAPPING = {
  ...WRAPPING,
  keywords: [
    ...WRAPPING.keywords,
    "SQL style preset",
    "SELECT columns wrapping",
    "Blank lines around UNION",
    "Keep existing line breaks",
    "Wrap columns",
    "Wrap VALUES",
    "Maximum line length",
    "Align columns",
  ],
};
const CASE = { id: "case", label: "Case", keywords: ["Keywords", "Identifiers", "To upper", "To lower"] };
const IMPORTS = {
  id: "imports",
  label: "Imports",
  keywords: ["imports", "static imports", "wildcard", "class count", "import with *"],
};

const SPACES = { id: "spaces", label: "Spaces", keywords: ["Space", "Around binary operators", "Within braces"] };
const PUNCTUATION = { id: "punctuation", label: "Punctuation", keywords: ["Semicolons", "Quotes"] };
const TS_IMPORTS = {
  id: "imports",
  label: "Imports",
  keywords: ["Import paths", "Import path ending", "Do not auto-import from", "Do not auto-import specifiers matching"],
};

/** The TypeScript server's code style: JavaScript (and JSX) and TypeScript (and TSX). */
const TS_STYLE_LANGUAGES = new Set(["javascript", "typescript"]);

/** tsserver's space options and their defaults (vtsls'). */
const TS_SPACES = [
  { key: "insertSpaceAfterCommaDelimiter", label: "After comma", on: true },
  { key: "insertSpaceAfterSemicolonInForStatements", label: "After semicolon in for statements", on: true },
  { key: "insertSpaceBeforeAndAfterBinaryOperators", label: "Around binary operators", on: true },
  { key: "insertSpaceAfterKeywordsInControlFlowStatements", label: "After control flow keywords", on: true },
  {
    key: "insertSpaceAfterFunctionKeywordForAnonymousFunctions",
    label: "After function keyword in anonymous functions",
    on: true,
  },
  { key: "insertSpaceBeforeFunctionParenthesis", label: "Before function declaration parentheses", on: false },
  { key: "insertSpaceAfterConstructor", label: "After constructor keyword", on: false },
  { key: "insertSpaceAfterOpeningAndBeforeClosingNonemptyParenthesis", label: "Within parentheses", on: false },
  { key: "insertSpaceAfterOpeningAndBeforeClosingNonemptyBrackets", label: "Within brackets", on: false },
  { key: "insertSpaceAfterOpeningAndBeforeClosingNonemptyBraces", label: "Within braces", on: true },
  { key: "insertSpaceAfterOpeningAndBeforeClosingEmptyBraces", label: "Within empty braces", on: true },
  {
    key: "insertSpaceAfterOpeningAndBeforeClosingTemplateStringBraces",
    label: "Within template string interpolations",
    on: false,
  },
  { key: "insertSpaceAfterOpeningAndBeforeClosingJsxExpressionBraces", label: "Within JSX expressions", on: false },
  { key: "insertSpaceAfterTypeAssertion", label: "After type assertion", on: false },
];

const SEMICOLONS: SelectOption<NonNullable<LanguageCodeStyle["semicolons"]>>[] = [
  { value: "ignore", label: "Keep as is" },
  { value: "insert", label: "Use semicolons" },
  { value: "remove", label: "Don't use semicolons" },
];

const QUOTES: SelectOption<NonNullable<LanguageCodeStyle["quotes"]>>[] = [
  { value: "auto", label: "As in the file" },
  { value: "single", label: "Single quotes" },
  { value: "double", label: "Double quotes" },
];

const IMPORT_PATHS: SelectOption<NonNullable<LanguageCodeStyle["importModuleSpecifier"]>>[] = [
  { value: "shortest", label: "Shortest" },
  { value: "relative", label: "Relative" },
  { value: "non-relative", label: "Non-relative (paths, baseUrl)" },
  { value: "project-relative", label: "Relative within the project" },
];

const IMPORT_ENDINGS: SelectOption<NonNullable<LanguageCodeStyle["importModuleSpecifierEnding"]>>[] = [
  { value: "auto", label: "Automatic" },
  { value: "minimal", label: "Minimal (./components)" },
  { value: "index", label: "Index file (./components/index)" },
  { value: "js", label: "Extension (./components/index.js)" },
];

const WORD_CASES: SelectOption<SqlWordCase>[] = [
  { value: "upper", label: "To upper" },
  { value: "lower", label: "To lower" },
  { value: "keep", label: "Do not change" },
];

/** Code Style overrides on top of the language definition. */
function LanguageStyle({ lang }: { lang: LanguageInfo }) {
  const [all, setAll] = useSetting<Record<string, LanguageCodeStyle>>("editor.codeStyle.languages");
  const [tabSize] = useSetting<number>("editor.tabSize");
  const [spaces] = useSetting<boolean>("editor.insertSpaces");
  const [wrap] = useSetting<number>("editor.codeStyle.hardWrapAt");
  const own = all?.[lang.id] ?? {};
  const sql = lang.id === "sql" ? sqlStyleOf(own, wrap) : null;
  const indentLabel = sql ? "Indent size" : "Indent";
  const marginLabel = sql ? "Maximum line length" : "Hard wrap at";
  const base = { useTab: !(lang.indent?.insertSpaces ?? spaces), tabSize: lang.indent?.tabSize ?? tabSize };
  const eff = {
    useTab: own.useTab ?? base.useTab,
    tabSize: own.tabSize ?? base.tabSize,
    indent: own.indent ?? own.tabSize ?? base.tabSize,
    hardWrapAt: own.hardWrapAt ?? wrap,
    lineCommentAtFirstColumn: own.lineCommentAtFirstColumn ?? lineCommentDefaults(lang.id).atFirstColumn,
    lineCommentAddSpace: own.lineCommentAddSpace ?? lineCommentDefaults(lang.id).addSpace,
  };
  const set = (patch: Partial<LanguageCodeStyle>) => {
    const next = { ...own, ...patch };
    setAll({ ...(all ?? {}), [lang.id]: next });
  };
  const reset = () => {
    const next = { ...(all ?? {}) };
    delete next[lang.id];
    setAll(next);
  };
  const tabs: CodeStyleTab[] = [
    {
      ...(sql ? SQL_INDENTS : INDENTS),
      content: (
        <FormGroup>
          <Toggle checked={eff.useTab} onChange={(v) => set({ useTab: v })} label="Use tab character" />
          <Row label="Tab size">
            <NumberInput
              value={eff.tabSize}
              onChange={(n) => set({ tabSize: n })}
              min={1}
              max={16}
              integer
              aria-label="Tab size"
            />
          </Row>
          <Row label={indentLabel}>
            <NumberInput
              value={sql?.indent ?? eff.indent}
              onChange={(n) => set({ indent: n })}
              min={1}
              max={16}
              integer
              aria-label={indentLabel}
            />
          </Row>
          {sql && (
            <>
              <Row label="Subquery indentation">
                <Select
                  aria-label="Subquery indentation"
                  value={sql.subqueryIndentation}
                  options={SQL_INDENTATION}
                  onChange={(subqueryIndentation) => set({ subqueryIndentation })}
                />
              </Row>
              <Row label="CTE indentation">
                <Select
                  aria-label="CTE indentation"
                  value={sql.cteIndentation}
                  options={SQL_INDENTATION}
                  onChange={(cteIndentation) => set({ cteIndentation })}
                />
              </Row>
              <Row label="Closing parenthesis">
                <Select
                  aria-label="Closing parenthesis"
                  value={sql.closingParenthesis}
                  options={[
                    { value: "auto", label: "Automatic" },
                    { value: "parent", label: "Align with parent" },
                  ]}
                  onChange={(closingParenthesis) => set({ closingParenthesis })}
                />
              </Row>
              <Row label="JOIN indentation">
                <Select
                  aria-label="JOIN indentation"
                  value={sql.joinIndentation}
                  options={[
                    { value: "indent", label: "Indented" },
                    { value: "from", label: "Same as FROM" },
                  ]}
                  onChange={(joinIndentation) => set({ joinIndentation })}
                />
              </Row>
            </>
          )}
        </FormGroup>
      ),
    },
    {
      ...(sql ? SQL_WRAPPING : WRAPPING),
      content: (
        <>
          <Row
            label={marginLabel}
            hint={
              sql
                ? "Wrap SELECT and INSERT lists at this margin where possible. Also sets the editor guide."
                : lang.id === "java"
                  ? "The right margin guide in the editor, and where Reformat Code wraps Java. java-analyzer ignores the general value, and a width in .editorconfig comes first there."
                  : "Shown as the right margin guide in the editor."
            }
          >
            <NumberInput
              value={sql?.hardWrapAt ?? eff.hardWrapAt}
              onChange={(n) => set({ hardWrapAt: n })}
              min={1}
              max={999}
              integer
              aria-label={marginLabel}
              unit="columns"
            />
          </Row>
          {sql && (
            <>
              <Row label="SQL style preset">
                <Select
                  aria-label="SQL style preset"
                  value={own.preset ?? "default"}
                  options={[
                    { value: "default", label: "Default" },
                    { value: "intellij", label: "IntelliJ IDEA" },
                  ]}
                  onChange={(value) => set({ preset: value === "intellij" ? "intellij" : "default" })}
                />
              </Row>
              <Toggle
                label="Keep existing line breaks"
                checked={sql.keepExistingLineBreaks}
                onChange={(keepExistingLineBreaks) => set({ keepExistingLineBreaks })}
              />
              <Row label="SELECT columns wrapping">
                <Select
                  aria-label="SELECT columns wrapping"
                  value={sql.selectColumnsWrapping}
                  options={[
                    { value: "always", label: "One column per line" },
                    { value: "ifLong", label: "Wrap if long" },
                  ]}
                  onChange={(selectColumnsWrapping) => set({ selectColumnsWrapping })}
                />
              </Row>
              <Row label="Blank lines around UNION">
                <Select
                  aria-label="Blank lines around UNION"
                  value={sql.blankLinesAroundUnion}
                  options={[
                    { value: "remove", label: "Remove" },
                    { value: "preserve", label: "Preserve" },
                  ]}
                  onChange={(blankLinesAroundUnion) => set({ blankLinesAroundUnion })}
                />
              </Row>
              <Toggle label="Wrap columns" checked={sql.wrapColumns} onChange={(wrapColumns) => set({ wrapColumns })} />
              <Toggle label="Wrap VALUES" checked={sql.wrapValues} onChange={(wrapValues) => set({ wrapValues })} />
              <Toggle
                label="Align columns"
                hint="Align wrapped items with the first item in each list."
                checked={sql.alignColumns}
                onChange={(alignColumns) => set({ alignColumns })}
              />
            </>
          )}
        </>
      ),
    },
  ];
  if (lang.lineComment) {
    tabs.push({
      ...COMMENTS,
      content: (
        <>
          <Toggle
            checked={eff.lineCommentAtFirstColumn}
            onChange={(v) => set({ lineCommentAtFirstColumn: v })}
            label="Line comment at first column"
          />
          <Toggle
            checked={eff.lineCommentAddSpace}
            onChange={(v) => set({ lineCommentAddSpace: v })}
            label="Add a space at line comment start"
          />
        </>
      ),
    });
  }
  if (lang.id === "java") {
    tabs.push({
      ...IMPORTS,
      content: (
        <FormGroup>
          <Row
            label="Class count to use import with '*'"
            hint="Use a wildcard import once this many classes of one package are used (5 by default; 999 keeps single-class imports)."
          >
            <NumberInput
              value={own.classCountToUseImportWithStar ?? 5}
              onChange={(n) => set({ classCountToUseImportWithStar: n })}
              min={1}
              max={999}
              integer
              aria-label="Class count to use import with *"
            />
          </Row>
          <Row
            label="Names count to use static import with '*'"
            hint="Use a wildcard static import once this many names are imported statically (3 by default; 999 keeps single imports)."
          >
            <NumberInput
              value={own.namesCountToUseStaticImportWithStar ?? 3}
              onChange={(n) => set({ namesCountToUseStaticImportWithStar: n })}
              min={1}
              max={999}
              integer
              aria-label="Names count to use static import with *"
            />
          </Row>
        </FormGroup>
      ),
    });
  }
  if (TS_STYLE_LANGUAGES.has(lang.id)) {
    tabs.push(
      {
        ...SPACES,
        content: (
          <>
            {TS_SPACES.map(({ key, label, on }) => (
              <Toggle
                key={key}
                checked={own.spaces?.[key] ?? on}
                onChange={(v) => set({ spaces: { ...own.spaces, [key]: v } })}
                label={label}
              />
            ))}
          </>
        ),
      },
      {
        ...PUNCTUATION,
        content: (
          <FormGroup>
            <Row label="Semicolons">
              <Select
                value={own.semicolons ?? "ignore"}
                options={SEMICOLONS}
                onChange={(semicolons) => set({ semicolons })}
                aria-label="Semicolons"
              />
            </Row>
            <Row label="Quotes" hint="For the strings and imports the TypeScript server adds.">
              <Select
                value={own.quotes ?? "auto"}
                options={QUOTES}
                onChange={(quotes) => set({ quotes })}
                aria-label="Quotes"
              />
            </Row>
          </FormGroup>
        ),
      },
      {
        ...TS_IMPORTS,
        content: (
          <FormGroup>
            <Row label="Import paths" hint="For the imports the TypeScript server adds.">
              <Select
                value={own.importModuleSpecifier ?? "shortest"}
                options={IMPORT_PATHS}
                onChange={(importModuleSpecifier) => set({ importModuleSpecifier })}
                aria-label="Import paths"
              />
            </Row>
            <Row label="Import path ending">
              <Select
                value={own.importModuleSpecifierEnding ?? "auto"}
                options={IMPORT_ENDINGS}
                onChange={(importModuleSpecifierEnding) => set({ importModuleSpecifierEnding })}
                aria-label="Import path ending"
              />
            </Row>
            <Row label="Do not auto-import from" stacked hint="Files matching these globs, e.g. **/index.ts.">
              <GlobListEditor
                value={own.autoImportFileExcludePatterns ?? []}
                onChange={(autoImportFileExcludePatterns) => set({ autoImportFileExcludePatterns })}
                placeholder="**/index.ts"
                aria-label="Do not auto-import from"
                fullWidth
              />
            </Row>
            <Row
              label="Do not auto-import specifiers matching"
              stacked
              hint="Regular expressions for the import path, e.g. ^node: or /index$."
            >
              <GlobListEditor
                value={own.autoImportSpecifierExcludeRegexes ?? []}
                onChange={(autoImportSpecifierExcludeRegexes) => set({ autoImportSpecifierExcludeRegexes })}
                placeholder="/index$"
                emptyText="No expressions"
                itemLabel="Expression"
                aria-label="Do not auto-import specifiers matching"
                fullWidth
              />
            </Row>
          </FormGroup>
        ),
      },
    );
  }
  if (sql) {
    tabs.push({
      ...CASE,
      content: (
        <FormGroup>
          <Row label="Keywords">
            <Select
              value={sql.keywords}
              options={WORD_CASES}
              onChange={(keywordCase) => set({ keywordCase })}
              aria-label="Keywords"
            />
          </Row>
          <Row label="Identifiers" hint="Unquoted table, column and alias names; ClickHouse names keep their case.">
            <Select
              value={sql.identifiers}
              options={WORD_CASES}
              onChange={(identifierCase) => set({ identifierCase })}
              aria-label="Identifiers"
            />
          </Row>
        </FormGroup>
      ),
    });
  }
  return (
    <div className={styles.page}>
      <SchemeRow />
      {lang.id === "java" && <JavaFormatter style={own} onChange={set} />}
      <CodeStyleTabs tabs={tabs} />
      {lang.id === "python" && (
        <div className={styles.note}>
          {tx(
            "Ruff formats with the indent, tab character and hard wrap set here, and Black with the hard wrap, when no Ruff or Black configuration of the project or user applies. A file's .editorconfig values come first, as in the editor.",
          )}
        </div>
      )}
      {TS_STYLE_LANGUAGES.has(lang.id) && (
        <div className={styles.note}>
          {tx(
            "The TypeScript server applies Spaces and Punctuation to Reformat Code and to the code it adds: quick fixes, imports, refactorings and organize imports. Files below a Prettier, Biome or oxfmt configuration are formatted by that tool. A .editorconfig's quote_type and ij_* properties come first. TSX files use the TypeScript settings, JSX files the JavaScript ones.",
          )}
        </div>
      )}
      {lang.id === "php" && (
        <section aria-label={tx("Alignment")}>
          <div className={styles.previewTitle}>
            <T>Alignment</T>
          </div>
          <div className={styles.check}>
            <Checkbox
              checked={own.alignKeyValuePairs ?? false}
              onChange={(v) => set({ alignKeyValuePairs: v })}
              label="Align key-value pairs"
            />
          </div>
          <div className={styles.check}>
            <Checkbox
              checked={own.alignConsecutiveAssignments ?? false}
              onChange={(v) => set({ alignConsecutiveAssignments: v })}
              label="Align consecutive assignments"
            />
          </div>
          <div className={styles.note}>
            {tx(
              "Lines up => in multi-line arrays and = in consecutive assignments after the language server, PHP-CS-Fixer or Laravel Pint formats the file; for a selection, only its lines.",
            )}
          </div>
        </section>
      )}
      <div className={styles.schemeRow}>
        <Button size="small" disabled={!all?.[lang.id]} onClick={reset}>
          <T>Reset to Language Defaults</T>
        </Button>
        <span className={styles.inherited}>
          {base.useTab
            ? tx`Defaults from the ${lang.name} language definition: tab.`
            : tx`Defaults from the ${lang.name} language definition: ${base.tabSize} spaces.`}
        </span>
      </div>
    </div>
  );
}

const JAVA_FORMATTERS: SelectOption<NonNullable<LanguageCodeStyle["formatter"]>>[] = [
  { value: "default", label: "Default" },
  { value: "intellij", label: "IntelliJ IDEA" },
  { value: "custom", label: "Custom Eclipse formatter XML" },
];

function JavaFormatter({
  style,
  onChange,
}: {
  style: LanguageCodeStyle;
  onChange: (patch: Partial<LanguageCodeStyle>) => void;
}) {
  const id = useId();
  const browse = async () => {
    const path = await choosePath({
      directory: false,
      title: tx("Eclipse formatter XML"),
      filters: [{ name: "XML", extensions: ["xml"] }],
    });
    if (typeof path === "string") onChange({ formatterPath: path });
  };
  return (
    <section aria-label={tx("Formatting profile")}>
      <Row
        label="Formatting profile"
        hint={
          <>
            <T>Changes take effect after Apply without restarting the Java language server.</T>
            <br />
            <T>
              java-analyzer uses only indentation and line width from profiles. It ignores mixed indentation and other
              options, including Javadoc rules.
            </T>
          </>
        }
      >
        <Select
          value={style.formatter ?? "default"}
          options={JAVA_FORMATTERS}
          onChange={(formatter) => onChange({ formatter })}
          aria-label="Formatting profile"
        />
      </Row>
      {style.formatter === "custom" && (
        <Row
          label="Eclipse formatter XML"
          htmlFor={id}
          hint="Absolute or project-relative path. To reload an edited XML file, switch to Default, apply, then select Custom again."
        >
          <Input
            id={id}
            value={style.formatterPath ?? ""}
            onChange={(e) => onChange({ formatterPath: e.target.value })}
          />
          <Button size="small" onClick={browse}>
            <T>Browse…</T>
          </Button>
        </Row>
      )}
    </section>
  );
}

const SKIP = new Set(["plaintext", "log", "diff", "ignore", "gitattributes"]);

/** One Code Style page per language (registered once the language list is known). */
export async function codeStyleLanguagePages(): Promise<PageSpec[]> {
  if (!isTauri()) return [];
  const langs = await commands.languages();
  return langs
    .filter((l) => !SKIP.has(l.id))
    .map((lang) => ({
      id: `editor.codeStyle.${lang.id}`,
      title: lang.name,
      group: "Editor",
      order: 100,
      ...SCHEME_SCOPE,
      keywords: [
        "Scheme",
        ...[
          lang.id === "sql" ? SQL_INDENTS : INDENTS,
          lang.id === "sql" ? SQL_WRAPPING : WRAPPING,
          ...(lang.lineComment ? [COMMENTS] : []),
        ].flatMap(({ label, keywords }) => [label, ...keywords]),
        ...(lang.id === "java"
          ? [
              "Formatting profile",
              "IntelliJ IDEA",
              "Custom Eclipse formatter XML",
              "Eclipse formatter XML",
              IMPORTS.label,
              ...IMPORTS.keywords,
            ]
          : []),
        ...(lang.id === "php" ? ["Alignment", "Align key-value pairs", "Align consecutive assignments"] : []),
        ...(lang.id === "sql" ? [CASE.label, ...CASE.keywords, "Do not change"] : []),
        ...(TS_STYLE_LANGUAGES.has(lang.id)
          ? [SPACES, PUNCTUATION, TS_IMPORTS].flatMap(({ label, keywords }) => [label, ...keywords])
          : []),
      ],
      component: () => <LanguageStyle lang={lang} />,
    }));
}

const ENCODINGS: SelectOption[] = ENCODING_CHOICES.map(([value, label]) => ({ value, label }));

const ENCODINGS_PAGE = editorPage({
  id: "editor.fileEncodings",
  alignFields: true,
  title: "File Encodings",
  order: 27,
  projectScope: true,
  keywords: ["encoding", "charset", "utf-8", "bom", "native-to-ascii", "properties"],
  sections: [
    {
      items: [
        {
          t: "select",
          key: "editor.encodings.global",
          label: "Global Encoding",
          options: ENCODINGS,
          hint: "Decodes files outside the project that are not valid UTF-8.",
        },
        {
          t: "select",
          key: "editor.encodings.project",
          label: "Project Encoding",
          options: ENCODINGS,
          hint: "Encoding of new files; decodes project files that are not valid UTF-8 and have no BOM.",
        },
      ],
    },
    {
      title: "Properties Files (*.properties)",
      items: [
        {
          t: "select",
          key: "editor.encodings.properties",
          label: "Default encoding for properties files",
          options: ENCODINGS,
        },
        {
          t: "check",
          key: "editor.encodings.nativeToAscii",
          action: NATIVE_TO_ASCII_ACTION,
          label: "Transparent native-to-ascii conversion",
        },
      ],
    },
    {
      items: [
        {
          t: "select",
          key: "editor.encodings.utf8Bom",
          label: "Create UTF-8 files",
          options: [
            { value: "never", label: "with NO BOM" },
            { value: "always", label: "with BOM" },
            { value: "windows", label: "with BOM under Windows, with no BOM otherwise" },
          ],
        },
        {
          t: "note",
          text: "A charset in .editorconfig takes precedence. Change one file's encoding from the status bar.",
        },
      ],
    },
  ],
});

export const CODE_STYLE_PAGES = [CODE_STYLE, OTHER, ENCODINGS_PAGE];
