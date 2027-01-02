/**
 * Navigate › Declaration (⌘-click, ⌘B) on a request URL in a `.http` file: the
 * handler of the endpoint the request reaches (a Spring mapping, a plugin's
 * endpoint), matched by method and path.
 */
import type { Text } from "@codemirror/state";
import { registerNavigationProvider, type NavigationMatch } from "@/editor/api";
import { docOf } from "@/editor/lsp/lsp";
import { useProject } from "@/platform/project";
import { searchEndpoints, type EndpointEntry } from "@/workbench/contributions";
import { HTTP_LANGUAGE } from "./editor";
import { INLINE_SCRIPT, METHODS, scriptEnd } from "./scriptScan";

const STANDARD_METHODS = new Set<string>(METHODS);
const PRIOR_REQUEST = new RegExp(
  `^\\s*(?:${METHODS.join("|")})\\s+|^\\s*[A-Z][A-Z0-9_-]*\\s+(?:https?://|\\{\\{|/)|^\\s*https?://`,
);

/** Whether `lineNum` (1-based) follows an earlier request line in the same `###` block (headers/body). */
function hasEarlierRequestInBlock(doc: Text, lineNum: number): boolean {
  let startLine = lineNum;
  while (startLine > 1 && !/^\s*###/.test(doc.line(startLine - 1).text)) startLine--;
  let inScript = false;
  for (let n = startLine; n < lineNum; n++) {
    const text = doc.line(n).text;
    if (inScript) {
      if (scriptEnd(text) >= 0) inScript = false;
      continue;
    }
    const open = INLINE_SCRIPT.exec(text);
    if (open) {
      if (scriptEnd(text.slice(open[0].length)) < 0) inScript = true;
      continue;
    }
    if (PRIOR_REQUEST.test(text)) return true;
  }
  return false;
}

/** The request line holding `offset`: its method and the path part of the URL, as document offsets. */
export function requestPathAt(
  doc: Text,
  offset: number,
): { method: string; path: string; from: number; to: number } | null {
  const line = doc.lineAt(offset);
  const m = new RegExp(`^(\\s*(?:(${METHODS.join("|")}|[A-Z][A-Z0-9_-]*)\\s+)?)(\\S+)`).exec(line.text);
  if (!m) return null;
  const method = m[2] ?? "GET";
  if (m[2] && !STANDARD_METHODS.has(method) && hasEarlierRequestInBlock(doc, line.number)) return null;
  const url = m[3]!;
  // The scheme and host, or a `{{host}}` variable standing for them.
  const origin = /^(?:https?:\/\/[^/\s?#]+|\{\{[^}]+\}\}(?=\/))/.exec(url)?.[0];
  if (origin === undefined && !(m[2] && url.startsWith("/"))) return null;
  const start = line.from + m[1]!.length;
  if (offset < start || offset > start + url.length) return null;
  const path = url.slice(origin?.length ?? 0).replace(/[?#].*$/, "");
  // No path (`http://host`): the whole URL is the link.
  const from = path ? start + (origin?.length ?? 0) : start;
  return { method, path: path || "/", from, to: path ? from + path.length : start + url.length };
}

const segments = (p: string) => p.split("/").filter(Boolean);

/** `decodeURIComponent`, or `s` as written when it isn't valid percent-encoding (`/discounts/50%`). */
function decodeLenient(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

/** `{var}` (Spring's `{var:\d{4}}` too) or `*` in a mapping segment. */
const WILDCARD = /(\{[^{}]*(?:\{[^{}]*\}[^{}]*)*\}|\*)/;

/** Whether `segment` fits the mapping segment `pattern`, which may have text around its variables: `{name}.json`. */
function segmentMatches(segment: string, pattern: string): boolean {
  const source = pattern
    .split(WILDCARD)
    .map((part, i) => (i % 2 ? (part === "*" ? ".*" : ".+") : part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")))
    .join("");
  return new RegExp(`^${source}$`, "s").test(segment);
}

/** How `request` segments match mapping `pattern` segments: `{var}`, `*` and `**` in the mapping, `{{var}}` in the request. */
function matches(request: string[], pattern: string[]): boolean {
  if (!pattern.length) return !request.length;
  const [p, ...rest] = pattern;
  if (p === "**") return request.some((_, i) => matches(request.slice(i), rest)) || matches([], rest);
  if (!request.length) return false;
  const [r, ...more] = request;
  const variable = /^\{[^}]*\}$/.test(p!) || /^\{\{[^}]+\}\}$/.test(r!);
  return (variable || segmentMatches(decodeLenient(r!), p!)) && matches(more, rest);
}

/** Endpoints `method` `path` reaches: the exact path, else after a context path (`/app` + mapping). */
export function endpointsFor(endpoints: readonly EndpointEntry[], method: string, path: string): EndpointEntry[] {
  const request = segments(path);
  const isCustom = !STANDARD_METHODS.has(method);
  const sameMethod = endpoints.filter((e) =>
    isCustom ? e.method === method : e.method === method || e.method === "*",
  );
  const exact = sameMethod.filter((e) => matches(request, segments(e.matchUrl ?? e.url)));
  if (exact.length) return exact;
  for (let skip = 1; skip < request.length; skip++) {
    const found = sameMethod.filter((e) => matches(request.slice(skip), segments(e.matchUrl ?? e.url)));
    if (found.length) return found;
  }
  return [];
}

export async function urlTargets(doc: Text, offset: number): Promise<NavigationMatch | null> {
  const at = requestPathAt(doc, offset);
  if (!at) return null;
  const project = useProject.getState().project;
  if (!project) return null;
  const endpoints = await searchEndpoints(project.root);
  const current = useProject.getState().project;
  if (current?.root !== project.root || current.trusted !== project.trusted || current.workspace !== project.workspace)
    return null;
  const found = endpointsFor(endpoints, at.method, at.path);
  if (!found.length) return null;
  return {
    from: at.from,
    to: at.to,
    targets: found.map((e) => ({
      path: e.path,
      range: {
        start: { line: e.line, col: e.col },
        end: { line: e.line, col: e.col + (e.declarationLength ?? e.methodName.length) },
      },
      name: e.handler ?? `${e.controller}.${e.methodName}`,
    })),
  };
}

export function registerUrlNavigation(): () => void {
  return registerNavigationProvider(async (view, offset) => {
    const doc = docOf(view);
    if (!doc || doc.virtual || doc.language !== HTTP_LANGUAGE) return null;
    return urlTargets(view.state.doc, offset);
  });
}
