// @vitest-environment jsdom
import { Terminal, type IDecoration, type IDecorationOptions } from "@xterm/xterm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { installLinkHighlights, xtermLinksAt } from "./linkHighlights";
import type { TerminalLink } from "./links";
import { buildLinkColor } from "./theme";

const mock = vi.hoisted(() => ({ highlightHyperlinks: true }));
vi.mock("@/platform/workflowSettings", () => ({
  workflowSettings: () => ({ terminal: { highlightHyperlinks: mock.highlightHyperlinks } }),
}));

const write = (term: Terminal, data: string) => new Promise<void>((resolve) => term.write(data, resolve));

describe("terminal link highlights", () => {
  const terms: Terminal[] = [];
  const created: Array<{ options: IDecorationOptions; decoration: IDecoration }> = [];

  const createTerm = (cols = 60, rows = 5) => {
    window.matchMedia ??= (() =>
      ({
        matches: false,
        addListener() {},
        removeListener() {},
        addEventListener() {},
        removeEventListener() {},
      }) as unknown as MediaQueryList) as typeof window.matchMedia;
    const host = document.createElement("div");
    document.body.appendChild(host);
    const term = new Terminal({ allowProposedApi: true, cols, rows, scrollback: 500 });
    term.open(host);
    const register = term.registerDecoration.bind(term);
    term.registerDecoration = (options) => {
      const decoration = register(options);
      if (decoration) created.push({ options, decoration });
      return decoration;
    };
    terms.push(term);
    return term;
  };

  /** `{ line, x, width }` of every live link decoration, top to bottom. */
  const live = () =>
    created
      .filter((d) => !d.decoration.isDisposed)
      .map(({ options: o }) => ({ line: o.marker.line, x: o.x, width: o.width, fg: o.foregroundColor }))
      .sort((a, b) => a.line - b.line || (a.x ?? 0) - (b.x ?? 0));

  beforeEach(() => {
    mock.highlightHyperlinks = true;
    created.length = 0;
  });
  afterEach(() => {
    while (terms.length) terms.pop()!.dispose();
    document.body.replaceChildren();
  });

  it("colours every visible URL without hovering, in cell columns", async () => {
    const term = createTerm();
    const links = installLinkHighlights(term, () => "#112233");
    // The reporter's case: a dev server banner, plus a CJK prefix (two cells per glyph) and two URLs on one row.
    await write(
      term,
      "  ➜  Local:   http://localhost:5173/\r\n访问 https://a.dev 或 https://b.dev/x.\r\nno links here",
    );
    links.update();
    expect(live()).toEqual([
      { line: 0, x: 14, width: 22, fg: "#112233" },
      { line: 1, x: 5, width: 13, fg: "#112233" },
      { line: 1, x: 22, width: 15, fg: "#112233" },
    ]);
    links.dispose();
    expect(live()).toEqual([]);
  });

  it("does nothing while Highlight hyperlinks is off, and follows the toggle on refresh", async () => {
    mock.highlightHyperlinks = false;
    const term = createTerm();
    const links = installLinkHighlights(term, () => "#112233");
    await write(term, "https://example.com");
    links.update();
    expect(live()).toEqual([]);
    mock.highlightHyperlinks = true;
    links.refresh();
    links.update();
    expect(live()).toHaveLength(1);
    mock.highlightHyperlinks = false;
    links.update();
    expect(live()).toEqual([]);
  });

  it("only decorates rows near the viewport as output scrolls", async () => {
    const term = createTerm(60, 5);
    const links = installLinkHighlights(term, () => "#112233");
    for (let i = 0; i < 100; i++) {
      // oxlint-disable-next-line no-await-in-loop -- rows are appended in order and decorations updated after each write
      await write(term, `row ${i} https://example.com/${i}\r\n`);
      links.update();
    }
    const top = term.buffer.active.viewportY;
    expect(live().every((d) => d.line >= top - term.rows && d.line < top + 2 * term.rows)).toBe(true);
    expect(live().length).toBeLessThanOrEqual(3 * term.rows);
    // Every visible URL row is still highlighted.
    for (let y = top; y < top + term.rows; y++) {
      if (term.buffer.active.getLine(y)!.translateToString(true).includes("https://"))
        expect(live().some((d) => d.line === y)).toBe(true);
    }
  });

  it("drops a highlight when its line is overwritten", async () => {
    const term = createTerm();
    const links = installLinkHighlights(term, () => "#112233");
    await write(term, "https://example.com");
    links.update();
    expect(live()).toHaveLength(1);
    await write(term, "\r\x1b[2Kdone");
    links.update();
    expect(live()).toEqual([]);
  });

  it("clears in the alternate buffer and comes back after it", async () => {
    const term = createTerm();
    const links = installLinkHighlights(term, () => "#112233");
    await write(term, "https://example.com\r\n");
    links.update();
    expect(live()).toHaveLength(1);
    await write(term, "\x1b[?1049hhttps://inside.vim");
    links.update();
    expect(live()).toEqual([]);
    await write(term, "\x1b[?1049l");
    links.update();
    expect(live()).toHaveLength(1);
  });

  it("redraws with the new colour after a theme change", async () => {
    const term = createTerm();
    let color = "#112233";
    const links = installLinkHighlights(term, () => color);
    await write(term, "https://example.com");
    links.update();
    color = "#445566";
    links.refresh();
    links.update();
    expect(live().map((d) => d.fg)).toEqual(["#445566"]);
  });

  it("builds click ranges in cells and skips the hover underline on highlighted URLs", async () => {
    const term = createTerm();
    await write(term, "访问 https://a.dev src/main.rs:10");
    const [url, file] = xtermLinksAt(term, 1, () => {})!;
    expect(url!.range).toEqual({ start: { x: 6, y: 1 }, end: { x: 18, y: 1 } });
    expect(url!.decorations).toEqual({ underline: false, pointerCursor: true });
    expect(file!.decorations).toEqual({ underline: true, pointerCursor: true });
    mock.highlightHyperlinks = false;
    expect(xtermLinksAt(term, 1, () => {})![0]!.decorations?.underline).toBe(true);
  });

  it("finds a URL the terminal wrapped onto the next rows as one link", async () => {
    const term = createTerm(20, 6);
    // `gh auth login`'s tip: the URL runs past the right edge and wraps.
    await write(term, "Tip: generate here https://github.com/settings/tokens/new ok\r\nnext");
    const activated: string[] = [];
    const rows = [1, 2, 3, 4].map((y) => xtermLinksAt(term, y, (l) => activated.push(l.text)) ?? []);
    for (const y of [1, 2, 3]) {
      expect(rows[y - 1]!.map((l) => l.text)).toEqual(["https://github.com/settings/tokens/new"]);
      expect(rows[y - 1]![0]!.range).toEqual({ start: { x: 20, y: 1 }, end: { x: 17, y: 3 } });
    }
    expect(rows[3]).toEqual([]);
    rows[1]![0]!.activate(new MouseEvent("click"), rows[1]![0]!.text);
    expect(activated).toEqual(["https://github.com/settings/tokens/new"]);
  });

  it("opens the line of a traceback the terminal wrapped after the path", async () => {
    const term = createTerm(20, 4);
    await write(term, '  File "/w/my dir/mod.py", line 12, in f');
    const activated: unknown[] = [];
    for (const y of [1, 2]) xtermLinksAt(term, y, (l) => activated.push(l))![0]!.activate(new MouseEvent("click"), "");
    const link = expect.objectContaining({ kind: "file", path: "/w/my dir/mod.py", line: 12 });
    expect(activated).toEqual([link, link]);
  });

  it("opens a row of results grouped under their file, which the terminal wrapped", async () => {
    const term = createTerm(20, 12);
    await write(
      term,
      "/w/src/components/app.js\r\n   1:7  error  'a' is never used\r\n  12:1  error  see b.ts:4\r\n\r\nb.js\r\n4:b.ts:9\r\n5",
    );
    const at = (y: number) => {
      const activated: TerminalLink[] = [];
      for (const l of xtermLinksAt(term, y, (link) => activated.push(link)) ?? [])
        l.activate(new MouseEvent("click"), "");
      return activated.map((l) => l.kind === "file" && [l.path, l.line, l.col]);
    };
    expect(at(3)).toEqual([["/w/src/components/app.js", 1, 7]]);
    expect(at(4)).toEqual([]);
    // `b.ts:4` runs over both rows.
    expect(at(5)).toEqual([
      ["/w/src/components/app.js", 12, 1],
      ["b.ts", 4, undefined],
    ]);
    expect(at(6)).toEqual([["b.ts", 4, undefined]]);
    expect(at(9)).toEqual([
      ["b.js", 4, undefined],
      ["b.ts", 9, undefined],
    ]);
    expect(at(10)).toEqual([]);
    expect(xtermLinksAt(term, 3, () => {})![0]!.range).toEqual({ start: { x: 4, y: 3 }, end: { x: 6, y: 3 } });
  });

  it("does not take the end of a path for the path once the scrollback has dropped its start", async () => {
    const term = createTerm(20, 4);
    term.options.scrollback = 1;
    await write(term, "/w/src/components/app/a.js\r\n3:x\r\n4:x\r\n5:x");
    expect(term.buffer.active.getLine(0)!.translateToString(true)).toBe("/w/src/components/ap");
    expect(xtermLinksAt(term, 3, () => {})![0]!.text).toBe("3");
    await write(term, "\r\n6:x");
    expect(term.buffer.active.getLine(0)!.translateToString(true)).toBe("p/a.js");
    expect(xtermLinksAt(term, 2, () => {})).toBeUndefined();
  });

  it("does not join a URL with the text after a hard line break", async () => {
    const term = createTerm(20, 4);
    await write(term, "https://a.dev/x\r\nyz/more");
    expect(xtermLinksAt(term, 1, () => {})!.map((l) => l.text)).toEqual(["https://a.dev/x"]);
    expect(xtermLinksAt(term, 2, () => {})).toBeUndefined();
  });

  it.each([0, 2])("joins a URL the program broke into rows itself, indented by %d", async (indent) => {
    const term = createTerm(20, 8);
    const links = installLinkHighlights(term, () => "#112233");
    const url = "https://a.dev/login?state=4c51e9f7-4ceae85b61bf&v=2";
    const width = 20 - 2 * indent;
    const parts = url.match(new RegExp(`.{1,${width}}`, "g"))!;
    const pad = " ".repeat(indent);
    await write(term, ["Sign in:", "", ...parts.map((part) => pad + part), "", "Waiting"].join("\r\n"));
    const opened: string[] = [];
    parts.forEach((_, i) => {
      const [link, ...more] = xtermLinksAt(term, 3 + i, (l) => opened.push(l.text)) ?? [];
      expect(more).toEqual([]);
      link!.activate({} as MouseEvent, "");
    });
    expect(opened).toEqual(parts.map(() => url));
    links.update();
    expect(live()).toEqual(parts.map((part, i) => ({ line: 2 + i, x: indent, width: part.length, fg: "#112233" })));
  });

  it("keeps a URL apart from the rows around it when it doesn't fill its row", async () => {
    const term = createTerm(20, 8);
    await write(term, "https://a.dev/login\r\nwaiting\r\nhttps://b.dev/1234567\r\nhttps://c.dev");
    const texts = [1, 2, 3, 4, 5].map((y) => xtermLinksAt(term, y, () => {})?.map((l) => l.text));
    expect(texts).toEqual([
      ["https://a.dev/login"],
      undefined,
      ["https://b.dev/1234567"],
      ["https://b.dev/1234567"],
      ["https://c.dev"],
    ]);
  });

  it("highlights each row of a wrapped URL", async () => {
    const term = createTerm(20, 6);
    const links = installLinkHighlights(term, () => "#112233");
    await write(term, "Tip: generate here https://github.com/settings/tokens/new ok");
    links.update();
    expect(live()).toEqual([
      { line: 0, x: 19, width: 1, fg: "#112233" },
      { line: 1, x: 0, width: 20, fg: "#112233" },
      { line: 2, x: 0, width: 17, fg: "#112233" },
    ]);
  });

  it("highlights only URLs on a long wrapped line and keeps file:// hover locations", async () => {
    const term = createTerm(80, 4);
    const links = installLinkHighlights(term, () => "#112233");
    await write(term, `${"a".repeat(1200)} https://a.dev/x src/main.rs:10:5 file:///tmp/a.ts:2:3`);
    links.update();
    expect(live()).toEqual([{ line: 15, x: 1, width: 15, fg: "#112233" }]);
    const activated: TerminalLink[] = [];
    const found = xtermLinksAt(term, 16, (l) => activated.push(l))!;
    expect(found.map((l) => l.text)).toEqual(["https://a.dev/x", "src/main.rs:10:5", "file:///tmp/a.ts:2:3"]);
    found[1]!.activate(new MouseEvent("click"), found[1]!.text);
    found[2]!.activate(new MouseEvent("click"), found[2]!.text);
    expect(activated).toEqual([
      expect.objectContaining({ kind: "file", path: "src/main.rs", line: 10, col: 5 }),
      expect.objectContaining({ kind: "file", path: "/tmp/a.ts", line: 2, col: 3 }),
    ]);
  });

  it("reads the link colour from the theme's --link token, else the accent", () => {
    expect(buildLinkColor((n) => ({ "--link": "#71a1fe", "--accent": "#000000" })[n] ?? "")).toBe("#71a1fe");
    expect(buildLinkColor((n) => (n === "--accent" ? "rgb(1, 2, 3)" : ""))).toBe("#010203");
  });
});
