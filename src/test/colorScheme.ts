import { overrideDeclarations, schemeLanguageAttributes } from "@/platform/colorScheme";

/**
 * The language rules a built-in scheme emits with nothing overridden: Rider's C#, RustRover's Rust, and Rider's
 * SQL on the SQL fragment of a C# string only.
 */
export function languageDefaultsCss(id: string): string {
  const attrs = schemeLanguageAttributes(id);
  if (!attrs) return "";
  const rule = (selectors: string[], language: string) => {
    const decls = [...new Map(overrideDeclarations(attrs, language))].map(([k, v]) => `  ${k}: ${v} !important;`);
    return `${selectors.join(", ")} {\n${decls.join("\n")}\n}\n`;
  };
  const editor = (name: string) => [`.cm-editor[data-language="${name}"]`, `.cm-editor [data-language="${name}"]`];
  return (
    rule(editor("C#"), "C#") +
    rule(editor("Rust"), "Rust") +
    rule(['.cm-editor .cm-embedded-sql[data-language="SQL"]'], "SQL")
  );
}
