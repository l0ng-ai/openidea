/**
 * React `NodeView` components for rich Markdown elements in TipTap Live Preview:
 * - Fenced code blocks (editable language badge + live Mermaid SVG / KaTeX math preview)
 * - CSP-safe images with inline resizing and alt/src editing
 * - Inline and display KaTeX math with click-to-edit TeX input
 * - Preserved raw Markdown blocks (YAML front matter, HTML blocks, reference definitions)
 */
import {
  createContext,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
} from "react";
import { closeHistory } from "@tiptap/pm/history";
import { NodeViewContent, NodeViewWrapper, type NodeViewProps } from "@tiptap/react";
import katex from "katex";
import "katex/dist/katex.min.css";
import "@/editor/lsp/markdownMath.css";
import { tx } from "@/platform/i18n";
import { subscribeTheme, themeKey } from "@/platform/themeWatch";
import { useProject } from "@/platform/project";
import { Icon } from "@/ui";
import { svgDataUrlSize } from "@/ui/svgSize";
import { isMdxPath } from "../../fileKinds";
import { imageUrl } from "../../previewImages";
import { resolveDocsRootAssetPath } from "../../previewMedia";
import { renderMermaidSvg } from "../mermaid";
import { MERMAID_QUICK_STARTERS, clearMermaidLayout, detectMermaidDiagramKind } from "../mermaidVisualModel";
import { PREVIEW_SOURCE_EDIT_DELAY } from "../previewTasks";
import { remoteImageUrl, resolveLink } from "../render";
import { ImageResizeHandle } from "./ImageResizeHandle";
import { MermaidVisualEditor } from "./MermaidVisualEditor";
import styles from "./MarkdownRichEditor.module.css";

export interface RichEditorHostContextValue {
  filePath: string;
  readOnly: boolean;
}

export const RichEditorHostContext = createContext<RichEditorHostContextValue>({
  filePath: "",
  readOnly: false,
});

