import { forceParsing, type LanguageSupport } from "@codemirror/language";
import { languages } from "@codemirror/language-data";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { beforeAll, expect, it, vi } from "vitest";
import {
  CONTRIBUTED_DEFINITION,
  contributedAtAll,
  type ContributedDefinition,
  type EditorDocContext,
} from "@/editor/api";
import type { OutlineItem, SymbolKind } from "@/platform/ipc";
import { documentedMember, phpInheritDocNavigation } from "./phpInheritDoc";

let php: LanguageSupport;
beforeAll(async () => {
  php = await languages.find((language) => language.name === "PHP")!.load();
});

const text = `<?php
class Child extends Base
{
    /** {@inheritdoc} */
    protected $name;

    /**
     * {@inheritDoc}
     */
    #[Override]
    public function bar(string $x): string
    {
        // @inheritDoc
        return "@inheritDoc";
    }
}
`;

const editor = (language: string) => {
  const open = vi.fn(async () => {});
  const extensions = [php, phpInheritDocNavigation({ language } as EditorDocContext, open)];
  const view = new EditorView({ state: EditorState.create({ doc: text, extensions }) });
  forceParsing(view, text.length, 5000);
  const at = (pos: number) => contributedAtAll<ContributedDefinition>(view.state, CONTRIBUTED_DEFINITION, pos)[0];
  return { view, open, at };
};

it("takes the tag of a PHPDoc comment in either spelling, and only there", async () => {
  const { view, open, at } = editor("php");
  const tags = [...text.matchAll(/@inheritdoc/gi)].map((m) => m.index);
  expect(tags.map((pos) => at(pos + 3)?.canHandle?.(view.state, pos + 3) ?? false)).toEqual([true, true, false, false]);
  const pos = tags[1]!;
  expect(at(pos)!.referenceAt!(view.state, pos)).toMatchObject({ from: pos, to: pos + "@inheritDoc".length });
  expect(await at(pos)!(view, pos)).toBe(true);
  expect(open).toHaveBeenCalledWith(view, text.indexOf("*/", pos) + 2, undefined);
  expect(at(text.indexOf("bar"))).toBeUndefined();
  view.destroy();
});

it("leaves other languages to their servers", () => {
  const { view, at } = editor("java");
  expect(at(text.indexOf("@inheritDoc") + 1)).toBeUndefined();
  view.destroy();
});

it("finds the member the comment documents", () => {
  const item = (kind: SymbolKind, name: string, lines: [number, number], children: OutlineItem[] = []) =>
    ({
      kind,
      name,
      children,
      range: { start: { line: lines[0], col: 0 }, end: { line: lines[1], col: 5 } },
      selection_range: { start: { line: lines[0], col: 4 }, end: { line: lines[0], col: 5 } },
    }) as OutlineItem;
  const bar = item("method", "bar", [10, 14]);
  const child = item("class", "Child", [1, 15], [item("property", "$name", [4, 4]), bar]);
  // Servers don't promise an order.
  const outline = [item("class", "Later", [20, 30], [item("method", "bar", [22, 23])]), child];
  expect(documentedMember(outline, { line: 8, col: 7 })).toEqual({ method: bar, type: child });
  expect(documentedMember(outline, { line: 0, col: 9 })).toEqual({ method: null, type: child });
  expect(documentedMember(outline, { line: 3, col: 9 })).toBeNull();
  expect(documentedMember(outline, { line: 31, col: 0 })).toBeNull();
});
