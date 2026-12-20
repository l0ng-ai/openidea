import { RangeSet, StateEffect, StateField, Text, type Extension } from "@codemirror/state";
import { EditorView, GutterMarker, ViewPlugin, type ViewUpdate } from "@codemirror/view";
import {
  activeEditor,
  editorsFor,
  iconAreaSource,
  invalidateNavigationProviders,
  onEditorEvent,
  registerNavigationProvider,
  useEditorRegistry,
  type EditorDocContext,
} from "@/editor/api";
import { docOf } from "@/editor/lsp/lsp";
import { locationItems, navigateTo, startGesture } from "@/editor/lsp/navigation";
import { caretAnchor, openPopup, type ListPopupItem } from "@/editor/lsp/popupStore";
import { executeAction } from "@/platform/actions";
import { tx } from "@/platform/i18n";
import { call, commands, nextRequestId, onIdeEvent, type Location, type ProjectInfo } from "@/platform/ipc";
import { isSameOrInside } from "@/platform/paths";
import { projectFolder, relativePath, useProject } from "@/platform/project";
import { streamSearch } from "@/platform/textSearch";
import { gutterIconMarkup, type MenuItem } from "@/ui";
import { notifications, type MenuGroupContext } from "@/workbench/contributions";
import {
  callsEndpoint,
  controllerMethods,
  feignMethods,
  MAX_NAVIGATION_SOURCE,
  type HttpShape,
  type MappedMethod,
} from "./feign";
import { restCalls, type RestCall } from "./restCalls";
import { allClasses, parseSource } from "./source";
import { clearRouteIndex, controllerIndex, feignClientIndex, isRouteSource, routeSourceTouched } from "./routeIndex";
import { isServiceConfiguration, loadServiceName, sourceModule } from "./serviceIdentity";
import styles from "../HttpClient.module.css";

export const GO_TO_FEIGN_ENDPOINT = "http.goToFeignEndpoint";
export const FIND_FEIGN_CLIENTS = "http.findFeignClients";
const TARGET_LIMIT = 256;
const serviceNames = new Map<string, Promise<string | null>>();
const changedSources = new Set<string>();
let epoch = 0;

function projectKey(project: ProjectInfo | null): string {
  return JSON.stringify([project?.root, project?.workspace?.projects, project?.trusted]);
}
function inside(project: ProjectInfo, path: string): boolean {
  const folder = projectFolder(project, path);
  return !!folder && isSameOrInside(path, folder.root);
}
async function read(path: string): Promise<string> {
  return editorsFor(path)[0]?.view.state.doc.toString() ?? (await call(commands.fsReadText(path)));
}
/** Forgets resolved targets and service names; the disk route index stays. */
function refresh() {
  epoch++;
  serviceNames.clear();
  invalidateNavigationProviders();
}
function invalidate() {
  refresh();
  clearRouteIndex();
}

function named(module: string): Promise<string | null> {
  let pending = serviceNames.get(module);
  if (!pending) {
    if (serviceNames.size >= 128) serviceNames.clear();
    pending = loadServiceName(module, { directory: (path) => call(commands.fsReadDir(path)), read });
    serviceNames.set(module, pending);
  }
  return pending;
}

interface FeignLocation extends Location {
  name: string;
  possible?: boolean;
}

function location(path: string, doc: Text, method: MappedMethod): FeignLocation {
  const from = doc.lineAt(method.nameFrom);
  return {
    path,
    name: method.name,
    range: {
      start: { line: from.number - 1, col: method.nameFrom - from.from },
      end: { line: from.number - 1, col: method.nameTo - from.from },
    },
  };
}

function lookupScope(source: string) {
  const project = useProject.getState().project;
  if (!project?.trusted || !inside(project, source)) return null;
  const key = projectKey(project),
    started = epoch;
  return { project, stale: () => started !== epoch || key !== projectKey(useProject.getState().project) };
}

function controllerService(project: ProjectInfo, path: string): Promise<string | null> {
  const module = sourceModule(path);
  const folder = projectFolder(project, path);
  return module && folder && isSameOrInside(module, folder.root) ? named(module) : Promise.resolve(null);
}

