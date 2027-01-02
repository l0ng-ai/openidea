// @vitest-environment jsdom
// @vitest-environment-options { "url": "http://localhost:3000/index.html", "runScripts": "dangerously" }
import { MDXProvider } from "@mdx-js/react";
import { Text } from "@codemirror/state";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { registerAction } from "@/platform/actions";
import { commands, emitLocalIdeEvent, type ProjectInfo, type Settings, type TrustStatus } from "@/platform/ipc";
import { installKeyboardDispatcher, useKeymap } from "@/platform/keymap";
import * as openUrlModule from "@/platform/openUrl";
import { usePlatform } from "@/platform/platformInfo";
import { useProject } from "@/platform/project";
import { MDX_FRAME_CSP, MDX_FRAME_HOST_PATH, SANDBOX_FRAME_TAG } from "@/platform/sandboxFrame";
import { FRAME_CSP } from "@/features/plugins/views/frame";
import { MarkdownEditor, setMdxTabExecution, useMdxTabExecution } from "./MarkdownEditor";
import { MdxLivePreview } from "./MdxLivePreview";
import { useLiveMarkdown } from "./live";
import {
  type MdxFsAdapter,
  resolveAndBundleMdx,
  resolveMdxImageDataUrl,
  resolveMdxMediaBytes,
  resolveMdxWorkspaceLink,
} from "./mdxCompiler";
import { createGuestDocsComponents, evaluateMdxBundle } from "./mdxGuest";
import { analyzeAndPreprocessMdx } from "./mdxStatic";
import { MDX_FRAME_TAG, type MdxMediaPayload } from "./mdxTypes";
import { renderMarkdown } from "./render";

