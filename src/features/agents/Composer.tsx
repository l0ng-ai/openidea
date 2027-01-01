/**
 * The message box of the New Task page and of sessions: `@` file and folder references
 * (project index search) shown as chips, `/` agent commands, `>` quotes as blocks, ↑ / ↓
 * history, pasted or dropped images, files added from outside the project as attachments,
 * pasted project paths as references, pasted links (over selected text as `[text](url)`, a GitHub
 * link to a file of this repository as a reference to it), Shift+Tab to cycle the agent's mode. Its draft lives
 * in the store under `id`; the text there is what's sent (see `composerEditor`).
 */
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
  type RefObject,
} from "react";
import clsx from "clsx";
import { getAction, isActionEnabled } from "@/platform/actions";
import type { VirtualElement } from "@floating-ui/react-dom";
import { history, historyKeymap, insertNewline, isolateHistory, standardKeymap } from "@codemirror/commands";
import {
  Annotation,
  Compartment,
  EditorSelection,
  EditorState,
  Prec,
  Transaction,
  type SelectionRange,
  type Text,
} from "@codemirror/state";
import { EditorView, drawSelection, keymap, placeholder as placeholderText, type ViewUpdate } from "@codemirror/view";
import type {
  AgentCapabilities,
  AgentCommand,
  AgentCommandChoice,
  AgentConfigOption,
  AgentEntry,
  AgentImage,
  AgentTask,
  PullRequestSummary,
  SendKey,
  SymbolMatch,
  WhileRunning,
} from "@/bindings";
import { useComposerEditorPath, useEditorChip } from "./composerContext";
import { useDocMeta } from "@/editor/core/model/document";
import { openEditorPaths } from "@/editor/api";
import { imeSyllableSpaces } from "@/editor/core/cm/imeCommit";
import { copiedText, recordClipboard } from "@/editor/core/clipboardHistory";
import { openToolPasteHistory, registerToolPasteHistory } from "@/editor/core/view/PasteHistoryDialog";
import { commandsRunElsewhere } from "@/platform/choosePath";
import { call, commands, isTauri } from "@/platform/ipc";
import { isDraggingOut } from "@/platform/dragOut";
import { readDesktopFile } from "@/platform/desktopFiles";
import { nativeDropPoint } from "@/platform/nativeDrop";
import { hasMachineRoute, invokeLocal } from "@/platform/tauriCore";
import { useTx } from "@/platform/i18n";
import { basename, useProject } from "@/platform/project";
import { isRemoteWindow } from "@/platform/remote";
import { bindingsFor, isMacHost, normalizeBinding, registerKeyClaim, shortcutLabel, strokeOf } from "@/platform/keymap";
import { isVirtualUri } from "@/platform/virtualDocs";
import { copySourceOf } from "@/platform/clipboardSource";
import { isWebMode } from "@/platform/webBridge";
import { hasDesktopClipboard, readClipboardPlainText, readClipboardText } from "@/platform/clipboard";
import { blobLink, blobPathCandidates, isRemoteOf, markdownLink, pastedUrl } from "./composerLinks";
import {
  EDITOR_TAB_MIME,
  getAgentContextSources,
  maybeEditorService,
  notifications,
  OWNS_FILE_DROP,
  type AgentContextSource,
} from "@/workbench/contributions";
import {
  CHANGES_DRAG,
  FILES_DRAG,
  Icon,
  IconButton,
  List,
  Menu,
  Popup,
  badgeKind,
  type MenuItem,
  firstSelectable,
  HighlightedText,
  listNavigate,
  fileIconName,
  registerDropTarget,
  showContextMenu,
} from "@/ui";
import {
  IMAGE_EXTENSIONS,
  MAX_IMAGE_BYTES,
  MAX_UPLOAD_ATTACHMENT_BYTES,
  applyCompletion,
  atEdgeLine,
  attachmentCapabilityNotice,
  commandArgSuggestions,
  commandChoices,
  fenceAutoCreateAfterInsert,
  fenceAutoCreateAt,
  fenceAutoCreateAtLine,
  fenceBlockDeleteAt,
  fenceExitAfterAt,
  fenceExitBeforeAt,
  fenceForwardDeleteAt,
  formatAttachmentSize,
  hasLineReference,
  indentLineChange,
  insideFencedBlock,
  isPathQuery,
  listContinuationAt,
  shellHistoryMatches,
  mergeMatches,
  referenceOf,
  resolveTyped,
  completionAt,
  fenced,
  LONG_PASTE_LINES,
  looksLikeTrace,
  pastedPaths,
  placesInText,
  imageFromDataUrl,
  matchCommands,
  matchSubagents,
  mentionOf,
  modeOption,
  nextValue,
  recall,
  toPrompt,
  type AttachmentNotice,
  type Completion,
  type FileRef,
} from "./composerModel";
import {
  codeLanguageButton,
  composerImageExtensions,
  composerImages,
  lineDirectionExtensions,
  referenceExtensions,
  setCommands,
  setComposerImages,
  setReferences,
  touchSuggestion,
} from "./composerEditor";
import { formatExtensions } from "./composerFormat";
import {
  composerImageFiles,
  highestImageNumber,
  imageLabel,
  LARGE_IMAGE_BASE64_LENGTH,
  withImageNumber,
} from "./composerImages";
import { normalizeImage, normalizeImageFile } from "./imageNormalize";
import { referenceHover } from "./ReferenceChip";
import {
  composerDraft,
  deleteStashedPrompt,
  readEntries,
  restoreStashedPrompt,
  stashComposerDraft,
  updateComposer,
  useAgents,
  type ReferenceTarget,
  type StashedPrompt,
} from "./store";
import { firstEntry } from "./historyPage";
import { age, branchLabel } from "./model";
import { withoutBrokenTail } from "./reveal";
import { ImagePreview } from "./ImagePreview";
import { imageSrc } from "./imageActions";
import { useAgentSettings } from "@/platform/agentSettings";
import {
  optimizerAgent,
  readOnlyChoice,
  registerOptimizer,
  useLastOptimization,
  useOptimizing,
  type OptimizationTarget,
} from "./optimizePrompt";
import styles from "./Composer.module.css";
import { useFormFactor } from "@/platform/formFactor";
import { isImeKey, proseEditorAttributes } from "@/platform/ime";
import { ipcPath } from "@/platform/paths";

const MAX_ITEMS = 12;
const MAX_OPEN_EDITORS = 5;
const NO_IMAGES: AgentImage[] = [];

/** The field's own minimum height (mirrors the CSS fallback) and the expanded editor's cap. */
const MIN_COMPOSER_FIELD_HEIGHT = 44;
const MAX_COMPOSER_FIELD_HEIGHT = 560;
const COMPOSER_MAX_VIEWPORT_FRACTION = 0.65;
const COMPOSER_RESIZE_STEP = 16;
const COMPOSER_RESIZE_LARGE_STEP = 64;

function clampComposerFieldHeight(height: number, min: number, max: number) {
  return Math.round(Math.min(max, Math.max(min, height)));
}

type Section =
  | "command"
  | "skill"
  | "open"
  | "project"
  | "context"
  | "files"
  | "sessions"
  | "prs"
  | ComposerMention["group"];

/** Who or where `@` can name besides files (a swarm's members, agents, machines; the agent's subagents). */
export interface ComposerMention {
  group: "members" | "agents" | "machines" | "subagents";
  name: string;
  /** What choosing it writes, when that isn't `@name`. */
  insert?: string;
  detail?: string;
  icon?: string;
}

type Item =
  | {
      kind: "file";
      path: string;
      rel: string;
      dir?: boolean;
      indices?: readonly number[];
    }
  | { kind: "command"; command: AgentCommand }
  | { kind: "commandArg"; command: string; subcommand?: string; choice: AgentCommandChoice }
  | { kind: "context"; source: AgentContextSource }
  | { kind: "symbol"; symbol: SymbolMatch; path: string; rel: string }
  | { kind: "pr"; pr: PullRequestSummary }
  | { kind: "session"; task: AgentTask }
  | { kind: "mention"; mention: ComposerMention }
  /** A `!` command line's completion: an earlier command, or a path for the word at the caret. */
  | { kind: "shell"; text: string; dir?: boolean; history?: boolean }
  | { kind: "section"; source: Section };

const isSection = (item: Item) => item.kind === "section";

/** The file of an editor tab drag payload (`{paneId, tabId}`), null for virtual and non-file tabs. */
const tabFilePath = (payload: string): string | null => {
  try {
    const p = JSON.parse(payload) as { paneId?: unknown; tabId?: unknown };
    if (typeof p.paneId !== "string" || typeof p.tabId !== "string") return null;
    const input = maybeEditorService()?.tabInput?.(p.paneId, p.tabId);
    return input?.kind === "file" && input.path && !isVirtualUri(input.path) ? input.path : null;
  } catch {
    return null;
  }
};

const SECTION_TITLES: Record<Section, string> = {
  command: "Commands",
  skill: "Skills",
  open: "Open Editors",
  project: "Project",
  context: "Context",
  files: "Files",
  sessions: "Sessions",
  prs: "Pull Requests",
  members: "Members",
  agents: "Agents",
  machines: "Machines",
  subagents: "Subagents",
};

const MAX_SESSION_ITEMS = 4;
/** Someone can have dozens of subagents: the files stay in sight beside them. */
const MAX_SUBAGENT_ITEMS = 5;

function prIconName(pr: PullRequestSummary) {
  if (pr.state === "merged") return "github-pr-merged" as const;
  if (pr.state === "closed") return "github-pr-closed" as const;
  if (pr.isDraft) return "github-pr-draft" as const;
  return "github-pr-open" as const;
}

function summarizeSessionReference(task: AgentTask, entries: readonly AgentEntry[]): string {
  const lines: string[] = [];
  const branch = branchLabel(task.branch);
  lines.push(branch ? `Session: ${task.title} (${branch})` : `Session: ${task.title}`);
  const excerpt = (raw: string, max = 320) => {
    const clean = raw.replace(/\s+/g, " ").trim();
    return clean.length > max ? `${withoutBrokenTail(clean.slice(0, max - 1))}…` : clean;
  };
  const lastUser = entries.findLast((e): e is Extract<AgentEntry, { type: "user" }> => e.type === "user" && !!e.text);
  const lastAgent = entries.findLast(
    (e): e is Extract<AgentEntry, { type: "agent" }> => e.type === "agent" && !!e.text,
  );
  if (lastUser) lines.push(`User: ${excerpt(lastUser.text)}`);
  if (lastAgent) lines.push(`Agent: ${excerpt(lastAgent.text)}`);
  return lines.join("\n");
}

/** A change the store made (a quote, a reference sent from the editor): not written back. */
const fromStore = Annotation.define<boolean>();

export interface ComposerProps {
  /** Store key of the draft. */
  id: string;
  placeholder: string;
  /** Directory `@` references resolve in (the task's worktree, or the project root). */
  root: string;
  /** The project `root` is a worktree of (or `root` itself); the workspace's other projects are
   * referenced too, by path. */
  projectRoot: string;
  commands: readonly AgentCommand[];
  /** Sent messages, newest first. */
  history: readonly string[];
  /** Settings; Shift+Tab cycles the mode one. */
  config: readonly AgentConfigOption[];
  /** The exact agent and picker settings shown in a single-recipient composer. */
  optimization?: OptimizationTarget;
  onConfig?: (option: string, value: string) => void;
  /** `now`: send even while the agent works, into its turn (by default ⌘↵). */
  onSubmit: (now: boolean) => void;
  /** Option+Up / Alt+Up at the start of the composer: edit the most recently queued message. */
  onEditLastQueued?: () => void;
  /** Called on Escape when no completion popup is open and the editor is not expanded. */
  onEscape?: () => void;
  /** Override the user's send-key preference (e.g. `"modEnter"` for inline message editing). */
  sendWithOverride?: SendKey;
  /** Hide Prompt Stash controls (e.g. in ephemeral inline message editors). */
  hideStash?: boolean;
  /** Prevent editing text while a submission is in flight. */
  readOnly?: boolean;
  /** Opens the per-session MCP servers picker when `/mcp` is run. */
  onOpenMcp?: () => void;
  /** Names `@` offers above the files, by group. */
  mentions?: readonly ComposerMention[];
  /** Opens the per-session skills picker when `/skills` is run. */
  onOpenSkills?: () => void;
  /** Opens the per-session memory picker when `/memory` or `/memories` is run. */
  onOpenMemory?: () => void;
  /** Ephemeral next-prompt suggestions from ACP `prompt_suggestions_update`; Tab accepts when empty. */
  suggestions?: readonly string[];
  disabled?: boolean;
  autoFocus?: boolean;
  /** A request from this host to focus its input without changing the selection. */
  focusRequest?: number;
  /** Left of the bottom row: agent / model / mode pickers. */
  toolbar?: ReactNode;
  /** Right of the bottom row: send / stop buttons. */
  actions?: ReactNode;
  /** Below the toolbar and actions, inside the composer frame. */
  footer?: ReactNode;
  addContextRef?: RefObject<HTMLButtonElement | null>;
  /** Capabilities of the active agent/session for attachment hints. */
  capabilities?: AgentCapabilities | null;
  /** Extra items for the Add Context menu, after the file and image items. */
  addMenu?: MenuItem[];
  className?: string;
}