/** The disk index narrows the search. Open and recently edited files may contain new
 * mappings, and the current source supplies the identifier range we actually open. */
async function* currentMappings<T>(
  scope: NonNullable<ReturnType<typeof lookupScope>>,
  indexedPaths: string[],
  parse: (text: string) => T[],
  matches: (method: T) => boolean,
  limit = TARGET_LIMIT,
) {
  const paths = new Set([...new Set(indexedPaths)].slice(0, limit));
  const overlays = new Set([...changedSources, ...[...useEditorRegistry.getState().editors].map((e) => e.ctx.path)]);
  for (const path of [...overlays].filter((p) => isRouteSource(p) && inside(scope.project, p)).slice(0, TARGET_LIMIT))
    paths.add(path);
  for (const path of [...paths].sort()) {
    if (scope.stale()) return;
    // oxlint-disable-next-line no-await-in-loop -- yields one parsed file at a time; staleness is checked before and after the read
    const text = await read(path).catch(() => null);
    if (scope.stale()) return;
    if (text === null || text.length > MAX_NAVIGATION_SOURCE) continue;
    const methods = parse(text).filter(matches);
    if (methods.length) yield { path, doc: Text.of(text.split("\n")), methods };
  }
}

export async function feignTargets(
  source: string,
  client: HttpShape & { service: string | null },
): Promise<FeignLocation[]> {
  const scope = lookupScope(source);
  if (!scope) return [];
  const indexed = await controllerIndex(scope.project.root);
  if (scope.stale()) return [];
  const matches = (method: HttpShape) => callsEndpoint(client, method);
  const paths = indexed
    .filter(matches)
    .map((entry) => entry.path)
    .sort();
  const result: FeignLocation[] = [];
  for await (const { path, doc, methods } of currentMappings(scope, paths, controllerMethods, matches)) {
    const service = client.service && (await controllerService(scope.project, path));
    if (service && service !== client.service) continue;
    for (const method of methods) {
      result.push(location(path, doc, method));
      if (result.length === TARGET_LIMIT) break;
    }
    if (result.length === TARGET_LIMIT) break;
  }
  return scope.stale() ? [] : result;
}

/** `complete` is false when the project search for REST calls failed or stopped at its limit. */
export interface ClientLookup {
  targets: FeignLocation[];
  complete: boolean;
}

export async function feignClients(source: string, controller: MappedMethod): Promise<ClientLookup> {
  const none = { targets: [], complete: true };
  const scope = lookupScope(source);
  if (!scope) return none;
  const [indexed, service] = await Promise.all([
    feignClientIndex(scope.project.root),
    controllerService(scope.project, source),
  ]);
  if (scope.stale()) return none;
  const matches = (client: HttpShape & { service: string | null }) =>
    (!service || !client.service || client.service === service) && callsEndpoint(client, controller);
  const candidates = indexed.filter(matches);
  // Keep named clients ahead of ambiguous ones when the candidate limit is reached.
  const paths = [
    ...candidates
      .filter((entry) => service && entry.service)
      .map((entry) => entry.path)
      .sort(),
    ...candidates
      .filter((entry) => !service || !entry.service)
      .map((entry) => entry.path)
      .sort(),
  ];
  const confirmed: FeignLocation[] = [],
    possible: FeignLocation[] = [];
  for await (const { path, doc, methods } of currentMappings(scope, paths, feignMethods, matches)) {
    for (const method of methods) {
      if (service && method.service) confirmed.push(location(path, doc, method));
      else if (possible.length < TARGET_LIMIT) possible.push({ ...location(path, doc, method), possible: true });
      if (confirmed.length === TARGET_LIMIT) break;
    }
    if (confirmed.length === TARGET_LIMIT) break;
  }
  let complete = true;
  if (confirmed.length < TARGET_LIMIT && !scope.stale()) {
    const search = await callerFiles(controller);
    complete = search.complete;
    // Go to Declaration falls back to every service for a host no module is named after.
    const reached = new Map<string, Promise<boolean>>();
    const reaches = (path: string, rest: RestCall) => {
      const key = JSON.stringify([rest.service, rest.methods, rest.paths]);
      let found = reached.get(key);
      if (!found) {
        found = restTargets(path, rest).then((ts) => ts.some((t) => t.path === source && t.name === controller.name));
        reached.set(key, found);
      }
      return found;
    };
    for await (const { path, doc, methods } of currentMappings(
      scope,
      search.files.filter((p) => inside(scope.project, p)),
      restCalls,
      (rest) => callsEndpoint(rest, controller),
      // Search hits are only candidates: all are checked, the result count is what is limited.
      Infinity,
    )) {
      const callers = methodSpans(doc.toString());
      for (const rest of methods) {
        if (service && rest.service === service) confirmed.push(callLocation(path, doc, rest, callers));
        else if (
          possible.length < TARGET_LIMIT &&
          // oxlint-disable-next-line no-await-in-loop -- one lookup per distinct URL shape, checked against the scope below
          (!service || !rest.service || (await reaches(path, rest)))
        )
          possible.push({ ...callLocation(path, doc, rest, callers), possible: true });
        if (confirmed.length === TARGET_LIMIT || scope.stale()) break;
      }
      if (confirmed.length === TARGET_LIMIT) break;
    }
  }
  return scope.stale() ? none : { targets: [...confirmed, ...possible].slice(0, TARGET_LIMIT), complete };
}

