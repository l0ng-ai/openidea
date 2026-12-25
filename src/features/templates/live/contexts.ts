/** Known live-template contexts, grouped as the Settings context picker shows them. */
export interface TemplateContextOption {
  id: string;
  label: string;
}

export interface TemplateContextGroup {
  id: string;
  label: string;
  options: readonly TemplateContextOption[];
}

export const PYTHON_STATEMENT_CONTEXT = "python-statement";
export const PYTHON_EXPRESSION_CONTEXT = "python-expression";

export const CONTEXT_GROUPS: readonly TemplateContextGroup[] = [
  {
    id: "everywhere",
    label: "Everywhere",
    options: [{ id: "any", label: "Everywhere" }],
  },
  {
    id: "languages",
    label: "Languages",
    options: [
      { id: "python", label: "Python" },
      { id: "typescript", label: "TypeScript" },
      { id: "typescriptreact", label: "TypeScript JSX" },
      { id: "javascript", label: "JavaScript" },
      { id: "javascriptreact", label: "JavaScript JSX" },
      { id: "java", label: "Java" },
      { id: "kotlin", label: "Kotlin" },
      { id: "rust", label: "Rust" },
      { id: "go", label: "Go" },
      { id: "c", label: "C" },
      { id: "cpp", label: "C++" },
      { id: "csharp", label: "C#" },
      { id: "php", label: "PHP" },
      { id: "ruby", label: "Ruby" },
      { id: "sql", label: "SQL" },
      { id: "html", label: "HTML" },
      { id: "xml", label: "XML" },
      { id: "json", label: "JSON" },
      { id: "markdown", label: "Markdown" },
      { id: "shellscript", label: "Shell Script" },
      { id: "yaml", label: "YAML" },
      { id: "toml", label: "TOML" },
      { id: "dockerfile", label: "Dockerfile" },
      { id: "vue", label: "Vue" },
      { id: "svelte", label: "Svelte" },
      { id: "zig", label: "Zig" },
      { id: "http", label: "HTTP" },
      { id: "django-html", label: "Django HTML" },
      { id: "jinja-html", label: "Jinja HTML" },
    ],
  },
  {
    id: "python",
    label: "Python",
    options: [
      { id: PYTHON_STATEMENT_CONTEXT, label: "Statement" },
      { id: PYTHON_EXPRESSION_CONTEXT, label: "Expression" },
    ],
  },
  {
    id: "sql",
    label: "SQL",
    options: [
      { id: "sql-statement", label: "Statement" },
      { id: "sql-query", label: "Query" },
      { id: "sql-code", label: "Code" },
    ],
  },
  {
    id: "http-client",
    label: "HTTP Client",
    options: [{ id: "http-request", label: "HTTP request" }],
  },
  {
    id: "unity",
    label: "Unity",
    options: [
      { id: "unity-csharp", label: "C# script" },
      { id: "unity-asmdef", label: "Assembly definition" },
      { id: "unity-asmref", label: "Assembly reference" },
    ],
  },
  {
    id: "web",
    label: "Web",
    options: [{ id: "jsx", label: "JSX" }],
  },
];

export const KNOWN_CONTEXTS: ReadonlyMap<string, TemplateContextOption> = new Map(
  CONTEXT_GROUPS.flatMap((group) => group.options.map((option) => [option.id, option] as const)),
);

export function isKnownContext(id: string): boolean {
  return KNOWN_CONTEXTS.has(id);
}

/** Contexts not in the catalog: plugin and feature specific ids, edited as text. */
export function customContexts(contexts: readonly string[]): string[] {
  return contexts.filter((id) => !isKnownContext(id));
}

/** A context as the template's summary names it: `Java`, `Python: Statement`, a custom id as written. */
export function contextLabel(id: string, tx: (text: string) => string): string {
  for (const group of CONTEXT_GROUPS) {
    const option = group.options.find((o) => o.id === id);
    if (!option) continue;
    const label = tx(option.label);
    return group.id === "languages" || option.label === group.label ? label : `${tx(group.label)}: ${label}`;
  }
  return id;
}
