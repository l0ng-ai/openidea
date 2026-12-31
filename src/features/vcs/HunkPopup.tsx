/** Inline change popup shown when clicking a gutter change marker. */
import { writeClipboardText } from "@/platform/clipboard";
import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import clsx from "clsx";
import type { EditorState, Line } from "@codemirror/state";
import type { VirtualElement } from "@floating-ui/react-dom";
import { Decoration, type EditorView } from "@codemirror/view";
import { executeAction } from "@/platform/actions";
import { useContextKeys } from "@/platform/context";
import { isImeKey } from "@/platform/ime";
import { call, commands } from "@/platform/ipc";
import { registerKeyClaim, shortcutLabel } from "@/platform/keymap";
import { previewColors, tokenSpans, type CodeToken } from "@/editor/lineTokens";
import { IconButton, Popup, selectableText } from "@/ui";
import type { CommitMessageTarget } from "@/workbench/contributions";
import { commitHunk, hunkChanges, hunkRepository, type ShownHunk } from "./commitHunk";
import { useCommit } from "./commitStore";
import { useStagingArea } from "./staging";
import { useVcs } from "./store";
import { compareWords, type Range as WordChange } from "@/editor/comparison";
import { DiffTooBigError } from "@/editor/comparison/lcs";
import {
  editableHunk,
  editorHunks,
  equivalentStagingHunk,
  gotoChange,
  hasLinkedHistory,
  highlightPopupWords,
  hunkAtPos,
  rollbackHunks,
  setHunkPopupHooks,
  stagingTitle,
  type EditorHunk,
} from "./gutter";
import styles from "./HunkPopup.module.css";
import { tx } from "@/platform/i18n";

interface HunkAnchor extends VirtualElement {
  line: Line;
}

interface PopupState {
  view: EditorView;
  hunk: EditorHunk;
  path: string;
  anchor: HunkAnchor;
  width: number;
  id: number;
}

let root: Root | null = null;
let current: PopupState | null = null;
let host: HTMLElement | null = null;
let seq = 0;

function render(state: PopupState | null) {
  current = state;
  if (!state && !root) return;
  if (!root) {
    host = document.createElement("div");
    host.dataset.vcsHunkPopup = "";
    document.body.appendChild(host);
    root = createRoot(host);
  }
  root.render(state ? <HunkPopupView key={state.id} state={state} /> : null);
}

export function closeHunkPopup() {
  render(null);
}

/** The line the popup hangs under: the clicked line, else the change's first one. */
export function hunkPopupAnchorLine(state: EditorState, hunk: EditorHunk, at?: number) {
  const doc = state.doc;
  const last = Math.min(Math.max(hunk.from, hunk.to - 1), doc.length);
  const pos = at != null && at >= hunk.from && at <= hunk.to ? Math.min(at, last) : Math.min(hunk.from, doc.length);
  return doc.lineAt(pos);
}

/**
 * The popup hangs under the line the user clicked in the change, as in IDEA, so a
 * long change block does not push it to the block's last line. Stepping to another
 * change (`at` unset) hangs it under that change's first line.
 */
export function hunkPopupAnchor(view: EditorView, hunk: EditorHunk, at?: number): HunkAnchor {
  const line = hunkPopupAnchorLine(view.state, hunk, at);
  const { node } = view.domAtPos(line.from);
  const row = (node instanceof Element ? node : node.parentElement)?.closest(".cm-line");
  return {
    line,
    contextElement: row ?? view.contentDOM,
    getBoundingClientRect: () => {
      const pos = Math.min(line.from, view.state.doc.length);
      const start = view.coordsAtPos(pos);
      const visible = view.scrollDOM.getBoundingClientRect();
      const gutter = view.dom.querySelector(".cm-openidea-lane")?.getBoundingClientRect();
      const x = Math.max(start?.left ?? visible.left, gutter?.right ?? visible.left);
      const block = view.lineBlockAt(pos);
      const top = view.documentTop + block.top;
      // A change that only deletes lines has no line of its own: the popup sits above the marker.
      const bottom = hunk.to > hunk.from ? view.documentTop + block.bottom : top;
      const clampY = (y: number) => Math.min(visible.bottom, Math.max(visible.top, y));
      // Flipping above the anchor leaves the current lines in the editor visible.
      return new DOMRect(x, clampY(top), 0, Math.max(0, clampY(bottom) - clampY(top)));
    },
  };
}

export function openHunkPopup(view: EditorView, hunk: EditorHunk, path: string, at?: number) {
  const anchor = hunkPopupAnchor(view, hunk, at);
  const width = Math.max(240, view.scrollDOM.getBoundingClientRect().right - anchor.getBoundingClientRect().left);
  render({ view, hunk, path, anchor, width, id: ++seq });
}

