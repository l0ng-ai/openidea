import { describe, expect, it, vi } from "vitest";
import { Compartment, EditorState } from "@codemirror/state";
import { Decoration, EditorView, WidgetType } from "@codemirror/view";
import { codeLenses } from "@/editor/api";
import { codeLensExtension, codeLensPositions, declarationStart, groupLenses, indentColumns } from "./codeLens";

const doc = (text: string) => EditorState.create({ doc: text });

describe("code lens layout", () => {
  it("places lenses above attributes and annotations, below doc comments", () => {
    const s = doc(
      "mod a {\n    /// Docs\n    #[test]\n    #[ignore]\n    fn t() {}\n}\n@Test\nvoid x() {}\n/**\n * doc\n */\nfunction f() {}",
    );
    expect(s.doc.lineAt(declarationStart(s, 5)).number).toBe(3);
    expect(s.doc.lineAt(declarationStart(s, 8)).number).toBe(7);
    expect(s.doc.lineAt(declarationStart(s, 12)).number).toBe(12);
    expect(s.doc.lineAt(declarationStart(s, 1)).number).toBe(1);
  });

  it("anchors lenses to the declaration line, below the documentation comments above it", () => {
    const s = doc(
      "/// <summary>\n/// Processes the booking request.\n/// </summary>\npublic void ProcessBooking()\n{\n}\n",
    );
    expect(s.doc.lineAt(declarationStart(s, 4)).number).toBe(4);
  });

  it("stays below regular comments and keeps annotations above the row", () => {
    const s = doc("/** Docs */\n@Test\nvoid x() {}\n// A regular comment\nprivate int _maxRetries = 3;\n");
    expect(s.doc.lineAt(declarationStart(s, 3)).number).toBe(2);
    expect(s.doc.lineAt(declarationStart(s, 5)).number).toBe(5);
  });

  it("groups lenses per line in order", () => {
    const s = doc("fn a() {}\nfn b() {}");
    const g = groupLenses(s, [
      { pos: 12, title: "Run", order: 200 },
      { pos: 3, title: "2 usages", order: 10 },
      { pos: 10, title: "1 usage", order: 10 },
      { pos: 99, title: "out of range" },
    ]);
    expect(g.map((x) => [x.lineFrom, x.lenses.map((l) => l.title)])).toEqual([
      [0, ["2 usages"]],
      [10, ["1 usage", "Run"]],
    ]);
  });

  it("measures indentation with tabs", () => {
    expect(indentColumns("\t  x", 4)).toBe(6);
    expect(indentColumns("    x", 4)).toBe(4);
  });
});

describe("code lens position", () => {
  const doc = "@contextmanager\ndef lifespan(app):\n    pass\n";
  const lenses = [
    { pos: 16, title: "1 usage", kind: "usages", order: 10 },
    { pos: 16, title: "Denis", kind: "author", order: 20 },
  ];
  const view = (positions: Record<string, "top" | "right">) =>
    new EditorView({
      state: EditorState.create({
        doc,
        extensions: [codeLensExtension, codeLenses.of(lenses), codeLensPositions.of(positions)],
      }),
      parent: document.body,
    });
  const texts = (els: NodeListOf<Element>) => [...els].map((e) => e.textContent);

  it("puts every lens on a row above the declaration by default, with no separators", () => {
    const v = view({});
    expect(texts(v.dom.querySelectorAll(".cm-openidea-lens"))).toEqual(["1 usageDenis"]);
    expect(v.dom.querySelector(".cm-openidea-lens")?.closest(".cm-line")).toBeNull();
    expect(v.dom.querySelector(".cm-openidea-lensInline")).toBeNull();
    v.destroy();
  });

  it("puts each kind where its setting says: usages at the line end, the author above", () => {
    const v = view({ usages: "right" });
    expect(texts(v.dom.querySelectorAll(".cm-openidea-lens"))).toEqual(["Denis"]);
    const inline = v.dom.querySelector(".cm-openidea-lensInline");
    expect(inline?.textContent).toBe("1 usage");
    expect(inline?.closest(".cm-line")?.textContent).toBe("@contextmanager1 usage");
    v.destroy();
  });

  it("puts both at the line end", () => {
    const v = view({ usages: "right", author: "right" });
    expect(v.dom.querySelector(".cm-openidea-lens")).toBeNull();
    expect(texts(v.dom.querySelectorAll(".cm-openidea-lensInline"))).toEqual(["1 usageDenis"]);
    v.destroy();
  });

  it("rebuilds the lens when its position changes in an open editor", () => {
    const positions = new Compartment();
    const v = new EditorView({
      state: EditorState.create({
        doc,
        extensions: [codeLensExtension, codeLenses.of(lenses), positions.of(codeLensPositions.of({}))],
      }),
      parent: document.body,
    });
    v.dispatch({ effects: positions.reconfigure(codeLensPositions.of({ usages: "right", author: "right" })) });
    expect(v.dom.querySelector(".cm-openidea-lens")).toBeNull();
    expect(texts(v.dom.querySelectorAll(".cm-openidea-lensInline"))).toEqual(["1 usageDenis"]);
    v.dispatch({ effects: positions.reconfigure(codeLensPositions.of({})) });
    expect(v.dom.querySelector(".cm-openidea-lensInline")).toBeNull();
    expect(texts(v.dom.querySelectorAll(".cm-openidea-lens"))).toEqual(["1 usageDenis"]);
    v.destroy();
  });
});

