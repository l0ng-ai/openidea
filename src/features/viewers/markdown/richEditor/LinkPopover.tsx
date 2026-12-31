/**
 * Two-state floating hyperlink popover anchored directly to the active link or
 * selection in the TipTap Markdown Live Preview editor:
 *
 * - State 1 (Preview Pill): non-modal floating bubble shown when clicking or
 *   moving the caret inside an existing link, offering Open, Copy, Edit, and
 *   Remove actions without stealing editor focus or shifting layout.
 * - State 2 (Edit Card): interactive `<Popup>` dialog editing display Text and
 *   Link URL together in one place with smart initial focus, keyboard flow,
 *   and inline URI validation.
 */
import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type RefObject,
} from "react";
import { createPortal } from "react-dom";
import { autoUpdate, flip, offset, shift, useFloating } from "@floating-ui/react-dom";
import type { Editor } from "@tiptap/react";
import clsx from "clsx";
import { writeClipboardText } from "@/platform/clipboard";
import { tx } from "@/platform/i18n";
import { Icon, Popup } from "@/ui";
import { queryLinkSuggestions, syncLinkSuggestions, type LinkSuggestion } from "./linkSuggestions";
import {
  applyLinkEdit,
  classifyLinkDestination,
  isAnchorVisibleInContainer,
  removeLinkAt,
  virtualAnchorForRange,
  type ActiveLinkRange,
} from "./linkUtils";
import { isAllowedMarkdownLinkUri } from "./schema";
import styles from "./MarkdownRichEditor.module.css";

export interface LinkPopoverProps {
  editor: Editor;
  filePath: string;
  readOnly: boolean;
  scrollRef: RefObject<HTMLDivElement | null>;
  mode: "closed" | "preview" | "edit";
  target: ActiveLinkRange | null;
  anchorEl: HTMLAnchorElement | null;
  onOpenEdit: () => void;
  onClose: (focusEditor: boolean) => void;
  onOpenLink: (rawHref: string) => void;
}

