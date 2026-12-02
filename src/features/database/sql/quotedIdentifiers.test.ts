import { highlightTree, tagHighlighter, tags as t } from "@lezer/highlight";
import { describe, expect, it } from "vitest";
import { duckdbLanguage } from "./duckdbHighlight";
import { snowflakeLanguage } from "./snowflakeHighlight";

function coloured(language: ReturnType<typeof duckdbLanguage>, doc: string): string[] {
  const found: string[] = [];
  highlightTree(
    language.parser.parse(doc),
    tagHighlighter([
      { tag: t.name, class: "name" },
      { tag: t.string, class: "string" },
    ]),
    (from, to, cls) => found.push(`${cls}:${doc.slice(from, to)}`),
  );
  return found;
}

describe("quoted identifiers in dialect consoles", () => {
  const doc = `SELECT "id" FROM "public"."t" WHERE 1 = 'a'`;
  it.each([
    ["DuckDB", duckdbLanguage],
    ["Snowflake", snowflakeLanguage],
  ])("%s colours them as names and literals as strings", (_name, language) => {
    expect(coloured(language(), doc)).toEqual(['name:"id"', 'name:"public"', 'name:"t"', "string:'a'"]);
  });
});
