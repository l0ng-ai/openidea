import { useId } from "react";
import type { SwarmMember, SwarmPost } from "@/bindings";
import { formatMessage, useTx } from "@/platform/i18n";
import { T } from "@/ui";
import { SwarmAvatar } from "./SwarmAvatar";
import { useAgents } from "./store";
import { stateOfMember } from "./swarm";
import { workThreads, type TrackedItem } from "./swarmWork";
import styles from "./Swarm.module.css";

type Point = { x: number; y: number };
function hexCenters(count: number): Point[] {
  const points = [{ x: 0, y: 0 }];
  const directions = [
    [0, 1],
    [-1, 1],
    [-1, 0],
    [0, -1],
    [1, -1],
    [1, 0],
  ] as const;
  for (let ring = 1; points.length < count; ring++) {
    let q = ring,
      r = -ring;
    for (const [dq, dr] of directions)
      for (let n = 0; n < ring && points.length < count; n++) {
        points.push({ x: q * 138, y: (r + q / 2) * 159.4 });
        q += dq;
        r += dr;
      }
  }
  return points;
}

export function SwarmHive({
  items,
  current,
  onThread,
  recipients,
  members,
  onJump,
}: {
  items: TrackedItem[];
  current: SwarmPost;
  recipients: string[];
  members: SwarmMember[];
  onJump: (seq: number) => void;
  onThread: (name: string) => void;
}) {
  const tx = useTx();
  const tasks = useAgents((s) => s.tasks);
  const arrow = useId().replace(/[^\w-]/g, "") + "-wait";
  const memberByName = new Map(members.map((m) => [m.name, m]));
  const cellClass = (c: { owners: string[]; done: number; work: TrackedItem[] }) => {
    const states = c.owners
      .map((name) => memberByName.get(name))
      .filter((m): m is SwarmMember => Boolean(m))
      .map((m) => stateOfMember(m, tasks));
    if (states.some((s) => s === "needsInput" || s === "failed" || s === "limited")) return styles.hexAlert;
    if (tracked && c.work.length > 0 && c.done === c.work.length) return styles.hexDone;
    if (states.some((s) => s === "working" || s === "starting")) return styles.hexWorking;
    return styles.hex;
  };
  const tracked = items.length > 0;
  const groups = tracked
    ? workThreads(items).map((g) => ({ ...g, key: "thread:" + g.name, brief: 0 }))
    : members
        .filter((m) => m.name !== "coordinator" && m.briefSeq && m.briefSeq <= current.seq)
        .map((m) => ({
          key: "member:" + m.name,
          brief: m.briefSeq!,
          name: m.owns || m.name,
          work: [] as TrackedItem[],
          done: 0,
          owners: [m.name],
        }));
  const cells = [
    {
      key: "coordinator",
      brief: 0,
      name: tx("Coordinator"),
      work: items,
      done: items.filter((i) => i.state === "done").length,
      owners: ["coordinator"],
    },
    ...groups,
  ];
  const points = hexCenters(cells.length);
  const xmin = Math.min(...points.map((p) => p.x)) - 94,
    ymin = Math.min(...points.map((p) => p.y)) - 83;
  const width = Math.max(...points.map((p) => p.x)) + 94 - xmin,
    height = Math.max(...points.map((p) => p.y)) + 83 - ymin;
  const indices = (owner: string) =>
    owner === "coordinator" ? [0] : groups.flatMap((g, i) => (g.owners.includes(owner) ? [i + 1] : []));
  const edges = new Map<string, { from: number; to: number; waiting: boolean }>();
  function connect(from: number, to: number, waiting: boolean) {
    if (from !== to) edges.set([from, to, waiting].join(":"), { from, to, waiting });
  }
  groups.forEach((g, i) =>
    g.work.forEach((item) => {
      if (item.waitingOn && item.state !== "done") for (const to of indices(item.waitingOn)) connect(i + 1, to, true);
    }),
  );
  for (const from of indices(current.author))
    for (const member of recipients) for (const to of indices(member)) connect(from, to, false);
  return (
    <div className={styles.hive}>
      <svg width={width} height={height} viewBox={[xmin, ymin, width, height].join(" ")} aria-label={tx("Hive")}>
        <defs>
          <marker id={arrow} viewBox="0 0 8 8" refX="7" refY="4" markerWidth="5" markerHeight="5" orient="auto">
            <path className={styles.waitArrow} d="M0,0 L8,4 L0,8 Z" />
          </marker>
        </defs>
        {cells.map((c, i) => (
          <polygon
            key={c.key}
            transform={`translate(${points[i]!.x} ${points[i]!.y})`}
            className={cellClass(c)}
            points="-89,0 -44.5,-77 44.5,-77 89,0 44.5,77 -44.5,77"
          />
        ))}
        {[...edges.values()].map(({ from, to, waiting }) => {
          const a = points[from]!,
            b = points[to]!,
            length = Math.hypot(b.x - a.x, b.y - a.y);
          const offset = Math.min(67, length / 3);
          const dx = ((b.x - a.x) / length) * offset,
            dy = ((b.y - a.y) / length) * offset;
          return (
            <line
              key={[from, to, waiting].join(":")}
              x1={a.x + dx}
              y1={a.y + dy}
              x2={b.x - dx}
              y2={b.y - dy}
              className={waiting ? styles.waitEdge : styles.sentEdge}
              markerEnd={waiting ? `url(#${arrow})` : undefined}
            >
              <title>
                {cells[from]!.name} → {cells[to]!.name} · {tx(waiting ? "Waiting on" : "Message just sent")}
              </title>
            </line>
          );
        })}
        {cells.map((c, i) => {
          const content = (
            <>
              <strong>{c.name}</strong>
              {tracked && (
                <span>
                  {c.done}/{c.work.length}
                </span>
              )}
              <span className={styles.hexTeam}>
                {c.owners.slice(0, 3).map((name) => (
                  <SwarmAvatar key={name} name={name} />
                ))}
                {c.owners.length > 3 && "+" + (c.owners.length - 3)}
              </span>
              {i > 0 && <small>{c.owners.join(", ")}</small>}
            </>
          );
          return (
            <foreignObject key={c.key} x={points[i]!.x - 62} y={points[i]!.y - 57} width="124" height="114">
              {i === 0 ? (
                <div className={styles.hexLabel}>{content}</div>
              ) : (
                <button
                  type="button"
                  className={styles.hexLabel}
                  aria-label={
                    tracked
                      ? formatMessage(tx("Open thread {name}"), { name: c.name })
                      : formatMessage(tx("Show post #{seq} on board"), {
                          seq: c.brief,
                        })
                  }
                  onClick={() => (tracked ? onThread(c.name) : onJump(c.brief))}
                >
                  {content}
                </button>
              )}
            </foreignObject>
          );
        })}
      </svg>
      <div className={styles.legend}>
        <span>
          <i />
          <T>Tasks done</T>
        </span>
        <span>
          <i />
          <T>Message just sent</T>
        </span>
        <span>
          <i />
          <T>Waiting on</T>
        </span>
      </div>
    </div>
  );
}
