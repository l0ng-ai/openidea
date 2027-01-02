/**
 * Profiler tool window: one tab per snapshot, and per snapshot a flame graph
 * (click to zoom, search highlights), the call tree (top-down) and the method
 * list (self / total, and their change against another snapshot). Double-click
 * opens a frame's source when known.
 */
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { useVirtualizer } from "@tanstack/react-virtual";
import clsx from "clsx";
import { isJumpToSourceKey } from "@/platform/keymap";
import { call, commands, type MethodStat, type Profile } from "@/platform/ipc";
import { Button, EmptyState, Icon, IconButton, Input, Select, Tabs, Tree, T, showContextMenu } from "@/ui";
import { editorService, notifications } from "@/workbench/contributions";
import { executeAction } from "@/platform/actions";
import {
  callSites,
  colorSlot,
  flameLayout,
  flameStep,
  formatCalls,
  formatWeight,
  frameLocation,
  matchingFrames,
  share,
  type CallSite,
  type FlameRect as FlameRectData,
} from "./model";
import { comparable, compareMethods, formatChange, sortByChange, type ComparedMethod } from "./compare";
import {
  activeSnapshot,
  closeSnapshot,
  compareSnapshot,
  setSnapshotThread,
  useProfiler,
  type ProfilerTab,
  type Snapshot,
} from "./store";
import styles from "./Profiler.module.css";
import { useTx } from "@/platform/i18n";

const ROW = 18;

/** Names the allocation modes for the snapshot tabs; CPU profiles keep the plain run name. */
function useModeLabel(): (profile: Profile) => string | null {
  const tx = useTx();
  return (profile) =>
    profile.mode === "allocations" ? tx("Allocations") : profile.mode === "liveObjects" ? tx("Live Objects") : null;
}

/** Faint mark after the name of a frame that is an allocated type rather than code. */
function TypeMark({ profile, frame }: { profile: Profile; frame: number }) {
  if (profile.frames[frame]!.kind !== "allocatedType") return null;
  return (
    <span className={styles.typeMark}>
      <T>allocated</T>
    </span>
  );
}

/** `async-profiler · 612.4 MB allocated`; what the weight counts depends on the mode. */
function profileSummary(profile: Profile, tx: ReturnType<typeof useTx>): string {
  const total = profile.total ?? 0;
  if (profile.mode === "allocations") {
    const size = formatWeight(total, profile.unit);
    // memray reports what was allocated when memory use was highest, not everything the run allocated.
    if (profile.profiler === "memray") return `memray · ${tx`${size} at peak memory`}`;
    return `${profile.profiler} · ${tx`${size} allocated`}`;
  }
  if (profile.mode === "liveObjects") {
    const count = Math.round(total);
    const live = count === 1 ? tx("1 live sample (≈ 512 KB)") : tx`${count} live samples (≈ 512 KB each)`;
    return `${profile.profiler} · ${live}`;
  }
  return `${profile.profiler} · ${formatWeight(total, profile.unit)}`;
}

function openFrame(profile: Profile, frame: number) {
  const f = profile.frames[frame];
  if (!f?.file) return;
  void editorService().openFile(
    f.file,
    f.line !== null ? { selection: { line: f.line, col: 0 }, focus: true } : { focus: true },
  );
}

export function ProfilerHeaderActions() {
  return <IconButton icon="open" action="profiler.openSnapshot" size="small" />;
}

export function ProfilerTabs() {
  const snapshots = useProfiler((s) => s.snapshots);
  const activeId = useProfiler((s) => s.activeId);
  const modeLabel = useModeLabel();
  if (!snapshots.length) return null;
  return (
    <Tabs
      variant="compact"
      aria-label="Profiler snapshots"
      className={styles.tabs}
      activeId={activeId}
      onSelect={(id) => useProfiler.setState({ activeId: id })}
      onClose={closeSnapshot}
      items={snapshots.map((s) => {
        const mode = modeLabel(s.profile);
        return {
          id: s.id,
          label: mode ? `${s.name} · ${mode}` : s.name,
          verbatim: true,
          closable: true,
          tooltip: `${s.profile.profiler}, ${mode ? `${mode}, ` : ""}${new Date(s.createdAt).toLocaleTimeString()}`,
        };
      })}
    />
  );
}