function LinkPreviewPill({
  editor,
  filePath,
  scrollRef,
  target,
  anchorEl,
  onOpenEdit,
  onClose,
  onOpenLink,
}: Omit<LinkPopoverProps, "mode" | "readOnly"> & { target: ActiveLinkRange }) {
  const [copiedHref, setCopiedHref] = useState<string | null>(null);
  const [visible, setVisible] = useState(true);
  const copiedTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const copied = copiedHref === target.href && target.href.length > 0;

  const virtualAnchor = useMemo(
    () => virtualAnchorForRange(editor, target.from, target.to, anchorEl),
    [editor, target.from, target.to, anchorEl],
  );

  const { refs, floatingStyles, isPositioned } = useFloating({
    placement: "bottom-start",
    strategy: "fixed",
    transform: false,
    elements: { reference: virtualAnchor },
    middleware: [offset(6), flip({ padding: 8 }), shift({ padding: 8 })],
    whileElementsMounted: autoUpdate,
  });

  useEffect(() => {
    const scrollEl = scrollRef.current;
    const syncVisibility = () => {
      const rect = virtualAnchor.getBoundingClientRect();
      setVisible(isAnchorVisibleInContainer(rect, scrollEl));
    };
    syncVisibility();
    scrollEl?.addEventListener("scroll", syncVisibility, { passive: true });
    window.addEventListener("resize", syncVisibility, { passive: true });
    return () => {
      scrollEl?.removeEventListener("scroll", syncVisibility);
      window.removeEventListener("resize", syncVisibility);
    };
  }, [scrollRef, virtualAnchor]);

  useEffect(() => () => clearTimeout(copiedTimerRef.current), []);

  if (!visible) return null;

  const kind = classifyLinkDestination(filePath, target.href);
  const canOpen = kind !== "invalid" && target.href.trim().length > 0;
  const openIcon = kind === "external" ? "external-link" : "open";

  const copyHref = () => {
    if (!target.href) return;
    void writeClipboardText(target.href).catch(() => {});
    setCopiedHref(target.href);
    clearTimeout(copiedTimerRef.current);
    copiedTimerRef.current = setTimeout(() => setCopiedHref(null), 1500);
  };

  const keepFocus = (e: React.MouseEvent) => {
    e.preventDefault();
  };

  return createPortal(
    <div
      ref={(node) => {
        refs.setFloating(node);
      }}
      className={styles.linkPreviewPill}
      style={floatingStyles}
      data-positioned={isPositioned ? "" : undefined}
      data-link-preview-pill=""
      role="toolbar"
      aria-label={tx("Link")}
    >
      <span className={styles.linkKindIcon} aria-hidden="true">
        {kind === "anchor" ? (
          <span className={styles.linkKindHash}>#</span>
        ) : (
          <Icon name={kind === "external" ? "web" : "file"} size={13} />
        )}
      </span>
      <button
        type="button"
        className={styles.linkPreviewUrl}
        title={target.href}
        disabled={!canOpen}
        onMouseDown={keepFocus}
        onClick={() => {
          if (canOpen) onOpenLink(target.href);
        }}
      >
        {target.href}
      </button>
      <span className={styles.toolSep} aria-hidden="true" />
      <button
        type="button"
        className={styles.toolBtn}
        aria-label={tx("Open link")}
        title={tx("Open link")}
        disabled={!canOpen}
        onMouseDown={keepFocus}
        onClick={() => {
          if (canOpen) onOpenLink(target.href);
        }}
      >
        <Icon name={openIcon} size={14} />
      </button>
      <button
        type="button"
        className={styles.toolBtn}
        aria-label={copied ? tx("Copied") : tx("Copy link")}
        title={copied ? tx("Copied") : tx("Copy link")}
        disabled={!target.href}
        onMouseDown={keepFocus}
        onClick={copyHref}
      >
        <Icon name={copied ? "check" : "copy"} size={14} />
      </button>
      <button
        type="button"
        className={styles.toolBtn}
        aria-label={tx("Edit link")}
        title={tx("Edit link")}
        onMouseDown={keepFocus}
        onClick={onOpenEdit}
      >
        <Icon name="edit" size={14} />
      </button>
      <button
        type="button"
        className={clsx(styles.toolBtn, styles.linkDangerBtn)}
        aria-label={tx("Remove link")}
        title={tx("Remove link")}
        onMouseDown={keepFocus}
        onClick={() => {
          removeLinkAt(editor, target);
          onClose(true);
        }}
      >
        <Icon name="trash" size={14} />
      </button>
    </div>,
    document.body,
  );
}