/**
 * Project sources with a first argument shaped like one of `controller`'s paths, as `restCalls`
 * reads a URL literal; `complete` is false when the search failed or stopped at its limit.
 */
async function callerFiles(controller: MappedMethod): Promise<{ files: string[]; complete: boolean }> {
  const segment = (s: string) =>
    /^\{[\w.-]+\}$/.test(s) ? '[^/"?#]+' : `(?:${s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}|\\{[\\w.-]+\\})`;
  const shapes = controller.paths.map((p) => {
    const segments = p.split("/").filter(Boolean);
    return segments.length ? `/+${segments.map(segment).join("/+")}` : "";
  });
  const files: string[] = [];
  const summary = await streamSearch(
    nextRequestId(),
    {
      pattern: `(?:\\(|^)\\s*"(?:https?://[^/"?#]*)?(?:${shapes.join("|")})/*(?:[?#][^"]*)?"\\s*(?:[,)]|$)`,
      isRegex: true,
      caseSensitive: true,
      wholeWord: false,
      include: ["*.java", "*.kt", "*.kts"],
      exclude: [],
      scope: { kind: "project" },
      maxMatches: 0,
      skipLargeFiles: true,
    },
    (file) => files.push(file.path),
  ).catch(() => null);
  return { files, complete: !!summary && !summary.limitHit && !summary.cancelled };
}

/** The methods of a source, top-level Kotlin functions included, named as the chooser shows them. */
function methodSpans(text: string): { name: string; start: number; end: number }[] {
  const file = parseSource(text);
  return [
    ...file.methods.map((m) => ({ name: m.name, start: m.start, end: m.end })),
    ...allClasses(file).flatMap((c) =>
      c.methods.map((m) => ({ name: `${c.name}.${m.name}`, start: m.start, end: m.end })),
    ),
  ];
}

/** A call's URL literal, named after the innermost method that makes it. */
function callLocation(path: string, doc: Text, rest: RestCall, callers: ReturnType<typeof methodSpans>): FeignLocation {
  const caller = callers.filter((m) => m.start <= rest.from && rest.to <= m.end).sort((a, b) => b.start - a.start)[0];
  const line = doc.lineAt(rest.from);
  return {
    path,
    name: caller?.name ?? doc.sliceString(rest.from, rest.to),
    range: {
      start: { line: line.number - 1, col: rest.from - line.from },
      end: { line: line.number - 1, col: rest.to - line.from },
    },
  };
}

/** A bare host is a service id only behind @LoadBalanced; when no module has that name, it is a DNS name. */
export async function restTargets(source: string, call: RestCall): Promise<FeignLocation[]> {
  const targets = await feignTargets(source, call);
  return targets.length || !call.service ? targets : feignTargets(source, { ...call, service: null });
}

