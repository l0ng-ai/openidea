/**
 * Commit graph lanes for the Git log (computed client-side from parents, for
 * commits in topological order, children before parents), plus the graph
 * transformations of the log's Graph / View options.
 */

export type EdgeKind = "normal" | "filtered" | "collapsed" | "shallow" | "unloaded";

export interface GraphSegment {
  edge?: string;
  kind?: EdgeKind;
  source?: string;
  /** Lane at the segment's start (top edge for `up`, node level for `down`). */
  from: number;
  /** Lane at the segment's end (node level for `up`, bottom edge for `down`). */
  to: number;
  color: number;
  /** Stands for collapsed commits (Collapse Linear Branches). */
  dashed?: true;
  /** A long edge continues out of sight in this direction (Show Long Edges off). */
  arrow?: "up" | "down";
  /** Destination row of a long-edge arrow in the displayed graph. */
  targetRow?: number;
  /** Drawn lane positions when they differ from `from` / `to` (see {@link straightenLaneChanges}). */
  fromX?: number;
  toX?: number;
}

export interface GraphRow {
  id?: string;
  /** Lane of the commit's node. */
  lane: number;
  color: number;
  /** Top half of the row: lines entering from the previous row. */
  up: GraphSegment[];
  /** Bottom half: lines leaving towards the next row. */
  down: GraphSegment[];
  /** Number of lane slots this row spans. */
  width: number;
  /** Graph ids corresponding to each half-edge, for fragment actions. */
  upTargets?: string[];
  downTargets?: string[];
}

interface Lane {
  id: string;
  source?: string;
  kind?: EdgeKind;
  color: number;
  dashed?: true;
}

export interface GraphState {
  lanes: Array<Lane | null>;
  nextColor: number;
}

export interface GraphCommit {
  id: string;
  parents: readonly string[];
  /** Per parent: the link skips collapsed commits. */
  dashed?: readonly boolean[];
  refs?: readonly string[];
  remoteNames?: readonly string[];
  /**
   * Branches whose own first-parent line reaches this commit, computed without the visible
   * filters (`Commit.containingBranches`). A commit two branches share takes the colour of the
   * branch that outranks the other, which is how the stretch a local branch has already pushed
   * shows as the remote branch's colour. This is narrower than the details panel's list, which
   * counts every branch that reaches the commit through any parent.
   */
  containingBranches?: readonly string[];
  edgeTypes?: readonly ("normal" | "filtered" | "collapsed" | "shallow" | "unloaded")[];
}

export const emptyGraphState = (): GraphState => ({ lanes: [], nextColor: 0 });

const seg = (from: number, to: number, color: number, dashed?: boolean): GraphSegment =>
  dashed ? { from, to, color, dashed: true } : { from, to, color };

const laneOf = (id: string, color: number, dashed: boolean): Lane =>
  dashed ? { id, color, dashed: true } : { id, color };

/** Inserts `value` into the ascending `list` (no-op if present). */
function insertSorted(list: number[], value: number) {
  let lo = 0;
  let hi = list.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (list[mid]! < value) lo = mid + 1;
    else hi = mid;
  }
  if (list[lo] !== value) list.splice(lo, 0, value);
}

function removeSorted(list: number[], value: number) {
  let lo = 0;
  let hi = list.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (list[mid]! < value) lo = mid + 1;
    else hi = mid;
  }
  if (list[lo] === value) list.splice(lo, 1);
}

/**
 * The lane slots of the layout. A lane may sit at a high slot number (the preferred lane of
 * a commit is its branch's layout number, which grows with the log), so the slots are kept
 * sparsely: a row then costs the number of live lanes, not the highest slot number.
 * A slot is a lane, `null` (vacated: the next free slot, see {@link firstFree}) or absent
 * (never used, which counts as unoccupied but is not offered as the next free slot).
 */
class LaneSlots {
  /** Slot count (the highest slot ever extended to, less trimmed vacated tail slots). */
  length: number;
  private readonly slots = new Map<number, Lane | null>();
  /** Slot numbers holding a lane, ascending. */
  private readonly live: number[] = [];
  /** Slot numbers holding `null`, ascending. */
  private readonly vacated: number[] = [];

  constructor(initial: ReadonlyArray<Lane | null | undefined>) {
    this.length = initial.length;
    initial.forEach((lane, i) => {
      if (lane === undefined) return;
      this.slots.set(i, lane);
      (lane ? this.live : this.vacated).push(i);
    });
  }

  get(i: number): Lane | null | undefined {
    return this.slots.get(i);
  }

  /** Lanes in slot order. */
  forEachLane(fn: (lane: Lane, slot: number) => void) {
    for (const i of this.live) fn(this.slots.get(i) as Lane, i);
  }

  /** Slots of the lanes leading to `id`, in slot order. */
  slotsOf(id: string): number[] {
    return this.live.filter((i) => (this.slots.get(i) as Lane).id === id);
  }