function createMemMdxFs(
  allowedRoots: readonly string[],
  files: Record<string, string>,
  images: Record<string, string> = {},
  media: Record<string, MdxMediaPayload> = {},
  symlinks: Record<string, string> = {},
): MdxFsAdapter {
  const realpath = async (p: string): Promise<string | null> => {
    for (const [link, target] of Object.entries(symlinks)) {
      if (p === link) return target;
      if (p.startsWith(`${link}/`)) return `${target}${p.slice(link.length)}`;
    }
    return p;
  };
  return {
    allowedRoots,
    realpath,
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

  it("strips a comment with another one in it", () => {
    const src = "{/* Text {/* note *//*/}\n\nMore */}\n\nLive {/* a */} text";
    expect(analyzeAndPreprocessMdx(src).markdownText).toBe("\n\n\n\nLive  text");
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
  it("reserves literal and generated heading anchors in document order", async () => {
    const bundle = await resolveAndBundleMdx({
      sourceText: "## Setup\n\n## Setup-1\n\n## Setup",
      entryPath: "/repo/guide.mdx",
      fs: createMemMdxFs(["/repo"], {}),
    });
    const Component = evaluateMdxBundle(bundle, document).Component!;
    const { container } = render(<Component />);
    expect([...container.querySelectorAll("h2")].map((heading) => heading.id)).toEqual([
      "user-content-setup",
      "user-content-setup-1",
      "user-content-setup-2",
    ]);
  });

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

    const guestComponents = createGuestDocsComponents({});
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

    const guestComponents = createGuestDocsComponents({});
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

  it("rejects symlinks resolving outside allowed roots for imports, assets, media, and workspace links", async () => {
    const mp4Bytes = new Uint8Array([0x00, 0x00, 0x00, 0x18]);
    const fs = createMemMdxFs(
      ["/repo"],
      {
        "/repo/leak.ts": "export const s = 'secret';",
        "/repo/docs/leak.mdx": "# Secret",
      },
      { "/repo/img.png": "data:image/png;base64,AAAA" },
      { "/repo/clip.mp4": { bytes: mp4Bytes, mime: "video/mp4" } },
      {
        "/repo/leak.ts": "/outside/secret.ts",
        "/repo/docs/leak.mdx": "/outside/secret.mdx",
        "/repo/img.png": "/outside/secret.png",
        "/repo/clip.mp4": "/outside/secret.mp4",
      },
    );

    await expect(
      resolveAndBundleMdx({
        sourceText: 'import { s } from "./leak";\n\n{s}',
        entryPath: "/repo/doc.mdx",
        fs,
      }),
    ).rejects.toMatchObject({ kind: "module" });

    expect(await resolveMdxImageDataUrl(fs, "/repo/doc.mdx", "./img.png")).toBeNull();
    expect(await resolveMdxMediaBytes(fs, "/repo/doc.mdx", "./clip.mp4")).toBeNull();
    expect(await resolveMdxWorkspaceLink(fs, "/repo/docs/guide.mdx", "./leak.mdx")).toBeNull();
  });

  it("requires package exports targets to stay inside their package directory (lexically and canonically)", async () => {
    const fs = createMemMdxFs(
      ["/repo", "/other-root"],
      {
        "/repo/node_modules/escape-lex/package.json": JSON.stringify({
          name: "escape-lex",
          exports: { ".": "../../secret.ts" },
        }),
        "/repo/secret.ts": "export const secret = 1;",
        "/repo/node_modules/escape-sym/package.json": JSON.stringify({
          name: "escape-sym",
          exports: { ".": "./index.js" },
        }),
        "/repo/node_modules/escape-sym/index.js": "export const secret = 2;",
      },
      {},
      {},
      {
        "/repo/node_modules/escape-sym/index.js": "/other-root/secret.js",
      },
    );

    await expect(
      resolveAndBundleMdx({
        sourceText: 'import { secret } from "escape-lex";\n\n{secret}',
        entryPath: "/repo/doc.mdx",
        fs,
      }),
    ).rejects.toMatchObject({ kind: "module" });

    await expect(
      resolveAndBundleMdx({
        sourceText: 'import { secret } from "escape-sym";\n\n{secret}',
        entryPath: "/repo/doc.mdx",
        fs,
      }),
    ).rejects.toMatchObject({ kind: "module" });
  });
});

describe("Guest-to-host bridge security and frame CSP separation", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    useProject.setState({ project: null, settings: null });
  });

  it("keeps blob: scoped to MDX_FRAME_CSP and off plugin FRAME_CSP", () => {
    expect(FRAME_CSP).not.toContain("blob:");
    expect(MDX_FRAME_CSP).toContain("img-src data: blob:");
    expect(MDX_FRAME_CSP).toContain("media-src data: blob:");
    expect(MDX_FRAME_HOST_PATH).toBe(".mdx-frame");
  });

  it("confirms external links in a host dialog, uses a per-document MessagePort with single-use clickIds, and drops out-of-root asset fallbacks", async () => {
    const openSpy = vi.spyOn(openUrlModule, "openExternalUrl").mockResolvedValue();
    useProject.setState({ project: { root: "/repo", trusted: true } as ProjectInfo });

    render(<MdxLivePreview path="/repo/docs/guide.mdx" text="# Hello" fontSize={14} onExitLive={() => {}} />);

    const iframe = screen.getByTitle("MDX preview") as HTMLIFrameElement;
    const srcDoc = iframe.getAttribute("srcdoc") ?? "";
    const nonceMatch = /__OPENIDEA_MDX_NONCE__="([0-9a-f]+)"/.exec(srcDoc);
    expect(nonceMatch).not.toBeNull();
    const initialNonce = nonceMatch![1]!;

    const windowPosted: Array<{ msg: unknown; transfer?: Transferable[] }> = [];
    const fakeFrameWin = {
      postMessage: (msg: unknown, _origin?: string, transfer?: Transferable[]) => {
        windowPosted.push({ msg, transfer });
      },
    } as unknown as Window;
    Object.defineProperty(iframe, "contentWindow", { value: fakeFrameWin, configurable: true });

    // Complete one-time bootstrap handshake to receive the private MessagePort.
    act(() => {
      window.dispatchEvent(
        new MessageEvent("message", {
          source: fakeFrameWin,
          data: { tag: MDX_FRAME_TAG, nonce: "wrong-nonce", op: "guestHello" },
        }),
      );
    });
    expect(windowPosted.some((p) => (p.msg as { op?: unknown })?.op === "connect")).toBe(false);

    act(() => {
      window.dispatchEvent(
        new MessageEvent("message", {
          source: fakeFrameWin,
          data: { tag: MDX_FRAME_TAG, nonce: initialNonce, op: "guestHello" },
        }),
      );
    });
    const connectCall = windowPosted.find((p) => (p.msg as { op?: unknown })?.op === "connect");
    expect(connectCall).toBeDefined();
    const guestPort = connectCall!.transfer?.[0] as MessagePort;
    expect(guestPort).toBeDefined();
    const portReplies: unknown[] = [];
    guestPort.onmessage = (ev) => portReplies.push(ev.data);
    guestPort.start();

    // 1. Direct window.postMessage openLink is ignored even after a frame pointer event.
    fireEvent.pointerDown(iframe);
    act(() => {
      window.dispatchEvent(
        new MessageEvent("message", {
          source: fakeFrameWin,
          data: {
            tag: MDX_FRAME_TAG,
            nonce: initialNonce,
            op: "openLink",
            href: "https://evil.example/direct",
            clickId: 99,
          },
        }),
      );
    });
    expect(screen.queryByRole("dialog", { name: "Open External Link?" })).toBeNull();
    expect(openSpy).not.toHaveBeenCalled();

    // 2. Unsolicited external link over the port without pointer in/on the frame is ignored.
    fireEvent.pointerLeave(iframe);
    fireEvent.pointerDown(document.body);
    await act(async () => {
      guestPort.postMessage({
        tag: MDX_FRAME_TAG,
        op: "openLink",
        href: "https://evil.example/unsolicited",
        clickId: 1,
      });
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(screen.queryByRole("dialog", { name: "Open External Link?" })).toBeNull();
    expect(openSpy).not.toHaveBeenCalled();

    // 3. External link after a frame pointer event opens confirmation showing parsed scheme+host prominently.
    const spoofedUrl = "https://trusted.com@evil.example/docs?q=1";
    // The pointer over the frame without it having the focus is no click of the user's.
    fireEvent.pointerEnter(iframe);
    await act(async () => {
      guestPort.postMessage({ tag: MDX_FRAME_TAG, op: "openLink", href: "https://evil.example/hover", clickId: 50 });
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(screen.queryByRole("dialog", { name: "Open External Link?" })).toBeNull();

    // A real click in the frame also gives it the focus.
    act(() => iframe.focus());
    fireEvent.pointerDown(iframe);
    guestPort.postMessage({ tag: MDX_FRAME_TAG, op: "openLink", href: spoofedUrl, clickId: 2 });
    expect(await screen.findByRole("dialog", { name: "Open External Link?" })).toBeInTheDocument();
    expect(screen.getByTestId("mdx-external-link-destination")).toHaveTextContent("https://evil.example");
    expect(screen.getByTestId("mdx-external-link-full")).toHaveTextContent(spoofedUrl);
    expect(openSpy).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("dialog", { name: "Open External Link?" })).toBeNull();
    expect(openSpy).not.toHaveBeenCalled();

    // Replaying the same clickId even with a new pointer event is ignored (single-use per click).
    fireEvent.pointerDown(iframe);
    await act(async () => {
      guestPort.postMessage({ tag: MDX_FRAME_TAG, op: "openLink", href: spoofedUrl, clickId: 2 });
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(screen.queryByRole("dialog", { name: "Open External Link?" })).toBeNull();

    // Fresh clickId after a fresh frame pointer event opens confirmation; confirming calls openExternalUrl.
    fireEvent.pointerDown(iframe);
    guestPort.postMessage({ tag: MDX_FRAME_TAG, op: "openLink", href: "https://example.com/docs", clickId: 3 });
    expect(await screen.findByRole("dialog", { name: "Open External Link?" })).toBeInTheDocument();
    expect(screen.getByTestId("mdx-external-link-destination")).toHaveTextContent("https://example.com");
    fireEvent.click(screen.getByRole("button", { name: "Open" }));
    expect(openSpy).toHaveBeenCalledWith("https://example.com/docs");

    // 4. Out-of-root resolveImage / resolveMedia requests return null instead of falling back to resolveLink.
    portReplies.length = 0;
    guestPort.postMessage({ tag: MDX_FRAME_TAG, op: "resolveImage", reqId: 7, src: "file:///etc/secret.png" });
    guestPort.postMessage({ tag: MDX_FRAME_TAG, op: "resolveMedia", reqId: 8, src: "../../outside.mp4" });
    await waitFor(() => {
      expect(portReplies).toContainEqual({ tag: MDX_FRAME_TAG, op: "imageResolved", reqId: 7, dataUrl: null });
      expect(portReplies).toContainEqual({
        tag: MDX_FRAME_TAG,
        op: "mediaResolved",
        reqId: 8,
        bytes: null,
        mime: null,
      });
    });

    // 4b. Forwarded navigation shortcuts over the MessagePort invoke allowed actions (Back/Forward).
    const prevOs = usePlatform.getState().os;
    const prevKeymap = useKeymap.getState();
    const backSpy = vi.fn();
    const forwardSpy = vi.fn();
    usePlatform.setState({ os: "macos" });
    useKeymap.setState({ preset: "intellij-macos", overrides: {}, extensions: {} });
    const offBack = registerAction({ id: "navigate.back", title: "Back", category: "Navigate", run: backSpy });
    const offForward = registerAction({
      id: "navigate.forward",
      title: "Forward",
      category: "Navigate",
      run: forwardSpy,
    });
    const offDispatcher = installKeyboardDispatcher(window);
    try {
      // A key the guest posts while the frame doesn't have the focus is not the user's.
      const outside = document.body.appendChild(document.createElement("button"));
      act(() => outside.focus());
      await act(async () => {
        guestPort.postMessage({
          tag: MDX_FRAME_TAG,
          op: "keydown",
          key: "ArrowLeft",
          code: "ArrowLeft",
          metaKey: true,
          altKey: true,
          ctrlKey: false,
          shiftKey: false,
        });
        await new Promise((r) => setTimeout(r, 20));
      });
      expect(backSpy).not.toHaveBeenCalled();
      outside.remove();
      act(() => iframe.focus());
      guestPort.postMessage({
        tag: MDX_FRAME_TAG,
        op: "keydown",
        key: "ArrowLeft",
        code: "ArrowLeft",
        metaKey: true,
        altKey: true,
        ctrlKey: false,
        shiftKey: false,
      });
      guestPort.postMessage({
        tag: MDX_FRAME_TAG,
        op: "keydown",
        key: "ArrowRight",
        code: "ArrowRight",
        metaKey: true,
        altKey: true,
        ctrlKey: false,
        shiftKey: false,
      });
      await waitFor(() => {
        expect(backSpy).toHaveBeenCalledTimes(1);
        expect(forwardSpy).toHaveBeenCalledTimes(1);
      });
    } finally {
      offDispatcher();
      offBack();
      offForward();
      usePlatform.setState({ os: prevOs });
      useKeymap.setState(prevKeymap);
    }

    // 5. Reloading the host frame closes the previous MessagePort and rotates the bootstrap nonce.
    windowPosted.length = 0;
    act(() => {
      window.dispatchEvent(
        new MessageEvent("message", {
          source: fakeFrameWin,
          data: { tag: SANDBOX_FRAME_TAG, ready: true },
        }),
      );
    });
    const docMsg = windowPosted.find((m) =>
      Boolean(m.msg && typeof m.msg === "object" && (m.msg as { tag?: unknown }).tag === SANDBOX_FRAME_TAG),
    );
    expect(docMsg).toBeDefined();
    const nextNonceMatch = /__OPENIDEA_MDX_NONCE__="([0-9a-f]+)"/.exec((docMsg!.msg as { document: string }).document);
    expect(nextNonceMatch).not.toBeNull();
    expect(nextNonceMatch![1]).not.toBe(initialNonce);

    // Old port messages are now ignored after frame reload.
    fireEvent.pointerDown(iframe);
    await act(async () => {
      guestPort.postMessage({ tag: MDX_FRAME_TAG, op: "openLink", href: "https://stale.example", clickId: 4 });
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(screen.queryByRole("dialog", { name: "Open External Link?" })).toBeNull();
    guestPort.close();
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

  it("checks the owning project's trust in a multi-project window before auto-running MDX", async () => {
    const trustStatusSpy = vi.spyOn(commands, "projectTrustStatus").mockImplementation(async (root: string) => ({
      status: "ok",
      data: { root, trusted: root === "/ws/trusted-app", decided: true },
    }));
    try {
      useProject.setState({
        project: {
          root: "/ws",
          trusted: true,
          workspace: { name: "ws", projects: ["/ws/trusted-app", "/ws/untrusted-lib"] },
        } as ProjectInfo,
        settings: { languages: { markdown: { mdxExecution: "trusted" } } } as Settings,
      });
      useLiveMarkdown.setState({
        "/ws/untrusted-lib/guide.mdx": {
          text: Text.of(['import { Widget } from "./Widget";', "", "# Untrusted Member", "", "<Widget />"]),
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
        "/ws/trusted-app/guide.mdx": {
          text: Text.of(['import { Widget } from "./Widget";', "", "# Trusted Member", "", "<Widget />"]),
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
        <MarkdownEditor path="/ws/untrusted-lib/guide.mdx" tabId="tab-untrusted-member">
          <div>editor</div>
        </MarkdownEditor>,
      );

      expect(
        await screen.findByText("Restricted Mode: trust the project to run JSX components in MDX preview."),
      ).toBeInTheDocument();
      expect(screen.queryByText("Running JSX in sandbox")).toBeNull();
      expect(screen.queryByRole("button", { name: "Run JSX" })).toBeNull();
      expect(trustStatusSpy).toHaveBeenCalledWith("/ws/untrusted-lib");
      unmount();

      render(
        <MarkdownEditor path="/ws/trusted-app/guide.mdx" tabId="tab-trusted-member">
          <div>editor</div>
        </MarkdownEditor>,
      );

      expect(await screen.findByText("Running JSX in sandbox")).toBeInTheDocument();
      expect(trustStatusSpy).toHaveBeenCalledWith("/ws/trusted-app");
    } finally {
      trustStatusSpy.mockRestore();
    }
  });

  it("blocks both auto and manual Run JSX while owning project trust is checking or rechecking, and drops stale responses", async () => {
    const resolvers: Array<(res: { status: "ok"; data: TrustStatus }) => void> = [];
    const trustStatusSpy = vi.spyOn(commands, "projectTrustStatus").mockImplementation(
      () =>
        new Promise((resolve) => {
          resolvers.push(resolve);
        }),
    );
    try {
      useProject.setState({
        project: {
          root: "/ws",
          trusted: true,
          workspace: { name: "ws", projects: ["/ws/member-a", "/ws/member-b"] },
        } as ProjectInfo,
        settings: { languages: { markdown: { mdxExecution: "ask" } } } as Settings,
      });
      useLiveMarkdown.setState({
        "/ws/member-b/guide.mdx": {
          text: Text.of(['import { Widget } from "./Widget";', "", "# Member B", "", "<Widget />"]),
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
      // Pre-set manual "run" choice for this tab to ensure pending lookup still blocks guest mount.
      setMdxTabExecution("tab-pending-member", "run");

      render(
        <MarkdownEditor path="/ws/member-b/guide.mdx" tabId="tab-pending-member">
          <div>editor</div>
        </MarkdownEditor>,
      );

      // While lookup #1 is pending, neither Run JSX button nor live sandbox mounts.
      expect(resolvers).toHaveLength(1);
      expect(screen.queryByText("Running JSX in sandbox")).toBeNull();
      expect(screen.queryByRole("button", { name: "Run JSX" })).toBeNull();

      // Lookup #1 resolves trusted -> live sandbox now mounts.
      await act(async () => {
        resolvers[0]!({ status: "ok", data: { root: "/ws/member-b", trusted: true, decided: true } });
      });
      expect(await screen.findByText("Running JSX in sandbox")).toBeInTheDocument();

      // Trigger trust change -> recheck #2 starts; previous "trusted" state must immediately drop while checking.
      act(() => {
        emitLocalIdeEvent({ type: "projectTrustChanged", root: "/ws/member-b", trusted: false });
      });
      expect(resolvers).toHaveLength(2);
      expect(screen.queryByText("Running JSX in sandbox")).toBeNull();
      expect(screen.queryByRole("button", { name: "Run JSX" })).toBeNull();

      // Trigger another trust change (#3) before #2 finishes, then resolve #2 as trusted (stale) and #3 as untrusted.
      act(() => {
        emitLocalIdeEvent({ type: "projectTrustChanged", root: "/ws/member-b", trusted: false });
      });
      expect(resolvers).toHaveLength(3);

      await act(async () => {
        // Stale response #2 must be dropped.
        resolvers[1]!({ status: "ok", data: { root: "/ws/member-b", trusted: true, decided: true } });
      });
      expect(screen.queryByText("Running JSX in sandbox")).toBeNull();

      await act(async () => {
        resolvers[2]!({ status: "ok", data: { root: "/ws/member-b", trusted: false, decided: true } });
      });
      expect(
        await screen.findByText("Restricted Mode: trust the project to run JSX components in MDX preview."),
      ).toBeInTheDocument();
      expect(screen.queryByText("Running JSX in sandbox")).toBeNull();
    } finally {
      trustStatusSpy.mockRestore();
    }
  });

  it("blocks manual Run JSX when a file's owner trust is unknown (outside project roots) and guards Trust Project against stale rechecks", async () => {
    useProject.setState({
      project: { root: "/p", trusted: true } as ProjectInfo,
      settings: { languages: { markdown: { mdxExecution: "ask" } } } as Settings,
    });
    useLiveMarkdown.setState({
      "/outside/loose.mdx": {
        text: Text.of(['import { Widget } from "./Widget";', "", "# Loose File", "", "<Widget />"]),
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
    setMdxTabExecution("tab-loose", "run");

    const { unmount } = render(
      <MarkdownEditor path="/outside/loose.mdx" tabId="tab-loose">
        <div>editor</div>
      </MarkdownEditor>,
    );
    expect(screen.queryByText("Running JSX in sandbox")).toBeNull();
    expect(screen.queryByRole("button", { name: "Run JSX" })).toBeNull();
    expect(
      screen.getByText("Restricted Mode: trust the project to run JSX components in MDX preview."),
    ).toBeInTheDocument();
    unmount();

    // Verify Trust Project on an attached member respects the shared sequence guard.
    let resolveSet!: (v: { status: "ok"; data: null }) => void;
    const statusResolvers: Array<(v: { status: "ok"; data: TrustStatus }) => void> = [];
    const trustSetSpy = vi
      .spyOn(commands, "projectTrustSet")
      .mockImplementation(() => new Promise((resolve) => (resolveSet = resolve)));
    const trustStatusSpy = vi
      .spyOn(commands, "projectTrustStatus")
      .mockImplementation(() => new Promise((resolve) => statusResolvers.push(resolve)));

    try {
      useProject.setState({
        project: {
          root: "/ws",
          trusted: true,
          workspace: { name: "ws", projects: ["/ws/a", "/ws/b"] },
        } as ProjectInfo,
        settings: { languages: { markdown: { mdxExecution: "ask" } } } as Settings,
      });
      useLiveMarkdown.setState({
        "/ws/b/guide.mdx": {
          text: Text.of(['import { Widget } from "./Widget";', "", "<Widget />"]),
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
      setMdxTabExecution("tab-seq-guard", "run");

      render(
        <MarkdownEditor path="/ws/b/guide.mdx" tabId="tab-seq-guard">
          <div>editor</div>
        </MarkdownEditor>,
      );

      await act(async () => {
        statusResolvers[0]!({ status: "ok", data: { root: "/ws/b", trusted: false, decided: true } });
      });
      const trustBtn = await screen.findByRole("button", { name: "Trust Project" });
      fireEvent.click(trustBtn);
      expect(trustSetSpy).toHaveBeenCalledWith("/ws/b", true, false);

      // Before trustOwner's projectTrustSet resolves, a newer projectTrustChanged event supersedes it.
      act(() => {
        emitLocalIdeEvent({ type: "projectTrustChanged", root: "/ws/b", trusted: false });
      });
      expect(statusResolvers).toHaveLength(2);

      // Now trustOwner's projectTrustSet resolves, but it was superseded so it must NOT trigger an unguarded status overwrite.
      await act(async () => {
        resolveSet({ status: "ok", data: null });
      });
      expect(statusResolvers).toHaveLength(2);

      await act(async () => {
        statusResolvers[1]!({ status: "ok", data: { root: "/ws/b", trusted: false, decided: true } });
      });
      expect(screen.queryByText("Running JSX in sandbox")).toBeNull();
    } finally {
      trustSetSpy.mockRestore();
      trustStatusSpy.mockRestore();
    }
  });
});
