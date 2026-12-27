import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type KeyboardEvent } from "react";
import { create } from "zustand";
import { EditorState } from "@codemirror/state";
import { EditorView, highlightSpecialChars } from "@codemirror/view";
import { language, syntaxHighlighting } from "@codemirror/language";
import { tx } from "@/platform/i18n";
import { writeClipboardText } from "@/platform/clipboard";
import { isImeKey } from "@/platform/ime";
import { executeAction, registerActions } from "@/platform/actions";
import { setContext } from "@/platform/context";
import { bindingsFor, normalizeBinding, strokeOf } from "@/platform/keymap";
import { usePlatform } from "@/platform/platformInfo";
import {
  Dialog,
  IconButton,
  List,
  SearchField,
  SINGLE_FIRST,
  SplitGroup,
  SplitHandle,
  SplitPanel,
  T,
  isRowSelected,
  listNavigate,
  rowSelectionMode,
  selectRow,
  selectableText,
  selectedRows,
} from "@/ui";
import { useRowHeight } from "@/ui/density";
import { clipLabel, clipboardHistory, recordClipboard, removeClipboardEntries } from "../clipboardHistory";
import { openideaHighlightStyle } from "../cm/highlight";
import { compartments } from "../cm/setup";
import { fontZoom } from "../cm/prefs";
import { openideaTheme, textCursorFor } from "../cm/theme";
import styles from "./PasteHistoryDialog.module.css";

export type PasteMode = "normal" | "plain";

interface PasteTarget {
  element: HTMLElement;
  view?: EditorView;
  canPaste: () => boolean;
  focus: () => void;
}

interface Request {
  target: PasteTarget;
  paste: (text: string, linewise: boolean, mode: PasteMode) => void;
}

const usePasteHistory = create<{ request: Request | null; seq: number }>(() => ({ request: null, seq: 0 }));
const toolTargets = new Map<HTMLElement, { open: () => void; canOpen: () => boolean }>();

function focusedToolTarget() {
  const active = document.activeElement;
  for (const [element, target] of toolTargets) if (element.contains(active) && target.canOpen()) return target.open;
}

export function registerToolPasteHistory(element: HTMLElement, open: () => void, canOpen: () => boolean): () => void {
  toolTargets.set(element, { open, canOpen });
  return () => void toolTargets.delete(element);
}

let commands: { paste: (text?: string) => void; remove: () => void } | null = null;

export function registerPasteHistoryActions() {
  return registerActions([
    {
      id: "tool.pasteFromHistory",
      title: "Paste from History…",
      category: "Edit",
      when: "!pasteHistoryOpen",
      enabled: () => !!focusedToolTarget(),
      run: () => focusedToolTarget()?.(),
    },
    {
      id: "editor.pasteHistory.paste",
      title: "Paste",
      hidden: true,
      when: "pasteHistoryOpen",
      keyWhen: "pasteHistoryListFocus",
      run: ({ arg }) => commands?.paste(typeof arg === "string" ? arg : undefined),
    },
    {
      id: "editor.pasteHistory.remove",
      title: "Delete",
      hidden: true,
      when: "pasteHistoryOpen",
      keyWhen: "pasteHistoryListFocus",
      run: () => commands?.remove(),
    },
  ]);
}

export function openPasteHistory(view: EditorView, paste: Request["paste"]) {
  openHistory(
    {
      element: view.contentDOM,
      view,
      canPaste: () => view.dom.isConnected && !view.state.readOnly,
      focus: () => view.focus(),
    },
    paste,
  );
}

function openHistory(target: PasteTarget, paste: Request["paste"]) {
  usePasteHistory.setState((s) => ({ request: { target, paste }, seq: s.seq + 1 }));
}

/** The chooser is shared; each tool owns how the selected text reaches its input. */
export function openToolPasteHistory(target: PasteTarget, paste: (text: string, mode: PasteMode) => void) {
  if (!target.canPaste()) return;
  openHistory(target, (text, linewise, mode) => {
    recordClipboard(text, linewise);
    void writeClipboardText(text).catch(() => {});
    paste(text, mode);
  });
}