  /** The first vacated slot, else one past the last. */
  firstFree(): number {
    return this.vacated.length ? this.vacated[0]! : this.length;
  }

  vacate(i: number) {
    if (i >= this.length) this.length = i + 1;
    removeSorted(this.live, i);
    this.slots.set(i, null);
    insertSorted(this.vacated, i);
  }

  set(i: number, lane: Lane) {
    if (i >= this.length) this.length = i + 1;
    removeSorted(this.vacated, i);
    insertSorted(this.live, i);
    this.slots.set(i, lane);
  }

  /** Drops vacated slots at the end. */
  trim() {
    while (this.length && this.slots.get(this.length - 1) === null) {
      this.vacated.pop();
      this.slots.delete(this.length - 1);
      this.length--;
    }
  }

  toArray(): Array<Lane | null> {
    const out = new Array<Lane | null>(this.length);
    for (const [i, lane] of this.slots) out[i] = lane;
    return out;
  }
}

/**
 * Lays out `commits` (continuing from `state`, so pages can be appended).
 * Each lane keeps its position while it lives; freed slots are reused.
 */
export function computeGraph(
  commits: ReadonlyArray<GraphCommit>,
  state: GraphState = emptyGraphState(),
): { rows: GraphRow[]; state: GraphState } {
  const lanes = new LaneSlots(state.lanes);
  const track = commits.some((c) => c.refs !== undefined);
  const positions = new Map(commits.map((c, i) => [c.id, i]));
  const layout = graphLayout(commits);
  const refAware = commits.some((c) => c.refs?.length || c.containingBranches?.length);
  // The branch that colours a commit when several contain it: the one the branch order ranks
  // first (origin/main, other remotes, main, other locals; ties by name).
  const colourBranch = new Map<string, string | undefined>();
  const branchOf = (c: GraphCommit) => {
    if (colourBranch.has(c.id)) return colourBranch.get(c.id);
    let best: string | undefined;
    for (const name of c.containingBranches ?? []) {
      if (best === undefined) {
        best = name;
        continue;
      }
      const rank = refKindRank(c, name) - refKindRank(c, best);
      if (rank < 0 || (rank === 0 && name < best)) best = name;
    }
    colourBranch.set(c.id, best);
    return best;
  };
  /** Whether `a` outranks `b` in the branch order (lower rank, then ASCII name). */
  const outranks = (c: GraphCommit, a: string, b: string) => {
    const rank = refKindRank(c, a) - refKindRank(c, b);
    return rank < 0 || (rank === 0 && a < b);
  };
  // Node colour: `headFragmentIndex` is the layout index of the head that owns the commit and
  // `fragmentIndex` the commit's own. When the two match the commit started a walk, so it is a
  // branch head and takes the hash of its reference name; otherwise the layout index itself is
  // the colour id.
  const stableColor = (id: string, fallback: number) => {
    if (!refAware) return fallback;
    const index = positions.get(id);
    if (index == null) return fallback;
    const head = layout.headOf(index);
    const headFragmentIndex = layout.layout[head]!;
    const fragmentIndex = layout.layout[index]!;
    const ref = layout.headRefs[head];
    // Overlap: when a branch that outranks the one whose walk claimed this commit also contains
    // it, the commit shows that branch's colour. That is the stretch a local branch has already
    // pushed (the remote's colour) and the history two remotes share (the higher one's colour);
    // the commits only the walking branch holds keep their own colour.
    const containing = branchOf(commits[index]!);
    if (containing !== undefined && (ref === undefined || outranks(commits[index]!, containing, ref)))
      return javaHash(containing);
    if (headFragmentIndex !== fragmentIndex) return fragmentIndex;
    return ref ? javaHash(ref) : 0;
  };
  // An edge takes the colour of whichever endpoint has the larger layout index. That is what
  // colours the stretch two branches share with the branch that claimed it first, and the edge
  // into it with the branch that forked.
  const edgeColor = (child: string, parent: string, fallback: number) => {
    const a = positions.get(child);
    const b = positions.get(parent);
    if (!refAware || a == null || b == null) return fallback;
    return layout.layout[a]! >= layout.layout[b]! ? stableColor(child, fallback) : stableColor(parent, fallback);
  };
  const describe = (s: GraphSegment, lane: Lane) =>
    track ? { ...s, edge: `${lane.source ?? ""}\0${lane.id}`, source: lane.source, kind: lane.kind } : s;
  // A lane keeps its slot until it reaches its target, so the rows it passes can share one
  // straight segment (later passes copy a segment before editing it). Only tracked segments
  // are shared: an untracked one is cheaper to rebuild than to look up. A lane's last row
  // (`ends`) reuses its segment but doesn't cache it, so a lane spanning one row costs nothing.
  const straight = new Map<Lane, GraphSegment>();
  const straightOf = (l: Lane, i: number, ends = false) => {
    let s = straight.get(l);
    if (!s) {
      s = describe(seg(i, i, l.color, l.dashed), l);
      if (!ends) straight.set(l, s);
    }
    return s;
  };

  let nextColor = state.nextColor;
  const rows: GraphRow[] = [];

  for (const c of commits) {
    const matching = lanes.slotsOf(c.id);
    let lane: number;
    let color: number;
    if (matching.length) {
      lane = matching[0]!;
      color = lanes.get(lane)!.color;
    } else {
      const preferred = refAware ? Math.max(0, layout.layout[positions.get(c.id)!]! - 1) : lanes.firstFree();
      lane = !lanes.get(preferred) ? preferred : lanes.firstFree();
      color = stableColor(c.id, nextColor++);
    }
    // Every row asks for its colour, not just the row that opened the lane: a stretch two
    // branches share changes colour where the branch that owns it changes.
    if (refAware) color = stableColor(c.id, color);
    const widthBefore = lanes.length;

    const up: GraphSegment[] = [];
    const upTargets: string[] = [];
    lanes.forEachLane((l, i) => {
      up.push(
        track && (l.id !== c.id || lane === i)
          ? straightOf(l, i, l.id === c.id)
          : describe(seg(i, l.id === c.id ? lane : i, l.color, l.dashed), l),
      );
      upTargets.push(l.id);
    });
    for (const m of matching) lanes.vacate(m);
    lanes.vacate(lane);

    const down: GraphSegment[] = [];
    const downTargets: string[] = [];
    lanes.forEachLane((l, i) => {
      down.push(track ? straightOf(l, i) : seg(i, i, l.color, l.dashed));
      downTargets.push(l.id);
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
        lanes.set(lane, { ...laneOf(p, col, dashed), ...info });
        down.push(describe(seg(lane, lane, col, dashed), { ...info, color: col }));
        downTargets.push(p);
        return;
      }
      const existing = lanes.slotsOf(p)[0] ?? -1;
      if (existing >= 0) {
        const col = edgeColor(c.id, p, lanes.get(existing)!.color);
        down.push(describe(seg(lane, existing, col, dashed), { ...info, color: col }));
        downTargets.push(p);
        return;
      }
      const slot = lanes.firstFree();
      const col = edgeColor(c.id, p, stableColor(p, nextColor++));
      lanes.set(slot, { ...laneOf(p, col, dashed), ...info });
      down.push(describe(seg(lane, slot, col, dashed), { ...info, color: col }));
      downTargets.push(p);
    });

    lanes.trim();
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
  return { rows, state: { lanes: lanes.toArray(), nextColor } };
}

