/**
 * `@file` / `@folder/` / `@file:10-20` references drawn as chips (icon, name, lines), in the
 * composer and in sent messages: a click opens the file at its lines (a folder is selected in
 * the Project view), hovering shows the full path and the lines. Web links are chips as well:
 * a click opens the page in the browser.
 */
import { Fragment, useEffect, useRef, useState, type ReactNode } from "react";
import clsx from "clsx";
import { computePosition, flip, offset, shift } from "@floating-ui/react-dom";
import { highlightInto, languageForPath } from "@/editor/lsp/markdown";
import { iconNode } from "@/ui/iconNode";
import { executeAction } from "@/platform/actions";
import { openExternalUrl } from "@/platform/openUrl";
import { tx, useTx } from "@/platform/i18n";
import { Markdown } from "./Markdown";
import { call, commands } from "@/platform/ipc";
import { isImagePath } from "@/platform/fileTypes";
import { basename } from "@/platform/project";
import { copyText, fileIconName, Icon } from "@/ui";
import { editorService } from "@/workbench/contributions";
import {
  fenceLabel,
  fencedBlocks,
  isQuoteLine,
  linesLabel,
  messageTokens,
  parseMention,
  resolveTyped,
  type Mention,
} from "./composerModel";
import { languageFile, languageTitle } from "./codeLanguages";
import { linkInfo, linkSpans, type LinkKind } from "./composerLinks";
import { formatSpans, type FormatSpan, type TextRange } from "./messageFormat";
import styles from "./ReferenceChip.module.css";

export { styles as chipStyles };

const MAX_EXISTING = 4000;
/** Whether a path names an existing file or folder, per path (the same files come up again and again). */
const existing = new Map<string, Promise<boolean>>();
export function fileExists(path: string): Promise<boolean> {
  let known = existing.get(path);
  if (known) {
    existing.delete(path);
    existing.set(path, known);
    return known;
  }
  known = call(commands.fsProbe(path)).then(
    () => true,
    () => false,
  );
  if (existing.size >= MAX_EXISTING) existing.delete(existing.keys().next().value!);
  existing.set(path, known);
  return known;
}

/** Opens a referenced file with its lines selected, or selects a folder in the Project view. */
export function openReference(path: string, mention: Mention) {
  if (mention.dir) {
    void executeAction("navigate.selectInProjectView", path.replace(/\/$/, ""));
    return;
  }
  const { lines } = mention;
  const selection = lines && {
    line: lines.from - 1,
    col: 0,
    // openFile clamps the column to the end of the line.
    ...(lines.to > lines.from && { endLine: lines.to - 1, endCol: Number.MAX_SAFE_INTEGER }),
  };
  void editorService().openFile(path, { selection, focus: true });
}

const nameOf = (m: Mention) => basename(m.rel.replace(/\/$/, "")) || m.rel;
const iconOf = (m: Mention) => (m.dir ? "folder" : fileIconName(nameOf(m), m.rel));

/** A × at the end of a chip in the composer. */
function appendRemove(chip: HTMLElement, onRemove: () => void) {
  chip.classList.add(styles.removable!);
  const remove = document.createElement("button");
  remove.type = "button";
  remove.className = styles.chipRemove!;
  remove.setAttribute("aria-label", tx("Remove"));
  remove.append(iconNode("close", 10));
  remove.addEventListener("mousedown", (e) => e.preventDefault());
  remove.addEventListener("click", (e) => {
    e.stopPropagation();
    onRemove();
  });
  chip.append(remove);
}

/** The chip as DOM, for the composer's editor; `onRemove` adds its × button. */
export function chipElement(path: string, mention: Mention, onRemove?: () => void): HTMLElement {
  const chip = document.createElement("span");
  chip.className = styles.chip!;
  chip.dataset.refPath = path;
  chip.dataset.refRel = mention.rel;
  if (mention.lines) chip.dataset.refLines = linesLabel(mention.lines);
  chip.setAttribute("aria-label", ariaLabel(mention));
  chip.append(iconNode(iconOf(mention), 14));
  const name = document.createElement("span");
  name.className = styles.name!;
  name.textContent = nameOf(mention);
  chip.append(name);
  if (mention.lines) {
    const lines = document.createElement("span");
    lines.className = styles.lines!;
    lines.textContent = linesLabel(mention.lines);
    chip.append(lines);
  }
  if (onRemove) appendRemove(chip, onRemove);
  if (!mention.dir)
    void fileExists(path).then((exists) => {
      if (!exists) chip.classList.add(styles.missing!);
    });
  return chip;
}

