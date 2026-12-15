/**
 * Spring Web in Java / Kotlin editors: a gutter icon on every request mapping
 * and controller, context actions and editor menu items that generate the
 * requests into the `generated-requests.http` scratch and open it.
 */
import { RangeSet, StateEffect, StateField, type EditorState, type Extension } from "@codemirror/state";
import {
  Decoration,
  EditorView,
  GutterMarker,
  ViewPlugin,
  WidgetType,
  type DecorationSet,
  type ViewUpdate,
} from "@codemirror/view";
import {
  activeEditor,
  gutterIconsOn,
  iconAreaSource,
  intentionProviders,
  mapLineStart,
  type ContributedIntention,
  type EditorDocContext,
} from "@/editor/api";
import { appendGeneratedRequests } from "../generatedRequests";
import { executeAction } from "@/platform/actions";
import { writeClipboardText } from "@/platform/clipboard";
import { tx } from "@/platform/i18n";
import { call, commands } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { isVirtualUri } from "@/platform/virtualDocs";
import { gutterIconMarkup, iconMarkup, showContextMenu, type MenuItem } from "@/ui";
import { notifications, type MenuGroupContext } from "@/workbench/contributions";
import { constantPool } from "./constants";
import { springAt, springControllers, type Controller, type Endpoint } from "./endpoints";
import { findClientItems } from "./feignNavigation";
import { bodyLookup, findHost, renderRequest, requestAddress, skeleton, type SourceReader } from "./request";
import { parseSource } from "./source";
import styles from "../HttpClient.module.css";

export const SPRING_LANGUAGES = new Set(["java", "kotlin"]);
export const GENERATE_REQUEST = "http.generateSpringRequest";
export const GENERATE_CONTROLLER_REQUESTS = "http.generateSpringControllerRequests";

export const URL_ACTIONS = "http.springUrlActions";
export const COPY_URL = "http.copySpringUrl";
export const MODULE_ENDPOINTS = "http.showModuleEndpoints";

export const sourceReader: SourceReader = {
  read: async (path) => {
    try {
      return await call(commands.fsReadText(path));
    } catch {
      return null;
    }
  },
  filesNamed: (name) => call(commands.findFilesNamed(name)),
};

/** Controllers of `text`, with the other classes' constants loaded so far. */
function controllersIn(text: string): Controller[] {
  return springControllers(text, (file) => constantPool().resolverFor(file));
}

/** One request per endpoint (`paths[i]` picks another path of the mapping). */
export interface Target {
  endpoint: Endpoint;
  path?: string;
}

/** Renders `targets` of the source at `sourcePath`, appends them to the scratch and opens it at the first one. */
export async function generateRequests(sourcePath: string, text: string, targets: Target[]): Promise<void> {
  if (!targets.length) return;
  try {
    const root = useProject.getState().project?.root ?? null;
    const [host, lookup] = await Promise.all([
      findHost(sourcePath, root, sourceReader),
      bodyLookup(
        sourcePath,
        parseSource(text),
        targets.map((t) => t.endpoint),
        sourceReader,
      ),
    ]);
    const blocks = targets.map(({ endpoint, path }) =>
      renderRequest(endpoint, {
        host,
        path,
        body: endpoint.bodyType ? skeleton(endpoint.bodyType, lookup) : undefined,
      }),
    );
    await appendGeneratedRequests(blocks);
  } catch (err) {
    notifications().notify({
      level: "error",
      title: "Cannot generate the HTTP request",
      body: err instanceof Error ? err.message : String(err),
      key: "http-generate",
    });
  }
}

function generateRequestItem(sourcePath: string, text: string, e: Endpoint): MenuItem {
  const generate = (path?: string) => void generateRequests(sourcePath, text, [{ endpoint: e, path }]);
  return e.paths.length > 1
    ? {
        label: "Generate Request in HTTP Client",
        icon: "file-http",
        submenu: e.paths.map((p) => ({ label: `${e.httpMethod} ${p}`, verbatim: true, run: () => generate(p) })),
      }
    : { label: "Generate Request in HTTP Client", icon: "file-http", run: () => generate() };
}

function controllerItems(sourcePath: string, text: string, c: Controller): MenuItem[] {
  return c.endpoints.length
    ? [
        {
          label: "Generate Requests for Controller",
          icon: "file-http",
          run: () =>
            void generateRequests(
              sourcePath,
              text,
              c.endpoints.map((endpoint) => ({ endpoint })),
            ),
        },
      ]
    : [];
}

