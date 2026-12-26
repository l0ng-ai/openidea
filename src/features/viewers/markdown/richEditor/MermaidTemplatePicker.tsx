/**
 * Searchable, keyboard-navigable Mermaid starter template picker shared by:
 * 1. Live Preview toolbar (`Insert Diagram`)
 * 2. Empty ```` ```mermaid ```` block zero-state (`More templates…`)
 * 3. Expanded Focus Canvas (`Templates`)
 */
import { useMemo, useState, type KeyboardEvent } from "react";
import clsx from "clsx";
import { tx } from "@/platform/i18n";
import { Icon } from "@/ui";
import { MERMAID_TEMPLATE_GROUPS, filterMermaidTemplates, type MermaidTemplate } from "../mermaidTemplates";
import styles from "./MermaidTemplatePicker.module.css";

export interface MermaidTemplatePickerProps {
  ariaLabel?: string;
  onSelect: (template: MermaidTemplate) => void;
  onClose: () => void;
}

export function MermaidTemplatePicker({ ariaLabel, onSelect, onClose }: MermaidTemplatePickerProps) {
  const [query, setQuery] = useState("");
  const [activeIndex, setActiveIndex] = useState(0);

  const filtered = useMemo(() => filterMermaidTemplates(query), [query]);
  const clampedIndex = filtered.length > 0 ? Math.min(activeIndex, filtered.length - 1) : 0;

  const grouped = useMemo(
    () =>
      MERMAID_TEMPLATE_GROUPS.map((group) => ({
        group,
        items: filtered.filter((tpl) => tpl.group === group.id),
      })).filter((entry) => entry.items.length > 0),
    [filtered],
  );

  const handleKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      onClose();
      return;
    }
    if (filtered.length === 0) return;
    if (e.key === "ArrowDown") {
      e.preventDefault();
      setActiveIndex((idx) => (idx + 1) % filtered.length);
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setActiveIndex((idx) => (idx - 1 + filtered.length) % filtered.length);
    } else if (e.key === "Enter") {
      e.preventDefault();
      const chosen = filtered[clampedIndex];
      if (chosen) onSelect(chosen);
    }
  };

  return (
    <div
      className={styles.picker}
      role="dialog"
      aria-label={ariaLabel ?? tx("Insert Diagram")}
      data-mermaid-template-picker=""
    >
      <div className={styles.searchRow}>
        <Icon name="search" size={13} className={styles.searchIcon} />
        <input
          type="text"
          className={styles.searchInput}
          aria-label={tx("Filter diagram templates")}
          placeholder={tx("Search diagrams…")}
          value={query}
          autoFocus
          onChange={(e) => {
            setQuery(e.target.value);
            setActiveIndex(0);
          }}
          onKeyDown={handleKeyDown}
        />
      </div>

      <div className={styles.list} role="listbox" aria-label={tx("Diagram templates")}>
        {grouped.length === 0 ? (
          <div className={styles.empty}>{tx("No matching diagram templates")}</div>
        ) : (
          grouped.map(({ group, items }) => (
            <div key={group.id}>
              <div className={styles.groupHeader}>{tx(group.title)}</div>
              {items.map((tpl) => {
                const flatIndex = filtered.indexOf(tpl);
                const isActive = flatIndex === clampedIndex;
                return (
                  <button
                    key={tpl.id}
                    type="button"
                    role="option"
                    aria-selected={isActive}
                    data-mermaid-template-id={tpl.id}
                    className={clsx(styles.option, isActive && styles.optionActive)}
                    onMouseEnter={() => setActiveIndex(flatIndex)}
                    onClick={() => onSelect(tpl)}
                  >
                    <span className={styles.optionMeta}>
                      <span className={styles.optionTitle}>{tx(tpl.title)}</span>
                      <span className={styles.optionDetail}>{tx(tpl.detail)}</span>
                    </span>
                    <span className={clsx(styles.optionBadge, tpl.badge === "Visual" && styles.optionBadgeVisual)}>
                      {tx(tpl.badge)}
                    </span>
                  </button>
                );
              })}
            </div>
          ))
        )}
      </div>
    </div>
  );
}
