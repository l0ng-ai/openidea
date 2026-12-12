/**
 * Phase 2 CodeMirror 6 `WidgetType` implementations for Markdown Live Preview:
 * - Bullet glyph & interactive task checkbox
 * - Horizontal rule & collapsed fence language badge
 * - CSP-safe local/data image preview widget
 * - Synchronous KaTeX inline & display math widget
 * - Asynchronous theme-aware Mermaid diagram widget
 */
import { EditorView, WidgetType } from "@codemirror/view";
import katex from "katex";
import "katex/dist/katex.min.css";
import "@/editor/lsp/markdownMath.css";
import { tx } from "@/platform/i18n";
import { subscribeTheme, themeKey } from "@/platform/themeWatch";
import { useProject } from "@/platform/project";
import { iconMarkup } from "@/ui/icons";
import { isMdxPath } from "../../fileKinds";
import { imageUrl } from "../../previewImages";
import { resolveDocsRootAssetPath } from "../../previewMedia";
import { renderMermaidSvg } from "../mermaid";
import { resolveLink } from "../render";
import { setRawTable } from "./state";

/** Moves the CodeMirror caret inside a replaced syntax node so its raw Markdown reveals for editing. */
function focusSourcePos(view: EditorView, pos: number) {
  const clamped = Math.max(0, Math.min(pos, view.state.doc.length));
  view.dispatch({ selection: { anchor: clamped } });
  view.focus();
}

export class BulletWidget extends WidgetType {
  eq(): boolean {
    return true;
  }

  toDOM(): HTMLElement {
    const span = document.createElement("span");
    span.className = "cm-md-bullet";
    span.setAttribute("aria-hidden", "true");
    span.textContent = "\u2022";
    return span;
  }
}

export class TaskCheckboxWidget extends WidgetType {
  constructor(
    readonly checked: boolean,
    readonly markerFrom: number,
    readonly markerTo: number,
    readonly readOnly: boolean,
  ) {
    super();
  }

  eq(other: TaskCheckboxWidget): boolean {
    return (
      this.checked === other.checked &&
      this.markerFrom === other.markerFrom &&
      this.markerTo === other.markerTo &&
      this.readOnly === other.readOnly
    );
  }

  toDOM(view: EditorView): HTMLElement {
    const input = document.createElement("input");
    input.type = "checkbox";
    input.className = "cm-md-task-checkbox";
    input.checked = this.checked;
    input.disabled = this.readOnly;
    input.setAttribute("aria-label", tx("Toggle task"));
    input.addEventListener("mousedown", (e) => {
      e.preventDefault();
    });
    input.addEventListener("change", () => {
      if (this.readOnly || view.state.readOnly) return;
      const cur = view.state.sliceDoc(this.markerFrom, this.markerTo);
      if (!/^\[[ xX]\]$/.test(cur)) return;
      const replacement = this.checked ? "[ ]" : "[x]";
      view.dispatch({
        changes: { from: this.markerFrom, to: this.markerTo, insert: replacement },
      });
    });
    return input;
  }

  ignoreEvent(): boolean {
    return true;
  }
}

export class HorizontalRuleWidget extends WidgetType {
  constructor(readonly from: number) {
    super();
  }

  eq(other: HorizontalRuleWidget): boolean {
    return this.from === other.from;
  }

  toDOM(view: EditorView): HTMLElement {
    const span = document.createElement("span");
    span.className = "cm-md-hr";
    span.setAttribute("role", "separator");
    span.addEventListener("mousedown", (e) => {
      e.preventDefault();
      focusSourcePos(view, this.from);
    });
    return span;
  }

  ignoreEvent(): boolean {
    return true;
  }
}

export class FenceHeaderWidget extends WidgetType {
  constructor(
    readonly lang: string,
    readonly from: number,
  ) {
    super();
  }

  eq(other: FenceHeaderWidget): boolean {
    return this.lang === other.lang && this.from === other.from;
  }

  toDOM(view: EditorView): HTMLElement {
    const badge = document.createElement("span");
    badge.className = "cm-md-fence-badge";
    badge.textContent = this.lang || "code";
    badge.addEventListener("mousedown", (e) => {
      e.preventDefault();
      focusSourcePos(view, this.from);
    });
    return badge;
  }

  ignoreEvent(): boolean {
    return true;
  }
}

function allowedProjectRoots(filePath: string): string[] {
  const project = useProject.getState().project;
  if (!project) return [filePath.slice(0, Math.max(0, filePath.lastIndexOf("/"))) || "/"];
  const roots = [project.root];
  if (project.workspace?.projects) {
    for (const member of project.workspace.projects) {
      if (!roots.includes(member)) roots.push(member);
    }
  }
  return roots;
}

