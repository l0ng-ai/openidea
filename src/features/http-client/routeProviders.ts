/**
 * The endpoint providers of the built-in web frameworks. Each language's route parser and index
 * loads once the project has sources that declare routes, or an editor asks for a file's own; until
 * then a placeholder answers for it.
 */
import type { RouteSource } from "@/bindings";
import { onIdeEvent } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { endpointsChanged, onBuildSynced, registerEndpointProvider, searchEndpoints } from "@/workbench/contributions";
import { primeRouteSources, readRouteSources, type RouteSourcesCommand } from "./routeSources";

interface RouteLanguage<M> {
  /** The providers the module registers in place of the placeholders. */
  ids: readonly string[];
  /** The project's files that may declare routes, as the backend finds them. */
  sources: RouteSourcesCommand;
  /** Files whose change may bring the first route. */
  files: RegExp;
  load: () => Promise<M>;
  register: (module: M) => () => void;
}

interface LazyRoutes<M> {
  register(): () => void;
  /** The index module, kept up to date from then on. */
  load(): Promise<M>;
}

function lazyRoutes<M>({ ids, sources, files, load, register }: RouteLanguage<M>): LazyRoutes<M> {
  let active = false;
  let pending: Promise<M> | null = null;
  let disposers: (() => void)[] = [];
  /** Counts what may change the sources' answer. */
  let changes = 0;
  let asked: { root: string; changes: number; sources: Promise<RouteSource[]> } | null = null;

  const loaded = () =>
    (pending ??= load().then(
      (module) => {
        if (active) disposers.push(register(module));
        return module;
      },
      (error: unknown) => {
        pending = null;
        throw error;
      },
    ));

  function ask(root: string) {
    if (asked?.root !== root || asked.changes !== changes) {
      const question = { root, changes, sources: readRouteSources(sources) };
      question.sources.catch(() => {
        if (asked === question) asked = null;
      });
      asked = question;
    }
    return asked;
  }

  async function endpoints(id: string, root: string) {
    if (!pending) {
      const project = useProject.getState().project;
      if (project && !project.trusted) return [];
      const question = ask(root);
      const found = await question.sources;
      if (!found.length) return [];
      const first = !pending;
      await loaded();
      // Nothing changed meanwhile: the index starts from this answer instead of asking again.
      if (first && asked === question && question.changes === changes) primeRouteSources(sources, found);
      asked = null;
    } else await loaded();
    return searchEndpoints(root, (provider) => provider === id);
  }

  const mayMatter = (path: string) => files.test(path) || !/\.[^/\\]+$/.test(path);

  return {
    load: loaded,
    register() {
      active = true;
      const changed = () => {
        changes++;
        // Loaded, the index itself says when its routes changed.
        if (!pending && asked) endpointsChanged();
      };
      disposers = [
        ...ids.map((id) =>
          registerEndpointProvider({ id, placeholder: true, endpoints: (root) => endpoints(id, root) }),
        ),
        useProject.subscribe((state, previous) => {
          if (state.project !== previous.project) {
            changes++;
            asked = null;
          }
        }),
        onIdeEvent("fsChanged", (e) => {
          if (e.ignoreRules?.length || [...e.created, ...e.modified, ...e.removed].some(mayMatter)) changed();
        }),
        onIdeEvent("excludedDirsChanged", changed),
        onBuildSynced(changed),
      ];
      return () => {
        active = false;
        pending = null;
        asked = null;
        for (const dispose of disposers.splice(0).reverse()) dispose();
      };
    },
  };
}

export const goRoutes = lazyRoutes({
  ids: ["http.go"],
  sources: "goRouteSources",
  files: /\.go$/i,
  load: () => import("./go/routeIndex"),
  register: (m) => m.registerGoEndpointProvider(),
});

export const nodeRoutes = lazyRoutes({
  ids: ["http.node"],
  sources: "nodeRouteSources",
  files: /\.(?:[cm]?[jt]s|[jt]sx)$/i,
  load: () => import("./node/routeIndex"),
  register: (m) => m.registerNodeEndpointProvider(),
});

export const pythonRoutes = lazyRoutes({
  ids: ["http.python"],
  sources: "pythonRouteSources",
  files: /\.py$/i,
  load: () => import("./python/routeIndex"),
  register: (m) => m.registerPythonEndpointProvider(),
});

export const phpRoutes = lazyRoutes({
  ids: ["http.php"],
  sources: "phpRouteSources",
  files: /\.(?:php|ya?ml)$/i,
  load: () => import("./php/routeIndex"),
  register: (m) => m.registerPhpEndpointProvider(),
});

export const aspnetRoutes = lazyRoutes({
  ids: ["http.aspnet"],
  sources: "aspnetRouteSources",
  files: /\.(?:cs|cshtml)$/i,
  load: () => import("./aspnet/routeIndex"),
  register: (m) => m.registerAspnetEndpointProvider(),
});

/** Spring, JAX-RS and Micronaut read the same Java and Kotlin sources. */
export const javaRoutes = lazyRoutes({
  ids: ["http.spring", "http.jaxrs", "http.micronaut"],
  sources: "springRouteSources",
  files: /\.(?:java|kt)$/i,
  load: () => import("./spring/javaRoutes"),
  register: (m) => m.registerJavaEndpointProviders(),
});

/** All of them, in the order their endpoints are listed. */
export function registerRouteProviders(): () => void {
  const disposers = [javaRoutes, pythonRoutes, phpRoutes, aspnetRoutes, nodeRoutes, goRoutes].map((routes) =>
    routes.register(),
  );
  return () => disposers.reverse().forEach((dispose) => dispose());
}