/**
 * Collapse Linear Branches: hides the commits of linear chains (one parent, one child,
 * no references) so that only branch points, merges, tips and referenced commits stay,
 * linked by dashed edges. Commits in `keep` (HEAD) stay visible.
 */
export function collapseLinear<
  C extends {
    id: string;
    parents: readonly string[];
    refs: readonly string[];
    dashed?: readonly boolean[];
    edgeTypes?: readonly EdgeKind[];
  },
>(
  commits: readonly C[],
  keep: ReadonlySet<string>,
  only?: ReadonlySet<string>,
): { commits: C[]; graph: GraphCommit[] } {
  const byId = new Map(commits.map((c) => [c.id, c]));
  const children = new Map<string, number>();
  for (const c of commits) for (const p of c.parents) children.set(p, (children.get(p) ?? 0) + 1);
  const hidden = (c: C | undefined): boolean =>
    !!c &&
    c.parents.length === 1 &&
    children.get(c.id) === 1 &&
    !c.refs.length &&
    !keep.has(c.id) &&
    (!only || only.has(c.id));

  const visible: C[] = [];
  const graph: GraphCommit[] = [];
  for (const c of commits) {
    if (hidden(c)) continue;
    const dashed: boolean[] = [];
    const parents: string[] = [];
    const edgeTypes: EdgeKind[] = [];
    for (const [i, p] of c.parents.entries()) {
      let cur = p;
      let skipped = !!c.dashed?.[i];
      let kind = c.edgeTypes?.[i] ?? (skipped ? "filtered" : "normal");
      for (let next = byId.get(cur), guard = 0; next && guard < commits.length && hidden(next); guard++) {
        cur = next.parents[0]!;
        next = byId.get(cur);
        skipped = true;
        kind = "collapsed";
      }
      // Two collapsed lines can lead to the same commit: draw one edge.
      const seen = parents.indexOf(cur);
      if (seen >= 0) dashed[seen] = dashed[seen]! || skipped;
      else {
        parents.push(cur);
        dashed.push(skipped);
        edgeTypes.push(kind);
      }
    }
    visible.push(c);
    graph.push({ ...c, id: c.id, parents, dashed, edgeTypes });
  }
  return { commits: visible, graph };
}