/**
 * One rectangle of the flame graph. Memoized so a keyboard move, which only
 * changes `current` on two rects, skips the location, title and style work of
 * every other rect.
 */
const FlameRect = memo(function FlameRect({
  profile,
  rect,
  width,
  current,
  match,
  onPick,
}: {
  profile: Profile;
  rect: FlameRectData;
  /** Pixel width of the graph. */
  width: number;
  current: boolean;
  /** undefined when not searching, else whether the frame matches the query. */
  match: boolean | undefined;
  onPick: (node: number) => void;
}) {
  const tx = useTx();
  const node = profile.nodes[rect.node]!;
  const frame = profile.frames[node.frame]!;
  const total = profile.total ?? 0;
  const w = rect.width * width;
  const location = frameLocation(profile, node.frame);
  const label = rect.node === 0 ? `all (${formatWeight(total, profile.unit)})` : frame.name;
  return (
    <div
      id={`flame-frame-${rect.node}`}
      data-node={rect.node}
      role="treeitem"
      aria-label={label}
      aria-selected={current}
      className={clsx(
        styles.frame,
        current && styles.current,
        styles[`c${colorSlot(frame.name)}`],
        frame.kind === "allocatedType" && styles.typeFrame,
        match !== undefined && (match ? styles.match : styles.dim),
      )}
      style={{ left: rect.x * width, width: Math.max(w - 1, 1), bottom: rect.depth * ROW }}
      title={`${frame.kind === "allocatedType" ? `${tx("Allocated type")}\n` : ""}${frame.name}${location ? ` (${location})` : ""}\nTotal: ${formatWeight(node.total ?? 0, profile.unit)} (${share(node.total ?? 0, total)})\nSelf: ${formatWeight(node.selfWeight ?? 0, profile.unit)}`}
      onClick={() => onPick(rect.node)}
      onDoubleClick={() => openFrame(profile, node.frame)}
    >
      {w > 28 && <span className={styles.frameText}>{label}</span>}
    </div>
  );
});

function FlameGraph({ profile, query }: { profile: Profile; query: string }) {
  const tx = useTx();
  const ref = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(0);
  const [focus, setFocus] = useState(0);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setWidth(el.clientWidth));
    ro.observe(el);
    setWidth(el.clientWidth);
    return () => ro.disconnect();
  }, []);
  const layout = useMemo(() => flameLayout(profile, focus, width > 0 ? 1 / width : 0.002), [profile, focus, width]);
  // The frame the keyboard is on: arrows move it, Enter zooms into it, F4 opens its source.
  const [current, setCurrent] = useState(0);
  const shown = layout.rects.some((r) => r.node === current) ? current : focus;
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    const moves: Record<string, Parameters<typeof flameStep>[2]> = {
      ArrowUp: "deeper",
      ArrowDown: "shallower",
      ArrowLeft: "previous",
      ArrowRight: "next",
    };
    const move = moves[e.key];
    if (isJumpToSourceKey(e)) openFrame(profile, profile.nodes[shown]!.frame);
    else if (move) setCurrent(flameStep(layout.rects, shown, move));
    else if (e.key === "Enter") setFocus(shown);
    else if (e.key === "Escape" && focus !== 0) setFocus(0);
    else return;
    e.preventDefault();
    e.stopPropagation();
  };
  useEffect(() => {
    ref.current?.querySelector(`[data-node="${shown}"]`)?.scrollIntoView?.({ block: "nearest" });
  }, [shown]);
  const matches = useMemo(() => matchingFrames(profile, query), [profile, query]);
  const pick = useCallback((node: number) => {
    setCurrent(node);
    setFocus(node);
  }, []);

  return (
    <div className={styles.flamePane}>
      {focus !== 0 && (
        <div className={styles.flameBar}>
          <IconButton icon="close" size="small" title="Reset Zoom" onClick={() => setFocus(0)} />
          <span className={styles.muted}>{tx`Zoomed into ${profile.frames[profile.nodes[focus]!.frame]!.name}`}</span>
        </div>
      )}
      <div className={styles.flameScroll} ref={ref}>
        <div
          className={styles.flame}
          style={{ height: layout.depth * ROW }}
          role="tree"
          aria-label={tx("Flame graph")}
          tabIndex={0}
          aria-activedescendant={`flame-frame-${shown}`}
          onKeyDown={onKeyDown}
        >
          {width > 0 &&
            layout.rects.map((r) => (
              <FlameRect
                key={r.node}
                profile={profile}
                rect={r}
                width={width}
                current={r.node === shown}
                match={matches ? matches.has(profile.nodes[r.node]!.frame) : undefined}
                onPick={pick}
              />
            ))}
        </div>
      </div>
    </div>
  );
}