export class ImageWidget extends WidgetType {
  constructor(
    readonly src: string,
    readonly alt: string,
    readonly filePath: string,
    readonly sourceFrom: number,
    readonly belowSource: boolean,
  ) {
    super();
  }

  eq(other: ImageWidget): boolean {
    return (
      this.src === other.src &&
      this.alt === other.alt &&
      this.filePath === other.filePath &&
      this.sourceFrom === other.sourceFrom &&
      this.belowSource === other.belowSource
    );
  }

  toDOM(view: EditorView): HTMLElement {
    const wrap = document.createElement("span");
    wrap.className = this.belowSource ? "cm-md-image-wrap cm-md-image-wrap-below" : "cm-md-image-wrap";
    wrap.dataset.mdImageSrc = this.src;
    if (!this.belowSource) {
      wrap.addEventListener("mousedown", (e) => {
        e.preventDefault();
        focusSourcePos(view, this.sourceFrom);
      });
    }

    const showFallback = (reason: string) => {
      const chip = document.createElement("span");
      chip.className = "cm-md-image-fallback";
      chip.textContent = this.alt ? `${this.alt} (${reason})` : reason;
      wrap.replaceChildren(chip);
    };

    const mountImg = (url: string) => {
      const img = document.createElement("img");
      img.className = "cm-md-image";
      img.alt = this.alt;
      img.src = url;
      img.addEventListener("error", () => showFallback(this.src));
      wrap.replaceChildren(img);
    };

    const trimmed = this.src.trim();
    if (!trimmed) {
      showFallback(this.alt || "image");
      return wrap;
    }

    if (/^data:image\//i.test(trimmed)) {
      mountImg(trimmed);
      return wrap;
    }

    const loadPath = (absPath: string) => {
      let alive = true;
      void imageUrl(absPath).then(
        (url) => {
          if (alive && wrap.isConnected) mountImg(url);
        },
        () => {
          if (alive && wrap.isConnected) showFallback(trimmed);
        },
      );
      wrap.dataset.mdPending = "1";
      (wrap as unknown as { __cancel?: () => void }).__cancel = () => {
        alive = false;
      };
    };

    if (isMdxPath(this.filePath) && trimmed.startsWith("/")) {
      let alive = true;
      void resolveDocsRootAssetPath(this.filePath, trimmed, allowedProjectRoots(this.filePath)).then((resolved) => {
        if (!alive || !wrap.isConnected) return;
        if (resolved) {
          loadPath(resolved);
          return;
        }
        const fallback = resolveLink(this.filePath, trimmed);
        if (fallback?.kind === "file") loadPath(fallback.path);
        else showFallback(trimmed);
      });
      (wrap as unknown as { __cancel?: () => void }).__cancel = () => {
        alive = false;
      };
      return wrap;
    }

    const target = resolveLink(this.filePath, trimmed);
    if (target?.kind !== "file") {
      showFallback(tx("Remote images are not loaded"));
      return wrap;
    }

    loadPath(target.path);
    return wrap;
  }

  destroy(dom: HTMLElement): void {
    (dom as unknown as { __cancel?: () => void }).__cancel?.();
  }

  ignoreEvent(): boolean {
    return true;
  }
}

export class MathWidget extends WidgetType {
  constructor(
    readonly tex: string,
    readonly display: boolean,
    readonly sourceFrom: number,
    readonly previewBelow = false,
  ) {
    super();
  }

  eq(other: MathWidget): boolean {
    return (
      this.tex === other.tex &&
      this.display === other.display &&
      this.sourceFrom === other.sourceFrom &&
      this.previewBelow === other.previewBelow
    );
  }

  toDOM(view: EditorView): HTMLElement {
    const el = document.createElement(this.display ? "div" : "span");
    el.className = this.display
      ? this.previewBelow
        ? "cm-md-math-block cm-md-math-preview"
        : "cm-md-math-block"
      : "cm-md-math-inline";
    el.dataset.mdMath = this.display ? "display" : "inline";
    try {
      katex.render(this.tex, el, {
        displayMode: this.display,
        throwOnError: false,
        strict: false,
        trust: false,
      });
    } catch {
      el.textContent = this.tex;
    }
    if (!this.previewBelow) {
      el.addEventListener("mousedown", (e) => {
        e.preventDefault();
        focusSourcePos(view, this.sourceFrom);
      });
    }
    return el;
  }

  ignoreEvent(): boolean {
    return true;
  }
}

const mermaidCache = new Map<string, { svg: string } | { error: string }>();
const MERMAID_CACHE_LIMIT = 48;

function rememberMermaid(key: string, value: { svg: string } | { error: string }) {
  if (mermaidCache.size >= MERMAID_CACHE_LIMIT) mermaidCache.delete(mermaidCache.keys().next().value!);
  mermaidCache.set(key, value);
}

