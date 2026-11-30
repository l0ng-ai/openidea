// @vitest-environment jsdom
// @vitest-environment-options { "url": "http://localhost:3000/index.html", "runScripts": "dangerously" }
import { MDXProvider } from "@mdx-js/react";
import { Text } from "@codemirror/state";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { registerAction } from "@/platform/actions";
import type { ProjectInfo, Settings } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { MarkdownEditor, useMdxTabExecution } from "./MarkdownEditor";
import { useLiveMarkdown } from "./live";
import { type MdxFsAdapter, resolveAndBundleMdx, resolveMdxMediaBytes } from "./mdxCompiler";
import { createGuestDocsComponents, evaluateMdxBundle } from "./mdxGuest";
import { analyzeAndPreprocessMdx } from "./mdxStatic";
import type { MdxMediaPayload } from "./mdxTypes";
import { renderMarkdown } from "./render";

function createMemMdxFs(
  allowedRoots: readonly string[],
  files: Record<string, string>,
  images: Record<string, string> = {},
  media: Record<string, MdxMediaPayload> = {},
): MdxFsAdapter {
  return {
    allowedRoots,
    existsFile: async (p) =>
      Object.prototype.hasOwnProperty.call(files, p) ||
      Object.prototype.hasOwnProperty.call(images, p) ||
      Object.prototype.hasOwnProperty.call(media, p),
    readText: async (p) => {
      if (!Object.prototype.hasOwnProperty.call(files, p)) throw new Error(`Missing ${p}`);
      return files[p]!;
    },
    readImageDataUrl: async (p) => {
      if (!Object.prototype.hasOwnProperty.call(images, p)) throw new Error(`Missing image ${p}`);
      return images[p]!;
    },
    readMediaBytes: async (p) => {
      if (!Object.prototype.hasOwnProperty.call(media, p)) throw new Error(`Missing media ${p}`);
      return media[p]!;
    },
  };
}

describe("Static MDX safe preprocessor", () => {
  it("preserves exact line counts while stripping MDX comments/imports and rendering doc tags safely", () => {
    const src = [
      "---",
      'title: "Guide"',
      "---",
      "",
      "{/* multi-line",
      "    MDX comment */}",
      'import { Widget } from "./Widget";',
      "",
      "## Getting started",
      "",
      "<Steps>",
      '  <Step title="Install">',
      "    Run `pnpm install`.",
      "  </Step>",
      "</Steps>",
      "",
      '<Note title="Heads up">Static safe mode</Note>',
      "",
      "```tsx",
      'import { KeptInFence } from "./Fence";',
      "<KeptInFence />",
      "```",
    ].join("\n");

    const { markdownText, hasExecutableCode } = analyzeAndPreprocessMdx(src);
    expect(hasExecutableCode).toBe(true);
    // Exact line preservation keeps scroll-sync and Preview Only navigation aligned 1:1
    expect(markdownText.split("\n").length).toBe(src.split("\n").length);
    expect(markdownText).not.toContain("MDX comment");
    expect(markdownText).not.toContain("import { Widget }");
    expect(markdownText).toContain("import { KeptInFence }");

    const html = renderMarkdown(markdownText);
    expect(html).toContain('data-mdx-steps=""');
    expect(html).toContain('data-mdx-step-title=""');
    expect(html).toContain('data-mdx-callout="note"');
    expect(html).toContain("Heads up");
  });

  it("marks JSX component tags as executable while keeping pure Markdown prose non-executable", () => {
    const withDocTags = [
      "---",
      'title: "Overview"',
      "---",
      "",
      "<CardGroup cols={2}>",
      '  <Card title="Quickstart" href="/en/quickstart">',
      "    Start here.",
      "  </Card>",
      "</CardGroup>",
      "",
      "<Note>Documentation component tags can also run as live JSX.</Note>",
    ].join("\n");

    expect(analyzeAndPreprocessMdx(withDocTags).hasExecutableCode).toBe(true);

    const pureProse = [
      "---",
      'title: "Roadmap"',
      "---",
      "",
      "## Milestone 1",
      "",
      "Plain Markdown prose with `<InlineCode />` in backticks only.",
    ].join("\n");

    expect(analyzeAndPreprocessMdx(pureProse).hasExecutableCode).toBe(false);
  });

  it("does not read suffixed data attributes and recognizes export-star modules as executable MDX", () => {
    const src = [
      'export * from "./shared.mdx";',
      'export * as shared from "./shared.mdx";',
      "",
      '<Card title="Correct" data-title="Wrong" />',
      '<Note title="Also correct" data-title="Also wrong">Body</Note>',
    ].join("\n");

    const { markdownText, hasExecutableCode } = analyzeAndPreprocessMdx(src);
    expect(hasExecutableCode).toBe(true);
    expect(markdownText).not.toContain("export *");

    const root = document.createElement("div");
    root.innerHTML = renderMarkdown(markdownText);
    expect(root.querySelector("[data-mdx-card-title]")?.textContent).toBe("Correct");
    expect(root.querySelector("[data-mdx-callout-title]")?.textContent).toBe("Also correct");
  });

  it("normalizes self-closing JSX <video> tags and className attributes while keeping line counts intact", () => {
    const src = [
      "---",
      'title: "Agent resources"',
      "---",
      "",
      '<video controls className="w-full aspect-video rounded-xl" src="/videos/agent-resources-lifecycle.mp4" />',
      "",
      "## Mental model",
    ].join("\n");

    const { markdownText } = analyzeAndPreprocessMdx(src);
    expect(markdownText.split("\n").length).toBe(src.split("\n").length);

    const root = document.createElement("div");
    root.innerHTML = renderMarkdown(markdownText);
    const video = root.querySelector("video")!;
    expect(video).not.toBeNull();
    expect(video.getAttribute("src")).toBeNull();
    expect(video.dataset.src).toBe("/videos/agent-resources-lifecycle.mp4");
    expect(video.getAttribute("class")).toBe("w-full aspect-video rounded-xl");
    expect(root.querySelector("h2")?.textContent).toBe("Mental model");
  });
});

