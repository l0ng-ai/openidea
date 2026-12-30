import type { CompletionContext, CompletionResult } from "@codemirror/autocomplete";
import { EditorState, RangeSet, StateEffect, StateField, type Extension } from "@codemirror/state";
import { EditorView, GutterMarker, ViewPlugin } from "@codemirror/view";
import { iconAreaSource, mapLineStart, type EditorDocContext } from "@/editor/api";
import { executeAction } from "@/platform/actions";
import { tx } from "@/platform/i18n";
import { useProject } from "@/platform/project";
import { gutterIconMarkup, showContextMenu } from "@/ui";
import { notifications, onEndpointsChanged, searchEndpoints, type EndpointEntry } from "@/workbench/contributions";
import { appendGeneratedRequests } from "./generatedRequests";
import { headerCompletion, methodCompletion, requestTemplateContexts } from "./headers";
import { scriptCompletion } from "./scriptCompletion";
import { applyHostVariable } from "./hostVariable";
import { aspnetRoutes, goRoutes, nodeRoutes, phpRoutes, pythonRoutes } from "./routeProviders";
import { sourceReader } from "./spring/sourceReader";
import { findHost } from "./spring/request";
import { METHODS } from "./language";
import { INLINE_SCRIPT, scriptEnd } from "./scriptScan";
import styles from "./HttpClient.module.css";

/** Language-data key read by the live templates (see features/templates/editor.ts). */
const TEMPLATE_CONTEXT_KEY = "openideaTemplateContexts";

export const OPEN_ENDPOINT = "http.openEndpoint";

export const endpointUrl = (path: string) => path.replace(/\{(?!\{)([\w.-]+)\}(?!\})/g, "{{$1}}");

export function renderEndpoint(e: EndpointEntry, host = "http://localhost:8080"): string {
  return `### ${e.handler ?? `${e.method} ${e.url}`}\n${e.method === "*" ? "GET" : e.method} ${host}${endpointUrl(e.url)}\n`;
}

/** The development servers' default addresses (`flask run`, `uvicorn`, `runserver`, `artisan serve`, Symfony, Node.js servers, Gin's `Run()`). */
const DEFAULT_HOSTS: Record<string, string> = {
  Flask: "http://127.0.0.1:5000",
  FastAPI: "http://127.0.0.1:8000",
  Django: "http://127.0.0.1:8000",
  Laravel: "http://127.0.0.1:8000",
  Symfony: "http://127.0.0.1:8000",
  Express: "http://localhost:3000",
  Fastify: "http://localhost:3000",
  NestJS: "http://localhost:3000",
  Koa: "http://localhost:3000",
  Hono: "http://localhost:3000",
  "net/http": "http://localhost:8080",
  Gin: "http://localhost:8080",
  Chi: "http://localhost:8080",
  Gorilla: "http://localhost:8080",
};

/** The endpoint as an HTTP Client request block, with the development server's address resolved. */
export async function endpointRequest(endpoint: EndpointEntry): Promise<string> {
  const root = useProject.getState().project?.root ?? null;
  // The server address of the endpoint's module (`server.port`, context path), as for Spring mappings.
  const spring = !endpoint.pluginId && (endpoint.framework ?? "Spring") === "Spring";
  const host =
    (!endpoint.pluginId && DEFAULT_HOSTS[endpoint.framework ?? ""]) ||
    (!endpoint.pluginId && endpoint.framework === "ASP.NET Core"
      ? await (await aspnetRoutes.load()).aspnetHost(endpoint.path, root)
      : await findHost(endpoint.path, root, sourceReader, spring));
  const [block] = await applyHostVariable([renderEndpoint(endpoint, host)], host);
  return block!;
}

export async function openEndpoint(endpoint: EndpointEntry): Promise<void> {
  try {
    await appendGeneratedRequests([await endpointRequest(endpoint)]);
  } catch (e) {
    notifications().notify({ level: "error", title: tx("Cannot generate the HTTP request"), body: String(e) });
  }
}

const STANDARD_METHODS = new Set<string>(METHODS);
const PRIOR_REQUEST_LINE = new RegExp(
  `^\\s*(?:${METHODS.join("|")})\\s+|^\\s*[A-Z][A-Z0-9_-]*\\s+(?:https?://|\\{\\{|/)|^\\s*https?://`,
);

