import { beforeEach, describe, expect, it, vi } from "vitest";
import { deferred } from "@/test/deferred";
import { renderMarkdown } from "./render";
import { subscribeTheme, themeKey } from "@/platform/themeWatch";
import { hasMermaid, renderMermaidIn, resetMermaidForTests } from "./mermaid";
import { findMatchesInNode } from "./highlight";

const m = vi.hoisted(() => ({
  loads: 0,
  initialize: vi.fn(),
  render: vi.fn(async (id: string, text: string) => {
    // Like mermaid: a measuring node under <body> while rendering.
    const tmp = document.createElement("div");
    tmp.id = `d${id}`;
    document.body.append(tmp);
    if (text.includes("bad")) throw new Error("Parse error on line 2:\nbad\n^");
    return {
      svg:
        `<svg id="${id}"><style>#${id}{fill:#dad;}#${id} .cluster rect{fill:#2e2f30;}#${id} .flowchart-link{fill:none;}#${id} [id$="-arrow"] path{fill:#9fa2a8;}</style>` +
        `<defs><marker id="${id}-arrow" orient="auto"><path d="M0,0L8,4"/></marker></defs>` +
        `<g class="cluster" id="dad"><rect/></g>` +
        `<path class="flowchart-link" d="M0,4" marker-end="url(#${id}-arrow)"/><text>${text.split("\n")[0]}</text></svg>`,
    };
  }),
}));

vi.mock("mermaid", () => {
  m.loads++;
  return { default: { initialize: m.initialize, render: m.render } };
});

// jsdom runs no module scripts in frames: Mermaid draws in this document.
vi.mock("./mermaidRealm", () => ({
  loadMermaidRealm: async () => ({ mermaid: (await import("mermaid")).default, document }),
}));

const files = vi.hoisted(() => ({ save: vi.fn(async (_options: unknown): Promise<string | null> => null) }));
vi.mock("@tauri-apps/plugin-dialog", () => ({ save: files.save }));

const backend = vi.hoisted(() => ({ invokeLocal: vi.fn(async (): Promise<unknown> => null) }));
vi.mock("@/platform/tauriCore", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/platform/tauriCore")>()),
  invokeLocal: backend.invokeLocal,
}));

/** The drawings under `root`, from the shadow roots that hold them. */
function drawn(root: ParentNode): SVGSVGElement[] {
  return [...root.querySelectorAll(".mermaid-drawing")].map((host) => host.shadowRoot!.querySelector("svg")!);
}

function preview(md: string): HTMLElement {
  const root = document.createElement("div");
  root.innerHTML = renderMarkdown(md);
  document.body.append(root);
  return root;
}

const SEQ = "```mermaid\nsequenceDiagram\n    A->B:test\n```\n";

async function renderedSvg(svg: string): Promise<SVGSVGElement> {
  m.render.mockResolvedValueOnce({ svg });
  const root = preview(SEQ);
  await renderMermaidIn(root).done;
  return drawn(root)[0]!;
}