export function installHunkPopup(): () => void {
  setHunkPopupHooks({
    open: openHunkPopup,
    docChanged: (view) => {
      if (current?.view === view) closeHunkPopup();
    },
    stagingChanged: (view) => {
      if (current?.view !== view || !current.hunk.staging) return;
      const same = equivalentStagingHunk(view, current.hunk);
      if (same) {
        render({ ...current, hunk: same });
        return;
      }
      const from = view.state.doc.lineAt(Math.min(current.hunk.from, view.state.doc.length)).from;
      const next = hunkAtPos(view.state, from);
      if (next?.staging) openHunkPopup(view, next, current.path);
      else closeHunkPopup();
    },
  });
  return () => {
    setHunkPopupHooks(null);
    root?.unmount();
    host?.remove();
    root = null;
    host = null;
    current = null;
  };
}

const KIND_TITLE = { added: "Added lines", modified: "Modified lines", deleted: "Deleted lines" } as const;
const MAX_PREVIEW_LENGTH = 100_000;
const NO_WORDS: readonly WordChange[] = [];
const insertedWord = Decoration.mark({ class: styles.inserted });
const modifiedWord = Decoration.mark({ class: styles.modified });

function changedWords(view: EditorView, hunk: EditorHunk, original: string): readonly WordChange[] {
  if (hunk.kind !== "modified" || original.length > MAX_PREVIEW_LENGTH || hunk.to - hunk.from > MAX_PREVIEW_LENGTH)
    return NO_WORDS;
  try {
    return compareWords(original, view.state.doc.sliceString(hunk.from, hunk.to), "default");
  } catch (error) {
    if (error instanceof DiffTooBigError) return NO_WORDS;
    throw error;
  }
}

function originalSpans(text: string, tokens: CodeToken[] | null, words: readonly WordChange[]) {
  if (!words.length) return tokenSpans(text, 0, text.length, tokens);
  const parts: ReactNode[] = [];
  let pos = 0;
  let token = 0;
  const spans = (to: number) => {
    const first = token;
    while (tokens && token < tokens.length && tokens[token]!.to <= to) token++;
    const result = tokenSpans(text, pos, to, tokens?.slice(first, token + 1) ?? null);
    pos = to;
    return result;
  };
  for (const { start1, end1, start2, end2 } of words) {
    if (start1 === end1) continue;
    if (pos < start1) parts.push(spans(start1));
    parts.push(
      <mark key={start1} className={start2 === end2 ? styles.deleted : styles.modified}>
        {spans(end1)}
      </mark>,
    );
  }
  if (pos < text.length) parts.push(spans(text.length));
  return parts;
}

function OriginalText({
  view,
  path,
  text,
  words,
  label = "Original text",
}: {
  view: EditorView;
  path: string;
  text: string;
  words: readonly WordChange[];
  label?: string;
}) {
  const [tokens, setTokens] = useState<CodeToken[] | null>(null);
  const preview = useRef<HTMLPreElement>(null);
  const [font] = useState(() => {
    const { fontFamily, fontSize, fontWeight, lineHeight, fontVariantLigatures } = getComputedStyle(view.contentDOM);
    return { fontFamily, fontSize, fontWeight, lineHeight, fontVariantLigatures, tabSize: view.state.tabSize };
  });
  useEffect(() => {
    if (text.length > MAX_PREVIEW_LENGTH) return;
    let alive = true;
    void previewColors(text, path).then((colorize) => {
      if (alive && colorize) setTokens(colorize(0, text.length));
    });
    return () => {
      alive = false;
    };
  }, [text, path]);
  useLayoutEffect(() => {
    const el = preview.current;
    if (!el || el.scrollWidth <= el.clientWidth) return;
    const first = el.querySelector("mark");
    if (!first) return;
    const left = first.getBoundingClientRect().left - el.getBoundingClientRect().left;
    if (left + first.offsetWidth > el.clientWidth) el.scrollLeft = Math.max(0, left - el.clientWidth / 3);
  }, [words]);
  return (
    <pre
      ref={preview}
      role="region"
      aria-label={tx(label)}
      tabIndex={0}
      className={clsx(styles.preview, selectableText, words.length > 0 && view.lineWrapping && styles.wrap)}
      style={font}
    >
      {originalSpans(text, tokens, words)}
    </pre>
  );
}

