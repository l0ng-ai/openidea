/**
 * A multi-line text field built on the code editor: Vim and every other `embedded`
 * editor contribution apply through the shared embedded-editor mechanism
 * (`embeddedEditorExtensions`) and are reconfigured live, so with Vim mode on
 * `Esc` goes to Vim first and only moves the focus when Vim does not use it.
 * The commit message field is the first user (#7024).
 */
import { forwardRef, useImperativeHandle, useLayoutEffect, useRef, type CSSProperties, type RefObject } from "react";
import { Annotation, Compartment, EditorState, Prec, type Extension } from "@codemirror/state";
import { EditorView, keymap, placeholder as cmPlaceholder, type ViewUpdate } from "@codemirror/view";
import { defaultKeymap, history, redo, standardKeymap, undo } from "@codemirror/commands";
import { embeddedEditorExtensions, fieldIndentExtension, fieldLanguageExtensions } from "./api";
import { editorHistoryKeymap } from "./core/cm/baseKeymap";
import { caretStyles } from "./core/cm/theme";
import { imeSyllableSpaces } from "./core/cm/imeCommit";
import type { Action } from "@/platform/actions";
import { FIELD_EDIT_EVENT, fieldEditChange } from "@/platform/fieldEdit";
import { extension } from "@/platform/fileTypes";
import { useFormFactor } from "@/platform/formFactor";
import { proseEditorAttributes } from "@/platform/ime";

/** Marks a transaction the field itself made (an external value or a host echo): no `onChange`. */
export const fieldEcho = Annotation.define<boolean>();

/** An editor action's text-field edit (Toggle Case …) on the field, as one undoable change. */
function runFieldEdit(view: EditorView, fieldEdit: NonNullable<Action["fieldEdit"]>): boolean {
  if (view.state.readOnly) return false;
  const { from, to } = view.state.selection.main;
  const change = fieldEditChange(view.state.doc.toString(), from, to, fieldEdit);
  if (!change) return false;
  view.dispatch({
    changes: { from: change.from, to: change.to, insert: change.text },
    selection: { anchor: change.from, head: change.from + change.text.length },
    userEvent: "input.type",
  });
  return true;
}

/** Created once: every `EditorView.theme` call mounts new CSS rules into the document. */
const FIELD_THEME = EditorView.theme({
  "&": { height: "100%", backgroundColor: "transparent", "--cm-corner-inset": "0px" },
  ".cm-scroller": {
    backgroundColor: "transparent",
    fontFamily: "inherit",
    fontWeight: "inherit",
    lineHeight: "inherit",
  },
  // The editor's caret colour: CodeMirror's default is black unless the view is marked dark, so on a
  // dark theme the caret (native, or drawn with Vim) did not show (#7433).
  ".cm-content": { padding: "6px var(--pad, 10px)", caretColor: "var(--caret, var(--fg-strong))" },
  ...caretStyles,
  "> .cm-scroller > .cm-content > .cm-line": { padding: "0" },
  ".cm-placeholder": {
    color: "var(--fg-subtle)",
    fontFamily: "var(--font-ui)",
    fontSize: "var(--fs-ui)",
  },
});

const readOnlyExtension = (readOnly: boolean) =>
  readOnly ? [EditorState.readOnly.of(true), EditorView.editable.of(false)] : [];

export interface TextFieldHandle {
  focus(): void;
  /** The live editor view, null before mount and after unmount. */
  view(): EditorView | null;
}