function allowedRootsFor(filePath: string): string[] {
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

let pendingMermaidAutoEdit = false;

/** Marks the next newly mounted non-empty Mermaid block (e.g. from Insert Diagram) to land directly in visual edit mode. */
export function markNextMermaidAutoEdit(): void {
  pendingMermaidAutoEdit = true;
}

function consumeNextMermaidAutoEdit(): boolean {
  if (!pendingMermaidAutoEdit) return false;
  pendingMermaidAutoEdit = false;
  return true;
}

// ---------------------------------------------------------------------------
// Fenced Code Block (with language input + Mermaid / Math live preview)
// ---------------------------------------------------------------------------

export function CodeBlockNodeView({ node, updateAttributes, editor, getPos }: NodeViewProps) {
  const { readOnly } = useContext(RichEditorHostContext);
  const language = typeof node.attrs.language === "string" ? node.attrs.language : "";
  const langLower = language.trim().split(/\s+/)[0]?.toLowerCase() ?? "";
  const isMermaid = langLower === "mermaid";
  const isMath = langLower === "math";
  const bodyText = node.textContent;
  const editable = !readOnly && editor.isEditable;

  // Keep freshly created empty ```mermaid / ```math blocks open in source mode so typing never collapses on keystroke 1.
  // When inserting a starter diagram from the toolbar, visual/label-editable diagrams open directly in inline visual edit mode,
  // while code-only chart types (e.g. architecture-beta, agentflow-beta, mindmap) auto-open their Code pane above the preview.
  const [initialState] = useState(() => {
    const empty = bodyText.trim().length === 0;
    const fromInsert = isMermaid && !empty && consumeNextMermaidAutoEdit();
    const kind = isMermaid && !empty ? detectMermaidDiagramKind(bodyText) : null;
    const openSourceOnInsert = fromInsert && kind?.mode === "fallback" && !kind.supportsItemLabels;
    return {
      editingSource: ((isMermaid || isMath) && empty) || openSourceOnInsert,
      autoEditVisual: fromInsert && !openSourceOnInsert,
    };
  });
  const [editingSource, setEditingSource] = useState(initialState.editingSource);
  const [autoEditVisual, setAutoEditVisual] = useState(initialState.autoEditVisual);
  const [mermaidEntry, setMermaidEntry] = useState<{
    key: string;
    svg?: string;
    width?: number;
    error?: string;
  } | null>(null);
  const [themeRevision, setThemeRevision] = useState(themeKey);
  const mathPreviewRef = useRef<HTMLDivElement>(null);
  const [previewSource, flushPreviewSource] = usePreviewSource(isMermaid || isMath ? bodyText : "");

  // Key Mermaid re-renders off the layout-stripped diagram source so pure layout edits
  // (`%% openidea-layout:` from node drags, edge bends, nudges, align/distribute, or Reset to Auto)
  // update the mounted SVG in place without tearing down and recreating `<svg>` via dangerouslySetInnerHTML.
  const baseMermaidSource = isMermaid ? clearMermaidLayout(previewSource) : "";
  const baseBodySource = isMermaid ? clearMermaidLayout(bodyText) : "";
  const mermaidKey = isMermaid && baseMermaidSource.trim() ? `${themeRevision}\n${baseMermaidSource}` : "";
  const mermaidError =
    baseMermaidSource === baseBodySource && mermaidEntry?.key === mermaidKey ? mermaidEntry.error : undefined;
  const mermaidSvg = mermaidEntry?.svg;
  const mermaidWidth = mermaidEntry?.width;
  const latestPreviewSourceRef = useRef(previewSource);
  useLayoutEffect(() => {
    latestPreviewSourceRef.current = previewSource;
  }, [previewSource]);

  useEffect(() => {
    if (!isMermaid) return;
    return subscribeTheme(() => setThemeRevision(themeKey()));
  }, [isMermaid]);

  useEffect(() => {
    if (!mermaidKey || baseMermaidSource !== baseBodySource) return;
    let alive = true;
    const renderSource = latestPreviewSourceRef.current;
    void renderMermaidSvg(renderSource, () => alive).then((result) => {
      if (!alive || !result) return;
      setMermaidEntry((previous) =>
        "svg" in result
          ? { key: mermaidKey, svg: result.svg, width: result.width }
          : { key: mermaidKey, svg: previous?.svg, width: previous?.width, error: result.error },
      );
    });
    return () => {
      alive = false;
    };
  }, [mermaidKey, baseMermaidSource, baseBodySource]);

  useEffect(() => {
    if (!isMath || !mathPreviewRef.current) return;
    const tex = previewSource.trim();
    if (!tex) {
      mathPreviewRef.current.replaceChildren();
      return;
    }
    renderEquation(mathPreviewRef.current, tex, true, editingSource);
  }, [isMath, previewSource, editingSource]);

  const handleVisualSourceChange = (nextSource: string) => {
    if (!editable) return;
    const pos = typeof getPos === "function" ? getPos() : undefined;
    if (typeof pos !== "number") return;
    const currentNode = editor.state.doc.nodeAt(pos);
    if (!currentNode || currentNode.type.name !== node.type.name) return;
    const from = pos + 1;
    const to = from + currentNode.content.size;
    const tr = closeHistory(editor.state.tr);
    if (nextSource.length > 0) tr.insertText(nextSource, from, to);
    else tr.delete(from, to);
    editor.view.dispatch(tr);
    flushPreviewSource(nextSource);
  };

  const hasMermaidBody = isMermaid && (bodyText.trim().length > 0 || previewSource.trim().length > 0);
  const hideSource = (isMermaid || isMath) && !editingSource && bodyText.trim().length > 0;
  const hideCodeChrome = hasMermaidBody && !editingSource;

  return (
    <NodeViewWrapper
      className={hideCodeChrome ? `${styles.codeBlock} ${styles.codeBlockFrameless}` : styles.codeBlock}
      data-md-code-lang={langLower || undefined}
    >
      {!hideCodeChrome && (
        <div className={styles.codeHeader} contentEditable={false} data-md-skip-highlight="">
          <input
            type="text"
            className={styles.codeLangInput}
            value={language}
            readOnly={!editable}
            placeholder={tx("plain text")}
            aria-label={tx("Code language")}
            spellCheck={false}
            onChange={(e) => {
              const nextLang = e.target.value;
              const nextLower = nextLang.trim().split(/\s+/)[0]?.toLowerCase() ?? "";
              if ((nextLower === "mermaid" || nextLower === "math") && bodyText.trim().length === 0) {
                setEditingSource(true);
              }
              updateAttributes({ language: nextLang || null });
            }}
          />
          {(isMermaid || isMath) && (
            <button type="button" className={styles.nodeActionBtn} onClick={() => setEditingSource((v) => !v)}>
              <Icon name="edit" size={12} />
              <span>{editingSource ? tx("Hide source") : tx("Edit source")}</span>
            </button>
          )}
        </div>
      )}

      <pre
        className={hideSource ? styles.codePreHidden : styles.codePre}
        data-md-skip-highlight={hideSource ? "" : undefined}
      >
        <NodeViewContent<"code"> as="code" />
      </pre>

      {isMermaid && editable && bodyText.trim().length === 0 && (
        <div
          className={styles.mermaidStarterBar}
          contentEditable={false}
          data-md-skip-highlight=""
          data-mermaid-starter-bar=""
        >
          <span className={styles.mermaidStarterLabel}>{tx("Start from a template")}</span>
          {MERMAID_QUICK_STARTERS.map((tpl) => (
            <button
              key={tpl.id}
              type="button"
              className={styles.mermaidStarterChip}
              onClick={() => {
                setAutoEditVisual(true);
                setEditingSource(false);
                handleVisualSourceChange(tpl.source);
              }}
            >
              {tx(tpl.label)}
            </button>
          ))}
        </div>
      )}

      {isMermaid && (bodyText.trim() || previewSource.trim()) && (
        <MermaidVisualEditor
          source={bodyText}
          mermaidSvg={mermaidSvg}
          mermaidWidth={mermaidWidth}
          mermaidError={mermaidError}
          editable={editable}
          editingSource={editingSource}
          initialInlineEditing={autoEditVisual}
          onToggleSource={() => setEditingSource((v) => !v)}
          onChangeSource={handleVisualSourceChange}
          onUndo={() => {
            editor.commands.undo();
          }}
          onRedo={() => {
            editor.commands.redo();
          }}
        />
      )}

      {isMath && (bodyText.trim() || previewSource.trim()) && (
        <div
          ref={mathPreviewRef}
          className={styles.mathBlockPreview}
          contentEditable={false}
          onDoubleClick={() => {
            if (editable) setEditingSource(true);
          }}
        />
      )}
    </NodeViewWrapper>
  );
}

function usePreviewSource(source: string): [string, (next: string) => void] {
  const [preview, setPreview] = useState(source);
  useEffect(() => {
    if (source === preview) return;
    const timer = setTimeout(() => setPreview(source), PREVIEW_SOURCE_EDIT_DELAY);
    return () => clearTimeout(timer);
  }, [source, preview]);
  return [preview, setPreview];
}

// ---------------------------------------------------------------------------
// CSP-Safe Markdown Image NodeView
// ---------------------------------------------------------------------------

export function ImageNodeView({ node, updateAttributes, selected, editor }: NodeViewProps) {
  const { filePath, readOnly } = useContext(RichEditorHostContext);
  const src = String(node.attrs.src ?? "");
  const alt = String(node.attrs.alt ?? "");
  const editable = !readOnly && editor.isEditable;

  const imageRef = useRef<HTMLImageElement>(null);
  const [previewWidth, setPreviewWidth] = useState<number | null>(null);
  const [loadedImage, setLoadedImage] = useState<{
    key: string;
    url: string | null;
    error: string | null;
  } | null>(null);
  const [measuredWidth, setMeasuredWidth] = useState<{ url: string; width: number } | null>(null);
  const [approvedRemoteUrl, setApprovedRemoteUrl] = useState<string | null>(null);
  const [failedRemoteUrl, setFailedRemoteUrl] = useState<string | null>(null);
  const [editing, setEditing] = useState(false);
  const [draftSrc, setDraftSrc] = useState(src);
  const [draftAlt, setDraftAlt] = useState(alt);

  const trimmed = src.trim();
  const isDataUrl = /^data:image\//i.test(trimmed);
  const needsMdxRoot = isMdxPath(filePath) && trimmed.startsWith("/");
  const directTarget = useMemo(
    () => (!trimmed || isDataUrl || needsMdxRoot ? null : resolveLink(filePath, trimmed)),
    [filePath, isDataUrl, needsMdxRoot, trimmed],
  );
  const directPath = directTarget?.kind === "file" ? directTarget.path : "";
  const remoteImage = useMemo(
    () => (trimmed && !isDataUrl && !needsMdxRoot && !directPath ? remoteImageUrl(trimmed) : null),
    [trimmed, isDataUrl, needsMdxRoot, directPath],
  );
  const loadKey = trimmed && !isDataUrl && (needsMdxRoot || Boolean(directPath)) ? `${filePath}\n${trimmed}` : "";

  useEffect(() => {
    if (!loadKey) return;
    let alive = true;
    const setResult = (next: { key: string; url: string | null; error: string | null }) => {
      if (!alive) return;
      setLoadedImage((prev) =>
        prev && prev.key === next.key && prev.url === next.url && prev.error === next.error ? prev : next,
      );
    };
    const loadAbs = (absPath: string) => {
      void imageUrl(absPath).then(
        (url) => setResult({ key: loadKey, url, error: null }),
        () => setResult({ key: loadKey, url: null, error: trimmed }),
      );
    };

    if (needsMdxRoot) {
      void resolveDocsRootAssetPath(filePath, trimmed, allowedRootsFor(filePath)).then((resolved) => {
        if (!alive) return;
        if (resolved) {
          loadAbs(resolved);
          return;
        }
        const target = resolveLink(filePath, trimmed);
        if (target?.kind === "file") loadAbs(target.path);
        else setResult({ key: loadKey, url: null, error: trimmed });
      });
      return () => {
        alive = false;
      };
    }

    if (directPath) {
      loadAbs(directPath);
    }
    return () => {
      alive = false;
    };
  }, [loadKey, needsMdxRoot, directPath, filePath, trimmed]);

  const activeLoaded = loadedImage && loadedImage.key === loadKey ? loadedImage : null;
  const remoteApproved = remoteImage !== null && approvedRemoteUrl === remoteImage.url;
  const remoteFailed = remoteImage !== null && failedRemoteUrl === remoteImage.url;
  const resolvedUrl = isDataUrl
    ? trimmed
    : remoteApproved && !remoteFailed
      ? remoteImage.url
      : (activeLoaded?.url ?? null);
  const svgWidth = useMemo(() => (resolvedUrl ? (svgDataUrlSize(resolvedUrl)?.w ?? null) : null), [resolvedUrl]);
  const naturalWidth = svgWidth ?? (resolvedUrl && measuredWidth?.url === resolvedUrl ? measuredWidth.width : null);
  const savedWidth = typeof node.attrs.width === "number" ? node.attrs.width : null;
  const width = resolvedUrl ? (previewWidth ?? savedWidth ?? naturalWidth) : null;
  const wrapStyle = width ? ({ "--image-width": `${Number(width.toFixed(2))}px` } as CSSProperties) : undefined;
  const fallbackReason = !trimmed
    ? alt || tx("Image")
    : isDataUrl
      ? null
      : remoteFailed && remoteImage
        ? tx`Unable to load image: ${remoteImage.url}`
        : !needsMdxRoot && directTarget?.kind !== "file"
          ? tx("Remote images are not loaded")
          : (activeLoaded?.error ?? trimmed);

  const startEditing = () => {
    if (!editable) return;
    setDraftSrc(src);
    setDraftAlt(alt);
    setEditing(true);
  };

  const commit = () => {
    updateAttributes({ src: draftSrc.trim(), alt: draftAlt });
    setEditing(false);
  };

  return (
    <NodeViewWrapper
      as="span"
      className={styles.imageWrap}
      style={wrapStyle}
      data-natural-width={width ? "" : undefined}
      data-selected={selected ? "true" : undefined}
    >
      {resolvedUrl ? (
        <img
          ref={imageRef}
          src={resolvedUrl}
          alt={alt}
          referrerPolicy={remoteApproved ? "no-referrer" : undefined}
          className={styles.image}
          onDoubleClick={startEditing}
          onLoad={(e) => {
            if (!resolvedUrl || svgWidth !== null) return;
            const img = e.currentTarget;
            if (img.naturalWidth > 0 && img.naturalHeight > 0) {
              setMeasuredWidth((prev) =>
                prev && prev.url === resolvedUrl && prev.width === img.naturalWidth
                  ? prev
                  : { url: resolvedUrl, width: img.naturalWidth },
              );
            }
          }}
          onError={() => {
            if (remoteApproved && remoteImage) {
              setFailedRemoteUrl(remoteImage.url);
              return;
            }
            if (loadKey) {
              setLoadedImage((prev) =>
                prev && prev.key === loadKey && prev.url === null && prev.error === src
                  ? prev
                  : { key: loadKey, url: null, error: src },
              );
            }
          }}
        />
      ) : remoteImage && !remoteFailed ? (
        <button
          type="button"
          className={styles.loadImage}
          title={remoteImage.url}
          onClick={() => {
            setFailedRemoteUrl(null);
            setApprovedRemoteUrl(remoteImage.url);
          }}
          onDoubleClick={startEditing}
        >
          {tx`Load image from ${remoteImage.host}`}
        </button>
      ) : (
        <span className={styles.imageFallback} onDoubleClick={startEditing}>
          <Icon name="image" size={14} />
          <span>{alt ? `${alt} (${fallbackReason ?? src})` : (fallbackReason ?? src)}</span>
        </span>
      )}
      {editable && !editing && naturalWidth && width && (
        <ImageResizeHandle
          image={imageRef}
          width={width}
          preview={setPreviewWidth}
          commit={(next) => {
            if (next !== savedWidth) updateAttributes({ width: next });
          }}
          focusEditor={() => editor.view.focus()}
        />
      )}
      {editing && editable && (
        <span className={styles.inlinePopover} contentEditable={false} data-md-skip-highlight="">
          <input
            type="text"
            className={styles.popoverInput}
            value={draftSrc}
            placeholder={tx("Image path")}
            aria-label={tx("Image path")}
            onChange={(e) => setDraftSrc(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") commit();
              if (e.key === "Escape") setEditing(false);
            }}
          />
          <input
            type="text"
            className={styles.popoverInput}
            value={draftAlt}
            placeholder={tx("Alt text")}
            aria-label={tx("Alt text")}
            onChange={(e) => setDraftAlt(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") commit();
              if (e.key === "Escape") setEditing(false);
            }}
          />
          <button type="button" className={styles.popoverPrimaryBtn} onClick={commit}>
            {tx("Apply")}
          </button>
        </span>
      )}
    </NodeViewWrapper>
  );
}

// ---------------------------------------------------------------------------
// Inline & Display KaTeX Math NodeViews
// ---------------------------------------------------------------------------

export function MathNodeView({ node, updateAttributes, selected, editor }: NodeViewProps) {
  const tex = String(node.attrs.tex ?? "");
  const inline = node.isInline;
  const editable = editor.isEditable;
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(tex);
  const cancelled = useRef(false);
  const restoreFocus = useRef(false);
  const renderRef = useRef<HTMLSpanElement>(null);
  const Preview = editable ? "button" : "span";

  useEffect(() => {
    const target = renderRef.current;
    if (!target) return;
    if (!editing || draft === tex) {
      renderEquation(target, tex, !inline, false);
      return;
    }
    if (!draft.trim()) return;
    const timer = setTimeout(() => renderEquation(target, draft, !inline, true), PREVIEW_SOURCE_EDIT_DELAY);
    return () => clearTimeout(timer);
  }, [tex, draft, editing, inline, Preview]);

  useEffect(() => {
    if (!editing && restoreFocus.current) {
      restoreFocus.current = false;
      renderRef.current?.closest("button")?.focus();
    }
  }, [editing]);

  const startEditing = () => {
    cancelled.current = false;
    setDraft(tex);
    setEditing(true);
  };
  const commit = (source: string) => {
    if (cancelled.current) return;
    const next = source.trim();
    if (next && next !== tex) updateAttributes({ tex: next });
    setEditing(false);
  };
  const Field = inline ? "input" : "textarea";

  return (
    <NodeViewWrapper
      as={inline ? "span" : "div"}
      className={inline ? styles.mathInline : styles.mathBlock}
      contentEditable={false}
      data-selected={selected ? "true" : undefined}
    >
      {editable && editing && (
        <span className={inline ? undefined : styles.mathEditorBox} data-md-skip-highlight="">
          <Field
            className={inline ? styles.mathInput : styles.mathTextarea}
            value={draft}
            rows={inline ? undefined : Math.max(2, draft.split("\n").length)}
            aria-label={inline ? tx("Inline math TeX") : tx("Display math TeX")}
            spellCheck={false}
            ref={focusEquationSource}
            onChange={(e) => setDraft(e.currentTarget.value)}
            onBlur={(e) => commit(e.currentTarget.value)}
            onKeyDown={(e) => {
              if (e.key === "Escape") {
                e.preventDefault();
                restoreFocus.current = true;
                cancelled.current = true;
                setEditing(false);
              } else if (e.key === "Enter" && (inline || e.metaKey || e.ctrlKey)) {
                e.preventDefault();
                restoreFocus.current = true;
                commit(e.currentTarget.value);
              }
            }}
          />
        </span>
      )}
      <Preview
        type={editable ? "button" : undefined}
        className={[editable && styles.mathSourceButton, !inline && styles.mathBlockPreview].filter(Boolean).join(" ")}
        disabled={editable ? editing : undefined}
        title={editable && !editing ? tx("Edit source") : undefined}
        onClick={editable ? startEditing : undefined}
      >
        <span ref={renderRef} data-md-math={inline ? "inline" : "display"} />
      </Preview>
    </NodeViewWrapper>
  );
}

function focusEquationSource(field: HTMLInputElement | HTMLTextAreaElement | null): void {
  if (!field) return;
  field.focus();
  field.setSelectionRange(field.value.length, field.value.length);
}

function renderEquation(target: HTMLElement, source: string, displayMode: boolean, preservePrevious: boolean): void {
  const next = target.ownerDocument.createElement("span");
  try {
    katex.render(source, next, { displayMode, strict: false, trust: false });
    target.replaceChildren(...next.childNodes);
  } catch {
    if (!preservePrevious || !target.querySelector(".katex")) target.textContent = source;
  }
}

// ---------------------------------------------------------------------------
// Preserved Raw Markdown Block (Front Matter, Reference Links, Raw HTML)
// ---------------------------------------------------------------------------

export function RawBlockNodeView({ node, updateAttributes, editor }: NodeViewProps) {
  const raw = String(node.attrs.raw ?? "");
  const kind = String(node.attrs.kind ?? "raw");
  const editable = editor.isEditable;
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(raw);
  const cancelledRef = useRef(false);

  const label =
    kind === "frontmatter" ? tx("Front matter") : kind === "reference" ? tx("Link definitions") : tx("Raw Markdown");

  const commit = () => {
    if (cancelledRef.current) {
      cancelledRef.current = false;
      return;
    }
    updateAttributes({ raw: draft });
    setEditing(false);
  };

  return (
    <NodeViewWrapper className={styles.rawBlock} contentEditable={false}>
      <div className={styles.rawBlockHeader} data-md-skip-highlight="">
        <span className={styles.rawBlockLabel}>{label}</span>
        {editable && (
          <button
            type="button"
            className={styles.nodeActionBtn}
            onClick={() => {
              if (editing) commit();
              else {
                cancelledRef.current = false;
                setDraft(raw);
                setEditing(true);
              }
            }}
          >
            <Icon name="edit" size={12} />
            <span>{editing ? tx("Done") : tx("Edit source")}</span>
          </button>
        )}
      </div>
      {editing && editable ? (
        <textarea
          className={styles.rawTextarea}
          value={draft}
          rows={Math.min(12, Math.max(2, draft.split("\n").length))}
          aria-label={label}
          autoFocus
          onChange={(e) => setDraft(e.target.value)}
          onBlur={commit}
          onKeyDown={(e) => {
            if (e.key === "Escape") {
              e.preventDefault();
              cancelledRef.current = true;
              setDraft(raw);
              setEditing(false);
            }
          }}
        />
      ) : (
        <pre className={styles.rawPre}>{raw}</pre>
      )}
    </NodeViewWrapper>
  );
}
