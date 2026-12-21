/**
 * Extracts and normalizes a session's relevant Pull Requests, created Issues, References
 * (Issues, Commits, Discussions), and Artifacts (Websites, Files) from the task's
 * conversation entries and live Git/GitHub metadata.
 */
import type { AgentEntry, AgentTask, PullRequestSummary } from "@/bindings";
import { parseArgs } from "@/platform/commandLine";
import { isAbsolutePath } from "@/platform/paths";
import { basename } from "@/platform/project";
import { expandHomePath, fileHref, pathLink } from "./conversation";
import { fencedBlocks, messageTokens, parseMention, resolveTyped } from "./composerModel";
import { ownerRepoRoot } from "./originRemote";

export type PullRequestAssetState = "open" | "merged" | "closed" | "draft";
export type IssueAssetState = "open" | "closed";

export interface RemoteItemMeta {
  title?: string;
  state?: PullRequestAssetState | IssueAssetState;
}

export interface SessionPullRequest {
  key: string;
  host: string;
  repo: string;
  number: number;
  idLabel: string;
  title: string;
  state: PullRequestAssetState;
  url: string;
  /** `"owner/repo"` when hosted on `github.com` (eligible for `gh api` enrichment). */
  githubRepo: string | null;
  hasExplicitTitle: boolean;
  hasExplicitState: boolean;
}

export interface SessionIssue {
  key: string;
  host: string;
  repo: string;
  number: number | null;
  idLabel: string;
  title: string;
  state: IssueAssetState;
  url: string;
  githubRepo: string | null;
  hasExplicitTitle: boolean;
  hasExplicitState: boolean;
}

export type SessionReferenceKind = "issue" | "commit" | "discussion";

export interface SessionReference {
  key: string;
  kind: SessionReferenceKind;
  idLabel: string;
  title: string;
  state?: IssueAssetState;
  url: string;
  repo: string;
  githubIssue?: { repo: string; number: number };
  hasExplicitTitle: boolean;
  hasExplicitState: boolean;
}

export type SessionArtifact =
  | {
      key: string;
      kind: "website";
      title: string;
      url: string;
    }
  | {
      key: string;
      kind: "file";
      name: string;
      path: string;
      rel: string | null;
      externalBinary: boolean;
    };

export interface SessionAssetsData {
  pullRequests: SessionPullRequest[];
  createdIssues: SessionIssue[];
  references: SessionReference[];
  artifacts: SessionArtifact[];
}

export interface ParsedRemote {
  host: string;
  repo: string;
  kind: "github" | "gitlab" | "other";
}

const DISMISSED_ASSETS_KEY = "openidea.agents.dismissedAssets.v1";

function loadAllDismissed(): Record<string, string[]> {
  try {
    const raw = globalThis.localStorage?.getItem(DISMISSED_ASSETS_KEY);
    const parsed: unknown = raw ? JSON.parse(raw) : null;
    if (!parsed || typeof parsed !== "object") return {};
    return parsed as Record<string, string[]>;
  } catch {
    return {};
  }
}

export function loadTaskDismissed(taskId: string): Set<string> {
  const list = loadAllDismissed()[taskId];
  return new Set(Array.isArray(list) ? list.filter((x): x is string => typeof x === "string") : []);
}

export function saveTaskDismissed(taskId: string, keys: ReadonlySet<string>) {
  try {
    const all = loadAllDismissed();
    if (keys.size === 0) delete all[taskId];
    else all[taskId] = [...keys];
    globalThis.localStorage?.setItem(DISMISSED_ASSETS_KEY, JSON.stringify(all));
  } catch {
    /* storage unavailable */
  }
}

export function clearDismissedAssets(taskId: string) {
  saveTaskDismissed(taskId, new Set());
}

const DEFAULT_BRANCHES = new Set(["main", "master", "develop", "dev", "trunk", "head"]);

/** True when `branch` is a feature/topic branch worth checking for an associated PR. */
export function isFeatureBranch(branch: string | null | undefined): branch is string {
  if (!branch) return false;
  const clean = branch.trim();
  if (!clean || DEFAULT_BRANCHES.has(clean.toLowerCase())) return false;
  // Detached SHA.
  if (/^[0-9a-f]{7,40}$/i.test(clean)) return false;
  return true;
}

/**
 * Parses a git remote URL (`https://github.com/o/r.git`, `git@github.com:o/r.git`,
 * SSH aliases like `git@github-personal:o/r.git`, or `ssh://git@host/o/r.git`).
 */
export function parseRemoteCoordinates(remoteUrl: string | null | undefined): ParsedRemote | null {
  const raw = remoteUrl?.trim();
  if (!raw) return null;
  let host = "";
  let path = "";
  const scp = /^(?:[^@/\s]+@)?([^:/\s]+):([^\s]+)$/.exec(raw);
  if (scp && !raw.includes("://")) {
    host = scp[1]!;
    path = scp[2]!;
  } else {
    try {
      const parsed = new URL(raw);
      host = parsed.hostname;
      path = parsed.pathname.replace(/^\/+/, "");
    } catch {
      return null;
    }
  }
  path = path.replace(/\.git$/i, "").replace(/\/+$/, "");
  if (!host || !path || !path.includes("/")) return null;
  const lowerHost = host.toLowerCase();
  const kind = lowerHost.includes("github") ? "github" : lowerHost.includes("gitlab") ? "gitlab" : "other";
  const normalizedHost =
    kind === "github" && !lowerHost.includes(".")
      ? "github.com"
      : kind === "github" && /^github[-_]/.test(lowerHost)
        ? "github.com"
        : kind === "gitlab" && /^gitlab[-_]/.test(lowerHost)
          ? "gitlab.com"
          : lowerHost;
  return { host: normalizedHost, repo: path, kind };
}

/** Strips fenced code blocks from Markdown text so example URLs in code snippets aren't treated as assets. */
export function stripFencedCode(text: string): string {
  const lines = text.split("\n");
  const blocks = fencedBlocks(lines);
  if (!blocks.length) return text;
  const keep = lines.slice();
  for (const b of blocks) {
    const end = b.close ?? lines.length - 1;
    for (let i = b.open; i <= end; i++) keep[i] = "";
  }
  return keep.join("\n");
}

