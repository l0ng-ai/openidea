import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import Anser from "anser";
import { writeClipboardText } from "@/platform/clipboard";
import { releaseDetached } from "@/platform/detachedDocument";
import { tx } from "@/platform/i18n";
import { useMarkdownSoftLineBreaks } from "@/platform/languageSettings";
import { openExternalUrl } from "@/platform/openUrl";
import { subscribeTheme } from "@/platform/themeWatch";
import { IconButton } from "@/ui";
import { editorService, notifications } from "@/workbench/contributions";
import { resolveLink } from "@/features/viewers/markdown/render";
import {
  imageMimeUrl,
  markdownAttachmentNames,
  markdownRoot,
  resolveMarkdownAttachments,
  staticOutputDocument,
  type OutputPalette,
} from "./security";
import { errorOutputText, isErrorOutput, mimeText, object, outputCopyText, own } from "./outputs";
import styles from "./Notebook.module.css";

const PREVIEW_LIMIT = 200_000;
function AnsiText({ text, error = false }: { text: string; error?: boolean }) {
  const entries = useMemo(() => Anser.ansiToJson(text.slice(0, PREVIEW_LIMIT), { json: true }), [text]);
  return (
    <>
      <pre className={error ? styles.errorOutput : styles.textOutput}>
        {entries.map((entry, index) => (
          <span
            // oxlint-disable-next-line react/no-array-index-key -- ANSI runs repeat; position in an immutable output is stable
            key={index}
            style={{
              color: entry.fg ? `rgb(${entry.fg})` : undefined,
              backgroundColor: entry.bg ? `rgb(${entry.bg})` : undefined,
              fontWeight: entry.decorations?.includes("bold") ? 700 : undefined,
              fontStyle: entry.decorations?.includes("italic") ? "italic" : undefined,
              textDecoration: entry.decorations?.includes("underline") ? "underline" : undefined,
            }}
          >
            {entry.content}
          </span>
        ))}
      </pre>
      {text.length > PREVIEW_LIMIT && (
        <p className={styles.notice}>{tx("Output preview truncated; full output is retained in the notebook.")}</p>
      )}
    </>
  );
}

/** The output frame's colours: the notebook's own background and the theme's text and table colours. */
function readPalette(): OutputPalette {
  const root = document.documentElement;
  const css = getComputedStyle(root);
  const token = (name: string) => css.getPropertyValue(name).trim();
  return {
    fg: token("--fg"),
    bg: token("--bg-editor") || token("--bg-app"),
    border: token("--border-strong"),
    headerBg: token("--bg-elev"),
    scheme: root.dataset.theme === "light" ? "light" : "dark",
  };
}

/** Tracks the active theme so output frames follow it. */
function useOutputPalette(): OutputPalette {
  const [palette, setPalette] = useState(readPalette);
  useEffect(() => {
    const update = () => setPalette(readPalette());
    update();
    return subscribeTheme(update);
  }, []);
  return palette;
}

function StaticHtml({ html, title }: { html: string; title: string }) {
  const palette = useOutputPalette();
  const srcDoc = useMemo(() => staticOutputDocument(html, palette), [html, palette]);
  return (
    <iframe className={styles.outputFrame} sandbox="" referrerPolicy="no-referrer" srcDoc={srcDoc} title={title} />
  );
}

// Every full snapshot deserializes fresh bundles; memoize on content so an
// unrelated edit does not re-run SVG sanitization.
function useImageUrl(png: string, jpeg: string, svg: string) {
  return useMemo(() => imageMimeUrl({ "image/png": png, "image/jpeg": jpeg, "image/svg+xml": svg }), [png, jpeg, svg]);
}

function MimeBundle({ value }: { value: unknown }) {
  const bundle = object(value);
  const image = useImageUrl(
    mimeText(bundle["image/png"]),
    mimeText(bundle["image/jpeg"]),
    mimeText(bundle["image/svg+xml"]),
  );
  const html = mimeText(bundle["text/html"]);
  const plain = mimeText(bundle["text/plain"]);
  const javascript = mimeText(bundle["application/javascript"]) || mimeText(bundle["text/javascript"]);
  const supported = image || html || plain;
  return (
    <>
      {image ? (
        <img className={styles.outputImage} src={image} alt={plain || tx("Notebook image output")} loading="lazy" />
      ) : html ? (
        <StaticHtml html={html} title={tx("Static notebook HTML output")} />
      ) : plain ? (
        <AnsiText text={plain} />
      ) : null}
      {javascript && (
        <>
          <p className={styles.notice}>{tx("JavaScript output is inert. Interactive widgets are not supported.")}</p>
          <StaticHtml
            title={tx("Inert JavaScript source")}
            html={`<pre>${javascript.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")}</pre>`}
          />
        </>
      )}
      {!supported && !javascript && (
        <p className={styles.notice}>
          {tx("Unsupported output MIME type; original data is preserved.")} {Object.keys(bundle).join(", ")}
        </p>
      )}
    </>
  );
}

const COPIED_FEEDBACK_MS = 2000;