export interface TextFieldProps {
  value: string;
  /** Text typed or deleted in the field; not called for the field's own echo transactions. */
  onChange: (text: string, view: EditorView, update: ViewUpdate) => void;
  /** Whose text the field shows: when it changes, Undo no longer reaches the text shown before. */
  historyKey?: string;
  /** A stable pseudo document path; embedded editor contributions and their events use it. */
  path: string;
  /** Colours the text as code in the language of this file; without it the text is plain. */
  languagePath?: string | null;
  placeholder?: string;
  ariaLabel?: string;
  spellCheck?: boolean;
  /** Marks the editor as its tool window's late-focus target (`data-autofocus`). */
  autoFocus?: boolean;
  /** Whether long lines wrap (a textarea-like field always does). */
  wrap?: boolean;
  /** Only a text field's keys (`standardKeymap`), not the code editor's line moves and copies. */
  textKeys?: boolean;
  /**
   * Tab and ⇧Tab indent as in `languagePath`'s editor; Escape, then Tab, moves the focus, and a
   * second Escape is the field's usual one. Without it Tab moves the focus.
   */
  indents?: boolean;
  /** Reported on the editor as `aria-invalid` (a failed check at the field). */
  invalid?: boolean;
  /** Listbox controlled while a completion popup is open. */
  ariaControls?: string;
  /** Active option in the controlled listbox. */
  ariaActiveDescendant?: string;
  /** The editor's content gained the focus. */
  onFocus?: () => void;
  /** The editor's content lost the focus. */
  onBlur?: (event: FocusEvent) => void;
  /** Runs after Vim has had the key; return true when the key was handled. */
  onKeyDown?: (event: KeyboardEvent, view: EditorView) => boolean | void;
  /** Runs before Vim and the editor's keys (a completion list open at the field); true when handled. */
  onKeyDownFirst?: (event: KeyboardEvent, view: EditorView) => boolean | void;
  /** The caret moved without the text changing. */
  onSelectionChange?: (head: number, view: EditorView) => void;
  /** No editing (a request in flight); the text stays selectable. */
  readOnly?: boolean;
  className?: string;
  style?: CSSProperties;
  /** Receives the host element, to anchor popups at the field. */
  hostRef?: RefObject<HTMLDivElement | null>;
}

