import { describe, expect, it } from "vitest";
import type { CompletionItem, TextEdit } from "@/bindings";
import { withoutDuplicates } from "./completionItems";

function item(over: Partial<CompletionItem> = {}): CompletionItem {
  return {
    label: "create",
    labelDetail: null,
    labelDescription: null,
    detail: null,
    kind: "method",
    documentation: null,
    sortText: null,
    filterText: null,
    preselect: false,
    deprecated: false,
    insertText: "create",
    isSnippet: false,
    replaceRange: null,
    replaceRangeTab: null,
    additionalEdits: [],
    commitCharacters: [],
    command: null,
    data: null,
    server: 1,
    ...over,
  };
}

function edit(newText: string): TextEdit {
  return { range: { start: { line: 0, col: 0 }, end: { line: 0, col: 0 } }, new_text: newText };
}

describe("withoutDuplicates", () => {
  it("lists identical items once", () => {
    const ctor = item({ label: "String()", kind: "constructor", data: "1" });
    const overload = item({ label: "String()", kind: "constructor", labelDetail: "(bytes: ByteArray)" });
    const out = withoutDuplicates([ctor, { ...ctor, data: "2" }, overload, { ...ctor, server: 2 }]);
    expect(out).toEqual([ctor, overload, { ...ctor, server: 2 }]);
  });

  it("dedupes items identical except data", () => {
    const first = item({ label: "len", insertText: "len", data: "1" });
    const second = item({ label: "len", insertText: "len", data: "2" });
    expect(withoutDuplicates([first, second])).toEqual([first]);
  });

  it("keeps items that differ only in additionalEdits", () => {
    const plain = item({ label: "OrderedDict", insertText: "OrderedDict", additionalEdits: [] });
    const collections = item({
      label: "OrderedDict",
      insertText: "OrderedDict",
      additionalEdits: [edit("from collections import OrderedDict")],
    });
    const typing = item({
      label: "OrderedDict",
      insertText: "OrderedDict",
      additionalEdits: [edit("from typing import OrderedDict")],
    });
    expect(withoutDuplicates([plain, collections, typing])).toEqual([plain, collections, typing]);
    expect(withoutDuplicates([collections, typing, { ...collections, data: "2" }])).toEqual([collections, typing]);

    const duplicate = item({
      label: "OrderedDict",
      insertText: "OrderedDict",
      additionalEdits: [edit("from collections import OrderedDict")],
    });
    expect(withoutDuplicates([collections, duplicate])).toEqual([collections]);
  });

  it("keeps items that differ in any scalar field", () => {
    const base = item();
    const variants = [
      { ...base, server: 2 },
      { ...base, label: "other" },
      { ...base, kind: "function" as const },
      { ...base, detail: "Detail" },
      { ...base, labelDetail: "(x: int)" },
      { ...base, labelDescription: "int" },
      { ...base, insertText: "create()" },
    ];
    expect(withoutDuplicates([base, ...variants])).toEqual([base, ...variants]);
  });

  it("treats undefined and null fields like the old JSON key", () => {
    const nulls = item({ labelDetail: null, labelDescription: null, detail: null, kind: null });
    const undefineds = {
      ...nulls,
      labelDetail: undefined,
      labelDescription: undefined,
      detail: undefined,
      kind: undefined,
    } as unknown as CompletionItem;
    expect(withoutDuplicates([nulls, undefineds])).toEqual([nulls]);

    const nullServer = { ...item(), server: null } as unknown as CompletionItem;
    const undefinedServer = { ...item(), server: undefined } as unknown as CompletionItem;
    expect(withoutDuplicates([nullServer, undefinedServer])).toEqual([nullServer]);

    const noEdits = { ...item(), additionalEdits: undefined } as unknown as CompletionItem;
    const nullEdits = { ...item(), additionalEdits: null } as unknown as CompletionItem;
    const emptyEdits = item();
    expect(withoutDuplicates([noEdits, nullEdits])).toEqual([noEdits]);
    expect(withoutDuplicates([noEdits, emptyEdits])).toEqual([noEdits, emptyEdits]);
  });

  it("preserves the order of first occurrences", () => {
    const a = item({ label: "a", insertText: "a" });
    const b = item({ label: "b", insertText: "b" });
    const c = item({ label: "c", insertText: "c" });
    expect(withoutDuplicates([b, a, { ...a, data: "2" }, c, { ...b, data: "3" }, { ...c }])).toEqual([b, a, c]);
  });

  it("distinguishes items whose cheap keys collide via the full key", () => {
    const first = item({ label: "a\u0000b", labelDetail: "c" });
    const second = item({ label: "a", labelDetail: "b\u0000c" });
    expect(withoutDuplicates([first, second])).toEqual([first, second]);
    expect(withoutDuplicates([first, second, { ...first, data: "2" }])).toEqual([first, second]);
  });
});