/**
 * What a key press in the composer sends: "queue" waits for the turn to end, "now" goes into
 * it. The send key sends the way Settings › Agents › Chat says, with Shift (or the
 * modifier, when Enter sends) the other way; without the send key, Enter is a new line.
 */
export function sendKeyAction(
  e: {
    key: string;
    shiftKey: boolean;
    metaKey: boolean;
    ctrlKey: boolean;
    altKey?: boolean;
  },
  sendWith: SendKey,
  whileRunning: WhileRunning,
): "queue" | "now" | null {
  if (e.key !== "Enter" || e.altKey) return null;
  const mod = e.metaKey || e.ctrlKey;
  let other: boolean;
  if (sendWith === "enter") {
    if (e.shiftKey) return null;
    other = mod;
  } else {
    if (!mod) return null;
    other = e.shiftKey;
  }
  return (whileRunning === "steer") !== other ? "now" : "queue";
}

const DICTATION = "edit.startDictation";

function FileChip({
  path,
  name,
  title,
  notice,
  removeLabel,
  disabled,
  onRemove,
}: {
  path: string;
  name: string;
  title: string;
  notice?: AttachmentNotice | null;
  removeLabel: string;
  disabled?: boolean;
  onRemove: () => void;
}) {
  const warn = notice?.level === "warning";
  return (
    <span className={clsx(styles.attachment, warn && styles.attachmentWarning)} title={title}>
      <Icon name={fileIconName(name, path)} size={14} />
      <span className={styles.attachmentName}>{name}</span>
      {warn && <Icon name="warning" size={12} className={styles.attachmentWarnIcon} />}
      <IconButton
        className={styles.removeChip}
        title={removeLabel}
        aria-label={removeLabel}
        disabled={disabled}
        onClick={onRemove}
        icon="close"
        size="small"
      />
    </span>
  );
}

/** True when this client has no direct filesystem access to the project host (web, remote, or phone). */
const usesUploadAttachments = () =>
  !isTauri() || isWebMode() || isRemoteWindow() || hasMachineRoute() || commandsRunElsewhere();

/** Show Context Actions, which in a code block of the composer changes its language. */
const isIntentionsStroke = (stroke: string | null) =>
  bindingsFor("code.showIntentions").some((binding) => normalizeBinding(binding) === stroke);