const LINK_ICONS: Record<LinkKind, string> = {
  pr: "github-pr-open",
  issue: "github-issue-open",
  commit: "commit",
  web: "web",
};

function linkAriaLabel(text: string, kind: LinkKind): string {
  if (kind === "pr") return tx`Pull request link ${text}`;
  if (kind === "issue") return tx`Issue link ${text}`;
  if (kind === "commit") return tx`Commit link ${text}`;
  return tx`Link ${text}`;
}

const openLink = (url: string) => void openExternalUrl(url, { allowHandlers: true });

/** A web link's chip as DOM, for the composer's editor: a click opens it; `onRemove` adds its × button. */
export function linkChipElement(url: string, label: string | null, onRemove?: () => void): HTMLElement {
  const { kind, text } = linkInfo(url, label);
  const chip = document.createElement("span");
  chip.className = clsx(styles.chip, styles.link);
  chip.dataset.linkUrl = url;
  chip.title = url;
  chip.setAttribute("aria-label", linkAriaLabel(text, kind));
  chip.append(iconNode(LINK_ICONS[kind], 14));
  const name = document.createElement("span");
  name.className = styles.name!;
  name.textContent = text;
  chip.append(name);
  chip.addEventListener("click", (e) => {
    e.stopPropagation();
    openLink(url);
  });
  if (onRemove) appendRemove(chip, onRemove);
  return chip;
}

/** A web link in a sent message. */
export function LinkChip({ url, label }: { url: string; label: string | null }) {
  const { kind, text } = linkInfo(url, label);
  return (
    <button
      type="button"
      className={clsx(styles.chip, styles.link)}
      data-link-url={url}
      title={url}
      aria-label={linkAriaLabel(text, kind)}
      onClick={() => openLink(url)}
    >
      <Icon name={LINK_ICONS[kind]} size={14} />
      <span className={styles.name}>{text}</span>
    </button>
  );
}

function ariaLabel(m: Mention): string {
  const name = nameOf(m);
  if (m.dir) return tx`Folder reference ${name}`;
  if (!m.lines) return tx`File reference ${name}`;
  const lines = linesLabel(m.lines);
  return tx`File reference ${name}, lines ${lines}`;
}

/** A reference in a sent message. */
export function ReferenceChip({ path, mention }: { path: string; mention: Mention }) {
  const [missing, setMissing] = useState(false);
  useEffect(() => {
    let alive = true;
    if (!mention.dir) void fileExists(path).then((exists) => alive && setMissing(!exists));
    return () => {
      alive = false;
    };
  }, [path, mention.dir]);
  return (
    <button
      type="button"
      className={clsx(styles.chip, missing && styles.missing)}
      data-ref-path={path}
      data-ref-rel={mention.rel}
      data-ref-lines={mention.lines ? linesLabel(mention.lines) : undefined}
      aria-label={ariaLabel(mention)}
      onClick={() => openReference(path, mention)}
    >
      <Icon name={iconOf(mention)} size={14} />
      <span className={styles.name}>{nameOf(mention)}</span>
      {mention.lines && <span className={styles.lines}>{linesLabel(mention.lines)}</span>}
    </button>
  );
}

/**
 * Message text with its references as chips, `/commands` tagged, simple Markdown applied, `>` quotes
 * and ``` blocks as cards.
 * `cwd` is the directory references resolve in.
 */