/** Keys of `start` and its heaviest descendants, at most 30 deep. */
function hottestPath(profile: Profile, start: number | undefined): Set<string> {
  const set = new Set<string>();
  let cur = start;
  for (let i = 0; cur !== undefined && i < 30; i++) {
    set.add(String(cur));
    cur = profile.nodes[cur]!.children[0];
  }
  return set;
}

function CallTree({ profile }: { profile: Profile }) {
  const tx = useTx();
  const total = profile.total ?? 0;
  // Focus on Subtree: the node shown as the only root. Kept with its profile, since
  // picking another thread swaps the profile and its node ids.
  const [focused, setFocused] = useState<{ profile: Profile; node: number } | null>(null);
  const focus = focused?.profile === profile ? focused.node : null;
  const roots = useMemo(() => (focus !== null ? [focus] : (profile.nodes[0]?.children ?? [])), [profile, focus]);
  const [expanded, setExpanded] = useState<Set<string> | null>(null);
  // The heaviest path starts expanded (IDEA expands the hottest call chain).
  const initial = useMemo(() => hottestPath(profile, roots[0]), [profile, roots]);
  const focusOn = (node: number) => {
    setFocused({ profile, node });
    setExpanded((prev) => new Set([...(prev ?? initial), ...hottestPath(profile, node)]));
  };
  return (
    <>
      {focus !== null && (
        <div className={styles.treeBar}>
          <IconButton icon="close" size="small" title="Reset Focus" onClick={() => setFocused(null)} />
          <span className={styles.muted}>{tx`Focused on ${profile.frames[profile.nodes[focus]!.frame]!.name}`}</span>
        </div>
      )}
      <Tree<number>
        aria-label="Call tree"
        className={styles.tree}
        roots={roots}
        getKey={(n) => String(n)}
        getLabel={(n) => profile.frames[profile.nodes[n]!.frame]!.name}
        getChildren={(n) => (profile.nodes[n]!.children.length ? profile.nodes[n]!.children : undefined)}
        isExpandable={(n) => profile.nodes[n]!.children.length > 0}
        expanded={expanded ?? initial}
        onExpandedChange={(next) => setExpanded(next)}
        activateExpandable
        onActivate={(n) => openFrame(profile, profile.nodes[n]!.frame)}
        onContextMenu={(n, _selection, e) => {
          if (n === null) return;
          showContextMenu(e, [{ id: "focusOnSubtree", label: "Focus on Subtree", run: () => focusOn(n) }]);
        }}
        renderNode={(n) => {
          const node = profile.nodes[n]!;
          const location = frameLocation(profile, node.frame);
          return (
            <span className={styles.treeRow}>
              <span className={styles.share}>{share(node.total ?? 0, total)}</span>
              <span className={styles.name}>{profile.frames[node.frame]!.name}</span>
              <TypeMark profile={profile} frame={node.frame} />
              {location && <span className={styles.muted}>{location}</span>}
              <span className={styles.weight}>
                {formatWeight(node.total ?? 0, profile.unit)}
                {(node.selfWeight ?? 0) > 0 && ` · self ${formatWeight(node.selfWeight ?? 0, profile.unit)}`}
              </span>
            </span>
          );
        }}
      />
    </>
  );
}