describe("mermaid in the markdown preview", () => {
  beforeEach(() => {
    resetMermaidForTests();
    m.render.mockClear();
    m.initialize.mockClear();
    files.save.mockClear();
    backend.invokeLocal.mockClear();
    document.body.innerHTML = "";
  });

  it("emits a placeholder holding the escaped source, other code blocks unchanged", () => {
    const root = preview(
      `# T\n\n${SEQ}\n\`\`\`js\nlet a = 1;\n\`\`\`\n\n\`\`\`Mermaid title\ngraph TD\n  a["<b>x</b>"]-->b\n\`\`\`\n`,
    );
    const blocks = root.querySelectorAll<HTMLElement>("[data-mermaid]");
    expect(blocks).toHaveLength(2);
    expect(blocks[0]!.parentElement?.dataset.line).toBe("2");
    expect(blocks[0]!.querySelector("pre > code.language-mermaid")?.textContent).toBe("sequenceDiagram\n    A->B:test");
    expect(blocks[1]!.querySelector("code")?.textContent).toContain('a["<b>x</b>"]');
    expect(blocks[1]!.querySelector("b")).toBeNull();
    expect(root.querySelector("code.language-js")?.closest("[data-mermaid]")).toBeNull();
  });

  it("loads mermaid only for previews with a diagram", async () => {
    const plain = preview("# Plain\n\n```js\n1\n```\n");
    expect(hasMermaid(plain)).toBe(false);
    const pass = renderMermaidIn(plain);
    expect(pass.async).toBe(false);
    await pass.done;
    expect(m.loads).toBe(0);

    const root = preview(SEQ);
    expect(hasMermaid(root)).toBe(true);
    await renderMermaidIn(root).done;
    expect(m.loads).toBe(1);
    expect(m.initialize).toHaveBeenCalledWith(
      expect.objectContaining({ startOnLoad: false, securityLevel: "strict", theme: "base", look: "classic" }),
    );
    const block = root.querySelector<HTMLElement>("[data-mermaid]")!;
    expect(block.getAttribute("data-mermaid-state")).toBe("ok");
    expect(drawn(block.querySelector(".mermaid-output")!)).toHaveLength(1);
    // Temporary nodes mermaid leaves under <body> are removed.
    expect(document.body.querySelector(":scope > [id^='d']")).toBeNull();
  });

  it("keeps native math labels inside their SVG foreign objects on WebKit", async () => {
    const svg = await renderedSvg(
      '<svg><foreignObject><div><span class="katex"><math><mi>x</mi></math></span>' +
        '<span class="katex"><span class="katex-html">y</span></span></div></foreignObject></svg>',
    );
    const [native, html] = svg.querySelectorAll<HTMLElement>("foreignObject .katex");
    expect(native?.style.position).toBe("static");
    expect(html?.style.position).toBe("");
  });

  it("shows syntax errors inline next to the source without throwing", async () => {
    const root = preview("```mermaid\nsequenceDiagram\nbad\n```\n");
    await expect(renderMermaidIn(root).done).resolves.toBeUndefined();
    const block = root.querySelector<HTMLElement>("[data-mermaid]")!;
    expect(block.getAttribute("data-mermaid-state")).toBe("error");
    expect(block.querySelector("pre code")?.textContent).toContain("bad");
    const error = block.querySelector(".mermaid-output")!;
    expect(error.getAttribute("role")).toBe("alert");
    expect(error.textContent).toContain("Parse error on line 2");
    expect(error.querySelector("svg")).toBeNull();
  });

  it("renders with unique ids, reuses results and keeps the old diagram while a new one renders", async () => {
    const first = preview(SEQ);
    await renderMermaidIn(first, []).done;
    const ids = new Set(m.render.mock.calls.map(([id]) => id));

    // Same source again (e.g. an edit elsewhere): drawn synchronously from the cache.
    const previous: Node[] = [];
    const again = preview(SEQ);
    const pass = renderMermaidIn(again, previous);
    expect(pass.async).toBe(false);
    expect(drawn(again.querySelector("[data-mermaid-state='ok']")!)).toHaveLength(1);
    expect(m.render).toHaveBeenCalledTimes(1);

    // Edited diagram: the previous drawing stands in until the new one is ready.
    const edited = preview(SEQ.replace("test", "edited"));
    const next = renderMermaidIn(edited, previous);
    expect(next.async).toBe(true);
    expect(drawn(edited)[0]?.querySelector("text")?.textContent).toBe("sequenceDiagram");
    await next.done;
    expect(m.render).toHaveBeenCalledTimes(2);
    ids.add(m.render.mock.calls[1]![0]);
    expect(ids.size).toBe(2);
  });

  it("keeps the old SVG without rendering an edited diagram until it is released", async () => {
    const original = preview(SEQ);
    const previous: Node[] = [];
    await renderMermaidIn(original, previous).done;
    const editedSource = SEQ.replace("test", "edited");
    const edited = preview(editedSource);

    const held = renderMermaidIn(edited, previous, () => true);
    await held.done;
    expect(held.async).toBe(false);
    expect(m.render).toHaveBeenCalledTimes(1);
    expect(drawn(edited)[0]?.querySelector("text")?.textContent).toBe("sequenceDiagram");

    const released = renderMermaidIn(edited, previous, () => false);
    await released.done;
    expect(m.render.mock.calls.map(([, source]) => source)).toEqual([
      original.querySelector("pre code")!.textContent!.trimEnd(),
      edited.querySelector("pre code")!.textContent!.trimEnd(),
    ]);
  });

  it("gives each uncached diagram a frame and skips a pass cancelled during the yield", async () => {
    const frames = [deferred<FrameRequestCallback>(), deferred<FrameRequestCallback>()];
    let requested = 0;
    const requestFrame = vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback) => {
      frames[requested++]?.resolve(callback);
      return requested;
    });
    try {
      const root = preview(SEQ + SEQ.replace("test", "next"));
      const pass = renderMermaidIn(root);
      const first = await frames[0]!.promise;
      expect(m.render).toHaveBeenCalledTimes(0);
      first(0);
      const second = await frames[1]!.promise;
      const source = root.querySelector("pre code")!.textContent!.trimEnd();
      expect(m.render.mock.calls.map(([, input]) => input)).toEqual([source]);
      pass.cancel();
      second(0);
      await pass.done;
      expect(m.render.mock.calls.map(([, input]) => input)).toEqual([source]);
      expect(
        [...root.querySelectorAll("[data-mermaid-state]")].map((el) => el.getAttribute("data-mermaid-state")),
      ).toEqual(["ok", "pending"]);
    } finally {
      requestFrame.mockRestore();
    }
  });

  it("leaves a diagram it already drew in place on the next pass", async () => {
    const root = preview(SEQ);
    await renderMermaidIn(root, []).done;
    const [svg] = drawn(root);
    expect(renderMermaidIn(root, []).async).toBe(false);
    expect(drawn(root)[0]).toBe(svg);
  });

  it("keeps each drawing's stylesheet in its own shadow root, out of the document", async () => {
    const root = preview(SEQ);
    const previous: Node[] = [];
    await renderMermaidIn(root, previous).done;
    // The stand-in for an edited diagram, and the full-screen copy.
    renderMermaidIn(preview(SEQ.replace("test", "edited")), previous, () => true);
    root.querySelector<HTMLButtonElement>('[data-mermaid-tools] button[aria-label="Full screen"]')!.click();
    const drawings = drawn(document);
    expect(drawings).toHaveLength(3);
    for (const svg of drawings) expect(svg.querySelector("style")).not.toBeNull();
    expect(document.body.querySelectorAll("style")).toHaveLength(0);
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
  });

  it("lets Find in Preview match the labels of a drawing", async () => {
    const root = preview(SEQ);
    await renderMermaidIn(root).done;
    const [match, ...rest] = findMatchesInNode(root, {
      search: "sequenceDiagram",
      caseSensitive: false,
      wholeWord: false,
      regexp: false,
    });
    expect(rest).toHaveLength(0);
    expect(match!.startContainer.parentElement?.localName).toBe("text");
    expect(match!.startContainer.getRootNode()).toBe(root.querySelector(".mermaid-drawing")!.shadowRoot);
  });

  it("renders repeated diagrams with math labels once in the same pass", async () => {
    const diagram = '```mermaid\nflowchart LR\n A["$$x^2$$"] --> B\n```\n';
    const root = preview([diagram, diagram, diagram.replace("x^2", "x^3")].join("\n"));
    await renderMermaidIn(root).done;
    const drawings = drawn(root);
    expect(m.render).toHaveBeenCalledTimes(2);
    expect(drawings).toHaveLength(3);
    expect(new Set(drawings.map((drawing) => drawing.id)).size).toBe(3);
  });

  it("applies a cached diagram with fresh SVG ids so copies don't share markers", async () => {
    const first = preview(SEQ);
    await renderMermaidIn(first, []).done;
    // Like the first copy sitting in a hidden host: a closed details, another tab.
    first.style.display = "none";
    const second = preview(SEQ);
    const pass = renderMermaidIn(second, []);
    expect(pass.async).toBe(false); // drawn from the cache, no new render
    await pass.done;
    expect(m.render).toHaveBeenCalledTimes(1);
    const idsOf = (svg: Element) => [svg, ...svg.querySelectorAll("[id]")].map((el) => el.getAttribute("id"));
    const a = drawn(first)[0]!;
    const b = drawn(second)[0]!;
    const idsA = idsOf(a);
    const idsB = idsOf(b);
    expect(idsA).toHaveLength(3);
    expect(idsB).toHaveLength(3);
    expect(idsA.filter((id) => idsB.includes(id))).toEqual([]);
    // Every marker reference, `<style>#<svg-id>` rule and `[id$="-arrow"]` suffix rule
    // resolves within its own copy without touching hex colours (`#dad`) in `<style>`.
    for (const svg of [a, b]) {
      const own = new Set(idsOf(svg));
      const rootId = svg.getAttribute("id")!;
      const ref = svg.querySelector("[marker-end]")!.getAttribute("marker-end")!;
      expect(own.has(/url\(#(.+)\)/.exec(ref)![1]!)).toBe(true);
      const css = svg.querySelector("style")!.textContent!;
      expect(css).toContain(`#${rootId}{fill:#dad;}`);
      expect(css).toContain(`#${rootId} .cluster rect{fill:#2e2f30;}`);
      expect(css).toContain(`#${rootId} .flowchart-link{fill:none;}`);
      expect(svg.querySelector("defs [id$='-arrow'] path")).not.toBeNull();
    }
  });

  it.each(["", ".node", ":hover", ">g", "+g", "~g", "[role]", ", rect", " .cluster rect", "\nrect"])(
    "rewrites style selectors followed by %j",
    async (tail) => {
      const svg = await renderedSvg(
        `<svg id="openidea-mermaid-1"><style>#openidea-mermaid-1${tail}{fill:none;}</style></svg>`,
      );
      expect(svg.querySelector("style")!.textContent).toBe(`#${svg.id}${tail}{fill:none;}`);
    },
  );

  it("rewrites fragment links, quoted URLs and marker ids while preserving suffix selectors", async () => {
    const id = "openidea-mermaid-1";
    const marker = `${id}_flowchart-pointEnd`;
    const svg = await renderedSvg(
      `<svg id="${id}" aria-labelledby="title desc" aria-describedby="desc">` +
        `<style>#${id} [id$="-pointEnd"]{fill:#dad;}#${marker}{stroke:#dad;}</style>` +
        `<title id="title">Title</title><desc id="desc">Description</desc>` +
        `<marker id="${marker}"/><g id="dad"/>` +
        `<use href="#${marker}"/><use xlink:href="#${marker}"/>` +
        `<path marker-end="url(#${marker})"/>` +
        `<path marker-end="url('#${marker}')"/>` +
        `<path marker-end='url("#${marker}")'/>` +
        `<path style="marker-end: url( '#${marker}' );"/>` +
        `<style>#${id} path{marker-end:url("#${marker}");}</style></svg>`,
    );
    const markerId = svg.querySelector("marker")!.id;
    expect(markerId).toBe(`${svg.id}_flowchart-pointEnd`);
    expect(svg.querySelector("[id$='-pointEnd']")).not.toBeNull();
    expect(
      [...svg.querySelectorAll("use")].map((el) => el.getAttribute("href") ?? el.getAttribute("xlink:href")),
    ).toEqual([`#${markerId}`, `#${markerId}`]);
    expect([...svg.querySelectorAll("path[marker-end]")].map((el) => el.getAttribute("marker-end"))).toEqual([
      `url(#${markerId})`,
      `url('#${markerId}')`,
      `url("#${markerId}")`,
    ]);
    expect(svg.querySelector("path[style]")!.getAttribute("style")).toBe(`marker-end: url( '#${markerId}' );`);
    expect([...svg.querySelectorAll("style")].map((el) => el.textContent)).toEqual([
      `#${svg.id} [id$="-pointEnd"]{fill:#dad;}#${markerId}{stroke:#dad;}`,
      `#${svg.id} path{marker-end:url("#${markerId}");}`,
    ]);
    expect(svg.getAttribute("aria-labelledby")).toBe(
      `${svg.querySelector("title")!.id} ${svg.querySelector("desc")!.id}`,
    );
    expect(svg.getAttribute("aria-describedby")).toBe(svg.querySelector("desc")!.id);
  });

  it("keeps ids with a shared prefix distinct and leaves unknown references unchanged", async () => {
    const short = "openidea-mermaid-1";
    const long = "openidea-mermaid-10";
    const svg = await renderedSvg(
      `<svg id="${short}"><g id="${long}"/>` +
        `<style>#${short}>g,#${long}:hover{fill:none;}#${long}0{fill:none;}</style>` +
        `<use href="#${short}"/><use href="#${long}"/><use href="#${long}0"/>` +
        `<path marker-end="url('#${long}')"/></svg>`,
    );
    const longId = svg.querySelector("g")!.id;
    expect(longId).toBe(`${svg.id}0`);
    expect([...svg.querySelectorAll("use")].map((el) => el.getAttribute("href"))).toEqual([
      `#${svg.id}`,
      `#${longId}`,
      `#${long}0`,
    ]);
    expect(svg.querySelector("style")!.textContent).toBe(
      `#${svg.id}>g,#${longId}:hover{fill:none;}#${long}0{fill:none;}`,
    );
    expect(svg.querySelector("path")!.getAttribute("marker-end")).toBe(`url('#${longId}')`);
  });

  it("leaves ids in ordinary labels and unrelated attributes untouched", async () => {
    const id = "openidea-mermaid-1";
    const label = `#${id} ${id} id="${id}" href="#${id}" url(#${id})`;
    const svg = await renderedSvg(
      `<svg id="${id}"><text>${label}</text>` +
        `<g data-id="${id}" data-label="#${id}" title="url(#${id})"/>` +
        `<a href="https://example.com/#${id}">Link</a></svg>`,
    );
    expect(svg.querySelector("text")!.textContent).toBe(label);
    expect(svg.querySelector("g")!.getAttribute("data-id")).toBe(id);
    expect(svg.querySelector("g")!.getAttribute("data-label")).toBe(`#${id}`);
    expect(svg.querySelector("g")!.getAttribute("title")).toBe(`url(#${id})`);
    expect(svg.querySelector("a")!.getAttribute("href")).toBe(`https://example.com/#${id}`);
  });

  it("re-renders when switching between built-in palette themes of the same light / dark base", async () => {
    const root = document.documentElement;
    const previous = root.dataset.colorTheme;
    const changed = vi.fn();
    const off = subscribeTheme(changed);
    try {
      root.dataset.colorTheme = "solarized-light";
      const firstKey = themeKey();
      await renderMermaidIn(preview(SEQ)).done;
      root.dataset.colorTheme = "solarized-dark";
      await Promise.resolve();
      expect(changed).toHaveBeenCalled();
      expect(themeKey()).not.toBe(firstKey);
      await renderMermaidIn(preview(SEQ)).done;
      expect(m.render).toHaveBeenCalledTimes(2);
    } finally {
      off();
      if (previous === undefined) delete root.dataset.colorTheme;
      else root.dataset.colorTheme = previous;
    }
  });

  it("re-renders when switching between plugin themes of the same light / dark base", async () => {
    const root = document.documentElement;
    const changed = vi.fn();
    const off = subscribeTheme(changed);
    try {
      root.dataset.theme = "dark";
      root.dataset.pluginTheme = "acme-themes/night";
      const firstKey = themeKey();
      await renderMermaidIn(preview(SEQ)).done;
      root.dataset.pluginTheme = "acme-themes/dusk";
      await Promise.resolve();
      expect(changed).toHaveBeenCalled();
      expect(themeKey()).not.toBe(firstKey);
      await renderMermaidIn(preview(SEQ)).done;
      expect(m.render).toHaveBeenCalledTimes(2);
    } finally {
      off();
      delete root.dataset.pluginTheme;
    }
  });

  it("lifts dark-theme shapes off the editor background and paints labels with the foreground", async () => {
    const root = document.documentElement;
    const previous = root.dataset.theme;
    root.dataset.theme = "dark";
    const values: Record<string, string> = {
      "--bg-editor": "#191a1c",
      "--bg-elev": "#212326",
      "--bg-floating-toolbar": "#33353b",
      "--bg-selected": "#2a4371",
      "--border-strong": "#40434a",
      "--fg-strong": "#dfe1e5",
      "--fg": "#d1d3d9",
      "--fg-secondary": "#9fa2a8",
      "--accent": "#3871e1",
      "--chart-series": "#e07a7c",
      "--danger": "#f57e84",
    };
    const computed = vi
      .spyOn(globalThis, "getComputedStyle")
      .mockImplementation(
        () => ({ getPropertyValue: (n: string) => values[n] ?? "" }) as unknown as CSSStyleDeclaration,
      );
    try {
      await renderMermaidIn(preview(SEQ)).done;
      expect(m.initialize).toHaveBeenCalledWith(
        expect.objectContaining({
          look: "classic",
          themeVariables: expect.objectContaining({
            darkMode: true,
            useGradient: false,
            background: "#191a1c",
            mainBkg: "#33353b",
            nodeBorder: "#dfe1e5",
            primaryBorderColor: "#dfe1e5",
            primaryColor: "#3871e1",
            cScale0: "#3871e1",
            lineColor: "#9fa2a8",
            classText: "#dfe1e5",
            sequenceNumberColor: "#191a1c",
          }),
        }),
      );
    } finally {
      computed.mockRestore();
      if (previous === undefined) delete root.dataset.theme;
      else root.dataset.theme = previous;
    }
  });

  it("paints sequence numbers with the canvas colour so they contrast with the signal circles", async () => {
    const root = document.documentElement;
    const previous = root.dataset.theme;
    root.dataset.theme = "light";
    const values: Record<string, string> = {
      "--bg-editor": "#ffffff",
      "--fg-strong": "#191a22",
      "--fg": "#2a2b36",
    };
    const computed = vi
      .spyOn(globalThis, "getComputedStyle")
      .mockImplementation(
        () => ({ getPropertyValue: (n: string) => values[n] ?? "" }) as unknown as CSSStyleDeclaration,
      );
    try {
      await renderMermaidIn(preview(SEQ)).done;
      expect(m.initialize).toHaveBeenCalledWith(
        expect.objectContaining({
          themeVariables: expect.objectContaining({
            signalColor: "#2a2b36",
            sequenceNumberColor: "#ffffff",
          }),
        }),
      );
    } finally {
      computed.mockRestore();
      if (previous === undefined) delete root.dataset.theme;
      else root.dataset.theme = previous;
    }
  });

  it("passes colours a theme writes as hsl() or color-mix() to mermaid as RGB", async () => {
    const values: Record<string, string> = {
      "--bg-editor": "hsl(220, 13%, 18%)",
      "--fg": "color-mix(in srgb, hsl(220, 14%, 71%) 90%, black)",
      "--danger": "#e06c75",
    };
    const resolved: Record<string, string> = {
      "--bg-editor": "rgb(40, 44, 52)",
      "--fg": "color(srgb 0.6 0.62 0.66)",
    };
    let probe = "";
    const computed = vi.spyOn(globalThis, "getComputedStyle").mockImplementation(
      (el) =>
        (el === document.documentElement
          ? { getPropertyValue: (n: string) => values[n] ?? "" }
          : {
              color: resolved[(probe = (el as HTMLElement).style.color.slice(4, -1))] ?? "",
            }) as unknown as CSSStyleDeclaration,
    );
    try {
      await renderMermaidIn(preview(SEQ)).done;
      expect(probe).not.toBe("");
      expect(m.initialize).toHaveBeenCalledWith(
        expect.objectContaining({
          themeVariables: expect.objectContaining({
            background: "rgb(40, 44, 52)",
            textColor: "rgb(153, 158, 168)",
            errorTextColor: "#e06c75",
          }),
        }),
      );
      // One probe element serves every token.
      expect(document.querySelectorAll("span[hidden]")).toHaveLength(1);
    } finally {
      computed.mockRestore();
    }
  });

  it("skips superseded renders", async () => {
    const root = preview(SEQ.replace("test", "stale"));
    const pass = renderMermaidIn(root);
    pass.cancel();
    await pass.done;
    expect(m.render).not.toHaveBeenCalled();
    expect(root.querySelector("[data-mermaid]")?.getAttribute("data-mermaid-state")).toBe("pending");
  });

  it("records a diagram's natural width so preview font zoom scales it without clamping", async () => {
    const svg = await renderedSvg(
      '<svg id="openidea-mermaid-1" width="100%" style="max-width: 540px;" viewBox="0 0 540 320"><text>flow</text></svg>',
    );
    expect(svg.hasAttribute("data-natural-width")).toBe(true);
    expect(svg.style.getPropertyValue("--diagram-width")).toBe("540px");
    expect(svg.style.getPropertyValue("--diagram-units")).toBe("540");
    expect(svg.style.maxWidth).toBe("calc(100% * var(--markdown-zoom-scale, 1))");
  });

  it("puts full-screen and download tools on a drawn diagram", async () => {
    const root = preview(SEQ);
    await renderMermaidIn(root).done;
    const tools = root.querySelector<HTMLElement>("[data-mermaid] > [data-mermaid-tools]")!;
    expect(tools).not.toBeNull();
    expect([...tools.querySelectorAll("button")].map((b) => b.getAttribute("aria-label"))).toEqual([
      "Full screen",
      "Download image",
    ]);
  });

  it("previews a diagram over the window and closes on Escape", async () => {
    const root = preview(SEQ);
    await renderMermaidIn(root).done;
    const button = root.querySelector<HTMLButtonElement>('[data-mermaid-tools] button[aria-label="Full screen"]')!;
    button.focus();
    button.click();
    const overlay = document.querySelector<HTMLElement>("[data-mermaid-preview]")!;
    expect(overlay).not.toBeNull();
    expect(overlay.getAttribute("role")).toBe("dialog");
    expect(drawn(overlay)).toHaveLength(1);
    // The copy gets fresh ids, so it doesn't resolve its markers against the diagram behind it.
    expect(drawn(overlay)[0]!.getAttribute("id")).not.toBe(drawn(root)[0]!.getAttribute("id"));

    // The canvas fills the window and the fitted drawing is centred in it.
    const pan = overlay.querySelector<HTMLElement>(".pan-zoom-content")!;
    const canvas = pan.parentElement!;
    expect(canvas.clientWidth).toBe(400);
    const centered = "translate(0px, 150px) scale(1)";
    expect(pan.style.transform).toBe(centered);

    // The whole canvas is a drag surface, at the fitted size and once zoomed.
    canvas.setPointerCapture = () => {};
    const drag = (dx: number, dy: number) => {
      canvas.dispatchEvent(new MouseEvent("pointerdown", { button: 0, clientX: 100, clientY: 100, bubbles: true }));
      canvas.dispatchEvent(
        new MouseEvent("pointermove", { buttons: 1, clientX: 100 + dx, clientY: 100 + dy, bubbles: true }),
      );
      canvas.dispatchEvent(new MouseEvent("pointerup", { clientX: 100 + dx, clientY: 100 + dy, bubbles: true }));
    };
    drag(40, 30);
    expect(pan.style.transform).not.toBe(centered);

    // Double-click returns the panned fitted view to the centre.
    canvas.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
    expect(pan.style.transform).toBe(centered);

    // A plain wheel keeps scrolling the page; ⌘/Ctrl+wheel zooms.
    canvas.dispatchEvent(
      new WheelEvent("wheel", { deltaY: -120, clientX: 100, clientY: 100, bubbles: true, cancelable: true }),
    );
    expect(pan.style.transform).toBe(centered);
    canvas.dispatchEvent(
      new WheelEvent("wheel", {
        deltaY: -120,
        clientX: 100,
        clientY: 100,
        ctrlKey: true,
        bubbles: true,
        cancelable: true,
      }),
    );
    expect(pan.style.transform).not.toBe(centered);
    // One notch is a gentle step, so the wheel zooms continuously rather than in jumps.
    const zoom = Number(/scale\(([\d.]+)\)/.exec(pan.style.transform)?.[1]);
    expect(zoom).toBeGreaterThan(1);
    expect(zoom).toBeLessThan(1.3);

    // Zoomed in, a drag still pans.
    canvas.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
    canvas.dispatchEvent(
      new WheelEvent("wheel", {
        deltaY: -120,
        clientX: 100,
        clientY: 100,
        ctrlKey: true,
        bubbles: true,
        cancelable: true,
      }),
    );
    const zoomed = pan.style.transform;
    drag(40, 30);
    expect(pan.style.transform).not.toBe(zoomed);

    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    expect(document.querySelector("[data-mermaid-preview]")).toBeNull();
    expect(document.activeElement).toBe(button);
  });

  it("redraws the full-screen view when the diagram is redrawn behind it", async () => {
    const html = document.documentElement;
    const previous = html.dataset.colorTheme;
    try {
      html.dataset.colorTheme = "solarized-light";
      const root = preview(SEQ);
      await renderMermaidIn(root).done;
      root.querySelector<HTMLButtonElement>('[data-mermaid-tools] button[aria-label="Full screen"]')!.click();
      const overlay = document.querySelector<HTMLElement>("[data-mermaid-preview]")!;
      const pan = overlay.querySelector<HTMLElement>(".pan-zoom-content")!;
      const before = drawn(overlay)[0]!;
      pan.parentElement!.dispatchEvent(
        new WheelEvent("wheel", { deltaY: -120, ctrlKey: true, bubbles: true, cancelable: true }),
      );
      const zoomed = pan.style.transform;

      html.dataset.colorTheme = "solarized-dark";
      m.render.mockImplementationOnce(async (id: string) => ({ svg: `<svg id="${id}"><text>redrawn</text></svg>` }));
      await renderMermaidIn(root).done;
      const after = drawn(overlay)[0]!;
      expect(after).not.toBe(before);
      expect(after.textContent).toBe("redrawn");
      expect(overlay.querySelector(".mermaid-drawing")!.parentElement).toBe(pan);
      expect(pan.style.transform).toBe(zoomed);

      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
      html.dataset.colorTheme = "solarized-light";
      await renderMermaidIn(root).done;
      expect(document.querySelector("[data-mermaid-preview]")).toBeNull();
    } finally {
      if (previous === undefined) delete html.dataset.colorTheme;
      else html.dataset.colorTheme = previous;
    }
  });

  it("saves a diagram as a PNG through the file dialog", async () => {
    const context = { fillStyle: "", scale: vi.fn(), fillRect: vi.fn(), drawImage: vi.fn() };
    const getContext = vi
      .spyOn(HTMLCanvasElement.prototype, "getContext")
      .mockReturnValue(context as unknown as CanvasRenderingContext2D);
    const toDataURL = vi.spyOn(HTMLCanvasElement.prototype, "toDataURL").mockReturnValue("data:image/png;base64,AAAA");
    class FakeImage {
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      set src(_url: string) {
        queueMicrotask(() => this.onload?.());
      }
    }
    vi.stubGlobal("Image", FakeImage);
    files.save.mockResolvedValueOnce("/tmp/diagram.png");
    try {
      const root = preview(SEQ);
      await renderMermaidIn(root).done;
      root.querySelector<HTMLButtonElement>('[data-mermaid-tools] button[aria-label="Download image"]')!.click();

      await vi.waitFor(() => expect(backend.invokeLocal).toHaveBeenCalled());
      expect(backend.invokeLocal).toHaveBeenCalledWith("plugin_web_save_file", {
        path: "/tmp/diagram.png",
        base64: "AAAA",
      });
      expect(context.drawImage).toHaveBeenCalled();
      expect(files.save.mock.calls[0]![0]).toEqual(expect.objectContaining({ defaultPath: "mermaid-diagram.png" }));
    } finally {
      getContext.mockRestore();
      toDataURL.mockRestore();
      vi.unstubAllGlobals();
    }
  });
});