/** Strips trailing sentence punctuation from a matched URL while keeping balanced `(...)`. */
export function cleanMatchedUrl(raw: string): string {
  let url = raw.trim();
  while (url.length > 0) {
    const last = url[url.length - 1]!;
    if (last === ")") {
      const opens = [...url].filter((c) => c === "(").length;
      const closes = [...url].filter((c) => c === ")").length;
      if (closes <= opens) break;
      url = url.slice(0, -1);
      continue;
    }
    if (last === "]") {
      const opens = [...url].filter((c) => c === "[").length;
      const closes = [...url].filter((c) => c === "]").length;
      if (closes <= opens) break;
      url = url.slice(0, -1);
      continue;
    }
    if (/[.,;:!?>'"`}]/.test(last)) {
      url = url.slice(0, -1);
      continue;
    }
    break;
  }
  return url;
}

interface ExtractedLink {
  url: string;
  label: string | null;
}

/** Extracts `[label](url)` links and bare `http(s)://...` URLs from text, in appearance order. */
export function extractLinks(text: string): ExtractedLink[] {
  const out: ExtractedLink[] = [];
  const markdownSpans: Array<[number, number]> = [];
  const mdRe = /\[([^\][\n]{1,300})\]\(\s*(https?:\/\/[^\s<>)]+(?:\([^\s<>()]*\)[^\s<>)]*)*)\s*\)/g;
  for (const m of text.matchAll(mdRe)) {
    const start = m.index ?? 0;
    markdownSpans.push([start, start + m[0].length]);
    const label = m[1]!.replace(/[`*_~]/g, "").trim();
    const url = cleanMatchedUrl(m[2]!);
    if (url) out.push({ url, label: label || null });
  }
  const insideMarkdown = (idx: number) => markdownSpans.some(([s, e]) => idx >= s && idx < e);
  const bareRe = /https?:\/\/[^\s<>[\]"'`]+/g;
  for (const m of text.matchAll(bareRe)) {
    const idx = m.index ?? 0;
    if (insideMarkdown(idx)) continue;
    const url = cleanMatchedUrl(m[0]);
    if (url) out.push({ url, label: null });
  }
  return out;
}

type ClassifiedUrl =
  | {
      kind: "pr";
      key: string;
      host: string;
      repo: string;
      number: number;
      idLabel: string;
      url: string;
      githubRepo: string | null;
    }
  | {
      kind: "issue";
      key: string;
      host: string;
      repo: string;
      number: number | null;
      idLabel: string;
      url: string;
      githubRepo: string | null;
      fallbackTitle?: string;
    }
  | {
      kind: "discussion";
      key: string;
      repo: string;
      idLabel: string;
      url: string;
    }
  | {
      kind: "commit";
      key: string;
      repo: string;
      idLabel: string;
      url: string;
    }
  | {
      kind: "website";
      key: string;
      url: string;
      fallbackTitle: string;
    }
  | null;

const NOISE_HOSTS = new Set([
  "www.w3.org",
  "w3.org",
  "schemas.microsoft.com",
  "schemas.openxmlformats.org",
  "json-schema.org",
  "json.schemastore.org",
  "schemastore.org",
  "avatars.githubusercontent.com",
  "user-images.githubusercontent.com",
  "camo.githubusercontent.com",
  "raw.githubusercontent.com",
  "objects.githubusercontent.com",
  "img.shields.io",
  "shields.io",
  "badge.fury.io",
  "registry.npmjs.org",
  "crates.io",
  "static.crates.io",
  "pypi.org",
  "files.pythonhosted.org",
  "api.github.com",
  "uploads.github.com",
]);

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "0.0.0.0", "::1", "[::1]"]);

const DASHBOARD_HOST_PATTERNS = [
  /datadoghq\./i,
  /dataexplorer\.azure\.com$/i,
  /portal\.azure\.com$/i,
  /grafana/i,
  /kibana/i,
  /sentry\.io$/i,
  /honeycomb\.io$/i,
  /newrelic\.com$/i,
  /docs\.google\.com$/i,
  /notion\.so$/i,
  /notion\.site$/i,
  /figma\.com$/i,
  /confluence/i,
  /sharepoint\.com$/i,
  /slack\.com$/i,
  /linear\.app$/i,
];

function isDashboardOrDocUrl(url: string | URL): boolean {
  try {
    const { hostname } = typeof url === "string" ? new URL(url) : url;
    return DASHBOARD_HOST_PATTERNS.some((re) => re.test(hostname));
  } catch {
    return false; // not a URL
  }
}