/** Lines of a request block outside `< {% … %}` / `> {% … %}` inline script blocks. */
function preambleLinesOutsideScripts(block: string): string[] {
  const out: string[] = [];
  let inScript = false;
  for (const line of block.split("\n")) {
    if (inScript) {
      if (scriptEnd(line) >= 0) inScript = false;
      continue;
    }
    const open = INLINE_SCRIPT.exec(line);
    if (open) {
      if (scriptEnd(line.slice(open[0].length)) < 0) inScript = true;
      continue;
    }
    out.push(line);
  }
  return out;
}

/** Only the URL of the first request line in a request block is completed. */
export function completionTarget(
  text: string,
  pos: number,
): { from: number; method: string; prefix: string; isCustom?: boolean } | null {
  const before = text.slice(0, pos);
  const start = before.lastIndexOf("\n") + 1;
  const line = before.slice(start);
  const m = new RegExp(`^\\s*(${METHODS.join("|")}|[A-Z][A-Z0-9_-]*)\\s+(\\S*)$`).exec(line);
  if (!m) return null;
  const block =
    before
      .slice(0, start)
      .split(/^\s*###.*$/m)
      .at(-1) ?? "";
  if (preambleLinesOutsideScripts(block).some((l) => PRIOR_REQUEST_LINE.test(l))) return null;
  const url = m[2]!;
  const origin = /^(?:https?:\/\/[^/\s]+|\{\{[^}]+\}\})(?=\/|$)/.exec(url)?.[0] ?? "";
  if (url && !origin && !url.startsWith("/")) return null;
  const method = m[1]!;
  const isCustom = !STANDARD_METHODS.has(method);
  return {
    from: pos - url.length + origin.length,
    method,
    prefix: url.slice(origin.length),
    ...(isCustom ? { isCustom: true } : {}),
  };
}

export async function endpointCompletion(context: CompletionContext): Promise<CompletionResult | null> {
  const target = completionTarget(context.state.doc.toString(), context.pos);
  if (!target) return null;
  const root = useProject.getState().project?.root ?? null;
  const endpoints = await searchEndpoints(root);
  if (context.aborted || root !== (useProject.getState().project?.root ?? null)) return null;
  const seen = new Set<string>();
  return {
    from: target.from,
    options: endpoints
      .filter((e) => {
        const methodOk = target.isCustom ? e.method === target.method : e.method === "*" || e.method === target.method;
        if (!methodOk || !e.url.startsWith(target.prefix) || seen.has(e.url)) return false;
        seen.add(e.url);
        return true;
      })
      .map((e) => ({ label: endpointUrl(e.url), detail: e.handler ?? e.framework, type: "url" })),
  };
}

const REFRESH_DELAY = 300;
const isPluginProvider = (id: string) => id.startsWith("plugin:");

type Mark = { pos: number; endpoints: EndpointEntry[] };
const setMarks = StateEffect.define<Mark[]>();
const marks = StateField.define<Mark[]>({
  create: () => [],
  update: (value, tr) => {
    for (const e of tr.effects) if (e.is(setMarks)) return e.value;
    // Kept on their text until the refresh, so the icon area keeps its width while typing.
    if (!tr.docChanged || !value.length) return value;
    return value.map((m) => ({ ...m, pos: mapLineStart(tr, m.pos) }));
  },
});

class EndpointMarker extends GutterMarker {
  override toDOM(): Node {
    const button = document.createElement("button");
    button.type = "button";
    button.className = styles.runMarker ?? "";
    button.dataset.iconSource = "endpoint";
    button.title = tx("Open in HTTP Client");
    button.setAttribute("aria-label", button.title);
    button.innerHTML = gutterIconMarkup("gutter-endpoint") ?? "";
    return button;
  }
}