/** Editor context menu items for the caret at `offset`: the generate actions (a path choice for several paths). */
export function springMenuItems(sourcePath: string, text: string, offset: number): MenuItem[] {
  const { controller, endpoint } = springAt(controllersIn(text), offset);
  const items: MenuItem[] = [];
  if (endpoint)
    items.push(
      endpoint.paths.length > 1
        ? generateRequestItem(sourcePath, text, endpoint)
        : { kind: "action", action: GENERATE_REQUEST, icon: "file-http" },
      ...findClientItems(sourcePath, text, endpoint.offset),
    );
  if (controller?.endpoints.length)
    items.push({ kind: "action", action: GENERATE_CONTROLLER_REQUESTS, icon: "file-http" });
  return items;
}

export function menuGroupItems(ctx: MenuGroupContext): MenuItem[] {
  const path = ctx.paths[0];
  if (!path || ctx.text === undefined || ctx.line === undefined || !/\.(java|kt)$/.test(path)) return [];
  // The actions work at the caret: only the active editor's menu offers them.
  const e = activeEditor();
  if (!e || e.ctx.path !== path || !SPRING_LANGUAGES.has(e.ctx.language)) return [];
  return springMenuItems(path, ctx.text, e.view.state.selection.main.head);
}

/** Where an action works: `arg.offset` (the URL icon that was clicked), else the caret. */
export function springTarget(arg?: unknown) {
  const e = activeEditor();
  if (!e || !SPRING_LANGUAGES.has(e.ctx.language)) return null;
  const { offset, path } = (arg ?? {}) as { offset?: number; path?: string };
  const text = e.view.state.doc.toString();
  const at = offset ?? e.view.state.selection.main.head;
  return { view: e.view, sourcePath: e.ctx.path, text, at, path, ...springAt(controllersIn(text), at) };
}

/** The generate actions at the caret of the active editor. */
export async function generateAtCaret(scope: "endpoint" | "controller", arg?: unknown): Promise<void> {
  const target = springTarget(arg);
  if (!target) return;
  const { sourcePath, text, controller, endpoint, path } = target;
  const endpoints = scope === "endpoint" ? (endpoint ? [endpoint] : []) : (controller?.endpoints ?? []);
  if (!endpoints.length) {
    notifications().notify({
      level: "info",
      title: scope === "endpoint" ? "No Spring request mapping at the caret" : "No Spring controller at the caret",
      key: "http-generate",
    });
    return;
  }
  await generateRequests(
    sourcePath,
    text,
    endpoints.map((x) => ({ endpoint: x, path })),
  );
}

// --- gutter ----------------------------------------------------------------------

interface Mark {
  pos: number;
  offset: number;
  /** Endpoint key or the controller's name. */
  key: string;
  title: string;
  items: (path: string, text: string) => MenuItem[];
}

const setMarks = StateEffect.define<Mark[]>();

const marksField = StateField.define<Mark[]>({
  create: () => [],
  update(value, tr) {
    for (const e of tr.effects) if (e.is(setMarks)) return e.value;
    if (!tr.docChanged || !value.length) return value;
    return value.map((m) => ({ ...m, pos: mapLineStart(tr, m.pos) }));
  },
});

function computeMarks(state: EditorState, controllers: Controller[]): Mark[] {
  const doc = state.doc;
  const marks: Mark[] = [];
  const lineStart = (offset: number) => doc.lineAt(Math.min(offset, doc.length)).from;
  for (const c of controllers) {
    if (c.endpoints.length)
      marks.push({
        pos: lineStart(c.offset),
        offset: c.offset,
        key: `class:${c.name}`,
        title: "Generate Requests for Controller",
        items: (path, text) => controllerItems(path, text, c),
      });
    for (const e of c.endpoints)
      marks.push({
        pos: lineStart(e.offset),
        offset: e.offset,
        key: `${e.httpMethod} ${e.paths.join(",")}`,
        title: `${e.httpMethod} ${e.paths[0] ?? "/"}`,
        items: (path, text) => [generateRequestItem(path, text, e), ...findClientItems(path, text, e.offset)],
      });
  }
  // One icon per line (the first wins).
  return marks.filter((m, i) => marks.findIndex((x) => x.pos === m.pos) === i);
}

// --- URL icons -------------------------------------------------------------------

