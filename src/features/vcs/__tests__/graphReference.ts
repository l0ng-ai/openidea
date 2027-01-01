/**
 * The dense-array lane layout `computeGraph` used before its lanes were kept sparsely, kept
 * verbatim as the oracle for the differential tests: it scans every slot number per row.
 */
import { emptyGraphState, graphLayout } from "../graph";
import type { GraphCommit, GraphRow, GraphSegment, GraphState, EdgeKind } from "../graph";

/** Java's `String.hashCode`, the branch colour id. */
function javaHash(text: string): number {
  let hash = 0;
  for (let i = 0; i < text.length; i++) hash = (Math.imul(31, hash) + text.charCodeAt(i)) | 0;
  return hash;
}

interface Lane {
  id: string;
  source?: string;
  kind?: EdgeKind;
  color: number;
  dashed?: true;
}

const firstFree = (lanes: Array<Lane | null>) => {
  const i = lanes.indexOf(null);
  return i < 0 ? lanes.length : i;
};

const seg = (from: number, to: number, color: number, dashed?: boolean): GraphSegment =>
  dashed ? { from, to, color, dashed: true } : { from, to, color };

const laneOf = (id: string, color: number, dashed: boolean): Lane =>
  dashed ? { id, color, dashed: true } : { id, color };

/**
 * Lays out `commits` (continuing from `state`, so pages can be appended).
 * Each lane keeps its position while it lives; freed slots are reused.
 */
export function referenceComputeGraph(
  commits: ReadonlyArray<GraphCommit>,
  state: GraphState = emptyGraphState(),
): { rows: GraphRow[]; state: GraphState } {
  const lanes = [...state.lanes];
  const track = commits.some((c) => c.refs !== undefined);
  const positions = new Map(commits.map((c, i) => [c.id, i]));
  const layout = graphLayout(commits);
  const refAware = commits.some((c) => c.refs?.length || c.containingBranches?.length);
  // The colour a commit shows: the branch order decides between the branches that contain it, and
  // one that outranks the branch whose walk claimed the commit wins.
  const refRank = (c: GraphCommit, ref: string) => {
    const remote = !!c.remoteNames?.some((name) => {
      const prefix = name.slice(0, name.indexOf("/") < 0 ? name.length : name.indexOf("/"));
      return ref === name || ref === prefix || ref.startsWith(`${prefix}/`);
    });
    return ref.startsWith("tag: ")
      ? 4
      : ref === "HEAD"
        ? 5
        : remote
          ? ref === "origin/main" || ref === "origin/master"
            ? 0
            : 1
          : ref === "main" || ref === "master"
            ? 2
            : 3;
  };
  const outranks = (c: GraphCommit, a: string, b: string) => {
    const rank = refRank(c, a) - refRank(c, b);
    return rank < 0 || (rank === 0 && a < b);
  };
  const stableColor = (id: string, fallback: number) => {
    if (!refAware) return fallback;
    const index = positions.get(id);
    if (index == null) return fallback;
    const head = layout.headOf(index);
    const headFragmentIndex = layout.layout[head]!;
    const fragmentIndex = layout.layout[index]!;
    const ref = layout.headRefs[head];
    const containing = commits[index]!.containingBranches ?? [];
    let best: string | undefined;
    for (const name of containing) if (best === undefined || outranks(commits[index]!, name, best)) best = name;
    if (best !== undefined && (ref === undefined || outranks(commits[index]!, best, ref))) return javaHash(best);
    if (headFragmentIndex !== fragmentIndex) return fragmentIndex;
    return ref ? javaHash(ref) : 0;
  };
  /** An edge takes the colour of the endpoint with the larger layout index. */
  const edgeColor = (child: string, parent: string, fallback: number) => {
    const a = positions.get(child);
    const b = positions.get(parent);
    if (!refAware || a == null || b == null) return fallback;
    return layout.layout[a]! >= layout.layout[b]! ? stableColor(child, fallback) : stableColor(parent, fallback);
  };
  const describe = (s: GraphSegment, lane: Lane) =>
    track ? { ...s, edge: `${lane.source ?? ""}\0${lane.id}`, source: lane.source, kind: lane.kind } : s;

  let nextColor = state.nextColor;
  const rows: GraphRow[] = [];

  for (const c of commits) {
    const matching: number[] = [];
    lanes.forEach((l, i) => {
      if (l?.id === c.id) matching.push(i);
    });
    let lane: number;
    let color: number;
    if (matching.length) {
      lane = matching[0]!;
      color = lanes[lane]!.color;
    } else {
      const preferred = refAware ? Math.max(0, layout.layout[positions.get(c.id)!]! - 1) : firstFree(lanes);
      lane = !lanes[preferred] ? preferred : firstFree(lanes);
      color = stableColor(c.id, nextColor++);
    }
    if (refAware) color = stableColor(c.id, color);
    const widthBefore = lanes.length;

    const up: GraphSegment[] = [];
    const upTargets: string[] = [];
    lanes.forEach((l, i) => {
      if (!l) return;
      up.push(describe(seg(i, l.id === c.id ? lane : i, l.color, l.dashed), l));
      upTargets.push(l.id);
    });
    for (const m of matching) lanes[m] = null;
    if (lane >= lanes.length) lanes.length = lane + 1;
    lanes[lane] = null;

    const down: GraphSegment[] = [];
    const downTargets: string[] = [];
    lanes.forEach((l, i) => {
      if (l) {
        down.push(describe(seg(i, i, l.color, l.dashed), l));
        downTargets.push(l.id);
      }
    });

    c.parents.forEach((p, k) => {
      const dashed = !!c.dashed?.[k];
      const kind = c.edgeTypes?.[k] ?? (dashed ? "filtered" : "normal");
      const info = {
        id: p,
        source: c.id,
        kind: !positions.has(p) && kind !== "shallow" ? ("unloaded" as const) : kind,
      };
      if (track && kind === "shallow") {
        down.push({
          ...describe(seg(lane, lane, color, dashed), { ...info, color }),
          kind: kind === "shallow" ? "shallow" : "unloaded",
          arrow: "down",
          targetRow: -1,
        });
        downTargets.push(p);
        return;
      }
      // The first parent continues this lane even if another lane also leads to it
      // (both lines then converge at the parent's node, like `git log --graph`).
      if (k === 0) {
        const col = edgeColor(c.id, p, color);
        lanes[lane] = { ...laneOf(p, col, dashed), ...info };
        down.push(describe(seg(lane, lane, col, dashed), { ...info, color: col }));
        downTargets.push(p);
        return;
      }
      const existing = lanes.findIndex((l) => l?.id === p);
      if (existing >= 0) {
        const col = edgeColor(c.id, p, lanes[existing]!.color);
        down.push(describe(seg(lane, existing, col, dashed), { ...info, color: col }));
        downTargets.push(p);
        return;
      }
      const slot = firstFree(lanes);
      const col = edgeColor(c.id, p, stableColor(p, nextColor++));
      lanes[slot] = { ...laneOf(p, col, dashed), ...info };
      down.push(describe(seg(lane, slot, col, dashed), { ...info, color: col }));
      downTargets.push(p);
    });

    while (lanes.length && lanes[lanes.length - 1] === null) lanes.pop();
    const widthAfter = down.reduce((width, segment) => Math.max(width, segment.to + 1), 0);
    rows.push({
      ...(track ? { id: c.id } : {}),
      lane,
      color,
      up,
      down,
      upTargets,
      downTargets,
      width: Math.max(widthBefore, widthAfter, lane + 1),
    });
  }
  if (track && rows.length) {
    const last = rows.at(-1)!;
    last.down = last.down.map((s) => (s.kind === "unloaded" ? { ...s, arrow: "down", targetRow: -1 } : s));
  }
  return { rows, state: { lanes, nextColor } };
}

