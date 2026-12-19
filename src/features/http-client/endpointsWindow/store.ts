/** The shared endpoint model as the Endpoints tool window reads it. */
import { create } from "zustand";
import { call, commands, isTauri, onIdeEvent } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { isRemoteWindow } from "@/platform/remote";
import { isWebMode } from "@/platform/webBridge";
import { onEndpointsChanged, searchEndpoints } from "@/workbench/contributions";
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

let refreshSeq = 0;

/** Give startup work a head start even when a small project's index is ready immediately. */
const PRELOAD_DELAY = 1_000;

/** Warm the built-in providers' own caches once per project. Plugin endpoints stay on demand. */
function installEndpointPreload(): () => void {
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

  function schedule() {
    const { project, opening } = useProject.getState();
    if (warmed || timer !== undefined || idle !== undefined || opening || !project?.trusted) return;
    // The route source commands are desktop-only.
    if (isRemoteWindow() || isWebMode()) return;
    const current = generation;
    const warm = () => {
      if (current !== generation) return;
      idle = undefined;
      const { loaded, loading } = useEndpoints.getState();
      if (loaded || loading || isRemoteWindow() || isWebMode()) return;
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
    }, PRELOAD_DELAY);
  }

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
  if (isTauri()) schedule();
  return () => {
    cancel();
    offProject();
    offIndex();
  };
}

/** Reads every registered endpoint provider again. */
export async function refreshEndpoints(): Promise<void> {
  const seq = ++refreshSeq;
  const project = useProject.getState().project;
  const root = project?.root ?? null;
  if (!root) {
    useEndpoints.setState({ endpoints: [], loading: false, loaded: true, error: null });
    return;
  }
  useEndpoints.setState({ loading: true, error: null });
  try {
    const found = await searchEndpoints(root);
    if (seq !== refreshSeq || root !== (useProject.getState().project?.root ?? null)) return;
    useEndpoints.setState({
      endpoints: found.map((e, index) => endpointRow(e, index, useProject.getState().project)),
      loading: false,
      loaded: true,
      error: null,
    });
  } catch (error) {
    if (seq !== refreshSeq || root !== (useProject.getState().project?.root ?? null)) return;
    useEndpoints.setState({
      loading: false,
      loaded: true,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

/** Keeps an opened window in step with endpoint providers and the open project. */
export function installEndpointsStore(onProjectChange?: () => void): () => void {
  const stopPreload = installEndpointPreload();
  const unsubscribe = onEndpointsChanged(() => {
    const s = useEndpoints.getState();
    if (s.loaded || s.loading) void refreshEndpoints();
  });
  const projectUnsubscribe = useProject.subscribe((state, previous) => {
    if (state.project?.root !== previous.project?.root) {
      refreshSeq++;
      useEndpoints.setState({ endpoints: [], loading: false, loaded: false, error: null });
      onProjectChange?.();
    }
  });
  return () => {
    refreshSeq++;
    stopPreload();
    unsubscribe();
    projectUnsubscribe();
  };
}