describe("Sandboxed MDX bundler and guest evaluation", () => {
  it("resolves relative TSX, MDX transclusion, docs root `/...`, tsconfig paths, node_modules, CSS, JSON, and custom Layout", async () => {
    const fs = createMemMdxFs(
      ["/repo"],
      {
        "/repo/docs/docs.json": "{}",
        "/repo/docs/snippets/Banner.jsx": `export const Banner = ({ label }) => <div data-testid="banner">{label}</div>;`,
        "/repo/tsconfig.json": `{
          // JSONC comments and trailing comma
          "compilerOptions": {
            "baseUrl": ".",
            "paths": {
              "@ui/*": ["packages/ui/*"],
            },
          },
        }`,
        "/repo/packages/ui/Counter.tsx": `
          import React from "react";
          import cfg from "./cfg.json";
          import "./counter.css";
          export function Counter({ value }: { value: number }) {
            return <span data-testid="counter">{cfg.tag}:{value}</span>;
          }
        `,
        "/repo/packages/ui/cfg.json": JSON.stringify({ tag: "CNT" }),
        "/repo/packages/ui/counter.css": ".cnt { font-weight: 700; }",
        "/repo/node_modules/@acme/badge/package.json": JSON.stringify({
          name: "@acme/badge",
          exports: { ".": { import: "./index.mjs" } },
        }),
        "/repo/node_modules/@acme/badge/index.mjs": `
          import { jsx } from "react/jsx-runtime";
          export const Pill = ({ text }) => jsx("b", { "data-testid": "pill", children: text });
        `,
        "/repo/docs/en/Child.mdx": "**Transcluded child paragraph**",
        "/repo/docs/en/WrapLayout.tsx": `
          export default function WrapLayout({ children }: { children?: React.ReactNode }) {
            return <section data-testid="custom-layout">{children}</section>;
          }
        `,
      },
      {
        "/repo/docs/en/diagram.svg": "data:image/svg+xml;base64,PHN2Zy8+",
      },
    );

    const entrySource = [
      "---",
      'title: "Full MDX Demo"',
      "---",
      'import WrapLayout from "./WrapLayout";',
      'import { Banner } from "/snippets/Banner.jsx";',
      'import { Counter } from "@ui/Counter";',
      'import { Pill } from "@acme/badge";',
      'import Child from "./Child.mdx";',
      'import diagram from "./diagram.svg";',
      "",
      "export default WrapLayout;",
      "",
      "# {frontmatter.title}",
      "",
      '<Banner label="Docs root import" />',
      "<Counter value={42} />",
      '<Pill text="From node_modules" />',
      "<Child />",
      '<img data-testid="svg-img" src={diagram} alt="diagram" />',
    ].join("\n");

    const bundle = await resolveAndBundleMdx({
      sourceText: entrySource,
      entryPath: "/repo/docs/en/guide.mdx",
      fs,
    });

    expect(bundle.dependencyCount).toBe(8);
    const evaluated = evaluateMdxBundle(bundle, document);
    expect(evaluated.Component).toBeTypeOf("function");
    expect(evaluated.styles).toEqual([{ id: "/repo/packages/ui/counter.css", cssText: ".cnt { font-weight: 700; }" }]);

    const guestComponents = createGuestDocsComponents({ onOpenLink: () => {} });
    const Comp = evaluated.Component!;
    const hostDiv = document.createElement("div");
    document.body.appendChild(hostDiv);
    const root = createRoot(hostDiv);
    act(() => {
      root.render(
        <MDXProvider components={guestComponents}>
          <Comp components={guestComponents} />
        </MDXProvider>,
      );
    });

    expect(hostDiv.querySelector('[data-testid="custom-layout"]')).not.toBeNull();
    expect(hostDiv.querySelector("h1")?.textContent).toBe("Full MDX Demo");
    expect(hostDiv.querySelector('[data-testid="banner"]')?.textContent).toBe("Docs root import");
    expect(hostDiv.querySelector('[data-testid="counter"]')?.textContent).toBe("CNT:42");
    expect(hostDiv.querySelector('[data-testid="pill"]')?.textContent).toBe("From node_modules");
    expect(hostDiv.textContent).toContain("Transcluded child paragraph");
    expect(hostDiv.querySelector('[data-testid="svg-img"]')?.getAttribute("src")).toBe(
      "data:image/svg+xml;base64,PHN2Zy8+",
    );

    act(() => root.unmount());
    hostDiv.remove();
  });

  it("supports Mintlify-style snippets using ambient useState/useEffect without React imports and auto-loads docs-root CSS", async () => {
    const fs = createMemMdxFs(["/repo"], {
      "/repo/docs/docs.json": "{}",
      "/repo/docs/home.css": ".oi-mk { background: rgb(12, 12, 16); }",
      "/repo/docs/snippets/marketplace.jsx": `
        // Self-contained snippet: no import { useState, useEffect } from "react"
        export const Marketplace = ({ lang = "en" }) => {
          const [query, setQuery] = useState("initial");
          useEffect(() => {
            setQuery("ready-" + lang);
          }, [lang]);
          return <div className="oi-mk" data-testid="marketplace">{query}</div>;
        };
      `,
    });

    const bundle = await resolveAndBundleMdx({
      sourceText: [
        "---",
        'title: "Plugin Marketplace"',
        'mode: "custom"',
        "---",
        'import { Marketplace } from "/snippets/marketplace.jsx";',
        "",
        '<Marketplace lang="en" />',
      ].join("\n"),
      entryPath: "/repo/docs/plugins.mdx",
      fs,
    });

    expect(bundle.globalStyles).toEqual([
      { id: "/repo/docs/home.css", cssText: ".oi-mk { background: rgb(12, 12, 16); }" },
    ]);

    const evaluated = evaluateMdxBundle(bundle, document);
    expect(evaluated.styles.some((s) => s.id === "/repo/docs/home.css")).toBe(true);

    const guestComponents = createGuestDocsComponents({ onOpenLink: () => {} });
    const Comp = evaluated.Component!;
    const hostDiv = document.createElement("div");
    document.body.appendChild(hostDiv);
    const root = createRoot(hostDiv);
    act(() => {
      root.render(
        <MDXProvider components={guestComponents}>
          <Comp components={guestComponents} />
        </MDXProvider>,
      );
    });

    expect(hostDiv.querySelector('[data-testid="marketplace"]')?.textContent).toBe("ready-en");
    act(() => root.unmount());
    hostDiv.remove();
  });

  it("renders fenced mermaid diagrams and resolves docs-root <video> and imported media in the sandbox guest", async () => {
    const mp4Bytes = new Uint8Array([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70]);
    const fs = createMemMdxFs(
      ["/repo"],
      { "/repo/docs/docs.json": "{}" },
      {},
      {
        "/repo/docs/videos/agent-resources-lifecycle.mp4": { bytes: mp4Bytes, mime: "video/mp4" },
        "/repo/docs/en/guide/clip.webm": { bytes: mp4Bytes, mime: "video/webm" },
      },
    );

    const entryPath = "/repo/docs/en/guide/agent-resources.mdx";
    const bundle = await resolveAndBundleMdx({
      sourceText: [
        'import clip from "./clip.webm";',
        "",
        '<video data-testid="hero-video" controls className="w-full aspect-video rounded-xl" src="/videos/agent-resources-lifecycle.mp4" />',
        '<video data-testid="imported-video" controls src={clip} />',
        "",
        "```mermaid",
        "flowchart LR",
        "  Host --> MCP",
        "```",
      ].join("\n"),
      entryPath,
      fs,
    });

    const evaluated = evaluateMdxBundle(bundle, document);
    const guestComponents = createGuestDocsComponents({
      onOpenLink: () => {},
      resolveMedia: (src) => resolveMdxMediaBytes(fs, entryPath, src),
      renderMermaid: async (source) => ({
        svg: `<svg data-testid="mermaid-svg"><text>${source.includes("Host --> MCP") ? "Host-MCP" : "other"}</text></svg>`,
        width: 420,
      }),
    });

    const Comp = evaluated.Component!;
    const hostDiv = document.createElement("div");
    document.body.appendChild(hostDiv);
    const root = createRoot(hostDiv);
    await act(async () => {
      root.render(
        <MDXProvider components={guestComponents}>
          <Comp components={guestComponents} />
        </MDXProvider>,
      );
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });

    const heroVideo = hostDiv.querySelector<HTMLVideoElement>('[data-testid="hero-video"]');
    expect(heroVideo).not.toBeNull();
    expect(heroVideo?.getAttribute("src")).toMatch(/^blob:/);
    expect(heroVideo?.getAttribute("preload")).toBe("metadata");

    const importedVideo = hostDiv.querySelector<HTMLVideoElement>('[data-testid="imported-video"]');
    expect(importedVideo?.getAttribute("src")).toMatch(/^blob:/);

    const mermaidOut = hostDiv.querySelector('[data-mdx-mermaid="ok"]');
    expect(mermaidOut).not.toBeNull();
    expect(mermaidOut?.querySelector('[data-testid="mermaid-svg"]')?.textContent).toBe("Host-MCP");

    act(() => root.unmount());
    hostDiv.remove();
  });

  it("rejects imports escaping outside the workspace root", async () => {
    const fs = createMemMdxFs(["/repo/sub"], { "/repo/secret.ts": "export const s = 1;" });
    await expect(
      resolveAndBundleMdx({
        sourceText: 'import { s } from "../../secret";\n\n{s}',
        entryPath: "/repo/sub/doc.mdx",
        fs,
      }),
    ).rejects.toMatchObject({ kind: "module" });
  });
});

