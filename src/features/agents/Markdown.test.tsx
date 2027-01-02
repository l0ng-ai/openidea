import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearMocks, mockIPC, mockWindows } from "@tauri-apps/api/mocks";
import { resetMermaidForTests } from "../viewers/markdown/mermaid";
import { hostedSvg } from "../viewers/markdown/diagramHost";
import { StrictMode } from "react";
import { registerAction } from "@/platform/actions";
import * as themeWatch from "@/platform/themeWatch";
import { useProject } from "@/platform/project";
import { useProjectRoots } from "@/platform/projectRoots";
import { emitLocalIdeEvent, type SymbolMatch } from "@/platform/ipc";
import { Markdown, markdownBlocks, markdownHtml } from "./Markdown";
import { useAgents } from "./store";
import { resetSymbolLinksForTests } from "./symbolLinks";

const { openFile, chooseDeclaration, openExternalUrl } = vi.hoisted(() => ({
  openFile: vi.fn().mockResolvedValue(undefined),
  chooseDeclaration: vi.fn().mockResolvedValue(undefined),
  openExternalUrl: vi.fn().mockResolvedValue(undefined),
}));
const copyText = vi.hoisted(() => vi.fn());
const readImage = vi.fn<(path: string) => Promise<string>>();
const PIXEL = "data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7";
vi.mock("@/workbench/contributions", () => ({
  editorService: () => ({ openFile, chooseDeclaration }),
}));
vi.mock("@/platform/openUrl", () => ({ openExternalUrl }));
vi.mock("@/ui", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/ui")>()),
  copyText,
}));

const mermaid = vi.hoisted(() => ({ initialize: vi.fn(), render: vi.fn() }));
vi.mock("mermaid", () => ({
  default: { initialize: mermaid.initialize, render: mermaid.render },
}));
// jsdom runs no module scripts in frames: Mermaid draws in this document.
vi.mock("@/features/viewers/markdown/mermaidRealm", () => ({
  loadMermaidRealm: async () => ({ mermaid: (await import("mermaid")).default, document }),
}));

const DIAGRAM = "flowchart TD\n    A-->B";
const FENCE = `\`\`\`mermaid\n${DIAGRAM}\n\`\`\`\n`;

beforeEach(() => {
  vi.clearAllMocks();
  readImage.mockReset().mockResolvedValue(PIXEL);
  copyText.mockReset().mockResolvedValue(undefined);
  resetMermaidForTests();
  mermaid.render.mockReset().mockImplementation(async (id: string, text: string) => {
    // Like mermaid: a measuring node under <body> while rendering.
    const tmp = document.createElement("div");
    tmp.id = `d${id}`;
    document.body.append(tmp);
    return {
      svg:
        `<svg id="${id}"><style>#${id} .flowchart-link{fill:none;}#${id} [id$="-arrow"] path{fill:#9fa2a8;}</style>` +
        `<defs><marker id="${id}-arrow" orient="auto"><path d="M0,0L8,4"/></marker></defs>` +
        `<path class="flowchart-link" d="M0,4" marker-end="url(#${id}-arrow)"/><text>${text.split("\n")[0]}</text></svg>`,
    };
  });
  mockIPC((cmd, args) => (cmd === "fs_read_image" ? readImage((args as { path: string }).path) : null));
});
afterEach(clearMocks);

it("keeps one copy control outside each code block when effects restart", () => {
  const { container } = render(
    <StrictMode>
      <Markdown
        text={"Before\n\n```text\nrust/\n└── src/main.rs\n```\n\n```ts\nconst a = 1;\n```\n\nAfter"}
        cwd="/repo"
      />
    </StrictMode>,
  );
  expect(screen.getAllByRole("button", { name: "Copy Code" })).toHaveLength(2);
  const blocks = [...container.querySelectorAll("pre")];
  expect(blocks.map((pre) => pre.textContent)).toEqual(["rust/\n└── src/main.rs", "const a = 1;"]);
  for (const pre of blocks) {
    expect(pre.querySelector("button")).toBeNull();
    expect(pre.parentElement!.querySelectorAll(":scope > button[data-copy]")).toHaveLength(1);
  }
});

it("confirms a code block copy, then goes back to Copy Code", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  try {
    render(<Markdown text={"```ts\nconst a = 1;\n```"} cwd="/repo" />);
    fireEvent.click(screen.getByRole("button", { name: "Copy Code" }));
    const copied = await screen.findByRole("button", { name: "Copied" });
    expect(copyText).toHaveBeenCalledWith("const a = 1;");
    expect(copied).toHaveAttribute("data-copied");
    await vi.advanceTimersByTimeAsync(2000);
    const again = screen.getByRole("button", { name: "Copy Code" });
    expect(again).toBe(copied);
    expect(again).not.toHaveAttribute("data-copied");
  } finally {
    vi.useRealTimers();
  }
});

it.each([
  "<style>body{outline:7px solid red}</style>",
  '<form action="https://example.com/x"><button>go</button></form>',
  '<div style="position:fixed">x</div>',
  '<link rel="stylesheet" href="https://example.com/x.css">',
  '<meta http-equiv="refresh" content="0;url=https://example.com">',
  '<base href="https://example.com/">',
  '<iframe src="https://example.com"></iframe>',
  '<button formaction="https://example.com/x">go</button>',
])("keeps raw markup from reaching the page: %s", (raw) => {
  const { container } = render(<Markdown text={`text\n\n${raw}`} cwd="/repo" />);
  expect(container.querySelector("style, form, link, meta, base, iframe, [style], [formaction]")).toBeNull();
  expect(container.textContent).not.toContain("outline");
});

it("ignores data attributes written in a reply, keeping its own", () => {
  const { container } = render(
    <Markdown
      text={'<button data-copy="evil">x</button>\n\n<code data-path="/etc/passwd">y</code>\n\n```ts\nconst a = 1;\n```'}
      cwd="/repo"
    />,
  );
  expect(container.querySelector("code[data-path]")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "x" }));
  fireEvent.click(container.querySelector("code")!);
  expect(openFile).not.toHaveBeenCalled();
  expect(
    [...container.querySelectorAll<HTMLElement>("button[data-copy]")].map((button) => button.dataset.copy),
  ).toEqual(["const a = 1;"]);
});

it.each([
  ["/Users/thomas/vmos-shots/tiktok-home.jpg", "/Users/thomas/vmos-shots/tiktok-home.jpg", undefined],
  ["images/home.jpg", "/repo/images/home.jpg", undefined],
  ["./sdks/claude-sdk/main.py#L92", "/repo/sdks/claude-sdk/main.py", { line: 91, col: 0 }],
  ["././.venv/./main.py:3:5", "/repo/.venv/main.py", { line: 2, col: 4 }],
  ["/tmp/截图%20one.jpg", "/tmp/截图 one.jpg", undefined],
  ["/repo/main.rs:12:5", "/repo/main.rs", { line: 11, col: 4 }],
  ["/repo/main.rs#L7", "/repo/main.rs", { line: 6, col: 0 }],
  ["/repo/main.rs#L7-L12", "/repo/main.rs", { line: 6, col: 0 }],
  ["src/main.rs:7-12", "/repo/src/main.rs", { line: 6, col: 0 }],
  ["E:/work/notes.md:773", "E:/work/notes.md", { line: 772, col: 0 }],
  ["E:/work/my%20notes.md#L7", "E:/work/my notes.md", { line: 6, col: 0 }],
  ["E:%5Cwork%5Cnotes.md:3:5", "E:/work/notes.md", { line: 2, col: 4 }],
  ["E%3A%2Fwork%2Fnotes.md", "E:/work/notes.md", undefined],
  ["E:/工作/笔记%20清单.md:3", "E:/工作/笔记 清单.md", { line: 2, col: 0 }],
  ["/E:/work/spec.md", "E:/work/spec.md", undefined],
  ["/E:/work/my%20notes.md#L7", "E:/work/my notes.md", { line: 6, col: 0 }],
  ["%2FE:%5Cwork%5Cnotes.md:3:5", "E:/work/notes.md", { line: 2, col: 4 }],
])("opens a Markdown file link: %s", (href, path, selection) => {
  render(<Markdown text={`[查看文件](${href})`} cwd="/repo" />);
  fireEvent.click(screen.getByRole("link", { name: "查看文件" }));
  expect(openFile).toHaveBeenCalledWith(path, { focus: true, selection });
  expect(openExternalUrl).not.toHaveBeenCalled();
});

