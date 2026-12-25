import { afterEach, describe, expect, it, vi } from "vitest";
import { fireEvent } from "@testing-library/react";
import "./semantic/kotlin";
import { loadMarkdown, renderMarkup } from "./markdown";

const signatureNameTarget = vi.fn(async (_decl: unknown, name: string, _lines: number) =>
  name === "Item" ? { path: "/w/src/model.rs", line: 4, col: 11 } : null,
);
const showToolWindow = vi.fn();
const isToolWindowVisible = vi.fn(() => false);
vi.mock("./docLinks/signature", () => ({ signatureNameTarget }));
vi.mock("@/workbench/contributions", async (orig) => {
  const actual = await orig<typeof import("@/workbench/contributions")>();
  return {
    ...actual,
    toolWindowService: () => ({
      show: showToolWindow,
      hide: vi.fn(),
      toggle: vi.fn(),
      isVisible: isToolWindowVisible,
    }),
  };
});

const {
  docStep,
  linkSignatureTypes,
  prepareDocSignature,
  moveDocPopupToWindow,
  setDocWindowPinned,
  showInDocWindow,
  useDocWindow,
  useDocWindowOptions,
} = await import("./docs");
const { closePopup, openPopup } = await import("./popupStore");

const text = (value: string) => ({ markup: { kind: "plaintext" as const, value }, language: null });

afterEach(() => {
  showToolWindow.mockClear();
  isToolWindowVisible.mockReturnValue(false);
  closePopup();
  useDocWindow.setState({ entries: [], index: 0, themeClasses: "" });
  useDocWindowOptions.setState({ pinned: false });
});

describe("Documentation tool window pin", () => {
  it("keeps history, index and theme classes when new documentation is requested while pinned", () => {
    useDocWindow.setState({ entries: [text("pinned")], index: 0, themeClasses: "cm-theme-dark" });
    setDocWindowPinned(true);

    showInDocWindow(text("new"), "cm-theme-light");
    expect(useDocWindow.getState()).toEqual({
      entries: [text("pinned")],
      index: 0,
      themeClasses: "cm-theme-dark",
    });
    expect(showToolWindow).not.toHaveBeenCalled();

    setDocWindowPinned(false);
    showInDocWindow(text("new"), "cm-theme-light");
    expect(useDocWindow.getState()).toEqual({
      entries: [text("pinned"), text("new")],
      index: 1,
      themeClasses: "cm-theme-light",
    });
    expect(showToolWindow).toHaveBeenCalledWith("documentation", false);
  });

  it("updates a visible Documentation window without showing or persisting it again", () => {
    isToolWindowVisible.mockReturnValue(true);
    useDocWindow.setState({ entries: [text("first")], index: 0, themeClasses: "cm-theme-dark" });

    showInDocWindow(text("second"), "cm-theme-light");
    expect(useDocWindow.getState()).toEqual({
      entries: [text("first"), text("second")],
      index: 1,
      themeClasses: "cm-theme-light",
    });
    expect(showToolWindow).not.toHaveBeenCalled();

    docStep("window", -1);
    expect(useDocWindow.getState().index).toBe(0);
    docStep("window", 1);
    expect(useDocWindow.getState().index).toBe(1);
  });

  it("still moves an explicit popup history and theme into the tool window", () => {
    openPopup({
      kind: "doc",
      anchor: { x: 0, y: 0 },
      entries: [text("first"), text("second")],
      index: 1,
      themeClasses: "cm-theme-popup",
    });
    setDocWindowPinned(true);

    expect(moveDocPopupToWindow()).toBe(true);
    expect(useDocWindow.getState()).toEqual({
      entries: [text("first"), text("second")],
      index: 1,
      themeClasses: "cm-theme-popup",
    });
    expect(showToolWindow).toHaveBeenCalledWith("documentation", true);
  });
});

