import { LanguageDescription } from "@codemirror/language";
import { languages } from "@codemirror/language-data";
import { expect, it } from "vitest";
import { fenceLanguages, languageTitle } from "./codeLanguages";

it("offers names a fence can hold and the highlighter finds", () => {
  const ids = fenceLanguages();
  expect(ids).toEqual(expect.arrayContaining(["ts", "python", "kotlin", "rust", "sh"]));
  for (const id of ids) {
    expect(id).toMatch(/^[^\s`]+$/);
    expect(LanguageDescription.matchLanguageName(languages, id, true)?.name).toBe(languageTitle(id));
  }
  expect(languageTitle(null)).toBe("Markdown");
  expect(languageTitle("mylang")).toBe("mylang");
});
