import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { history, undo } from "@codemirror/commands";
import { EditorSelection, EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { readClipboardPlainText } from "@/platform/clipboard";
import { markdownSupport } from "./markdown";
import { markdownLinkChange, toggleMarkdownLink } from "./markdownLink";

vi.mock("@/platform/clipboard", () => ({ readClipboardPlainText: vi.fn() }));
const clipboard = vi.mocked(readClipboardPlainText);
const url = "https://a.b/c";

const views: EditorView[] = [];
beforeEach(() => void clipboard.mockResolvedValue(""));
afterEach(() => views.splice(0).forEach((v) => v.destroy()));

/** `‹…›` marks a selection, `|` a caret, `¦` a pipe. */
function make(text: string, readOnly = false) {
  const ranges = [];
  let doc = "";
  let anchor = 0;
  for (const char of text) {
    if (char === "|") ranges.push(EditorSelection.cursor(doc.length));
    else if (char === "‹") anchor = doc.length;
    else if (char === "›") ranges.push(EditorSelection.range(anchor, doc.length));
    else doc += char === "¦" ? "|" : char;
  }
  const view = new EditorView({
    state: EditorState.create({
      doc,
      selection: EditorSelection.create(ranges),
      extensions: [
        markdownSupport(() => null),
        history(),
        EditorState.allowMultipleSelections.of(true),
        EditorState.readOnly.of(readOnly),
      ],
    }),
  });
  views.push(view);
  return view;
}

function show({ state }: EditorView) {
  let text = state.doc.toString().replaceAll("|", "¦");
  for (const range of [...state.selection.ranges].reverse())
    text = range.empty
      ? `${text.slice(0, range.from)}|${text.slice(range.from)}`
      : `${text.slice(0, range.from)}‹${text.slice(range.from, range.to)}›${text.slice(range.to)}`;
  return text;
}

async function toggle(text: string, copied = "") {
  clipboard.mockResolvedValue(copied);
  const view = make(text);
  await toggleMarkdownLink(view);
  return show(view);
}

describe("toggleMarkdownLink", () => {
  it.each([
    ["the ‹docs› page", "the [docs](|) page"],
    ["‹the docs \n›next", "[the docs](|) \nnext"],
    ["‹## Title›", "## [Title](|)"],
    ["- [ ] ‹task›", "- [ ] [task](|)"],
    ["> ‹one\n> two›", "> [one\n> two](|)"],
    ["> one\n‹> two›", "> one\n> [two](|)"],
    ["‹> one\n> ›two", "> [one](|)\n> two"],
    ["[a](https://a.b)|", "[a](https://a.b)[](|)"],
    ["¦ ‹a› ¦ b ¦\n¦ - ¦ - ¦", "¦ [a](|) ¦ b ¦\n¦ - ¦ - ¦"],
    ["see |", "see [](|)"],
    ["|# Title", "# [](|)Title"],
  ])("makes a link of %j", async (before, after) => {
    expect(await toggle(before)).toBe(after);
  });

  it.each([
    ["the ‹docs› page", url, `the [docs](‹${url}›) page`],
    ["see |", ` ${url}\n`, `see [|](${url})`],
    ["‹docs›", "mailto:a@b.c", "[docs](‹mailto:a@b.c›)"],
    ["‹docs›", "https://a.b/x_(y)", "[docs](‹https://a.b/x_(y)›)"],
    ["‹docs›", "https://a.b/x)y(", "[docs](‹https://a.b/x%29y%28›)"],
    ["‹docs›", "https://a.b/x|y\\z", "[docs](‹https://a.b/x%7Cy%5Cz›)"],
    ["‹a› and ‹b›", url, `[a](‹${url}›) and [b](‹${url}›)`],
    ["‹docs›", "some text", "[docs](|)"],
    ["‹docs›", `${url} and more`, "[docs](|)"],
    ["‹docs›", "C:\\docs", "[docs](|)"],
  ])("fills %j with the clipboard's %j", async (before, copied, after) => {
    expect(await toggle(before, copied)).toBe(after);
  });

  it("uses a selected URL as the address", async () => {
    expect(await toggle(`see ‹${url}› now`, "https://other.com")).toBe(`see [|](${url}) now`);
    expect(await toggle(`see ‹<${url}>› now`)).toBe(`see [|](${url}) now`);
    expect(await toggle("see https://a.‹b›/c now")).toBe(`see [|](${url}) now`);
  });

  it("does not cut styles, code and images in half", async () => {
    expect(await toggle("a **bo‹ld** b›")).toBe("a [**bold** b](|)");
    expect(await toggle("a **bo‹l›d** b")).toBe("a **bo[l](|)d** b");
    expect(await toggle("a `f(‹x›)[0]` b")).toBe("a [`f(x)[0]`](|) b");
    expect(await toggle("‹![alt](img.png)›")).toBe("[![alt](img.png)](|)");
  });

  it("escapes what would break the link", async () => {
    expect(await toggle("‹list[0] = a]› x")).toBe("[list\\[0\\] = a\\]](|) x");
    expect(await toggle("‹list\\[0\\]› x")).toBe("[list\\[0\\]](|) x");
    expect(await toggle("‹C:\\dir\\› x")).toBe("[C:\\dir\\\\](|) x");
    expect(await toggle("C:\\‹dir› x")).toBe("C:\\\\[dir](|) x");
    expect(await toggle("Hi!‹there›")).toBe("Hi\\![there](|)");
    expect(await toggle("Hi\\!‹there›")).toBe("Hi\\![there](|)");
    expect(await toggle(`Hi!‹${url}›`)).toBe(`Hi\\![|](${url})`);
  });

  it("escapes a bracket before the link, and one in a URL", async () => {
    expect(await toggle("[a]‹b› x")).toBe("[a\\][b](|) x");
    expect(await toggle(`‹see ${url}[x›`)).toBe(`[see ${url}\\[x](|)`);
    expect(await toggle("‹a[› b", url)).toBe(`[a\\[](‹${url}›) b`);
  });

  it("reads the escapes of a selected URL", async () => {
    expect(await toggle(`‹${url}\\_d›`)).toBe(`[|](${url}_d)`);
    expect(await toggle(`¦ ‹${url}\\¦d› ¦ b ¦\n¦ - ¦ - ¦`)).toBe(`¦ [|](${url}%7Cd) ¦ b ¦\n¦ - ¦ - ¦`);
  });

  it("goes around a style that would not work next to a bracket", async () => {
    expect(await toggle("这是**‹重点›**内容")).toBe("这是[**重点**](|)内容");
    expect(await toggle("foo***‹bar›***baz")).toBe("foo[***bar***](|)baz");
    expect(await toggle("foo **‹bar›** baz")).toBe("foo **[bar](|)** baz");
  });

  it("puts every caret in its own link", async () => {
    expect(await toggle("‹a›!‹b›", url)).toBe(`[a](‹${url}›)\\![b](‹${url}›)`);
    expect(await toggle("a |!| b", url)).toBe(`a [|](${url})\\![|](${url}) b`);
  });

  it("finds a definition far below", async () => {
    const text = `‹a [b] c›\n\n${"word word\n\n".repeat(20_000)}[b]: u`;
    expect(markdownLinkChange(make(text).state)).toBeNull();
  });

  it("handles many selections in a long file quickly", () => {
    const text = `---\n\n${"‹w [x]›\n\n".repeat(500)}${"word\n\n".repeat(20_000)}`;
    const { state } = make(text);
    const start = performance.now();
    expect(markdownLinkChange(state)).not.toBeNull();
    expect(performance.now() - start).toBeLessThan(1500);
  });

  it.each([
    ["the [do|cs](u) page", "the do|cs page"],
    ["the ‹[docs](u)› page", "the ‹docs› page"],
    ["the [docs](‹u›) page", "the docs| page"],
    ['[**a** ‹b›](u "t")', "**a** ‹b›"],
    ["[![a|lt](img.png)](u)", "![a|lt](img.png)"],
    ["[](|)", "|"],
    ["‹[docs](u)\n›next", "‹docs\n›next"],
    ["[a|](u) [|b](u)", "a| |b"],
    ["[‹a› ‹b›](u)", "‹a› ‹b›"],
  ])("leaves the text of the link in %j", async (before, after) => {
    expect(await toggle(before, url)).toBe(after);
  });

  it.each([
    "```\nco|de\n```",
    "`co|de`",
    "<div>\n‹text›\n</div>",
    "---\nti‹tle›: x\n---\n",
    "---\nti|tle: x\n---\n",
    "‹one\n\ntwo›",
    "¦ ‹a ¦ b› ¦\n¦ - ¦ - ¦",
    "‹a [b](u) c›",
    "‹a [b](u)› c",
    "‹a <https://a.b>›",
    "‹a [b] c›\n\n[B]: u",
    "‹a [c][b]›\n\n[b]: u",
    "‹a[^1]›\n\n[^1]: note",
    "[a|](u) b|",
    "---\ntitle: '[a|](u)'\n---\n",
    "[x ‹https://a.b› y][r]\n\n[r]: u",
    "[r]‹b›\n\n[r]: u",
    "‹a [ r ] b›\n\n[r]: u",
    "‹a [r] b›\n\n> [ R ]: u",
    "![alt][r]‹b›\n\n[r]: u",
    "![r]‹b›\n\n[r]: u",
    "see https://a.b/c|",
    "(https://a.b/c).|",
    "a[^1]‹b›\n\n[^1]: note",
    "‹  ›",
    "![al|t](u)",
  ])("does not apply to %j", async (text) => {
    expect(markdownLinkChange(make(text).state)).toBeNull();
    expect(await toggle(text, url)).toBe(text);
  });

  it("does not apply to a read-only file", () => {
    expect(markdownLinkChange(make("‹docs›", true).state)).toBeNull();
  });

  it("undoes the link and its address in one step", async () => {
    clipboard.mockResolvedValue(url);
    const view = make("the ‹docs› page");
    await toggleMarkdownLink(view);
    undo(view);
    expect(show(view)).toBe("the ‹docs› page");
  });

  it("keeps what was typed before the clipboard arrived", async () => {
    let arrive = (_: string) => {};
    clipboard.mockReturnValue(new Promise((resolve) => (arrive = resolve)));
    const view = make("‹docs›");
    const done = toggleMarkdownLink(view);
    expect(show(view)).toBe("[docs](|)");
    view.dispatch(view.state.replaceSelection("#a"));
    arrive(url);
    await done;
    expect(show(view)).toBe("[docs](#a|)");
  });

  it("makes the link when the clipboard cannot be read", async () => {
    clipboard.mockRejectedValue(new Error("denied"));
    const view = make("‹docs›");
    await toggleMarkdownLink(view);
    expect(show(view)).toBe("[docs](|)");
  });
});