type MethodSort = "self" | "total" | "name" | "calls" | "selfDiff" | "totalDiff";
type MethodRow = MethodStat & Partial<Pick<ComparedMethod, "change" | "gone">>;
const MAX_METHODS = 2000;
/** Height of a method row, matching `.table td` in Profiler.module.css. */
const METHOD_ROW = 22;
const METHOD_HEADER = 24;

const DEFAULT_SORT: { key: MethodSort; desc: boolean } = { key: "self", desc: true };
const isDiffSort = (key: MethodSort) => key === "selfDiff" || key === "totalDiff";

/** `base`: the profile compared with, or `null`. */
function MethodList({ profile, base, query }: { profile: Profile; base: Profile | null; query: string }) {
  const tx = useTx();
  const [picked, setPicked] = useState(DEFAULT_SORT);
  // A diff sort outlives the comparison it sorted by: fall back to the default order.
  const { key: sort, desc } = !base && isDiffSort(picked.key) ? DEFAULT_SORT : picked;
  const [selected, setSelected] = useState<number | null>(null);
  const total = profile.total ?? 0;
  const counted = useMemo(() => profile.methods.some((m) => m.calls !== null), [profile]);
  const compared = useMemo(() => (base ? compareMethods(profile, base) : null), [profile, base]);
  /** The profile a row's frame belongs to. */
  const profileOf = useCallback((m: MethodRow) => (m.gone && base ? base : profile), [profile, base]);
  // Sort the full list once per (profile, sort); typing in Search frames then only filters this order.
  const sorted = useMemo((): readonly MethodRow[] => {
    if (compared && sort === "selfDiff") return sortByChange(compared, "self", desc);
    if (compared && sort === "totalDiff") return sortByChange(compared, "total", desc);
    const methods: readonly MethodRow[] = compared ?? profile.methods;
    if (sort === "self") return methods; // already sorted by self weight in the backend
    const list = [...methods];
    const name = (m: MethodRow) => profileOf(m).frames[m.frame]!.name;
    if (sort === "name") list.sort((a, b) => name(a).localeCompare(name(b)));
    else if (sort === "total") list.sort((a, b) => (b.total ?? 0) - (a.total ?? 0));
    else list.sort((a, b) => (b.calls ?? 0) - (a.calls ?? 0));
    return list;
  }, [profile, compared, profileOf, sort, desc]);
  const rows = useMemo(() => {
    const matches = matchingFrames(profile, query);
    const baseMatches = base && matchingFrames(base, query);
    const list = matches ? sorted.filter((m) => (m.gone ? baseMatches : matches)?.has(m.frame)) : sorted;
    // The methods only `base` has come after all others: the cap would hide them.
    return base ? list : list.slice(0, MAX_METHODS);
  }, [profile, base, query, sorted]);
  const sites = useMemo(() => (selected === null ? null : callSites(profile, selected)), [profile, selected]);
  const scrollRef = useRef<HTMLDivElement>(null);
  // Rows have a fixed height, so the body is windowed and two spacer rows keep the scrollbar honest.
  const virtualizer = useVirtualizer({
    count: rows.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => METHOD_ROW,
    scrollMargin: METHOD_HEADER,
    scrollPaddingStart: METHOD_HEADER,
    overscan: 8,
  });
  const virtualRows = virtualizer.getVirtualItems();
  const first = virtualRows[0];
  const last = virtualRows[virtualRows.length - 1];
  const padTop = first ? first.start - METHOD_HEADER : 0;
  const padBottom = last ? virtualizer.getTotalSize() + METHOD_HEADER - last.end : 0;
  const columns = 3 + (base ? 2 : 0) + (counted ? 1 : 0);
  // Picking a caller or callee selects it in the list, even when the search hides it.
  const pendingReveal = useRef<number | null>(null);
  const select = (frame: number) => {
    pendingReveal.current = frame;
    setSelected(frame);
    if (!rows.some((m) => !m.gone && m.frame === frame)) useProfiler.setState({ query: "" });
  };
  // The selected method may be outside the window: scroll it in once it is in `rows`.
  useEffect(() => {
    const frame = pendingReveal.current;
    if (frame === null) return;
    const index = rows.findIndex((m) => !m.gone && m.frame === frame);
    if (index < 0) return;
    pendingReveal.current = null;
    virtualizer.scrollToIndex(index, { align: "auto" });
  }, [rows, selected, virtualizer]);
  // The changes sort both ways: what got slower first, then what got faster.
  const sortBy = (key: MethodSort) =>
    setPicked({ key, desc: key === sort && isDiffSort(key) ? !desc : key !== "name" });
  const header = (key: MethodSort, label: string) => (
    <th aria-sort={sort === key ? (desc ? "descending" : "ascending") : "none"}>
      <button type="button" className={styles.headerCell} onClick={() => sortBy(key)}>
        {tx(label)}
      </button>
    </th>
  );
  const diffCell = (value: number | undefined) => {
    const text = value === undefined ? "—" : formatChange(value, profile.unit);
    return <td className={clsx(styles.diff, !/^[+−]/.test(text) && styles.muted)}>{text}</td>;
  };
  return (
    <div className={styles.methodPane}>
      <div className={styles.tableScroll} ref={scrollRef}>
        <table
          className={clsx(styles.table, base && styles.withDiff)}
          aria-label={tx("Method list")}
          aria-rowcount={rows.length + 1}
        >
          <thead>
            <tr>
              {header("name", "Method")}
              {header("self", "Self")}
              {base && header("selfDiff", "Self Diff")}
              {header("total", "Total")}
              {base && header("totalDiff", "Total Diff")}
              {counted && header("calls", "Calls")}
            </tr>
          </thead>
          <tbody>
            {padTop > 0 && (
              <tr aria-hidden="true" className={styles.spacer}>
                <td colSpan={columns} style={{ height: padTop, padding: 0 }} />
              </tr>
            )}
            {virtualRows.map((v) => {
              const m = rows[v.index]!;
              const owner = profileOf(m);
              const location = frameLocation(owner, m.frame);
              const isSelected = !m.gone && m.frame === selected;
              const id = m.gone ? `gone-${m.frame}` : `${m.frame}`;
              return (
                <tr
                  key={id}
                  id={`method-${id}`}
                  aria-rowindex={v.index + 2}
                  aria-selected={isSelected}
                  className={clsx(isSelected && styles.selectedRow)}
                  // The callers and callees shown below are this snapshot's.
                  onClick={() => setSelected(m.gone ? null : m.frame)}
                  onDoubleClick={() => openFrame(owner, m.frame)}
                >
                  <td className={styles.methodCell}>
                    <span className={styles.name}>{owner.frames[m.frame]!.name}</span>
                    <TypeMark profile={owner} frame={m.frame} />
                    {m.gone && (
                      <span className={styles.typeMark}>
                        <T>not in this snapshot</T>
                      </span>
                    )}
                    {location && <span className={styles.muted}>{location}</span>}
                  </td>
                  <td className={styles.num}>
                    {formatWeight(m.selfWeight ?? 0, profile.unit)}{" "}
                    <span className={styles.muted}>{share(m.selfWeight ?? 0, total)}</span>
                  </td>
                  {base && diffCell(m.change?.self)}
                  <td className={styles.num}>
                    {formatWeight(m.total ?? 0, profile.unit)}{" "}
                    <span className={styles.muted}>{share(m.total ?? 0, total)}</span>
                  </td>
                  {base && diffCell(m.change?.total)}
                  {counted && (
                    <td className={styles.count}>{m.calls !== null ? formatCalls(m.calls, m.primitiveCalls) : ""}</td>
                  )}
                </tr>
              );
            })}
            {padBottom > 0 && (
              <tr aria-hidden="true" className={styles.spacer}>
                <td colSpan={columns} style={{ height: padBottom, padding: 0 }} />
              </tr>
            )}
          </tbody>
        </table>
      </div>
      {sites && selected !== null && (
        <div className={styles.callSites}>
          <CallSiteList title="Callers" profile={profile} sites={sites.callers} onSelect={select} />
          <CallSiteList title="Callees" profile={profile} sites={sites.callees} onSelect={select} />
        </div>
      )}
    </div>
  );
}