interface MermaidHostState {
  cancel: () => void;
  unsubscribeTheme: () => void;
  render: (source: string) => void;
}

const mermaidHosts = new WeakMap<HTMLElement, MermaidHostState>();

export class MermaidWidget extends WidgetType {
  constructor(
    readonly source: string,
    readonly sourceFrom: number,
    readonly previewBelow: boolean,
  ) {
    super();
  }

  eq(other: MermaidWidget): boolean {
    return (
      this.source === other.source && this.sourceFrom === other.sourceFrom && this.previewBelow === other.previewBelow
    );
  }

  toDOM(view: EditorView): HTMLElement {
    const container = document.createElement("div");
    container.className = this.previewBelow ? "cm-md-mermaid-block cm-md-mermaid-preview" : "cm-md-mermaid-block";
    container.dataset.mdMermaid = this.previewBelow ? "preview" : "replaced";

    const output = document.createElement("div");
    output.className = "cm-md-mermaid-output";
    container.append(output);

    if (!this.previewBelow) {
      const editBtn = document.createElement("button");
      editBtn.type = "button";
      editBtn.className = "cm-md-block-edit-btn";
      editBtn.setAttribute("aria-label", tx("Edit source"));
      const iconHtml = iconMarkup("edit", 12);
      if (iconHtml) {
        const iconSpan = document.createElement("span");
        iconSpan.innerHTML = iconHtml;
        editBtn.append(iconSpan);
      }
      const label = document.createElement("span");
      label.textContent = tx("Edit source");
      editBtn.append(label);
      editBtn.addEventListener("mousedown", (e) => {
        e.preventDefault();
        e.stopPropagation();
        focusSourcePos(view, this.sourceFrom);
      });
      container.append(editBtn);

      container.addEventListener("dblclick", (e) => {
        e.preventDefault();
        focusSourcePos(view, this.sourceFrom);
      });
    }

    let generation = 0;
    let currentSource = this.source;
    let alive = true;

    const paintResult = (res: { svg: string } | { error: string }) => {
      if ("svg" in res) {
        output.innerHTML = res.svg;
        container.dataset.mdMermaidState = "ok";
      } else {
        const err = document.createElement("div");
        err.className = "cm-md-mermaid-error";
        err.setAttribute("role", "alert");
        err.textContent = res.error;
        output.replaceChildren(err);
        container.dataset.mdMermaidState = "error";
      }
    };

    const renderSource = (src: string) => {
      currentSource = src;
      const gen = ++generation;
      const key = `${themeKey()}\n${src}`;
      const cached = mermaidCache.get(key);
      if (cached) {
        paintResult(cached);
        return;
      }
      if (!output.childNodes.length) {
        const status = document.createElement("div");
        status.className = "cm-md-mermaid-status";
        status.textContent = tx("Rendering diagram…");
        output.replaceChildren(status);
      }
      container.dataset.mdMermaidState = "pending";
      void renderMermaidSvg(src, () => alive && gen === generation).then((res) => {
        if (!alive || gen !== generation || !res) return;
        rememberMermaid(key, res);
        paintResult(res);
      });
    };

    const unsubscribeTheme = subscribeTheme(() => {
      if (alive) renderSource(currentSource);
    });

    mermaidHosts.set(container, {
      cancel: () => {
        alive = false;
        generation++;
      },
      unsubscribeTheme,
      render: renderSource,
    });

    renderSource(this.source);
    return container;
  }

  updateDOM(dom: HTMLElement): boolean {
    const expected = this.previewBelow ? "preview" : "replaced";
    if (dom.dataset.mdMermaid !== expected) return false;
    const host = mermaidHosts.get(dom);
    if (!host) return false;
    host.render(this.source);
    return true;
  }

  destroy(dom: HTMLElement): void {
    const host = mermaidHosts.get(dom);
    if (!host) return;
    host.cancel();
    host.unsubscribeTheme();
    mermaidHosts.delete(dom);
  }

  ignoreEvent(): boolean {
    return true;
  }
}

export class RawTableBannerWidget extends WidgetType {
  constructor(readonly tableFrom: number) {
    super();
  }

  eq(other: RawTableBannerWidget): boolean {
    return this.tableFrom === other.tableFrom;
  }

  toDOM(view: EditorView): HTMLElement {
    const bar = document.createElement("div");
    bar.className = "cm-md-table-raw-bar";
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "cm-md-table-tool-btn";
    btn.textContent = tx("Done editing source");
    btn.addEventListener("mousedown", (e) => {
      e.preventDefault();
      view.dispatch({ effects: setRawTable.of(null) });
    });
    bar.append(btn);
    return bar;
  }

  ignoreEvent(): boolean {
    return true;
  }
}
