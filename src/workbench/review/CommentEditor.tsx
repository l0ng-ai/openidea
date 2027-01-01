/** Growing comment field with optional mentions. Submit failures keep the current draft. */
import { useEffect, useRef, useState, type ReactNode } from "react";
import { useStore } from "zustand";
import { createCommentDraft, type CommentDraft } from "./commentDraft";
import { EditorSelection } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import { TextField, type TextFieldHandle } from "@/editor/TextField";
import { tx, useTx } from "@/platform/i18n";
import { formatBinding, isMacHost } from "@/platform/keymap";
import { Button, Popup } from "@/ui";
import { insertMention, mentionQuery } from "./mentions";
import styles from "./review.module.css";

interface Mention {
  key: string;
  login: string;
  name?: string | null;
  avatar?: ReactNode;
}

const errorMessage = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** The submit shortcut as hints show it (`CommentInputActionsComponentFactory.submitShortcutText`). */
export const submitShortcut = () => formatBinding(isMacHost() ? "Meta+Enter" : "Ctrl+Enter");
/** The new-line shortcut (Enter). */
const newLineShortcut = () => formatBinding("Enter");

interface CommentEditorAction {
  label: string;
  onClick: () => void | Promise<unknown>;
  disabled?: boolean;
}

const NO_EXTRA_ACTIONS: CommentEditorAction[] = [];

export interface CommentEditorProps {
  initialText?: string;
  draft?: CommentDraft;
  /** The primary button: "Comment", "Reply", "Save Changes"… */
  submitLabel: string;
  /** "⌘⏎ to comment" and the like (translated by the caller). */
  submitHint: string;
  /** Sends the text; the field keeps it when this rejects (the error shows under it). */
  onSubmit: (text: string) => Promise<unknown>;
  /** Shows Cancel (and Escape cancels). */
  onCancel?: () => void;
  /** Escape only, no Cancel button (a diff's new comment: its gutter icon discards it). */
  noCancelButton?: boolean;
  /** Buttons before the primary one ("Resolve" of the reply box). */
  extraActions?: CommentEditorAction[];
  path: string;
  avatar?: ReactNode;
  mentions?: (query: string) => Mention[];
  compact?: boolean;
  placeholder?: string;
  autoFocus?: boolean;
  /** Empty the field after a successful submit (new comments and replies). */
  clearOnSubmit?: boolean;
  /** Allow the next edit while submitting a snapshot of this draft. */
  editableWhileSubmitting?: boolean;
  /** Keep the draft editable if the provider withdraws permission while it is open. */
  submitDisabled?: boolean;
  /** Allows submitting an empty text (editing a review body to nothing is not allowed). */
  allowEmpty?: boolean;
  /** Called as the text changes (a diff's new comment keeps its draft). */
  onTextChange?: (text: string) => void;
  /** Changing it moves the focus into the field again (a new comment requested twice). */
  focusRequest?: number;
}