describe("held code lens rows", () => {
  const doc = "class A {}\nclass B {}\n";
  const view = (
    lenses: { pos: number; title: string; tooltip?: string; kind?: string; placeholder?: boolean }[],
    positions = {},
  ) =>
    new EditorView({
      state: EditorState.create({
        doc,
        extensions: [codeLensExtension, codeLenses.of(lenses), codeLensPositions.of(positions)],
      }),
      parent: document.body,
    });

  it("shows a lens tooltip through the global tooltip host, not a native title", () => {
    const v = view([{ pos: 6, title: "1 usage", tooltip: "Show usages of A", kind: "usages" }]);
    const item = v.dom.querySelector(".cm-openidea-lensItem")!;
    expect(item.getAttribute("data-tooltip")).toBe("Show usages of A");
    expect(item.hasAttribute("data-tooltip-verbatim")).toBe(true);
    expect(item.hasAttribute("title")).toBe(false);
    v.destroy();
  });

  it("draws a held row invisibly with the text it holds for, hidden from screen readers", () => {
    const v = view([{ pos: 6, title: "no usages", kind: "usages", placeholder: true }]);
    const row = v.dom.querySelector(".cm-openidea-lens");
    expect(row?.getAttribute("aria-hidden")).toBe("true");
    expect(row?.querySelector(".cm-openidea-lensPlaceholder")?.textContent).toBe("no usages");
    v.destroy();
  });

  it("draws a line's own lens instead of the row held for it", () => {
    const v = view([
      { pos: 6, title: "no usages", kind: "usages", placeholder: true },
      { pos: 6, title: "Denis", kind: "author" },
    ]);
    const rows = v.dom.querySelectorAll(".cm-openidea-lens");
    expect([...rows].map((r) => r.textContent)).toEqual(["Denis"]);
    expect(rows[0]?.hasAttribute("aria-hidden")).toBe(false);
    expect(v.dom.querySelector(".cm-openidea-lensPlaceholder")).toBeNull();
    v.destroy();
  });

  it("holds no row for usages drawn at the line end", () => {
    const v = view([{ pos: 6, title: "no usages", kind: "usages", placeholder: true }], { usages: "right" });
    expect(v.dom.querySelector(".cm-openidea-lens, .cm-openidea-lensInline")).toBeNull();
    v.destroy();
  });
});

describe("inline lens against a folded chip", () => {
  const doc = "def f():\n    pass\n";
  const lenses = [{ pos: 8, title: "1 usage", kind: "usages", order: 10 }];

  class FakeChip extends WidgetType {
    toDOM() {
      const el = document.createElement("span");
      el.className = "cm-foldPlaceholder";
      el.getBoundingClientRect = () => ({ width: 18 }) as DOMRect;
      return el;
    }
    override eq(other: WidgetType) {
      return other instanceof FakeChip;
    }
  }

  it("steps past a folded chip drawn after its anchor and back when it goes away", async () => {
    vi.useFakeTimers();
    const chip = new Compartment();
    const chipDeco = () =>
      EditorView.decorations.of(Decoration.set([Decoration.widget({ widget: new FakeChip(), side: 3 }).range(8)]));
    const v = new EditorView({
      state: EditorState.create({
        doc,
        extensions: [codeLensExtension, codeLenses.of(lenses), codeLensPositions.of({ usages: "right" }), chip.of([])],
      }),
      parent: document.body,
    });
    const inline = v.dom.querySelector<HTMLElement>(".cm-openidea-lensInline")!;
    const inner = inline.firstElementChild as HTMLElement;
    await vi.advanceTimersByTimeAsync(10);
    expect(inner.style.left).toBe("");

    // The fold appears after the lens mounted; side 3 mirrors the production DOM order, where
    // CodeMirror draws the fold's replace widget after the side-1 line-end anchor.
    v.dispatch({ effects: chip.reconfigure(chipDeco()) });
    await vi.advanceTimersByTimeAsync(10);
    expect(inner.style.left).toBe("calc(var(--openidea-hint-offset) + 18px)");

    v.dispatch({ effects: chip.reconfigure([]) });
    await vi.advanceTimersByTimeAsync(10);
    expect(inner.style.left).toBe("");
    v.destroy();
    vi.useRealTimers();
  });

  it("steps past both a folded chip and kept closing text after it", async () => {
    vi.useFakeTimers();
    const chip = new Compartment();
    class FakeTail extends WidgetType {
      toDOM() {
        const el = document.createElement("span");
        el.textContent = "}) {";
        el.getBoundingClientRect = () => ({ width: 30 }) as DOMRect;
        return el;
      }
      override eq(other: WidgetType) {
        return other instanceof FakeTail;
      }
    }
    const chipDeco = () =>
      EditorView.decorations.of(
        Decoration.set([
          Decoration.widget({ widget: new FakeChip(), side: 3 }).range(8),
          Decoration.widget({ widget: new FakeTail(), side: 4 }).range(8),
        ]),
      );
    const v = new EditorView({
      state: EditorState.create({
        doc,
        extensions: [codeLensExtension, codeLenses.of(lenses), codeLensPositions.of({ usages: "right" }), chip.of([])],
      }),
      parent: document.body,
    });
    try {
      const inline = v.dom.querySelector<HTMLElement>(".cm-openidea-lensInline")!;
      const inner = inline.firstElementChild as HTMLElement;
      await vi.advanceTimersByTimeAsync(10);
      expect(inner.style.left).toBe("");

      v.dispatch({ effects: chip.reconfigure(chipDeco()) });
      await vi.advanceTimersByTimeAsync(10);
      expect(inner.style.left).toBe("calc(var(--openidea-hint-offset) + 48px)");

      v.dispatch({ effects: chip.reconfigure([]) });
      await vi.advanceTimersByTimeAsync(10);
      expect(inner.style.left).toBe("");
    } finally {
      v.destroy();
      vi.useRealTimers();
    }
  });
});