/** The callers or callees of the selected method: click selects one, double-click opens its source. */
function CallSiteList({
  title,
  profile,
  sites,
  onSelect,
}: {
  title: string;
  profile: Profile;
  sites: CallSite[];
  onSelect: (frame: number) => void;
}) {
  const tx = useTx();
  const total = profile.total ?? 0;
  return (
    <div className={styles.tableScroll}>
      <table className={styles.table} aria-label={tx(title)}>
        <thead>
          <tr>
            <th>
              <span className={styles.headerCell}>{tx(title)}</span>
            </th>
            <th>
              <span className={styles.headerCell}>{tx("Total")}</span>
            </th>
            {sites.some((x) => x.calls !== null) && (
              <th>
                <span className={styles.headerCell}>{tx("Calls")}</span>
              </th>
            )}
          </tr>
        </thead>
        <tbody>
          {sites.map((x) => {
            const location = frameLocation(profile, x.frame);
            return (
              <tr key={x.frame} onClick={() => onSelect(x.frame)} onDoubleClick={() => openFrame(profile, x.frame)}>
                <td className={styles.methodCell}>
                  <span className={styles.name}>{profile.frames[x.frame]!.name}</span>
                  {location && <span className={styles.muted}>{location}</span>}
                </td>
                <td className={styles.num}>
                  {formatWeight(x.total, profile.unit)} <span className={styles.muted}>{share(x.total, total)}</span>
                </td>
                {x.calls !== null && <td className={styles.count}>{formatCalls(x.calls, x.primitiveCalls)}</td>}
              </tr>
            );
          })}
          {!sites.length && (
            <tr>
              <td className={styles.muted}>
                <T>None</T>
              </td>
            </tr>
          )}
        </tbody>
      </table>
    </div>
  );
}

