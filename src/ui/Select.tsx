import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent,
  type ReactNode,
} from "react";
import clsx from "clsx";
import { Icon, type IconName } from "./icons";
import { Popup } from "./Popup";
import { List, listNavigate } from "./List";
import { useGivenTx } from "@/platform/i18n";
import { SearchField } from "./Input";
import { useFormFactor } from "@/platform/formFactor";
import { HighlightedText } from "./HighlightedText";
import { fuzzyMatch } from "./match";
import { layoutAlternative } from "@/platform/keyboardLayout";
import { useWidestItems, type TextWidth } from "./useWidestItems";
import styles from "./Select.module.css";

export interface SelectOption<V extends string = string> {
  value: V;
  label: string;
  /** Give the label extra weight in the list. */
  emphasized?: boolean;
  /** User values are displayed as written. */
  verbatim?: boolean;
  icon?: IconName | (string & {});
  detail?: string;
  /** User-provided detail is displayed as written. */
  verbatimDetail?: boolean;
  /** Extra text (not shown) that the search should also match. */
  keywords?: string;
  disabled?: boolean;
  /** A switch among the options: checked by this, not by being the chosen value (see `keepOpen`). */
  checked?: boolean;
  /** A non-selectable group heading, independent of disabled options; a separator line when its label is empty. */
  section?: boolean;
  /** Tree row: indented by `depth`; `expanded` (when set) draws a disclosure chevron. */
  tree?: { depth: number; expanded?: boolean };
}

export interface SelectProps<V extends string = string> {
  id?: string;
  value: V | null;
  options: readonly SelectOption<V>[];
  onChange: (value: V) => void;
  placeholder?: string;
  disabled?: boolean;
  /** Preferred focus when rendered inside a dialog. */
  autoFocus?: boolean;
  /** `ghost` renders as plain text + chevron (title bar widgets); `chip` as a chip that opens. */
  variant?: "framed" | "ghost" | "chip";
  className?: string;
  /** Override the popup height for this select while respecting the viewport limit. */
  listClassName?: string;
  title?: string;
  "aria-label"?: string;
  "aria-description"?: string;
  /** Custom trigger content. */
  renderValue?: (option: SelectOption<V> | undefined) => ReactNode;
  /** Show a search box in the popup (useful for long option lists); typing on the closed trigger opens it with that text. */
  searchable?: boolean;
  /** Align descriptive details in a shared column rather than trailing metadata at the right. */
  alignDetails?: boolean;
  searchPlaceholder?: string;
  /** Optional choice for an exact value entered into the search field. */
  customOption?: (query: string) => SelectOption<V>;
  /** The option under the pointer or keyboard while the list is open; `null` once it closes. */
  onPreview?: (value: V | null) => void;
  /** Called when the user opens the listbox. */
  onOpen?: () => void;
  /** Choosing an option this returns `true` for keeps the popup open (e.g. expanding a tree row). */
  keepOpen?: (value: V) => boolean;
}

const TYPE_AHEAD_MS = 800;
const SEPARATOR_HEIGHT = 9;

/** Substring, else a subsequence, within the name a row shows. */
function containsOrFuzzy(haystack: string, needle: string): boolean {
  if (haystack.includes(needle)) return true;
  let i = 0;
  for (const ch of haystack) {
    if (ch === needle[i]) i++;
    if (i >= needle.length) return true;
  }
  return false;
}

export interface SelectListboxProps<V extends string = string> {
  id?: string;
  value: V | null;
  options: readonly SelectOption<V>[];
  /** Called with the chosen option; closing, if any, is the caller's. */
  onChoose: (value: V) => void;
  searchable?: boolean;
  searchPlaceholder?: string;
  /** Align details for rows with the same leading icon/check slots. */
  alignDetails?: boolean;
  customOption?: (query: string) => SelectOption<V>;
  /** Search text the list opens with. */
  initialQuery?: string;
  /** Accessible label for the search input. */
  searchLabel?: string;
  highlightMatches?: boolean;
  empty?: ReactNode;
  onPreview?: (value: V | null) => void;
  /** Optional trailing action control rendered at the end of a non-section row. */
  renderAction?: (option: SelectOption<V>) => ReactNode;
  /** Extra class for the scrolling list, e.g. to set its height. */
  listClassName?: string;
  "aria-label"?: string;
}