/** `names` are `@` mentions of subagents and swarm members, which stay text instead of becoming file chips. */
export function ReferencedText({ text, cwd, names }: { text: string; cwd: string; names?: ReadonlySet<string> }) {
  const [root, setRoot] = useState<HTMLSpanElement | null>(null);
  useReferenceHover(root);
  const all = text.split("\n");
  const blocks: ({ kind: "quote" | "text"; text: string } | { kind: "code"; info: string; text: string })[] = [];
  const push = (kind: "quote" | "text", body: string) => {
    const last = blocks.at(-1);
    if (last && last.kind === kind) last.text += `\n${body}`;
    else blocks.push({ kind, text: body });
  };
  let i = 0;
  for (const fence of [...fencedBlocks(all), null]) {
    const end = fence ? fence.open : all.length;
    for (; i < end; i++) {
      const line = all[i]!;
      const quote = isQuoteLine(line);
      push(quote ? "quote" : "text", quote ? line.replace(/^> ?/, "") : line);
    }
    if (!fence) break;
    blocks.push({ kind: "code", info: fence.info, text: all.slice(fence.open + 1, fence.close).join("\n") });
    i = fence.close + 1;
  }
  return (
    <span ref={setRoot} className={styles.text}>
      {blocks.map((block, n) => {
        if (block.kind === "code") {
          if (block.info.trim() === "")
            return (
              // oxlint-disable-next-line react/no-array-index-key -- blocks can repeat; position is the identity
              <div key={n} className={styles.markdownBlock}>
                <Markdown text={block.text} cwd={cwd} />
              </div>
            );
          // oxlint-disable-next-line react/no-array-index-key -- blocks can repeat; position is the identity
          return <CodeCard key={n} info={block.info} body={block.text} />;
        }
        if (block.kind === "quote")
          return (
            // oxlint-disable-next-line react/no-array-index-key -- quotes can repeat; position is the identity
            <div key={n} className={styles.quote} dir="auto">
              {block.text}
            </div>
          );
        // A block ends its own line: the paragraph after it starts without an empty one.
        const body = n > 0 ? block.text.replace(/^\n/, "") : block.text;
        // oxlint-disable-next-line react/no-array-index-key -- blocks can repeat; position is the identity
        return <Fragment key={n}>{inline(body, cwd, names)}</Fragment>;
      })}
    </span>
  );
}

/** `text` with its links and references as chips, `/commands` tagged and its Markdown marks applied. */
function inline(text: string, cwd: string, names?: ReadonlySet<string>): ReactNode[] {
  const chips: (TextRange & { node: ReactNode })[] = [];
  const files: TextRange[] = [];
  const addMentions = (start: number, end: number) => {
    let to = start;
    for (const token of messageTokens(text.slice(start, end))) {
      const from = to;
      to += token.value.length;
      if (token.kind === "text") continue;
      if (token.kind === "command") {
        chips.push({ from, to, node: <span className={styles.command}>{token.value}</span> });
        continue;
      }
      const mention = names?.has(token.value.slice(1)) ? null : parseMention(token.value);
      if (!mention) continue;
      files.push({ from, to });
      chips.push({ from, to, node: <ReferenceChip path={resolveTyped(cwd, mention.rel)} mention={mention} /> });
    }
  };
  let last = 0;
  for (const link of linkSpans(text)) {
    addMentions(last, link.from);
    chips.push({ from: link.from, to: link.to, node: <LinkChip url={link.url} label={link.label} /> });
    last = link.to;
  }
  addMentions(last, text.length);
  const spans = formatSpans(text, chips, files);
  const render = ({ from, to }: TextRange): ReactNode[] => {
    const out: ReactNode[] = [];
    let at = from;
    const parts = [...chips, ...spans].filter((p) => p.from >= from && p.to <= to);
    // The outer of two that start together goes first; those inside it are drawn with it.
    for (const part of parts.sort((a, b) => a.from - b.from || b.to - a.to)) {
      if (part.from < at) continue;
      if (part.from > at) out.push(text.slice(at, part.from));
      out.push(<Fragment key={part.from}>{"node" in part ? part.node : formatted(part)}</Fragment>);
      at = part.to;
    }
    if (at < to) out.push(text.slice(at, to));
    return out;
  };
  // The marks stay in the text, unseen, so copying a selection gives what was typed.
  const mark = (from: number, to: number) => <span className={styles.mark}>{text.slice(from, to)}</span>;
  const formatted = ({ kind, from, to, inner }: FormatSpan): ReactNode => {
    if (kind === "bullet") return <span className={styles.bullet}>{mark(from, to)}</span>;
    const Tag = kind === "code" ? "code" : kind === "em" ? "em" : "strong";
    return (
      <>
        {mark(from, inner.from)}
        <Tag className={kind === "code" ? styles.code : undefined}>
          {kind === "code" ? text.slice(inner.from, inner.to) : render(inner)}
        </Tag>
        {mark(inner.to, to)}
      </>
    );
  };
  return render({ from: 0, to: text.length });
}

const HOVER_DELAY = 400;
const PREVIEW_LINES = 12;
const MAX_PREVIEW_BYTES = 2 * 1024 * 1024;

/**
 * Hover cards for the chips below `root`: the path and a thumbnail for images or an excerpt for text files.
 */
