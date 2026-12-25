import clsx from "clsx";
import {
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
} from "react";
import { HighlightedText, Icon, pointerRests, Popup, SearchField, T, wordMatch } from "@/ui";
import { tx } from "@/platform/i18n";
import { isImeKey } from "@/platform/ime";
import { hasPrimaryModifier, isMacHost } from "@/platform/keymap";
import styles from "./GitLog.module.css";
import { RepoColor } from "./RepoColor";
import { repoName } from "./store";

type ScrollEntry =
  | { kind: "header"; key: string; label: string }
  | { kind: "action"; key: string; label: string; run: () => void }
  | {
      kind: "repo";
      key: string;
      repo: string;
      name: string;
      checked: boolean;
      hint: string;
      matches: number[] | null;
    }
  | { kind: "recent"; key: string; paths: readonly string[]; label: string; checked: boolean };

type FooterEntry = {
  kind: "footer";
  key: "all" | "none";
  label: string;
  keepOpen?: boolean;
  run: () => void;
};

type SelectableEntry = Exclude<ScrollEntry, { kind: "header" }> | FooterEntry;

const MAX_SCROLL_HEIGHT = 320;
const MIN_SCROLL_HEIGHT = 96;
/** Popup's gap to its anchor and its margin to the window edge. */
const POPUP_MARGINS = 4 + 6;

export interface PathsFilterPopupProps {
  anchor: HTMLElement;
  repositories: readonly string[];
  selectedRepositories: readonly string[];
  paths: readonly string[];
  recentSets: readonly (readonly string[])[];
  pathLabel: (path: string) => string;
  hasFilter: boolean;
  cleared: boolean;
  onToggleRepository: (repo: string) => void;
  onOnlyRepository: (repo: string) => void;
  onSelectRecent: (paths: string[]) => void;
  onSelectPathsText: () => void;
  onSelectPathsTree: () => void;
  onSelectAll: () => void;
  onSelectNone: () => void;
  onClose: () => void;
}

