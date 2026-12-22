/** One All Changes comparison per root, shared by the branch widget and the open review. */
import { create } from "zustand";
import type { RequestId, ReviewSummary } from "@/bindings";
import { call, commands, isCancelled, isTauri, nextRequestId } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { useRemote } from "@/platform/remote";
import { useVcs } from "./store";

export interface ReviewRoot {
  repo: string;
  base: string | null;
  unavailable: boolean;
  summary?: ReviewSummary;
  error?: unknown;
  loading: boolean;
}

interface Reviews {
  project: string;
  roots: ReviewRoot[];
  open: boolean;
}

export const useReviews = create<Reviews>(() => ({ project: "", roots: [], open: false }));
export const reviewCount = ({ roots }: Reviews) => roots.reduce((n, r) => n + (r.summary?.total ?? 0), 0);

// A page of counts must not tie up Git when a selected comparison needs its files.
const foreground = new Set<() => void>();
const backgroundReads = new Set<() => void>();
let running = 0;
function drain() {
  while (running < 4) {
    const next = foreground.values().next().value ?? backgroundReads.values().next().value;
    if (!next) return;
    next();
  }
}

export function requestReview<T>(
  read: (id: RequestId) => Promise<T>,
  done: (value: T) => void,
  fail: (error: unknown) => void,
  background = false,
) {
  let request: RequestId | undefined;
  const queue = background ? backgroundReads : foreground;
  const run = () => {
    queue.delete(run);
    const id = nextRequestId();
    request = id;
    running++;
    void read(id)
      .then(
        (value) => {
          if (request === id) done(value);
        },
        (error) => {
          if (request === id && !isCancelled(error)) fail(error);
        },
      )
      .finally(() => {
        request = undefined;
        running--;
        drain();
      });
  };
  queue.add(run);
  drain();
  return () => {
    queue.delete(run);
    if (request !== undefined) void commands.cancelRequest(request).catch(() => undefined);
    request = undefined;
  };
}

const pending = new Map<string, () => void>();
export function reviewStorageKey(repo: string, item: "Base" | "Viewed") {
  return "openidea.vcs.review" + item + ":" + JSON.stringify([useRemote.getState().session?.target ?? null, repo]);
}

function loadBase(repo: string) {
  try {
    return localStorage.getItem(reviewStorageKey(repo, "Base"));
  } catch {
    return null;
  }
}

export function refreshReview(repo: string, base?: string) {
  const { roots, open } = useReviews.getState();
  const root = roots.find((r) => r.repo === repo);
  if (!root || root.unavailable) return;
  if (base !== undefined) {
    try {
      localStorage.setItem(reviewStorageKey(repo, "Base"), base);
    } catch {
      // Keep the choice in this window when storage is unavailable.
    }
  }
  refreshRoot(root, open, base);
}

function refreshRoot(root: ReviewRoot, open: boolean, base?: string | null) {
  const { repo } = root;
  pending.get(repo)?.();
  const change = (patch: Partial<ReviewRoot>) =>
    useReviews.setState((s) => ({ roots: s.roots.map((r) => (r.repo === repo ? { ...r, ...patch } : r)) }));
  const target = { kind: "all", base: base === undefined ? root.base : base } as const;
  change({
    base: target.base,
    loading: true,
    error: undefined,
    summary: base === undefined ? root.summary : undefined,
  });
  const finish = (patch: Partial<ReviewRoot>) => {
    pending.delete(repo);
    change({ ...patch, loading: false });
  };
  pending.set(
    repo,
    requestReview(
      (id) => call(commands.vcsReviewSummary(repo, target, open ? "files" : "count", id)),
      (summary) => finish({ summary }),
      (error) => finish({ error, summary: undefined }),
      !open || base === undefined,
    ),
  );
}

export function openReview() {
  useReviews.setState({ open: true });
  for (const root of useReviews.getState().roots) if (!root.summary?.files) refreshReview(root.repo);
  return () => {
    useReviews.setState((s) => ({
      open: false,
      roots: s.roots.map((root) => (root.summary ? { ...root, summary: { ...root.summary, files: null } } : root)),
    }));
    for (const root of useReviews.getState().roots) if (root.loading) refreshReview(root.repo);
  };
}

export function installReview() {
  const sync = () => {
    const { project } = useProject.getState();
    const { roots, unavailableRoots, kinds } = useVcs.getState();
    const prev = useReviews.getState();
    const scope =
      project && isTauri() ? JSON.stringify([useRemote.getState().session?.target ?? null, project.root]) : "";
    const next: ReviewRoot[] = [];
    for (const repo of scope ? [...roots, ...unavailableRoots] : []) {
      if ((kinds[repo] ?? "git") !== "git") continue;
      const unavailable = unavailableRoots.includes(repo);
      const current =
        prev.project === scope && prev.roots.find((r) => r.repo === repo && r.unavailable === unavailable);
      next.push(current || { repo, unavailable, base: loadBase(repo), loading: false });
    }
    if (prev.project === scope && next.length === prev.roots.length && next.every((r, i) => r === prev.roots[i]))
      return;
    for (const r of prev.roots)
      if (!next.includes(r)) {
        pending.get(r.repo)?.();
        pending.delete(r.repo);
      }
    useReviews.setState({ project: scope, roots: next });
    for (const r of next) if (!prev.roots.includes(r)) refreshReview(r.repo);
  };
  sync();
  const syncBase = (event: StorageEvent) => {
    const { roots, open } = useReviews.getState();
    for (const root of roots) {
      if (root.unavailable || (event.key !== null && event.key !== reviewStorageKey(root.repo, "Base"))) continue;
      const base = loadBase(root.repo);
      if (base !== root.base) refreshRoot(root, open, base);
    }
  };
  window.addEventListener("storage", syncBase);
  const off = [
    useProject.subscribe(sync),
    useRemote.subscribe(sync),
    useVcs.subscribe((s, p) => {
      if (s.roots !== p.roots || s.unavailableRoots !== p.unavailableRoots || s.kinds !== p.kinds) sync();
      if (s.version !== p.version) for (const repo of s.refreshedRoots) refreshReview(repo);
    }),
  ];
  return () => {
    window.removeEventListener("storage", syncBase);
    off.forEach((fn) => fn());
    pending.forEach((cancel) => cancel());
    pending.clear();
    useReviews.setState({ roots: [], project: "" });
  };
}