it("gives each text block the direction of its first letter outside code, keeping code blocks left to right", () => {
  const { container } = render(
    <Markdown
      text={[
        "سلام، این یک پیام است.",
        "",
        "- `run()` مورد اول",
        "- second",
        "",
        "> نقل قول",
        "",
        "```ts",
        "const a = 1;",
        "```",
        "",
        "English paragraph.",
      ].join("\n")}
      cwd="/repo"
    />,
  );
  const dir = (selector: string) => [...container.querySelectorAll(selector)].map((el) => el.getAttribute("dir"));
  expect(dir("p")).toEqual(["rtl", "rtl", "ltr"]);
  expect(dir("ul")).toEqual(["rtl"]);
  expect(dir("li")).toEqual(["rtl", "ltr"]);
  expect(dir("blockquote")).toEqual(["rtl"]);
  expect(dir("li > code")).toEqual(["auto"]);
  expect(dir("pre")).toEqual(["ltr"]);
});

it("keeps web links external", () => {
  render(<Markdown text="[Website](https://example.com/image.jpg)" cwd="/repo" />);
  fireEvent.click(screen.getByRole("link"));
  expect(openExternalUrl).toHaveBeenCalledWith("https://example.com/image.jpg", { allowHandlers: true });
  expect(openFile).not.toHaveBeenCalled();
});

it("turns inline-code http(s) URLs into external links and leaves commands, templates, and code blocks plain", () => {
  const { container } = render(
    <Markdown
      text={[
        "**Dashboard (`https://status.example.org` / staging `http://localhost:5173/docs?tab=api#links`)**",
        "",
        "Plain: `curl https://status.example.org`, `https://<host>/api/{id}`, `https://example.org/...`, `file:///etc/passwd`, `javascript:alert(1)`.",
        "",
        "[`https://linked.example.org`](https://other.example.org)",
        "",
        "```text",
        "https://fenced.example.org",
        "```",
      ].join("\n")}
      cwd="/repo"
    />,
  );
  const links = screen.getAllByRole("link");
  expect(links.map((link) => link.getAttribute("href"))).toEqual([
    "https://status.example.org",
    "http://localhost:5173/docs?tab=api#links",
    "https://other.example.org",
  ]);
  expect(links[0]).toHaveAttribute("title", "https://status.example.org");
  expect(links[0]!.querySelector("code")?.textContent).toBe("https://status.example.org");
  expect(links[2]!.querySelector("a")).toBeNull();
  expect(container.querySelector("pre a")).toBeNull();

  fireEvent.click(links[0]!);
  expect(openExternalUrl).toHaveBeenCalledExactlyOnceWith("https://status.example.org", { allowHandlers: true });
  expect(openFile).not.toHaveBeenCalled();

  const innerNode = links[1]!.querySelector("code")!.firstChild!;
  const outerNode = container.querySelectorAll("p")[1]!.firstChild!;
  const selectNode = (node: Node) => {
    const range = document.createRange();
    range.selectNodeContents(node);
    const sel = window.getSelection()!;
    sel.removeAllRanges();
    sel.addRange(range);
  };
  try {
    selectNode(innerNode);
    fireEvent.click(links[1]!, { detail: 1 });
    expect(openExternalUrl).toHaveBeenCalledTimes(1);
    fireEvent.click(links[1]!, { detail: 0 });
    expect(openExternalUrl).toHaveBeenCalledTimes(2);
    expect(openExternalUrl).toHaveBeenLastCalledWith("http://localhost:5173/docs?tab=api#links", {
      allowHandlers: true,
    });

    selectNode(outerNode);
    fireEvent.click(links[1]!, { detail: 1 });
    expect(openExternalUrl).toHaveBeenCalledTimes(3);
    expect(openExternalUrl).toHaveBeenLastCalledWith("http://localhost:5173/docs?tab=api#links", {
      allowHandlers: true,
    });
  } finally {
    window.getSelection()?.removeAllRanges();
  }
});

it.each([
  ["/E:/work/my%20notes.md#L7", "E:/work/my notes.md:7"],
  ["/E:/work/spec.md:3:5", "E:/work/spec.md:3:5"],
  ["docs/spec.md", "C:/repo/docs/spec.md"],
  ["https://example.com/docs?q=1#section", "https://example.com/docs?q=1#section"],
])("shows the full link target on hover: %s", (href, target) => {
  render(<Markdown text={`[Details](${href})`} cwd="C:/repo" />);
  expect(screen.getByRole("link", { name: "Details" })).toHaveAttribute("title", target);
});

it("keeps an explicit Markdown link title beside its target", () => {
  render(<Markdown text={'[Details](docs/spec.md "Specification")'} cwd="C:/repo" />);
  expect(screen.getByRole("link")).toHaveAttribute("title", "Specification\nC:/repo/docs/spec.md");
});

it.each([
  ["file:///Users/alice/src/App.java#L10-L20", "/Users/alice/src/App.java", { line: 9, col: 0 }],
  ["file://localhost/Users/alice/my%20file.java:3:5", "/Users/alice/my file.java", { line: 2, col: 4 }],
  ["file:///E:/work/notes.md", "E:/work/notes.md", undefined],
])("opens local file:// links in the editor: %s", (href, path, selection) => {
  const { container } = render(<Markdown text={`[App.java](${href})`} cwd="/repo" />);
  fireEvent.click(container.querySelector("a")!);
  expect(openFile).toHaveBeenCalledWith(path, selection ? { selection, focus: true } : { focus: true });
  expect(openExternalUrl).not.toHaveBeenCalled();
});

it.each([
  "#section",
  "//example.com/image.jpg",
  "/.//example.com/share/image.jpg",
  "javascript:alert(1)",
  "/tmp/%ZZ.jpg",
  "E:relative.md",
  "file://evil/share/notes.md",
  "file:////evil/share/notes.md",
  "%5C%5Cevil%5Cshare%5Cx.md",
])("does not open unsupported links as files: %s", (href) => {
  const { container } = render(<Markdown text={`[Link](${href})`} cwd="/repo" />);
  fireEvent.click(container.querySelector("a")!);
  expect(openFile).not.toHaveBeenCalled();
  expect(openExternalUrl).not.toHaveBeenCalled();
});

it("does not preserve drive-letter or file:// URLs on elements other than file links", () => {
  const { container } = render(
    <Markdown
      text={
        '<video src="E:/work/movie.mp4"></video><video src="file:///Users/alice/movie.mp4"></video><a href="javascript:alert(1)">Bad link</a>'
      }
      cwd="C:/repo"
    />,
  );
  for (const video of container.querySelectorAll("video")) expect(video).not.toHaveAttribute("src");
  expect(container.querySelector("a")).not.toHaveAttribute("href");
});

it.each([
  ["/Users/thomas/vmos-shots/tiktok-home.jpg", "/repo", "/Users/thomas/vmos-shots/tiktok-home.jpg"],
  ["images/home.jpg", "/repo", "/repo/images/home.jpg"],
  ["/tmp/截图%20one.jpg", "/repo", "/tmp/截图 one.jpg"],
  ["file:///tmp/auth%20code.png", "/repo", "/tmp/auth code.png"],
  ["C:/shots/code.png", "C:/repo", "C:/shots/code.png"],
  ["file:///C:/shots/code.png", "C:/repo", "C:/shots/code.png"],
])("loads a reply image from the project host: %s", async (src, cwd, path) => {
  render(<Markdown text={`![QR code](${src})`} cwd={cwd} />);
  await waitFor(() => expect(readImage).toHaveBeenCalledWith(path));
  await waitFor(() => expect(screen.getByRole("img", { name: "QR code" })).toHaveAttribute("src", PIXEL));
});

it("loads raw HTML images without allowing alternate sources or forged paths", async () => {
  const { container } = render(
    <Markdown
      text={
        '<picture><source srcset="/wrong.png"><img alt="QR" src="/tmp/code.png" srcset="/wrong.png 2x" data-image-src="/forged.png" onerror="alert(1)"></picture>'
      }
      cwd="/repo"
    />,
  );
  await waitFor(() => expect(screen.getByRole("img")).toHaveAttribute("src", PIXEL));
  expect(readImage).toHaveBeenCalledExactlyOnceWith("/tmp/code.png");
  expect(container.querySelector("source, [srcset], [onerror]")).toBeNull();
});

