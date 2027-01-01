/**
 * Row pieces shared by the tree's real rows and its sticky rows, so both draw a node the same way.
 */
import { isMacHost } from "@/platform/keymap";
import { Icon, isThemedIcon, useFileIconRevision } from "./icons";
import { HighlightedText } from "./HighlightedText";
import type { TreeProps, TreeRowState } from "./Tree";
import styles from "./Tree.module.css";

/**
 * The props a row reads to draw its node.
 */
export type TreeRowDisplay<T> = Pick<
  TreeProps<T>,
  "getLabel" | "renderNode" | "getIcon" | "renderIcon" | "getDetail" | "getColor"
>;

/**
 * Leading inset of a row at `depth`. Settings › Appearance › "Use smaller indents in trees" sets
 * `--tree-indent` on the root; reading it here applies the setting to every tree at once, instantly,
 * and keeps chevrons and level alignment consistent with it.
 *
 * @param depth Nesting depth of the row.
 * @param indent Fallback indent per level in px.
 * @param maxRowInset CSS length limiting the inset of deeply nested rows.
 * @param extra Extra px before the indent.
 */
export function treeRowInset(depth: number, indent: number, maxRowInset: string | undefined, extra = 0): string {
  const offset = `calc(${extra}px + ${depth} * var(--tree-indent, ${indent}px))`;
  return maxRowInset ? `min(${offset}, ${maxRowInset})` : offset;
}

/**
 * Props of {@link TreeChevron}.
 */
interface TreeChevronProps {
  /**
   * Whether the row can expand; only then the chevron shows.
   */
  expandable: boolean;
  /**
   * Whether the row is expanded.
   */
  expanded: boolean;
  /**
   * Press on the chevron.
   */
  onToggle: () => void;
}

/**
 * The row's expand / collapse toggle (`data-tree-toggle`).
 */
export function TreeChevron({ expandable, expanded, onToggle }: TreeChevronProps) {
  useFileIconRevision();
  // An icon theme may draw the two states differently (+ and −): then the icon switches.
  const turns = !isThemedIcon("chevron-right") && !isThemedIcon("chevron-down");
  return (
    <span
      className={styles.chevron}
      data-tree-toggle
      onMouseDown={(event) => {
        // Let the row handle context-menu presses, including Control-click on macOS.
        if (!expandable || event.button !== 0 || (event.ctrlKey && isMacHost())) return;
        event.stopPropagation();
        onToggle();
      }}
      onDoubleClick={(event) => event.stopPropagation()}
    >
      {expandable && (
        <Icon
          name={expanded && !turns ? "chevron-down" : "chevron-right"}
          size={16}
          className={expanded && turns ? styles.chevronOpen : undefined}
        />
      )}
    </span>
  );
}

/**
 * Props of {@link TreeRowContent}.
 */
interface TreeRowContentProps<T> {
  /**
   * The row's node.
   */
  node: T;
  /**
   * State passed to `renderNode`.
   */
  state: TreeRowState;
  /**
   * How the tree draws its nodes.
   */
  display: TreeRowDisplay<T>;
}

/**
 * Row content after the chevron: `renderNode`, or icon + highlighted label + detail.
 */
export function TreeRowContent<T>({ node, state, display }: TreeRowContentProps<T>) {
  const { getLabel, renderNode, getIcon, renderIcon, getDetail, getColor } = display;
  const icon = getIcon?.(node, state.expanded);
  const customIcon = renderIcon?.(node);
  const detail = getDetail?.(node);
  const color = getColor?.(node);
  if (renderNode) {
    return renderNode(node, state);
  }
  return (
    <>
      {customIcon !== undefined ? customIcon : icon && <Icon name={icon} size={16} className={styles.icon} />}
      <HighlightedText
        className={styles.label}
        style={color ? { color } : undefined}
        text={getLabel(node)}
        indices={state.matches}
        tone="accent"
      />
      {detail != null && detail !== false && detail !== "" && <span className={styles.detail}>{detail}</span>}
    </>
  );
}
