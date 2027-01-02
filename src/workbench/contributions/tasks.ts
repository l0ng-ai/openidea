import { createElement, type ComponentType, type ReactNode } from "react";
import { create } from "zustand";

export type ProgressSurface = "status-bar" | "task-list" | "modal-dialog";

/** Maximum concurrent plugin progress-bar pages rendered inside the Background Tasks list. */
export const TASK_LIST_SKIN_LIMIT = 4;

/** The operation the host is currently showing, as seen by its skin. */
export interface ProgressSnapshot {
  title: string;
  message: string | null;
  /** 0..1, or null when indeterminate. */
  fraction: number | null;
  done: boolean;
}

export interface ProgressSlotProps {
  surface?: ProgressSurface;
  snapshot: ProgressSnapshot;
  fallback: ReactNode;
  /** Optional live source when progress can change before React commits. */
  source?: {
    get(): ProgressSnapshot | null;
    subscribe(listener: () => void): () => void;
  };
}

export function progressFraction(fraction: number | null | undefined, done = false): number | null {
  return done ? 1 : fraction != null && Number.isFinite(fraction) ? Math.max(0, Math.min(1, fraction)) : null;
}

const useProgressRenderer = create<{ component: ComponentType<ProgressSlotProps> | null }>(() => ({ component: null }));

export function provideProgressRenderer(component: ComponentType<ProgressSlotProps>): () => void {
  useProgressRenderer.setState({ component });
  return () => {
    if (useProgressRenderer.getState().component === component) useProgressRenderer.setState({ component: null });
  };
}

export function ProgressSlot(props: ProgressSlotProps): ReactNode {
  const Renderer = useProgressRenderer((s) => s.component);
  return Renderer ? createElement(Renderer, props) : props.fallback;
}

export interface ProgressSkinRegistration {
  pluginId: string;
  view: string;
  width: number;
  height: number;
  surfaces?: readonly ProgressSurface[];
}

const DEFAULT_SURFACES: readonly ProgressSurface[] = ["status-bar"];

export const useProgressSkin = create<{
  skins: Record<ProgressSurface, ProgressSkinRegistration | null>;
}>(() => ({
  skins: { "status-bar": null, "task-list": null, "modal-dialog": null },
}));

const candidates = new Set<{ skin: ProgressSkinRegistration; eligible: boolean }>();

function firstEligible(surface: ProgressSurface): ProgressSkinRegistration | null {
  for (const candidate of candidates) {
    if (!candidate.eligible) continue;
    const surfaces = candidate.skin.surfaces?.length ? candidate.skin.surfaces : DEFAULT_SURFACES;
    if (surfaces.includes(surface)) return candidate.skin;
  }
  return null;
}

function refresh() {
  const statusBar = firstEligible("status-bar");
  const taskList = firstEligible("task-list");
  const modalDialog = firstEligible("modal-dialog");
  const prev = useProgressSkin.getState().skins;
  if (statusBar !== prev["status-bar"] || taskList !== prev["task-list"] || modalDialog !== prev["modal-dialog"]) {
    useProgressSkin.setState({
      skins: { "status-bar": statusBar, "task-list": taskList, "modal-dialog": modalDialog },
    });
  }
}

export function registerProgressSkin(skin: ProgressSkinRegistration, eligible: boolean) {
  const candidate = { skin, eligible };
  candidates.add(candidate);
  refresh();
  return {
    setEligible(next: boolean) {
      if (next === candidate.eligible) return;
      candidate.eligible = next;
      refresh();
    },
    dispose() {
      if (candidates.delete(candidate)) refresh();
    },
  };
}