function formatWebsiteTitle(u: URL): string {
  const host = u.hostname.replace(/^www\./i, "");
  const path = u.pathname.replace(/\/+$/, "");
  if (/datadoghq\./i.test(host)) {
    const dash = /^\/dashboard\/([^/?#]+)(?:\/([^/?#]+))?/.exec(path);
    if (dash) {
      const id = dash[1]!;
      const slug = dash[2] ? decodeURIComponent(dash[2]).replace(/[-_]+/g, " ").trim() : "";
      return slug ? `Datadog Dashboard: ${slug} (${id})` : `Datadog Dashboard (${id})`;
    }
    const nb = /^\/notebook\/(\d+)(?:\/([^/?#]+))?/.exec(path);
    if (nb) {
      const id = nb[1]!;
      const slug = nb[2] ? decodeURIComponent(nb[2]).replace(/[-_]+/g, " ").trim() : "";
      return slug ? `Datadog Notebook: ${slug} (${id})` : `Datadog Notebook (${id})`;
    }
  }
  if (/dataexplorer\.azure\.com$/i.test(host) && path.startsWith("/dashboards")) {
    return `ADX Dashboard (${host}${path})`;
  }
  if (!path || path === "/") return host;
  const shownPath = path.length > 48 ? `${path.slice(0, 45)}…` : path;
  return `${host}${shownPath}`;
}

type ForgeItem = Exclude<ClassifiedUrl, null | { kind: "website" }>;

interface ForgeRoute {
  kind: ForgeItem["kind"];
  /** Captures the repository path, then the item number (or commit sha). */
  pattern: RegExp;
  /** Path between the repository and the item id in the canonical URL. */
  urlSegment: string;
  /** Prefix of the item id in keys and labels. */
  sigil: "#" | "!";
}

interface Forge {
  isHost: (host: string) => boolean;
  routes: readonly ForgeRoute[];
  bareRepoRoot?: RegExp;
  /** The `owner/repo` GitHub repository an item can be looked up in, when the forge is GitHub. */
  githubRepo: (host: string, repo: string) => string | null;
}

function forgeRoute(
  kind: ForgeRoute["kind"],
  repo: string,
  segment: string,
  urlSegment = segment,
  sigil: ForgeRoute["sigil"] = "#",
): ForgeRoute {
  const id = kind === "commit" ? "([0-9a-f]{7,40})" : "(\\d+)";
  return {
    kind,
    pattern: new RegExp(`^/${repo}/${segment}/${id}(?:[/?#]|$)`, kind === "commit" ? "i" : ""),
    urlSegment,
    sigil,
  };
}

const GITHUB_REPO = "([^/]+/[^/]+)";
const GITLAB_REPO = "(.+?)/-";

const FORGES: readonly Forge[] = [
  // `github.com` or GHE `github.*`
  {
    isHost: (host) => host === "github.com" || host.startsWith("github.") || host.includes(".github."),
    routes: [
      forgeRoute("pr", GITHUB_REPO, "pulls?", "pull"),
      forgeRoute("issue", GITHUB_REPO, "issues"),
      forgeRoute("discussion", GITHUB_REPO, "discussions"),
      forgeRoute("commit", GITHUB_REPO, "commit"),
    ],
    bareRepoRoot: /^\/[^/]+\/[^/]+\/?$/,
    githubRepo: (host, repo) => (host === "github.com" ? repo : null),
  },
  {
    isHost: (host) => host === "gitlab.com" || host.startsWith("gitlab.") || host.includes(".gitlab."),
    routes: [
      forgeRoute("pr", GITLAB_REPO, "merge_requests", "-/merge_requests", "!"),
      forgeRoute("issue", GITLAB_REPO, "issues", "-/issues"),
      forgeRoute("commit", GITLAB_REPO, "commit", "-/commit"),
    ],
    githubRepo: () => null,
  },
];

function forgeItem(forge: Forge, route: ForgeRoute, m: RegExpExecArray, u: URL, host: string): ForgeItem {
  const repo = m[1]!;
  // Numbers are normalised (`012` → `12`); a commit keeps its sha as written.
  const id = route.kind === "commit" ? m[2]! : String(Number(m[2]!));
  const url = `${u.protocol}//${u.host}/${repo}/${route.urlSegment}/${id}`;
  const repoKey = `${host}/${repo.toLowerCase()}`;
  switch (route.kind) {
    case "commit": {
      const sha = id.slice(0, 7);
      return { kind: "commit", key: `commit:${repoKey}@${sha.toLowerCase()}`, repo, idLabel: sha, url };
    }
    case "discussion":
      return { kind: "discussion", key: `discussion:${repoKey}#${id}`, repo, idLabel: `#${id}`, url };
    case "pr":
    case "issue":
      return {
        kind: route.kind,
        key: `${route.kind}:${repoKey}${route.sigil}${id}`,
        host,
        repo,
        number: Number(id),
        idLabel: `${route.sigil}${id}`,
        url,
        githubRepo: forge.githubRepo(host, repo),
      };
  }
}

export function classifyUrl(raw: string, allowLoopback = false): ClassifiedUrl {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return null;
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") return null;
  const host = u.hostname.toLowerCase();
  if (NOISE_HOSTS.has(host)) return null;
  if (!allowLoopback && LOOPBACK_HOSTS.has(host)) return null;
  const pathname = u.pathname;

  for (const forge of FORGES) {
    if (!forge.isHost(host)) continue;
    for (const route of forge.routes) {
      const m = route.pattern.exec(pathname);
      if (m) return forgeItem(forge, route, m, u, host);
    }
    // Bare repository root URLs are not standalone website artifacts.
    if (forge.bareRepoRoot?.test(pathname)) return null;
  }

  // Linear issues (`https://linear.app/<workspace>/issue/<ENG-123>/<optional-slug>`)
  if (host === "linear.app") {
    const lin = /^\/([^/]+)\/issue\/([A-Za-z][A-Za-z0-9]*-\d+)(?:\/([^/?#]+))?/.exec(pathname);
    if (lin) {
      const workspace = lin[1]!;
      const identifier = lin[2]!.toUpperCase();
      const slug = lin[3] ? decodeURIComponent(lin[3]).replace(/[-_]+/g, " ").trim() : undefined;
      return {
        kind: "issue",
        key: `issue:linear.app/${identifier.toLowerCase()}`,
        host,
        repo: workspace,
        number: null,
        idLabel: identifier,
        url: `${u.protocol}//${u.host}/${workspace}/issue/${identifier}${lin[3] ? `/${lin[3]}` : ""}`,
        githubRepo: null,
        fallbackTitle: slug,
      };
    }
  }

  if (pathname.endsWith(".git")) return null;
  if (/\.(png|jpe?g|gif|webp|ico|woff2?|ttf|eot)$/i.test(pathname) && !isDashboardOrDocUrl(u)) {
    return null;
  }

  const canonical = `${u.protocol}//${host}${u.port ? `:${u.port}` : ""}${pathname.replace(/\/+$/, "") || "/"}${u.search}`;
  return {
    kind: "website",
    key: `web:${canonical}`,
    url: raw,
    fallbackTitle: formatWebsiteTitle(u),
  };
}

const GENERIC_LABELS = new Set([
  "link",
  "here",
  "url",
  "website",
  "open",
  "view",
  "source",
  "pr",
  "pull request",
  "issue",
  "commit",
  "discussion",
]);

/** Cleans a Markdown link label into a human title, or returns `null` when it only repeats the ID/URL. */
function meaningfulLabel(label: string | null | undefined, idLabel?: string): string | null {
  if (!label) return null;
  let cleaned = label.trim().replace(/\s+/g, " ");
  if (!cleaned || /^https?:\/\//i.test(cleaned)) return null;
  if (GENERIC_LABELS.has(cleaned.toLowerCase())) return null;
  if (idLabel) {
    const esc = idLabel.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const isShortSha = /^[0-9a-f]{7}$/i.test(idLabel);
    const idPattern = isShortSha ? `${esc}[0-9a-f]{0,33}` : esc;
    if (
      new RegExp(`^(?:(?:PR|Pull Request|Issue|MR|Merge Request|Discussion|Commit)\\s+)?${idPattern}$`, "i").test(
        cleaned,
      )
    ) {
      return null;
    }
    // Strip leading `#123`, `owner/repo#123:`, `Discussion #309:`, `a4f91c2 —`, or `ENG-123:` prefix when followed by the title.
    const stripped = cleaned
      .replace(
        new RegExp(
          `^(?:(?:PR|Pull Request|Issue|MR|Merge Request|Discussion|Commit)\\s+)?(?:[\\w.-]+\\/[\\w.-]+[@/]?)?${idPattern}(?:\\s*[-–—:]\\s*|\\s+)`,
          "i",
        ),
        "",
      )
      .replace(/^(?:[\w.-]+\/[\w.-]+)?[#!]\d+\s*(?:[-–—:]\s*)?/i, "")
      .trim();
    if (!stripped) return null;
    cleaned = stripped;
  }
  return cleaned;
}

const ARTIFACT_EXTENSIONS = new Set([
  "md",
  "mdx",
  "markdown",
  "rst",
  "adoc",
  "asciidoc",
  "txt",
  "pdf",
  "doc",
  "docx",
  "rtf",
  "odt",
  "csv",
  "tsv",
  "xls",
  "xlsx",
  "ppt",
  "pptx",
  "ipynb",
  "parquet",
  "excalidraw",
  "svg",
  "png",
  "jpg",
  "jpeg",
  "gif",
  "webp",
  "mp4",
  "mov",
  "webm",
  "html",
  "htm",
  "zip",
  "tgz",
]);

/** Binary document formats opened via the OS viewer rather than the IDE text editor. */
const EXTERNAL_BINARY_EXTENSIONS = new Set([
  "doc",
  "docx",
  "rtf",
  "odt",
  "xls",
  "xlsx",
  "ppt",
  "pptx",
  "parquet",
  "mp4",
  "mov",
  "webm",
  "zip",
  "tgz",
]);

const BOILERPLATE_FILENAMES = new Set([
  "agents.md",
  "claude.md",
  "gemini.md",
  "copilot-instructions.md",
  "readme.md",
  "readme.txt",
  "readme",
  "contributing.md",
  "changelog.md",
  "license",
  "license.md",
  "license.txt",
  "third_party_licenses.md",
  "security.md",
  "code_of_conduct.md",
  "pull_request_template.md",
]);

/** Rich standalone document/diagram formats that count as artifacts even when only read. */
const STANDALONE_ARTIFACT_EXTENSIONS = new Set([
  "pdf",
  "doc",
  "docx",
  "rtf",
  "odt",
  "xls",
  "xlsx",
  "ppt",
  "pptx",
  "ipynb",
  "parquet",
  "excalidraw",
]);

const IGNORED_READ_SEGMENTS = [
  "/.github/",
  "/.claude/",
  "/.agents/",
  "/.cursor/",
  "/node_modules/",
  "/target/",
  "/dist/",
  "/.git/",
  "/src/ui/expui/",
  "/src/ui/openidea/",
  "/src/ui/brands/",
  "/fixtures/",
];

function isInternalTempPath(normalizedPath: string): boolean {
  return (
    normalizedPath.includes("/openidea-copilot/") || /\/(?:\d+-)?copilot-tool-output-[\w-]+\.\w+$/i.test(normalizedPath)
  );
}

function extOf(filePath: string): string {
  const base = basename(filePath).toLowerCase();
  const dot = base.lastIndexOf(".");
  return dot > 0 ? base.slice(dot + 1) : "";
}

function isSessionArtifactDir(normalizedPath: string): boolean {
  return normalizedPath.includes("/.copilot/session-state/") && normalizedPath.includes("/files/");
}

function isArtifactCandidate(normalizedPath: string, source: "edit" | "read" | "mention"): boolean {
  if (!normalizedPath || normalizedPath.endsWith("/")) return false;
  if (isInternalTempPath(normalizedPath)) return false;
  if (isSessionArtifactDir(normalizedPath)) return true;
  const ext = extOf(normalizedPath);
  if (!ARTIFACT_EXTENSIONS.has(ext)) return false;
  if (source === "edit") return true;
  const name = basename(normalizedPath).toLowerCase();
  if (BOILERPLATE_FILENAMES.has(name)) return false;
  if (IGNORED_READ_SEGMENTS.some((seg) => normalizedPath.includes(seg))) return false;
  if (source === "read") {
    return STANDALONE_ARTIFACT_EXTENSIONS.has(ext);
  }
  return true;
}

function normalizeState(
  stateRaw: string | null | undefined,
  merged?: boolean | null,
  draft?: boolean | null,
): PullRequestAssetState | null {
  if (merged) return "merged";
  if (draft) return "draft";
  const s = stateRaw?.trim().toLowerCase();
  if (s === "merged") return "merged";
  if (s === "draft") return "draft";
  if (s === "closed") return "closed";
  if (s === "open" || s === "opened") return "open";
  return null;
}

function parseRepoFlag(cmd: string): string | null {
  const m =
    /(?:^|\s)(?:-R|--repo)(?:=|\s+)["']?(?:https?:\/\/github\.com\/)?([\w.-]+\/[\w.-]+?)["']?(?:\.git)?(?=\s|$|[|;&)])/.exec(
      cmd,
    );
  return m?.[1] ?? null;
}

function parseTitleFlag(cmd: string): string | null {
  const m = /(?:^|\s)(?:-t|--title)(?:=|\s+)(?:"([^"]+)"|'([^']+)')/.exec(cmd);
  return (m?.[1] ?? m?.[2])?.trim() || null;
}

interface GhCliMatch {
  kind: "pr" | "issue";
  subcommand: string;
  number?: number;
  url?: string;
  repoFlag: string | null;
  titleFlag: string | null;
  /** Resolved directory from a leading `cd <path> &&` / `;` before this `gh` call, when unambiguous. */
  cdDir: string | null;
  /** True when a `cd` ran before this `gh` call, so `defaultGithubRepo` must not be guessed. */
  hasCd: boolean;
}

/** Extracts a leading `cd <path>` before `&&`, `;`, or a newline using `parseArgs`. */
function leadingCdDir(
  command: string,
  cwd: string,
  home?: string | null,
): { dir: string | null; afterIndex: number } | null {
  const lead = /^\s*(?:\(\s*)?/.exec(command)![0].length;
  const trimmed = command.slice(lead);
  if (!/^cd(?:\s|$)/.test(trimmed)) return null;
  const sep = /&&|;|\r?\n/.exec(trimmed);
  if (!sep) return null;
  const args = parseArgs(trimmed.slice(0, sep.index));
  if (args[0] !== "cd") return null;
  let i = 1;
  while (i < args.length && (args[i] === "-L" || args[i] === "-P")) i++;
  if (args[i] === "--") i++;
  const target = args[i];
  const afterIndex = lead + sep.index + sep[0].length;
  if (!target || target === "-" || /[$`]/.test(target)) return { dir: null, afterIndex };
  if (/^~(?:[\\/]|$)/.test(target)) {
    const expanded = expandHomePath(target, home);
    return { dir: expanded ? resolveTyped("", expanded.replace(/\\/g, "/")) : null, afterIndex };
  }
  const normalized = target.replace(/\\/g, "/");
  const dir = isAbsolutePath(normalized) ? resolveTyped("", normalized) : resolveTyped(cwd, normalized);
  return { dir, afterIndex };
}

/** Finds `gh pr ...` and `gh issue ...` invocations inside a shell command string. */
function parseGhCliCommands(command: string, cwd = "", home?: string | null): GhCliMatch[] {
  const out: GhCliMatch[] = [];
  const leadCd = leadingCdDir(command, cwd, home);
  const re =
    /\bgh\s+(pr|issue)\s+(view|checks|diff|edit|merge|ready|reopen|close|review|comment|checkout|create|status)\b([^\n|;&]*)/g;
  for (const m of command.matchAll(re)) {
    const kind = m[1] as "pr" | "issue";
    const subcommand = m[2]!;
    const args = m[3] ?? "";
    const repoFlag = parseRepoFlag(args);
    const titleFlag = parseTitleFlag(args);
    const matchIndex = m.index ?? 0;
    const midCd = /(?:^|&&|;|\r?\n)\s*cd(?:\s|$)/.test(command.slice(leadCd ? leadCd.afterIndex : 0, matchIndex));
    const hasCd = !!leadCd || midCd;
    const cdDir = leadCd && !midCd ? leadCd.dir : null;
    const urlMatch = /https?:\/\/[^\s"'`)]+/.exec(args);
    if (urlMatch) {
      out.push({ kind, subcommand, url: cleanMatchedUrl(urlMatch[0]), repoFlag, titleFlag, cdDir, hasCd });
      continue;
    }
    if (subcommand !== "create" && subcommand !== "status") {
      // Strip flags that take an argument so we don't mistake `-R owner/repo` or `--jq ...` for a number.
      const stripped = args
        .replace(/(?:-R|--repo|--jq|-q|--template|-t|--json|--body|-b)(?:=|\s+)(?:"[^"]*"|'[^']*'|\S+)/g, " ")
        .trim();
      const numMatch = /(?:^|\s)#?(\d+)\b/.exec(` ${stripped}`);
      if (numMatch) {
        out.push({ kind, subcommand, number: Number(numMatch[1]!), repoFlag, titleFlag, cdDir, hasCd });
        continue;
      }
    }
    if (subcommand === "create") {
      out.push({ kind, subcommand, repoFlag, titleFlag, cdDir, hasCd });
    }
  }
  return out;
}

/** Distinct `cd <path>` directories used by bare `gh pr <n>` / `gh issue <n>` commands in `entries`. */
export function collectGhCdDirs(entries: readonly AgentEntry[] | null, cwd: string, home?: string | null): string[] {
  if (!entries?.length) return [];
  const dirs = new Set<string>();
  for (const entry of entries) {
    if (entry.type !== "tool" || entry.kind !== "execute" || !/\bgh\b/.test(entry.title)) continue;
    for (const cli of parseGhCliCommands(entry.title, cwd, home)) {
      if (!cli.url && !cli.repoFlag && cli.number !== undefined && cli.cdDir) dirs.add(cli.cdDir);
    }
  }
  return [...dirs];
}

/** Extracts PR/Issue metadata from JSON objects inside tool outputs (`gh pr view --json`, MCP responses). */
function extractJsonMetadata(output: string): Array<{
  url: string;
  title?: string;
  state?: PullRequestAssetState;
}> {
  if (!output.includes("{") || (!output.includes("/pull/") && !output.includes("/issues/"))) return [];
  const results: Array<{ url: string; title?: string; state?: PullRequestAssetState }> = [];
  const candidates: unknown[] = [];
  const trimmed = output.trim();
  for (const line of trimmed.startsWith("{") || trimmed.startsWith("[") ? [trimmed] : trimmed.split("\n")) {
    const s = line.trim();
    if (!s.startsWith("{") && !s.startsWith("[")) continue;
    try {
      candidates.push(JSON.parse(s));
    } catch {
      /* not standalone JSON */
    }
  }
  const visit = (node: unknown, depth: number) => {
    if (!node || typeof node !== "object" || depth > 5) return;
    if (Array.isArray(node)) {
      for (const item of node) visit(item, depth + 1);
      return;
    }
    const rec = node as Record<string, unknown>;
    const url =
      typeof rec.html_url === "string"
        ? rec.html_url
        : typeof rec.url === "string" && /^https?:\/\/[^/]+\/[^/]+\/[^/]+\/(?:pulls?|issues)\/\d+/.test(rec.url)
          ? rec.url
          : null;
    if (url) {
      const title = typeof rec.title === "string" ? rec.title.trim() : undefined;
      const merged = rec.merged === true || (typeof rec.merged_at === "string" && rec.merged_at.length > 0);
      const draft = rec.draft === true || rec.isDraft === true;
      const state = normalizeState(typeof rec.state === "string" ? rec.state : null, merged, draft) ?? undefined;
      results.push({ url, title, state });
    }
    for (const v of Object.values(rec)) {
      if (v && typeof v === "object") visit(v, depth + 1);
    }
  };
  for (const c of candidates) visit(c, 0);
  return results;
}

function relativeIfUnder(bases: readonly string[], absPath: string): string | null {
  const norm = resolveTyped("", absPath.replace(/\\/g, "/"));
  for (const b of bases) {
    if (!b) continue;
    const base = resolveTyped(b, ".");
    if (norm === base) return null;
    if (norm.startsWith(`${base}/`)) return norm.slice(base.length + 1);
  }
  return null;
}

type FileAsset = Extract<SessionArtifact, { kind: "file" }>;

/** The artifact a path names for the session, or `null` when it is no artifact. */
function fileAsset(
  rawPath: string,
  source: "edit" | "read" | "mention",
  cwd: string,
  bases: readonly string[],
  home?: string | null,
): FileAsset | null {
  const trimmed = rawPath.trim();
  if (!trimmed || /^[a-z][a-z\d+.-]*:/i.test(trimmed)) return null;
  const expanded = /^~(?:[\\/]|$)/.test(trimmed) ? expandHomePath(trimmed, home) : trimmed;
  if (!expanded) return null;
  const normalized = expanded.replace(/\\/g, "/");
  const abs =
    normalized.startsWith("/") || /^[A-Za-z]:\//.test(normalized)
      ? resolveTyped("", normalized)
      : resolveTyped(cwd, normalized);
  if (!isArtifactCandidate(abs, source)) return null;
  return {
    key: `file:${abs}`,
    kind: "file",
    name: basename(abs) || abs,
    path: abs,
    rel: relativeIfUnder(bases, abs),
    externalBinary: EXTERNAL_BINARY_EXTENSIONS.has(extOf(abs)),
  };
}

type ForgeItemFields<T> = Omit<T, "title" | "state" | "hasExplicitTitle" | "hasExplicitState">;

interface IssueTouch {
  created?: boolean;
  title?: string | null;
  fallbackTitle?: string | null;
  state?: IssueAssetState | null;
}

/** What one entry says about the session's assets, in the order it says it. */
type Finding =
  | {
      kind: "pr";
      item: ForgeItemFields<SessionPullRequest>;
      title?: string | null;
      state?: PullRequestAssetState | null;
    }
  | { kind: "issue"; item: ForgeItemFields<SessionIssue>; opts: IssueTouch }
  | {
      kind: "reference";
      refKind: "commit" | "discussion";
      key: string;
      idLabel: string;
      repo: string;
      url: string;
      title?: string | null;
    }
  | { kind: "website"; key: string; url: string; fallbackTitle: string; label?: string | null }
  | { kind: "file"; asset: FileAsset };

/**
 * Findings of each entry, kept while the entry is the same object. A streamed chunk replaces
 * the last entry and leaves the rest as they were, so only the replaced one is read again.
 * Findings depend on where the task runs: the same entry read for another folder or default
 * repository is read again.
 */
const findings = new WeakMap<AgentEntry, { scope: string; found: Finding[] }>();

export interface ExtractAssetsOptions {
  task: Pick<AgentTask, "cwd" | "projectRoot">;
  entries: readonly AgentEntry[] | null;
  home?: string | null;
  remoteUrl?: string | null;
  /** Repository roots mapped to their `origin` remote URL for resolving `cd <path> && gh …`. */
  repoRemotes?: ReadonlyMap<string, string | null>;
  branchPullRequests?: readonly PullRequestSummary[];
  remoteMeta?: ReadonlyMap<string, RemoteItemMeta>;
  dismissed?: ReadonlySet<string>;
}

export function extractSessionAssets({
  task,
  entries,
  home,
  remoteUrl,
  repoRemotes,
  branchPullRequests,
  remoteMeta,
  dismissed,
}: ExtractAssetsOptions): SessionAssetsData {
  const remote = parseRemoteCoordinates(remoteUrl);
  const defaultGithubRepo = remote?.kind === "github" && remote.host === "github.com" ? remote.repo : null;
  const repoRemoteRoots = repoRemotes ? [...repoRemotes.keys()] : null;
  const resolveCdRepo = (cdDir: string | null): string | null => {
    if (!cdDir || !repoRemotes || !repoRemoteRoots) return null;
    const owner = ownerRepoRoot(cdDir, repoRemoteRoots);
    if (!owner) return null;
    const parsed = parseRemoteCoordinates(repoRemotes.get(owner));
    return parsed?.kind === "github" && parsed.host === "github.com" ? parsed.repo : null;
  };
  const bases = [task.cwd, task.projectRoot ?? ""].filter(Boolean);

  const prs = new Map<string, SessionPullRequest & { seq: number }>();
  const createdIssues = new Map<string, SessionIssue & { seq: number }>();
  const references = new Map<string, SessionReference & { seq: number }>();
  const websites = new Map<
    string,
    Extract<SessionArtifact, { kind: "website" }> & { seq: number; hasLabel: boolean }
  >();
  const files = new Map<string, Extract<SessionArtifact, { kind: "file" }> & { seq: number }>();

  let seq = 0;

  const touchPr = (
    item: ForgeItemFields<SessionPullRequest>,
    title?: string | null,
    state?: PullRequestAssetState | null,
    bumpOrder = true,
  ) => {
    const existing = prs.get(item.key);
    const cleanTitle = title?.trim() || null;
    if (existing) {
      if (bumpOrder) existing.seq = ++seq;
      if (cleanTitle && (!existing.hasExplicitTitle || cleanTitle.length > existing.title.length)) {
        existing.title = cleanTitle;
        existing.hasExplicitTitle = true;
      }
      if (state) {
        existing.state = state;
        existing.hasExplicitState = true;
      }
      return;
    }
    prs.set(item.key, {
      ...item,
      title: cleanTitle ?? item.repo,
      state: state ?? "open",
      hasExplicitTitle: !!cleanTitle,
      hasExplicitState: !!state,
      seq: ++seq,
    });
  };

  const touchIssue = (item: ForgeItemFields<SessionIssue>, opts: IssueTouch = {}) => {
    const cleanTitle = opts.title?.trim() || null;
    if (opts.created || createdIssues.has(item.key)) {
      // Promote from `references` if it was seen before `gh issue create` completed.
      const prevRef = references.get(item.key);
      if (prevRef) references.delete(item.key);
      const existing = createdIssues.get(item.key);
      if (existing) {
        existing.seq = ++seq;
        if (cleanTitle) {
          existing.title = cleanTitle;
          existing.hasExplicitTitle = true;
        }
        if (opts.state) {
          existing.state = opts.state;
          existing.hasExplicitState = true;
        }
        return;
      }
      createdIssues.set(item.key, {
        ...item,
        title: cleanTitle ?? (prevRef?.hasExplicitTitle ? prevRef.title : null) ?? opts.fallbackTitle ?? item.repo,
        state: opts.state ?? prevRef?.state ?? "open",
        hasExplicitTitle: !!(cleanTitle || prevRef?.hasExplicitTitle),
        hasExplicitState: !!(opts.state || prevRef?.hasExplicitState),
        seq: ++seq,
      });
      return;
    }

    const existing = references.get(item.key);
    if (existing) {
      existing.seq = ++seq;
      if (cleanTitle && (!existing.hasExplicitTitle || cleanTitle.length > existing.title.length)) {
        existing.title = cleanTitle;
        existing.hasExplicitTitle = true;
      }
      if (opts.state) {
        existing.state = opts.state;
        existing.hasExplicitState = true;
      }
      return;
    }
    references.set(item.key, {
      key: item.key,
      kind: "issue",
      idLabel: item.idLabel,
      title: cleanTitle ?? opts.fallbackTitle ?? item.repo,
      state: opts.state ?? "open",
      url: item.url,
      repo: item.repo,
      githubIssue: item.githubRepo && item.number !== null ? { repo: item.githubRepo, number: item.number } : undefined,
      hasExplicitTitle: !!cleanTitle,
      hasExplicitState: !!opts.state,
      seq: ++seq,
    });
  };

  const touchOtherReference = (
    kind: "commit" | "discussion",
    key: string,
    idLabel: string,
    repo: string,
    url: string,
    title?: string | null,
  ) => {
    const cleanTitle = title?.trim() || null;
    const existing = references.get(key);
    if (existing) {
      existing.seq = ++seq;
      if (cleanTitle && !existing.hasExplicitTitle) {
        existing.title = cleanTitle;
        existing.hasExplicitTitle = true;
      }
      return;
    }
    references.set(key, {
      key,
      kind,
      idLabel,
      title: cleanTitle ?? repo,
      url,
      repo,
      hasExplicitTitle: !!cleanTitle,
      hasExplicitState: true,
      seq: ++seq,
    });
  };

  const touchWebsite = (key: string, url: string, fallbackTitle: string, label?: string | null) => {
    const cleanLabel = meaningfulLabel(label);
    const existing = websites.get(key);
    if (existing) {
      existing.seq = ++seq;
      if (cleanLabel && (!existing.hasLabel || cleanLabel.length > existing.title.length)) {
        existing.title = cleanLabel;
        existing.hasLabel = true;
      }
      return;
    }
    websites.set(key, {
      key,
      kind: "website",
      url,
      title: cleanLabel ?? fallbackTitle,
      hasLabel: !!cleanLabel,
      seq: ++seq,
    });
  };

  const touchFile = (asset: FileAsset) => {
    const existing = files.get(asset.key);
    if (existing) {
      existing.seq = ++seq;
      return;
    }
    files.set(asset.key, { ...asset, seq: ++seq });
  };

  /** What the entry being read says about assets, in the order it says it. */
  let found: Finding[] = [];
  const foundFile = (rawPath: string, source: "edit" | "read" | "mention") => {
    const asset = fileAsset(rawPath, source, task.cwd, bases, home);
    if (asset) found.push({ kind: "file", asset });
  };

  const ingestUrl = (
    rawUrl: string,
    label: string | null,
    opts: { allowWebsites: boolean; allowLoopback: boolean; createdIssue?: boolean } = {
      allowWebsites: true,
      allowLoopback: false,
    },
  ) => {
    const classified = classifyUrl(rawUrl, opts.allowLoopback);
    if (!classified) return;
    switch (classified.kind) {
      case "pr":
        found.push({ kind: "pr", item: classified, title: meaningfulLabel(label, classified.idLabel) });
        break;
      case "issue":
        found.push({
          kind: "issue",
          item: classified,
          opts: {
            created: opts.createdIssue,
            title: meaningfulLabel(label, classified.idLabel),
            fallbackTitle: classified.fallbackTitle ?? null,
          },
        });
        break;
      case "discussion":
        found.push({
          kind: "reference",
          refKind: "discussion",
          key: classified.key,
          idLabel: classified.idLabel,
          repo: classified.repo,
          url: classified.url,
          title: meaningfulLabel(label, classified.idLabel),
        });
        break;
      case "commit":
        found.push({
          kind: "reference",
          refKind: "commit",
          key: classified.key,
          idLabel: classified.idLabel,
          repo: classified.repo,
          url: classified.url,
          title: meaningfulLabel(label, classified.idLabel),
        });
        break;
      case "website":
        if (opts.allowWebsites) {
          found.push({
            kind: "website",
            key: classified.key,
            url: classified.url,
            fallbackTitle: classified.fallbackTitle,
            label,
          });
        }
        break;
    }
  };

  /** Structured JSON metadata and links in a tool's output; `created*` carry what a `gh … create` command announced. */
  const ingestToolOutput = (
    output: string,
    created: { createdIssue: boolean; issueTitle: string | null; linkLabel: string | null } = {
      createdIssue: false,
      issueTitle: null,
      linkLabel: null,
    },
  ) => {
    for (const meta of extractJsonMetadata(output)) {
      const classified = classifyUrl(meta.url);
      if (classified?.kind === "pr") {
        found.push({ kind: "pr", item: classified, title: meta.title, state: meta.state });
      } else if (classified?.kind === "issue") {
        const state: IssueAssetState | null = meta.state === "closed" ? "closed" : meta.state ? "open" : null;
        found.push({
          kind: "issue",
          item: classified,
          opts: { created: created.createdIssue, title: meta.title ?? created.issueTitle, state },
        });
      }
    }
    for (const link of extractLinks(output)) {
      ingestUrl(link.url, link.label ?? created.linkLabel, {
        allowWebsites: isDashboardOrDocUrl(link.url),
        allowLoopback: false,
        createdIssue: created.createdIssue,
      });
    }
  };

  const ingestProse = (text: string) => {
    const prose = stripFencedCode(text);
    for (const link of extractLinks(prose)) {
      ingestUrl(link.url, link.label, { allowWebsites: true, allowLoopback: true });
    }
    // Markdown relative/absolute file links (`[Report](docs/report.md)`).
    for (const m of prose.matchAll(/\[([^\][\n]{1,200})\]\(\s*([^)\s]+)\s*\)/g)) {
      const file = fileHref(m[2]!, task.cwd, home);
      if (file) foundFile(file.path, "mention");
    }
    // `@file` mentions in messages.
    for (const tok of messageTokens(prose)) {
      if (tok.kind !== "file") continue;
      const mention = parseMention(tok.value);
      if (mention && !mention.dir) foundFile(mention.rel, "mention");
    }
    // Inline code spans naming an artifact file (`storage_session_spec.docx`, `/tmp/report.md`).
    for (const m of prose.matchAll(/`([^`\n]{3,240})`/g)) {
      const link = pathLink(m[1]!, task.cwd, home);
      if (link) foundFile(link.path, "mention");
    }
  };

  // Seed branch PRs first so conversation activity after them naturally ranks newer if touched again.
  for (const bpr of branchPullRequests ?? []) {
    const classified = classifyUrl(bpr.url);
    if (classified?.kind !== "pr") continue;
    const state = normalizeState(bpr.state, false, bpr.isDraft) ?? "open";
    touchPr(classified, bpr.title, state);
  }

  const readEntry = (entry: AgentEntry) => {
    if (entry.type === "user") {
      ingestProse(entry.text);
      const imageCount = entry.images?.length ?? 0;
      const attachedFiles = entry.attachments.slice(0, Math.max(0, entry.attachments.length - imageCount));
      for (const a of attachedFiles) foundFile(a, "mention");
      return;
    }
    if (entry.type === "agent" || entry.type === "message") {
      ingestProse(entry.text);
      return;
    }
    if (entry.type === "subagent") {
      if (entry.prompt) ingestProse(entry.prompt);
      if (entry.reply) ingestProse(entry.reply);
      return;
    }
    if (entry.type === "tool") {
      const edited = entry.kind === "edit" || entry.kind === "move" || entry.diffs.length > 0;
      for (const diff of entry.diffs) foundFile(diff.path, "edit");
      if (edited || entry.kind === "read") {
        for (const loc of entry.locations) foundFile(loc, edited ? "edit" : "read");
      }
      if (entry.kind === "fetch") {
        for (const link of extractLinks(entry.title)) {
          ingestUrl(link.url, link.label, { allowWebsites: true, allowLoopback: false });
        }
      }
      if (entry.kind === "execute") {
        const cliMatches = parseGhCliCommands(entry.title, task.cwd, home);
        const createsPr = cliMatches.find((c) => c.kind === "pr" && c.subcommand === "create");
        const createsIssue = cliMatches.find((c) => c.kind === "issue" && c.subcommand === "create");
        for (const cli of cliMatches) {
          if (cli.url) {
            ingestUrl(cli.url, cli.titleFlag, {
              allowWebsites: false,
              allowLoopback: false,
              createdIssue: cli.kind === "issue" && cli.subcommand === "create",
            });
            continue;
          }
          const targetRepo = cli.repoFlag ?? (cli.hasCd ? resolveCdRepo(cli.cdDir) : defaultGithubRepo);
          if (cli.number !== undefined && targetRepo) {
            const url =
              cli.kind === "pr"
                ? `https://github.com/${targetRepo}/pull/${cli.number}`
                : `https://github.com/${targetRepo}/issues/${cli.number}`;
            ingestUrl(url, cli.titleFlag, { allowWebsites: false, allowLoopback: false });
          }
        }
        if (entry.output) {
          ingestToolOutput(entry.output, {
            createdIssue: !!createsIssue,
            issueTitle: createsIssue?.titleFlag ?? null,
            linkLabel: createsPr?.titleFlag || createsIssue?.titleFlag || null,
          });
        }
        return;
      }
      // Other tools (e.g. GitHub / Linear / Datadog MCP calls): inspect structured JSON and explicit links.
      for (const link of extractLinks(entry.title)) {
        ingestUrl(link.url, link.label, { allowWebsites: false, allowLoopback: false });
      }
      if (entry.output) ingestToolOutput(entry.output);
    }
  };

  const touch = (finding: Finding) => {
    switch (finding.kind) {
      case "pr":
        touchPr(finding.item, finding.title, finding.state);
        break;
      case "issue":
        touchIssue(finding.item, finding.opts);
        break;
      case "reference":
        touchOtherReference(finding.refKind, finding.key, finding.idLabel, finding.repo, finding.url, finding.title);
        break;
      case "website":
        touchWebsite(finding.key, finding.url, finding.fallbackTitle, finding.label);
        break;
      case "file":
        touchFile(finding.asset);
        break;
    }
  };

  const repoRemotesKey = repoRemotes
    ? [...repoRemotes.entries()]
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([k, v]) => `${k}=${v ?? ""}`)
        .join("\0")
    : "";
  const scope = `${task.cwd}\0${task.projectRoot ?? ""}\0${home ?? ""}\0${defaultGithubRepo ?? ""}\0${repoRemotesKey}`;
  for (const entry of entries ?? []) {
    let known = findings.get(entry);
    if (known?.scope !== scope) {
      found = [];
      readEntry(entry);
      known = { scope, found };
      findings.set(entry, known);
    }
    known.found.forEach(touch);
  }

  // Apply live `gh api` metadata enrichment (`title` and `state`).
  if (remoteMeta?.size) {
    for (const pr of prs.values()) {
      const meta = remoteMeta.get(pr.key);
      if (!meta) continue;
      if (meta.title) {
        pr.title = meta.title;
        pr.hasExplicitTitle = true;
      }
      if (meta.state) {
        pr.state = meta.state;
        pr.hasExplicitState = true;
      }
    }
    for (const issue of createdIssues.values()) {
      const meta = remoteMeta.get(issue.key);
      if (!meta) continue;
      if (meta.title) {
        issue.title = meta.title;
        issue.hasExplicitTitle = true;
      }
      if (meta.state === "open" || meta.state === "closed") {
        issue.state = meta.state;
        issue.hasExplicitState = true;
      }
    }
    for (const ref of references.values()) {
      const meta = remoteMeta.get(ref.key);
      if (!meta) continue;
      if (meta.title) {
        ref.title = meta.title;
        ref.hasExplicitTitle = true;
      }
      if (meta.state === "open" || meta.state === "closed") {
        ref.state = meta.state;
        ref.hasExplicitState = true;
      }
    }
  }

  const keep = (key: string) => !dismissed?.has(key);
  const byNewest = <T extends { seq: number }>(map: Map<string, T>): Array<Omit<T, "seq">> =>
    [...map.values()]
      .filter((item) => keep((item as unknown as { key: string }).key))
      .sort((a, b) => b.seq - a.seq)
      .map(({ seq: _seq, ...rest }) => rest);

  const sortedWebsites: SessionArtifact[] = [...websites.values()]
    .filter((w) => keep(w.key))
    .sort((a, b) => b.seq - a.seq)
    .map(({ seq: _seq, hasLabel: _hasLabel, ...rest }) => rest);
  const sortedFiles: SessionArtifact[] = [...files.values()]
    .filter((f) => keep(f.key))
    .sort((a, b) => b.seq - a.seq)
    .map(({ seq: _seq, ...rest }) => rest);

  return {
    pullRequests: byNewest(prs),
    createdIssues: byNewest(createdIssues),
    references: byNewest(references),
    artifacts: [...sortedWebsites, ...sortedFiles],
  };
}
