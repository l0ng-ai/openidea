import { styleTags, tags as t } from "@lezer/highlight";
import type { LRLanguage } from "@codemirror/language";

/** lang-sql tags `"schema"."table"` like a string; in SQL it names a schema, table or column. */
export function quotedIdentifiersAsNames(language: LRLanguage): LRLanguage {
  return language.configure({ props: [styleTags({ QuotedIdentifier: t.name })] });
}