const LONG_EDGE = 30;
const LONG_EDGE_STUB = 2;

const onLane = (i: number) => (s: GraphSegment) => s.from === i && s.to === i;

function passingLanes(row: GraphRow): Set<number> {
  const out = new Set<number>();
  for (const s of row.up)
    if (s.from === s.to && s.from !== row.lane && row.down.some((d) => d.from === s.from && d.to === s.from))
      out.add(s.from);
  return out;
}

/**
 * `hideLongEdges` as it was before it copied each row once, kept verbatim as the oracle for
 * the differential tests: it copies every row of a hidden run once per hidden lane.
 */
export function referenceHideLongEdges(rows: readonly GraphRow[], minLength = LONG_EDGE): GraphRow[] {
  const out = rows.slice();
  const edit = (r: number, fn: (row: GraphRow) => GraphRow) => {
    out[r] = fn(out[r]!);
  };
  const hide = (i: number, start: number, end: number) => {
    const lane = onLane(i);
    const from = start + LONG_EDGE_STUB;
    const to = end - 1 - LONG_EDGE_STUB;
    for (let k = from; k <= to; k++) {
      edit(k, (row) => ({
        ...row,
        up: row.up.filter((s) => !lane(s)),
        down: row.down.filter((s) => !lane(s)),
        upTargets: row.upTargets?.filter((_, i) => !lane(row.up[i]!)),
        downTargets: row.downTargets?.filter((_, i) => !lane(row.down[i]!)),
      }));
    }
    edit(from - 1, (row) => ({
      ...row,
      down: row.down.map((s) => (lane(s) ? { ...s, arrow: "down", targetRow: end } : s)),
    }));
    edit(to + 1, (row) => ({
      ...row,
      up: row.up.map((s) => (lane(s) ? { ...s, arrow: "up", targetRow: start - 1 } : s)),
    }));
  };
  // One pass over the rows, following every lane's current run at once.
  const runs = new Map<number, number>();
  for (let r = 0; r <= rows.length; r++) {
    const through = r < rows.length ? passingLanes(rows[r]!) : new Set<number>();
    for (const [lane, start] of runs) {
      if (through.has(lane)) continue;
      if (r - start >= minLength) hide(lane, start, r);
      runs.delete(lane);
    }
    for (const lane of through) if (!runs.has(lane)) runs.set(lane, r);
  }
  return out;
}
