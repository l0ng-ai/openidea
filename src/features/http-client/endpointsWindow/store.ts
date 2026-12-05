/** The shared endpoint model as the Endpoints tool window reads it. */
import { create } from "zustand";
import { useProject } from "@/platform/project";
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
    unsubscribe();
    projectUnsubscribe();
  };
}
