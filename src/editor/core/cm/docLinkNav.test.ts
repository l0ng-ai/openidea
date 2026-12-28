import { beforeEach, describe, expect, it, vi } from "vitest";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { javascript } from "@codemirror/lang-javascript";
import { clipboardDocumentPath } from "./clipboard";
import { docLinkOffset } from "./docLinkNav";
import { documentLanguage, renderedDocsExtension, renderDocComments } from "./renderedDocs";

const gotoTargets = vi.hoisted(() => vi.fn(async (_view: unknown, _kind: string, _at?: number) => {}));
vi.mock("@/editor/lsp/navigation", () => ({ gotoTargets }));

beforeEach(() => gotoTargets.mockClear());

describe("docLinkOffset", () => {
  const at = (comment: string, target: string) => {
    const offset = docLinkOffset(comment, target);
    return offset === null ? null : comment.slice(offset);
  };

  it("finds the last name of the target in its tag, not in the prose before", () => {
    expect(at("/** base {@link base} */", "base")).toBe("base} */");
    expect(at("/** {@link com.x.Bar#baz(int, String)} */", "com.x.Bar#baz(int, String)")).toBe("baz(int, String)} */");
    expect(at("/** {@linkplain Größe|size} */", "Größe")).toBe("Größe|size} */");
  });

  it("does not take a longer target for the one asked about", () => {
    expect(at("/** {@link Foo#a} {@link Foo} */", "Foo")).toBe("Foo} */");
  });

  it("finds a target on the line after its tag", () => {
    expect(at("/**\n * See {@link\n * Foo} */", "Foo")).toBe("Foo} */");
  });

  it("has nothing for a target without a name", () => {
    expect(at("/** {@link 12} */", "12")).toBeNull();
  });
});

describe("a click on a rendered {@link}", () => {
  const source = (link: string) =>
    ['const baseColor = "blue";', "", "function f() {", `  /** See ${link}. */`, "  const copy = 1;", "}"].join("\n");

  function open(doc: string) {
    return new EditorView({
      parent: document.body,
      state: EditorState.create({
        doc,
        extensions: [
          javascript(),
          renderedDocsExtension,
          renderDocComments.of(true),
          clipboardDocumentPath.of("/proj/demo.js"),
          documentLanguage.of("javascript"),
        ],
      }),
    });
  }

  it.each(["{@link baseColor}", "{@link baseColor default color}", "{@link baseColor | default color}"])(
    "goes to the declaration from the name in the source: %s",
    async (link) => {
      const view = open(source(link));
      try {
        // An edit above moves the comment.
        view.dispatch({ changes: { from: 0, insert: "// first\n" } });
        const text = view.state.doc.toString();
        view.dom
          .querySelector("code.cm-openidea-docLink")!
          .dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
        await vi.waitFor(() =>
          expect(gotoTargets).toHaveBeenCalledWith(view, "definition", text.indexOf("{@link ") + "{@link ".length),
        );
      } finally {
        view.destroy();
      }
    },
  );
});