/** The searchable listbox of a {@link Select}, for a popup that shows it without a trigger button. */
export function SelectListbox<V extends string = string>({
  id,
  value,
  options,
  onChoose,
  searchable = false,
  alignDetails = false,
  searchPlaceholder = "Search…",
  customOption,
  initialQuery = "",
  searchLabel,
  highlightMatches,
  empty,
  onPreview,
  renderAction,
  listClassName,
  ...aria
}: SelectListboxProps<V>) {
  const touch = useFormFactor((s) => s.touch);
  const given = useGivenTx();
  const labelOf = (o: SelectOption<V>) => (o.verbatim ? o.label : given(o.label));
  const detailOf = (o: SelectOption<V>) => (o.verbatimDetail ? o.detail : given(o.detail));
  const [active, setActive] = useState<number | null>(null);
  const [query, setQuery] = useState(initialQuery);
  const generatedId = useId();
  const listId = id ?? generatedId;
  const popupInner = useRef<HTMLDivElement>(null);
  const sizer = useRef<HTMLDivElement>(null);
  const fontProbe = useRef<HTMLSpanElement>(null);
  const large = options.length > 60;
  // Rank large sets by glyph width and mount only the widest candidates for DOM measurement.
  const pickWidest = useCallback(
    (options: readonly SelectOption<V>[], textWidth: TextWidth) => {
      const ranked = options.map((option) => {
        const label = textWidth(
          option.verbatim ? option.label : given(option.label),
          option.emphasized ? 600 : undefined,
        );
        const detail = option.verbatimDetail ? option.detail : given(option.detail);
        const detailWidth = detail ? Math.min(240, textWidth(detail)) + 6 : 0;
        const indent = option.tree ? option.tree.depth * 16 + 18 : 0;
        return { option, label, total: label + detailWidth + indent + (option.icon ? 20 : 0) };
      });
      const picked = new Set(
        ranked
          .sort((a, b) => b.total - a.total)
          .slice(0, 16)
          .map(({ option }) => option),
      );
      if (alignDetails) {
        const labels = ranked
          .filter(({ option }) => !option.section && option.detail)
          .sort((a, b) => b.label - a.label);
        for (const { option } of labels.slice(0, 12)) picked.add(option);
      }
      return [...picked];
    },
    [alignDetails, given],
  );
  const widestOptions = useWidestItems(fontProbe, large ? options : null, pickWidest);
  const sizerOptions = large ? widestOptions : options;
  // The list virtualizes its rows, so measure the widest labels in the hidden sizer.
  // Keep the column stable when searching and when the UI font changes.
  useLayoutEffect(() => {
    if (!alignDetails || !sizer.current || !popupInner.current) return;
    const inner = popupInner.current;
    const labels = Array.from(sizer.current.querySelectorAll<HTMLElement>(`.${styles.sizerLabel}`));
    const measure = () => {
      const width = Math.max(0, ...labels.map((label) => Math.ceil(label.getBoundingClientRect().width)));
      inner.style.setProperty("--select-label-width", `${width}px`);
    };
    measure();
    const observer = new ResizeObserver(measure);
    labels.forEach((label) => observer.observe(label));
    return () => {
      observer.disconnect();
      inner.style.removeProperty("--select-label-width");
    };
  }, [alignDetails, sizerOptions, given]);
  const caretPlaced = useRef(false);
  const typeAhead = useRef({ text: "", at: -Infinity });
  const isSection = (o: SelectOption<V>) => !!o.section;
  const unavailable = (o: SelectOption<V>) => !!(o.section || o.disabled);
  const matching =
    searchable && query.trim()
      ? (() => {
          const typedQuery = query.trim();
          const q = typedQuery.toLowerCase();
          const tokens = q.split(/\s+/).filter(Boolean);
          const alternate = layoutAlternative(typedQuery);
          const alternateTokens = alternate ? alternate.toLowerCase().split(/\s+/).filter(Boolean) : null;
          /** 0: every token is a substring, 1: some only as a loose subsequence, null: no match. */
          const rankWith = (o: SelectOption<V>, wanted: string[]) => {
            const label = labelOf(o).toLowerCase();
            // The loose subsequence is for the name alone: over a long description or the
            // provider name it matches almost anything (#9327).
            const rest = `${detailOf(o) ?? ""} ${o.keywords ?? ""}`.toLowerCase();
            let loose = false;
            for (const tok of wanted) {
              if (label.includes(tok) || rest.includes(tok)) continue;
              if (!containsOrFuzzy(label, tok)) return null;
              loose = true;
            }
            return loose ? 1 : 0;
          };
          const rank = (o: SelectOption<V>) => {
            const direct = rankWith(o, tokens);
            if (direct !== null || !alternateTokens) return direct;
            const layout = rankWith(o, alternateTokens);
            return layout === null ? null : layout + 2;
          };
          // Keep section headers visible as long as at least one of their
          // items matches, so the provider grouping survives filtering.
          const out: SelectOption<V>[] = [];
          let section: SelectOption<V> | null = null;
          let buckets: SelectOption<V>[][] = [[], [], [], []];
          let sectionMatched = false;
          const flush = () => {
            // Within a section, typed whole-substring and loose matches come before layout ones (#10304).
            const matched = buckets.flat();
            if (section && sectionMatched) {
              out.push(section, ...matched);
            } else if (!section && matched.length) {
              out.push(...matched);
            }
            section = null;
            buckets = [[], [], [], []];
            sectionMatched = false;
          };
          for (const o of options) {
            if (o.section) {
              flush();
              section = o;
            } else {
              const r = rank(o);
              if (r === null) continue;
              buckets[r]!.push(o);
              sectionMatched = true;
            }
          }
          flush();
          return out;
        })()
      : options;
  const typed = query.trim();
  const isTyped = (o: SelectOption<V>) => !o.section && (o.value === typed || labelOf(o) === typed);
  const custom = searchable && typed && customOption && !options.some(isTyped) ? customOption(typed) : undefined;
  const filtered = custom ? [...matching, custom] : matching;

  const current = filtered.findIndex((o) => o.value === value && !unavailable(o));
  // Where exact values can be typed, Enter takes the entry typed out in full, even when others
  // that contain it come first, and an empty field keeps the current one.
  const searched = customOption && (typed ? matching.findIndex(isTyped) : current);
  const preferred = active === null ? current : active === -1 ? (searched ?? -1) : active;
  const activeIndex =
    filtered[preferred] && !unavailable(filtered[preferred]!) ? preferred : filtered.findIndex((o) => !unavailable(o));

  const previewed = filtered[activeIndex]?.value ?? null;
  const lastPreview = useRef<V | null>(null);
  const previewRef = useRef(onPreview);
  useLayoutEffect(() => {
    previewRef.current = onPreview;
  });
  useEffect(() => {
    if (previewed === lastPreview.current) return;
    lastPreview.current = previewed;
    onPreview?.(previewed);
  }, [previewed, onPreview]);
  // The list is only mounted while open: closing it ends the preview.
  useEffect(
    () => () => {
      if (lastPreview.current !== null) previewRef.current?.(null);
      lastPreview.current = null;
    },
    [],
  );

  const choose = (o: SelectOption<V> | undefined) => {
    if (!o || unavailable(o)) return;
    onChoose(o.value);
  };

  const onPopupKey = (e: KeyboardEvent) => {
    if (e.nativeEvent.isComposing) return;
    const searching = searchable && e.target instanceof HTMLInputElement;
    if (e.key === "Enter" || (e.key === " " && !searching)) {
      e.preventDefault();
      const option = filtered[activeIndex];
      // Within a name being typed, a space is its next letter: "skip g" must not flip the switch "skip" found.
      const typing = e.key === " " && e.timeStamp - typeAhead.current.at < TYPE_AHEAD_MS;
      if (!typing || option?.checked === undefined) {
        choose(option);
        return;
      }
    }
    if (searching && !["ArrowDown", "ArrowUp"].includes(e.key)) return;
    const next = listNavigate(e.key, {
      items: filtered,
      active: activeIndex,
      isSection: unavailable,
      wrap: true,
    });
    if (next !== null) {
      e.preventDefault();
      setActive(next);
      return;
    }
    if (e.key.length === 1 && !e.metaKey && !e.ctrlKey) {
      // Keys typed in quick succession extend the prefix ("me" → Menlo); a lone key cycles.
      const ahead = typeAhead.current;
      ahead.text = e.timeStamp - ahead.at < TYPE_AHEAD_MS ? ahead.text + e.key.toLowerCase() : e.key.toLowerCase();
      ahead.at = e.timeStamp;
      const repeat = ahead.text.length > 1 && [...ahead.text].every((c) => c === ahead.text[0]);
      const prefix = repeat ? ahead.text[0]! : ahead.text;
      const n = filtered.length;
      for (let s = prefix.length > 1 ? 0 : 1; s <= n; s++) {
        const i = (activeIndex + s) % n;
        const typed = [labelOf(filtered[i]!), filtered[i]!.keywords ?? ""];
        if (!unavailable(filtered[i]!) && typed.some((text) => text.toLowerCase().startsWith(prefix))) {
          setActive(i);
          break;
        }
      }
    }
  };

  return (
    <div
      ref={popupInner}
      tabIndex={-1}
      data-autofocus={searchable ? undefined : true}
      onKeyDown={onPopupKey}
      className={styles.popupInner}
    >
      {searchable && (
        <div className={styles.searchWrap}>
          <SearchField
            value={query}
            // A touch screen keeps the keyboard down until the field is tapped.
            autoFocus={!touch}
            data-autofocus
            onFocus={(e) => {
              // Keep typing after the text that opened the list instead of before it.
              if (caretPlaced.current) return;
              caretPlaced.current = true;
              const end = e.currentTarget.value.length;
              e.currentTarget.setSelectionRange(end, end);
            }}
            placeholder={given(searchPlaceholder)}
            aria-label={searchLabel}
            aria-controls={listId}
            aria-activedescendant={activeIndex >= 0 ? `${listId}-${activeIndex}` : undefined}
            onChange={(v) => {
              setQuery(v);
              setActive(-1);
            }}
            size="normal"
            variant="framed"
            className={styles.search}
          />
        </div>
      )}
      {/* Virtualised rows are absolutely positioned; this sizes the popup to the widest label. */}
      <div ref={sizer} aria-hidden className={styles.sizer}>
        {large && <span ref={fontProbe} className={styles.fontProbe} />}
        {sizerOptions.map((o) => (
          <div key={`${o.section ? "section" : "option"}:${o.value}`} className={styles.sizerRow}>
            <span className={styles.check} />
            {o.tree && <TreeIndent {...o.tree} />}
            {o.icon && <Icon name={o.icon} size={14} />}
            <span
              className={clsx(
                o.emphasized && styles.emphasized,
                alignDetails && !o.section && o.detail && styles.sizerLabel,
              )}
            >
              {labelOf(o)}
            </span>
            {o.detail && <span className={styles.sizerDetail}>{detailOf(o)}</span>}
          </div>
        ))}
      </div>
      <List
        id={listId}
        items={filtered}
        getKey={(o) => `${o.section ? "section" : "option"}:${o.value}`}
        isSection={isSection}
        sectionHeightOf={(o) => (o.label ? undefined : SEPARATOR_HEIGHT)}
        renderSection={(o) =>
          o.label ? (
            <span className={styles.disabled}>{labelOf(o)}</span>
          ) : (
            <span role="separator" className={styles.separator} />
          )
        }
        activeIndex={activeIndex}
        onActiveChange={(i) => {
          if (!unavailable(filtered[i]!)) setActive(i);
        }}
        onActivate={(o) => choose(o)}
        focusable={false}
        hoverSelects
        isChecked={(o) => o.checked}
        empty={empty}
        aria-label={given(aria["aria-label"])}
        className={clsx(styles.list, listClassName)}
        renderItem={(o) => {
          const action = !o.section && !o.disabled ? renderAction?.(o) : null;
          const label = labelOf(o);
          const detail = detailOf(o);
          const highlight = (text: string) =>
            highlightMatches && typed ? <HighlightedText text={text} indices={fuzzyMatch(text, typed)} /> : text;
          return (
            <span
              className={clsx(styles.option, o.disabled && styles.disabled)}
              aria-disabled={o.disabled || undefined}
            >
              <span className={styles.check}>
                {(o.checked ?? o.value === value) && <Icon name="check" size={12} />}
              </span>
              {o.tree && <TreeIndent {...o.tree} />}
              {o.icon && <Icon name={o.icon} size={14} />}
              <span
                className={clsx(
                  styles.optionLabel,
                  detail && styles.withDetail,
                  detail && alignDetails && styles.alignedLabel,
                  o.emphasized && styles.emphasized,
                )}
                title={label}
              >
                {highlight(label)}
              </span>
              {detail && (
                <span className={clsx(styles.detail, alignDetails && styles.alignedDetail)} title={detail}>
                  {highlight(detail)}
                </span>
              )}
              {action && (
                <span
                  className={styles.rowAction}
                  onMouseDown={(e) => e.stopPropagation()}
                  onClick={(e) => e.stopPropagation()}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" || e.key === " ") e.stopPropagation();
                  }}
                >
                  {action}
                </span>
              )}
            </span>
          );
        }}
      />
    </div>
  );
}