export function endpointEditorExtension(ctx: EditorDocContext): Extension {
  if (ctx.language === "http")
    return EditorState.languageData.of(() => [
      { openideaCompletion: endpointCompletion },
      { openideaCompletion: methodCompletion },
      { openideaCompletion: headerCompletion },
      { openideaCompletion: scriptCompletion },
      { [TEMPLATE_CONTEXT_KEY]: requestTemplateContexts },
    ]);
  if (ctx.virtual) return [];
  return [
    marks,
    ViewPlugin.fromClass(
      class {
        seq = 0;
        destroyed = false;
        unsubscribe: () => void;
        projectUnsubscribe: () => void;
        timer: ReturnType<typeof setTimeout> | undefined;
        constructor(readonly view: EditorView) {
          this.unsubscribe = onEndpointsChanged(() => this.refresh());
          this.projectUnsubscribe = useProject.subscribe((state, previous) => {
            if (state.project !== previous.project) this.refresh();
          });
          this.refresh();
        }
        update(u: { docChanged: boolean }) {
          if (!u.docChanged) return;
          clearTimeout(this.timer);
          this.timer = setTimeout(() => this.refresh(), REFRESH_DELAY);
        }
        refresh() {
          clearTimeout(this.timer);
          const seq = ++this.seq;
          const root = useProject.getState().project?.root ?? null;
          // Plugin endpoints, and the file's own routes as typed (not as last saved): Flask / FastAPI /
          // Django in a Python file, Laravel / Symfony in a PHP file or a routes YAML, ASP.NET Core in a C#
          // file or a Razor Page, Express / Fastify / NestJS / Koa / Hono in a JS / TS file, and
          // net/http / Gin / Chi / Gorilla mux in a Go file.
          // Spring draws its own icons, with request bodies.
          const text = () => this.view.state.doc.toString();
          const own: Promise<EndpointEntry[]> = !root
            ? Promise.resolve([])
            : ctx.language === "python"
              ? pythonRoutes
                  .load()
                  .then((m) => m.pythonEndpointsOf(root, ctx.path, text()))
                  .catch(() => [])
              : ctx.language === "php" || ctx.language === "yaml"
                ? phpRoutes
                    .load()
                    .then((m) => m.phpEndpointsOf(root, ctx.path, text()))
                    .catch(() => [])
                : /\.(?:cs|cshtml)$/i.test(ctx.path)
                  ? aspnetRoutes
                      .load()
                      .then((m) => m.aspnetEndpointsOf(root, ctx.path, text()))
                      .catch(() => [])
                  : /\.(?:[cm]?[jt]s|[jt]sx)$/i.test(ctx.path)
                    ? nodeRoutes
                        .load()
                        .then((m) => m.nodeEndpointsOf(root, ctx.path, text()))
                        .catch(() => [])
                    : ctx.language === "go"
                      ? goRoutes
                          .load()
                          .then((m) => m.goEndpointsOf(root, ctx.path, text()))
                          .catch(() => [])
                      : Promise.resolve([]);
          void Promise.all([searchEndpoints(root, isPluginProvider), own]).then(([plugins, routes]) => {
            const entries = [...plugins.filter((e) => e.pluginId), ...routes];
            if (this.destroyed || seq !== this.seq) return;
            const byLine = new Map<number, EndpointEntry[]>();
            for (const e of entries) {
              if (e.path !== ctx.path || e.line >= this.view.state.doc.lines) continue;
              const pos = this.view.state.doc.line(e.line + 1).from;
              byLine.set(pos, [...(byLine.get(pos) ?? []), e]);
            }
            this.view.dispatch({ effects: setMarks.of([...byLine].map(([pos, endpoints]) => ({ pos, endpoints }))) });
          });
        }
        destroy() {
          this.destroyed = true;
          clearTimeout(this.timer);
          this.unsubscribe();
          this.projectUnsubscribe();
        }
      },
    ),
    // In the shared icon area, after the run icons.
    iconAreaSource.of({
      order: 30,
      markers: (view) =>
        RangeSet.of(
          view.state.field(marks).map((m) => new EndpointMarker().range(m.pos)),
          true,
        ),
      // One icon of width while the file has endpoints, so icons don't shift the text as they load.
      reserve: (state) => state.field(marks).length > 0,
      mousedown: (view, line, event) => {
        if (event.button !== 0) return false;
        const el = (event.target as HTMLElement).closest?.('[data-icon-source="endpoint"]') as HTMLElement | null;
        const found = el && view.state.field(marks).find((m) => m.pos === line.from);
        if (!el || !found) return false;
        event.preventDefault();
        const rect = el.getBoundingClientRect();
        showContextMenu(
          { x: rect.left, y: rect.bottom },
          found.endpoints.map((e) => ({
            label: `${e.method} ${e.url}`,
            verbatim: true,
            icon: "file-http",
            run: () => {
              void executeAction(OPEN_ENDPOINT, e);
            },
          })),
        );
        return true;
      },
    }),
  ];
}
