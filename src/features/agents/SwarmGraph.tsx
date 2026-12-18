import { useEffect, useId, useMemo, useRef, useLayoutEffect, useState } from "react";
import type { AgentSwarm, SwarmPost } from "@/bindings";
import { formatMessage, useTx } from "@/platform/i18n";
import { Button, Checkbox, EmptyState, IconButton, Select, Slider, T } from "@/ui";
import { usePaneShown } from "@/workbench/contributions";
import { SwarmHive } from "./SwarmHive";
import { workAt } from "./swarmWork";
import { formatDuration } from "./conversation";
import { mentionGraph } from "./swarmBoard";
import styles from "./Swarm.module.css";

type Point = { x: number; y: number };
const HALF_HEIGHT = 15;

// End each curve on the node boundary so the arrowhead stays visible in both directions.
function boundary(center: Point, toward: Point, halfWidth: number) {
  const dx = toward.x - center.x;
  const dy = toward.y - center.y;
  const t = 1 / Math.max(Math.abs(dx) / halfWidth, Math.abs(dy) / HALF_HEIGHT);
  return { x: center.x + dx * t, y: center.y + dy * t };
}

export function SwarmGraph({
  swarm,
  posts,
  onJump,
  onThread,
  onOpenMember,
}: {
  swarm: AgentSwarm;
  posts: readonly SwarmPost[];
  onThread: (name: string) => void;
  onJump: (seq: number) => void;
  onOpenMember?: (name: string) => void;
}) {
  const tx = useTx();
  const visible = usePaneShown();
  const arrow = useId().replace(/[^\w-]/g, "") + "-mention";
  const [cursor, setCursor] = useState<number | null>(null);
  const [playUntil, setPlayUntil] = useState<number | null>(null);
  const playing = playUntil != null;
  const [mode, setMode] = useState<"hive" | "mentions">("hive");
  const hive = mode === "hive";
  const [pacing, setPacing] = useState("even");
  const [speed, setSpeed] = useState("1");
  const [hideInactive, setHideInactive] = useState(false);
  const [expandAll, setExpandAll] = useState(false);
  const canvas = useRef<HTMLDivElement>(null);
  const [narrow, setNarrow] = useState(false);
  const hasPosts = posts.length > 0;
  useLayoutEffect(() => {
    const el = canvas.current;
    if (!el) return;
    const measure = () => setNarrow(el.clientWidth < 400);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, [hasPosts]);
  const end = posts.length;
  const index = Math.min(cursor ?? end, end);
  const current = posts[index - 1];
  const work = useMemo(() => workAt(posts, index), [posts, index]);
  const interval =
    pacing === "even" ? 1000 : Math.max(200, Math.min(10000, (posts[index]?.timeMs ?? 0) - (current?.timeMs ?? 0)));
  useEffect(() => {
    if (!visible || playUntil == null) return;
    const timer = window.setTimeout(
      () => {
        if (index + 1 >= playUntil) {
          setCursor(playUntil);
          setPlayUntil(null);
        } else setCursor(index + 1);
      },
      interval / Number(speed),
    );
    return () => window.clearTimeout(timer);
  }, [playUntil, index, speed, visible, interval]);

  const graph = useMemo(
    () => mentionGraph(swarm.members, posts, index, hive || expandAll),
    [swarm.members, posts, index, expandAll, hive],
  );
  const names = new Set(
    swarm.members
      .filter(
        (m) =>
          (cursor === null || (m.briefSeq ?? 0) <= (current?.seq ?? 0)) && (!hideInactive || graph.active.has(m.name)),
      )
      .map((m) => m.name),
  );
  for (const name of graph.active) names.add(name);
  const ordered = [...names];
  const radiusX = ordered.length <= 2 ? 0 : narrow ? 66 : Math.max(117, ordered.length * 26);
  const radiusY = ordered.length === 1 ? 0 : Math.max(62, ordered.length * (narrow ? 26 : 16));
  const width = radiusX * 2 + 168;
  const height = radiusY * 2 + 70;
  const positions = new Map(
    ordered.map((name, n) => {
      const angle = (2 * Math.PI * n) / ordered.length - Math.PI / 2;
      return [
        name,
        {
          x: width / 2 + radiusX * Math.cos(angle),
          y: height / 2 + radiusY * Math.sin(angle),
          halfWidth: Math.min(76, Math.max(34, name.length * 3.7 + 11)),
        },
      ];
    }),
  );
  const seek = (value: number | null) => {
    setPlayUntil(null);
    setCursor(value);
  };
  if (!current) return <EmptyState title="No posts yet." />;
  return (
    <div className={styles.graph}>
      <div className={styles.graphBar}>
        <IconButton size="small" icon="page-first" title="First post" disabled={index <= 1} onClick={() => seek(1)} />
        <IconButton
          size="small"
          icon="chevron-left"
          title="Previous post"
          disabled={index <= 1}
          onClick={() => seek(index - 1)}
        />
        <IconButton
          size="small"
          icon={playing ? "pause" : "run"}
          title={playing ? "Pause replay" : "Play posts"}
          disabled={end <= 1}
          onClick={() => {
            if (!playing && index >= end) setCursor(1);
            setPlayUntil(playing ? null : end);
          }}
        />
        <IconButton
          size="small"
          icon="chevron-right"
          title="Next post"
          disabled={index >= end}
          onClick={() => seek(index + 1)}
        />
        <Slider
          className={styles.timeline}
          aria-label="Post timeline"
          min={1}
          max={end}
          value={index}
          onChange={seek}
          disabled={end <= 1}
        />
        <Select
          className={styles.playbackSpeed}
          aria-label="Playback speed"
          variant="ghost"
          value={speed}
          onChange={setSpeed}
          options={["0.5", "1", "2"].map((value) => ({
            value,
            label: value + "×",
            verbatim: true,
          }))}
        />
        <Button
          size="small"
          aria-pressed={cursor === null}
          variant={cursor === null ? "secondary" : "ghost"}
          onClick={() => seek(null)}
        >
          <T>Live</T>
        </Button>
      </div>
      <div className={styles.graphOptions}>
        <span className={styles.muted}>
          {formatMessage(tx("{count} posts over {duration}"), {
            count: end,
            duration: formatDuration(Math.max(0, (posts[end - 1]?.timeMs ?? 0) - (posts[0]?.timeMs ?? 0))),
          })}
        </span>
        <Button size="small" aria-pressed={hive} variant={hive ? "secondary" : "ghost"} onClick={() => setMode("hive")}>
          <T>Hive</T>
        </Button>
        <Button
          size="small"
          aria-pressed={!hive}
          variant={!hive ? "secondary" : "ghost"}
          onClick={() => setMode("mentions")}
        >
          <T>Mentions</T>
        </Button>
        <Select
          aria-label="Replay pacing"
          value={pacing}
          onChange={setPacing}
          options={[
            { value: "even", label: "Even pacing" },
            { value: "relative", label: "Relative timing" },
          ]}
        />
        {!hive && (
          <>
            <Checkbox checked={hideInactive} onChange={setHideInactive} label="Hide inactive members" />
            <Checkbox checked={expandAll} onChange={setExpandAll} label="Expand @all" />
          </>
        )}
      </div>
      <div ref={canvas} className={styles.graphCanvas}>
        {hive ? (
          <SwarmHive
            members={swarm.members}
            onJump={onJump}
            items={work}
            current={current}
            onThread={onThread}
            recipients={graph.lastRecipients}
          />
        ) : (
          <svg
            viewBox={`0 0 ${width} ${height}`}
            width={width}
            height={height}
            role="img"
            aria-label={tx("Member mentions")}
          >
            <title>{tx("Member mentions")}</title>
            <desc>{graph.edges.map((edge) => `${edge.from} → ${edge.to} (${edge.count})`).join(", ")}</desc>
            <defs>
              <marker
                id={arrow}
                viewBox="0 0 8 8"
                refX="7"
                refY="4"
                markerWidth="8"
                markerHeight="8"
                markerUnits="userSpaceOnUse"
                orient="auto"
              >
                <path className={styles.arrow} d="M0,0 L8,4 L0,8 Z" />
              </marker>
            </defs>
            {graph.edges.map(({ from, to, count }) => {
              const a = positions.get(from)!,
                b = positions.get(to)!;
              const dx = b.x - a.x,
                dy = b.y - a.y;
              const bend = Math.min(0.22, 45 / Math.hypot(dx, dy));
              const control = {
                x: (a.x + b.x) / 2 - dy * bend,
                y: (a.y + b.y) / 2 + dx * bend,
              };
              const start = boundary(a, control, a.halfWidth),
                stop = boundary(b, control, b.halfWidth);
              return (
                <g key={from + ":" + to}>
                  <title>
                    {from} → {to} ({count})
                  </title>
                  <path
                    className={styles.edge}
                    strokeWidth={1 + Math.min(4, Math.log2(count))}
                    markerEnd={`url(#${arrow})`}
                    d={`M${start.x},${start.y} Q${control.x},${control.y} ${stop.x},${stop.y}`}
                  />
                  <text
                    className={styles.edgeCount}
                    x={(start.x + 2 * control.x + stop.x) / 4}
                    y={(start.y + 2 * control.y + stop.y) / 4}
                  >
                    {count}
                  </text>
                </g>
              );
            })}
            {ordered.map((name) => {
              const node = positions.get(name)!;
              const clickable = Boolean(onOpenMember && swarm.members.some((m) => m.name === name && m.task));
              return (
                <g
                  key={name}
                  transform={`translate(${node.x} ${node.y})`}
                  className={
                    (name === current.author ? styles.currentNode : styles.node) +
                    (clickable ? " " + styles.clickableNode : "")
                  }
                  role={clickable ? "button" : undefined}
                  tabIndex={clickable ? 0 : undefined}
                  aria-label={
                    clickable ? formatMessage(tx("Open conversation with {member}"), { member: name }) : undefined
                  }
                  onClick={clickable ? () => onOpenMember?.(name) : undefined}
                  onKeyDown={
                    clickable
                      ? (e) => {
                          if (e.key === "Enter" || e.key === " ") {
                            e.preventDefault();
                            onOpenMember?.(name);
                          }
                        }
                      : undefined
                  }
                >
                  <title>{name}</title>
                  <rect
                    x={-node.halfWidth}
                    y={-HALF_HEIGHT}
                    width={2 * node.halfWidth}
                    height={2 * HALF_HEIGHT}
                    rx="5"
                  />
                  <text dy=".35em">{name.length > 17 ? name.slice(0, 16) + "…" : name}</text>
                </g>
              );
            })}
          </svg>
        )}
      </div>
      <button
        type="button"
        className={styles.graphPost}
        onClick={() => onJump(current.seq)}
        aria-label={formatMessage(tx("Show post #{seq} on board"), {
          seq: current.seq,
        })}
      >
        <span className={styles.seq}>#{current.seq}</span>
        <strong>{current.author}</strong>
        <span>{current.text}</span>
      </button>
    </div>
  );
}