export function registerFeignNavigation(): () => void {
  invalidate();
  const unregister = registerNavigationProvider(async (view, offset) => {
    const doc = docOf(view);
    if (!doc || doc.virtual || !["java", "kotlin"].includes(doc.language)) return null;
    const text = view.state.doc.toString();
    const at = (l: { from: number; to: number }) => l.from <= offset && offset < l.to;
    const client = feignMethods(text).find((c) => c.links.some(at));
    const link = client?.links.find(at);
    if (client && link) return { ...link, targets: await feignTargets(doc.path, client) };
    const rest = restCalls(text).find(at);
    return rest ? { from: rest.from, to: rest.to, targets: await restTargets(doc.path, rest) } : null;
  });
  const filesystem = onIdeEvent("fsChanged", (event) => {
    const paths = [...event.created, ...event.modified, ...event.removed];
    // The route index reads changed sources again itself.
    if (paths.some(isServiceConfiguration)) invalidate();
    else if (paths.some(isRouteSource)) refresh();
  });
  const editors = onEditorEvent((event) => {
    if (
      !["docChanged", "docSaved", "docClosed"].includes(event.type) ||
      !event.path ||
      (!isRouteSource(event.path) && !isServiceConfiguration(event.path))
    )
      return;
    if (event.type === "docChanged") {
      if (isRouteSource(event.path) && changedSources.size < 256) changedSources.add(event.path);
      // Unsaved text is overlaid on the disk index: typing must not rescan the project.
      refresh();
      return;
    }
    changedSources.delete(event.path);
    refresh();
    routeSourceTouched(event.path);
  });
  const projects = useProject.subscribe((state, previous) => {
    if (projectKey(state.project) === projectKey(previous.project)) return;
    changedSources.clear();
    invalidate();
  });
  return () => {
    unregister();
    filesystem();
    editors();
    projects();
    changedSources.clear();
    invalidate();
  };
}

function clientItem(target: FeignLocation): ListPopupItem {
  const project = useProject.getState().project;
  const folder = projectFolder(project, target.path);
  const path = folder ? relativePath(folder.root, target.path) : target.path;
  const display = project?.workspace && folder ? `${folder.name}/${path}` : path;
  const { line, col } = target.range.start;
  return {
    id: `${target.path}:${line}:${col}`,
    label: target.name,
    detail: `${display}:${line + 1}`,
    preview: target.possible ? tx("Possible match") : undefined,
    symbol: "method",
    location: { path: target.path, line },
    run: () => navigateTo(target),
  };
}

export async function navigateFeign(direction: "endpoint" | "clients", arg?: unknown): Promise<void> {
  const requested = arg as { path?: unknown; offset?: unknown } | undefined;
  const editor = typeof requested?.path === "string" ? editorsFor(requested.path)[0] : activeEditor();
  if (!editor || editor.ctx.virtual || !["java", "kotlin"].includes(editor.ctx.language)) return;
  const scope = lookupScope(editor.ctx.path);
  if (!scope) return;
  const view = editor.view,
    before = view.state.doc;
  const offset = typeof requested?.offset === "number" ? requested.offset : view.state.selection.main.head;
  const atCaret = (m: MappedMethod) => m.from <= offset && offset <= m.to;
  // A later lookup from this editor (or any go-to gesture) drops this one's answer.
  const superseded = startGesture(view);
  const stale = () =>
    superseded() ||
    view.state.doc !== before ||
    scope.stale() ||
    !editorsFor(editor.ctx.path).some((e) => e.view === view);
  try {
    let targets: FeignLocation[];
    let complete = true;
    if (direction === "clients") {
      const controller = controllerMethods(before.toString()).find(atCaret);
      if (!controller) {
        notifications().notify({
          level: "info",
          title: tx("No Spring request mapping at the caret"),
          key: "feign-navigation",
        });
        return;
      }
      ({ targets, complete } = await feignClients(editor.ctx.path, controller));
    } else {
      const client = feignMethods(before.toString()).find(atCaret);
      if (!client) return;
      targets = await feignTargets(editor.ctx.path, client);
    }
    if (stale()) return;
    if (!complete)
      notifications().notify({
        level: "warning",
        title: tx("Some files could not be searched"),
        key: "feign-navigation",
      });
    if (!targets.length) {
      if (!complete) return;
      notifications().notify({
        level: "info",
        title: direction === "clients" ? tx("No matching clients found") : tx("No matching Feign endpoint found"),
        key: "feign-navigation",
      });
    } else if (targets.length === 1 && !targets[0]!.possible && complete) await navigateTo(targets[0]!);
    else {
      const items = direction === "clients" ? targets.map(clientItem) : await locationItems(targets);
      if (stale()) return;
      openPopup({
        kind: "list",
        targetKind: "feignEndpoint",
        title: direction === "clients" ? tx("Clients") : tx("Choose Feign Endpoint"),
        anchor: caretAnchor(view, Math.min(offset, before.length)),
        items: items.map((item) => ({ ...item, run: () => (stale() ? undefined : item.run()) })),
      });
    }
  } catch (error) {
    if (!stale())
      notifications().notify({
        level: "error",
        title: direction === "clients" ? tx("Cannot find clients") : tx("Cannot navigate to Feign endpoint"),
        body: String(error),
        key: "feign-navigation",
      });
  }
}