/**
 * A filtered log connects a commit to the nearest matching ancestor along every merge
 * path. Ancestors that another of the commit's connections already reaches would each
 * open a lane of their own without adding one, so their filtered edges are dropped;
 * real parents and collapsed-fragment connections stay as they are. Whether a target
 * below the loaded page is reached cannot be told yet: while another connection
 * already leads below the page, its filtered edge waits until the target is loaded.
 */
export function pruneFilteredEdges(commits: readonly GraphCommit[]): GraphCommit[] {
  const positions = new Map(commits.map((c, i) => [c.id, i]));
  const kindOf = (c: GraphCommit, i: number) => c.edgeTypes?.[i] ?? (c.dashed?.[i] ? "filtered" : "normal");
  // Rows whose history continues below the page (parents come later in the log).
  const leavesPage: boolean[] = [];
  for (let at = commits.length - 1; at >= 0; at--) {
    leavesPage[at] = commits[at]!.parents.some((p) => {
      const pos = positions.get(p);
      return pos == null || (pos > at && leavesPage[pos]!);
    });
  }
  return commits.map((c) => {
    if (c.parents.length < 2) return c;
    if (!c.parents.some((_, i) => kindOf(c, i) === "filtered")) return c;
    // Walk the loaded parents shallowest first, tracking the rows the kept connections
    // reach: a filtered parent already covered by them adds nothing (and a dropped one
    // was covered itself, so its own reach is covered too). Parents only appear later
    // in the log, so no walk goes past the deepest parent of the commit.
    const limit = Math.max(...c.parents.map((p) => positions.get(p) ?? -1));
    const drop = new Set<number>();
    const covered = new Set<number>();
    const indices = c.parents.map((_, i) => i);
    const loaded = indices.filter((i) => positions.has(c.parents[i]!));
    for (const i of loaded.sort((a, b) => positions.get(c.parents[a]!)! - positions.get(c.parents[b]!)!)) {
      const pos = positions.get(c.parents[i]!)!;
      if (kindOf(c, i) === "filtered" && covered.has(pos)) {
        drop.add(i);
        continue;
      }
      for (const stack = [pos]; stack.length;) {
        const at = stack.pop()!;
        if (covered.has(at)) continue;
        covered.add(at);
        for (const p of commits[at]!.parents) {
          const next = positions.get(p);
          if (next != null && next <= limit) stack.push(next);
        }
      }
    }
    // Targets below the page: one connection leading there is enough until they load.
    const unloaded = indices.filter((i) => !positions.has(c.parents[i]!));
    const filteredBelow = unloaded.filter((i) => kindOf(c, i) === "filtered");
    const leads =
      unloaded.some((i) => kindOf(c, i) !== "filtered") ||
      loaded.some((i) => !drop.has(i) && leavesPage[positions.get(c.parents[i]!)!]);
    for (const i of leads ? filteredBelow : filteredBelow.slice(1)) drop.add(i);
    if (!drop.size) return c;
    const keep = indices.filter((i) => !drop.has(i));
    return {
      ...c,
      parents: keep.map((i) => c.parents[i]!),
      ...(c.dashed ? { dashed: keep.map((i) => c.dashed![i]!) } : {}),
      ...(c.edgeTypes ? { edgeTypes: keep.map((i) => c.edgeTypes![i]!) } : {}),
    };
  });
}

/** Ids reachable from the given heads (log order: children before parents). */
export function reachableFrom(
  commits: ReadonlyArray<{ id: string; parents: readonly string[] }>,
  heads: Iterable<string>,
): Set<string> {
  const out = new Set(heads);
  if (!out.size) return out;
  for (const c of commits) if (out.has(c.id)) for (const p of c.parents) out.add(p);
  return out;
}

/**
 * Which reference names a branch's colour and which head lays its lanes out first: the branch
 * order — `origin/main`, other remote branches, `main`/`master`,
 * other local branches, tags, then `HEAD`. A remote-tracking branch therefore runs its walk
 * before its local counterpart and claims the commits both contain.
 */
const REF_RANK = { originTrunk: 0, remote: 1, trunk: 2, local: 3, tag: 4, head: 5 } as const;

/** The first segment: `origin` in `origin/release/main`, not `origin/release`. */
const remoteSegment = (name: string) => {
  const slash = name.indexOf("/");
  return slash < 0 ? name : name.slice(0, slash);
};

/** The remotes named in a `remoteNames` array, which the commits a repository loads together share. */
const remoteSets = new WeakMap<readonly string[], ReadonlySet<string>>();