describe("Dynamic execution opt-in and Restricted Mode in MarkdownEditor", () => {
  afterEach(() => {
    useProject.setState({ project: null, settings: null });
    useLiveMarkdown.setState({});
    useMdxTabExecution.setState({ byTab: {} });
  });

  it("shows Trust Project instead of running JSX when the project is in Restricted Mode", () => {
    const trustSpy = vi.fn();
    const unregister = registerAction({
      id: "project.trust",
      title: "Trust Project",
      category: "Project",
      run: trustSpy,
    });
    try {
      useProject.setState({
        project: { root: "/p", trusted: false } as ProjectInfo,
        settings: { languages: { markdown: { mdxExecution: "trusted" } } } as Settings,
      });
      useLiveMarkdown.setState({
        "/p/demo.mdx": {
          text: Text.of(['import { Counter } from "./Counter";', "", "# Restricted MDX", "", "<Counter />"]),
          topLine: 0,
          sourceAtEnd: false,
          scrollSeq: 0,
          caretLine: 0,
          caretSeq: 0,
          previewTop: 0,
          fontZoom: 0,
          find: null,
          editorSelection: "",
        },
      });

      render(
        <MarkdownEditor path="/p/demo.mdx" tabId="tab-restricted">
          <div>editor</div>
        </MarkdownEditor>,
      );

      expect(
        screen.getByText("Restricted Mode: trust the project to run JSX components in MDX preview."),
      ).toBeInTheDocument();
      expect(screen.queryByRole("button", { name: "Run JSX" })).toBeNull();

      fireEvent.click(screen.getByRole("button", { name: "Trust Project" }));
      expect(trustSpy).toHaveBeenCalledTimes(1);
    } finally {
      unregister();
    }
  });

  it("renders static MDX first and offers Run JSX opt-in in trusted projects when policy is ask", async () => {
    useProject.setState({
      project: { root: "/p", trusted: true } as ProjectInfo,
      settings: { languages: { markdown: { mdxExecution: "ask" } } } as Settings,
    });
    useLiveMarkdown.setState({
      "/p/interactive.mdx": {
        text: Text.of(["export const n = 3;", "", "# Interactive MDX", "", "<Note>Safe preview</Note>", "", "{n * 2}"]),
        topLine: 0,
        sourceAtEnd: false,
        scrollSeq: 0,
        caretLine: 0,
        caretSeq: 0,
        previewTop: 0,
        fontZoom: 0,
        find: null,
        editorSelection: "",
      },
    });

    render(
      <MarkdownEditor path="/p/interactive.mdx" tabId="tab-ask">
        <div>editor</div>
      </MarkdownEditor>,
    );

    expect(screen.getByText("This MDX file contains JSX components or imports.")).toBeInTheDocument();
    expect(screen.getByText("Safe preview")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Run JSX" }));
    expect(await screen.findByText("Running JSX in sandbox")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Safe Mode" }));
    expect(screen.getByText("This MDX file contains JSX components or imports.")).toBeInTheDocument();
  });

  it("shows the Run JSX button on documentation .mdx files (<CardGroup>, <Note>) and plain prose .mdx files", () => {
    useProject.setState({
      project: { root: "/p", trusted: true } as ProjectInfo,
      settings: { languages: { markdown: { mdxExecution: "ask" } } } as Settings,
    });
    useLiveMarkdown.setState({
      "/p/introduction.mdx": {
        text: Text.of([
          "---",
          'title: "Introduction"',
          "---",
          "",
          '<CardGroup cols={2}><Card title="Install" /></CardGroup>',
        ]),
        topLine: 0,
        sourceAtEnd: false,
        scrollSeq: 0,
        caretLine: 0,
        caretSeq: 0,
        previewTop: 0,
        fontZoom: 0,
        find: null,
        editorSelection: "",
      },
      "/p/roadmap.mdx": {
        text: Text.of(["---", 'title: "Roadmap"', "---", "", "## Milestone 1"]),
        topLine: 0,
        sourceAtEnd: false,
        scrollSeq: 0,
        caretLine: 0,
        caretSeq: 0,
        previewTop: 0,
        fontZoom: 0,
        find: null,
        editorSelection: "",
      },
    });

    const { unmount } = render(
      <MarkdownEditor path="/p/introduction.mdx" tabId="tab-intro">
        <div>editor</div>
      </MarkdownEditor>,
    );
    expect(screen.getByRole("button", { name: "Run JSX" })).toBeInTheDocument();
    unmount();

    render(
      <MarkdownEditor path="/p/roadmap.mdx" tabId="tab-roadmap">
        <div>editor</div>
      </MarkdownEditor>,
    );
    expect(screen.getByRole("button", { name: "Run JSX" })).toBeInTheDocument();
  });

  it("keeps virtual Git revision .mdx tabs in Safe Static Mode even when mdxExecution is trusted", () => {
    const revPayload = Array.from(
      new TextEncoder().encode(JSON.stringify({ repo: "/p", revision: "HEAD", path: "docs/guide.mdx" })),
      (b) => b.toString(16).padStart(2, "0"),
    ).join("");
    const revUri = `git-revision:${revPayload}/guide.mdx`;

    useProject.setState({
      project: { root: "/p", trusted: true } as ProjectInfo,
      settings: { languages: { markdown: { mdxExecution: "trusted" } } } as Settings,
    });
    useLiveMarkdown.setState({
      [revUri]: {
        text: Text.of([
          'import { Widget } from "./Widget";',
          "",
          '<Note title="Arrow -> Note">Historical revision</Note>',
          "",
          "<Widget />",
        ]),
        topLine: 0,
        sourceAtEnd: false,
        scrollSeq: 0,
        caretLine: 0,
        caretSeq: 0,
        previewTop: 0,
        fontZoom: 0,
        find: null,
        editorSelection: "",
      },
    });

    render(
      <MarkdownEditor path={revUri} tabId="tab-git-rev">
        <div>editor</div>
      </MarkdownEditor>,
    );

    expect(screen.getByText("Arrow -> Note")).toBeInTheDocument();
    expect(screen.getByText("Historical revision")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Run JSX" })).toBeNull();
    expect(screen.queryByText("Running JSX in sandbox")).toBeNull();
  });
});