export function findClientItems(path: string, text: string, offset: number): MenuItem[] {
  if (!lookupScope(path) || !controllerMethods(text).some((method) => method.nameFrom === offset)) return [];
  return [{ kind: "action", action: FIND_FEIGN_CLIENTS, icon: "search", arg: { path, offset } }];
}

export function feignMenuItems(context: MenuGroupContext): MenuItem[] {
  const editor = activeEditor();
  if (!editor || editor.ctx.path !== context.paths[0]) return [];
  const offset = editor.view.state.selection.main.head;
  return feignMethods(editor.view.state.doc.toString()).some((c) => c.from <= offset && offset <= c.to)
    ? [{ kind: "action", action: GO_TO_FEIGN_ENDPOINT, icon: "arrow-right" }]
    : [];
}

type Mark = { pos: number; offset: number };
const setMarks = StateEffect.define<Mark[]>();
const marks = StateField.define<Mark[]>({
  create: () => [],
  update(value, transaction) {
    for (const effect of transaction.effects) if (effect.is(setMarks)) return effect.value;
    return transaction.docChanged ? [] : value;
  },
});
class FeignMarker extends GutterMarker {
  constructor(
    readonly path: string,
    readonly offset: number,
  ) {
    super();
  }
  override eq(other: GutterMarker) {
    return other instanceof FeignMarker && other.path === this.path && other.offset === this.offset;
  }
  override toDOM(): Node {
    const button = document.createElement("button");
    button.type = "button";
    button.className = styles.runMarker ?? "";
    button.dataset.iconSource = "feign";
    button.title = tx("Go to Feign Endpoint");
    button.setAttribute("aria-label", button.title);
    button.innerHTML = gutterIconMarkup("arrow-right") ?? "";
    button.onclick = (event) => {
      event.preventDefault();
      event.stopPropagation();
      void executeAction(GO_TO_FEIGN_ENDPOINT, { path: this.path, offset: this.offset });
    };
    return button;
  }
}

export function feignEditorExtension(context: EditorDocContext): Extension {
  if (context.virtual || !["java", "kotlin"].includes(context.language)) return [];
  return [
    marks,
    ViewPlugin.fromClass(
      class {
        timer: ReturnType<typeof setTimeout> | undefined;
        constructor(readonly view: EditorView) {
          this.schedule(0);
        }
        update(update: ViewUpdate) {
          if (update.docChanged) this.schedule(400);
        }
        schedule(delay: number) {
          clearTimeout(this.timer);
          this.timer = setTimeout(() => {
            const found = feignMethods(this.view.state.doc.toString()).map((c) => ({
              pos: this.view.state.doc.lineAt(c.nameFrom).from,
              offset: c.nameFrom,
            }));
            this.view.dispatch({
              effects: setMarks.of(found.filter((m, i) => found.findIndex((v) => v.pos === m.pos) === i)),
            });
          }, delay);
        }
        destroy() {
          clearTimeout(this.timer);
        }
      },
    ),
    iconAreaSource.of({
      order: 31,
      markers: (view) =>
        RangeSet.of(
          view.state.field(marks).map((m) => new FeignMarker(context.path, m.offset).range(m.pos)),
          true,
        ),
    }),
  ];
}
