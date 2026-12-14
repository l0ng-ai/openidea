/**
 * Spring Web in Java / Kotlin editors: a gutter icon on every request mapping
 * and controller, context actions and editor menu items that generate the
 * requests into the `generated-requests.http` scratch and open it.
 */
import { RangeSet, StateEffect, StateField, type EditorState, type Extension } from "@codemirror/state";
import { EditorView, GutterMarker, ViewPlugin, type ViewUpdate } from "@codemirror/view";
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
import { call, commands } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { isVirtualUri } from "@/platform/virtualDocs";
import { gutterIconMarkup, showContextMenu, type MenuItem } from "@/ui";
import { notifications, type MenuGroupContext } from "@/workbench/contributions";
import { constantPool } from "./constants";
import { springAt, springControllers, type Controller, type Endpoint } from "./endpoints";
import { findClientItems } from "./feignNavigation";
import { bodyLookup, findHost, renderRequest, skeleton, type SourceReader } from "./request";
import { parseSource } from "./source";
import styles from "../HttpClient.module.css";

export const SPRING_LANGUAGES = new Set(["java", "kotlin"]);
export const GENERATE_REQUEST = "http.generateSpringRequest";
export const GENERATE_CONTROLLER_REQUESTS = "http.generateSpringControllerRequests";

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

/** The generate actions at the caret of the active editor. */
export async function generateAtCaret(scope: "endpoint" | "controller"): Promise<void> {
  const e = activeEditor();
  if (!e || !SPRING_LANGUAGES.has(e.ctx.language)) return;
  const text = e.view.state.doc.toString();
  const { controller, endpoint } = springAt(controllersIn(text), e.view.state.selection.main.head);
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
    e.ctx.path,
    text,
    endpoints.map((x) => ({ endpoint: x })),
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

function computeMarks(state: EditorState): Mark[] {
  const doc = state.doc;
  const marks: Mark[] = [];
  const lineStart = (offset: number) => doc.lineAt(Math.min(offset, doc.length)).from;
  for (const c of controllersIn(doc.toString())) {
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
          const found = computeMarks(this.view.state);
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
