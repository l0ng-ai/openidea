import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  activeHeadingIndex,
  extractHeadingText,
  extractHeadings,
  headingScrollOffset,
  initMarkdownTocTab,
  isInsideClosedDetails,
  isMarkdownTocPinned,
  openAncestorDetails,
  releaseMarkdownTocTab,
  sameHeadings,
  setMarkdownTocPinned,
  syncMarkdownTocFromStorage,
  toggleMarkdownTocPinned,
  toggleMarkdownTocVisible,
  useMarkdownToc,
} from "./toc";

function mockRect(el: HTMLElement, top: number, height = 24): void {
  el.getBoundingClientRect = () =>
    ({
      top,
      bottom: top + height,
      left: 0,
      right: 400,
      width: 400,
      height,
      x: 0,
      y: top,
      toJSON: () => ({}),
    }) as DOMRect;
}

describe("Markdown TOC helpers", () => {
  beforeEach(() => {
    localStorage.clear();
    syncMarkdownTocFromStorage();
  });

  afterEach(() => {
    localStorage.clear();
    syncMarkdownTocFromStorage();
    document.body.innerHTML = "";
  });

  it("extracts document headings, normalizes relative depth, and disambiguates duplicate titles", () => {
    const root = document.createElement("div");
    root.innerHTML = `
      <h2>Overview</h2>
      <h3>Setup</h3>
      <h6>Deep Note</h6>
      <h3>Setup</h3>
      <h4>   </h4>
      <div data-mermaid=""><h1>Ignored Diagram Title</h1></div>
      <div aria-hidden="true"><h2>Ignored Hidden Heading</h2></div>
    `;

    const headings = extractHeadings(root);
    expect(headings.map((h) => ({ level: h.level, depth: h.depth, text: h.text }))).toEqual([
      { level: 2, depth: 0, text: "Overview" },
      { level: 3, depth: 1, text: "Setup" },
      { level: 6, depth: 4, text: "Deep Note" },
      { level: 3, depth: 1, text: "Setup" },
    ]);
    expect(new Set(headings.map((h) => h.id)).size).toBe(4);
    expect(sameHeadings(headings, extractHeadings(root))).toBe(true);
  });

  it("strips duplicate KaTeX MathML and MathJax assistive nodes from heading text", () => {
    const katexHeading = document.createElement("h2");
    katexHeading.innerHTML =
      'Energy <span class="katex"><span class="katex-mathml"><math><annotation>E = mc^2</annotation></math></span><span class="katex-html" aria-hidden="true">E = mc²</span></span>';
    expect(extractHeadingText(katexHeading)).toBe("Energy E = mc²");

    const mjxHeading = document.createElement("h2");
    mjxHeading.innerHTML =
      'Sum <span data-math="x + y"><mjx-container><svg></svg><mjx-assistive-mml>x+y</mjx-assistive-mml></mjx-container></span>';
    expect(extractHeadingText(mjxHeading)).toBe("Sum x + y");

    const imgHeading = document.createElement("h3");
    imgHeading.innerHTML = '<img alt="API" src="x.png"> Reference';
    expect(extractHeadingText(imgHeading)).toBe("API Reference");
  });

  it("tracks the active heading across top, mid-scroll, bottom, and collapsed details", () => {
    const scrollEl = document.createElement("div");
    scrollEl.innerHTML = `
      <h1>Intro</h1>
      <h2>Setup</h2>
      <details>
        <summary>Collapsed</summary>
        <h2>Hidden Section</h2>
      </details>
      <h2>API</h2>
      <h2>FAQ</h2>
    `;
    document.body.append(scrollEl);
    mockRect(scrollEl, 100, 400);
    Object.defineProperty(scrollEl, "clientHeight", { configurable: true, value: 400 });
    Object.defineProperty(scrollEl, "scrollHeight", { configurable: true, value: 1600 });

    const headings = extractHeadings(scrollEl);
    expect(headings).toHaveLength(5);
    expect(isInsideClosedDetails(headings[2]!.element, scrollEl)).toBe(true);

    // At scroll top -> first visible heading.
    scrollEl.scrollTop = 0;
    mockRect(headings[0]!.element, 116);
    mockRect(headings[1]!.element, 300);
    mockRect(headings[2]!.element, 0, 0);
    mockRect(headings[3]!.element, 700);
    mockRect(headings[4]!.element, 1100);
    expect(activeHeadingIndex(headings, scrollEl)).toBe(0);

    // Mid-scroll where Setup crossed the top activation band and API is still below.
    scrollEl.scrollTop = 450;
    mockRect(headings[0]!.element, -300);
    mockRect(headings[1]!.element, 120);
    mockRect(headings[3]!.element, 380);
    mockRect(headings[4]!.element, 780);
    expect(activeHeadingIndex(headings, scrollEl)).toBe(1);

    // Scrolled all the way to the bottom -> last visible heading.
    scrollEl.scrollTop = 1200;
    expect(activeHeadingIndex(headings, scrollEl)).toBe(4);

    // Opening ancestor details reveals the hidden heading.
    const opened = openAncestorDetails(headings[2]!.element, scrollEl);
    expect(opened).toHaveLength(1);
    expect(opened[0]!.open).toBe(true);
    expect(isInsideClosedDetails(headings[2]!.element, scrollEl)).toBe(false);
  });

  it("clamps headingScrollOffset within scrollable bounds", () => {
    const scrollEl = document.createElement("div");
    const target = document.createElement("h2");
    scrollEl.append(target);
    mockRect(scrollEl, 50, 300);
    Object.defineProperty(scrollEl, "clientHeight", { configurable: true, value: 300 });
    Object.defineProperty(scrollEl, "scrollHeight", { configurable: true, value: 1000 });
    scrollEl.scrollTop = 100;

    mockRect(target, 450);
    expect(headingScrollOffset(target, scrollEl, 16)).toBe(484);

    // Target near the very bottom clamps to scrollHeight - clientHeight (700).
    mockRect(target, 950);
    expect(headingScrollOffset(target, scrollEl, 16)).toBe(700);

    // Target above top clamps to 0.
    mockRect(target, -200);
    expect(headingScrollOffset(target, scrollEl, 16)).toBe(0);
  });

  it("persists visibility globally and isolates/persists TOC pin state per tab and file", () => {
    expect(useMarkdownToc.getState()).toEqual({ visible: true, pinnedByTab: {}, pinnedFiles: {} });

    toggleMarkdownTocVisible();
    expect(useMarkdownToc.getState().visible).toBe(false);
    expect(localStorage.getItem("openidea.markdown.toc.visible")).toBe("false");

    // Two different tabs + files start unpinned.
    initMarkdownTocTab("tab-a", "/p/a.md");
    initMarkdownTocTab("tab-b", "/p/b.md");
    initMarkdownTocTab("tab-a-split", "/p/a.md");

    // Pinning tab-a pins ONLY tab-a, leaving tab-b AND a second split tab of /p/a.md unpinned.
    toggleMarkdownTocPinned("tab-a", "/p/a.md");
    expect(isMarkdownTocPinned(useMarkdownToc.getState(), "tab-a", "/p/a.md")).toBe(true);
    expect(isMarkdownTocPinned(useMarkdownToc.getState(), "tab-b", "/p/b.md")).toBe(false);
    expect(isMarkdownTocPinned(useMarkdownToc.getState(), "tab-a-split", "/p/a.md")).toBe(false);
    expect(JSON.parse(localStorage.getItem("openidea.markdown.toc.pinnedFiles")!)).toEqual(["/p/a.md"]);

    // Closing tab-a and reopening /p/a.md (even after reloading storage) restores pinned state.
    releaseMarkdownTocTab("tab-a");
    syncMarkdownTocFromStorage();
    initMarkdownTocTab("tab-a-reopen", "/p/a.md");
    initMarkdownTocTab("tab-b-reopen", "/p/b.md");
    expect(isMarkdownTocPinned(useMarkdownToc.getState(), "tab-a-reopen", "/p/a.md")).toBe(true);
    expect(isMarkdownTocPinned(useMarkdownToc.getState(), "tab-b-reopen", "/p/b.md")).toBe(false);

    // Unpinning removes /p/a.md from storage so next open starts unpinned.
    setMarkdownTocPinned("tab-a-reopen", false, "/p/a.md");
    expect(isMarkdownTocPinned(useMarkdownToc.getState(), "tab-a-reopen", "/p/a.md")).toBe(false);
    expect(localStorage.getItem("openidea.markdown.toc.pinnedFiles")).toBeNull();

    // Virtual revision URIs stay per-tab without polluting persisted pinnedFiles.
    initMarkdownTocTab("tab-rev", "git:/p/a.md?rev=abc");
    toggleMarkdownTocPinned("tab-rev", "git:/p/a.md?rev=abc");
    expect(isMarkdownTocPinned(useMarkdownToc.getState(), "tab-rev", "git:/p/a.md?rev=abc")).toBe(true);
    expect(localStorage.getItem("openidea.markdown.toc.pinnedFiles")).toBeNull();

    // Corrupted values fall back to defaults.
    localStorage.setItem("openidea.markdown.toc.visible", "unexpected");
    localStorage.setItem("openidea.markdown.toc.pinnedFiles", "{not-an-array");
    syncMarkdownTocFromStorage();
    expect(useMarkdownToc.getState()).toEqual({ visible: true, pinnedByTab: {}, pinnedFiles: {} });
  });
});