/** The globe before a mapping's path string. */
class UrlWidget extends WidgetType {
  override eq() {
    return true;
  }
  override toDOM(view: EditorView) {
    const el = document.createElement("button");
    el.type = "button";
    // Alt+Enter and Find Action are the keyboard's way in; Tab stays with the editor.
    el.tabIndex = -1;
    el.className = styles.urlIcon ?? "";
    el.title = tx("Actions for URL");
    el.setAttribute("aria-label", el.title);
    el.innerHTML = (iconMarkup("web", 14) ?? "") + (iconMarkup("chevron-down", 10) ?? "");
    el.addEventListener("mousedown", (event) => {
      if (event.button !== 0) return;
      event.preventDefault();
      // The popup's actions work in the active editor: make it this one, and get focus back on close.
      view.focus();
      const rect = el.getBoundingClientRect();
      showUrlActions(view.posAtDOM(el), { x: rect.left, y: rect.bottom + 2 });
    });
    return el;
  }
  override ignoreEvent() {
    return true;
  }
}

const urlWidget = Decoration.widget({ widget: new UrlWidget(), side: -1 });

const setUrls = StateEffect.define<DecorationSet>();

const urlsField = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(value, tr) {
    for (const e of tr.effects) if (e.is(setUrls)) return e.value;
    return value.map(tr.changes);
  },
  provide: (f) => EditorView.decorations.from(f),
});

function computeUrls(state: EditorState, controllers: Controller[]): DecorationSet {
  const offsets = controllers.flatMap((c) => [...c.urls, ...c.endpoints.flatMap((e) => e.urls)]);
  return Decoration.set(
    offsets.filter((at) => at <= state.doc.length).map((at) => urlWidget.range(at)),
    true,
  );
}

/** "Actions for URL" of the mapping at `offset` (the method's, else the controller's class mapping). */
function showUrlActions(offset: number, at: { x: number; y: number }): boolean {
  const target = springTarget({ offset });
  const { controller, endpoint } = target ?? {};
  const paths = endpoint?.paths ?? (controller?.urls.length ? controller.paths : []);
  if (!paths.length) return false;
  const item = (action: string, label: string, icon: string): MenuItem =>
    paths.length > 1
      ? {
          label,
          icon,
          submenu: paths.map((path) => ({
            label: path,
            verbatim: true,
            run: () => void executeAction(action, { offset, path }),
          })),
        }
      : { kind: "action", action, label, icon, arg: { offset } };
  const items: MenuItem[] = [item(COPY_URL, "Copy Full URL", "copy")];
  if (endpoint) items.push(item(GENERATE_REQUEST, "Generate Request in HTTP Client", "file-http"));
  else if (controller!.endpoints.length)
    items.push({ kind: "action", action: GENERATE_CONTROLLER_REQUESTS, icon: "file-http", arg: { offset } });
  items.push({ kind: "action", action: MODULE_ENDPOINTS, icon: "toolwindow-endpoints", arg: { offset } });
  showContextMenu(at, items, { title: "Actions for URL" });
  return true;
}

/** The action "Actions for URL": the popup at the caret. */
export function urlActionsAtCaret(): void {
  const target = springTarget();
  if (!target) return;
  const coords = target.view.coordsAtPos(target.at);
  if (!showUrlActions(target.at, { x: coords?.left ?? 0, y: (coords?.bottom ?? 0) + 2 }))
    notifications().notify({ level: "info", title: "No Spring request mapping at the caret", key: "http-generate" });
}

export async function copyUrlAtCaret(arg?: unknown): Promise<void> {
  const target = springTarget(arg);
  if (!target) return;
  const path = target.path ?? target.endpoint?.paths[0] ?? target.controller?.paths[0];
  if (path === undefined) {
    notifications().notify({ level: "info", title: "No Spring request mapping at the caret", key: "http-generate" });
    return;
  }
  try {
    const root = useProject.getState().project?.root ?? null;
    await writeClipboardText(requestAddress(await findHost(target.sourcePath, root, sourceReader), path));
  } catch (err) {
    notifications().notify({
      level: "error",
      title: "Cannot copy the URL",
      body: err instanceof Error ? err.message : String(err),
      key: "http-generate",
    });
  }
}

class SpringMarker extends GutterMarker {
  constructor(readonly mark: Mark) {
    super();
  }
  override eq(other: GutterMarker): boolean {
    return other instanceof SpringMarker && other.mark.key === this.mark.key && other.mark.title === this.mark.title;
  }
  override toDOM(): Node {
    const el = document.createElement("div");
    el.className = styles.runMarker ?? "";
    el.dataset.iconSource = "spring";
    el.title = this.mark.title;
    el.setAttribute("role", "button");
    el.setAttribute("aria-label", this.mark.title);
    el.innerHTML = gutterIconMarkup("gutter-spring-request") ?? "";
    return el;
  }
}