function useShownHunk({ path, view, hunk }: PopupState) {
  const staging = useStagingArea();
  const repo = useVcs((s) => hunkRepository(path, s));
  const eligible = !staging && !hunk.staging && !hasLinkedHistory(view.state) && repo;
  const [shown, setShown] = useState<ShownHunk | null>();
  useEffect(() => {
    if (!eligible) return;
    let active = true;
    const { start, lines, oldStart, oldLines, oldText, from, to } = hunk;
    const newText = view.state.doc.sliceString(from, to);
    // An unsaved edit may have no status entry. Check the actual path in HEAD, including its type.
    void call(commands.vcsFileMode(path, "HEAD"))
      .catch(() => null)
      .then((mode) => {
        if (active)
          setShown(
            mode?.startsWith("100")
              ? { path, repo: eligible, start, lines, oldStart, oldLines, oldText, newText }
              : null,
          );
      });
    return () => {
      active = false;
    };
  }, [eligible, hunk, path, view]);
  return eligible && (!shown || shown.repo === eligible) ? shown : null;
}

function HunkCommitField({ state, shown, busy }: { state: PopupState; shown: ShownHunk; busy: boolean }) {
  const field = useRef<HTMLTextAreaElement>(null);
  const showAgent = useContextKeys((s) => !!s.commitAgentButton);
  const [draft, setDraft] = useState({ message: "", revision: 0 });
  const revision = useRef(0);
  const edit = (message: string) => setDraft({ message, revision: ++revision.current });
  const { message } = draft;
  const disabled = busy || !message.trim();

  useLayoutEffect(() => registerKeyClaim((event) => event.target === field.current), []);
  useLayoutEffect(() => {
    const el = field.current!;
    el.style.height = "auto";
    el.style.height = `${el.scrollHeight}px`;
  }, [message, showAgent]);

  const live = () =>
    current === state && !!field.current && revision.current === draft.revision && !useCommit.getState().operation;
  const target: CommitMessageTarget = {
    revision: () => revision.current,
    changes: async () => {
      if (!live()) return null;
      const changes = await hunkChanges(shown, draft.revision);
      return live() ? changes : null;
    },
    setMessage: (rev, text) => {
      if (rev !== draft.revision || !live()) return false;
      edit(text);
      field.current?.focus({ preventScroll: true });
      return true;
    },
  };
  const submit = async () => {
    if (disabled || !live()) return;
    const committed = await commitHunk(shown, message);
    if (current !== state) return;
    if (committed) {
      closeHunkPopup();
      state.view.focus();
    } else field.current?.focus({ preventScroll: true });
  };

  return (
    <div className={styles.commitField}>
      <textarea
        ref={field}
        data-autofocus
        rows={1}
        aria-label={tx("Commit message")}
        placeholder={tx("Commit this change")}
        value={message}
        disabled={busy}
        onChange={(e) => edit(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Escape" || e.key === "Tab") return;
          e.stopPropagation();
          if (e.key !== "Enter" || e.shiftKey || e.altKey || isImeKey(e.nativeEvent)) return;
          e.preventDefault();
          if (!e.repeat) void submit();
        }}
      />
      {showAgent && (
        <IconButton
          icon="toolwindow-agents"
          action="agents.generateCommitMessage"
          actionArg={target}
          size="small"
          disabled={busy}
        />
      )}
      <span className={styles.divider} />
      <IconButton
        icon="send"
        title="Commit this change"
        size="small"
        tone="accent"
        disabled={disabled}
        onClick={() => void submit()}
      />
    </div>
  );
}

