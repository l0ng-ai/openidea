/**
 * Shared GitHub PR/Issue metadata cache, state icons, URL parser, and IDE-native opener
 * used by both SessionAssets and inline Markdown entity pills.
 */
import { executeAction, getAction, isActionEnabled } from "@/platform/actions";
import { call, commands } from "@/platform/ipc";
import { openExternalUrl } from "@/platform/openUrl";
import type { IconName } from "@/ui";
import type { IssueAssetState, PullRequestAssetState, RemoteItemMeta } from "./sessionAssetsModel";

const MAX_GH_META = 500;
/**
 * How long a cached PR/issue state stays fresh. Live PR states flip outside the
 * IDE (marked ready, merged on GitHub), so inline pills must re-check stale
 * entries instead of showing the first-seen icon forever (issue #8749).
 */
const GH_META_TTL_MS = 60_000;
/** Shared per-process cache so repeated renders/tabs never re-query `gh api` for the same PR or issue. */
const ghMetaCache = new Map<string, Promise<RemoteItemMeta | null>>();
const ghResolvedMeta = new Map<string, RemoteItemMeta | null>();
const ghResolvedAt = new Map<string, number>();

export function snapshotResolvedMeta(): Map<string, RemoteItemMeta> {
  const map = new Map<string, RemoteItemMeta>();
  for (const [k, v] of ghResolvedMeta) {
    if (v) map.set(k, v);
  }
  return map;
}

export function getResolvedMeta(cacheKey: string): RemoteItemMeta | null | undefined {
  return ghResolvedMeta.get(cacheKey);
}

/**
 * True when the cached entry is missing or older than the TTL, i.e. the pill
 * should trigger a fresh fetch instead of trusting the first-seen state.
 */
export function isStaleMeta(cacheKey: string, now: number = Date.now()): boolean {
  const resolvedAt = ghResolvedAt.get(cacheKey);
  if (resolvedAt === undefined) return true;
  return now - resolvedAt >= GH_META_TTL_MS;
}

export function resetGithubMetaCacheForTests() {
  ghMetaCache.clear();
  ghResolvedMeta.clear();
  ghResolvedAt.clear();
}

export function parseGhItemResponse(raw: string, kind: "pr" | "issue"): RemoteItemMeta | null {
  try {
    const data = JSON.parse(raw) as Record<string, unknown>;
    const title = typeof data.title === "string" ? data.title.trim() : undefined;
    if (kind === "pr") {
      const merged = data.merged === true || (typeof data.merged_at === "string" && data.merged_at.length > 0);
      const draft = data.draft === true;
      const rawState = typeof data.state === "string" ? data.state.toLowerCase() : "";
      const state: PullRequestAssetState | undefined = merged
        ? "merged"
        : draft
          ? "draft"
          : rawState === "closed"
            ? "closed"
            : rawState === "open"
              ? "open"
              : undefined;
      return title || state ? { title, state } : null;
    }
    const rawState = typeof data.state === "string" ? data.state.toLowerCase() : "";
    const state: IssueAssetState | undefined =
      rawState === "closed" ? "closed" : rawState === "open" ? "open" : undefined;
    return title || state ? { title, state } : null;
  } catch {
    return null;
  }
}

export function fetchGithubMeta(
  repoRoot: string | null,
  cacheKey: string,
  githubRepo: string,
  kind: "pr" | "issue",
  number: number,
): Promise<RemoteItemMeta | null> {
  // A stale entry's cached promise is dropped so the fresh probe actually
  // goes out; otherwise Markdown's TTL re-check would just await the old
  // first-seen result forever (issue #8749).
  if (isStaleMeta(cacheKey)) {
    ghMetaCache.delete(cacheKey);
  }
  const existing = ghMetaCache.get(cacheKey);
  if (existing) return existing;
  const segment = kind === "pr" ? "pulls" : "issues";
  const req = call(
    commands.ghApi(repoRoot, {
      method: "GET",
      endpoint: `repos/${githubRepo}/${segment}/${number}`,
      body: null,
      paginate: false,
      host: null,
    }),
  )
    .then((text) => parseGhItemResponse(text, kind))
    .catch(() => null)
    .then((meta) => {
      if (ghMetaCache.get(cacheKey) === req) {
        ghResolvedMeta.set(cacheKey, meta);
        ghResolvedAt.set(cacheKey, Date.now());
      }
      return meta;
    });
  if (ghMetaCache.size >= MAX_GH_META) {
    const oldest = ghMetaCache.keys().next().value!;
    ghMetaCache.delete(oldest);
    ghResolvedMeta.delete(oldest);
    ghResolvedAt.delete(oldest);
  }
  ghMetaCache.set(cacheKey, req);
  return req;
}

