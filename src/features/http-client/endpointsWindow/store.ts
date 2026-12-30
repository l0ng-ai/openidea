/** The shared endpoint model as the Endpoints tool window reads it. */
import { create } from "zustand";
import { call, commands, isTauri, onIdeEvent } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { onEndpointsChanged, searchEndpoints } from "@/workbench/contributions";
import { indexKey } from "../indexKey";
import { endpointRow, type EndpointRow } from "./model";

interface EndpointsState {
  endpoints: EndpointRow[];
  loading: boolean;
  /** Answered at least once for this project. */
  loaded: boolean;
  error: string | null;
}

export const useEndpoints = create<EndpointsState>(() => ({
  endpoints: [],
  loading: false,
  loaded: false,
  error: null,
}));

/** The refresh under way; `again` when something changed since it last asked the providers. */
let refresh: { key: string; root: string; again: boolean; done: Promise<void> } | null = null;

/** Give startup work a head start even when a small project's index is ready immediately. */
const PRELOAD_DELAY = 1_000;

let warmUp = () => {};

/**
 * Reads the endpoints ahead of the window's first use, called when the pointer reaches its button
 * or it opens; projects opened later in this window are then read once indexed. Not before: the
 * route files of a large project are tens of MB that a session without the window never needs.
 */
export const preloadEndpoints = () => warmUp();

/** Warm the built-in providers' own caches once per project. Plugin endpoints stay on demand. */
function installEndpointPreload(): () => void {
  let wanted = false;
  let warmed = false;
  let generation = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let idle: number | undefined;
  let indexed = false;

  function cancel() {
    generation++;
    indexed = false;
    clearTimeout(timer);
    if (idle !== undefined && typeof cancelIdleCallback === "function") cancelIdleCallback(idle);
    timer = undefined;
    idle = undefined;
  }

  function schedule(delay = PRELOAD_DELAY) {
    const { project, opening } = useProject.getState();
    if (!wanted || warmed || timer !== undefined || idle !== undefined || opening || !project?.trusted) return;
    const current = generation;
    const warm = () => {
      if (current !== generation) return;
      idle = undefined;
      const { loaded, loading } = useEndpoints.getState();
      if (loaded || loading) return;
      warmed = true;
      void searchEndpoints(project.root, (id) => id.startsWith("http."));
    };
    timer = setTimeout(async () => {
      const { loaded, loading } = useEndpoints.getState();
      if (loaded || loading) return;
      // A warm index may have finished before openProject returned, with no event left to receive.
      if (!indexed) {
        const status = await call(commands.indexStatus()).catch(() => null);
        if (current !== generation) return;
        if (!indexed && (!status || status.indexing || !status.files)) {
          timer = undefined;
          return;
        }
      }
      timer = undefined;
      if (typeof requestIdleCallback === "function") idle = requestIdleCallback(warm);
      else warm();
    }, delay);
  }

  warmUp = () => {
    if (wanted) return;
    wanted = true;
    if (isTauri()) schedule(0);
  };

  const offIndex = onIdeEvent("indexState", (event) => {
    if (warmed) return;
    if (event.indexing) cancel();
    else if (event.files > 0) {
      indexed = true;
      schedule();
    }
  });
  const offProject = useProject.subscribe((state, previous) => {
    const changed =
      state.project?.root !== previous.project?.root || state.project?.trusted !== previous.project?.trusted;
    if (!changed && state.opening === previous.opening) return;
    cancel();
    if (changed) warmed = false;
    if (isTauri()) schedule();
  });
  return () => {
    warmUp = () => {};
    cancel();
    offProject();
    offIndex();
  };
}

/**
 * Reads every registered endpoint provider again. One pass runs at a time: a build changes the project many
 * times in a row, and a pass for each would look the same classes up side by side.
 */
export async function refreshEndpoints(): Promise<void> {
  const project = useProject.getState().project;
  const root = project?.root ?? null;
  if (!root) {
    refresh = null;
    useEndpoints.setState({ endpoints: [], loading: false, loaded: true, error: null });
    return;
  }
  // With other workspace members, what is being read no longer fits: start over at once.
  const key = indexKey(root, project);
  if (refresh?.key === key) {
    refresh.again = true;
    return refresh.done;
  }
  const current = { key, root, again: false, done: Promise.resolve() };
  refresh = current;
  current.done = readEndpoints(current);
  return current.done;
}

async function readEndpoints(current: NonNullable<typeof refresh>): Promise<void> {
  const { root } = current;
  const replaced = () => refresh !== current || root !== (useProject.getState().project?.root ?? null);
  try {
    do {
      current.again = false;
      useEndpoints.setState({ loading: true, error: null });
      try {
        // oxlint-disable-next-line no-await-in-loop -- the next pass starts once this one is shown
        const found = await searchEndpoints(root);
        if (replaced()) break;
        useEndpoints.setState({
          endpoints: found.map((e, index) => endpointRow(e, index, useProject.getState().project)),
          loading: current.again,
          loaded: true,
          error: null,
        });
      } catch (error) {
        if (replaced()) break;
        useEndpoints.setState({
          loading: current.again,
          loaded: true,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    } while (current.again);
  } finally {
    if (refresh === current) refresh = null;
  }
}

/** Keeps an opened window in step with endpoint providers and the open project. */
export function installEndpointsStore(onProjectChange?: () => void): () => void {
  const stopPreload = installEndpointPreload();
  const unsubscribe = onEndpointsChanged((providersChanged) => {
    const s = useEndpoints.getState();
    if (!s.loaded && !s.loading) return;
    // What is being read lacks a new provider's endpoints or has a removed one's: start over at once.
    if (providersChanged) refresh = null;
    void refreshEndpoints();
  });
  const projectUnsubscribe = useProject.subscribe((state, previous) => {
    if (state.project?.root !== previous.project?.root) {
      refresh = null;
      useEndpoints.setState({ endpoints: [], loading: false, loaded: false, error: null });
      onProjectChange?.();
    }
  });
  return () => {
    refresh = null;
    stopPreload();
    unsubscribe();
    projectUnsubscribe();
  };
}