/**
 * Whether a reference is a remote-tracking branch. `remoteNames` misses some of them: a remote's
 * symbolic `HEAD` (`Chrnova-internal/HEAD`) is not listed by `git for-each-ref`, so it would read
 * as a local branch and lose to the branch it points at. A reference under a remote's prefix
 * belongs to that remote either way.
 *
 * Every comparison of two branches asks this, for each loaded commit, so it must not walk
 * `remoteNames`, which can hold thousands of names.
 */
const isRemoteRef = (c: GraphCommit, ref: string) => {
  if (!c.remoteNames) return false;
  let remotes = remoteSets.get(c.remoteNames);
  if (!remotes) remoteSets.set(c.remoteNames, (remotes = new Set(c.remoteNames.map(remoteSegment))));
  return remotes.has(remoteSegment(ref));
};

const refKindRank = (c: GraphCommit, ref: string): number =>
  ref.startsWith("tag: ")
    ? REF_RANK.tag
    : ref === "HEAD"
      ? REF_RANK.head
      : isRemoteRef(c, ref)
        ? ref === "origin/main" || ref === "origin/master"
          ? REF_RANK.originTrunk
          : REF_RANK.remote
        : ref === "main" || ref === "master"
          ? REF_RANK.trunk
          : REF_RANK.local;

/**
 * Java's `String.hashCode`, which is the colour id a branch is keyed by.
 */
function javaHash(text: string): number {
  let hash = 0;
  for (let i = 0; i < text.length; i++) hash = (Math.imul(31, hash) + text.charCodeAt(i)) | 0;
  return hash;
}

/** Fold a colour component back into 70..169. */
const rangeFix = (value: number) => Math.abs(value % 100) + 70;

/**
 * A colour id becomes a base hue through three folded
 * components, then saturation and brightness are pinned so every branch colour carries the same
 * weight against the log background.
 *
 * Adapted from the Apache-2.0 reference implementation.
 */
export function laneColor(id: number): string {
  // Java computes these as `int`, so the products wrap at 32 bits; a plain JS number would lose
  // precision and land on another hue.
  const r = rangeFix(Math.imul(id, 200) + 30);
  const g = rangeFix(Math.imul(id, 130) + 50);
  const b = rangeFix(Math.imul(id, 90) + 100);
  const max = Math.max(r, g, b);
  const delta = max - Math.min(r, g, b);
  let hue = 0;
  if (delta !== 0) {
    hue = max === r ? (g - b) / delta / 6 : max === g ? (2 + (b - r) / delta) / 6 : (4 + (r - g) / delta) / 6;
    if (hue < 0) hue += 1;
  }
  const saturation = 0.6;
  const brightness = 0.6;
  const sector = hue * 6;
  const index = Math.floor(sector) % 6;
  const fraction = sector - Math.floor(sector);
  const p = brightness * (1 - saturation);
  const q = brightness * (1 - saturation * fraction);
  const t = brightness * (1 - saturation * (1 - fraction));
  const [red, green, blue] =
    index === 0
      ? [brightness, t, p]
      : index === 1
        ? [q, brightness, p]
        : index === 2
          ? [p, brightness, t]
          : index === 3
            ? [p, q, brightness]
            : index === 4
              ? [t, p, brightness]
              : [brightness, p, q];
  const channel = (value: number) => Math.round(value * 255);
  return `rgb(${channel(red)} ${channel(green)} ${channel(blue)})`;
}

/** Ref-priority DFS layout, shared by Bek fragment recognition and lane colours.
 * Adapted from the Apache-2.0 reference implementation. */