let latestThread = 0;

/** "All threads merged" and each thread of a yappi run, busiest first. */
function ThreadSelect({ snapshot }: { snapshot: Snapshot }) {
  const tx = useTx();
  const { spec, profile } = snapshot;
  if (!spec || spec.kind !== "pythonRun" || profile.threads.length < 2) return null;
  const options = [
    { value: "all", label: tx("All threads merged") },
    ...profile.threads.map((t) => ({
      value: String(t.id),
      label: `${t.name} (${formatWeight((t.total ?? 0) * 1000, "ms")})`,
    })),
  ];
  const select = (v: string) => {
    const thread = v === "all" ? null : Number(v);
    const mine = ++latestThread;
    void call(commands.profilerCollect({ ...spec, thread }))
      // Only the last pick counts when the reads finish out of order.
      .then((p) => mine === latestThread && setSnapshotThread(snapshot.id, p, thread))
      .catch((e) => {
        if (mine !== latestThread) return;
        notifications().notify({
          group: "run",
          level: "error",
          key: "profiler-thread",
          title: tx("Couldn't show that thread"),
          body: e instanceof Error ? e.message : String(e),
        });
      });
  };
  return (
    <Select
      aria-label={tx("Thread")}
      variant="ghost"
      value={snapshot.thread == null ? "all" : String(snapshot.thread)}
      options={options}
      onChange={select}
    />
  );
}

