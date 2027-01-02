/** The languages a ``` block can be given, by what its fence says (`ts`, `python`). */
import type { LanguageDescription } from "@codemirror/language";
import { languages } from "@codemirror/language-data";

const byId = new Map<string, LanguageDescription>();
for (const language of languages) {
  const { name, alias, extensions } = language;
  if (name === "Markdown") continue;
  // The short name people write (`ts`), when it is also one the highlighter knows; no spaces fit in it.
  const id = extensions.find((e) => alias.includes(e)) ?? alias.find((a) => !/\s/.test(a));
  if (id && !byId.has(id)) byId.set(id, language);
}

export const fenceLanguages = (): string[] =>
  [...byId.keys()].sort((a, b) => languageTitle(a).localeCompare(languageTitle(b)));

/** Without a language a block is Markdown. One typed or pasted with another name shows it as written. */
export const languageTitle = (id: string | null): string => (id === null ? "Markdown" : (byId.get(id)?.name ?? id));

/** A file name in that language, for its icon. */
export const languageFile = (id: string): string => `x.${byId.get(id)?.extensions[0] ?? id}`;