export function graphLayout(commits: readonly GraphCommit[]) {
  const positions = new Map(commits.map((c, i) => [c.id, i]));
  const parents = commits.map((c) =>
    c.parents.flatMap((id) => {
      const i = positions.get(id);
      return i == null ? [] : [i];
    }),
  );
  const children = commits.map(() => [] as number[]);
  parents.forEach((ps, i) => ps.forEach((p) => children[p]!.push(i)));
  const refRank = (c: GraphCommit, ref: string) => `${refKindRank(c, ref)}${ref}`;
  const priority = (i: number) =>
    commits[i]!.refs?.length ? commits[i]!.refs!.map((r) => refRank(commits[i]!, r)).sort()[0]! : `5${commits[i]!.id}`;
  const heads = commits
    .flatMap((c, i) => (!children[i]!.length || c.refs?.length ? [i] : []))
    .sort((a, b) => priority(a).localeCompare(priority(b)));

  // `layoutIndex` counts the DFS walks, incremented only when a walk
  // dead-ends, so every commit a single walk reaches shares one number. `headNodes` keeps the
  // heads that started a walk, in walk order; a commit's head is found by binary search.
  const layout = commits.map(() => 0);
  const headNodes: number[] = [];
  const headRefs: Array<string | undefined> = commits.map(() => undefined);
  let current = 1;
  for (const head of heads) {
    if (layout[head]) continue;
    headNodes.push(head);
    const branches = commits[head]!.refs?.filter((r) => r !== "HEAD" && !r.startsWith("tag: "));
    if (branches?.length)
      headRefs[head] = branches.sort((a, b) =>
        refRank(commits[head]!, a).localeCompare(refRank(commits[head]!, b)),
      )[0]!;
    // The walk is depth first, taking the first unvisited parent; `firstVisit` gates the index bump.
    const stack = [head];
    while (stack.length) {
      const node = stack.at(-1)!;
      const firstVisit = !layout[node];
      if (firstVisit) layout[node] = current;
      const next = parents[node]!.find((p) => !layout[p]);
      if (next == null) {
        if (firstVisit) current++;
        stack.pop();
      } else stack.push(next);
    }
  }
  const layoutIndexForHeads = headNodes.map((h) => layout[h]!);
  /** The head owning a commit's layout index. */
  const headOf = (node: number) => {
    const at = layout[node]!;
    let lo = 0;
    let hi = layoutIndexForHeads.length - 1;
    let found = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      const value = layoutIndexForHeads[mid]!;
      if (value === at) {
        found = mid;
        break;
      }
      if (value < at) lo = mid + 1;
      else hi = mid - 1;
    }
    // The head whose index is at or below this one.
    const order = found >= 0 ? found : Math.max(0, lo - 1);
    return headNodes[order]!;
  };
  const owners = commits.map((_, i) => headRefs[headOf(i)] ?? "");
  return { layout, owners, headNodes, headOf, headRefs, parents, children };
}

/** LinearBek fragment recognition and nested expansion.
 * Adapted from the Apache-2.0 reference implementation. */
export function linearizeMerges(commits: readonly GraphCommit[], expanded: ReadonlySet<string> = new Set()) {
  const positions = new Map(commits.map((c, i) => [c.id, i]));
  const { layout } = graphLayout(commits);
  const expand = new Set(expanded);
  const build = () => {
    const graph = commits.map((c) => ({
      ...c,
      parents: [...c.parents],
      dashed: c.parents.map((_, i) => !!c.dashed?.[i]),
    }));
    const fragments = new Map<string, string>();
    const nodes = new Map<string, Set<string>>();
    for (let merge = graph.length - 1; merge >= 0; merge--) {
      const down = graph[merge]!.parents.flatMap((p) => {
        const i = positions.get(p);
        return i == null ? [] : [i];
      }).sort((a, b) => a - b);
      if (down.length !== 2 || graph[merge]!.parents.length !== 2) continue;
      const [right, left] = down as [number, number];
      const body = new Set<number>(),
        tails = new Set<number>();
      const tailEdges = new Map<number, Set<string>>();
      const queue: Array<{ up: number; down: number | undefined; id: string }> = [];
      const add = (up: number) => graph[up]!.parents.forEach((id) => queue.push({ up, down: positions.get(id), id }));
      const magic = new Set<number>();
      const pending = [...graph[left]!.parents];
      while (pending.length) {
        const id = pending.pop()!,
          i = positions.get(id);
        if (i == null || i > left + LONG_EDGE || magic.has(i)) continue;
        magic.add(i);
        pending.push(...graph[i]!.parents);
      }
      let rows = 1,
        size = 1,
        old = false,
        valid = true;
      const visited = new Set<string>();
      add(right);
      while (queue.length && valid) {
        queue.sort((a, b) => (b.down ?? Infinity) - (a.down ?? Infinity));
        const e = queue.pop()!;
        const key = `${e.up}\0${e.id}`;
        if (visited.has(key)) continue;
        visited.add(key);
        const next = e.down;
        if (next == null) {
          if (!body.has(e.up)) tails.add(e.up);
          continue;
        }
        if (next === left) {
          if (!body.has(e.up)) tails.add(e.up);
          old = true;
        } else if (next >= right + rows && next < left) {
          rows = next - right + 1;
          size++;
          add(next);
          body.add(e.up);
        } else if (next > left) {
          const li = layout[next]!,
            ll = layout[left]!,
            rl = layout[right]!;
          let allowed: boolean;
          if (ll > rl && !old) allowed = next <= left + LONG_EDGE && magic.has(next);
          else if ((li > ll && li < rl) || li === ll) allowed = true;
          else if (li >= rl) allowed = false;
          else allowed = next > left + LONG_EDGE ? tailEdges.has(e.up) || body.has(e.up) : magic.has(next);
          if (!allowed) {
            valid = false;
            break;
          }
          if (!body.has(e.up)) {
            tails.add(e.up);
            tailEdges.set(e.up, new Set([...(tailEdges.get(e.up) ?? []), e.id]));
          }
        }
        if (size >= 200) valid = false;
      }
      if (!valid || !tails.size) continue;
      const id = graph[merge]!.id;
      nodes.set(id, new Set([merge, left, right, ...body, ...tails].map((i) => graph[i]!.id)));
      if (expand.has(id)) continue;
      for (const [up, removed] of tailEdges) {
        const c = graph[up]!;
        c.dashed = c.dashed.filter((_, i) => !removed.has(c.parents[i]!));
        c.parents = c.parents.filter((p) => !removed.has(p));
      }
      for (const tail of tails) {
        const c = graph[tail]!,
          target = graph[left]!.id;
        const index = c.parents.indexOf(target);
        if (index < 0) {
          c.parents.push(target);
          c.dashed.push(true);
        } else c.dashed[index] = true;
        fragments.set(`${c.id}\0${target}`, id);
      }
      const c = graph[merge]!,
        target = graph[left]!.id;
      c.dashed = c.dashed.filter((_, i) => c.parents[i] !== target);
      c.parents = c.parents.filter((p) => p !== target);
    }
    for (const c of graph) {
      const original = commits[positions.get(c.id)!]!;
      c.edgeTypes = c.parents.map((p, i) =>
        fragments.has(`${c.id}\0${p}`)
          ? "collapsed"
          : (original.edgeTypes?.[original.parents.indexOf(p)] ?? (c.dashed[i] ? "filtered" : "normal")),
      );
    }
    return { graph, fragments, nodes };
  };
  let result = build();
  // Expanding a containing merge restores its nested fragments as well.
  for (;;) {
    let changed = false;
    for (const id of [...expand])
      for (const node of result.nodes.get(id) ?? [])
        if (node !== id && result.nodes.has(node) && !expand.has(node)) {
          expand.add(node);
          changed = true;
        }
    if (!changed) return result;
    result = build();
  }
}