it("keeps an inline image: a data URL loads without a request", () => {
  render(<Markdown text={`![QR](${PIXEL})`} cwd="/repo" />);
  expect(screen.getByRole("img")).toHaveAttribute("src", PIXEL);
  expect(screen.getByRole("img")).toHaveAttribute("referrerpolicy", "no-referrer");
  expect(readImage).not.toHaveBeenCalled();
});

it.each(["https://example.com/code.png", "http://localhost:9000/code.png"])(
  "loads a web image in a reply only on a click: %s",
  (src) => {
    const { container } = render(<Markdown text={`![QR](${src})`} cwd="/repo" />);
    const img = container.querySelector("img")!;
    // Not fetched on render: a button stands in, the image is hidden with no src.
    expect(img).not.toHaveAttribute("src");
    expect(readImage).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: `Load image from ${new URL(src).host}` }));
    expect(img).toHaveAttribute("src", src);
    expect(img).toHaveAttribute("referrerpolicy", "no-referrer");
  },
);

it("reuses image reads while a reply streams, but reads again for another message", async () => {
  const { rerender, unmount } = render(<Markdown text="![QR](/tmp/stream.png)" cwd="/repo" />);
  await waitFor(() => expect(screen.getByRole("img")).toHaveAttribute("src", PIXEL));
  rerender(<Markdown text="![QR](/tmp/stream.png)\n\nScan to authorize." cwd="/repo" />);
  await waitFor(() => expect(screen.getByRole("img")).toHaveAttribute("src", PIXEL));
  expect(readImage).toHaveBeenCalledTimes(1);
  unmount();
  render(<Markdown text="![QR](/tmp/stream.png)" cwd="/repo" />);
  await waitFor(() => expect(readImage).toHaveBeenCalledTimes(2));
});

it("reports read failure and retries on the next render", async () => {
  readImage.mockRejectedValueOnce({
    kind: "io",
    message: "missing",
    data: null,
  });
  const { rerender } = render(<Markdown text="![QR](/tmp/missing.png)" cwd="/repo" />);
  await waitFor(() => expect(screen.getByRole("img")).toHaveAttribute("alt", "Unable to load image: /tmp/missing.png"));
  expect(screen.getByRole("img")).not.toHaveAttribute("src");
  rerender(<Markdown text="![QR](/tmp/missing.png)\n\nNow saved." cwd="/repo" />);
  await waitFor(() => expect(screen.getByRole("img")).toHaveAttribute("src", PIXEL));
});

it("does not update detached images after a streamed reply replaces them", async () => {
  let resolve!: (data: string) => void;
  readImage.mockReturnValueOnce(
    new Promise((done) => {
      resolve = done;
    }),
  );
  const { rerender } = render(<Markdown text="![QR](/tmp/pending.png)" cwd="/repo" />);
  const oldImage = screen.getByRole("img");
  rerender(<Markdown text="Image removed." cwd="/repo" />);
  await act(async () => resolve(PIXEL));
  expect(oldImage).not.toHaveAttribute("src");
});

it.each(["javascript:alert(1)", "data:text/html,test", "/tmp/%ZZ.png", "/tmp/code%00.png"])(
  "does not load unsafe or malformed image sources: %s",
  (src) => {
    render(<Markdown text={`<img alt="QR" src="${src}">`} cwd="/repo" />);
    expect(screen.getByRole("img")).not.toHaveAttribute("src");
    expect(readImage).not.toHaveBeenCalled();
  },
);

it("reports network or decode failures without leaving a broken source", () => {
  const { container } = render(<Markdown text="![QR](https://example.com/gone.png)" cwd="/repo" />);
  fireEvent.click(screen.getByRole("button", { name: "Load image from example.com" }));
  const img = container.querySelector("img")!;
  fireEvent.error(img);
  expect(img).not.toHaveAttribute("src");
  expect(img).toHaveAttribute("alt", "Unable to load image: https://example.com/gone.png");
});

it("drops a reply attribute that names another host, so nothing fetches on render", () => {
  const { container } = render(
    <Markdown
      text={'<video poster="https://example.com/p.jpg"></video><p background="//evil.test/x">x</p>'}
      cwd="/repo"
    />,
  );
  expect(container.querySelector("[poster]")).toBeNull();
  expect(container.querySelector("[background]")).toBeNull();
});

