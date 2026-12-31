import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { registerAnchorProvider } from "@/editor/api";
import { fragmentOffset } from "@/editor/lsp/links";
import { markdownAnchorLine } from "./anchors";

let off = () => {};
beforeAll(() => {
  off = registerAnchorProvider(markdownAnchorLine);
});
afterAll(() => off());

/** The line a link to `anchor` in `lines` opens at; null for the start of the file. */
async function opened(lines: string[], anchor: string, path = "/p/x.md") {
  const text = lines.join("\n");
  const offset = await fragmentOffset(text, path, anchor);
  return offset === null ? null : lines[text.slice(0, offset).split("\n").length - 1];
}

describe("following a link to a Markdown heading", () => {
  it("finds a heading by the anchor GitHub gives it", async () => {
    const heading = (line: string, anchor: string) => expect(opened(["intro", "", line], anchor)).resolves.toBe(line);
    await heading("## Getting Started!", "getting-started");
    await heading("## Getting Started!", "Getting-Started");
    await heading("# foo_bar", "foo_bar");
    await heading("# A & B", "a--b");
    await heading("# [Setup](https://example.com) guide", "setup-guide");
    await heading("## `run()` **now** ##", "run-now");
    await heading("  ## Indented", "indented");
    await heading("# План работ", "план-работ");
  });

  it("numbers repeated headings", async () => {
    const lines = ["# Same", "", "a", "", "## Same", "b", "", "## Same"];
    expect(await fragmentOffset(lines.join("\n"), "/p/x.md", "same")).toBe(0);
    expect(await fragmentOffset(lines.join("\n"), "/p/x.md", "same-1")).toBe(11);
    expect(await fragmentOffset(lines.join("\n"), "/p/x.md", "same-2")).toBe(22);
    expect(await opened(lines, "same-3")).toBeNull();
  });

  it("finds underlined headings", async () => {
    expect(await opened(["Title", "=====", "", "Part two", "---"], "part-two")).toBe("Part two");
  });

  it("finds a heading whose slug itself starts with the prefix", async () => {
    // GitHub gives "User Content Guide" the slug `user-content-guide`, which also looks prefixed.
    expect(await opened(["intro", "", "## User Content Guide"], "user-content-guide")).toBe("## User Content Guide");
    // A prefixed link to a heading called Guide still wins over a slug that merely looks like one.
    expect(await opened(["intro", "", "## User Content Guide", "", "## Guide"], "user-content-guide")).toBe("## Guide");
  });

  it("skips comments in code blocks and front matter", async () => {
    const lines = ["---", "# install", "title: x", "---", "```sh", "# install", "```", "", "## Install"];
    expect(await opened(lines, "install")).toBe("## Install");
    expect(await opened(["```sh", "# install", "```"], "install")).toBeNull();
  });

  it("still follows anchors written without doubled or outer dashes", async () => {
    expect(await opened(["# A & B"], "a-b")).toBe("# A & B");
    expect(await opened(["# 🚀 Quick start"], "quick-start")).toBe("# 🚀 Quick start");
    expect(await opened(["# ⚙️ Config"], "config")).toBe("# ⚙️ Config");
    expect(await opened(["# foo_bar"], "foobar")).toBe("# foo_bar");
    expect(await opened(["# A & B", "", "# A B"], "a-b")).toBe("# A B");
  });

  it("does not take an element id for a heading with other punctuation", async () => {
    const lines = ["## 1.10", "", '<a id="1.1.0"></a>', "", "## 1.1.0"];
    expect(await opened(lines, "1.1.0")).toBe('<a id="1.1.0"></a>');
    expect(await opened(lines, "110-1")).toBe("## 1.1.0");
    expect(await opened(["## Foo - Bar", "", '<a id="foo-bar"></a>'], "foo-bar")).toBe('<a id="foo-bar"></a>');
    const cased = ['<a id="Config"></a>', "", '<a id="config"></a>'];
    expect(await opened(cased, "config")).toBe('<a id="config"></a>');
    // A name in a code sample is no reason to skip the heading.
    expect(await opened(["```toml", 'name = "config"', "```", "", "## 🚀 Config"], "config")).toBe("## 🚀 Config");
  });

  it("finds a heading right under a JSX tag in MDX", async () => {
    const lines = ['<Tab title="x">', "## Install", "", "text", "</Tab>", "", "## Install"];
    expect(await fragmentOffset(lines.join("\n"), "/p/x.mdx", "install")).toBe(16);
    expect(await fragmentOffset(lines.join("\n"), "/p/x.mdx", "install-1")).toBe(41);
    expect(await opened(["<Tab>", "```sh", "# install", "```", "  ## Install", "</Tab>"], "install", "/p/x.mdx")).toBe(
      "  ## Install",
    );
    const group = ["<CodeGroup>", "```bash", "npm i", "", "# or", "yarn", "```", "</CodeGroup>", "", "## Next"];
    expect(await opened(group, "next", "/p/x.mdx")).toBe("## Next");
    expect(await opened(group, "or", "/p/x.mdx")).toBeNull();
    const nested = ["<Tabs>", "", "    <Tab", '      id="one"', "    >", "    ## Deep", "    </Tab>", "</Tabs>"];
    expect(await opened(nested, "deep", "/p/x.mdx")).toBe("    ## Deep");
    expect(await opened(nested, "one", "/p/x.mdx")).toBe('      id="one"');
    expect(await opened(["````md", "```", "# a", "````", "# A"], "a", "/p/x.mdx")).toBe("# A");
    const front = ["---", "# install", "title: x", "about: >", "  Long text", "---", "", "## Install"];
    expect(await opened(front, "install", "/p/x.mdx")).toBe("## Install");
    const list = ["1. ```bash", "   # install", "   ```", "2. Done", "", "## Install", "", "## Next"];
    expect(await opened(list, "install", "/p/x.mdx")).toBe("## Install");
    expect(await opened(list, "next", "/p/x.mdx")).toBe("## Next");
    const deep = ["- a", "  - b", "", "      - ```sh", "        # next", "        ```", "", "## Next"];
    expect(await opened(deep, "next", "/p/x.mdx")).toBe("## Next");
    expect(await opened(["> ```sh", "> # a", "> ```", "", "# A"], "a", "/p/x.mdx")).toBe("# A");
    expect(await opened(["```npm i```", "", "<Tab>", "## Install", "</Tab>"], "install", "/p/x.mdx")).toBe(
      "## Install",
    );
    // In plain Markdown those lines are HTML.
    expect(await fragmentOffset(lines.join("\n"), "/p/x.md", "install")).toBe(41);
  });

  it("falls back to an element id, and leaves other files alone", async () => {
    expect(await opened(["# Intro", "", '<a id="Custom"></a>'], "Custom")).toBe('<a id="Custom"></a>');
    expect(await opened(["# Intro"], "intro", "/p/x.py")).toBeNull();
    expect(await opened(["# Intro"], "nope")).toBeNull();
    const paths = ["/p/x.markdown", "/p/x.mdx", "/p/x.mdown"];
    const found = await Promise.all(paths.map((path) => opened(["text", "# Intro"], "intro", path)));
    expect(found).toEqual(paths.map(() => "# Intro"));
  });

  it("counts lines in a file with Windows line endings", async () => {
    const text = "# One\r\n\r\ntext\r\n\r\n# Two\r\n";
    expect(await fragmentOffset(text, "/p/x.md", "two")).toBe(text.indexOf("# Two"));
  });
});