const DEBOUNCE = 400;

export function springEditorExtension(ctx: EditorDocContext): Extension {
  if (!SPRING_LANGUAGES.has(ctx.language) || ctx.virtual || isVirtualUri(ctx.path)) return [];
  const path = ctx.path;
  const detector = ViewPlugin.fromClass(
    class {
      timer: ReturnType<typeof setTimeout> | undefined;
      constructor(readonly view: EditorView) {
        this.schedule(0);
      }
      update(u: ViewUpdate) {
        if (u.docChanged) this.schedule(DEBOUNCE);
      }
      schedule(delay: number) {
        clearTimeout(this.timer);
        this.timer = setTimeout(() => {
          const controllers = controllersIn(this.view.state.doc.toString());
          const found = computeMarks(this.view.state, controllers);
          const urls = computeUrls(this.view.state, controllers);
          if (!RangeSet.eq([this.view.state.field(urlsField)], [urls]))
            this.view.dispatch({ effects: setUrls.of(urls) });
          const cur = this.view.state.field(marksField);
          const same =
            cur.length === found.length &&
            cur.every((m, i) => m.pos === found[i]!.pos && m.offset === found[i]!.offset && m.key === found[i]!.key);
          if (!same) this.view.dispatch({ effects: setMarks.of(found) });
          // Paths built from other classes' constants: load those classes, then mark again.
          if (found.length) {
            const pool = constantPool();
            void pool.load([parseSource(this.view.state.doc.toString())]).then((loaded) => {
              if (loaded && pool === constantPool() && !this.destroyed) this.schedule(0);
            });
          }
        }, delay);
      }
      destroyed = false;
      destroy() {
        this.destroyed = true;
        clearTimeout(this.timer);
      }
    },
  );
  const intentions = (view: EditorView): ContributedIntention[] => {
    // Only files that have mappings (the gutter found some) are parsed again here.
    if (!view.state.field(marksField, false)?.length) return [];
    const text = view.state.doc.toString();
    const { controller, endpoint } = springAt(controllersIn(text), view.state.selection.main.head);
    const out: ContributedIntention[] = [];
    // "Actions for URL" on the lines that show the globe.
    const line = view.state.doc.lineAt(view.state.selection.main.head);
    let url: number | null = null;
    view.state.field(urlsField).between(line.from, line.to, (from) => {
      url = from;
      return false;
    });
    if (url !== null)
      out.push({
        id: URL_ACTIONS,
        label: "Actions for URL",
        icon: "web",
        run: () => urlActionsAtCaret(),
      });
    if (endpoint)
      out.push({
        id: GENERATE_REQUEST,
        label: "Generate Request in HTTP Client",
        icon: "file-http",
        run: () => generateRequests(path, text, [{ endpoint }]),
      });
    if (controller?.endpoints.length)
      out.push({
        id: GENERATE_CONTROLLER_REQUESTS,
        label: "Generate Requests for Controller",
        icon: "file-http",
        run: () =>
          generateRequests(
            path,
            text,
            controller.endpoints.map((e) => ({ endpoint: e })),
          ),
      });
    return out;
  };
  return [
    marksField,
    urlsField,
    detector,
    intentionProviders.of(intentions),
    // In the shared icon area, after the run icons.
    iconAreaSource.of({
      order: 30,
      markers: (view) =>
        gutterIconsOn(view.state, "springRequests")
          ? RangeSet.of(
              view.state.field(marksField).map((m) => new SpringMarker(m).range(m.pos)),
              true,
            )
          : RangeSet.empty,
      mousedown: (view, block, event) => {
        if (event.button !== 0 || !gutterIconsOn(view.state, "springRequests")) return false;
        const el = (event.target as HTMLElement).closest?.('[data-icon-source="spring"]') as HTMLElement | null;
        const mark = el && view.state.field(marksField).find((m) => m.pos === block.from);
        if (!el || !mark) return false;
        const rect = el.getBoundingClientRect();
        event.preventDefault();
        showContextMenu({ x: rect.left, y: rect.bottom + 2 }, mark.items(path, view.state.doc.toString()));
        return true;
      },
    }),
  ];
}