export function PathsFilterPopup({
  anchor,
  repositories,
  selectedRepositories,
  paths,
  recentSets,
  pathLabel,
  hasFilter,
  cleared,
  onToggleRepository,
  onOnlyRepository,
  onSelectRecent,
  onSelectPathsText,
  onSelectPathsTree,
  onSelectAll,
  onSelectNone,
  onClose,
}: PathsFilterPopupProps) {
  const menuId = useId();
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(-1);
  const searchRef = useRef<HTMLInputElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const itemRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const [maxScrollHeight, setMaxScrollHeight] = useState(MAX_SCROLL_HEIGHT);

  const q = query.trim();
  const modifier = isMacHost() ? "⌘" : "Ctrl";

  const sortedRepositories = [...repositories].sort((a, b) => repoName(a).localeCompare(repoName(b)));

  const repoRows: Extract<ScrollEntry, { kind: "repo" }>[] = [];
  for (const repo of sortedRepositories) {
    const name = repoName(repo);
    const matches = q ? wordMatch(name, q) : null;
    if (q && !matches) continue;
    repoRows.push({
      kind: "repo",
      key: `repo:${repo}`,
      repo,
      name,
      checked: !cleared && !paths.length && selectedRepositories.includes(repo),
      hint: tx`${modifier}+Click to only see "${name}"`,
      matches,
    });
  }

  const scrollEntries: ScrollEntry[] = [];
  if (q) {
    scrollEntries.push(...repoRows);
  } else {
    scrollEntries.push(
      { kind: "action", key: "select", label: tx("Select…"), run: onSelectPathsText },
      { kind: "action", key: "tree", label: tx("Select in Tree…"), run: onSelectPathsTree },
    );
    const recentRows: ScrollEntry[] = recentSets.length
      ? [
          { kind: "header", key: "h:recent", label: tx("Recent") },
          ...recentSets.map((recent, i) => ({
            kind: "recent" as const,
            key: `recent:${i}`,
            paths: recent,
            label: recent.map(pathLabel).join(", "),
            checked: recent.length === paths.length && recent.every((path) => paths.includes(path)),
          })),
        ]
      : [];
    const repoSection: ScrollEntry[] = [{ kind: "header", key: "h:repos", label: tx("Repositories") }, ...repoRows];
    if (sortedRepositories.length > 15) scrollEntries.push(...recentRows, ...repoSection);
    else scrollEntries.push(...repoSection, ...recentRows);
  }

  const footerEntries: FooterEntry[] = [];
  if (hasFilter) footerEntries.push({ kind: "footer", key: "all", label: tx("All"), run: onSelectAll });
  if (!cleared)
    footerEntries.push({ kind: "footer", key: "none", label: tx("Select None"), keepOpen: true, run: onSelectNone });

  const selectable: SelectableEntry[] = [];
  const indexByKey = new Map<string, number>();
  for (const entry of scrollEntries) {
    if (entry.kind === "header") continue;
    indexByKey.set(entry.key, selectable.length);
    selectable.push(entry);
  }
  for (const entry of footerEntries) {
    indexByKey.set(entry.key, selectable.length);
    selectable.push(entry);
  }

  const activeIndex = active >= selectable.length ? selectable.length - 1 : active;

  useLayoutEffect(() => {
    const updateHeight = () => {
      const scroll = scrollRef.current;
      const popup = scroll?.closest<HTMLElement>("[data-popup]");
      if (!scroll || !popup) return;
      const rect = anchor.getBoundingClientRect();
      const room = Math.max(window.innerHeight - rect.bottom, rect.top) - POPUP_MARGINS;
      const chrome = Math.max(0, popup.offsetHeight - scroll.offsetHeight);
      setMaxScrollHeight(Math.max(MIN_SCROLL_HEIGHT, Math.min(MAX_SCROLL_HEIGHT, Math.floor(room - chrome))));
    };
    updateHeight();
    window.addEventListener("resize", updateHeight);
    return () => window.removeEventListener("resize", updateHeight);
  }, [anchor, hasFilter, cleared, selectable.length]);

  const scrollIntoView = (idx: number) => {
    const el = itemRefs.current[idx];
    if (el && scrollRef.current?.contains(el)) el.scrollIntoView({ block: "nearest", inline: "nearest" });
  };

  const move = (delta: number, focusItem: boolean, from = activeIndex) => {
    const n = selectable.length;
    if (!n) return;
    const next = from < 0 ? (delta > 0 ? 0 : n - 1) : (from + delta + n) % n;
    setActive(next);
    if (focusItem) itemRefs.current[next]?.focus({ preventScroll: true });
    scrollIntoView(next);
  };

  const activate = (
    idx: number,
    modifiers?: Pick<ReactKeyboardEvent | ReactMouseEvent, "metaKey" | "ctrlKey">,
    keepSearchFocus = false,
  ) => {
    const entry = selectable[idx];
    if (!entry) return;
    if (entry.kind === "repo") {
      if (modifiers && hasPrimaryModifier(modifiers)) onOnlyRepository(entry.repo);
      else onToggleRepository(entry.repo);
      if (keepSearchFocus) searchRef.current?.focus({ preventScroll: true });
      return;
    }
    if (entry.kind === "recent") {
      onClose();
      onSelectRecent([...entry.paths]);
      return;
    }
    if (entry.kind === "action") {
      onClose();
      entry.run();
      return;
    }
    if (!entry.keepOpen) onClose();
    entry.run();
    if (entry.keepOpen) {
      setActive(q ? (selectable.length ? 0 : -1) : -1);
      searchRef.current?.focus({ preventScroll: true });
    }
  };

  const onSearchKeyDown = (e: ReactKeyboardEvent<HTMLInputElement>) => {
    if (isImeKey(e.nativeEvent)) return;
    if (e.key === "ArrowDown") {
      e.preventDefault();
      move(1, false);
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      move(-1, false);
    } else if (e.key === "Enter" && activeIndex >= 0) {
      e.preventDefault();
      e.stopPropagation();
      activate(activeIndex, e, true);
    }
  };

  const onMenuKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (isImeKey(e.nativeEvent)) return;
    switch (e.key) {
      case "ArrowDown":
        move(1, true);
        break;
      case "ArrowUp":
        move(-1, true, activeIndex < 0 ? 0 : activeIndex);
        break;
      case "Home":
        if (selectable.length) {
          setActive(0);
          itemRefs.current[0]?.focus({ preventScroll: true });
          scrollIntoView(0);
        }
        break;
      case "End":
        if (selectable.length) {
          const last = selectable.length - 1;
          setActive(last);
          itemRefs.current[last]?.focus({ preventScroll: true });
          scrollIntoView(last);
        }
        break;
      case "Enter":
      case " ":
        if (activeIndex >= 0) activate(activeIndex, e);
        break;
      case "Backspace":
        if (!query) return;
        setQuery((prev) => prev.slice(0, -1));
        setActive(0);
        searchRef.current?.focus({ preventScroll: true });
        break;
      default:
        if (e.key.length === 1 && !e.metaKey && !e.ctrlKey && !e.altKey) {
          e.preventDefault();
          e.stopPropagation();
          setQuery((prev) => prev + e.key);
          setActive(0);
          searchRef.current?.focus({ preventScroll: true });
          return;
        }
        return;
    }
    e.preventDefault();
    e.stopPropagation();
  };

  const renderSelectable = (entry: SelectableEntry) => {
    const idx = indexByKey.get(entry.key)!;
    const isActive = idx === activeIndex;
    const isCheckbox = entry.kind === "repo" || entry.kind === "recent";
    const checked = isCheckbox ? entry.checked : undefined;
    const title = entry.kind === "repo" ? entry.hint : entry.label;
    return (
      <button
        key={entry.key}
        id={`${menuId}-item-${idx}`}
        ref={(el) => {
          itemRefs.current[idx] = el;
        }}
        type="button"
        role={isCheckbox ? "menuitemcheckbox" : "menuitem"}
        aria-checked={checked}
        tabIndex={isActive || (activeIndex < 0 && idx === 0) ? 0 : -1}
        className={clsx(styles.pathsFilterItem, isActive && styles.pathsFilterItemActive)}
        title={title}
        onPointerEnter={(e) => !pointerRests(e) && setActive(idx)}
        onMouseEnter={(e) => !pointerRests(e) && setActive(idx)}
        onMouseMove={(e) => !pointerRests(e) && setActive(idx)}
        onClick={(e) => {
          setActive(idx);
          activate(idx, e);
        }}
      >
        <span className={styles.pathsFilterCheck} aria-hidden="true">
          {checked ? <Icon name="check" size={13} /> : null}
        </span>
        {entry.kind === "repo" && <RepoColor root={entry.repo} className={styles.pathsRepoColor} />}
        <span className={styles.pathsFilterLabel}>
          {entry.kind === "repo" ? (
            <HighlightedText text={entry.name} indices={entry.matches} tone="accent" />
          ) : (
            entry.label
          )}
        </span>
      </button>
    );
  };

  return (
    <Popup
      open
      anchor={anchor}
      placement="bottom-start"
      onClose={onClose}
      role="presentation"
      className={styles.pathsFilterPopup}
    >
      <div className={styles.branchFilterSearch}>
        <SearchField
          ref={searchRef}
          data-autofocus
          variant="bare"
          value={query}
          onChange={(value) => {
            setQuery(value);
            setActive(value.trim() ? 0 : -1);
          }}
          onKeyDown={onSearchKeyDown}
          placeholder="Search repositories"
          aria-label="Search repositories"
          aria-controls={menuId}
          aria-owns={menuId}
          aria-activedescendant={activeIndex >= 0 ? `${menuId}-item-${activeIndex}` : undefined}
        />
      </div>
      <div
        id={menuId}
        role="menu"
        aria-label={tx("Filter by Paths")}
        className={styles.pathsFilterMenu}
        onKeyDown={onMenuKeyDown}
        onContextMenu={(e) => e.preventDefault()}
      >
        <div ref={scrollRef} className={styles.pathsFilterScroll} style={{ maxHeight: maxScrollHeight }}>
          {scrollEntries.length ? (
            scrollEntries.map((entry) =>
              entry.kind === "header" ? (
                <div key={entry.key} role="presentation" className={styles.pathsFilterHeader}>
                  {entry.label}
                </div>
              ) : (
                renderSelectable(entry)
              ),
            )
          ) : (
            <div className={styles.pathsFilterEmpty}>
              <T>No matching repositories</T>
            </div>
          )}
        </div>
        {footerEntries.length > 0 && (
          <div className={styles.pathsFilterFooter}>{footerEntries.map(renderSelectable)}</div>
        )}
      </div>
    </Popup>
  );
}
