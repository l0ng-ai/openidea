import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { afterEach, describe, expect, it } from "vitest";
import { joinerKind, zeroWidthJoiners } from "../joiners";

const code = (s: string) => s.charCodeAt(0);

describe("zero-width joiners", () => {
  it("splits a joiner off CJK text, where it joins nothing (#7019)", () => {
    expect(joinerKind(code("是"), code("全"))).toBe("split");
    expect(joinerKind(code("同"), code("："))).toBe("split");
    expect(joinerKind(undefined, code("位"))).toBe("split");
    expect(joinerKind(code("；"), undefined)).toBe("split");
  });

  it("keeps a joiner that shapes its neighbours", () => {
    // Persian ZWNJ, Devanagari, an emoji ZWJ sequence (high surrogate of 👩).
    expect(joinerKind(code("ی"), code("ه"))).toBe("keep");
    expect(joinerKind(code("क"), code("ष"))).toBe("keep");
    expect(joinerKind(0xd83d, 0xd83d)).toBe("keep");
    expect(joinerKind(code("a"), code("ی"))).toBe("keep");
  });

  it("shows a joiner between ASCII characters or alone on a line", () => {
    expect(joinerKind(code("a"), code("b"))).toBe("show");
    expect(joinerKind(undefined, undefined)).toBe("show");
  });

  let view: EditorView | null = null;
  afterEach(() => view?.destroy());

  it("draws the CJK character apart from the joiner and shows one between ASCII", () => {
    view = new EditorView({
      state: EditorState.create({ doc: "冒号是‌全角\na‌b\nسی‌هزار", extensions: zeroWidthJoiners }),
      parent: document.body,
    });
    const lines = [...view.contentDOM.querySelectorAll(".cm-line")];
    expect(lines[0]!.querySelectorAll(".cm-zeroWidthJoiner")).toHaveLength(1);
    expect(lines[0]!.textContent).toBe("冒号是全角");
    expect(lines[1]!.querySelector(".cm-specialChar")?.getAttribute("title")).toBe("\\u200c");
    expect(lines[2]!.textContent).toBe("سی‌هزار");
    expect(view.state.doc.line(1).text).toBe("冒号是‌全角");
  });
});