export function Composer(props: ComposerProps) {
  const { id, root, projectRoot } = props;
  const tx = useTx();
  const members = useProject((s) => s.project?.workspace?.projects);
  const refOf = useCallback(
    (abs: string) => referenceOf({ root, projectRoot, members }, abs),
    [root, projectRoot, members],
  );
  const settings = useAgentSettings();
  const draft = useAgents((s) => s.composers.get(id));
  const text = draft?.text ?? "";
  const editorPath = useComposerEditorPath();
  const removed = draft?.removedEditor;
  const automation = useAgents((s) => s.tasks.get(id)?.automation);
  const taskCapabilities = useAgents((s) => s.tasks.get(id)?.capabilities);
  const capabilities = props.capabilities !== undefined ? props.capabilities : (taskCapabilities ?? null);
  const currentFile =
    settings.attachOpenFile && editorPath && !id.startsWith("edit:") && !automation ? refOf(editorPath) : null;
  const chip =
    currentFile &&
    !removed?.untilSend &&
    removed?.path !== editorPath &&
    !(draft && hasLineReference(draft, currentFile)) &&
    !text.startsWith("!") &&
    !/^\s*\/[a-zA-Z][\w:.-]*(?:\s|$)/.test(text)
      ? currentFile.rel
      : null;
  const dirty = useDocMeta((s) => !!editorPath && !!s[editorPath]?.dirty);
  useEditorChip(id, chip ? editorPath : null, dirty);
  useEffect(() => {
    if (removed && !removed.untilSend && currentFile?.rel && editorPath !== removed.path) {
      updateComposer(id, { removedEditor: undefined });
    }
  }, [id, removed, currentFile?.rel, editorPath]);
  const draftImages = draft?.images ?? NO_IMAGES;
  const unplacedImages = useMemo(() => draftImages.filter((image) => image.inlineNumber == null), [draftImages]);
  const draftFiles = draft?.files;
  const attached = useMemo(() => draftFiles?.filter((f) => f.attached) ?? [], [draftFiles]);
  const [preview, setPreview] = useState<AgentImage | null>(null);
  const [previewAnchor, setPreviewAnchor] = useState<HTMLElement | null>(null);
  const hostRef = useRef<HTMLDivElement>(null);
  const viewRef = useRef<EditorView | null>(null);
  const pendingPastes = useRef(new Map<Text, SelectionRange>());
  const pendingImages = useRef(new Map<symbol, number>());
  const boxRef = useRef<HTMLDivElement>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const placeholderSlot = useRef(new Compartment());
  const readOnlySlot = useRef(new Compartment());
  const contentAttrsSlot = useRef(new Compartment());
  const touch = useFormFactor((s) => s.touch);
  const pasteRawUntilRef = useRef(0);
  /** The third backtick landed while an input method kept a composition open: transform at compositionend. */
  const pendingFence = useRef(false);
  const [expanded, setExpanded] = useState(false);
  const [suggestionCycle, setSuggestionCycle] = useState<{ key: string; index: number }>({ key: "", index: 0 });
  const suggestions = props.suggestions?.filter((s) => s.trim().length > 0) ?? [];
  const suggestionsKey = suggestions.join("\0");
  const suggestionIndex =
    suggestionCycle.key === suggestionsKey ? suggestionCycle.index % Math.max(1, suggestions.length) : 0;
  const activeSuggestion =
    !props.disabled && !props.readOnly && suggestions.length > 0 ? suggestions[suggestionIndex]! : null;
  const [completion, setCompletion] = useState<Completion | null>(null);
  const [files, setFiles] = useState<Item[]>([]);
  const [prs, setPrs] = useState<Item[]>([]);
  const [active, setActive] = useState(0);
  const recalled = useRef<{ index: number; stash: string }>({
    index: -1,
    stash: "",
  });
  const sendWith = props.sendWithOverride ?? settings.sendWith;
  const whileRunning = settings.whileRunning;
  const tasks = useAgents((s) => s.tasks);
  const stashes = useAgents((s) => s.stashes);
  const [stashOpen, setStashOpen] = useState(false);
  const stashAnchor = useRef<HTMLButtonElement>(null);
  const fieldWrapRef = useRef<HTMLDivElement>(null);
  /** The field height the user dragged out of auto sizing; null means auto height. */
  const [userHeight, setUserHeight] = useState<number | null>(null);
  const resizeDrag = useRef<{
    pointerId: number;
    startY: number;
    startHeight: number;
    lastHeight: number;
    minHeight: number;
    maxHeight: number;
    moved: boolean;
  } | null>(null);

  const composerFieldMinHeight = () => {
    const el = fieldWrapRef.current;
    const min = el ? parseFloat(getComputedStyle(el).minHeight) : Number.NaN;
    return Number.isFinite(min) && min > 0 ? min : MIN_COMPOSER_FIELD_HEIGHT;
  };

  const composerFieldMaxHeight = () => {
    const viewport =
      window.innerHeight > 0 ? window.innerHeight * COMPOSER_MAX_VIEWPORT_FRACTION : MAX_COMPOSER_FIELD_HEIGHT;
    return Math.max(MIN_COMPOSER_FIELD_HEIGHT, Math.min(viewport, MAX_COMPOSER_FIELD_HEIGHT));
  };

  const currentComposerFieldHeight = (minHeight: number) => {
    if (userHeight != null) return userHeight;
    const rect = fieldWrapRef.current?.getBoundingClientRect();
    return rect && rect.height > 0 ? rect.height : minHeight;
  };

  const applyComposerFieldHeight = (height: number) => {
    const box = boxRef.current;
    if (!box) return;
    box.style.setProperty("--composer-user-height", `${height}px`);
    box.dataset.resized = "";
  };

  const resetComposerFieldHeight = () => {
    const box = boxRef.current;
    box?.style.removeProperty("--composer-user-height");
    delete box?.dataset.resized;
    setUserHeight(null);
  };

  const nudgeComposerFieldHeight = (delta: number) => {
    const minHeight = composerFieldMinHeight();
    const maxHeight = composerFieldMaxHeight();
    const next = clampComposerFieldHeight(currentComposerFieldHeight(minHeight) + delta, minHeight, maxHeight);
    applyComposerFieldHeight(next);
    setUserHeight(next);
  };

  const startComposerResize = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    const minHeight = composerFieldMinHeight();
    const maxHeight = composerFieldMaxHeight();
    const startHeight = clampComposerFieldHeight(currentComposerFieldHeight(minHeight), minHeight, maxHeight);
    if (expanded) setExpanded(false);
    resizeDrag.current = {
      pointerId: e.pointerId,
      startY: e.clientY,
      startHeight,
      lastHeight: startHeight,
      minHeight,
      maxHeight,
      moved: false,
    };
    e.currentTarget.setPointerCapture?.(e.pointerId);
  };

  const moveComposerResize = (e: ReactPointerEvent<HTMLDivElement>) => {
    const drag = resizeDrag.current;
    if (!drag || drag.pointerId !== e.pointerId) return;
    // The handle is on the top edge, so dragging up grows the field.
    const next = clampComposerFieldHeight(drag.startHeight + (drag.startY - e.clientY), drag.minHeight, drag.maxHeight);
    if (next === drag.lastHeight) return;
    drag.lastHeight = next;
    drag.moved = true;
    applyComposerFieldHeight(next);
  };

  const finishComposerResize = (e: ReactPointerEvent<HTMLDivElement>) => {
    const drag = resizeDrag.current;
    if (!drag || drag.pointerId !== e.pointerId) return;
    resizeDrag.current = null;
    if (e.currentTarget.hasPointerCapture?.(e.pointerId)) {
      e.currentTarget.releasePointerCapture?.(e.pointerId);
    }
    if (drag.moved) {
      applyComposerFieldHeight(drag.lastHeight);
      setUserHeight(drag.lastHeight);
    } else {
      if (userHeight == null) resetComposerFieldHeight();
      // A plain click is one on the text area, as it is below the grip.
      if (e.type === "pointerup") viewRef.current?.focus();
    }
  };

  const onComposerResizeKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (e.key !== "ArrowUp" && e.key !== "ArrowDown") return;
    e.preventDefault();
    e.stopPropagation();
    const step = e.shiftKey ? COMPOSER_RESIZE_LARGE_STEP : COMPOSER_RESIZE_STEP;
    nudgeComposerFieldHeight(e.key === "ArrowUp" ? step : -step);
  };

  /** Replaces `from`–`to` with `insert` and puts the caret at `caret` (after the insert by default). */
  const replace = useCallback((from: number, to: number, insert: string, caret = from + insert.length) => {
    const view = viewRef.current;
    if (!view || view.state.readOnly) return;
    view.dispatch({
      changes: { from, to, insert },
      selection: { anchor: caret },
      userEvent: "input.complete",
    });
    view.focus();
  }, []);
  /** Applies the deferred code-block transform after the current update tick. */
  const tryFenceTransformRef = useRef<() => void>(() => {});
  const tryFenceTransform = () => {
    const view = viewRef.current;
    if (!pendingFence.current || !view || view.state.readOnly) return;
    pendingFence.current = false;
    const change = fenceAutoCreateAtLine(view.state.doc.toString(), view.state.selection.main.head);
    if (change) replace(change.from, change.to, change.insert, change.caret);
  };

  const setText = (value: string, caret = value.length) => {
    const view = viewRef.current;
    if (view) replace(0, view.state.doc.length, value, caret);
  };

  /** Fills in the suggestion. Leaves the focus alone, so a tap doesn't raise the on-screen keyboard. */
  const acceptSuggestion = () => {
    const view = viewRef.current;
    if (!view || !activeSuggestion || view.state.readOnly) return;
    view.dispatch({
      changes: { from: 0, to: view.state.doc.length, insert: activeSuggestion },
      selection: { anchor: activeSuggestion.length },
      userEvent: "input.complete",
    });
  };
  const cycleSuggestion = (delta: 1 | -1) =>
    setSuggestionCycle({
      key: suggestionsKey,
      index: (suggestionIndex + delta + suggestions.length) % suggestions.length,
    });

  // Late-bound handlers: the editor is created once per draft, the props change every render.
  const onKeyDownRef = useRef<(e: KeyboardEvent, view: EditorView) => boolean>(() => false);
  const pasteHistoryRef = useRef<(view: EditorView) => void>(() => {});
  const onPasteRef = useRef<(e: ClipboardEvent, view: EditorView) => boolean>(() => false);
  const onContextMenuRef = useRef<(e: MouseEvent, view: EditorView) => boolean>(() => false);
  const onUpdateRef = useRef<(u: ViewUpdate) => void>(() => {});

  useLayoutEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    const pending = pendingImages.current;
    const pastes = pendingPastes.current;
    const view = new EditorView({
      parent: host,
      state: EditorState.create({
        doc: composerDraft(id).text,
        extensions: [
          history(),
          drawSelection(),
          imeSyllableSpaces,
          EditorView.lineWrapping,
          placeholderSlot.current.of([]),
          readOnlySlot.current.of([]),
          contentAttrsSlot.current.of([]),
          Prec.highest(
            EditorView.domEventHandlers({
              keydown: (e, v) => onKeyDownRef.current(e, v),
              paste: (e, v) => onPasteRef.current(e, v),
              copy: (_, v) => {
                if (v.hasFocus)
                  recordClipboard(
                    copiedText(v.state),
                    v.state.selection.ranges.every((r) => r.empty),
                  );
                return false;
              },
              cut: (_, v) => {
                if (v.hasFocus)
                  recordClipboard(
                    copiedText(v.state),
                    v.state.selection.ranges.every((r) => r.empty),
                  );
                return false;
              },
              contextmenu: (e, v) => onContextMenuRef.current(e, v),
              // An input method that keeps a composition open reconciles any dispatch made
              // while it is open back to the DOM: transform the block once it ends.
              compositionend: () => {
                if (pendingFence.current) setTimeout(() => tryFenceTransformRef.current(), 0);
                return false;
              },
            }),
          ),
          referenceExtensions(),
          formatExtensions(),
          lineDirectionExtensions(),
          composerImageExtensions(),
          keymap.of([
            { key: "Enter", run: insertNewline, shift: insertNewline },
            { key: "Mod-Enter", run: insertNewline },
          ]),
          keymap.of([...standardKeymap, ...historyKeymap]),
          EditorView.updateListener.of((u) => onUpdateRef.current(u)),
        ],
      }),
    });
    const initial = composerDraft(id);
    view.dispatch({
      effects: [setReferences.of(initial.files), setComposerImages.of(initial.images)],
      annotations: Transaction.addToHistory.of(false),
    });
    viewRef.current = view;
    recalled.current = { index: -1, stash: "" };
    setExpanded(false);
    const disposeHover = referenceHover(host);
    const disposePasteHistory = registerToolPasteHistory(
      view.dom,
      () => pasteHistoryRef.current(view),
      () => view.dom.isConnected && !view.state.readOnly,
    );
    return () => {
      disposeHover();
      disposePasteHistory();
      pending.clear();
      pastes.clear();
      viewRef.current = null;
      view.destroy();
    };
  }, [id]);

  useLayoutEffect(() => {
    let content: string | HTMLElement = tx(props.placeholder);
    if (activeSuggestion && touch) {
      viewRef.current?.dispatch({
        effects: placeholderSlot.current.reconfigure(
          touchSuggestion({
            text: activeSuggestion,
            useLabel: tx("Use"),
            useHint: tx("Use suggestion"),
            onUse: acceptSuggestion,
            count: suggestions.length > 1 ? `${suggestionIndex + 1}/${suggestions.length}` : null,
            nextHint: tx("Next suggestion"),
            onNext: () => cycleSuggestion(1),
          }),
        ),
      });
      return;
    }
    if (activeSuggestion) {
      const wrap = document.createElement("span");
      wrap.className = styles.ghostWrap ?? "";
      wrap.setAttribute("data-prompt-suggestion", "");
      wrap.append(document.createTextNode(activeSuggestion));
      const key = document.createElement("kbd");
      key.className = styles.ghostKey ?? "";
      key.textContent = "Tab";
      wrap.append(key);
      if (suggestions.length > 1) {
        const count = document.createElement("span");
        count.className = styles.ghostCount ?? "";
        count.textContent = `${suggestionIndex + 1}/${suggestions.length}`;
        wrap.append(count);
      }
      content = wrap;
    }
    viewRef.current?.dispatch({
      effects: placeholderSlot.current.reconfigure(placeholderText(content)),
    });
    // oxlint-disable-next-line react-hooks/exhaustive-deps -- the callbacks only read what is listed
  }, [props.placeholder, activeSuggestion, suggestionsKey, suggestionIndex, touch, tx, id]);

  useLayoutEffect(() => {
    viewRef.current?.dispatch({
      effects: readOnlySlot.current.reconfigure(EditorState.readOnly.of(!!props.readOnly)),
    });
  }, [props.readOnly, id]);

  useLayoutEffect(() => {
    viewRef.current?.dispatch({
      effects: contentAttrsSlot.current.reconfigure(
        EditorView.contentAttributes.of({
          "aria-multiline": "true",
          ...proseEditorAttributes(touch, {
            enterKeyHint: sendWith === "enter" ? "send" : "enter",
          }),
        }),
      ),
    });
  }, [touch, sendWith, id]);

  useLayoutEffect(() => {
    viewRef.current?.contentDOM.setAttribute("aria-label", tx("Message"));
  }, [tx, id]);

  // The store's text changed elsewhere (a quote, Send to Agent, a restored message).
  useLayoutEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    const textChanged = view.state.doc.toString() !== text;
    if (!textChanged && view.state.field(composerImages).images === draftImages) return;
    view.dispatch({
      ...(textChanged && {
        changes: { from: 0, to: view.state.doc.length, insert: text },
        selection: { anchor: text.length },
      }),
      effects: setComposerImages.of(draftImages),
      annotations: [fromStore.of(true), Transaction.addToHistory.of(textChanged)],
    });
  }, [text, draftImages, id]);

  useLayoutEffect(() => {
    viewRef.current?.dispatch({ effects: setReferences.of(draftFiles ?? []) });
  }, [draftFiles, id]);

  useLayoutEffect(() => {
    viewRef.current?.dispatch({ effects: setCommands.of(props.commands) });
  }, [props.commands, id]);

  const onUpdate = (u: ViewUpdate) => {
    if (u.docChanged) {
      for (const [read, at] of pendingImages.current) pendingImages.current.set(read, u.changes.mapPos(at, -1));
      const pastes = pendingPastes.current;
      for (const [doc, range] of pastes) {
        u.changes.iterChangedRanges((from, to) => {
          if (from < range.to && to > range.from) pastes.delete(doc);
        });
        if (pastes.has(doc)) pastes.set(doc, range.map(u.changes));
      }
      // The third backtick auto-creates a code block once it is in the document, also when an
      // input method committed it: a keydown trigger would race the open composition.
      const change =
        !u.transactions.some((t) => t.annotation(fromStore)) &&
        fenceAutoCreateAfterInsert(
          u.startState.doc.toString(),
          u.startState.selection.main.head,
          u.state.doc.toString(),
          u.state.selection.main.head,
        );
      if (change) {
        // Dead-key input sources on macOS WebKit keep `composing` true on the 3rd backtick
        // commit; run the transform on the next tick so it fires immediately instead of
        // waiting for a 4th key to end composition.
        if (u.view.composing || u.view.compositionStarted) {
          pendingFence.current = true;
          setTimeout(() => tryFenceTransformRef.current(), 0);
        } else replace(change.from, change.to, change.insert, change.caret);
        return;
      }
      if (!u.transactions.some((t) => t.annotation(fromStore))) {
        updateComposer(id, { text: u.state.doc.toString(), images: u.state.field(composerImages).images });
      }
    }
    if (u.focusChanged && !u.view.hasFocus) {
      setCompletion(null);
      return;
    }
    if (u.docChanged || u.selectionSet) {
      const composing = u.view.composing || u.view.compositionStarted;
      setCompletion(composing ? null : completionAt(u.state.doc.toString(), u.state.selection.main.head));
      if (u.docChanged) setActive(0);
    }
  };

  useEffect(() => {
    // Arrowing onto New Task should leave focus on the tab, ready for the next arrow.
    if (props.autoFocus && !document.activeElement?.closest('[data-agent-tabs] [role="tab"]')) viewRef.current?.focus();
  }, [props.autoFocus, id]);

  const focus = useAgents((s) => (s.focus?.key === id ? s.focus.seq : 0));
  useEffect(() => {
    const view = viewRef.current;
    if (!focus || !view) return;
    view.focus();
    view.dispatch({
      selection: { anchor: view.state.doc.length },
      scrollIntoView: true,
    });
  }, [focus]);

  const previousFocusRequest = useRef(props.focusRequest);
  useEffect(() => {
    if (previousFocusRequest.current === props.focusRequest) return;
    previousFocusRequest.current = props.focusRequest;
    const view = viewRef.current;
    if (!props.focusRequest || props.disabled || !view) return;
    view.focus();
    view.dispatch({ scrollIntoView: true });
  }, [props.focusRequest, props.disabled]);

  // `@` completion: project file search, mapped into the task's directory.
  useEffect(() => {
    if (completion?.kind !== "file") return;
    let alive = true;
    const query = completion.query;
    const timer = setTimeout(() => {
      if (query.startsWith("#")) {
        // `@#name`: a symbol, referenced by its file and line.
        call(commands.findSymbols(query.slice(1), "all", MAX_ITEMS))
          .then((found) => {
            if (!alive) return;
            setFiles(
              found.map((symbol) => {
                const ref = refOf(symbol.path);
                return { kind: "symbol", symbol, path: ref?.path ?? symbol.path, rel: ref?.rel ?? symbol.relPath };
              }),
            );
          })
          .catch(() => alive && setFiles([]));
        return;
      }
      if (isPathQuery(query)) {
        // Outside the index: list the directory typed so far.
        const typed = /(^|\/)\.\.?$/.test(query) ? `${query}/` : query;
        const dirPart = typed.slice(0, typed.lastIndexOf("/") + 1);
        const last = typed.slice(dirPart.length);
        call(commands.pathCompletions(`${typed.startsWith("/") ? "" : root}/_`, typed))
          .then((found) => {
            if (!alive) return;
            setFiles(
              found
                .filter((f) => f.name.toLowerCase().startsWith(last.toLowerCase()))
                .slice(0, MAX_ITEMS)
                .map((f) => {
                  const rel = `${dirPart}${f.name}`;
                  return {
                    kind: "file",
                    rel,
                    dir: f.dir,
                    path: resolveTyped(root, rel),
                  };
                }),
            );
          })
          .catch(() => alive && setFiles([]));
        return;
      }
      Promise.all([call(commands.findFiles(query, MAX_ITEMS)), call(commands.findDirs(query, MAX_ITEMS))])
        .then(async ([found, dirs]) => {
          if (!alive) return;
          // A bare `@`: the files open in editors, then the root (the index has nothing to
          // match on).
          if (!query && found.length + dirs.length === 0) {
            const open: Item[] = [];
            for (const path of openEditorPaths()) {
              const ref = isVirtualUri(path) ? null : refOf(path);
              if (!ref || ref.rel === "." || open.some((o) => o.kind === "file" && o.rel === ref.rel)) continue;
              open.push({ kind: "file", ...ref });
              if (open.length >= MAX_OPEN_EDITORS) break;
            }
            const top = await call(commands.pathCompletions(`${root}/_`, "")).catch(() => []);
            if (!alive) return;
            const listed: Item[] = top.slice(0, MAX_ITEMS).map((f) => ({
              kind: "file",
              rel: f.name,
              dir: f.dir,
              path: resolveTyped(root, f.name),
            }));
            setFiles(
              open.length
                ? [{ kind: "section", source: "open" }, ...open, { kind: "section", source: "project" }, ...listed]
                : listed,
            );
            return;
          }
          setFiles(
            mergeMatches(found, dirs, MAX_ITEMS).map((f) => {
              const ref = refOf(f.path) ?? { path: f.path, rel: f.rel };
              // The index names a file from the window's root; the highlight follows the shorter name.
              const cut = f.rel.endsWith(ref.rel) ? f.rel.length - ref.rel.length : null;
              const indices = cut === null ? [] : f.indices.filter((i) => i >= cut).map((i) => i - cut);
              return { kind: "file", rel: ref.rel, dir: f.dir, indices, path: ref.path };
            }),
          );
        })
        .catch(() => alive && setFiles([]));
    }, 60);
    return () => {
      alive = false;
      clearTimeout(timer);
    };
  }, [completion?.kind, completion?.query, root, refOf]);

  // `#` completion: GitHub pull requests of the project repository.
  useEffect(() => {
    if (completion?.kind !== "pr") return;
    if (typeof commands.ghPrList !== "function") return;
    let alive = true;
    const query = completion.query;
    const timer = setTimeout(() => {
      call(
        commands.ghPrList(projectRoot || null, {
          state: "all",
          authorMe: false,
          reviewRequested: false,
          assigneeMe: false,
          search: query,
          limit: MAX_ITEMS,
        }),
      )
        .then((found) => {
          if (!alive) return;
          const q = query.toLowerCase();
          const filtered = q
            ? found.filter((p) => String(p.number).includes(q) || p.title.toLowerCase().includes(q))
            : found;
          setPrs(filtered.slice(0, MAX_ITEMS).map((pr) => ({ kind: "pr", pr })));
        })
        .catch(() => alive && setPrs([]));
    }, 100);
    return () => {
      alive = false;
      clearTimeout(timer);
    };
  }, [completion?.kind, completion?.query, projectRoot]);

  // `!` completion: paths under the task's folder for the word being typed.
  // Every task's `!` commands, for a conversation that hasn't run one yet.
  const recentCommands = useAgents((s) => s.history);
  const [shellFound, setShellFound] = useState<{ query: string; items: Item[] } | null>(null);
  const shellQuery = completion?.kind === "shell" && completion.query ? completion.query : null;
  useEffect(() => {
    if (shellQuery === null) return;
    let alive = true;
    const typed = /(^|\/)\.\.?$/.test(shellQuery) ? `${shellQuery}/` : shellQuery;
    const dirPart = typed.slice(0, typed.lastIndexOf("/") + 1);
    const last = typed.slice(dirPart.length);
    const timer = setTimeout(() => {
      call(commands.pathCompletions(`${typed.startsWith("/") ? "" : root}/_`, typed))
        .then((found) => {
          if (!alive) return;
          setShellFound({
            query: shellQuery,
            items: found
              .filter((f) => f.name.startsWith(last) && `${dirPart}${f.name}` !== shellQuery)
              .slice(0, MAX_ITEMS)
              .map((f) => ({ kind: "shell", text: `${dirPart}${f.name}`, dir: f.dir })),
          });
        })
        .catch(() => alive && setShellFound({ query: shellQuery, items: [] }));
    }, 60);
    return () => {
      alive = false;
      clearTimeout(timer);
    };
  }, [shellQuery, root]);

  const items: Item[] = useMemo(() => {
    if (!completion) return [];
    if (completion.kind === "shell") {
      const earlier: Item[] = completion.command
        ? shellHistoryMatches([...props.history, ...recentCommands], completion.query, MAX_ITEMS).map((text) => ({
            kind: "shell",
            text,
            history: true,
          }))
        : [];
      return shellFound?.query === shellQuery ? [...earlier, ...shellFound.items] : earlier;
    }
    if (completion.kind === "pr") {
      return prs.length > 0 ? [{ kind: "section", source: "prs" }, ...prs] : [];
    }
    if (completion.kind === "file") {
      const q = completion.query.toLowerCase();
      if (q.startsWith("#") || isPathQuery(q)) return files;
      // `@problems`, `@terminal`, `@changes`…: what features offer, above the files.
      const sources = getAgentContextSources().filter((s) => s.id.startsWith(q));
      // Matching sessions (other threads) when typing a query.
      const matchedSessions: Item[] = q
        ? [...tasks.values()]
            .filter(
              (t) =>
                t.id !== id &&
                t.status !== "archived" &&
                !!t.title &&
                (t.title.toLowerCase().includes(q) || (branchLabel(t.branch)?.toLowerCase().includes(q) ?? false)),
            )
            .sort((a, b) => (b.updatedMs ?? 0) - (a.updatedMs ?? 0))
            .slice(0, MAX_SESSION_ITEMS)
            .map((task) => ({ kind: "session" as const, task }))
        : [];
      const offered = (group: ComposerMention["group"]) => (props.mentions ?? []).filter((m) => m.group === group);
      const sectionOf = (source: ComposerMention["group"], mentions: ComposerMention[]): Item[] =>
        mentions.length
          ? [{ kind: "section", source }, ...mentions.map((mention) => ({ kind: "mention" as const, mention }))]
          : [];
      const mentioned = (["members", "agents", "machines"] as const).flatMap((group) =>
        sectionOf(
          group,
          offered(group).filter((m) => !q || m.name.toLowerCase().includes(q)),
        ),
      );
      const matchedSubagents = matchSubagents(offered("subagents"), q, MAX_SUBAGENT_ITEMS);
      const subagents = sectionOf("subagents", matchedSubagents);
      // Enter keeps choosing the file, unless a subagent's name starts with what was typed.
      const subagentsFirst = !!matchedSubagents[0]?.name.toLowerCase().startsWith(q);
      if (!sources.length && !matchedSessions.length && !mentioned.length && !subagents.length) return files;
      const out: Item[] = subagentsFirst ? [...mentioned, ...subagents] : mentioned;
      if (sources.length) {
        out.push(
          { kind: "section", source: "context" },
          ...sources.map((source) => ({ kind: "context" as const, source })),
        );
      }
      if (files.length) {
        if (files[0]?.kind === "section") out.push(...files);
        else out.push({ kind: "section", source: "files" }, ...files);
      }
      if (!subagentsFirst) out.push(...subagents);
      if (matchedSessions.length) {
        out.push({ kind: "section", source: "sessions" }, ...matchedSessions);
      }
      return out;
    }
    if (completion.kind === "commandArg") {
      return commandArgSuggestions(props.commands, completion.command, completion.subcommand, completion.query).map(
        (choice) => ({
          kind: "commandArg" as const,
          command: completion.command,
          subcommand: completion.subcommand,
          choice,
        }),
      );
    }
    const openPickerCommands: AgentCommand[] = [];
    if (props.onOpenMcp && !props.commands.some((c) => c.name === "mcp")) {
      openPickerCommands.push({
        name: "mcp",
        description: tx("Configure MCP servers for this session"),
        hint: null,
        source: "command" as const,
      });
    }
    if (props.onOpenSkills && !props.commands.some((c) => c.name === "skills")) {
      openPickerCommands.push({
        name: "skills",
        description: tx("Configure skills for this session"),
        hint: null,
        source: "command" as const,
        choices: [],
      });
    }
    if (props.onOpenMemory && !props.commands.some((c) => c.name === "memory" || c.name === "memories")) {
      openPickerCommands.push({
        name: "memory",
        description: tx("Configure memory and instructions for this session"),
        hint: null,
        source: "command" as const,
        choices: [],
      });
    }
    const availableCommands =
      openPickerCommands.length > 0
        ? completion.query.length > 0
          ? [...openPickerCommands, ...props.commands]
          : [...props.commands, ...openPickerCommands]
        : props.commands;
    const out: Item[] = [];
    let source: "command" | "skill" | undefined;
    for (const command of matchCommands(availableCommands, completion.query)) {
      const next = command.source ?? "command";
      if (source !== next) {
        source = next;
        out.push({ kind: "section", source });
      }
      out.push({ kind: "command", command });
    }
    return out;
  }, [
    completion,
    files,
    prs,
    tasks,
    id,
    shellFound,
    shellQuery,
    recentCommands,
    props.history,
    props.commands,
    props.onOpenMcp,
    props.onOpenSkills,
    props.onOpenMemory,
    props.mentions,
    tx,
  ]);
  const activeIndex = items[active] && !isSection(items[active]!) ? active : firstSelectable(items, isSection);
  const activeItem = items[activeIndex];
  const showSubcommandHint =
    completion?.kind === "command" &&
    activeItem?.kind === "command" &&
    ((activeItem.command.name === "mcp" && !!props.onOpenMcp) ||
      (activeItem.command.name === "skills" && !!props.onOpenSkills) ||
      ((activeItem.command.name === "memory" || activeItem.command.name === "memories") && !!props.onOpenMemory)) &&
    commandChoices(activeItem.command).length > 0;
  const open = !!completion && items.some((item) => !isSection(item));
  // Re-anchor as the caret moves, including wrapping and scrolling within the message.
  const [completionAnchor, setCompletionAnchor] = useState<VirtualElement | null>(null);
  useLayoutEffect(() => {
    const view = viewRef.current;
    if (!view || !completion) {
      setCompletionAnchor(null);
      return;
    }
    setCompletionAnchor({
      contextElement: view.contentDOM,
      getBoundingClientRect: () => {
        const caret = view.state.selection.main;
        const rect = view.coordsAtPos(caret.head, caret.assoc || -1);
        return rect
          ? new DOMRect(rect.left, rect.top, 0, rect.bottom - rect.top)
          : view.contentDOM.getBoundingClientRect();
      },
    });
  }, [completion]);
  const [popupWidth, setPopupWidth] = useState<number | null>(null);
  useLayoutEffect(() => {
    if (!open) return;
    const width = boxRef.current?.getBoundingClientRect().width ?? 0;
    setPopupWidth(width > 0 ? Math.round(width) : null);
  }, [open]);

  /** Enter or a click references the item; Tab on a folder keeps completing inside it. */
  const accept = (item: Item | undefined, descend = false) => {
    if (!item || item.kind === "section" || !completion) return;
    const current = viewRef.current?.state.doc.toString() ?? text;
    if (item.kind === "pr") {
      const next = applyCompletion(current, completion, item.pr.url);
      setText(next.text, next.caret);
      setCompletion(null);
      return;
    }
    if (item.kind === "session") {
      const view = viewRef.current;
      const at = completion;
      setCompletion(null);
      if (!view || view.state.readOnly) return;
      const expectedToken = view.state.doc.sliceString(at.from, at.to);
      const cached = useAgents.getState().entries.get(item.task.id);
      const loadEntries =
        cached !== undefined && !firstEntry(cached)
          ? Promise.resolve(cached)
          : readEntries(item.task.id, null).catch(() => []);
      void loadEntries.then((entries) => {
        if (!view.dom.isConnected || view.state.readOnly) return;
        const doc = view.state.doc;
        if (at.from > doc.length || at.to > doc.length || doc.sliceString(at.from, at.to) !== expectedToken) return;
        insertBlock(view, at.from, at.to, "text", summarizeSessionReference(item.task, entries));
      });
      return;
    }
    if (item.kind === "mention") {
      const next = applyCompletion(current, completion, item.mention.insert ?? `@${item.mention.name}`);
      setText(next.text, next.caret);
      setCompletion(null);
      return;
    }
    if (item.kind === "context") {
      const view = viewRef.current;
      const at = completion;
      setCompletion(null);
      if (!view || view.state.readOnly) return;
      const expectedToken = view.state.doc.sliceString(at.from, at.to);
      void item.source.resolve().then(
        (context) => {
          if (viewRef.current !== view || !view.dom.isConnected || view.state.readOnly) return;
          const doc = view.state.doc;
          if (at.from > doc.length || at.to > doc.length || doc.sliceString(at.from, at.to) !== expectedToken) return;
          if (!context) {
            replace(at.from, at.to, "");
            notifications().notify({
              level: "info",
              title: tx(item.source.title),
              body: tx("Nothing to add right now"),
            });
          } else if (context.kind === "block") {
            insertBlock(view, at.from, at.to, context.info, context.text);
          } else {
            const refs = context.paths.flatMap((path) => {
              const ref = refOf(path);
              return ref && ref.rel !== "." && !/\s/.test(ref.rel) ? [ref] : [];
            });
            const known = new Set(composerDraft(id).files.map((f) => f.path));
            updateComposer(id, { files: [...composerDraft(id).files, ...refs.filter((r) => !known.has(r.path))] });
            replace(at.from, at.to, refs.length ? `${refs.map((r) => mentionOf(r.rel)).join(" ")} ` : "");
          }
        },
        (error: unknown) => {
          if (viewRef.current !== view || !view.dom.isConnected) return;
          notifications().notify({ level: "error", title: tx(item.source.title), body: String(error) });
        },
      );
      return;
    }
    if (item.kind === "shell") {
      if (item.history) {
        setText(`!${item.text}`, item.text.length + 1);
      } else if (item.dir) {
        // A folder keeps completing inside it, as a shell's Tab does.
        replace(completion.from, completion.to, `${item.text}/`);
        return;
      } else {
        const next = applyCompletion(current, completion, item.text);
        setText(next.text, next.caret);
      }
      setCompletion(null);
      return;
    }
    if (item.kind === "symbol") {
      const rel = item.rel;
      const line = item.symbol.range.start.line + 1;
      updateComposer(id, { files: [...composerDraft(id).files, { path: item.path, rel } satisfies FileRef] });
      const next = applyCompletion(current, completion, mentionOf(rel, { from: line, to: line }));
      setText(next.text, next.caret);
      setCompletion(null);
      return;
    }
    const keepsArgCompletion = (next: { text: string; caret: number }) => {
      if (next.text.slice(next.caret).trim()) return false;
      const follow = completionAt(next.text, next.caret);
      return (
        follow?.kind === "commandArg" &&
        commandArgSuggestions(props.commands, follow.command, follow.subcommand, follow.query).length > 0
      );
    };
    if (item.kind === "commandArg") {
      const next = applyCompletion(current, completion, item.choice.name);
      setText(next.text, next.caret);
      if (keepsArgCompletion(next)) return;
      setCompletion(null);
      return;
    }
    if (item.kind === "file") {
      const rel = item.dir ? `${item.rel}/` : item.rel;
      // A folder stays referenced while its `@folder/` is left as typed (`toPrompt`).
      updateComposer(id, {
        files: [...composerDraft(id).files, { path: item.path, rel } satisfies FileRef],
      });
      if (item.dir && descend) {
        replace(completion.from, completion.to, mentionOf(rel));
        return;
      }
      const next = applyCompletion(current, completion, mentionOf(rel));
      setText(next.text, next.caret);
    } else if (
      item.command.name === "mcp" &&
      props.onOpenMcp &&
      !(descend && commandChoices(item.command).length > 0)
    ) {
      replace(completion.from, completion.to, "");
      setCompletion(null);
      props.onOpenMcp();
      return;
    } else if (
      item.command.name === "skills" &&
      props.onOpenSkills &&
      !(descend && commandChoices(item.command).length > 0)
    ) {
      replace(completion.from, completion.to, "");
      setCompletion(null);
      props.onOpenSkills();
      return;
    } else if (
      (item.command.name === "memory" || item.command.name === "memories") &&
      props.onOpenMemory &&
      !(descend && commandChoices(item.command).length > 0)
    ) {
      replace(completion.from, completion.to, "");
      setCompletion(null);
      props.onOpenMemory();
      return;
    } else {
      const next = applyCompletion(current, completion, `/${item.command.name}`);
      setText(next.text, next.caret);
      if (keepsArgCompletion(next)) return;
    }
    setCompletion(null);
  };

  const [fileOver, setFileOver] = useState(false);

  /**
   * Adds paths as `@` references (a file or a folder), each once. A path outside the workspace's
   * projects is attached when `attachOutside` (local clipboard or drop), else skipped with a
   * notice; so is a folder dragged from the Project view, which can't be attached.
   */
  const addPaths = useCallback(
    (paths: readonly string[], attachOutside = false) => {
      const current = composerDraft(id);
      const known = new Set(toPrompt(current).files);
      const files = current.files.filter((f) => known.has(f.path));
      const refs: FileRef[] = [];
      let skipped = 0;
      for (const raw of paths) {
        if (!/^(\/|[A-Za-z]:[\\/])/.test(raw)) continue;
        const ref = refOf(raw);
        if (ref === null) {
          if (!attachOutside || /[\\/]$/.test(raw) || isRemoteWindow() || hasMachineRoute() || commandsRunElsewhere()) {
            skipped++;
            continue;
          }
          if (known.has(raw)) continue;
          known.add(raw);
          refs.push({
            path: raw,
            rel: basename(resolveTyped("", raw.replace(/\\/g, "/"))),
            attached: true,
          });
          continue;
        }
        if (known.has(ref.path)) continue;
        known.add(ref.path);
        // The Project view marks a folder with a trailing slash; its reference keeps it.
        refs.push(/[\\/]$/.test(raw) && ref.rel !== "." ? { ...ref, rel: `${ref.rel}/` } : ref);
      }
      if (skipped)
        notifications().notify({ level: "info", title: tx("Only files of this window's projects can be referenced") });
      if (!refs.length) return;
      const mentions = refs.flatMap((r) => (r.attached ? [] : [mentionOf(r.rel)])).join(" ");
      const glue = current.text && !/\s$/.test(current.text) ? " " : "";
      const text = mentions ? `${current.text}${glue}${mentions} ` : current.text;
      updateComposer(id, { text, files: [...files, ...refs] });
    },
    [id, refOf, tx],
  );

  /** Image reads finish asynchronously; keep the insertion point where the action started. */
  const rememberImageCaret = useCallback((): ((list: AgentImage[]) => void) => {
    const view = viewRef.current;
    if (!view) return () => undefined;
    const read = Symbol();
    pendingImages.current.set(read, view.state.selection.main.head);
    return (list) => {
      const at = pendingImages.current.get(read);
      pendingImages.current.delete(read);
      if (at === undefined || viewRef.current !== view || !list.length) return;
      const current = composerDraft(id);
      const text = view.state.doc.toString();
      let number = highestImageNumber(current.images, current.imageSequence);
      const images = list.map((image) => {
        do {
          number++;
        } while (text.includes(imageLabel(number)));
        return withImageNumber(image, number);
      });
      const insert = images.map((image) => imageLabel(image.inlineNumber)).join(" ");
      const { head, empty } = view.state.selection.main;
      const moveCaret = empty && head === at;
      view.dispatch({
        changes: { from: at, insert },
        effects: setComposerImages.of([...current.images, ...images]),
        ...(moveCaret && { selection: { anchor: at + insert.length }, scrollIntoView: true }),
        annotations: isolateHistory.of("full"),
        userEvent: "input.paste",
      });
      if (moveCaret) view.focus();
    };
  }, [id]);

  const notifyFileTooLarge = useCallback(
    (name: string) =>
      notifications().notify({ level: "warning", title: "File too large", body: tx`${name} is over 25 MB.` }),
    [tx],
  );

  /** Uploads files to the project host, which attaches its read-only copies. */
  const stageFiles = useCallback(
    (picked: readonly File[]) => {
      const taskId = useAgents.getState().tasks.has(id) ? id : null;
      for (const file of picked) {
        const name = file.name || "attachment";
        if (file.size > MAX_UPLOAD_ATTACHMENT_BYTES) {
          notifyFileTooLarge(name);
          continue;
        }
        const reader = new FileReader();
        reader.onerror = () => notifications().notify({ level: "error", title: tx("Cannot attach file"), body: name });
        reader.onloadend = () => {
          const raw = typeof reader.result === "string" ? reader.result : "";
          const comma = raw.indexOf(",");
          const dataBase64 = comma >= 0 ? raw.slice(comma + 1) : "";
          if (!dataBase64) return;
          void call(commands.agentStageAttachment(taskId, name, dataBase64)).then(
            (staged) => {
              const current = composerDraft(id);
              if (current.files.some((f) => f.path === staged.path)) return;
              updateComposer(id, {
                files: [
                  ...current.files,
                  {
                    path: staged.path,
                    rel: staged.name,
                    attached: true,
                    size: staged.size,
                    mimeType: staged.mimeType ?? undefined,
                    staged: true,
                  },
                ],
              });
            },
            (error: unknown) =>
              notifications().notify({ level: "error", title: tx("Cannot attach file"), body: String(error) }),
          );
        };
        reader.readAsDataURL(file);
      }
    },
    [id, notifyFileTooLarge, tx],
  );

  /**
   * Attaches files of this computer (clipboard, drop or dialog). The host of a remote window
   * cannot read their paths, so their contents are uploaded to it.
   */
  const attachLocalPaths = useCallback(
    async (paths: readonly string[]) => {
      if (!isRemoteWindow()) return addPaths(paths, true);
      for (const path of paths) {
        const name = basename(path);
        try {
          // oxlint-disable-next-line no-await-in-loop -- one file of up to 25 MB in memory at a time
          const file = await readDesktopFile(path, MAX_UPLOAD_ATTACHMENT_BYTES);
          if (file) stageFiles([file]);
          else notifyFileTooLarge(name);
        } catch {
          notifications().notify({ level: "error", title: tx("Cannot attach file"), body: name });
        }
      }
    },
    [addPaths, notifyFileTooLarge, stageFiles, tx],
  );

  const addLocalFiles = useCallback(
    async (rawPaths: readonly string[], insert = rememberImageCaret()) => {
      const paths = rawPaths.map(ipcPath);
      if (!paths.some((path) => IMAGE_EXTENSIONS.test(path))) {
        insert([]);
        return attachLocalPaths(paths);
      }
      const view = viewRef.current;
      const entries = await Promise.all(
        paths.map(async (path) => {
          const url = IMAGE_EXTENSIONS.test(path)
            ? await invokeLocal<string>("fs_read_image", { path }).catch(() => null)
            : null;
          const raw = url ? imageFromDataUrl(url, basename(path)) : null;
          const image = raw ? await normalizeImage(raw) : null;
          return [path, image] as const;
        }),
      );
      if (!view || viewRef.current !== view || view.state.readOnly) return insert([]);
      insert(entries.flatMap(([, image]) => (image ? [image] : [])));
      await attachLocalPaths(entries.flatMap(([path, image]) => (image ? [] : [path])));
    },
    [attachLocalPaths, rememberImageCaret],
  );

  const attachFiles = useCallback(() => {
    if (!usesUploadAttachments()) {
      const insert = rememberImageCaret();
      void import("@/platform/dialog")
        .then(({ open }) => open({ multiple: true, title: tx("Attach File"), defaultPath: root || undefined }))
        .then((picked) => {
          const paths = typeof picked === "string" ? [picked] : (picked ?? []);
          return paths.length ? addLocalFiles(paths, insert) : insert([]);
        })
        .catch(() => insert([]));
      return;
    }
    fileInput.current?.click();
  }, [addLocalFiles, rememberImageCaret, root, tx]);

  const notifyImageTooLarge = (name: string) => {
    notifications().notify({
      level: "warning",
      title: "Image too large",
      body: tx`${name} is over 5 MB.`,
    });
  };

  const readImageFiles = (picked: Iterable<File>, insert = rememberImageCaret()) => {
    const files = [...picked].filter((file) => file.type.startsWith("image/") || IMAGE_EXTENSIONS.test(file.name));
    if (!files.length) return insert([]);
    return Promise.all(
      files.map(async (file) => {
        const image = await normalizeImageFile(file);
        if (!image) {
          if (file.size > MAX_IMAGE_BYTES) notifyImageTooLarge(file.name || "image");
          return null;
        }
        if (image.data.length >= LARGE_IMAGE_BASE64_LENGTH) composerImageFiles.set(image, file);
        return image;
      }),
    ).then(
      (images) => insert(images.filter((image) => image !== null)),
      () => insert([]),
    );
  };

  const uploadFiles = (picked: Iterable<File>) => {
    const all = [...picked];
    if (!all.length) return;
    const images = all.filter((file) => file.type.startsWith("image/") || IMAGE_EXTENSIONS.test(file.name));
    const others = all.filter((file) => !file.type.startsWith("image/") && !IMAGE_EXTENSIONS.test(file.name));
    if (images.length) void readImageFiles(images);
    stageFiles(others);
  };

  /** Paste immediately. Only an untouched range can turn into references when the lookup finishes. */
  const pasteWithReferences = async (
    view: EditorView,
    from: number,
    to: number,
    text: string,
    mode: "replace" | "append",
    resolve: () => Promise<(FileRef & ReferenceTarget)[]>,
  ) => {
    if (viewRef.current !== view || view.state.readOnly) return;
    const insert = view.state.toText(text);
    view.dispatch({
      changes: { from, to, insert },
      selection: { anchor: from + insert.length },
      annotations: isolateHistory.of("full"),
      userEvent: "input.paste",
      scrollIntoView: true,
    });
    const doc = view.state.doc;
    const end = from + insert.length;
    const pending = pendingPastes.current;
    // References after a block only need its end to stay.
    pending.set(doc, EditorSelection.range(mode === "append" ? end - 1 : from, end));
    const refs = await resolve().catch(() => []);
    const range = pending.get(doc);
    pending.delete(doc);
    if (!range || !refs.length || viewRef.current !== view || view.state.readOnly) return;

    const files = new Map(composerDraft(id).files.map((file) => [file.path, file]));
    for (const { path, rel } of refs) if (!files.has(path)) files.set(path, { path, rel });
    updateComposer(id, { files: [...files.values()] });

    const start = mode === "append" ? range.to : range.from;
    const before = view.state.sliceDoc(Math.max(0, start - 1), start);
    const after = view.state.sliceDoc(range.to, range.to + 1);
    const { empty, head } = view.state.selection.main;
    const moveCaret = empty && head > range.from && head <= range.to;
    const glue = before && !/\s/.test(before) ? " " : "";
    const space = !moveCaret && /\s/.test(after) ? "" : " ";
    const mentions = glue + refs.map((r) => mentionOf(r.rel, r.lines)).join(" ") + space;
    view.dispatch({
      changes: { from: start, to: range.to, insert: mentions },
      ...(moveCaret && { selection: { anchor: start + mentions.length } }),
      // One undo removes the paste with its references. Time 0 joins them past the isolation above.
      annotations:
        view.state.doc === doc ? [Transaction.time.of(0), isolateHistory.of("after")] : isolateHistory.of("full"),
    });
  };

  /**
   * Pasted paths of project files or folders (one per line, with `:10-20` lines, quoted or
   * `file://`) go in as references when they all exist; anything else is pasted as text.
   */
  const pastePath = (pasted: string, view: EditorView): boolean => {
    const paths = pastedPaths(pasted);
    const found = paths?.map((p) => ({ lines: p.lines, ref: refOf(p.path) }));
    // A mention ends at whitespace: a path with a space stays text.
    if (!found || found.some(({ ref }) => !ref || ref.rel === "." || /\s/.test(ref.rel))) return false;
    const { from, to } = view.state.selection.main;
    void pasteWithReferences(view, from, to, pasted, "replace", () =>
      Promise.all(
        found.map(async ({ lines, ref }) => {
          const { path, rel } = ref!;
          const dir = (await call(commands.fsEntryKind(path))) === "dir";
          return { path, rel: dir ? `${rel}/` : rel, lines: dir ? undefined : lines };
        }),
      ),
    );
    return true;
  };

  /**
   * A pasted URL: over selected text (one line), a `[text](url)` link; a GitHub link to a file
   * or folder of this repository, a reference to it once found (else the URL). Any other URL
   * is pasted as text, and drawn as a link chip.
   */
  const pasteLink = (pasted: string, view: EditorView): boolean => {
    const url = pastedUrl(pasted);
    if (!url) return false;
    const { from, to } = view.state.selection.main;
    const selected = view.state.sliceDoc(from, to);
    if (selected.trim() && !selected.includes("\n") && !pastedUrl(selected)) {
      replace(from, to, markdownLink(selected.trim(), url));
      return true;
    }
    const link = blobLink(url);
    if (!link) return false;
    void pasteWithReferences(view, from, to, url, "replace", async () => {
      const remotes = await call(commands.vcsRemotes(root)).catch(() => []);
      if (
        !isRemoteOf(
          remotes.flatMap((r) => (r.resolvedUrl ? [r.url, r.resolvedUrl] : [r.url])),
          link,
        )
      )
        return [];
      // The ref may hold `/`: each split is tried, the shortest ref first.
      const found = await Promise.all(
        blobPathCandidates(link).map(async (rel) => {
          const ref = refOf(resolveTyped(root, rel));
          if (!ref || ref.rel === "." || /\s/.test(ref.rel)) return null;
          const kind = await call(commands.fsEntryKind(ref.path)).catch(() => null);
          if (kind === "dir") return { ...ref, rel: `${ref.rel}/`, lines: undefined };
          return kind === "file" ? { ...ref, lines: link.lines } : null;
        }),
      );
      const ref = found.find((f) => f !== null);
      return ref ? [ref] : [];
    });
    return true;
  };

  /** The existing project files and line numbers mentioned in `text`. */
  const projectPlaces = async (text: string) => {
    const found = await Promise.all(
      placesInText(text).map(async ({ path, line }) => {
        const absolute = /^(\/|[A-Za-z]:[\\/])/.test(path);
        const ref = refOf(absolute ? path : resolveTyped(root, path.replace(/^\.\//, "")));
        if (!ref || ref.rel === "." || /\s/.test(ref.rel)) return null;
        const kind = await call(commands.fsEntryKind(ref.path)).catch(() => null);
        return kind === "file" ? { ...ref, lines: { from: line, to: line } } : null;
      }),
    );
    return found.filter((r) => r !== null);
  };

  /**
   * `text` as a ``` block on its own lines in place of `from`–`to`; the project files it names
   * at a line follow it as references once they are found.
   */
  const insertBlock = (view: EditorView, start: number, to: number, info: string, text: string) => {
    // The spaces before it on its line go: the block starts a line of its own.
    const lineStart = view.state.doc.lineAt(start).from;
    const from = lineStart + view.state.sliceDoc(lineStart, start).replace(/[ \t]+$/, "").length;
    const before = view.state.sliceDoc(Math.max(0, from - 1), from);
    const insert = `${before && before !== "\n" ? "\n" : ""}${fenced(text, info)}\n`;
    void pasteWithReferences(view, from, to, insert, "append", () => projectPlaces(text));
  };

  /** A stack trace, or text too long to read in the box, goes in as a block. */
  const pasteLong = (pasted: string, view: EditorView): boolean => {
    const trace = looksLikeTrace(pasted);
    if (!trace && pasted.split("\n").length < LONG_PASTE_LINES) return false;
    const { from, to } = view.state.selection.main;
    insertBlock(view, from, to, trace ? "trace" : "text", pasted);
    return true;
  };

  /**
   * Text copied in the IDE: an editor's lines become a reference to them (a ``` block when the
   * file is outside the project), a terminal's output a terminal block. A single line from an
   * editor or terminal is pasted as text.
   */
  const pasteCopied = (pasted: string, view: EditorView): boolean => {
    const source = copySourceOf(pasted);
    if (!source) return false;
    if (!pasted.replace(/\s+$/, "").includes("\n")) return false;
    const { from, to } = view.state.selection.main;
    const block = (info: string) => insertBlock(view, from, to, info, pasted);
    if (source.kind === "terminal") {
      block(`terminal ${source.title}`.trim());
      return true;
    }
    const ref = refOf(source.path);
    if (!ref || ref.rel === ".") {
      const ext = /\.([\w+-]+)$/.exec(source.path)?.[1] ?? "";
      block(ext);
      return true;
    }
    updateComposer(id, { files: [...composerDraft(id).files, ref] });
    const before = view.state.sliceDoc(Math.max(0, from - 1), from);
    const glue = before && !/\s/.test(before) ? " " : "";
    replace(from, to, `${glue}${mentionOf(ref.rel, { from: source.from, to: source.to })} `);
    return true;
  };

  const pasteSmartText = (plain: string, view: EditorView) =>
    pasteCopied(plain, view) || pasteLink(plain, view) || pastePath(plain, view) || pasteLong(plain, view);

  const insertPastedText = (plain: string, view: EditorView) => {
    const smart =
      !insideFencedBlock(view.state.doc.toString(), view.state.selection.main.head) && pasteSmartText(plain, view);
    if (!smart) view.dispatch(view.state.replaceSelection(plain), { userEvent: "input.paste", scrollIntoView: true });
    view.focus();
  };

  const pasteFromHistory = (view: EditorView) => {
    openToolPasteHistory(
      {
        element: view.contentDOM,
        view,
        canPaste: () => viewRef.current === view && view.dom.isConnected && !view.state.readOnly,
        focus: () => view.focus(),
      },
      (text, mode) => {
        if (mode === "normal") insertPastedText(text, view);
        else {
          view.dispatch(view.state.replaceSelection(text), { userEvent: "input.paste", scrollIntoView: true });
          view.focus();
        }
      },
    );
  };

  // The webview hides absolute paths. Read the native file list before using its text or image flavor.
  const pasteNative = async (view: EditorView, transfer?: { plain: string; images: File[] }) => {
    const insert = rememberImageCaret();
    try {
      const paths = await call(commands.clipboardFileList()).catch(() => []);
      if (viewRef.current !== view || view.state.readOnly) return;
      if (paths.length) return await addLocalFiles(paths, insert);
      if (transfer?.images.length) return await readImageFiles(transfer.images, insert);
      const plain = transfer ? transfer.plain : await readClipboardPlainText();
      if (viewRef.current !== view || view.state.readOnly) return;
      if (plain) return insertPastedText(plain, view);

      const url = await call(commands.clipboardImage());
      const raw = url ? imageFromDataUrl(url, "image") : null;
      const image = raw ? await normalizeImage(raw) : null;
      if (raw && !image && (raw.data.length * 3) / 4 > MAX_IMAGE_BYTES) notifyImageTooLarge("image");
      insert(image ? [image] : []);
    } finally {
      insert([]);
    }
  };

  const onPaste = (e: ClipboardEvent, view: EditorView): boolean => {
    const data = e.clipboardData;
    if (!data) return false;
    const rawPaste = Date.now() <= pasteRawUntilRef.current;
    pasteRawUntilRef.current = 0;
    if (view.state.readOnly) return false;
    const plain = data.getData("text/plain");
    if (rawPaste && plain) return false;
    const files = Array.from(data.files);
    const images = files.filter((f) => f.type.startsWith("image/"));
    const desktop = hasDesktopClipboard();
    if (images.length && (!desktop || images.length === files.length)) {
      e.preventDefault();
      void readImageFiles(images);
      return true;
    }
    const types = Array.from(data.types);
    const uriList = types.includes("text/uri-list") ? data.getData("text/uri-list") : "";
    if (desktop && (files.length || types.includes("Files") || !types.length || uriList.startsWith("file:"))) {
      e.preventDefault();
      void pasteNative(view, { plain: plain || uriList, images }).catch((error: unknown) =>
        notifications().notify({ level: "error", title: tx("Cannot paste"), body: String(error) }),
      );
      return true;
    }
    // Inside an open fence a paste goes in raw: no smart conversion, no nested fence.
    const smartAllowed = !insideFencedBlock(view.state.doc.toString(), view.state.selection.main.head);
    if (!rawPaste && plain && smartAllowed && pasteSmartText(plain, view)) {
      e.preventDefault();
      return true;
    }
    return false;
  };

  // Menu actions have no native paste event, so use the same transformations explicitly.
  const onContextMenu = (e: MouseEvent, view: EditorView): boolean => {
    const hasSelection = !view.state.selection.main.empty;
    const readOnly = view.state.readOnly;
    showContextMenu(e, [
      ...(hasSelection
        ? [
            ...(!readOnly
              ? [
                  {
                    label: "Cut",
                    icon: "cut",
                    run: () => {
                      view.focus();
                      document.execCommand("cut");
                    },
                  },
                ]
              : []),
            {
              label: "Copy",
              icon: "copy",
              run: () => {
                view.focus();
                document.execCommand("copy");
              },
            },
          ]
        : []),
      ...(!readOnly
        ? [
            {
              label: "Paste",
              icon: "paste",
              run: () =>
                void (async () => {
                  try {
                    if (hasDesktopClipboard()) {
                      await pasteNative(view);
                      return;
                    }
                    const plain = await readClipboardText();
                    if (!view.dom.isConnected || view.state.readOnly) return;
                    if (plain) {
                      insertPastedText(plain, view);
                    } else {
                      view.focus();
                      document.execCommand("paste");
                    }
                  } catch (error) {
                    notifications().notify({ level: "error", title: tx("Cannot paste"), body: String(error) });
                  }
                })(),
            },
            {
              label: "Paste from History…",
              shortcut: shortcutLabel("tool.pasteFromHistory"),
              run: () => pasteFromHistory(view),
            },
            {
              label: "Paste as Plain Text",
              icon: "paste",
              run: () =>
                void (async () => {
                  try {
                    const plain = await readClipboardText();
                    if (!view.dom.isConnected || view.state.readOnly) return;
                    if (plain) {
                      view.dispatch(view.state.replaceSelection(plain), {
                        userEvent: "input.paste",
                        scrollIntoView: true,
                      });
                      view.focus();
                    }
                  } catch (error) {
                    notifications().notify({ level: "error", title: tx("Cannot paste"), body: String(error) });
                  }
                })(),
            },
          ]
        : []),
      ...(!readOnly &&
      !props.hideStash &&
      (view.state.doc.toString().trim() || attached.length > 0 || draftImages.length > 0)
        ? [
            { kind: "separator" as const },
            {
              label: "Stash Draft",
              icon: "stash",
              run: () => {
                stashComposerDraft(id);
              },
            },
          ]
        : []),
    ]);
    return true;
  };

  // Files dropped from the OS onto the box: images are inlined when they can be, other files
  // referenced, or attached by path when outside the project.
  useEffect(() => {
    if (!isTauri() || hasMachineRoute() || commandsRunElsewhere()) return;
    let unlisten: (() => void) | undefined;
    let disposed = false;
    const inBox = (position: { x: number; y: number }) => {
      const box = boxRef.current?.getBoundingClientRect();
      const { x, y } = nativeDropPoint(position);
      return !!box && x >= box.left && x <= box.right && y >= box.top && y <= box.bottom;
    };
    void import("@tauri-apps/api/webview").then(({ getCurrentWebview }) =>
      getCurrentWebview()
        .onDragDropEvent((event) => {
          // Project files dragged out of the window come back as an OS drop: not attachments.
          if (isDraggingOut()) return;
          const p = event.payload;
          if (p.type === "enter" || p.type === "over") {
            setFileOver(inBox(p.position));
            return;
          }
          setFileOver(false);
          if (p.type !== "drop" || !p.paths.length || !inBox(p.position)) return;
          void addLocalFiles(p.paths);
        })
        .then((u) => {
          if (disposed) u();
          else unlisten = u;
        }),
    );
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, [addLocalFiles]);

  // Files and folders dragged from the Project view, changed files dragged from the Commit tool
  // window, and file tabs dragged from the editor: the same `@` references; a library's file is attached.
  useEffect(() => {
    const el = boxRef.current;
    if (!el) return;
    return registerDropTarget(el, {
      accepts: (type, data) =>
        type === FILES_DRAG || type === CHANGES_DRAG || (type === EDITOR_TAB_MIME && !!tabFilePath(data.payload)),
      over: () => setFileOver(true),
      leave: () => setFileOver(false),
      drop: (data) => {
        setFileOver(false);
        if (data.type === EDITOR_TAB_MIME) {
          const path = tabFilePath(data.payload);
          if (path) addPaths([path], true);
        } else addPaths(data.payload.split("\n").filter(Boolean), true);
      },
    });
  }, [addPaths]);

  // The composer owns local editing, history and the completion's Escape while focused.
  useEffect(
    () =>
      registerKeyClaim((e, stroke) => {
        const box = boxRef.current;
        const target = e.target as Element | null;
        if (!box || !target?.closest || !box.contains(target) || !target.closest(".cm-content")) return false;
        if (
          stroke === "Escape" &&
          (box.hasAttribute("data-completing") ||
            box.hasAttribute("data-expanded") ||
            box.hasAttribute("data-escape-owner"))
        )
          return true;
        if ((e.key === "Backspace" || e.key === "Delete") && !e.shiftKey) return true;
        if (isIntentionsStroke(stroke) && codeLanguageButton(box)) return true;
        const key = e.key.toLowerCase();
        const historyKey = isMacHost() ? e.metaKey && key === "z" : e.ctrlKey && (key === "z" || key === "y");
        if (historyKey && !e.altKey) return true;
        return !(e.metaKey || e.ctrlKey || e.altKey) && !/^(Shift\+)?(F\d{1,2}|Escape)$/.test(stroke);
      }),
    [],
  );

  const removeEditor = () => {
    if (!editorPath || props.readOnly) return;
    updateComposer(id, { removedEditor: { path: editorPath, untilSend: true } });
    viewRef.current?.focus();
  };

  const onKeyDown = (e: KeyboardEvent, view: EditorView): boolean => {
    // The fence triggers run before the IME guard: an input method can keep a composition
    // open across these keys (a dead key has not committed the character yet), and the
    // patterns they check are too narrow to collide with a real composition.
    if (
      !view.state.readOnly &&
      view.state.selection.main.empty &&
      !e.metaKey &&
      !e.ctrlKey &&
      !e.altKey &&
      (e.key === "`" ||
        e.key === "Backspace" ||
        e.key === "Delete" ||
        e.key === "ArrowLeft" ||
        e.key === "ArrowUp" ||
        e.key === "ArrowRight" ||
        e.key === "ArrowDown")
    ) {
      const docText = view.state.doc.toString();
      const head = view.state.selection.main.head;
      const change =
        e.key === "`"
          ? fenceAutoCreateAt(docText, head)
          : e.key === "Backspace"
            ? fenceBlockDeleteAt(docText, head)
            : e.key === "Delete"
              ? fenceForwardDeleteAt(docText, head)
              : e.key === "ArrowLeft" || e.key === "ArrowUp"
                ? fenceExitBeforeAt(docText, head, e.key === "ArrowUp")
                : fenceExitAfterAt(docText, head, e.key === "ArrowDown");
      if (change) {
        e.preventDefault();
        if (change.insert === "" && change.from === change.to) {
          view.dispatch({ selection: { anchor: change.caret }, scrollIntoView: true });
          view.focus();
        } else replace(change.from, change.to, change.insert, change.caret);
        return true;
      }
    }
    // The input method's (the editor leaves them alone too).
    if (view.composing || isImeKey(e)) return false;
    const handled = () => {
      e.preventDefault();
      return true;
    };
    if (
      chip &&
      e.key === "Backspace" &&
      !view.state.readOnly &&
      !view.state.doc.length &&
      !e.metaKey &&
      !e.ctrlKey &&
      !e.altKey &&
      !e.shiftKey
    ) {
      removeEditor();
      return handled();
    }
    if (open) {
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        const next = listNavigate(e.key, {
          items,
          active: activeIndex,
          isSection,
          wrap: true,
        });
        if (next !== null) setActive(next);
        return handled();
      }
      // In a `!` command line Enter runs the command; Tab completes, as in a shell.
      if (e.key === "Tab" || (e.key === "Enter" && completion?.kind !== "shell")) {
        accept(items[activeIndex], e.key === "Tab");
        return handled();
      }
      if (e.key === "Escape") {
        e.stopPropagation();
        setCompletion(null);
        return handled();
      }
    }
    // Cmd/Ctrl+Shift+V arms raw plain-text paste, bypassing smart link/path/code-card conversion.
    if ((isMacHost() ? e.metaKey : e.ctrlKey) && e.shiftKey && e.key.toLowerCase() === "v") {
      pasteRawUntilRef.current = Date.now() + 1000;
      return false;
    }
    if (!open && expanded && e.key === "Escape") {
      e.stopPropagation();
      setExpanded(false);
      resetComposerFieldHeight();
      return handled();
    }
    if (!open && !expanded && e.key === "Escape" && props.onEscape) {
      e.stopPropagation();
      props.onEscape();
      return handled();
    }
    const send = sendKeyAction(e, sendWith, whileRunning);
    if (send) {
      if (props.onOpenMcp && view.state.doc.toString().trim() === "/mcp") {
        setText("");
        setCompletion(null);
        props.onOpenMcp();
        return handled();
      }
      if (props.onOpenSkills && view.state.doc.toString().trim() === "/skills") {
        setText("");
        setCompletion(null);
        props.onOpenSkills();
        return handled();
      }
      const trimmedDoc = view.state.doc.toString().trim();
      if (props.onOpenMemory && (trimmedDoc === "/memory" || trimmedDoc === "/memories")) {
        setText("");
        setCompletion(null);
        props.onOpenMemory();
        return handled();
      }
      if (!props.disabled) props.onSubmit(send === "now");
      recalled.current = { index: -1, stash: "" };
      return handled();
    }
    if (view.state.readOnly) return false;
    // Newline inside a Markdown list continues (or exits an empty) list item.
    if (e.key === "Enter" && !e.altKey && view.state.selection.main.empty) {
      const next = listContinuationAt(view.state.doc.toString(), view.state.selection.main.head);
      if (next) {
        replace(next.from, next.to, next.insert, next.caret);
        return handled();
      }
    }
    // When empty with an ACP prompt suggestion, Tab accepts the ghost text; Alt+[ / Alt+] cycles.
    if (
      activeSuggestion &&
      view.state.doc.length === 0 &&
      e.key === "Tab" &&
      !e.shiftKey &&
      !e.metaKey &&
      !e.ctrlKey &&
      !e.altKey
    ) {
      acceptSuggestion();
      return handled();
    }
    const isNextSuggestion = e.key === "]" || e.code === "BracketRight";
    const isPrevSuggestion = e.key === "[" || e.code === "BracketLeft";
    if (
      activeSuggestion &&
      suggestions.length > 1 &&
      view.state.doc.length === 0 &&
      e.altKey &&
      !e.metaKey &&
      !e.ctrlKey &&
      (isNextSuggestion || isPrevSuggestion)
    ) {
      cycleSuggestion(isNextSuggestion ? 1 : -1);
      return handled();
    }
    const language = codeLanguageButton(view.dom);
    if (language && isIntentionsStroke(strokeOf(e))) {
      language.click();
      return handled();
    }
    // Inside a fenced code block or list item, Tab / Shift+Tab indents instead of cycling mode.
    if (e.key === "Tab" && !e.metaKey && !e.ctrlKey && !e.altKey && view.state.selection.main.empty) {
      const indent = indentLineChange(view.state.doc.toString(), view.state.selection.main.head, e.shiftKey);
      if (indent) {
        replace(indent.from, indent.to, indent.insert, indent.caret);
        return handled();
      }
    }
    if (e.key === "Tab" && e.shiftKey) {
      const mode = modeOption(props.config);
      const value = mode && nextValue(mode);
      if (mode && value && props.onConfig) {
        props.onConfig(mode.id, value);
        return handled();
      }
      return false;
    }
    // Option+Up / Alt+Up at the start of the composer edits the most recently queued message.
    if (
      e.key === "ArrowUp" &&
      e.altKey &&
      !e.metaKey &&
      !e.ctrlKey &&
      !e.shiftKey &&
      props.onEditLastQueued &&
      (view.state.doc.length === 0 || view.state.selection.main.head === 0)
    ) {
      props.onEditLastQueued();
      return handled();
    }
    if ((e.key === "ArrowUp" || e.key === "ArrowDown") && !e.altKey && !e.metaKey && !e.shiftKey) {
      const dir = e.key === "ArrowUp" ? -1 : 1;
      const current = view.state.doc.toString();
      const r = recalled.current;
      // Only from an empty box or one showing a recalled message, with the caret on the edge line.
      const fresh = r.index === -1 ? current === "" : current === props.history[r.index];
      if (!fresh || !atEdgeLine(current, view.state.selection.main.head, dir)) return false;
      const next = recall(props.history, r.index, dir);
      if (next === null) return false;
      if (r.index === -1) r.stash = current;
      r.index = next;
      const value = next === -1 ? r.stash : props.history[next]!;
      setText(value);
      setCompletion(null);
      return handled();
    }
    return false;
  };

  useLayoutEffect(() => {
    onUpdateRef.current = onUpdate;
    onPasteRef.current = onPaste;
    pasteHistoryRef.current = pasteFromHistory;
    onContextMenuRef.current = onContextMenu;
    onKeyDownRef.current = onKeyDown;
    tryFenceTransformRef.current = tryFenceTransform;
  });

  const [addOpen, setAddOpen] = useState(false);
  // Edit › Start Dictation, when this system has one (macOS Dictation, Windows voice typing).
  const dictation = getAction(DICTATION);
  const canDictate = settings.dictationButton && !!dictation && isActionEnabled(dictation);
  const target = !isRemoteWindow() && !isWebMode() && props.optimization;
  const optimizer = target ? optimizerAgent(target, projectRoot) : null;
  const optimizing = useOptimizing(id);
  const optimization = useLastOptimization(id);
  const canUndoOptimize = !!optimization && draft === optimization.after;
  useLayoutEffect(() => {
    if (!optimizer || props.readOnly || props.disabled) return;
    return registerOptimizer(id, optimizer, () => !!hostRef.current?.getClientRects().length);
  }, [id, optimizer, props.readOnly, props.disabled]);
  const optimizationUnavailable =
    target && !optimizer
      ? readOnlyChoice(target.config)
        ? "Select an available model to optimize the prompt"
        : "Optimize Prompt requires an agent with a read-only mode"
      : null;
  const ownAddAnchor = useRef<HTMLButtonElement>(null);
  const addAnchor = props.addContextRef ?? ownAddAnchor;
  const showContext = chip || unplacedImages.length > 0 || attached.length > 0;
  const showExpand = expanded || text.includes("\n") || text.length >= 120;

  return (
    <div
      ref={boxRef}
      className={clsx(
        styles.composer,
        expanded && styles.expanded,
        showExpand && styles.hasExpand,
        fileOver && styles.fileOver,
        props.className,
      )}
      style={userHeight != null ? ({ "--composer-user-height": `${userHeight}px` } as CSSProperties) : undefined}
      data-agent-composer=""
      data-resized={userHeight != null ? "" : undefined}
      data-completing={open ? "" : undefined}
      data-expanded={expanded ? "" : undefined}
      data-escape-owner={props.onEscape ? "" : undefined}
      {...OWNS_FILE_DROP}
      onDragOverCapture={(e) => {
        const acceptAll = usesUploadAttachments();
        if (
          Array.from(e.dataTransfer.items).some(
            (item) => item.kind === "file" && (acceptAll || item.type.startsWith("image/")),
          )
        ) {
          e.preventDefault();
        }
      }}
      onDropCapture={(e) => {
        const acceptAll = usesUploadAttachments();
        const files = [...e.dataTransfer.files].filter((file) => acceptAll || file.type.startsWith("image/"));
        if (!files.length) return;
        e.preventDefault();
        e.stopPropagation();
        if (acceptAll) uploadFiles(files);
        else void readImageFiles(files);
      }}
      onMouseDown={(e) => {
        // The padding around the text focuses it too.
        const view = viewRef.current;
        if (view && !view.dom.contains(e.target as Node) && !(e.target as Element).closest("button, input")) {
          e.preventDefault();
          view.focus();
        }
      }}
    >
      {!touch && (
        <div
          className={styles.resizeHandle}
          role="separator"
          aria-orientation="horizontal"
          aria-label={tx("Resize input")}
          title={tx("Drag to resize; double-click to reset")}
          tabIndex={0}
          onPointerDown={startComposerResize}
          onPointerMove={moveComposerResize}
          onPointerUp={finishComposerResize}
          onPointerCancel={finishComposerResize}
          onDoubleClick={resetComposerFieldHeight}
          onKeyDown={onComposerResizeKeyDown}
          onMouseDown={(e) => {
            // Dragging leaves the focus where it was.
            e.preventDefault();
            e.stopPropagation();
          }}
        />
      )}
      {open && completionAnchor && (
        <Popup
          open
          anchor={completionAnchor}
          placement="bottom-start"
          autoFocus={false}
          restoreFocus={false}
          closeOnOutsideClick={false}
          onClose={() => setCompletion(null)}
          className={styles.popup}
          style={popupWidth ? ({ "--composer-popup-width": `${popupWidth}px` } as CSSProperties) : undefined}
          role="presentation"
        >
          <List
            items={items}
            getKey={(item) =>
              item.kind === "section"
                ? `section:${item.source}`
                : item.kind === "file"
                  ? item.path
                  : item.kind === "pr"
                    ? `pr:${item.pr.number}`
                    : item.kind === "session"
                      ? `session:${item.task.id}`
                      : item.kind === "mention"
                        ? `mention:${item.mention.group}:${item.mention.name}`
                        : item.kind === "shell"
                          ? `shell:${item.history ? "history" : "path"}:${item.text}`
                          : item.kind === "context"
                            ? `context:${item.source.id}`
                            : item.kind === "symbol"
                              ? `symbol:${item.path}:${item.symbol.range.start.line}:${item.symbol.name}`
                              : item.kind === "commandArg"
                                ? `commandArg:${item.command}:${item.subcommand ?? ""}:${item.choice.name}`
                                : `${item.command.source ?? "command"}:${item.command.name}`
            }
            isSection={isSection}
            renderSection={(item) => item.kind === "section" && tx(SECTION_TITLES[item.source])}
            activeIndex={activeIndex}
            onActiveChange={setActive}
            onActivate={(item) => accept(item)}
            focusable={false}
            hoverSelects
            aria-label={tx(
              completion.kind === "pr" ? "Pull Requests" : completion.kind === "file" ? "Files" : "Commands",
            )}
            className={styles.items}
            renderItem={(item) => {
              if (item.kind === "section") return null;
              if (item.kind === "pr")
                return (
                  <>
                    <Icon name={prIconName(item.pr)} size={16} />
                    <span className={styles.itemName}>#{item.pr.number}</span>
                    <span className={styles.itemDetail}>{item.pr.title}</span>
                  </>
                );
              if (item.kind === "session") {
                const branch = branchLabel(item.task.branch);
                return (
                  <>
                    <Icon name="toolwindow-agents" size={16} />
                    <span className={styles.itemName}>{item.task.title}</span>
                    {branch && <span className={styles.itemDetail}>{branch}</span>}
                  </>
                );
              }
              if (item.kind === "mention")
                return (
                  <>
                    <Icon name={item.mention.icon ?? "swarm"} size={16} />
                    <span className={styles.itemName}>
                      {item.mention.insert ? item.mention.name : `@${item.mention.name}`}
                    </span>
                    {item.mention.detail && <span className={styles.itemDetail}>{item.mention.detail}</span>}
                  </>
                );
              if (item.kind === "context")
                return (
                  <>
                    <Icon name={item.source.icon} size={16} />
                    <span className={styles.itemName}>@{item.source.id}</span>
                    <span className={styles.itemDetail}>{tx(item.source.description)}</span>
                  </>
                );
              if (item.kind === "symbol")
                return (
                  <>
                    <Icon name={`symbol-${badgeKind(item.symbol.kind, item.path, item.symbol.flavor)}`} size={16} />
                    <span className={styles.itemName}>
                      <HighlightedText
                        text={item.symbol.name}
                        indices={item.symbol.indices}
                        markClassName={styles.match}
                      />
                    </span>
                    <span className={styles.itemDetail}>
                      {item.symbol.container ? `${item.symbol.container} · ` : ""}
                      {item.rel}:{item.symbol.range.start.line + 1}
                    </span>
                  </>
                );
              if (item.kind === "shell") {
                if (item.history)
                  return (
                    <>
                      <Icon name="history" size={16} />
                      <span className={styles.itemName}>{item.text}</span>
                    </>
                  );
                const name = basename(item.text);
                return (
                  <>
                    <Icon name={item.dir ? "folder" : fileIconName(name, item.text)} size={16} />
                    <span className={styles.itemName}>
                      {name}
                      {item.dir && "/"}
                    </span>
                    <span className={styles.itemDetail}>
                      {item.text.slice(0, item.text.length - name.length).replace(/\/$/, "")}
                    </span>
                  </>
                );
              }
              if (item.kind === "commandArg")
                return (
                  <>
                    <span className={styles.itemName}>
                      <span className={styles.itemCommandPrefix}>
                        /{item.command}
                        {item.subcommand ? ` ${item.subcommand}` : ""}
                      </span>{" "}
                      {item.choice.name}
                    </span>
                    {item.choice.description && <span className={styles.itemDetail}>{item.choice.description}</span>}
                  </>
                );
              if (item.kind === "command")
                return (
                  <>
                    <span className={styles.itemName}>/{item.command.name}</span>
                    {item.command.hint && <span className={styles.itemHint}>{item.command.hint}</span>}
                    <span className={styles.itemDetail}>{item.command.description}</span>
                  </>
                );
              const name = basename(item.rel);
              const nameAt = item.rel.length - name.length;
              const dir = item.rel.slice(0, nameAt).replace(/\/$/, "");
              return (
                <>
                  <Icon name={item.dir ? "folder" : fileIconName(name, item.rel)} size={16} />
                  <span className={styles.itemName}>
                    <HighlightedText
                      text={name}
                      indices={item.indices?.filter((i) => i >= nameAt).map((i) => i - nameAt)}
                      markClassName={styles.match}
                    />
                    {item.dir && "/"}
                  </span>
                  <span className={styles.itemDetail}>{dir}</span>
                </>
              );
            }}
          />
          <div className={styles.popupFooter} aria-hidden="true" data-keyboard-hints="">
            <span>
              <kbd>↑</kbd>
              <kbd>↓</kbd> {tx("Navigate")}
            </span>
            {completion.kind === "shell" ? (
              <span>
                <kbd>⇥</kbd> {tx("Insert")}
              </span>
            ) : (
              <span>
                <kbd>↵</kbd> {tx(completion.kind === "file" ? "Reference" : "Insert")}
              </span>
            )}
            {completion.kind === "file" && items.some((i) => i.kind === "file" && i.dir) && (
              <span>
                <kbd>⇥</kbd> {tx("Enter Folder")}
              </span>
            )}
            {showSubcommandHint && (
              <span>
                <kbd>⇥</kbd> {tx("Subcommands")}
              </span>
            )}
            <span>
              <kbd>esc</kbd> {tx("Close")}
            </span>
          </div>
        </Popup>
      )}
      {fileOver && (
        <div className={styles.dropOverlay} aria-hidden="true">
          <Icon name="paperclip" size={16} />
          {tx("Drop to reference")}
        </div>
      )}
      {showContext && (
        <div className={styles.context} onMouseDown={(e) => e.stopPropagation()}>
          {chip && editorPath && (
            <FileChip
              path={editorPath}
              title={chip}
              name={basename(editorPath)}
              removeLabel={tx("Remove Open File")}
              disabled={props.readOnly}
              onRemove={removeEditor}
            />
          )}
          {attached.map((file) => {
            const notice = attachmentCapabilityNotice(file, capabilities);
            const parts = [file.path];
            if (file.size !== undefined) parts.push(formatAttachmentSize(file.size));
            if (file.staged) parts.push(tx("Staged read-only copy"));
            if (notice) parts.push(tx(notice.message));
            return (
              <FileChip
                key={file.path}
                path={file.path}
                title={parts.join("\n")}
                name={file.rel}
                notice={notice}
                removeLabel={tx("Remove File")}
                onRemove={() =>
                  updateComposer(id, {
                    files: composerDraft(id).files.filter((f) => f.path !== file.path),
                  })
                }
              />
            );
          })}
          {unplacedImages.map((img, i) => (
            <span
              // oxlint-disable-next-line react/no-array-index-key -- identical images can repeat; position is the identity
              key={i}
              className={styles.image}
              title={img.name ?? undefined}
            >
              <button
                type="button"
                className={styles.previewImage}
                onClick={(event) => {
                  setPreviewAnchor(event.currentTarget);
                  setPreview(img);
                }}
              >
                <img src={imageSrc(img)} alt={img.name ?? tx("Image")} />
              </button>
              <IconButton
                type="button"
                className={styles.removeImage}
                aria-label={tx("Remove Image")}
                onClick={() => {
                  const images = composerDraft(id).images;
                  const index = images.indexOf(img);
                  updateComposer(id, { images: images.filter((_, j) => j !== index) });
                }}
                icon="close"
                size="small"
              />
            </span>
          ))}
          <ImagePreview image={preview} anchor={previewAnchor} onClose={() => setPreview(null)} />
        </div>
      )}
      <div ref={fieldWrapRef} className={styles.fieldWrap}>
        <div ref={hostRef} className={styles.field} />
        {showExpand && (
          <IconButton
            type="button"
            icon={expanded ? "collapse-all" : "expand-all"}
            size="small"
            className={styles.expandButton}
            title={expanded ? "Collapse editor" : "Expand editor"}
            aria-label={tx(expanded ? "Collapse editor" : "Expand editor")}
            aria-pressed={expanded}
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => {
              setExpanded((v) => !v);
              resetComposerFieldHeight();
              viewRef.current?.focus();
            }}
          />
        )}
      </div>
      <div className={styles.bar} onMouseDown={(e) => e.stopPropagation()}>
        <div className={styles.leading}>
          <IconButton
            ref={addAnchor}
            icon="plus"
            title="Add Context"
            aria-haspopup="menu"
            aria-expanded={addOpen}
            className={styles.composerButton}
            onClick={() => setAddOpen((v) => !v)}
          />
          {canDictate && (
            <IconButton
              icon="microphone"
              action={DICTATION}
              className={styles.composerButton}
              disabled={props.readOnly}
              // The system types into the focused field: keep (or put) the caret in the prompt.
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => viewRef.current?.focus()}
            />
          )}
          <Menu
            open={addOpen}
            anchor={addAnchor}
            onClose={() => setAddOpen(false)}
            aria-label="Add Context"
            items={[
              { id: "file", label: "Attach File…", icon: "paperclip", run: attachFiles },
              ...(!props.hideStash
                ? [
                    {
                      id: "stash",
                      label: "Stash Draft",
                      icon: "stash",
                      disabled: !text.trim() && attached.length === 0 && draftImages.length === 0,
                      run: () => {
                        stashComposerDraft(id);
                      },
                    },
                  ]
                : []),
              ...(props.addMenu ?? []),
            ]}
          />
          {!props.hideStash && stashes.length > 0 && (
            <>
              <button
                ref={stashAnchor}
                type="button"
                className={styles.stashButton}
                aria-label={tx("Stashed Prompts")}
                aria-haspopup="dialog"
                aria-expanded={stashOpen}
                title={tx`Stashed Prompts (${stashes.length})`}
                onClick={() => setStashOpen((v) => !v)}
              >
                <Icon name="stash" size={14} />
                <span className={styles.stashCount}>{stashes.length}</span>
              </button>
              <StashPopup
                open={stashOpen}
                anchor={stashAnchor}
                stashes={stashes}
                onClose={() => setStashOpen(false)}
                onRestore={(stashId) => {
                  restoreStashedPrompt(id, stashId);
                  setStashOpen(false);
                }}
                onDelete={deleteStashedPrompt}
              />
            </>
          )}
          <input
            ref={fileInput}
            type="file"
            multiple
            hidden
            onChange={(e) => {
              uploadFiles(e.target.files ?? []);
              e.target.value = "";
            }}
          />
          {props.toolbar && <span className={styles.leadingDivider} aria-hidden="true" />}
        </div>
        <div className={styles.toolbar} data-composer-toolbar="">
          {props.toolbar}
        </div>
        <div className={styles.actions}>
          <span className={styles.spacer} />
          {settings.optimizePromptButton && (target || optimizing) && (
            <IconButton
              icon={optimizing ? "stop" : canUndoOptimize ? "undo" : "optimize-prompt"}
              title={
                optimizing
                  ? "Cancel Prompt Optimization"
                  : canUndoOptimize
                    ? "Undo Prompt Optimization"
                    : (optimizationUnavailable ?? "Optimize Prompt")
              }
              className={styles.composerButton}
              aria-busy={optimizing || undefined}
              disabled={
                !optimizing && (props.readOnly || props.disabled || !text.trim() || text.startsWith("!") || !optimizer)
              }
              action={
                optimizing
                  ? "agents.cancelOptimizePrompt"
                  : canUndoOptimize
                    ? "agents.undoOptimizePrompt"
                    : "agents.optimizePrompt"
              }
              actionArg={id}
              onMouseDown={(e) => e.preventDefault()}
            />
          )}
          {props.actions}
        </div>
      </div>
      {props.footer}
    </div>
  );
}