function LinkEditCard({
  editor,
  filePath,
  target,
  anchorEl,
  onClose,
}: Pick<LinkPopoverProps, "editor" | "filePath" | "anchorEl" | "onClose"> & { target: ActiveLinkRange }) {
  const [draftText, setDraftText] = useState(target.text);
  const [draftHref, setDraftHref] = useState(target.href);
  const [urlError, setUrlError] = useState<string | null>(null);
  const [suggestions, setSuggestions] = useState<LinkSuggestion[]>([]);
  const [suggestionsOpen, setSuggestionsOpen] = useState(false);
  const [activeIndex, setActiveIndex] = useState(0);
  const textInputRef = useRef<HTMLInputElement>(null);
  const hrefInputRef = useRef<HTMLInputElement>(null);
  const suggestionReqRef = useRef(0);
  const listId = useId();

  const virtualAnchor = useMemo(
    () => virtualAnchorForRange(editor, target.from, target.to, anchorEl),
    [editor, target.from, target.to, anchorEl],
  );

  // Smart initial focus: when text already exists (editing a link or wrapping a selection),
  // jump straight to the Link URL field (pre-selecting an existing URL for instant replacement);
  // on a collapsed caret with no text yet, start in the Text field.
  useLayoutEffect(() => {
    if (target.text.length > 0) {
      hrefInputRef.current?.focus({ preventScroll: true });
      if (target.href.length > 0) {
        hrefInputRef.current?.select();
      }
    } else {
      textInputRef.current?.focus({ preventScroll: true });
    }
  }, [target]);

  const refreshSuggestions = useCallback(
    (nextQuery: string, explicitTrigger = false) => {
      const reqId = ++suggestionReqRef.current;
      const sync = syncLinkSuggestions(editor.state.doc, nextQuery, explicitTrigger);
      if (sync !== null) {
        setSuggestions(sync);
        setActiveIndex(0);
        setSuggestionsOpen(sync.length > 0);
        return;
      }
      void queryLinkSuggestions({
        doc: editor.state.doc,
        filePath,
        rawQuery: nextQuery,
        explicitTrigger,
      }).then((items) => {
        if (suggestionReqRef.current !== reqId) return;
        setSuggestions(items);
        setActiveIndex(0);
        setSuggestionsOpen(items.length > 0);
      });
    },
    [editor, filePath],
  );

  const acceptSuggestion = useCallback(
    (item: LinkSuggestion) => {
      setDraftHref(item.value);
      setUrlError(null);
      if (item.kind === "folder") {
        refreshSuggestions(item.value);
        hrefInputRef.current?.focus();
        return;
      }
      if (!draftText.trim() && item.suggestedText) {
        setDraftText(item.suggestedText);
      }
      suggestionReqRef.current++;
      setSuggestions([]);
      setSuggestionsOpen(false);
      hrefInputRef.current?.focus();
    },
    [draftText, refreshSuggestions],
  );

  const clampedActiveIndex = suggestions.length ? Math.min(activeIndex, suggestions.length - 1) : 0;
  const showSuggestions = suggestionsOpen && suggestions.length > 0;
  const activeOptionId = showSuggestions ? `${listId}-opt-${clampedActiveIndex}` : undefined;

  const submit = () => {
    const trimmedHref = draftHref.trim();
    if (!trimmedHref) {
      if (target.isExistingLink) {
        removeLinkAt(editor, target);
        onClose(false);
      } else {
        hrefInputRef.current?.focus();
      }
      return;
    }
    if (!isAllowedMarkdownLinkUri(trimmedHref)) {
      setUrlError(tx("Unsupported link URL"));
      hrefInputRef.current?.focus();
      return;
    }
    const applied = applyLinkEdit(editor, target, { text: draftText, href: trimmedHref });
    if (applied) {
      onClose(false);
    }
  };

  const handleSubmit = (e: FormEvent) => {
    e.preventDefault();
    submit();
  };

  const canApply = draftHref.trim().length > 0 || target.isExistingLink;

  return (
    <Popup
      open
      anchor={virtualAnchor}
      placement="bottom-start"
      offset={6}
      trapFocus
      autoFocus={false}
      restoreFocus={false}
      closeOnOutsideClick
      closeOnDeactivate
      role="dialog"
      aria-label={target.isExistingLink ? tx("Edit link") : tx("Insert link")}
      className={styles.linkEditPopup}
      onClose={(reason) => onClose(reason === "escape")}
    >
      <form className={styles.linkEditForm} onSubmit={handleSubmit} data-link-edit-popover="">
        <label className={styles.linkEditRow}>
          <span className={styles.linkEditLabel}>{tx("Text")}</span>
          <input
            ref={textInputRef}
            type="text"
            className={styles.linkEditInput}
            value={draftText}
            placeholder={tx("Display text")}
            aria-label={tx("Link text")}
            onChange={(e) => setDraftText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                if (!draftHref.trim() && !target.isExistingLink) {
                  hrefInputRef.current?.focus();
                } else {
                  submit();
                }
              }
            }}
          />
        </label>
        <label className={styles.linkEditRow}>
          <span className={styles.linkEditLabel}>{tx("Link")}</span>
          <input
            ref={hrefInputRef}
            type="text"
            role="combobox"
            aria-autocomplete="list"
            aria-expanded={showSuggestions}
            aria-controls={showSuggestions ? listId : undefined}
            aria-activedescendant={activeOptionId}
            className={clsx(styles.linkEditInput, urlError && styles.linkEditInputInvalid)}
            value={draftHref}
            placeholder={tx("https://example.com, ./file.md, or #heading")}
            aria-label={tx("Link URL")}
            aria-invalid={urlError ? "true" : undefined}
            spellCheck={false}
            onChange={(e) => {
              const nextValue = e.target.value;
              setDraftHref(nextValue);
              if (urlError) setUrlError(null);
              refreshSuggestions(nextValue);
            }}
            onKeyDown={(e) => {
              if (showSuggestions) {
                if (e.key === "ArrowDown") {
                  e.preventDefault();
                  setActiveIndex((i) => (i + 1) % suggestions.length);
                  return;
                }
                if (e.key === "ArrowUp") {
                  e.preventDefault();
                  setActiveIndex((i) => (i - 1 + suggestions.length) % suggestions.length);
                  return;
                }
                if (e.key === "Enter" || (e.key === "Tab" && !e.shiftKey)) {
                  e.preventDefault();
                  const chosen = suggestions[clampedActiveIndex];
                  if (chosen) acceptSuggestion(chosen);
                  return;
                }
                if (e.key === "Escape") {
                  e.preventDefault();
                  e.stopPropagation();
                  e.nativeEvent.stopPropagation();
                  setSuggestionsOpen(false);
                  return;
                }
              } else if (e.key === "ArrowDown") {
                e.preventDefault();
                refreshSuggestions(draftHref, true);
                return;
              }
              if (e.key === "Enter") {
                e.preventDefault();
                submit();
              }
            }}
          />
        </label>
        {urlError && (
          <div className={styles.linkEditError} role="alert">
            {urlError}
          </div>
        )}
        {showSuggestions && (
          <div id={listId} className={styles.linkSuggestions} role="listbox" aria-label={tx("Link suggestions")}>
            {suggestions.map((item, idx) => {
              const active = idx === clampedActiveIndex;
              return (
                <button
                  key={`${item.kind}:${item.value}`}
                  id={`${listId}-opt-${idx}`}
                  type="button"
                  role="option"
                  aria-selected={active}
                  className={clsx(styles.linkSuggestionItem, active && styles.linkSuggestionItemActive)}
                  onMouseDown={(e) => e.preventDefault()}
                  onMouseEnter={() => setActiveIndex(idx)}
                  onClick={() => acceptSuggestion(item)}
                >
                  {item.kind === "heading" ? (
                    <span className={styles.linkSuggestionBadge} aria-hidden="true">
                      {`H${item.level ?? 1}`}
                    </span>
                  ) : (
                    <span className={styles.linkSuggestionIcon} aria-hidden="true">
                      <Icon name={item.icon ?? "file"} size={14} />
                    </span>
                  )}
                  <span className={styles.linkSuggestionLabel}>{item.label}</span>
                  <span className={styles.linkSuggestionDetail}>{item.detail}</span>
                </button>
              );
            })}
          </div>
        )}
        <div className={styles.linkEditActions}>
          {target.isExistingLink ? (
            <button
              type="button"
              className={clsx(styles.popoverGhostBtn, styles.linkRemoveBtn)}
              onClick={() => {
                removeLinkAt(editor, target);
                onClose(false);
              }}
            >
              {tx("Remove")}
            </button>
          ) : (
            <span />
          )}
          <div className={styles.linkEditActionGroup}>
            <button type="button" className={styles.popoverGhostBtn} onClick={() => onClose(true)}>
              {tx("Cancel")}
            </button>
            <button type="submit" className={styles.popoverPrimaryBtn} disabled={!canApply}>
              {tx("Apply")}
            </button>
          </div>
        </div>
      </form>
    </Popup>
  );
}

export function LinkPopover(props: LinkPopoverProps) {
  const { readOnly, mode, target } = props;
  if (readOnly || mode === "closed" || !target) return null;
  if (mode === "preview") {
    return <LinkPreviewPill {...props} target={target} />;
  }
  return <LinkEditCard key={`${target.from}:${target.to}:${target.href}`} {...props} target={target} />;
}
