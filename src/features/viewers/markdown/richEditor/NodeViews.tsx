/**
 * React `NodeView` components for rich Markdown elements in TipTap Live Preview:
 * - Fenced code blocks (editable language badge + live Mermaid SVG / KaTeX math preview)
 * - CSP-safe local/`data:` images with inline alt/src editing
 * - Inline and display KaTeX math with click-to-edit TeX input
 * - Preserved raw Markdown blocks (YAML front matter, HTML blocks, reference definitions)
 */
import { createContext, useContext, useEffect, useMemo, useRef, useState, type CSSProperties } from "react";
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
import { resolveLink } from "../render";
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

// ---------------------------------------------------------------------------
// Fenced Code Block (with language input + Mermaid / Math live preview)
// ---------------------------------------------------------------------------

export function CodeBlockNodeView({ node, updateAttributes, editor }: NodeViewProps) {
  const language = typeof node.attrs.language === "string" ? node.attrs.language : "";
  const langLower = language.trim().split(/\s+/)[0]?.toLowerCase() ?? "";
  const isMermaid = langLower === "mermaid";
  const isMath = langLower === "math";
  const bodyText = node.textContent;
  const editable = editor.isEditable;

  const [editingSource, setEditingSource] = useState(false);
  const [mermaidEntry, setMermaidEntry] = useState<{
    key: string;
    result: { svg: string } | { error: string };
  } | null>(null);
  const [themeRevision, setThemeRevision] = useState(themeKey);
  const mathPreviewRef = useRef<HTMLDivElement>(null);

  const mermaidKey = isMermaid && bodyText.trim() ? `${themeRevision}\n${bodyText}` : "";
  const mermaidResult = mermaidEntry && mermaidEntry.key === mermaidKey ? mermaidEntry.result : null;

  useEffect(() => {
    if (!isMermaid) return;
    return subscribeTheme(() => setThemeRevision(themeKey()));
  }, [isMermaid]);

  useEffect(() => {
    if (!mermaidKey) return;
    let alive = true;
    void renderMermaidSvg(bodyText, () => alive).then((res) => {
      if (alive && res) setMermaidEntry({ key: mermaidKey, result: res });
    });
    return () => {
      alive = false;
    };
  }, [mermaidKey, bodyText]);

  useEffect(() => {
    if (!isMath || !mathPreviewRef.current) return;
    const tex = bodyText.trim();
    if (!tex) {
      mathPreviewRef.current.replaceChildren();
      return;
    }
    try {
      katex.render(tex, mathPreviewRef.current, {
        displayMode: true,
        throwOnError: false,
        strict: false,
        trust: false,
      });
    } catch {
      mathPreviewRef.current.textContent = tex;
    }
  }, [isMath, bodyText, editingSource]);

  const hideSource = (isMermaid || isMath) && !editingSource && bodyText.trim().length > 0;

  return (
    <NodeViewWrapper className={styles.codeBlock} data-md-code-lang={langLower || undefined}>
      <div className={styles.codeHeader} contentEditable={false} data-md-skip-highlight="">
        <input
          type="text"
          className={styles.codeLangInput}
          value={language}
          readOnly={!editable}
          placeholder={tx("plain text")}
          aria-label={tx("Code language")}
          spellCheck={false}
          onChange={(e) => updateAttributes({ language: e.target.value || null })}
        />
        {(isMermaid || isMath) && (
          <button type="button" className={styles.nodeActionBtn} onClick={() => setEditingSource((v) => !v)}>
            <Icon name="edit" size={12} />
            <span>{editingSource ? tx("Hide source") : tx("Edit source")}</span>
          </button>
        )}
      </div>

      <pre
        className={hideSource ? styles.codePreHidden : styles.codePre}
        data-md-skip-highlight={hideSource ? "" : undefined}
      >
        <NodeViewContent<"code"> as="code" />
      </pre>

      {isMermaid && bodyText.trim().length > 0 && (
        <div
          className={styles.mermaidPreview}
          contentEditable={false}
          data-md-mermaid-preview=""
          onDoubleClick={() => {
            if (editable) setEditingSource(true);
          }}
        >
          {mermaidResult && "svg" in mermaidResult ? (
            <div className={styles.mermaidOutput} dangerouslySetInnerHTML={{ __html: mermaidResult.svg }} />
          ) : mermaidResult && "error" in mermaidResult ? (
            <div className={styles.mermaidError} role="alert">
              {mermaidResult.error}
            </div>
          ) : (
            <div className={styles.mermaidStatus}>{tx("Rendering diagram…")}</div>
          )}
        </div>
      )}

      {isMath && bodyText.trim().length > 0 && (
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

// ---------------------------------------------------------------------------
// CSP-Safe Markdown Image NodeView
// ---------------------------------------------------------------------------

export function ImageNodeView({ node, updateAttributes, selected, editor }: NodeViewProps) {
  const { filePath } = useContext(RichEditorHostContext);
  const src = String(node.attrs.src ?? "");
  const alt = String(node.attrs.alt ?? "");
  const editable = editor.isEditable;

  const [loadedImage, setLoadedImage] = useState<{
    key: string;
    url: string | null;
    error: string | null;
  } | null>(null);
  const [measuredWidth, setMeasuredWidth] = useState<{ url: string; width: number } | null>(null);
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
  const resolvedUrl = isDataUrl ? trimmed : (activeLoaded?.url ?? null);
  const svgWidth = useMemo(() => (resolvedUrl ? (svgDataUrlSize(resolvedUrl)?.w ?? null) : null), [resolvedUrl]);
  const naturalWidth = svgWidth ?? (resolvedUrl && measuredWidth?.url === resolvedUrl ? measuredWidth.width : null);
  const wrapStyle = naturalWidth
    ? ({ "--image-width": `${Number(naturalWidth.toFixed(2))}px` } as CSSProperties)
    : undefined;
  const fallbackReason = !trimmed
    ? alt || tx("Image")
    : isDataUrl
      ? null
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
      data-natural-width={naturalWidth ? "" : undefined}
      data-selected={selected ? "true" : undefined}
    >
      {resolvedUrl ? (
        <img
          src={resolvedUrl}
          alt={alt}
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
            if (loadKey) {
              setLoadedImage((prev) =>
                prev && prev.key === loadKey && prev.url === null && prev.error === src
                  ? prev
                  : { key: loadKey, url: null, error: src },
              );
            }
          }}
        />
      ) : (
        <span className={styles.imageFallback} onDoubleClick={startEditing}>
          <Icon name="image" size={14} />
          <span>{alt ? `${alt} (${fallbackReason ?? src})` : (fallbackReason ?? src)}</span>
        </span>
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

export function InlineMathNodeView({ node, updateAttributes, selected, editor }: NodeViewProps) {
  const tex = String(node.attrs.tex ?? "");
  const editable = editor.isEditable;
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(tex);
  const cancelledRef = useRef(false);
  const renderRef = useRef<HTMLSpanElement>(null);

  useEffect(() => {
    if (editing || !renderRef.current) return;
    try {
      katex.render(tex, renderRef.current, {
        displayMode: false,
        throwOnError: false,
        strict: false,
        trust: false,
      });
    } catch {
      renderRef.current.textContent = tex;
    }
  }, [tex, editing]);

  const commit = () => {
    if (cancelledRef.current) {
      cancelledRef.current = false;
      return;
    }
    const next = draft.trim();
    if (next) updateAttributes({ tex: next });
    setEditing(false);
  };

  return (
    <NodeViewWrapper as="span" className={styles.mathInline} data-selected={selected ? "true" : undefined}>
      {editing && editable ? (
        <input
          type="text"
          className={styles.mathInput}
          value={draft}
          aria-label={tx("Inline math TeX")}
          autoFocus
          onChange={(e) => setDraft(e.target.value)}
          onBlur={commit}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault();
              commit();
            } else if (e.key === "Escape") {
              e.preventDefault();
              cancelledRef.current = true;
              setDraft(tex);
              setEditing(false);
            }
          }}
        />
      ) : (
        <span
          ref={renderRef}
          data-md-math="inline"
          onClick={() => {
            if (editable) {
              cancelledRef.current = false;
              setDraft(tex);
              setEditing(true);
            }
          }}
        />
      )}
    </NodeViewWrapper>
  );
}

export function BlockMathNodeView({ node, updateAttributes, selected, editor }: NodeViewProps) {
  const tex = String(node.attrs.tex ?? "");
  const editable = editor.isEditable;
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(tex);
  const cancelledRef = useRef(false);
  const renderRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!renderRef.current) return;
    const source = editing ? draft.trim() : tex.trim();
    if (!source) {
      renderRef.current.replaceChildren();
      return;
    }
    try {
      katex.render(source, renderRef.current, {
        displayMode: true,
        throwOnError: false,
        strict: false,
        trust: false,
      });
    } catch {
      renderRef.current.textContent = source;
    }
  }, [tex, draft, editing]);

  const commit = () => {
    if (cancelledRef.current) {
      cancelledRef.current = false;
      return;
    }
    const next = draft.trim();
    if (next) updateAttributes({ tex: next });
    setEditing(false);
  };

  return (
    <NodeViewWrapper className={styles.mathBlock} data-selected={selected ? "true" : undefined}>
      {editing && editable && (
        <div className={styles.mathEditorBox} contentEditable={false}>
          <textarea
            className={styles.mathTextarea}
            value={draft}
            rows={Math.max(2, draft.split("\n").length)}
            aria-label={tx("Display math TeX")}
            autoFocus
            onChange={(e) => setDraft(e.target.value)}
            onBlur={commit}
            onKeyDown={(e) => {
              if (e.key === "Escape") {
                e.preventDefault();
                cancelledRef.current = true;
                setDraft(tex);
                setEditing(false);
              } else if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
                e.preventDefault();
                commit();
              }
            }}
          />
        </div>
      )}
      <div
        ref={renderRef}
        className={styles.mathBlockPreview}
        data-md-math="display"
        onClick={() => {
          if (editable && !editing) {
            cancelledRef.current = false;
            setDraft(tex);
            setEditing(true);
          }
        }}
      />
    </NodeViewWrapper>
  );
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