function StashPopup({
  open,
  anchor,
  stashes,
  onClose,
  onRestore,
  onDelete,
}: {
  open: boolean;
  anchor: RefObject<HTMLButtonElement | null>;
  stashes: readonly StashedPrompt[];
  onClose: () => void;
  onRestore: (id: string) => void;
  onDelete: (id: string) => void;
}) {
  const tx = useTx();
  return (
    <Popup
      open={open}
      anchor={anchor}
      onClose={onClose}
      aria-label={tx("Stashed Prompts")}
      className={styles.stashPopup}
    >
      <div className={styles.stashHeader}>{tx("Stashed Prompts")}</div>
      <div className={styles.stashList}>
        {stashes.map((stash) => {
          const count = stash.files.length;
          const imageCount = stash.images?.length ?? 0;
          const fallbackLabel =
            count > 0 ? tx("Attached files") : imageCount === 1 ? tx("1 image") : tx`${imageCount} images`;
          return (
            <div key={stash.id} className={styles.stashRow}>
              <button type="button" className={styles.stashRestore} onClick={() => onRestore(stash.id)}>
                <span className={styles.stashPreview}>{stash.text.trim() || fallbackLabel}</span>
                <span className={styles.stashMeta}>
                  {age(stash.savedAtMs)}
                  {count > 0 && ` · ${count === 1 ? tx("1 file") : tx`${count} files`}`}
                  {imageCount > 0 && ` · ${imageCount === 1 ? tx("1 image") : tx`${imageCount} images`}`}
                </span>
              </button>
              <IconButton
                type="button"
                icon="close"
                size="small"
                aria-label={tx("Delete Stash")}
                title={tx("Delete Stash")}
                onClick={() => onDelete(stash.id)}
              />
            </div>
          );
        })}
      </div>
    </Popup>
  );
}
