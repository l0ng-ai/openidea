import type { SwarmPost, SwarmWorkItem, SwarmWorkState } from "@/bindings";

export const workLabels: Record<SwarmWorkState, string> = {
  planned: "Planned",
  running: "Running",
  inReview: "In review",
  blocked: "Blocked",
  done: "Done",
};

export function workAt(posts: readonly SwarmPost[], count = posts.length) {
  const items = new Map<string, SwarmWorkItem & { seq: number }>();
  for (const post of posts.slice(0, count)) {
    for (const item of post.workItems ?? []) items.set(item.id, { ...item, seq: post.seq });
  }
  return [...items.values()];
}

export type TrackedItem = ReturnType<typeof workAt>[number];

export function workThreads(items: TrackedItem[]) {
  const groups = new Map<string, TrackedItem[]>();
  for (const item of items) {
    const group = groups.get(item.thread);
    if (group) group.push(item);
    else groups.set(item.thread, [item]);
  }
  return [...groups].map(([name, work]) => ({
    name,
    work,
    done: work.filter((i) => i.state === "done").length,
    owners: [...new Set(work.map((i) => i.owner))],
    latest: work.reduce((a, b) => (a.seq > b.seq ? a : b)),
  }));
}