function TreeIndent({ depth, expanded }: { depth: number; expanded?: boolean }) {
  return (
    <span className={styles.treeIndent} style={{ "--tree-depth": depth } as CSSProperties}>
      {expanded !== undefined && <Icon name={expanded ? "chevron-down" : "chevron-right"} size={12} />}
    </span>
  );
}

/** Dropdown select with a listbox popup (↑↓ Enter Esc, type-ahead). */
export function Select<V extends string = string>({
  value,
  options,
  onChange,
  placeholder = "Select…",
  disabled,
  autoFocus,
  variant = "framed",
  className,
  listClassName,
  title,
  renderValue,
  searchable = false,
  alignDetails = false,
  searchPlaceholder,
  customOption,
  onPreview,
  onOpen,
  keepOpen,
  ...aria
}: SelectProps<V>) {
  const given = useGivenTx();
  const [open, setOpen] = useState(false);
  const [initialQuery, setInitialQuery] = useState("");
  const triggerRef = useRef<HTMLButtonElement>(null);
  const current = options.find((o) => !o.section && o.value === value);
  const openPopup = (query = "") => {
    onOpen?.();
    setInitialQuery(query);
    setOpen(true);
  };
  // Selection can update the callback as the list unmounts; use the committed trigger props.
  const previewRef = useRef(onPreview);
  useLayoutEffect(() => {
    previewRef.current = onPreview;
  });
  const preview = useCallback((next: V | null) => previewRef.current?.(next), []);

  return (
    <>
      <button
        ref={triggerRef}
        id={aria.id}
        type="button"
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-label={given(aria["aria-label"])}
        data-autofocus={autoFocus ? "" : undefined}
        aria-description={aria["aria-description"]}
        title={title}
        disabled={disabled}
        className={clsx(styles.trigger, styles[variant], className)}
        onClick={() => (open ? setOpen(false) : openPopup())}
        onKeyDown={(e) => {
          if (open) return;
          if (e.key === "ArrowDown" || e.key === "ArrowUp") {
            e.preventDefault();
            openPopup();
          } else if (
            searchable &&
            e.key.length === 1 &&
            e.key !== " " &&
            !e.ctrlKey &&
            !e.metaKey &&
            !e.altKey &&
            !e.nativeEvent.isComposing
          ) {
            // Type to search: the key starts the query instead of being lost on the button.
            e.preventDefault();
            openPopup(e.key);
          }
        }}
      >
        {renderValue ? (
          <span className={styles.value}>{renderValue(current)}</span>
        ) : (
          <>
            {current?.icon && <Icon name={current.icon} size={14} />}
            <span className={clsx(styles.value, !current && styles.placeholder)}>
              {current?.verbatim ? current.label : given(current?.label ?? placeholder)}
            </span>
          </>
        )}
        <Icon name="chevron-down" size={14} className={styles.chevron} />
      </button>
      <Popup
        open={open}
        onClose={() => setOpen(false)}
        anchor={triggerRef}
        matchWidth
        role="presentation"
        className={styles.popup}
      >
        <SelectListbox
          listClassName={listClassName}
          value={value}
          options={options}
          searchable={searchable}
          alignDetails={alignDetails}
          searchPlaceholder={searchPlaceholder}
          customOption={customOption}
          initialQuery={initialQuery}
          onPreview={preview}
          aria-label={aria["aria-label"]}
          onChoose={(v) => {
            onChange(v);
            if (!keepOpen?.(v)) setOpen(false);
          }}
        />
      </Popup>
    </>
  );
}