function OutputBlock({ value, index }: { value: unknown; index: number }) {
  const output = object(value);
  const copyValue = outputCopyText(output);
  const error = isErrorOutput(output);
  const [copiedText, setCopiedText] = useState<string | null>(null);
  const copied = copyValue !== null && copiedText === copyValue;
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopiedText(null), COPIED_FEEDBACK_MS);
    return () => clearTimeout(timer);
  }, [copied]);

  let content: ReactNode;
  switch (output.output_type) {
    case "stream":
      content = <AnsiText text={mimeText(output.text)} error={output.name === "stderr"} />;
      break;
    case "error":
      content = <AnsiText error text={errorOutputText(output)} />;
      break;
    case "display_data":
    case "execute_result":
      content = <MimeBundle value={output.data} />;
      break;
    default:
      content = (
        <p className={styles.notice}>
          {tx("Unsupported output type; original data is preserved.")} {String(output.output_type ?? "unknown")}
        </p>
      );
      break;
  }

  const label = error ? "Copy Error Output" : "Copy Output";
  const handleCopy = async () => {
    if (copyValue === null) return;
    try {
      await writeClipboardText(copyValue);
      setCopiedText(copyValue);
    } catch (err) {
      notifications().notify({ level: "error", title: tx("Cannot copy the output"), body: String(err) });
    }
  };

  return (
    <div className={styles.outputBlock} data-output-index={index} data-output-kind={error ? "error" : "normal"}>
      <div className={styles.outputContent}>{content}</div>
      {copyValue !== null && (
        <IconButton
          className={styles.outputCopy}
          icon={copied ? "check" : "copy"}
          size="small"
          iconSize={14}
          title={copied ? "Copied" : label}
          data-copied={copied || undefined}
          onClick={() => void handleCopy()}
        />
      )}
    </div>
  );
}

export function CellOutputs({ outputs }: { outputs: unknown[] }) {
  if (!outputs.length) return null;
  return (
    <div className={styles.outputs} aria-label={tx("Cell outputs")}>
      {outputs.map((value, index) => (
        // oxlint-disable-next-line react/no-array-index-key -- outputs repeat; position is the identity
        <OutputBlock key={index} value={value} index={index} />
      ))}
    </div>
  );
}

/** The only attachment fields `imageMimeUrl` reads, for the names a preview references. */
function referencedImages(names: string[], attachments: unknown) {
  // Prototype-free, so a valid attachment named `__proto__` stays an own key.
  const images: Record<string, Record<string, string>> = Object.create(null);
  for (const name of names) {
    const bundle = object(own(attachments, name));
    images[name] = {
      "image/png": mimeText(bundle["image/png"]),
      "image/jpeg": mimeText(bundle["image/jpeg"]),
      "image/svg+xml": mimeText(bundle["image/svg+xml"]),
    };
  }
  return images;
}

export function MarkdownCell({ source, attachments, path }: { source: string; attachments: unknown; path: string }) {
  const ref = useRef<HTMLDivElement>(null);
  const breaks = useMarkdownSoftLineBreaks() === "break";
  const parsed = useMemo(() => {
    const root = markdownRoot(source, { breaks });
    const names = markdownAttachmentNames(root);
    const html = root.innerHTML;
    releaseDetached(root);
    return { html, names };
  }, [source, breaks]);
  // Full snapshots carry fresh attachment objects. Rebuilding on identity would
  // re-render every visible preview per commit and drop a reader's selection, so
  // key on the image data of referenced attachments only.
  const attachmentKey = parsed.names.length ? JSON.stringify(referencedImages(parsed.names, attachments)) : "";
  useLayoutEffect(() => {
    const root = ref.current;
    if (!root) return;
    root.innerHTML = parsed.html;
    resolveMarkdownAttachments(root, attachmentKey ? JSON.parse(attachmentKey) : null);
    return () => root.replaceChildren();
  }, [parsed, attachmentKey]);
  const openLink = (linkElement: Element) => {
    try {
      const link = resolveLink(path, linkElement.getAttribute("data-notebook-href") ?? "");
      if (link?.kind === "file")
        void editorService()
          .openFile(link.path, {
            focus: true,
            ...(link.line !== undefined ? { selection: { line: link.line, col: 0 } } : {}),
          })
          .catch((error) => notifications().notify({ level: "error", title: String(error) }));
      else if (link?.kind === "external")
        void openExternalUrl(link.url, { allowHandlers: true }).catch((error) =>
          notifications().notify({ level: "error", title: String(error) }),
        );
    } catch {
      /* Malformed notebook URLs are inert. */
    }
  };
  // Only links are claimed; <details>, text selection and other defaults stay native.
  const linkOf = (target: EventTarget) => (target instanceof Element ? target.closest("a[data-notebook-href]") : null);
  return (
    <div
      ref={ref}
      className={styles.markdown}
      onClick={(event) => {
        const link = linkOf(event.target);
        if (!link) return;
        event.preventDefault();
        openLink(link);
      }}
      onKeyDown={(event) => {
        if (event.key !== "Enter" && event.key !== " ") return;
        const link = linkOf(event.target);
        if (!link) return;
        event.preventDefault();
        event.stopPropagation();
        openLink(link);
      }}
    />
  );
}
