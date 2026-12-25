import { useEffect, useMemo, useState } from "react";
import type { AgentSwarm, SwarmPost } from "@/bindings";
import { formatMessage, useTx } from "@/platform/i18n";
import { Button, T } from "@/ui";
import { firstEntry } from "./historyPage";
import { loadEntries, openTask, useAgents } from "./store";
import { stateOfMember } from "./swarm";
import { SwarmAvatar } from "./SwarmAvatar";
import { workAt, workLabels, workThreads, type TrackedItem } from "./swarmWork";
import styles from "./Swarm.module.css";

function WorkRow({ item, onJump }: { item: TrackedItem; onJump: (seq: number) => void }) {
  return (
    <button type="button" className={styles.workRow} onClick={() => onJump(item.seq)}>
      <span className={styles.workDescription}>
        <strong>{item.title}</strong>
        {item.summary && <span>{item.summary}</span>}
      </span>
      <span className={styles.workState} data-state={item.state}>
        <T>{workLabels[item.state]}</T>
      </span>
      <span className={styles.owner}>
        <SwarmAvatar name={item.owner} />
        {item.owner}
      </span>
      {item.waitingOn && (
        <small className={styles.workWait}>
          <T>Waiting on</T> @{item.waitingOn}
        </small>
      )}
    </button>
  );
}

export function SwarmOverview({
  swarm,
  posts,
  onJump,
  thread,
  onThread,
}: {
  swarm: AgentSwarm;
  posts: readonly SwarmPost[];
  onJump: (seq: number) => void;
  thread: string | null;
  onThread: (name: string | null) => void;
}) {
  const tx = useTx();
  const [owner, setOwner] = useState("");
  const tasks = useAgents((s) => s.tasks);
  const entries = useAgents((s) => s.entries.get(swarm.coordinator));
  useEffect(() => {
    if (!entries) void loadEntries(swarm.coordinator);
  }, [entries, swarm.coordinator]);
  const prompt = firstEntry(entries) ? undefined : entries?.find((e) => e.type === "user")?.text;
  const all = useMemo(() => workAt(posts), [posts]);
  const items = owner ? all.filter((i) => i.owner === owner) : all;
  const threads = workThreads(items);
  const done = items.filter((i) => i.state === "done");
  const openThreads = threads.filter((t) => t.done < t.work.length).length;
  const open = items.filter((i) => i.state !== "done");
  const team = swarm.members.filter((m) => !m.removed || all.some((i) => i.owner === m.name));
  const worker = team.find((m) => m.name === (owner || "coordinator"));
  const reports = useMemo(() => new Map(posts.filter((p) => !p.workItems?.length).map((p) => [p.author, p])), [posts]);
  return (
    <div className={styles.overview}>
      <section className={styles.goalCard}>
        <h3>
          <T>Goal</T>
        </h3>
        <strong>{swarm.title}</strong>
        {prompt && prompt !== swarm.title && <p>{prompt}</p>}
      </section>
      {items.length > 0 && (
        <>
          {open.length > 0 && (
            <section className={styles.workCard}>
              <h3>
                <T>Open tasks</T> <small>{open.length}</small>
              </h3>
              {open.map((i) => (
                <WorkRow key={i.id} item={i} onJump={onJump} />
              ))}
            </section>
          )}
          <details className={styles.workCard}>
            <summary>
              {formatMessage(tx("{done} of {total} tasks done"), {
                done: done.length,
                total: items.length,
              })}
              <small>
                {formatMessage(tx("{count} in review"), {
                  count: items.filter((i) => i.state === "inReview").length,
                })}{" "}
                ·{" "}
                {openThreads === 1
                  ? tx("1 open thread")
                  : formatMessage(tx("{count} open threads"), { count: openThreads })}
              </small>
            </summary>
            {done.map((i) => (
              <WorkRow key={i.id} item={i} onJump={onJump} />
            ))}
          </details>
          <section>
            <h3>
              <T>Threads</T>
            </h3>
            {threads.map((t) => (
              <section className={styles.threadCard} key={t.name}>
                <button
                  type="button"
                  aria-expanded={thread === t.name}
                  onClick={() => onThread(thread === t.name ? null : t.name)}
                >
                  <strong>{t.name}</strong>
                  <progress max={t.work.length} value={t.done} />
                  <span>
                    {t.done}/{t.work.length}
                  </span>
                </button>
                {t.latest.summary && <p>{t.latest.summary}</p>}
                {thread === t.name && t.work.map((i) => <WorkRow key={i.id} item={i} onJump={onJump} />)}
              </section>
            ))}
          </section>
        </>
      )}
      {!items.length && (
        <section>
          <h3>
            <T>Assignments</T>
          </h3>
          {team
            .filter((m) => m.name !== "coordinator" && (!owner || m.name === owner))
            .map((m) => (
              <div key={m.name} className={styles.assignment}>
                <SwarmAvatar name={m.name} />
                <div>
                  <strong>{m.name}</strong>
                  <p>{m.owns || posts.find((p) => p.seq === m.briefSeq)?.text}</p>
                </div>
              </div>
            ))}
          <p className={styles.muted}>
            <T>No tracked tasks yet.</T>
          </p>
        </section>
      )}
      <section>
        <h3>
          <T>The team</T>
        </h3>
        {worker && (
          <div className={styles.assignment}>
            <SwarmAvatar name={worker.name} />
            <div className={styles.assignmentBody}>
              <div className={styles.assignmentHead}>
                <strong>{worker.name}</strong>
                <span className={styles.statusDot} data-state={stateOfMember(worker, tasks)} />
                <span className={styles.spacer} />
                {worker.task && (
                  <Button size="small" variant="ghost" onClick={() => worker.task && openTask(worker.task)}>
                    <T>Open Conversation</T>
                  </Button>
                )}
              </div>
              <p>{reports.get(worker.name)?.text ?? worker.owns}</p>
            </div>
          </div>
        )}
        <div className={styles.team}>
          <button type="button" aria-pressed={!owner} onClick={() => setOwner("")}>
            <T>All</T>
          </button>
          {team.map((m) => (
            <button type="button" key={m.name} aria-pressed={owner === m.name} onClick={() => setOwner(m.name)}>
              <SwarmAvatar name={m.name} />
              <span className={styles.statusDot} data-state={stateOfMember(m, tasks)} />
              {m.name}
            </button>
          ))}
        </div>
      </section>
    </div>
  );
}