export function referenceHover(root: HTMLElement): () => void {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let card: HTMLElement | null = null;
  let current: HTMLElement | null = null;

  const hide = () => {
    clearTimeout(timer);
    card?.remove();
    card = null;
    current = null;
  };

  const place = (anchor: HTMLElement, el: HTMLElement) =>
    void computePosition(anchor, el, {
      strategy: "fixed",
      placement: "top-start",
      middleware: [offset(6), flip({ padding: 8, crossAxis: false }), shift({ padding: 8, crossAxis: true })],
    }).then(({ x, y }) => {
      el.style.transform = `translate(${Math.round(x)}px, ${Math.round(y)}px)`;
    });

  const show = (chip: HTMLElement) => {
    if (!chip.isConnected) return;
    const path = chip.dataset.refPath!;
    const rel = chip.dataset.refRel!;
    const mention = parseMention(
      `@${rel}${chip.dataset.refLines ? `:${chip.dataset.refLines.replace("–", "-")}` : ""}`,
    );
    if (!mention) return;
    const el = document.createElement("div");
    el.className = styles.card!;
    el.setAttribute("role", "tooltip");
    const head = document.createElement("div");
    head.className = styles.cardHead!;
    head.append(iconNode(iconOf(mention), 14));
    const name = document.createElement("span");
    name.className = styles.cardPath!;
    name.textContent = rel.replace(/\/$/, "");
    head.append(name);
    const meta = document.createElement("span");
    meta.className = styles.cardMeta!;
    const lines = mention.lines && linesLabel(mention.lines);
    meta.textContent = chip.classList.contains(styles.missing!)
      ? tx("File not found")
      : lines
        ? tx`Lines ${lines}`
        : mention.dir
          ? tx("Folder")
          : "";
    head.append(meta);
    el.append(head);
    document.body.append(el);
    card = el;
    place(chip, el);
    if (mention.dir || chip.classList.contains(styles.missing!)) return;
    void preview(path, mention).then((content) => {
      if (card !== el || !chip.isConnected || !content) return;
      el.append(content);
      place(chip, el);
    });
  };

  const over = (e: Event) => {
    const chip = (e.target as Element | null)?.closest?.<HTMLElement>("[data-ref-path]") ?? null;
    if (chip === current) return;
    hide();
    if (!chip || !root.contains(chip)) return;
    current = chip;
    timer = setTimeout(() => show(chip), HOVER_DELAY);
  };

  root.addEventListener("pointerover", over);
  root.addEventListener("focusin", over);
  root.addEventListener("focusout", hide);
  root.addEventListener("pointerleave", hide);
  root.addEventListener("pointerdown", hide, true);
  root.addEventListener("keydown", hide, true);
  root.addEventListener("scroll", hide, true);
  return () => {
    hide();
    root.removeEventListener("pointerover", over);
    root.removeEventListener("focusin", over);
    root.removeEventListener("focusout", hide);
    root.removeEventListener("pointerleave", hide);
    root.removeEventListener("pointerdown", hide, true);
    root.removeEventListener("keydown", hide, true);
    root.removeEventListener("scroll", hide, true);
  };
}

async function preview(path: string, mention: Mention): Promise<HTMLElement | null> {
  try {
    if (!mention.lines && isImagePath(path)) {
      const image = new Image();
      image.alt = basename(path);
      image.className = styles.cardImage!;
      image.src = await call(commands.fsReadImage(path));
      await image.decode();
      return image;
    }
    const probe = await call(commands.fsProbe(path));
    if (probe.binary || probe.size > MAX_PREVIEW_BYTES) return null;
    const all = (await call(commands.fsReadText(path))).split("\n");
    const first = mention.lines ? Math.min(mention.lines.from, all.length) : 1;
    const last = Math.min(mention.lines ? mention.lines.to : PREVIEW_LINES, first + PREVIEW_LINES - 1, all.length);
    const lines = all.slice(first - 1, last).map((l) => l.replace(/\r$/, "").replace(/\t/g, "    "));
    while (lines.length && !lines.at(-1)!.trim()) lines.pop();
    if (!lines.length) return null;
    const indent = Math.min(...lines.filter((l) => l.trim()).map((l) => /^ */.exec(l)![0].length));
    const text = lines.map((l) => l.slice(indent)).join("\n");
    const code = document.createElement("pre");
    code.className = styles.cardCode!;
    const gutter = document.createElement("span");
    gutter.className = styles.cardLine!;
    gutter.textContent = lines.map((_, i) => first + i).join("\n");
    const body = document.createElement("code");
    body.textContent = text;
    code.append(gutter, body);
    await highlightInto(body, text, languageForPath(path));
    return code;
  } catch {
    return null;
  }
}

function useReferenceHover(root: HTMLElement | null) {
  const t = useTx();
  useEffect(() => (root ? referenceHover(root) : undefined), [root, t]);
}