function HunkPopupView({ state }: { state: PopupState }) {
  const { view, hunk, path } = state;
  const shown = useShownHunk(state);
  const busy = useCommit((s) => !!shown && s.operation !== null);
  const [copied, setCopied] = useState(false);
  const all = editorHunks(view.state);
  const index = all.findIndex((h) => h.start === hunk.start && h.oldStart === hunk.oldStart);
  const stage = hunk.staging;
  const title = stage ? stagingTitle(stage) : tx(KIND_TITLE[hunk.kind]);
  const original = stage?.unstaged ? stage.indexText : hunk.oldText;
  const [words] = useState(() => changedWords(view, hunk, original));
  useLayoutEffect(() => {
    const marks = words.flatMap(({ start1, end1, start2, end2 }) => {
      if (start2 === end2) return [];
      const mark = start1 === end1 ? insertedWord : modifiedWord;
      return mark.range(hunk.from + start2, hunk.from + end2);
    });
    return highlightPopupWords(view, marks, state.anchor.line);
  }, [view, hunk.from, words, state.anchor.line]);
  const canStageEdit = !!stage && editableHunk(view, hunk);
  const canRollback = !view.state.readOnly && (!stage || (stage.unstaged && canStageEdit));

  const rollback = () => {
    const live = stage
      ? equivalentStagingHunk(view, hunk)
      : editorHunks(view.state).find((h) => h.start === hunk.start && h.oldStart === hunk.oldStart);
    if (live && rollbackHunks({ view, path, hunks: [live] })) {
      closeHunkPopup();
      view.focus();
    }
  };

  const step = (dir: 1 | -1) => {
    const target = gotoChange(view, dir, hunk.from);
    if (target) requestAnimationFrame(() => openHunkPopup(view, target, path));
    else closeHunkPopup();
  };

  return (
    <Popup
      open
      anchor={state.anchor}
      placement="bottom-start"
      offset={2}
      onClose={(reason) => {
        closeHunkPopup();
        if (reason === "escape" && shown) view.focus();
      }}
      autoFocus={shown !== undefined}
      trapFocus={shown !== null}
      aria-label={title}
      className={styles.popup}
      style={{ "--hunk-popup-width": `${state.width}px` } as CSSProperties}
      unstyled
    >
      <div
        className={styles.toolbar}
        role="toolbar"
        aria-label={tx("Change actions")}
        onKeyDown={(e) => {
          // Enter still held from Find Action must not press the focused Rollback.
          if (e.repeat && e.key === "Enter") e.preventDefault();
        }}
      >
        <IconButton
          icon="arrow-up"
          title="Previous Change"
          shortcut={shortcutLabel("vcs.prevChange")}
          size="small"
          disabled={busy}
          onClick={() => step(-1)}
        />
        <IconButton
          icon="arrow-down"
          title="Next Change"
          shortcut={shortcutLabel("vcs.nextChange")}
          size="small"
          disabled={busy}
          onClick={() => step(1)}
        />
        <IconButton
          icon="undo"
          title="Rollback"
          size="small"
          disabled={busy || !canRollback}
          data-autofocus={(!shown && canRollback) || undefined}
          onClick={rollback}
        />
        <IconButton
          icon="diff"
          title="Show Diff"
          size="small"
          disabled={busy || (!!stage && !canStageEdit)}
          onClick={() => {
            closeHunkPopup();
            if (stage) void executeAction("vcs.showDiffForLines", { view, path, hunks: [hunk] });
            else void executeAction("vcs.showDiff", { path, line: hunk.start });
          }}
        />
        <IconButton
          icon={copied ? "check" : "copy"}
          title="Copy Original Text"
          size="small"
          disabled={busy || !original}
          onClick={() => {
            void writeClipboardText(original).then(() => setCopied(true));
          }}
        />
        {stage?.unstaged && (
          <IconButton
            icon="plus"
            action="vcs.stageGutterChange"
            actionArg={{ view, path, hunks: [hunk] }}
            size="small"
            disabled={!canStageEdit}
            data-autofocus={(canStageEdit && !canRollback) || undefined}
          />
        )}
        {stage?.staged && (
          <IconButton
            icon="minus"
            action="vcs.unstageGutterChange"
            actionArg={{ view, path, hunks: [hunk] }}
            size="small"
            disabled={!canStageEdit}
            data-autofocus={(canStageEdit && !stage.unstaged) || undefined}
          />
        )}
        {shown ? (
          <HunkCommitField state={state} shown={shown} busy={busy} />
        ) : shown === null ? (
          <>
            <span className={styles.title}>
              {title}
              {index >= 0 && all.length > 1 && (
                <span className={styles.counter}>{tx`${index + 1} of ${all.length}`}</span>
              )}
            </span>
            <IconButton icon="close" title="Close" size="small" onClick={closeHunkPopup} />
          </>
        ) : null}
      </div>
      {stage
        ? ((stage.staged && hunk.oldText) || (stage.unstaged && stage.indexText)) && (
            <div className={styles.versions}>
              {stage.staged && hunk.oldText && (
                <>
                  <div className={styles.versionLabel}>{tx("HEAD")}</div>
                  <OriginalText
                    view={view}
                    path={path}
                    text={hunk.oldText}
                    words={stage.unstaged ? NO_WORDS : words}
                    label="HEAD"
                  />
                </>
              )}
              {stage.unstaged && stage.indexText && (
                <>
                  <div className={styles.versionLabel}>{tx("Staged (index)")}</div>
                  <OriginalText view={view} path={path} text={stage.indexText} words={words} label="Staged (index)" />
                </>
              )}
            </div>
          )
        : hunk.oldText && <OriginalText view={view} path={path} text={hunk.oldText} words={words} />}
    </Popup>
  );
}