const LONG_EDGE = 30;
/** Rows of a hidden long edge still drawn next to each of its ends. */
const LONG_EDGE_STUB = 2;

/** Lanes a row's vertical lines pass straight through (other than its node's). */
function passingLanes(row: GraphRow): Set<number> {
  const out = new Set<number>();
  for (const s of row.up)
    if (s.from === s.to && s.from !== row.lane && row.down.some((d) => d.from === s.from && d.to === s.from))
      out.add(s.from);
  return out;
}

/**
 * Show Long Edges off: the middle of a straight run of a lane through `minLength` or
 * more rows is not drawn; the visible stubs end in arrows (long-edge arrows).
 */
export function hideLongEdges(rows: readonly GraphRow[], minLength = LONG_EDGE): GraphRow[] {
  // Collect every row's hidden lanes and arrows first, then copy each row once: copying a row
  // per hidden lane costs rows × lanes², seconds per Git Log page where hundreds of lanes pass.
  const count = rows.length;
  let hidden: HiddenLongEdges | null = null;
  const hide = (lane: number, start: number, end: number) => {
    const h = (hidden ??= newHiddenLongEdges(count));
    const from = start + LONG_EDGE_STUB;
    const to = end - 1 - LONG_EDGE_STUB;
    markHidden(h, lane, from, to);
    addArrow(h.down, from - 1, lane, end);
    addArrow(h.up, to + 1, lane, start - 1);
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
  // Assigned in `hide`, which TypeScript does not follow.
  const h = hidden as HiddenLongEdges | null;
  return h ? dropHidden(rows, h) : rows.slice();
}

/** What {@link hideLongEdges} found to hide: a row's first hidden lane in `first` (most rows
 * hide at most one), any others in `more`, the rows hiding any in `touched`; per row,
 * `[lane, targetRow, ...]` of the arrows ending its stubs. */
interface HiddenLongEdges {
  first: Int32Array;
  more: Map<number, number[]>;
  touched: number[];
  down: Map<number, number[]>;
  up: Map<number, number[]>;
}

function newHiddenLongEdges(rows: number): HiddenLongEdges {
  return { first: new Int32Array(rows).fill(-1), more: new Map(), touched: [], down: new Map(), up: new Map() };
}

function markHidden(h: HiddenLongEdges, lane: number, from: number, to: number) {
  for (let k = from; k <= to; k++) {
    if (h.first[k] === -1) {
      h.first[k] = lane;
      h.touched.push(k);
    } else {
      const lanes = h.more.get(k);
      if (lanes) lanes.push(lane);
      else h.more.set(k, [lane]);
    }
  }
}

function addArrow(map: Map<number, number[]>, r: number, lane: number, targetRow: number) {
  const list = map.get(r);
  if (list) list.push(lane, targetRow);
  else map.set(r, [lane, targetRow]);
}

function withArrows(segments: GraphSegment[], list: number[], arrow: "up" | "down") {
  if (list.length === 2) {
    const lane = list[0]!;
    const targetRow = list[1]!;
    return segments.map((s) => (s.from === lane && s.to === lane ? { ...s, arrow, targetRow } : s));
  }
  // Many long edges can end on one row (every lane still open at the last loaded commit).
  const targets = new Map<number, number>();
  for (let i = 0; i < list.length; i += 2) targets.set(list[i]!, list[i + 1]!);
  return segments.map((s) => {
    const targetRow = s.from === s.to ? targets.get(s.from) : undefined;
    return targetRow === undefined ? s : { ...s, arrow, targetRow };
  });
}

/** Copies each row that hides lanes once, without their vertical segments, then marks the arrows. */
function dropHidden(rows: readonly GraphRow[], h: HiddenLongEdges): GraphRow[] {
  const out = rows.slice();
  for (const r of h.touched) {
    const row = out[r]!;
    const one = h.first[r]!;
    const others = h.more.get(r);
    const lanes = others ? new Set([one, ...others]) : null;
    const kept = lanes
      ? (s: GraphSegment) => s.from !== s.to || !lanes.has(s.from)
      : (s: GraphSegment) => s.from !== one || s.to !== one;
    out[r] = {
      ...row,
      up: row.up.filter(kept),
      down: row.down.filter(kept),
      upTargets: row.upTargets?.filter((_, i) => kept(row.up[i]!)),
      downTargets: row.downTargets?.filter((_, i) => kept(row.down[i]!)),
    };
  }
  for (const [r, list] of h.down) out[r] = { ...out[r]!, down: withArrows(out[r]!.down, list, "down") };
  for (const [r, list] of h.up) out[r] = { ...out[r]!, up: withArrows(out[r]!.up, list, "up") };
  return out;
}

/**
 * Packs each row's lanes side by side, in their order: lanes laid out by branch leave
 * gaps (one per branch) and hidden long edges free theirs. Each row boundary and each
 * node level is packed on its own; adjacent rows share the boundary, so lines stay joined.
 */
export function compactLanes(rows: readonly GraphRow[]): GraphRow[] {
  const ranks = (lanes: Iterable<number>) => new Map([...new Set(lanes)].sort((a, b) => a - b).map((l, i) => [l, i]));
  const boundaries = Array.from({ length: rows.length + 1 }, (_, r) =>
    ranks([...(rows[r]?.up.map((s) => s.from) ?? []), ...(rows[r - 1]?.down.map((s) => s.to) ?? [])]),
  );
  return rows.map((row, r) => {
    const node = ranks([row.lane, ...row.up.map((s) => s.to), ...row.down.map((s) => s.from)]);
    const top = boundaries[r]!;
    const bottom = boundaries[r + 1]!;
    return {
      ...row,
      lane: node.get(row.lane)!,
      up: row.up.map((s) => ({ ...s, from: top.get(s.from)!, to: node.get(s.to)! })),
      down: row.down.map((s) => ({ ...s, from: node.get(s.from)!, to: bottom.get(s.to)! })),
      width: Math.max(node.size, top.size, bottom.size),
    };
  });
}

/**
 * Draws a lane change as one straight diagonal across the row boundary, like a half-row
 * segment that changes lane and the vertical half of the neighbouring row that continues it meet
 * halfway between the two lanes. Only the drawn positions change; `from` / `to` stay the lanes.
 */
export function straightenLaneChanges(rows: readonly GraphRow[]): GraphRow[] {
  const out = rows.map((r) => ({ ...r, up: [...r.up], down: [...r.down] }));
  const vertical = (s: GraphSegment, lane: number) => s.from === lane && s.to === lane && !s.arrow;
  for (let r = 0; r < out.length; r++) {
    const row = out[r]!;
    // Leaving the node towards another lane: continues straight down in the next row.
    const next = out[r + 1];
    // Another line ending at the same lane (a merge into a lane that continues) keeps its position.
    const shared = (list: readonly GraphSegment[], lane: number, end: "from" | "to") =>
      list.filter((x) => x[end] === lane).length > 1;
    row.down.forEach((s, i) => {
      if (s.from === s.to || s.arrow || !next || shared(row.down, s.to, "to")) return;
      const j = next.up.findIndex((u) => vertical(u, s.to) && u.edge === s.edge && u.fromX === undefined);
      if (j < 0) return;
      const mid = (s.from + s.to) / 2;
      row.down[i] = { ...s, toX: mid };
      next.up[j] = { ...next.up[j]!, fromX: mid };
    });
    // Converging into the node from another lane: continues a vertical line of the previous row.
    const prev = out[r - 1];
    row.up.forEach((s, i) => {
      if (s.from === s.to || s.arrow || !prev || shared(prev.down, s.from, "to")) return;
      const j = prev.down.findIndex((d) => vertical(d, s.from) && d.edge === s.edge && d.toX === undefined);
      if (j < 0) return;
      const mid = (s.from + s.to) / 2;
      row.up[i] = { ...s, fromX: mid };
      prev.down[j] = { ...prev.down[j]!, toX: mid };
    });
  }
  return out;
}