export function CommentEditor({
  initialText = "",
  draft,
  submitLabel,
  submitHint,
  onSubmit,
  onCancel,
  noCancelButton,
  extraActions = NO_EXTRA_ACTIONS,
  path,
  avatar,
  mentions,
  compact,
  placeholder,
  autoFocus,
  clearOnSubmit,
  editableWhileSubmitting,
  submitDisabled,
  allowEmpty,
  onTextChange,
  focusRequest,
}: CommentEditorProps) {
  const t = useTx();
  const [local] = useState(() => draft ?? createCommentDraft(initialText));
  const fieldState = draft ?? local;
  const { text, busy, error } = useStore(fieldState);
  const setText = (text: string) => fieldState.setState({ text });
  const [mention, setMention] = useState<{ start: number; query: string } | null>(null);
  const [active, setActive] = useState(0);
  const matches = mention && mentions ? mentions(mention.query) : [];
  const field = useRef<TextFieldHandle>(null);
  const [anchor, setAnchor] = useState<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!autoFocus) return;
    const view = field.current?.view();
    if (!view) return;
    view.focus();
    view.dispatch({ selection: EditorSelection.cursor(view.state.doc.length) });
  }, [autoFocus, focusRequest]);

  const canSubmit = !busy && !submitDisabled && (allowEmpty || !!text.trim());

  const submit = async () => {
    if (!canSubmit || fieldState.getState().busy) return;
    fieldState.setState({ busy: true, error: null });
    try {
      await onSubmit(fieldState.getState().text);
      if (clearOnSubmit) {
        setText("");
        onTextChange?.("");
      }
    } catch (e) {
      fieldState.setState({ error: errorMessage(e) });
    } finally {
      fieldState.setState({ busy: false });
    }
  };

  const runExtra = async (a: CommentEditorAction) => {
    if (fieldState.getState().busy) return;
    fieldState.setState({ busy: true, error: null });
    try {
      await a.onClick();
    } catch (e) {
      fieldState.setState({ error: errorMessage(e) });
    } finally {
      fieldState.setState({ busy: false });
    }
  };

  const updateMention = (value: string, caret: number) => {
    if (!mentions) return;
    setMention(mentionQuery(value, caret));
    setActive(0);
  };

  const pick = (u: Mention) => {
    const view = field.current?.view();
    if (!view || !mention) return;
    const r = insertMention(text, mention.start, view.state.selection.main.head, u.login);
    setText(r.text);
    onTextChange?.(r.text);
    setMention(null);
    requestAnimationFrame(() => {
      const current = field.current?.view();
      if (!current) return;
      current.focus();
      current.dispatch({ selection: EditorSelection.cursor(Math.min(r.caret, current.state.doc.length)) });
    });
  };

  // Before Vim and the editor's own keys: the open @mention list takes its navigation keys.
  const onKeyDownFirst = (e: KeyboardEvent) => {
    if (!mention) return false;
    if (matches.length && (e.key === "ArrowDown" || e.key === "ArrowUp")) {
      e.preventDefault();
      const d = e.key === "ArrowDown" ? 1 : -1;
      setActive((a) => (a + d + matches.length) % matches.length);
      return true;
    }
    if (matches.length && ((e.key === "Enter" && !e.metaKey && !e.ctrlKey) || e.key === "Tab")) {
      e.preventDefault();
      pick(matches[Math.min(active, matches.length - 1)]!);
      return true;
    }
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      setMention(null);
      return true;
    }
    return false;
  };

  // After Vim: an Escape Vim used (leaving Insert mode) doesn't cancel the comment.
  const onKeyDown = (e: KeyboardEvent) => {
    if (e.key === "Escape" && !e.defaultPrevented && onCancel) {
      e.preventDefault();
      e.stopPropagation();
      if (!fieldState.getState().busy) onCancel();
      return true;
    }
    if (e.key === "Enter" && (isMacHost() ? e.metaKey : e.ctrlKey)) {
      e.preventDefault();
      e.stopPropagation();
      void submit();
      return true;
    }
    return false;
  };

  return (
    <div className={styles.editorRow} data-compact={compact || undefined}>
      {avatar}
      <div className={styles.editor}>
        <div ref={setAnchor} className={styles.field}>
          <TextField
            ref={field}
            path={path}
            className={styles.textarea}
            value={text}
            readOnly={busy && !editableWhileSubmitting}
            spellCheck
            placeholder={placeholder ? t(placeholder) : undefined}
            ariaLabel={placeholder ? t(placeholder) : t(submitLabel)}
            onChange={(value: string, view: EditorView) => {
              setText(value);
              onTextChange?.(value);
              updateMention(value, view.state.selection.main.head);
            }}
            onSelectionChange={(head: number, view: EditorView) => {
              if (mention) updateMention(view.state.doc.toString(), head);
            }}
            onBlur={() => setTimeout(() => setMention(null), 150)}
            onKeyDownFirst={onKeyDownFirst}
            onKeyDown={onKeyDown}
          />
          {mention && (
            <MentionPopup
              anchor={anchor}
              matches={matches}
              active={active}
              onPick={pick}
              onClose={() => setMention(null)}
            />
          )}
        </div>
        {error && <div className={styles.error}>{error}</div>}
        <div className={styles.editorFooter}>
          <div className={styles.hints}>
            <span>{submitHint}</span>
            <span>{tx`${newLineShortcut()} to add new line`}</span>
          </div>
          <div className={styles.buttons}>
            {onCancel && !noCancelButton && (
              <Button disabled={busy} onClick={onCancel}>
                Cancel
              </Button>
            )}
            {extraActions.map((a) => (
              <Button key={a.label} disabled={busy || a.disabled} onClick={() => void runExtra(a)}>
                {t(a.label)}
              </Button>
            ))}
            <Button variant="primary" disabled={!canSubmit} onClick={() => void submit()}>
              {t(submitLabel)}
            </Button>
          </div>
        </div>
      </div>
    </div>
  );
}

/** The completion list of the `@query` being typed. */
function MentionPopup(props: {
  anchor: HTMLElement | null;
  matches: Mention[];
  active: number;
  onPick: (u: Mention) => void;
  onClose: () => void;
}) {
  const { matches } = props;
  if (!matches.length) return null;
  return (
    <Popup
      open
      anchor={props.anchor}
      onClose={props.onClose}
      placement="bottom-start"
      autoFocus={false}
      restoreFocus={false}
      aria-label="Mentions"
    >
      <div className={styles.mentions} role="listbox">
        {matches.map((u, i) => (
          <div
            key={u.key}
            role="option"
            aria-selected={i === props.active}
            className={styles.mention}
            data-active={i === props.active || undefined}
            onMouseDown={(e) => {
              e.preventDefault();
              props.onPick(u);
            }}
          >
            {u.avatar}
            <span>{u.login}</span>
            {u.name && <span className={styles.secondary}>{u.name}</span>}
          </div>
        ))}
      </div>
    </Popup>
  );
}
