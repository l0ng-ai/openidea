import type { BuildInfo, MarketPlugin, PluginFailure, PluginFailureKind, PluginInfo } from "@/bindings";

export type ReportTarget =
  | { kind: "github"; baseUrl: string; displayUrl: string }
  | { kind: "generic"; url: string; displayUrl: string };

/** Conservative browser / OS URL length budget (covers Windows ShellExecute and GitHub 414 limits). */
export const MAX_ISSUE_URL_LENGTH = 3500;
const MAX_TITLE_LENGTH = 120;

function parseHttpsUrl(raw: string | null | undefined): URL | null {
  if (!raw || raw !== raw.trim()) return null;
  try {
    const parsed = new URL(raw);
    return parsed.protocol === "https:" ? parsed : null;
  } catch {
    return null;
  }
}

function toReportTarget(parsed: URL): ReportTarget {
  const host = parsed.hostname.toLowerCase();
  if (host === "github.com" || host === "www.github.com") {
    const segments = parsed.pathname.split("/").filter(Boolean);
    const owner = segments[0];
    const rawRepo = segments[1];
    if (owner && rawRepo && !owner.startsWith(".") && !rawRepo.startsWith(".")) {
      const repo = rawRepo.endsWith(".git") ? rawRepo.slice(0, -4) : rawRepo;
      if (repo) {
        return {
          kind: "github",
          baseUrl: `https://github.com/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/issues/new`,
          displayUrl: `github.com/${owner}/${repo}`,
        };
      }
    }
  }
  const path = parsed.pathname === "/" ? "" : parsed.pathname.replace(/\/+$/, "");
  return {
    kind: "generic",
    url: parsed.href,
    displayUrl: `${parsed.host}${path}`,
  };
}

/**
 * Resolves where to send a plugin failure report.
 * Only installed plugins with a valid `https://` repository or homepage URL get an entry;
 * local `dev` and `linked` plugins return `null`.
 */
export function resolveReportTarget(
  plugin: Pick<PluginInfo, "id" | "source" | "homepage">,
  market: readonly MarketPlugin[] | null | undefined,
): ReportTarget | null {
  if (plugin.source !== "installed") return null;
  const listed = market?.find((m) => m.id === plugin.id);
  const candidates = [listed?.repository, plugin.homepage, listed?.homepage];
  let genericFallback: ReportTarget | null = null;
  for (const raw of candidates) {
    const parsed = parseHttpsUrl(raw);
    if (!parsed) continue;
    const target = toReportTarget(parsed);
    if (target.kind === "github") return target;
    genericFallback ??= target;
  }
  return genericFallback;
}

const FAILURE_TITLES: Record<PluginFailureKind, string> = {
  load: "Plugin Load Failure",
  activation: "Plugin Activation Failure",
  crash: "Plugin Crash",
  updateRollback: "Plugin Update Rollback",
};

const FAILURE_LABELS: Record<PluginFailureKind, string> = {
  load: "Load failure",
  activation: "Activation failure",
  crash: "Runtime crash",
  updateRollback: "Update failed to start (rolled back)",
};

export function buildIssueTitle(pluginId: string, failure: PluginFailure): string {
  const prefix = `[${FAILURE_TITLES[failure.kind]}] ${pluginId} ${failure.version}`;
  const summary = failure.summary.replace(/\s+/g, " ").trim();
  const full = summary ? `${prefix}: ${summary}` : prefix;
  if (full.length <= MAX_TITLE_LENGTH) return full;
  return `${full.slice(0, MAX_TITLE_LENGTH - 1).trimEnd()}…`;
}

function formatOs(build: BuildInfo | null, fallbackOs: string): string {
  const os = build?.os ?? fallbackOs;
  const label = os === "macos" ? "macOS" : os === "windows" ? "Windows" : os === "linux" ? "Linux" : os;
  return build?.arch ? `${label} ${build.arch}` : label;
}

function formatOpenIdea(build: BuildInfo | null): string {
  if (!build) return "Unknown";
  return `${build.version} (build ${build.build}, ${build.profile})`;
}

export function buildIssueBody(params: {
  pluginId: string;
  failure: PluginFailure;
  build: BuildInfo | null;
  osFallback: string;
}): string {
  const { pluginId, failure, build, osFallback } = params;
  const detail = failure.detail.trim() || failure.summary.trim() || "(no error output)";
  return [
    "### Environment",
    `- **OpenIDEA:** ${formatOpenIdea(build)}`,
    `- **OS:** ${formatOs(build, osFallback)}`,
    `- **Plugin:** \`${pluginId}\` \`${failure.version}\``,
    `- **Failure:** ${FAILURE_LABELS[failure.kind]}`,
    "",
    "### Error & Logs",
    "```text",
    detail,
    "```",
    "",
    "### Steps to Reproduce",
    "<!-- Optional: describe what you were doing when this happened -->",
  ].join("\n");
}

const URL_TRUNCATION_NOTE = "\n\n_(Truncated to fit browser URL limit — paste full diagnostics if needed.)_";

/**
 * Builds a pre-filled GitHub `issues/new` URL within `maxUrlLength`, trimming `body` cleanly
 * when percent-encoding would exceed the browser / GitHub URL budget.
 */
export function buildGitHubIssueUrl(
  baseUrl: string,
  title: string,
  body: string,
  maxUrlLength = MAX_ISSUE_URL_LENGTH,
): { url: string; urlTruncated: boolean } {
  const encodedTitle = encodeURIComponent(title);
  const head = `${baseUrl}?title=${encodedTitle}&body=`;
  const full = `${head}${encodeURIComponent(body)}`;
  if (full.length <= maxUrlLength) {
    return { url: full, urlTruncated: false };
  }
  const encodedNote = encodeURIComponent(URL_TRUNCATION_NOTE);
  const budget = maxUrlLength - head.length - encodedNote.length;
  if (budget <= 0) {
    return { url: `${baseUrl}?title=${encodedTitle}`, urlTruncated: true };
  }
  let lo = 0;
  let hi = body.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (encodeURIComponent(body.slice(0, mid)).length <= budget) {
      lo = mid;
    } else {
      hi = mid - 1;
    }
  }
  let trimmed = body.slice(0, lo);
  const lastNewline = trimmed.lastIndexOf("\n");
  if (lastNewline > trimmed.length * 0.6) {
    trimmed = trimmed.slice(0, lastNewline);
  }
  // Close an unclosed fenced code block so Markdown stays readable on GitHub.
  const fenceCount = trimmed.split("```").length - 1;
  const suffix = fenceCount % 2 === 1 ? `\n\`\`\`${URL_TRUNCATION_NOTE}` : URL_TRUNCATION_NOTE;
  const candidate = `${head}${encodeURIComponent(trimmed + suffix)}`;
  if (candidate.length <= maxUrlLength) {
    return { url: candidate, urlTruncated: true };
  }
  return {
    url: `${head}${encodeURIComponent(body.slice(0, Math.max(0, lo - 6)) + URL_TRUNCATION_NOTE)}`,
    urlTruncated: true,
  };
}