export function prIcon(state: PullRequestAssetState): IconName {
  switch (state) {
    case "merged":
      return "github-pr-merged";
    case "closed":
      return "github-pr-closed";
    case "draft":
      return "github-pr-draft";
    case "open":
      return "github-pr-open";
  }
}

export function issueIcon(state: IssueAssetState | undefined): IconName {
  return state === "closed" ? "issue-closed" : "issue-open";
}

export interface ParsedGithubItemUrl {
  kind: "pr" | "issue";
  ownerRepo: string;
  repo: string;
  number: number;
  cacheKey: string;
}

/** Recognizes GitHub PR and Issue URLs (`https://github.com/owner/repo/pull/123` or `/issues/456`). */
export function parseGithubItemUrl(rawUrl: string): ParsedGithubItemUrl | null {
  try {
    const u = new URL(rawUrl);
    if (u.protocol !== "https:" && u.protocol !== "http:") return null;
    if (u.hostname.toLowerCase() !== "github.com") return null;
    const m = /^\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/(pull|issues)\/(\d+)(?:\/|$)/.exec(u.pathname);
    if (!m) return null;
    const owner = m[1]!;
    const repo = m[2]!;
    const kind = m[3] === "pull" ? "pr" : "issue";
    const number = Number(m[4]);
    if (!Number.isSafeInteger(number) || number <= 0) return null;
    const ownerRepo = `${owner}/${repo}`;
    return {
      kind,
      ownerRepo,
      repo,
      number,
      cacheKey: `${kind}:github.com/${ownerRepo.toLowerCase()}#${number}`,
    };
  } catch {
    return null;
  }
}

/** Whether `rawUrl` points to the root PR/Issue page that OpenIDEA's native view can represent. */
export function isNativeGithubItemUrl(rawUrl: string): boolean {
  try {
    const u = new URL(rawUrl);
    if (u.protocol !== "https:" && u.protocol !== "http:") return false;
    if (u.hostname.toLowerCase() !== "github.com") return false;
    if (u.search || u.hash) return false;
    return /^\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/(pull|issues)\/(\d+)\/?$/.test(u.pathname);
  } catch {
    return false;
  }
}

/**
 * Opens a PR or Issue in OpenIDEA's built-in GitHub view when it belongs to the current
 * repository, GitHub is connected, and the URL has no deep-link subpath/query/fragment;
 * falls back to the external browser otherwise.
 */
export function openGithubItem(
  item: { kind: "pr" | "issue"; number: number; ownerRepo: string | null; url: string },
  currentOwnerRepo: string | null,
) {
  const sameRepo =
    !!item.ownerRepo && !!currentOwnerRepo && item.ownerRepo.toLowerCase() === currentOwnerRepo.toLowerCase();
  if (sameRepo && isNativeGithubItemUrl(item.url)) {
    const action = getAction(item.kind === "pr" ? "github.pullRequest.show" : "github.issue.show");
    if (action && isActionEnabled(action)) {
      const arg = item.kind === "issue" ? { number: item.number, fallbackUrl: item.url } : item.number;
      void executeAction(action.id, arg).then((ran) => {
        if (!ran) void openExternalUrl(item.url);
      });
      return;
    }
  }
  void openExternalUrl(item.url);
}