describe("mermaid diagrams in a reply", () => {
  it("only starts watching the theme when the reply streams a diagram", async () => {
    const subscribe = vi.spyOn(themeWatch, "subscribeTheme");
    const snapshot = vi.spyOn(themeWatch, "themeKey");
    try {
      const { rerender } = render(<Markdown text="Result" cwd="/repo" />);
      expect(subscribe).not.toHaveBeenCalled();
      expect(snapshot).not.toHaveBeenCalled();
      rerender(<Markdown text={`Result\n\n${FENCE}`} cwd="/repo" />);
      expect(subscribe).toHaveBeenCalled();
      await waitFor(() => expect(mermaid.render).toHaveBeenCalled());
    } finally {
      subscribe.mockRestore();
      snapshot.mockRestore();
    }
  });

  it.each(["````", "~~~~"])("waits for a matching %s fence even when the partial diagram is valid", async (fence) => {
    const start = `> ${fence}mermaid\n> ${DIAGRAM.replaceAll("\n", "\n> ")}`;
    const reply = (text: string) => <Markdown text={text} streaming cwd="/repo" />;
    const { container, rerender } = render(reply(start));
    for (const tail of ["", "[", "[label]", `[label]\n> ${fence.slice(1)}`]) {
      rerender(reply(start + tail));
      expect(container.querySelector("[data-mermaid]")).toBeNull();
    }
    await act(async () => {});
    expect(mermaid.render).not.toHaveBeenCalled();
    const closed = `${start}[label]\n> ${fence}${fence[0]}`;
    rerender(reply(closed));
    await waitFor(() => expect(hostedSvg(container)).not.toBeNull());
    rerender(reply(closed + "\n\nMore text"));
    await act(async () => {});
    expect(mermaid.render).toHaveBeenCalledTimes(1);
  });

  it("keeps interrupted source copyable and reports a syntax error only for a closed diagram", async () => {
    mermaid.render.mockRejectedValue(new Error("Invalid diagram"));
    const partial = "```mermaid\nflowchart LR\nA --> B[";
    const { rerender } = render(<Markdown text={partial} streaming cwd="/repo" />);
    rerender(<Markdown text={partial} cwd="/repo" />);
    fireEvent.click(screen.getByRole("button", { name: "Copy Code" }));
    expect(copyText).toHaveBeenCalledWith("flowchart LR\nA --> B[");
    await act(async () => {});
    expect(mermaid.render).not.toHaveBeenCalled();
    rerender(<Markdown text={partial + "\n```"} streaming cwd="/repo" />);
    expect(await screen.findByRole("alert")).toHaveTextContent("Invalid diagram");
  });

  it("renders the fence as a placeholder holding the source, then draws the diagram", async () => {
    const { container } = render(
      <Markdown text={`Before\n\n${FENCE}\n\n\`\`\`ts\nconst a = 1;\n\`\`\``} cwd="/repo" />,
    );
    const block = container.querySelector<HTMLElement>("[data-mermaid]")!;
    expect(block.querySelector("code.language-mermaid")!.textContent).toBe(DIAGRAM);
    expect(container.querySelector("code.language-ts")).not.toBeNull();
    await waitFor(() => expect(block).toHaveAttribute("data-mermaid-state", "ok"));
    expect(hostedSvg(block)).not.toBeNull();
    // Temporary nodes mermaid leaves under <body> are removed.
    expect(document.body.querySelector(":scope > [id^='d']")).toBeNull();
  });

  it("draws two equal diagrams with unique SVG ids, so markers of a hidden copy stay live", async () => {
    const one = render(<Markdown text={FENCE} cwd="/repo" />);
    await waitFor(() => expect(one.container.querySelector("[data-mermaid-state='ok']")).not.toBeNull());
    // The second copy (the first now hidden, like a collapsed subagent reply) comes
    // from the cache — and still gets ids of its own.
    const two = render(<Markdown text={FENCE} cwd="/repo" />);
    await waitFor(() => expect(two.container.querySelector("[data-mermaid-state='ok']")).not.toBeNull());
    expect(mermaid.render).toHaveBeenCalledTimes(1);
    const idsOf = (root: HTMLElement) => {
      const svg = hostedSvg(root)!;
      return [svg, ...svg.querySelectorAll("[id]")].map((el) => el.getAttribute("id"));
    };
    const idsOne = idsOf(one.container);
    const idsTwo = idsOf(two.container);
    expect(idsOne).toHaveLength(2);
    expect(idsTwo).toHaveLength(2);
    expect(idsOne.filter((id) => idsTwo.includes(id))).toEqual([]);
    // Every marker reference and scoped `<style>` selector resolves inside its own copy.
    for (const root of [one.container, two.container]) {
      const svg = hostedSvg(root)!;
      const ref = svg.querySelector("[marker-end]")!.getAttribute("marker-end")!;
      expect(new Set(idsOf(root)).has(/url\(#(.+)\)/.exec(ref)![1]!)).toBe(true);
      expect(svg.querySelector("style")!.textContent).toContain(
        `#${svg.getAttribute("id")} .flowchart-link{fill:none;}`,
      );
      expect(svg.querySelector("defs [id$='-arrow'] path")).not.toBeNull();
    }
  });

  it("keeps the source copyable on the block once the diagram is drawn", async () => {
    const { container } = render(<Markdown text={FENCE} cwd="/repo" />);
    const block = container.querySelector<HTMLElement>("[data-mermaid]")!;
    await waitFor(() => expect(block).toHaveAttribute("data-mermaid-state", "ok"));
    // The drawn diagram hides the code block (and with it the usual per-pre Copy button):
    // the block keeps its own, outside what gets hidden.
    const copy = block.querySelector<HTMLElement>(":scope > button[data-copy]")!;
    expect(copy.dataset.copy).toBe(DIAGRAM);
    expect(block.querySelector("pre button[data-copy]")).toBeNull();
    fireEvent.click(copy);
    expect(copyText).toHaveBeenCalledWith(DIAGRAM);
  });

  it("tells the conversation to follow when a diagram draws after the message rendered", async () => {
    const onDiagramDrawn = vi.fn();
    const { rerender } = render(<Markdown text={FENCE} cwd="/repo" onDiagramDrawn={onDiagramDrawn} />);
    expect(onDiagramDrawn).not.toHaveBeenCalled(); // the draw hasn't finished yet
    await waitFor(() => expect(onDiagramDrawn).toHaveBeenCalledTimes(1));
    // The next streamed chunk hits the cache: drawn in place before paint, so the
    // conversation follows it on its own render pass without another callback.
    rerender(<Markdown text={`${FENCE}\n\nDone.`} cwd="/repo" onDiagramDrawn={onDiagramDrawn} />);
    await act(async () => {});
    expect(onDiagramDrawn).toHaveBeenCalledTimes(1);
  });
});

describe("streamed replies", () => {
  it("cuts a reply into blocks that join back into it", () => {
    const text = "# Plan\n\nFirst *one*.\n\n- a\n- b\n\n```ts\nconst a = 1;\n```\n\nTail";
    const blocks = markdownBlocks(text);
    expect(blocks.join("")).toBe(text);
    expect(blocks).toHaveLength(5);
    expect(blocks.map((b) => markdownHtml(b)).join("")).toBe(markdownHtml(text));
    expect(markdownBlocks("See [docs][d].\n\n[d]: https://example.com")).toHaveLength(1);
  });

  it("renders an HTML block that wraps Markdown whole", () => {
    const text = "<details>\n<summary>Log</summary>\n\ntext\n\n</details>";
    expect(markdownBlocks(text)).toEqual([text]);
    const { container } = render(<Markdown text={text} cwd="/repo" />);
    expect(container.querySelector("details p")?.textContent).toBe("text");
  });

  it("renders LaTeX math across streamed blocks", () => {
    const text = "Inline $a + b$.\n\n$$\n\\frac{1}{2}\n$$\n\nTail";
    const blocks = markdownBlocks(text);
    expect(blocks).toHaveLength(3);
    expect(blocks.join("")).toBe(text);
    const { container } = render(<Markdown text={text} cwd="/repo" />);
    expect(container.querySelectorAll(".katex")).toHaveLength(2);
    expect(container.querySelector(".katex-display")).not.toBeNull();
    expect(screen.queryByRole("button", { name: "Copy Code" })).toBeNull();
  });

  it("cuts only what streamed on after the blocks that ended", () => {
    const before = markdownBlocks("One.\n\nTwo.\n\nThr");
    const after = markdownBlocks("One.\n\nTwo.\n\nThree.\n\n- a", before);
    expect(after).toEqual(["One.\n\n", "Two.\n\n", "Three.\n\n", "- a"]);
    expect(after[0]).toBe(before[0]);
    expect(markdownBlocks("Other.\n\nTwo.\n\nThree.", before)).toEqual(["Other.\n\n", "Two.\n\n", "Three."]);
  });

  it("keeps the blocks a chunk didn't change", () => {
    const head = "Intro paragraph.\n\n```ts\nconst a = 1;\n```\n\n";
    const { container, rerender } = render(<Markdown text={`${head}Half a sen`} cwd="/repo" />);
    const intro = container.querySelector("p")!;
    const code = container.querySelector("pre")!;
    rerender(<Markdown text={`${head}Half a sentence, then more.`} cwd="/repo" />);
    expect(container.querySelector("p")).toBe(intro);
    expect(container.querySelector("pre")).toBe(code);
    expect(container.querySelectorAll("p")[1]!.textContent).toBe("Half a sentence, then more.");
    expect(screen.getAllByRole("button", { name: "Copy Code" })).toHaveLength(1);
    rerender(<Markdown text="Something else" cwd="/repo" />);
    expect(container.textContent?.trim()).toBe("Something else");
  });
});

describe("symbol links", () => {
  const symbol = (name: string, path: string, line: number): SymbolMatch => ({
    name,
    kind: "class",
    container: null,
    path,
    relPath: path.slice("/repo/".length),
    range: { start: { line, col: 6 }, end: { line, col: 6 + name.length } },
    definition: true,
    score: 0,
    indices: [],
  });
  const index = [
    symbol("FooView", "/repo/src/view.ts", 4),
    symbol("BarView", "/repo/src/bar.ts", 1),
    symbol("BarView", "/repo/web/bar.ts", 9),
    symbol("StreamView", "/repo/src/stream.ts", 2),
    symbol("SinkView", "/repo/src/sink.ts", 1),
    symbol("SinkView", "/repo/web/sink.ts", 7),
  ];
  let lookups: string[][];

  beforeEach(() => {
    lookups = [];
    useProject.setState({ project: { root: "/repo" } as never });
    mockIPC((cmd, args) => {
      if (cmd === "fs_probe") throw new Error("missing");
      if (cmd !== "find_symbols_named") return null;
      const { names } = args as { names: string[] };
      lookups.push(names);
      return index.filter((symbol) => names.includes(symbol.name));
    });
  });
  afterEach(() => {
    useProject.setState({ project: null });
    useProjectRoots.setState({ root: null, detected: [], attached: [] });
    useAgents.setState({ entries: new Map() });
    resetSymbolLinksForTests();
  });

  const code = (container: HTMLElement, text: string) =>
    [...container.querySelectorAll<HTMLElement>("code")].find((span) => span.textContent === text)!;

  it("opens the one definition a name has, and leaves other code plain", async () => {
    const { container } = render(<Markdown text={"`FooView` runs `cargo test`, see `Missing`."} cwd="/repo/one" />);
    await waitFor(() => expect(code(container, "FooView").dataset.path).toBe("/repo/src/view.ts"));
    expect(code(container, "cargo test").dataset.path).toBeUndefined();
    expect(code(container, "Missing").dataset.path).toBeUndefined();
    expect(lookups).toEqual([["FooView", "Missing"]]);
    fireEvent.click(code(container, "FooView"));
    await waitFor(() =>
      expect(openFile).toHaveBeenCalledWith("/repo/src/view.ts", { focus: true, selection: { line: 4, col: 6 } }),
    );
  });

  it("follows a definition that moved after the reply was linked, and links names written since", async () => {
    const func = (name: string, line: number): SymbolMatch => ({
      ...symbol(name, "/repo/src/state.gd", line),
      kind: "function",
    });
    let known = [func("on_exit", 137)];
    // Index events reach a window only.
    mockWindows("main");
    mockIPC((cmd, args) => {
      if (cmd === "fs_probe") throw new Error("missing");
      if (cmd !== "find_symbols_named") return null;
      const { names } = args as { names: string[] };
      return known.filter((found) => names.includes(found.name));
    });
    const reply = "`on_exit()` calls `move_to()`.";
    const first = render(<Markdown text={reply} cwd="/repo" />);
    await waitFor(() => expect(code(first.container, "on_exit()").dataset.line).toBe("137"));
    expect(code(first.container, "move_to()").dataset.path).toBeUndefined();

    known = [func("on_exit", 260), func("move_to", 67)];
    act(() => emitLocalIdeEvent({ type: "indexState", scan: null, indexing: false, files: 1, symbols: 2 }));
    fireEvent.click(code(first.container, "on_exit()"));
    await waitFor(() =>
      expect(openFile).toHaveBeenCalledWith("/repo/src/state.gd", { focus: true, selection: { line: 260, col: 6 } }),
    );
    expect(code(first.container, "on_exit()").dataset.refLines).toBe("261");

    const later = render(<Markdown text={reply} cwd="/repo" />);
    await waitFor(() => expect(code(later.container, "move_to()").dataset.line).toBe("67"));
    expect(code(later.container, "on_exit()").dataset.line).toBe("260");

    // Gone from the index: the link still opens where the name was last seen.
    known = [];
    act(() => emitLocalIdeEvent({ type: "indexState", scan: null, indexing: false, files: 1, symbols: 0 }));
    openFile.mockClear();
    fireEvent.click(code(later.container, "on_exit()"));
    await waitFor(() => expect(openFile).toHaveBeenCalledTimes(1));
    expect(openFile.mock.lastCall![1]).toMatchObject({ selection: { line: 260 } });
  });

  it("looks a streamed reply's names up once, after its text settles", async () => {
    const reply = "First `StreamView`.\n\nThen `SinkView` in `web/sink.ts` and `StreamView` again.";
    const { container, rerender } = render(<Markdown text={reply.slice(0, 10)} cwd="/repo/two" />);
    for (let end = 12; end <= reply.length; end += 6) rerender(<Markdown text={reply.slice(0, end)} cwd="/repo/two" />);
    rerender(<Markdown text={reply} cwd="/repo/two" />);
    await waitFor(() => expect(code(container, "SinkView").dataset.path).toBe("/repo/web/sink.ts"));
    expect(lookups).toEqual([["StreamView", "SinkView"]]);
    rerender(<Markdown text={`${reply}\n\nDone with \`StreamView\`.`} cwd="/repo/two" />);
    await new Promise((resolve) => setTimeout(resolve, 600));
    expect(lookups).toHaveLength(1);
  });

  it("shows Go to Declaration's chooser when several files define the name", async () => {
    const { container } = render(<Markdown text={"Both define `BarView`."} cwd="/repo" />);
    await waitFor(() => expect(code(container, "BarView").className).not.toBe(""));
    expect(code(container, "BarView").dataset.path).toBeUndefined();
    fireEvent.click(code(container, "BarView"));
    await waitFor(() => expect(chooseDeclaration).toHaveBeenCalled());
    expect(openFile).not.toHaveBeenCalled();
    expect(chooseDeclaration).toHaveBeenCalledWith(
      [expect.objectContaining({ path: "/repo/src/bar.ts" }), expect.objectContaining({ path: "/repo/web/bar.ts" })],
      "BarView",
      expect.objectContaining({ x: expect.any(Number), y: expect.any(Number) }),
    );
  });

  it("keeps a file a span names over a symbol of the same name", async () => {
    mockIPC((cmd, args) => {
      if (cmd === "fs_probe") return null;
      if (cmd === "find_symbols_named") lookups.push((args as { names: string[] }).names);
      return null;
    });
    const { container } = render(<Markdown text={"Open `Config.load`."} cwd="/repo/three" />);
    await waitFor(() => expect(code(container, "Config.load").dataset.path).toBe("/repo/three/Config.load"));
  });

  it("shares one IntersectionObserver across Markdown blocks and observes containers instead of inline code spans", async () => {
    const instances: Array<{
      callback: IntersectionObserverCallback;
      observed: Element[];
      unobserved: Element[];
      disconnected: boolean;
    }> = [];
    class FakeIntersectionObserver {
      private record;
      constructor(callback: IntersectionObserverCallback) {
        this.record = { callback, observed: [] as Element[], unobserved: [] as Element[], disconnected: false };
        instances.push(this.record);
      }
      observe(target: Element) {
        this.record.observed.push(target);
      }
      unobserve(target: Element) {
        this.record.unobserved.push(target);
      }
      disconnect() {
        this.record.disconnected = true;
      }
    }
    vi.stubGlobal("IntersectionObserver", FakeIntersectionObserver);
    try {
      const { container, unmount } = render(
        <>
          <Markdown text={"Check `FooView`, `BarView`, and `StreamView`."} cwd="/repo" />
          <Markdown text={"Then inspect `SinkView` and `FooView`."} cwd="/repo" />
        </>,
      );
      await waitFor(() => expect(instances).toHaveLength(1));
      await waitFor(() => expect(instances[0]!.observed).toHaveLength(2));
      // Only the two Markdown block containers are observed, not the five inline <code> spans.
      expect(instances[0]!.observed.every((el) => el.tagName === "DIV")).toBe(true);
      expect(lookups).toHaveLength(0);

      // Reveal the first block: its symbols resolve in one lookup and the block is unobserved.
      const firstBlock = instances[0]!.observed[0]!;
      act(() => {
        instances[0]!.callback(
          [{ target: firstBlock, isIntersecting: true } as IntersectionObserverEntry],
          {} as IntersectionObserver,
        );
      });
      await waitFor(() => expect(code(container, "FooView").dataset.path).toBe("/repo/src/view.ts"));
      expect(instances[0]!.unobserved).toContain(firstBlock);
      expect(instances[0]!.disconnected).toBe(false);

      // Reveal the second block: observer disconnects once no blocks remain.
      const secondBlock = instances[0]!.observed[1]!;
      act(() => {
        instances[0]!.callback(
          [{ target: secondBlock, isIntersecting: true } as IntersectionObserverEntry],
          {} as IntersectionObserver,
        );
      });
      await waitFor(() => expect(instances[0]!.disconnected).toBe(true));
      unmount();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("narrows symbol links to the session worktree folder instead of listing sibling worktrees", async () => {
    const worktreeSymbols: SymbolMatch[] = [
      {
        name: "sync_plugin_packages",
        kind: "function",
        container: null,
        path: "/all/.dogfood-worktree/src-tauri/src/remote_dev.rs",
        relPath: ".dogfood-worktree/src-tauri/src/remote_dev.rs",
        range: { start: { line: 1242, col: 0 }, end: { line: 1242, col: 20 } },
        definition: true,
        score: 0,
        indices: [],
      },
      {
        name: "sync_plugin_packages",
        kind: "function",
        container: null,
        path: "/all/openidea-iroh-p2p/src-tauri/src/remote_dev.rs",
        relPath: "openidea-iroh-p2p/src-tauri/src/remote_dev.rs",
        range: { start: { line: 1242, col: 0 }, end: { line: 1242, col: 20 } },
        definition: true,
        score: 0,
        indices: [],
      },
      {
        name: "sync_plugin_packages",
        kind: "function",
        container: null,
        path: "/all/openidea/src-tauri/src/remote_dev.rs",
        relPath: "openidea/src-tauri/src/remote_dev.rs",
        range: { start: { line: 973, col: 0 }, end: { line: 973, col: 20 } },
        definition: true,
        score: 0,
        indices: [],
      },
    ];
    const askedWithin: string[] = [];
    useProject.setState({ project: { root: "/all" } as never });
    mockIPC((cmd, args) => {
      if (cmd === "fs_probe") throw new Error("missing");
      if (cmd !== "find_symbols_named") return null;
      const { names, within } = args as { names: string[]; within: string };
      askedWithin.push(within);
      return worktreeSymbols.filter(
        (item) => names.includes(item.name) && (item.path === within || item.path.startsWith(`${within}/`)),
      );
    });
    const { container } = render(
      <Markdown
        text={"Run `sync_plugin_packages` on a separate stream."}
        cwd="/all/openidea-iroh-p2p"
        projectRoot="/all"
        isolation="local"
      />,
    );
    await waitFor(() =>
      expect(code(container, "sync_plugin_packages").dataset.path).toBe(
        "/all/openidea-iroh-p2p/src-tauri/src/remote_dev.rs",
      ),
    );
    expect(askedWithin).toEqual(["/all/openidea-iroh-p2p"]);
    fireEvent.click(code(container, "sync_plugin_packages"));
    await waitFor(() =>
      expect(openFile).toHaveBeenCalledWith("/all/openidea-iroh-p2p/src-tauri/src/remote_dev.rs", {
        focus: true,
        selection: { line: 1242, col: 0 },
      }),
    );
    expect(chooseDeclaration).not.toHaveBeenCalled();
  });

  it("remaps worktree tasks inside projectRoot and in multi-project workspaces to task.cwd", async () => {
    const memberSymbols: SymbolMatch[] = [
      {
        name: "sync_member_state",
        kind: "function",
        container: null,
        path: "/ws/api/src/remote_dev.rs",
        relPath: "api/src/remote_dev.rs",
        range: { start: { line: 41, col: 0 }, end: { line: 41, col: 17 } },
        definition: true,
        score: 0,
        indices: [],
      },
      {
        name: "sync_member_state",
        kind: "function",
        container: null,
        path: "/ws/web/src/remote_dev.rs",
        relPath: "web/src/remote_dev.rs",
        range: { start: { line: 10, col: 0 }, end: { line: 10, col: 17 } },
        definition: true,
        score: 0,
        indices: [],
      },
    ];
    const askedWithin: string[] = [];
    useProject.setState({
      project: { root: "/ws", workspace: { projects: ["/ws/api", "/ws/web"] } } as never,
    });
    mockIPC((cmd, args) => {
      if (cmd === "fs_probe") throw new Error("missing");
      if (cmd !== "find_symbols_named") return null;
      const { names, within } = args as { names: string[]; within: string };
      askedWithin.push(within);
      return memberSymbols.filter(
        (item) => names.includes(item.name) && (item.path === within || item.path.startsWith(`${within}/`)),
      );
    });

    const first = render(
      <Markdown
        text={"Call `sync_member_state`."}
        cwd="/ws/api/.worktrees/fix"
        projectRoot="/ws/api"
        isolation="worktree"
      />,
    );
    await waitFor(() =>
      expect(code(first.container, "sync_member_state").dataset.path).toBe("/ws/api/.worktrees/fix/src/remote_dev.rs"),
    );

    const second = render(
      <Markdown
        text={"Call `sync_member_state`."}
        cwd="/ws/api.worktrees/fix"
        projectRoot="/ws/api"
        isolation="worktree"
      />,
    );
    await waitFor(() =>
      expect(code(second.container, "sync_member_state").dataset.path).toBe("/ws/api.worktrees/fix/src/remote_dev.rs"),
    );
    expect(askedWithin).toEqual(["/ws/api"]);
  });

  it("resolves imported local sessions inside excluded .worktrees folders to the worktree copy", async () => {
    const repoSymbols: SymbolMatch[] = [
      {
        name: "imported_symbol_fn",
        kind: "function",
        container: null,
        path: "/repo/src/lib.rs",
        relPath: "src/lib.rs",
        range: { start: { line: 8, col: 0 }, end: { line: 8, col: 18 } },
        definition: true,
        score: 0,
        indices: [],
      },
    ];
    const askedWithin: string[] = [];
    useProject.setState({ project: { root: "/repo" } as never });
    mockIPC((cmd, args) => {
      if (cmd === "fs_probe") throw new Error("missing");
      if (cmd !== "find_symbols_named") return null;
      const { names, within } = args as { names: string[]; within: string };
      askedWithin.push(within);
      return repoSymbols.filter(
        (item) => names.includes(item.name) && (item.path === within || item.path.startsWith(`${within}/`)),
      );
    });
    const { container } = render(
      <Markdown
        text={"Inspect `imported_symbol_fn`."}
        cwd="/repo/.worktrees/imported-fix"
        projectRoot="/repo"
        isolation="local"
      />,
    );
    await waitFor(() =>
      expect(code(container, "imported_symbol_fn").dataset.path).toBe("/repo/.worktrees/imported-fix/src/lib.rs"),
    );
    expect(askedWithin).toEqual(["/repo"]);
  });

  it("retries symbol resolution when detected project roots finish loading after initial render", async () => {
    const repoSymbols: SymbolMatch[] = [
      {
        name: "deferred_root_fn",
        kind: "function",
        container: null,
        path: "/repo/src/lib.rs",
        relPath: "src/lib.rs",
        range: { start: { line: 12, col: 0 }, end: { line: 12, col: 16 } },
        definition: true,
        score: 0,
        indices: [],
      },
    ];
    const askedWithin: string[] = [];
    useProject.setState({ project: { root: "/repo" } as never });
    useProjectRoots.setState({ root: null, detected: [], attached: [] });
    mockIPC((cmd, args) => {
      if (cmd === "fs_probe") throw new Error("missing");
      if (cmd !== "find_symbols_named") return null;
      const { names, within } = args as { names: string[]; within: string };
      askedWithin.push(within);
      return repoSymbols.filter(
        (item) => names.includes(item.name) && (item.path === within || item.path.startsWith(`${within}/`)),
      );
    });
    const { container } = render(
      <Markdown text={"Inspect `deferred_root_fn`."} cwd="/repo/custom/fix" projectRoot="/repo" isolation="local" />,
    );
    await waitFor(() => expect(askedWithin).toEqual(["/repo/custom/fix"]));
    expect(code(container, "deferred_root_fn").dataset.path).toBeUndefined();

    act(() => {
      useProjectRoots.setState({
        root: "/repo",
        detected: [{ path: "custom/fix", kind: "excluded", detectedFrom: "custom/fix/.git" }],
        attached: [],
      });
    });
    await waitFor(() => expect(code(container, "deferred_root_fn").dataset.path).toBe("/repo/custom/fix/src/lib.rs"));
    expect(askedWithin).toEqual(["/repo/custom/fix", "/repo"]);
  });

  it("retries vcsWorktrees once on transient failure and guards unverified nested members on persistent failure", async () => {
    const extSymbols: SymbolMatch[] = [
      {
        name: "nested_wt_only_fn",
        kind: "function",
        container: null,
        path: "/external/api/topics/other/src/a.ts",
        relPath: "api/topics/other/src/a.ts",
        range: { start: { line: 4, col: 0 }, end: { line: 4, col: 17 } },
        definition: true,
        score: 0,
        indices: [],
      },
      {
        name: "retry_ok_fn",
        kind: "function",
        container: null,
        path: "/external/api/lib/b.ts",
        relPath: "api/lib/b.ts",
        range: { start: { line: 2, col: 0 }, end: { line: 2, col: 11 } },
        definition: true,
        score: 0,
        indices: [],
      },
    ];
    let wtCalls = 0;
    useProject.setState({
      project: {
        root: "/ws",
        workspace: { projects: ["/external/api", "/external/api/topics/other", "/external/api/lib"] },
      } as never,
    });
    mockIPC((cmd, args) => {
      if (cmd === "fs_probe") throw new Error("missing");
      if (cmd === "vcs_worktrees") {
        wtCalls++;
        if (wtCalls <= 2) throw new Error("transient git lock");
        return [{ path: "/external/api/topics/other", main: false, prunable: false }];
      }
      if (cmd !== "find_symbols_named") return null;
      const { names, within } = args as { names: string[]; within: string };
      return extSymbols.filter(
        (item) => names.includes(item.name) && (item.path === within || item.path.startsWith(`${within}/`)),
      );
    });

    // Persistent failure (first two calls throw): nested member hits are withheld, then the
    // scheduled backoff retry resolves the original mounted reply once vcsWorktrees recovers.
    const mounted = render(
      <Markdown
        text={"Inspect `retry_ok_fn` and `nested_wt_only_fn`."}
        cwd="/external/api.worktrees/fix"
        projectRoot="/external/api"
        isolation="worktree"
      />,
    );
    await waitFor(() => expect(wtCalls).toBe(2));
    expect(code(mounted.container, "retry_ok_fn").dataset.path).toBeUndefined();
    expect(code(mounted.container, "nested_wt_only_fn").dataset.path).toBeUndefined();

    // Scheduled retry recovers the original mounted reply: ordinary nested member `/external/api/lib`
    // remaps cleanly while the sibling linked worktree stays excluded.
    await waitFor(
      () => expect(code(mounted.container, "retry_ok_fn").dataset.path).toBe("/external/api.worktrees/fix/lib/b.ts"),
      { timeout: 3000 },
    );
    expect(code(mounted.container, "nested_wt_only_fn").dataset.path).toBeUndefined();
  });

  it("narrows parent-folder sessions using turn/prior-turn context and vcsRoots without showing sibling worktrees", async () => {
    const worktreeSymbols: SymbolMatch[] = [
      {
        name: "sync_plugin_packages",
        kind: "function",
        container: null,
        path: "/all/.dogfood-worktree/src-tauri/src/remote_dev.rs",
        relPath: ".dogfood-worktree/src-tauri/src/remote_dev.rs",
        range: { start: { line: 1242, col: 0 }, end: { line: 1242, col: 20 } },
        definition: true,
        score: 0,
        indices: [],
      },
      {
        name: "sync_plugin_packages",
        kind: "function",
        container: null,
        path: "/all/.local/wt-fix/src-tauri/src/remote_dev.rs",
        relPath: ".local/wt-fix/src-tauri/src/remote_dev.rs",
        range: { start: { line: 1245, col: 0 }, end: { line: 1245, col: 20 } },
        definition: true,
        score: 0,
        indices: [],
      },
      {
        name: "sync_plugin_packages",
        kind: "function",
        container: null,
        path: "/all/openidea-iroh-p2p/src-tauri/src/remote_dev.rs",
        relPath: "openidea-iroh-p2p/src-tauri/src/remote_dev.rs",
        range: { start: { line: 1242, col: 0 }, end: { line: 1242, col: 20 } },
        definition: true,
        score: 0,
        indices: [],
      },
      {
        name: "sync_plugin_packages",
        kind: "function",
        container: null,
        path: "/all/openidea/src-tauri/src/remote_dev.rs",
        relPath: "openidea/src-tauri/src/remote_dev.rs",
        range: { start: { line: 973, col: 0 }, end: { line: 973, col: 20 } },
        definition: true,
        score: 0,
        indices: [],
      },
    ];
    const askedWithin: string[] = [];
    useProject.setState({ project: { root: "/all" } as never });
    useAgents.setState({
      entries: new Map([
        [
          "task-parent",
          [
            { type: "user", text: "Fix P2P deadlock in PR #9679", attachments: [], steered: false },
            {
              type: "tool",
              id: "t1",
              kind: "edit",
              title: "Edit",
              status: "completed",
              locations: ["/all/openidea-iroh-p2p/src-tauri/src/quinn.rs"],
              output: null,
              diffs: [{ path: "/all/openidea-iroh-p2p/src-tauri/src/quinn.rs", added: 3, removed: 1 }],
            },
            { type: "agent", text: "Run `sync_plugin_packages` on a separate stream." },
          ],
        ],
        [
          "task-hidden-wt",
          [
            { type: "user", text: "Look at `openidea/src/main.rs`", attachments: [], steered: false },
            { type: "agent", text: "Checked." },
            { type: "user", text: "Now work in `.local/wt-fix/`", attachments: [], steered: false },
            {
              type: "tool",
              id: "t2",
              kind: "execute",
              title: "test",
              status: "completed",
              locations: [],
              output: null,
              diffs: [],
              command: "cd /all/.local/wt-fix && cargo test",
            },
            { type: "agent", text: "Run `sync_plugin_packages` on a separate stream." },
          ],
        ],
      ]),
    });
    const lookupDelay: { pending?: Promise<void> } = {};
    mockIPC((cmd, args) => {
      if (cmd === "fs_probe") throw new Error("missing");
      if (cmd === "vcs_roots") {
        return [
          { root: "/all/openidea", unavailable: false },
          { root: "/all/openidea-iroh-p2p", unavailable: false },
        ];
      }
      if (cmd !== "find_symbols_named") return null;
      const { names, within } = args as { names: string[]; within: string };
      askedWithin.push(within);
      const found = worktreeSymbols.filter(
        (item) => names.includes(item.name) && (item.path === within || item.path.startsWith(`${within}/`)),
      );
      return lookupDelay.pending ? lookupDelay.pending.then(() => found) : found;
    });

    const p2p = render(
      <Markdown
        text={"Run `sync_plugin_packages` on a separate stream."}
        cwd="/all"
        projectRoot="/all"
        isolation="local"
        sessionKey="task-parent"
        entryIndex={2}
      />,
    );
    await waitFor(() =>
      expect(code(p2p.container, "sync_plugin_packages").dataset.path).toBe(
        "/all/openidea-iroh-p2p/src-tauri/src/remote_dev.rs",
      ),
    );
    expect(askedWithin).toEqual(["/all/openidea-iroh-p2p"]);

    const hidden = render(
      <Markdown
        text={"Run `sync_plugin_packages` on a separate stream."}
        cwd="/all"
        projectRoot="/all"
        isolation="local"
        sessionKey="task-hidden-wt"
        entryIndex={4}
      />,
    );
    await waitFor(() =>
      expect(code(hidden.container, "sync_plugin_packages").dataset.path).toBe(
        "/all/.local/wt-fix/src-tauri/src/remote_dev.rs",
      ),
    );
    expect(askedWithin).toEqual(["/all/openidea-iroh-p2p", "/all"]);

    const qualified = render(
      <Markdown
        text={"Compare `openidea/src-tauri/src/remote_dev.rs::sync_plugin_packages`."}
        cwd="/all"
        projectRoot="/all"
        isolation="local"
        sessionKey="task-parent"
        entryIndex={2}
      />,
    );
    await waitFor(() =>
      expect(code(qualified.container, "openidea/src-tauri/src/remote_dev.rs::sync_plugin_packages").dataset.path).toBe(
        "/all/openidea/src-tauri/src/remote_dev.rs",
      ),
    );
    expect(askedWithin).toEqual(["/all/openidea-iroh-p2p", "/all", "/all/openidea"]);

    const settled = "Run `sync_plugin_packages` on a separate stream.\n\nContinue output.";
    const amended = settled + "\n\nSee `openidea/src-tauri/src/remote_dev.rs`.";
    const updated = (text: string) => (
      <Markdown text={text} cwd="/all" projectRoot="/all" isolation="local" sessionKey="task-parent" entryIndex={2} />
    );
    const fresh = render(updated(amended));
    await waitFor(() =>
      expect(code(fresh.container, "sync_plugin_packages").dataset.path).toBe(
        "/all/openidea/src-tauri/src/remote_dev.rs",
      ),
    );
    const streamed = render(updated(settled));
    await waitFor(() =>
      expect(code(streamed.container, "sync_plugin_packages").dataset.path).toBe(
        "/all/openidea-iroh-p2p/src-tauri/src/remote_dev.rs",
      ),
    );
    const initialSpan = code(streamed.container, "sync_plugin_packages");
    streamed.rerender(updated(amended));
    expect(code(streamed.container, "sync_plugin_packages")).toBe(initialSpan);
    await waitFor(() =>
      expect(code(streamed.container, "sync_plugin_packages").dataset.path).toBe(
        "/all/openidea/src-tauri/src/remote_dev.rs",
      ),
    );

    resetSymbolLinksForTests();
    askedWithin.length = 0;
    let finishLookup!: () => void;
    lookupDelay.pending = new Promise<void>((resolve) => {
      finishLookup = resolve;
    });
    const pending = render(updated(settled));
    await waitFor(() => expect(askedWithin).toEqual(["/all/openidea-iroh-p2p"]));
    const pendingSpan = code(pending.container, "sync_plugin_packages");
    pending.rerender(updated(amended));
    expect(code(pending.container, "sync_plugin_packages")).toBe(pendingSpan);
    await act(async () => finishLookup());
    expect(pendingSpan.dataset.path).toBeUndefined();
    await waitFor(() => expect(pendingSpan.dataset.path).toBe("/all/openidea/src-tauri/src/remote_dev.rs"));
  });
});

describe("inline semantic entities", () => {
  it("adds a leading file-type icon and hover preview metadata to file links", () => {
    const { container } = render(<Markdown text={"See [resolve.rs](src/resolve.rs:12)"} cwd="/repo" />);
    const link = container.querySelector<HTMLAnchorElement>("a[href]");
    expect(link).not.toBeNull();
    expect(link!.querySelector("svg")).not.toBeNull();
    expect(link!.dataset.refPath).toBe("/repo/src/resolve.rs");
    expect(link!.dataset.refRel).toBe("src/resolve.rs");
    expect(link!.dataset.refLines).toBe("12");
  });

  it("renders GitHub PR and Issue URLs as inline status links with icons", () => {
    const { container } = render(
      <Markdown
        text={
          "PR: [#5359](https://github.com/l0ng-ai/openidea/pull/5359) · Issue: [#12](https://github.com/l0ng-ai/openidea/issues/12)"
        }
        cwd="/repo"
      />,
    );
    const links = [...container.querySelectorAll<HTMLAnchorElement>("a[data-gh-kind]")];
    expect(links).toHaveLength(2);
    expect(links[0]!.dataset.ghKind).toBe("pr");
    expect(links[0]!.dataset.ghNumber).toBe("5359");
    expect(links[0]!.querySelector("svg")).not.toBeNull();
    expect(links[1]!.dataset.ghKind).toBe("issue");
    expect(links[1]!.dataset.ghNumber).toBe("12");
    expect(links[1]!.querySelector("svg")).not.toBeNull();
  });

  it("refreshes stale GitHub pills in an unchanged block while another block streams", async () => {
    const probe = vi
      .fn()
      .mockReturnValueOnce(JSON.stringify({ state: "open", draft: true, title: "Draft" }))
      .mockReturnValue(JSON.stringify({ state: "open", draft: false, title: "Ready" }));
    mockIPC((cmd) => (cmd === "gh_api" ? probe() : null));
    vi.useFakeTimers();
    try {
      const prefix = "[#8749](https://github.com/example/repo/pull/8749)\n\n";
      const { rerender } = render(<Markdown text={prefix + "Streaming"} streaming cwd="/repo" />);
      await act(async () => {});
      const pill = screen.getByRole("link", { name: "#8749" });
      expect(pill).toHaveAttribute("data-gh-state", "draft");

      vi.advanceTimersByTime(60_000);
      rerender(<Markdown text={prefix + "Streaming more"} streaming cwd="/repo" />);
      rerender(<Markdown text={prefix + "Streaming more text"} streaming cwd="/repo" />);
      await act(async () => {});
      expect(screen.getByRole("link", { name: "#8749" })).toBe(pill);
      expect(pill).toHaveAttribute("data-gh-state", "open");
      expect(pill).toHaveAttribute("title", expect.stringContaining("Ready"));
      expect(probe).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("renders GitHub PR and Issue URLs in inline code as entity links", () => {
    const { container } = render(<Markdown text={"PR: `https://github.com/l0ng-ai/openidea/pull/5359`"} cwd="/repo" />);
    const link = container.querySelector<HTMLAnchorElement>("a[data-gh-kind]");
    expect(link).not.toBeNull();
    expect(link!.getAttribute("href")).toBe("https://github.com/l0ng-ai/openidea/pull/5359");
    expect(link!.dataset.ghKind).toBe("pr");
    expect(link!.dataset.ghNumber).toBe("5359");
    expect(link!.querySelector("svg")).not.toBeNull();
    expect(link!.querySelector("code")?.textContent).toBe("https://github.com/l0ng-ai/openidea/pull/5359");
  });

  it("links only commits resolved in the owning project and opens the full revision there", async () => {
    const id = "961301da6".padEnd(40, "0");
    mockIPC((cmd, args) => {
      if (cmd !== "vcs_log") return null;
      const { repo, query } = args as { repo: string; query: { branch: string } };
      if (repo !== "/repo" || query.branch === "bad1234") throw new Error("unknown revision");
      return [{ id }];
    });
    const run = vi.fn();
    const dispose = registerAction({ id: "vcs.showCommit", title: "Show Commit in Git Log", run });
    try {
      const { container } = render(
        <Markdown
          text="Commit: `961301da6` (not `bad1234`, `abcd123`, `1234567` or `deadbeef`)."
          cwd="/removed"
          projectRoot="/repo"
        />,
      );
      await waitFor(() => expect(container.querySelectorAll("code[data-commit-sha]")).toHaveLength(1));
      const chip = screen.getByText("961301da6");
      expect(chip.querySelector("svg")).not.toBeNull();
      fireEvent.click(chip);
      expect(run).toHaveBeenCalledWith(expect.objectContaining({ arg: { id, repo: "/repo" } }));
    } finally {
      dispose();
    }
  });

  it("looks a commit up once while the reply around it streams", async () => {
    const id = "87a608d25".padEnd(40, "0");
    const log = vi.fn(() => [{ id }]);
    mockIPC((cmd) => (cmd === "vcs_log" ? log() : null));
    const reply = (text: string) => <Markdown text={text} cwd="/streamed" projectRoot="/streamed" />;
    const { container, rerender } = render(reply("Fixed in `87a608d25`"));
    const chips = () => container.querySelectorAll("code[data-commit-sha]");
    await waitFor(() => expect(chips()).toHaveLength(1));
    rerender(reply("Fixed in `87a608d25`, see"));
    // The link is there again in the same frame.
    expect(chips()).toHaveLength(1);
    rerender(reply("Fixed in `87a608d25`, see the log."));
    expect(chips()).toHaveLength(1);
    expect(log).toHaveBeenCalledTimes(1);
  });

  it("opens same-repo canonical PR/Issue links natively and falls back to exact URLs for deep links", async () => {
    mockIPC((cmd) => {
      if (cmd === "vcs_remotes") {
        return [{ name: "origin", url: "https://github.com/l0ng-ai/openidea.git", resolvedUrl: null }];
      }
      return null;
    });
    const showPr = vi.fn();
    const showIssue = vi.fn();
    const disposePr = registerAction({ id: "github.pullRequest.show", title: "View Pull Request", run: showPr });
    const disposeIssue = registerAction({ id: "github.issue.show", title: "View Issue", run: showIssue });
    try {
      const { container } = render(
        <Markdown
          text={[
            "[#42](https://github.com/l0ng-ai/openidea/pull/42)",
            "[#42 files](https://github.com/l0ng-ai/openidea/pull/42/files)",
            "[#42 comment](https://github.com/l0ng-ai/openidea/pull/42#discussion_r123)",
            "[#12](https://github.com/l0ng-ai/openidea/issues/12)",
            "[#12 comment](https://github.com/l0ng-ai/openidea/issues/12#issuecomment-456)",
          ].join(" ")}
          cwd="/repo"
        />,
      );
      const links = [...container.querySelectorAll<HTMLAnchorElement>("a[data-gh-kind]")];
      expect(links).toHaveLength(5);

      fireEvent.click(links[0]!);
      await waitFor(() => expect(showPr).toHaveBeenCalledTimes(1));
      expect(showPr.mock.calls[0]![0]).toMatchObject({ arg: 42 });
      expect(openExternalUrl).not.toHaveBeenCalled();

      fireEvent.click(links[1]!);
      await waitFor(() =>
        expect(openExternalUrl).toHaveBeenCalledWith("https://github.com/l0ng-ai/openidea/pull/42/files"),
      );
      expect(showPr).toHaveBeenCalledTimes(1);

      fireEvent.click(links[2]!);
      await waitFor(() =>
        expect(openExternalUrl).toHaveBeenCalledWith("https://github.com/l0ng-ai/openidea/pull/42#discussion_r123"),
      );
      expect(showPr).toHaveBeenCalledTimes(1);

      fireEvent.click(links[3]!);
      await waitFor(() => expect(showIssue).toHaveBeenCalledTimes(1));
      expect(showIssue.mock.calls[0]![0]).toMatchObject({
        arg: { number: 12, fallbackUrl: "https://github.com/l0ng-ai/openidea/issues/12" },
      });

      fireEvent.click(links[4]!);
      await waitFor(() =>
        expect(openExternalUrl).toHaveBeenCalledWith("https://github.com/l0ng-ai/openidea/issues/12#issuecomment-456"),
      );
      expect(showIssue).toHaveBeenCalledTimes(1);
    } finally {
      disposePr();
      disposeIssue();
    }
  });
});