const KIND_TITLES = { terminal: "Terminal", problems: "Problems", trace: "Stack Trace", text: "Pasted Text" } as const;
const KIND_ICONS = { terminal: "terminal", problems: "problems", trace: "exception", text: "text" } as const;

/** A ``` block's header: icon and title ("Terminal · zsh", "TypeScript"). */
function cardTitle(info: string): { icon: string; title: string } {
  const { kind, label, language } = fenceLabel(info);
  if (kind !== "code") {
    const title = tx(KIND_TITLES[kind]);
    return { icon: KIND_ICONS[kind], title: label ? `${title} · ${label}` : title };
  }
  const name = language && label === language ? (languageForPath(`x.${language}`) ?? languageTitle(language)) : null;
  return { icon: language ? fileIconName(languageFile(language)) : "file", title: name ?? (label || tx("Code")) };
}

const lineCount = (count: number, t: typeof tx) => (count === 1 ? t("1 line") : t`${count} lines`);

const COMPOSER_PREVIEW_LINES = 5;

/**
 * A ``` block in the composer, folded to a card: its title, line count and first lines.
 * `onOpen` edits it as text; `onRemove` deletes it.
 */
export function codeCardElement(info: string, body: string, onOpen: () => void, onRemove: () => void): HTMLElement {
  const { icon, title } = cardTitle(info);
  const lines = body.split("\n");
  const card = document.createElement("div");
  card.className = styles.codeCard!;
  card.setAttribute("role", "group");
  card.setAttribute("aria-label", title);
  const head = document.createElement("div");
  head.className = styles.codeHead!;
  head.append(iconNode(icon, 14));
  const name = document.createElement("span");
  name.className = styles.codeTitle!;
  name.textContent = title;
  const meta = document.createElement("span");
  meta.className = styles.codeMeta!;
  meta.textContent = lineCount(lines.length, tx);
  const remove = document.createElement("button");
  remove.type = "button";
  remove.className = styles.codeRemove!;
  remove.setAttribute("aria-label", tx("Remove"));
  remove.append(iconNode("close", 10));
  remove.addEventListener("mousedown", (e) => e.preventDefault());
  remove.addEventListener("click", (e) => {
    e.stopPropagation();
    onRemove();
  });
  head.append(name, meta, remove);
  const pre = document.createElement("pre");
  pre.className = clsx(styles.codeBody, lines.length > COMPOSER_PREVIEW_LINES && styles.codeFaded);
  const shown = lines.slice(0, COMPOSER_PREVIEW_LINES).join("\n");
  pre.textContent = shown;
  const { language, kind } = fenceLabel(info);
  if (kind === "code") void highlightInto(pre, shown, language);
  card.append(head, pre);
  card.title = tx("Click to edit");
  card.addEventListener("mousedown", (e) => e.preventDefault());
  card.addEventListener("click", onOpen);
  return card;
}

const MESSAGE_PREVIEW_LINES = 12;

/** A ``` block in a sent message: a card with its title, the code highlighted, long ones folded. */
function CodeCard({ info, body }: { info: string; body: string }) {
  const t = useTx();
  const { icon, title } = cardTitle(info);
  const lines = body.split("\n");
  const [open, setOpen] = useState(lines.length <= MESSAGE_PREVIEW_LINES);
  const code = useRef<HTMLPreElement>(null);
  const shown = open ? body : lines.slice(0, MESSAGE_PREVIEW_LINES).join("\n");
  useEffect(() => {
    const el = code.current;
    if (!el) return;
    el.textContent = shown;
    const { language, kind } = fenceLabel(info);
    if (kind === "code") void highlightInto(el, shown, language);
  }, [shown, info]);
  const more = lines.length - MESSAGE_PREVIEW_LINES;
  return (
    <div className={styles.codeCard} role="group" aria-label={title}>
      <div className={styles.codeHead}>
        <Icon name={icon} size={14} />
        <span className={styles.codeTitle}>{title}</span>
        <span className={styles.codeMeta}>{lineCount(lines.length, t)}</span>
        <button type="button" className={styles.codeCopy} aria-label={t("Copy")} onClick={() => void copyText(body)}>
          <Icon name="copy" size={12} />
        </button>
      </div>
      <pre ref={code} className={clsx(styles.codeBody, !open && styles.codeFaded)} />
      {more > 0 && (
        <button type="button" className={styles.codeMore} onClick={() => setOpen(!open)}>
          {open ? t("Show less") : t`Show ${more} more lines`}
        </button>
      )}
    </div>
  );
}