describe("signature names", () => {
  it("resolve in the signature blocks only, and look like links once they lead somewhere", async () => {
    const dom = document.createElement("div");
    // rust-analyzer: module path, signature, rule, docs with an example.
    dom.innerHTML =
      '<pre><code class="language-rust">inventory</code></pre>' +
      '<pre><code class="language-rust">pub fn take(<span class="tok-variableName tok-definition">items</span>: ' +
      '<span class="tok-typeName">Vec</span>&lt;<span class="tok-typeName">Item</span>&gt;)</code></pre>' +
      '<hr><p>Takes them.</p><pre><code class="language-rust"><span class="tok-typeName">Item</span></code></pre>';
    const decl = { path: "/w/src/lib.rs", range: { start: { line: 3, col: 7 }, end: { line: 3, col: 11 } } };
    linkSignatureTypes(dom, "window", {
      markup: { kind: "markdown", value: "" },
      language: null,
      source: async () => decl,
    });
    const [items, vec, item, example] = [...dom.querySelectorAll("span")];
    for (const el of [items!, vec!, item!, example!]) fireEvent.mouseOver(el);
    await vi.waitFor(() => expect(item!.hasAttribute("data-doc-ref")).toBe(true));
    expect(vec!.hasAttribute("data-doc-ref")).toBe(false);
    expect(signatureNameTarget.mock.calls.map((c) => c[1])).toEqual(["Vec", "Item"]);
    expect(signatureNameTarget).toHaveBeenCalledWith(decl, "Item", 1);
  });

  it("keeps Kotlin signature links scoped to the server's declaration lines after wrapping", async () => {
    const fields = ['val label: String = join("a, b", "c")', "val contents: List<Item> = emptyList()"];
    const signature = `internal data class Box<T>(${fields.join(", ")},) : Container<T>`;
    const decl = { path: "/w/Box.kt", range: { start: { line: 2, col: 20 }, end: { line: 2, col: 23 } } };
    const markup = { kind: "markdown" as const, value: ["```", signature, "```"].join("\n") };
    const dom = renderMarkup(markup, "Kotlin", undefined, prepareDocSignature);
    linkSignatureTypes(dom, "window", { markup, language: "Kotlin", source: async () => decl });
    const item = () => [...dom.querySelectorAll("span")].find((el) => el.textContent === "Item");
    await vi.waitFor(() => expect(item()).toBeDefined());
    expect(dom.querySelector("code")?.textContent).toBe(
      `internal data class Box<T>(\n    ${fields.join(",\n    ")},\n) : Container<T>`,
    );
    fireEvent.mouseOver(item()!);
    await vi.waitFor(() => expect(signatureNameTarget).toHaveBeenCalledWith(decl, "Item", 1));
  });

  it("include the block closing the documentation after a rule (clangd)", async () => {
    signatureNameTarget.mockClear();
    const dom = document.createElement("div");
    dom.innerHTML =
      "<h3>function take</h3><hr><p>Takes them.</p><hr>" +
      '<pre><code class="language-cpp">void take(<span class="tok-typeName">Item</span> i)</code></pre>';
    const decl = { path: "/w/take.cpp", range: { start: { line: 1, col: 5 }, end: { line: 1, col: 9 } } };
    linkSignatureTypes(dom, "window", {
      markup: { kind: "markdown", value: "" },
      language: null,
      source: async () => decl,
    });
    fireEvent.mouseOver(dom.querySelector("span")!);
    await vi.waitFor(() => expect(dom.querySelector("[data-doc-ref]")?.textContent).toBe("Item"));
  });
});

describe("Quick Documentation signatures", () => {
  const long = "val id: String, val label: String, val options: Map<String, List<String>> = ...";
  it.each([
    ["kotlin", "data class Point(val x: Int, val y: Int)"],
    ["kotlin", `data class Record(\n  ${long}\n)`],
    ["kotlin", `data class Record(${long}`],
    ["kotlin", `data class Record @Inject(a, b) constructor(${long})`],
    [
      "kotlin",
      'data class RawExample(val first: String = """x", y""", val second: String = """p", q""", val third: Int = 1)',
    ],
    ["kotlin", 'data class Template(val first: String = "${join("a, b")}", val second: String = "example")'],
    ["kotlin", `class Record(${long})`],
    ["scala", `data class Record(${long})`],
  ])("keeps %s code as received for %s", async (language, text) => {
    await loadMarkdown();
    const markup = { kind: "markdown" as const, value: ["```" + language, text, "```"].join("\n") };
    const dom = renderMarkup(markup, "kotlin", undefined, prepareDocSignature);
    expect(dom.querySelector("code")?.textContent).toBe(text);
  });
});
