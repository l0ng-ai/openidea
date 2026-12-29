/**
 * Flask endpoint names in Python code and Jinja2 templates: in `url_for("admin.index")` (and
 * `flask.url_for`, `current_app.url_for`, with `endpoint=`) the endpoint completes from the
 * project's Flask routes and Go to Declaration opens the view's `def` or `class`.
 */
import type { CompletionContext, CompletionResult } from "@codemirror/autocomplete";
import { EditorState, type Extension } from "@codemirror/state";
import type { EditorDocContext } from "@/editor/api";
import type { NavigationMatch } from "@/editor/navigationProviders";
import { useProject } from "@/platform/project";
import { pythonProjectRoutes } from "./routeIndex";

export interface FlaskEndpoint {
  /** With its blueprint namespace: `index`, `admin.index`. */
  name: string;
  path: string;
  rel: string;
  handler: string;
  /** 0-based position of the view's definition name; null when it is not in the same file. */
  line: number | null;
  col: number | null;
}

/** Up to the endpoint string: `url_for(`, `flask.url_for(`, `url_for(endpoint=`. */
const CALL = /(?:^|[^\w.])(?:(?:flask|current_app)\.)?url_for\(\s*(?:endpoint\s*=\s*)?$/;

/**
 * The Flask endpoint string under `offset`, when it is the first argument of `url_for(`
 * (the call may start on an earlier line of `text`).
 */
export function urlForNameAt(text: string, offset: number): { name: string; from: number; to: number } | null {
  const start = text.lastIndexOf("\n", offset - 1) + 1;
  const end = text.indexOf("\n", offset);
  const line = text.slice(start, end < 0 ? text.length : end);
  for (const m of line.matchAll(/(["'])([\w.-]*)\1/g)) {
    const from = start + m.index + 1;
    const to = from + m[2]!.length;
    if (offset >= from && offset <= to && CALL.test(text.slice(Math.max(0, from - 201), from - 1)))
      return { name: m[2]!, from, to };
  }
  return null;
}

/** The project's Flask endpoints, one per endpoint name, in route order. */
export async function projectFlaskEndpoints(): Promise<FlaskEndpoint[]> {
  const root = useProject.getState().project?.root;
  if (!root) return [];
  const routes = await pythonProjectRoutes(root);
  const seen = new Set<string>();
  const out: FlaskEndpoint[] = [];
  for (const route of routes) {
    if (route.framework !== "Flask" || !route.endpoint || seen.has(route.endpoint)) continue;
    seen.add(route.endpoint);
    out.push({
      name: route.endpoint,
      path: route.path,
      rel: route.rel,
      handler: route.handler,
      line: route.handlerLine ?? null,
      col: route.handlerCol ?? null,
    });
  }
  return out;
}

/** `text`: the document from `base` on, around `offset` (with the lines before it, for a call that starts there). */
export async function urlForNavigation(text: string, base: number, offset: number): Promise<NavigationMatch | null> {
  const at = urlForNameAt(text, offset - base);
  if (!at?.name) return null;
  const endpoints = (await projectFlaskEndpoints()).filter((e) => e.name === at.name);
  const targets = endpoints
    .filter((e) => e.line !== null && e.col !== null)
    .map((e) => ({
      path: e.path,
      range: {
        start: { line: e.line!, col: e.col! },
        end: { line: e.line!, col: e.col! + e.handler.length },
      },
      name: e.name,
    }));
  if (!targets.length) return null;
  return { from: base + at.from, to: base + at.to, targets };
}

export async function urlForCompletion(ctx: CompletionContext): Promise<CompletionResult | null> {
  const before = ctx.state.sliceDoc(Math.max(0, ctx.pos - 200), ctx.pos);
  const m = /(["'])([\w.-]*)$/.exec(before);
  if (!m || !CALL.test(before.slice(0, m.index))) return null;
  const endpoints = await projectFlaskEndpoints();
  if (ctx.aborted || !endpoints.length) return null;
  return {
    from: ctx.pos - m[2]!.length,
    validFor: /^[\w.-]*$/,
    // Above what the language server offers in the string (parameter names).
    options: endpoints.map((e) => ({
      label: e.name,
      type: "constant",
      typeText: e.rel,
      boost: 50,
    })),
  };
}

export function isUrlForLanguage(language: string): boolean {
  return language === "python" || language === "jinja" || language === "jinja-html";
}

export function urlForCompletionExtension(doc: EditorDocContext): Extension {
  return isUrlForLanguage(doc.language) && !doc.virtual && !doc.readOnly
    ? EditorState.languageData.of(() => [{ openideaCompletion: urlForCompletion }])
    : [];
}