export function PasteHistoryDialogHost() {
  const { request, seq } = usePasteHistory();
  if (!request) return null;
  return (
    <PasteHistoryDialog
      key={seq}
      {...request}
      onClose={() => {
        usePasteHistory.setState({ request: null });
        queueMicrotask(() => {
          if (request.target.canPaste()) request.target.focus();
        });
      }}
    />
  );
}

function PasteHistoryDialog({ target, paste, onClose }: Request & { onClose: () => void }) {
  const [entries, setEntries] = useState(clipboardHistory);
  const [query, setQuery] = useState("");
  const [selection, setSelection] = useState(SINGLE_FIRST);
  const [editorFont] = useState(() => {
    const { fontFamily, fontSize, fontWeight } = getComputedStyle(target.element);
    return { fontFamily, fontSize, fontWeight };
  });
  const rowHeight = Math.max(useRowHeight(), Math.ceil(Number.parseFloat(editorFont.fontSize) || 0) + 8);
  const search = useRef<HTMLInputElement>(null);
  const rows = entries
    .filter(({ text }) => text.toLocaleLowerCase().includes(query.toLocaleLowerCase()))
    .map(({ text, linewise }) => ({ key: text, linewise, ...clipLabel(text) }));
  const selected = selectedRows(rows, selection);
  const preview = rows[selection.lead]?.key ?? "";

  const submit = (only?: string, mode: PasteMode = "normal") => {
    const chosen = only === undefined ? selected : rows.filter((row) => row.key === only);
    const text = chosen.map((row) => row.key).join("\n");
    if (!chosen.length || !target.canPaste()) return;
    onClose();
    // A single whole-line entry keeps pasting as whole lines; a merge pastes as text.
    paste(text, chosen.length === 1 && chosen[0]!.linewise, mode);
  };
  const remove = () => {
    removeClipboardEntries(selected.map((row) => row.key));
    const remaining = rows.filter((row) => !selected.some((s) => s.key === row.key));
    const lead = Math.max(0, Math.min(selection.lead, remaining.length - 1));
    setEntries(clipboardHistory());
    setSelection({ lead, anchor: lead, keys: null });
    search.current?.focus();
  };
  const filter = (value: string) => {
    setQuery(value);
    setSelection(SINGLE_FIRST);
  };
  useLayoutEffect(() => {
    commands = { paste: submit, remove };
    return () => {
      commands = null;
    };
  });
  useEffect(() => {
    setContext("pasteHistoryOpen", true);
    return () => {
      setContext("pasteHistoryOpen", false);
      setContext("pasteHistoryListFocus", false);
    };
  }, []);
  const runPaste = (text?: string) => void executeAction("editor.pasteHistory.paste", text);
  const runRemove = () => void executeAction("editor.pasteHistory.remove");
  const pasteDisabled = !selected.length || !target.canPaste();
  const onKeyDown = (e: KeyboardEvent) => {
    if (e.defaultPrevented || isImeKey(e.nativeEvent)) return;
    const inSearch = e.target === search.current;
    const inList = e.target instanceof Element && !!e.target.closest('[role="listbox"]');
    if (!inSearch && !inList) return;
    const stroke = strokeOf(e.nativeEvent);
    const bound = (id: string) => bindingsFor(id).some((binding) => normalizeBinding(binding) === stroke);
    if (bound("editor.pasteHistory.paste")) {
      e.preventDefault();
      runPaste();
    } else if (bound("editor.pasteHistory.remove") && (!inSearch || !query || e.key !== "Backspace")) {
      e.preventDefault();
      runRemove();
    } else if (inSearch && ["ArrowUp", "ArrowDown", "PageUp", "PageDown"].includes(e.key)) {
      const next = listNavigate(e.key, { items: rows, active: selection.lead });
      if (next !== null) {
        e.preventDefault();
        setSelection(selectRow(rows, selection, next, rowSelectionMode(e)));
      }
    } else if (inList && e.key.length === 1 && !e.metaKey && !e.ctrlKey && !e.altKey) {
      e.preventDefault();
      filter(query + e.key);
      search.current?.focus();
    }
  };

  return (
    <Dialog
      open
      title="Choose Content to Paste"
      onClose={onClose}
      className={styles.dialog}
      width={560}
      resizable="both"
      minWidth={360}
      minHeight={320}
      buttons={[
        {
          label: "Paste",
          role: "default",
          onClick: () => runPaste(),
          disabled: pasteDisabled,
        },
        {
          label: tx("Paste as Plain Text"),
          onClick: () => submit(undefined, "plain"),
          disabled: pasteDisabled,
        },
        { label: "Cancel", role: "cancel" },
      ]}
    >
      <div
        className={styles.body}
        style={
          {
            "--paste-history-font-family": editorFont.fontFamily,
            "--paste-history-font-size": editorFont.fontSize,
            "--paste-history-font-weight": editorFont.fontWeight,
          } as CSSProperties
        }
        onKeyDown={onKeyDown}
        onFocusCapture={(e) => setContext("pasteHistoryListFocus", !!e.target.closest('[role="listbox"]'))}
        onBlurCapture={() => setContext("pasteHistoryListFocus", false)}
      >
        <SplitGroup orientation="vertical" storageKey="openidea.editor.pasteHistory" className={styles.split}>
          <SplitPanel id="clipboard" defaultSize="30%" minSize="96px">
            <div className={styles.history}>
              <div className={styles.toolbar}>
                <IconButton icon="minus" size="small" title="Delete" disabled={!selected.length} onClick={runRemove} />
                <SearchField
                  ref={search}
                  className={styles.filter}
                  data-autofocus=""
                  aria-label="Filter clipboard history"
                  placeholder="Filter clipboard history"
                  value={query}
                  onChange={filter}
                />
              </div>
              <List
                items={rows}
                getKey={(row) => row.key}
                activeIndex={selection.lead}
                onSelect={(index, e) => setSelection(selectRow(rows, selection, index, rowSelectionMode(e)))}
                isSelected={(row) => isRowSelected(selection, row.key)}
                onActivate={(row, _index, e) => {
                  if (e.type === "keydown") runPaste();
                  else if (e.detail === 2) runPaste(row.key);
                }}
                rowHeight={rowHeight}
                className={styles.list}
                aria-label={tx("Clipboard history")}
                empty={<T>{entries.length ? "No matches" : "Nothing to paste: the clipboard history is empty"}</T>}
                renderItem={(row) => (
                  <>
                    <span className={styles.label}>{row.label}</span>
                    <span className={styles.detail}>{row.detail ?? tx("1 line")}</span>
                  </>
                )}
              />
            </div>
          </SplitPanel>
          <SplitHandle aria-label={tx("Resize paste preview")} />
          <SplitPanel id="preview" defaultSize="70%" minSize="100px" className={styles.previewPanel}>
            <PastePreview source={target.view} text={preview} />
          </SplitPanel>
        </SplitGroup>
      </div>
    </Dialog>
  );
}

function PastePreview({ source, text }: { source?: EditorView; text: string }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const preview = new EditorView({
      parent: ref.current!,
      state: EditorState.create({
        doc: text,
        extensions: [
          textCursorFor(usePlatform.getState().os),
          openideaTheme,
          syntaxHighlighting(openideaHighlightStyle),
          source?.state.facet(language)?.extension ?? [],
          (source ? compartments.font.get(source.state) : null) ?? [],
          fontZoom.init(() => source?.state.field(fontZoom, false) ?? 0),
          EditorState.tabSize.of(source?.state.tabSize ?? 4),
          EditorState.readOnly.of(true),
          EditorView.editable.of(false),
          EditorView.contentAttributes.of({ "aria-label": tx("Paste preview"), class: selectableText, tabindex: "0" }),
          highlightSpecialChars(),
        ],
      }),
    });
    return () => preview.destroy();
  }, [source, text]);
  return <div ref={ref} className={styles.preview} />;
}