/** A controlled editor field; see the module comment. */
export const TextField = forwardRef<TextFieldHandle, TextFieldProps>(function TextField(
  {
    value,
    onChange,
    historyKey,
    path,
    languagePath,
    placeholder,
    ariaLabel,
    ariaControls,
    ariaActiveDescendant,
    spellCheck,
    autoFocus,
    wrap = true,
    textKeys = false,
    indents = false,
    invalid,
    onFocus,
    onBlur,
    onKeyDown,
    onKeyDownFirst,
    onSelectionChange,
    readOnly = false,
    className,
    style,
    hostRef,
  },
  ref,
) {
  const host = useRef<HTMLDivElement>(null);
  const view = useRef<EditorView | null>(null);
  const touch = useFormFactor((s) => s.touch);
  const historyCompartment = useRef(new Compartment());
  const wrapCompartment = useRef(new Compartment());
  const indentCompartment = useRef(new Compartment());
  const readOnlyCompartment = useRef(new Compartment());
  const placeholderCompartment = useRef(new Compartment());
  const languageCompartment = useRef(new Compartment());
  const contentAttrsCompartment = useRef(new Compartment());
  /** The file whose language colours the text now. */
  const colouredPath = useRef<string | null>(null);
  // The handlers change every render; the view is built once and reads them through refs.
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;
  const onKeyDownRef = useRef(onKeyDown);
  onKeyDownRef.current = onKeyDown;
  const onKeyDownFirstRef = useRef(onKeyDownFirst);
  onKeyDownFirstRef.current = onKeyDownFirst;
  const indentsRef = useRef(indents);
  indentsRef.current = indents;
  /** Until when Tab leaves a field it indents, after Escape. */
  const tabLeavesUntil = useRef(0);
  const onSelectionChangeRef = useRef(onSelectionChange);
  onSelectionChangeRef.current = onSelectionChange;
  const onFocusRef = useRef(onFocus);
  onFocusRef.current = onFocus;
  const onBlurRef = useRef(onBlur);
  onBlurRef.current = onBlur;
  const valueRef = useRef(value);
  valueRef.current = value;

  useLayoutEffect(() => {
    if (!host.current) return;
    const editor = new EditorView({
      parent: host.current,
      state: EditorState.create({
        doc: valueRef.current,
        extensions: [
          FIELD_THEME,
          historyCompartment.current.of(history()),
          imeSyllableSpaces,
          wrapCompartment.current.of(wrap ? EditorView.lineWrapping : []),
          readOnlyCompartment.current.of(readOnlyExtension(readOnly)),
          Prec.highest(
            EditorView.domEventHandlers({
              keydown: (event, current) => {
                if (event.key !== "Escape") tabLeavesUntil.current = 0;
                return onKeyDownFirstRef.current?.(event, current) === true;
              },
            }),
          ),
          placeholderCompartment.current.of(placeholder ? cmPlaceholder(placeholder) : []),
          languageCompartment.current.of([]),
          embeddedEditorExtensions(path),
          EditorView.updateListener.of((update) => {
            if (!update.docChanged) {
              if (update.selectionSet) onSelectionChangeRef.current?.(update.state.selection.main.head, update.view);
              return;
            }
            if (update.transactions.some((tr) => tr.annotation(fieldEcho))) return;
            onChangeRef.current?.(update.state.doc.toString(), update.view, update);
          }),
          EditorView.domEventHandlers({
            keydown(event, current) {
              if (onKeyDownRef.current && onKeyDownRef.current(event, current) === true) return true;
              // Vim had the key first (its handlers run at highest precedence);
              // only an Escape Vim does not use moves the focus, as the textarea's did.
              if (event.key === "Escape" && !event.defaultPrevented && !current.composing) {
                if (indentsRef.current && Date.now() > tabLeavesUntil.current) {
                  // CodeMirror's own Escape, then Tab, which returning true here would skip.
                  tabLeavesUntil.current = Date.now() + 2000;
                  current.setTabFocusMode(2000);
                  event.stopPropagation();
                  return true;
                }
                current.contentDOM.blur();
                return true;
              }
              return false;
            },
            beforeinput(event, current) {
              if (event.inputType !== "historyUndo" && event.inputType !== "historyRedo") return false;
              event.preventDefault();
              (event.inputType === "historyUndo" ? undo : redo)(current);
              return true;
            },
            focus(_event, current) {
              if (view.current === current) onFocusRef.current?.();
              return false;
            },
            blur(event, current) {
              // A view being destroyed (unmount, or React re-running the effect) blurs on removal:
              // only the live field's blur counts.
              tabLeavesUntil.current = 0;
              if (view.current === current) onBlurRef.current?.(event);
              return false;
            },
          }),
          indentCompartment.current.of([]),
          // Field shortcuts such as Mod-Enter must run before CodeMirror's insertBlankLine.
          keymap.of([...(textKeys ? standardKeymap : defaultKeymap), ...editorHistoryKeymap]),
          EditorView.editorAttributes.of({ "data-editor-text-field": "" }),
          contentAttrsCompartment.current.of(
            EditorView.contentAttributes.of({
              "aria-label": ariaLabel ?? "",
              "aria-multiline": "true",
              role: "textbox",
              ...(spellCheck
                ? proseEditorAttributes(touch, { desktopSpellCheck: true })
                : proseEditorAttributes(false)),
            }),
          ),
        ],
      }),
    });
    view.current = editor;
    // Editor actions' text-field edits from the keyboard dispatcher.
    const onFieldEdit = (event: Event) => {
      const fieldEdit = (event as CustomEvent<NonNullable<Action["fieldEdit"]>>).detail;
      if (runFieldEdit(editor, fieldEdit)) event.preventDefault();
    };
    editor.contentDOM.addEventListener(FIELD_EDIT_EVENT, onFieldEdit);
    return () => {
      editor.contentDOM.removeEventListener(FIELD_EDIT_EVENT, onFieldEdit);
      view.current = null;
      editor.destroy();
    };
    // The field is created once; `path` identifies it for its lifetime.
    // eslint-disable-next-line react-hooks/exhaustive-deps -- placeholder/aria are stable per field
  }, []);

  useLayoutEffect(() => {
    view.current?.dispatch({ effects: wrapCompartment.current.reconfigure(wrap ? EditorView.lineWrapping : []) });
  }, [wrap]);

  useLayoutEffect(() => {
    const extension = indents ? fieldIndentExtension(languagePath ?? null) : [];
    view.current?.dispatch({ effects: indentCompartment.current.reconfigure(extension) });
  }, [indents, languagePath]);

  useLayoutEffect(() => {
    view.current?.dispatch({ effects: readOnlyCompartment.current.reconfigure(readOnlyExtension(readOnly)) });
  }, [readOnly]);

  useLayoutEffect(() => {
    view.current?.dispatch({
      effects: placeholderCompartment.current.reconfigure(placeholder ? cmPlaceholder(placeholder) : []),
    });
  }, [placeholder]);

  useLayoutEffect(() => {
    view.current?.dispatch({
      effects: contentAttrsCompartment.current.reconfigure(
        EditorView.contentAttributes.of({
          "aria-label": ariaLabel ?? "",
          "aria-multiline": "true",
          role: "textbox",
          ...(spellCheck ? proseEditorAttributes(touch, { desktopSpellCheck: true }) : proseEditorAttributes(false)),
        }),
      ),
    });
  }, [touch, spellCheck, ariaLabel]);

  useLayoutEffect(() => {
    const show = (path: string | null, language: Extension) => {
      colouredPath.current = path;
      view.current?.dispatch({ effects: languageCompartment.current.reconfigure(language) });
    };
    // Another file of the same type keeps the colours while its language loads, so they don't flash.
    const type = extension(languagePath ?? "");
    if (colouredPath.current && (!type || type !== extension(colouredPath.current))) show(null, []);
    if (!languagePath) return;
    let current = true;
    void fieldLanguageExtensions(languagePath).then((language) => current && show(languagePath, language));
    return () => {
      current = false;
    };
  }, [languagePath]);

  useLayoutEffect(() => {
    const editor = view.current;
    if (!editor) return;
    // The document splits lines on CRLF too, so compare and place the caret in its own terms.
    const text = editor.state.toText(value);
    if (editor.state.doc.eq(text)) return;
    editor.dispatch({
      changes: { from: 0, to: editor.state.doc.length, insert: text },
      selection: { anchor: text.length },
      annotations: fieldEcho.of(true),
    });
  }, [value]);

  // After the value's effect: the new owner's text is where its history starts.
  useLayoutEffect(() => {
    for (const extension of [[], history()])
      view.current?.dispatch({ effects: historyCompartment.current.reconfigure(extension) });
  }, [historyKey]);

  // `data-autofocus` moves at runtime (the Commit window takes the activation focus
  // only when Commit… asked for the message), like the textarea attribute did. Set before
  // paint: the tool window looks for it in the next animation frame.
  useLayoutEffect(() => {
    const el = view.current?.contentDOM;
    if (!el) return;
    if (invalid) el.setAttribute("aria-invalid", "true");
    else el.removeAttribute("aria-invalid");
    if (autoFocus) el.setAttribute("data-autofocus", "true");
    else el.removeAttribute("data-autofocus");
  }, [invalid, autoFocus]);

  useLayoutEffect(() => {
    const el = view.current?.contentDOM;
    if (!el) return;
    if (ariaControls) el.setAttribute("aria-controls", ariaControls);
    else el.removeAttribute("aria-controls");
    if (ariaActiveDescendant) el.setAttribute("aria-activedescendant", ariaActiveDescendant);
    else el.removeAttribute("aria-activedescendant");
  }, [ariaControls, ariaActiveDescendant]);

  useImperativeHandle(ref, () => ({
    focus: () => view.current?.focus(),
    view: () => view.current,
  }));

  return (
    <div
      ref={(el) => {
        host.current = el;
        if (hostRef) hostRef.current = el;
      }}
      className={className}
      style={style}
    />
  );
});
