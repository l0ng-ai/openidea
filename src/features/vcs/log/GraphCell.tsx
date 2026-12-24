import { tx } from "@/platform/i18n";
import { useRowHeight } from "@/ui/density";
import { Fragment } from "react";
import styles from "../GitLog.module.css";
import { laneColor, type GraphRow, type GraphSegment } from "../graph";
import { LANE, ROW } from "./shared";

export function x(lane: number) {
  return LANE / 2 + lane * LANE;
}

/** A hovered edge that joined an existing lane: the lane edge below the join, drawn as its continuation. */
export interface GraphContinuation {
  edge: string;
  fromRow: number;
  color: number;
}

/** Straight, also across lanes (IDEA's diagonal edges). */
function seg(fromX: number, fromY: number, toX: number, toY: number) {
  return `M${fromX} ${fromY}L${toX} ${toY}`;
}

export function GraphCell({
  row,
  rowIndex,
  head,
  activeColor,
  highlighted,
  highlightedNodes,
  continuation,
  onHover,
  onNavigate,
  onFragment,
  targetTitle,
  onNode,
  interactive = true,
}: {
  row: GraphRow;
  rowIndex?: number;
  head?: boolean;
  activeColor?: string | null;
  highlighted?: ReadonlySet<string>;
  highlightedNodes?: ReadonlySet<string>;
  continuation?: GraphContinuation | null;
  onHover?: (edge: string | null) => void;
  onNavigate?: (index: number, key?: string) => void;
  onFragment?: (target: string, expand: boolean, source?: string) => void;
  targetTitle?: (index: number, key?: string) => string;
  onNode?: () => void;
  interactive?: boolean;
}) {
  const height = useRowHeight(ROW);
  const cy = height / 2;
  const width = row.width * LANE;
  // A merged edge only draws the diagonal into the lane it joined; the lane from the join
  // down belongs to another edge, so follow it to keep the hovered path continuous.
  const continues = (s: GraphSegment) =>
    continuation != null &&
    rowIndex != null &&
    rowIndex >= continuation.fromRow &&
    s.edge === continuation.edge;
  // Hovered and highlighted edges are drawn last so crossings never hide them.
  const rank = (s: GraphSegment) =>
    continues(s) || (s.edge != null && activeColor === s.edge)
      ? 2
      : s.edge != null && highlighted?.has(s.edge)
        ? 1
        : 0;
  const draw = (s: GraphSegment, i: number, up: boolean) => {
    const fromX = x(s.fromX ?? s.from);
    const toX = x(s.toX ?? s.to);
    const path =
      seg(fromX, up ? 0 : cy, toX, up ? cy : height) +
      (s.arrow ? arrowHead(up ? fromX : toX, up ? 0 : height, up ? -1 : 1) : "");
    const line = (
      <path
        key={interactive ? undefined : `${up ? "u" : "d"}${i}`}
        d={path}
        stroke={continues(s) ? laneColor(continuation!.color) : laneColor(s.color)}
        strokeWidth={rank(s) > 0 ? 2.8 : 1.4}
        pointerEvents="none"
        strokeLinecap={s.dashed ? "butt" : "square"}
        strokeDasharray={s.dashed ? "2 2" : undefined}
      />
    );
    if (!interactive) return line;
    const target = (up ? row.upTargets : row.downTargets)?.[i];
    const canFragment =
      !!target &&
      !!onFragment &&
      s.kind !== "filtered" &&
      s.kind !== "shallow" &&
      (!!s.source || (!up && s.from === row.lane));
    const canNavigate = s.targetRow != null && s.kind !== "shallow" && !!onNavigate;
    const actionable = canNavigate || canFragment;
    const label =
      s.kind === "shallow"
        ? tx("Shallow history boundary")
        : s.targetRow != null
          ? (targetTitle?.(s.targetRow, target) ?? tx("Go to connected commit"))
          : s.dashed
            ? tx("Expand this fragment")
            : tx("Collapse this fragment");
    const activate = () => {
      if (canNavigate) onNavigate?.(s.targetRow!, target);
      else if (canFragment) onFragment?.(target!, !!s.dashed, s.source);
    };
    return (
      <Fragment key={`${up ? "u" : "d"}${i}`}>
        <path
          d={path}
          stroke="transparent"
          strokeWidth={10}
          style={{ pointerEvents: "stroke" }}
          role={actionable ? "button" : undefined}
          tabIndex={actionable ? -1 : undefined}
          aria-label={actionable ? label : undefined}
          onMouseEnter={() => onHover?.(s.edge ?? `${s.source ?? ""}\0${target ?? ""}`)}
          onMouseMove={() => onHover?.(s.edge ?? `${s.source ?? ""}\0${target ?? ""}`)}
          onMouseDown={(e) => e.stopPropagation()}
          onClick={(e) => {
            e.stopPropagation();
            activate();
          }}
          onKeyDown={(e) => {
            if (actionable && (e.key === "Enter" || e.key === " ")) {
              e.preventDefault();
              e.stopPropagation();
              activate();
            }
          }}
        >
          <title>{label}</title>
        </path>
        {line}
      </Fragment>
    );
  };
  return (
    <svg
      className={styles.graph}
      width={width}
      height={height}
      aria-label={tx("Commit graph")}
      onMouseLeave={() => onHover?.(null)}
    >
      {[
        ...row.up.map((s, i) => ({ s, i, up: true, order: i })),
        ...row.down.map((s, i) => ({ s, i, up: false, order: row.up.length + i })),
      ]
        .sort((a, b) => rank(a.s) - rank(b.s) || a.order - b.order)
        .map(({ s, i, up }) => draw(s, i, up))}
      <g
        role={onNode ? "button" : undefined}
        tabIndex={onNode ? -1 : undefined}
        aria-label={onNode ? tx("Collapse or expand this branch") : undefined}
        onMouseDown={(e) => e.stopPropagation()}
        onMouseEnter={() => row.id && onHover?.(`node:${row.id}`)}
        onMouseMove={() => row.id && onHover?.(`node:${row.id}`)}
        onClick={(e) => {
          e.stopPropagation();
          onNode?.();
        }}
        onKeyDown={(e) => {
          if (onNode && (e.key === "Enter" || e.key === " ")) {
            e.preventDefault();
            e.stopPropagation();
            onNode();
          }
        }}
      >
        <circle cx={x(row.lane)} cy={cy} r={8} fill="transparent" />
        <circle
          cx={x(row.lane)}
          cy={cy}
          r={row.id && highlightedNodes?.has(row.id) ? 6 : head ? 5 : 3.8}
          fill={head ? "var(--log-row-bg, var(--bg-app))" : laneColor(row.color)}
          stroke={laneColor(row.color)}
          strokeWidth={head ? 1.5 : 0}
          pointerEvents="none"
        />
        {head && <circle cx={x(row.lane)} cy={cy} r={2.5} fill={laneColor(row.color)} pointerEvents="none" />}
      </g>
    </svg>
  );
}

/** Arrow head at (`px`, `py`) pointing up (`dir` -1) or down (1): a long edge continues. */
function arrowHead(px: number, py: number, dir: 1 | -1) {
  const back = py - dir * 4;
  return `M${px - 3} ${back}L${px} ${py}L${px + 3} ${back}`;
}