const NO_COMPARISON = "";

/** The other open snapshots that measure what `snapshot` does; the pick shows its changes in the method list. */
function CompareSelect({ snapshot, base }: { snapshot: Snapshot; base: Snapshot | null }) {
  const snapshots = useProfiler((s) => s.snapshots);
  const others = snapshots.filter((s) => s !== snapshot && comparable(s.profile, snapshot.profile));
  if (!others.length) return null;
  const label = (s: Snapshot) => {
    const thread = s.thread == null ? undefined : s.profile.threads.find((t) => t.id === s.thread)?.name;
    // Runs of one configuration share its name: the time tells them apart.
    return [s.name, thread, new Date(s.createdAt).toLocaleTimeString()].filter(Boolean).join(" · ");
  };
  return (
    <Select
      aria-label="Compare with…"
      variant="ghost"
      className={styles.compare}
      value={base?.id ?? NO_COMPARISON}
      options={[
        { value: NO_COMPARISON, label: "No comparison" },
        ...others.map((s) => ({ value: s.id, label: label(s), verbatim: true })),
      ]}
      onChange={(id) => compareSnapshot(snapshot.id, id === NO_COMPARISON ? null : id)}
      renderValue={(o) => (o && o.value !== NO_COMPARISON ? <span>{o.label}</span> : <T>Compare with…</T>)}
    />
  );
}

export function ProfilerView() {
  const tx = useTx();
  const snapshot = useProfiler((s) => activeSnapshot(s));
  const compareWith = useProfiler((s) => s.snapshots.find((x) => x.id === snapshot?.compareWith) ?? null);
  const tab = useProfiler((s) => s.tab);
  const query = useProfiler((s) => s.query);
  if (!snapshot) {
    return (
      <EmptyState
        title="No profiler snapshots"
        actions={
          <Button size="small" onClick={() => void executeAction("profiler.openSnapshot")}>
            <T>Open Snapshot…</T>
          </Button>
        }
      >
        <span>
          <T>Profile a run configuration to see where it spends its time.</T>
        </span>
      </EmptyState>
    );
  }
  const profile = snapshot.profile;
  const base = compareWith && comparable(compareWith.profile, profile) ? compareWith : null;
  return (
    <div className={styles.view}>
      <div className={styles.toolbar}>
        <Tabs
          variant="compact"
          aria-label="Profiler views"
          className={styles.viewTabs}
          activeId={tab}
          onSelect={(id) => useProfiler.setState({ tab: id as ProfilerTab })}
          items={[
            { id: "flame", label: "Flame Graph" },
            { id: "tree", label: "Call Tree" },
            { id: "methods", label: "Method List" },
          ]}
        />
        <ThreadSelect snapshot={snapshot} />
        <span className={styles.muted}>{profileSummary(profile, tx)}</span>
        {tab === "methods" && <CompareSelect snapshot={snapshot} base={base} />}
        {tab !== "tree" && (
          <Input
            className={styles.search}
            placeholder="Search frames"
            aria-label="Search frames"
            value={query}
            onChange={(e) => useProfiler.setState({ query: e.target.value })}
          />
        )}
      </div>
      {snapshot.notice && (
        <div className={styles.notice} role="status">
          <Icon name="warning" size={13} className={styles.noticeIcon} />
          <span>{tx(snapshot.notice)}</span>
        </div>
      )}
      <div className={styles.body}>
        {tab === "flame" && <FlameGraph key={snapshot.id} profile={profile} query={query} />}
        {tab === "tree" && <CallTree key={snapshot.id} profile={profile} />}
        {tab === "methods" && (
          <MethodList key={snapshot.id} profile={profile} base={base?.profile ?? null} query={query} />
        )}
      </div>
    </div>
  );
}
