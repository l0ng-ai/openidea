import { createElement, type ComponentType, type ReactNode } from "react";
import { create } from "zustand";

export type ProgressSurface = "status-bar" | "project-opening" | "settings-loading";

/** The operation the host is currently showing, as seen by its skin. */
export interface ProgressSnapshot {
  title: string;
  message: string | null;
  /** 0..1, or null when indeterminate. */
  fraction: number | null;
  done: boolean;
}

export interface ProgressSlotProps {
  surface: ProgressSurface;
  snapshot: ProgressSnapshot;
  fallback: ReactNode;
  ariaLabel?: string;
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
}

export const useProgressSkins = create<Partial<Record<ProgressSurface, ProgressSkinRegistration>>>(() => ({}));

const candidates = new Set<{
  skin: ProgressSkinRegistration;
  surfaces: readonly ProgressSurface[];
  eligible: boolean;
}>();

function refresh() {
  const winners: Partial<Record<ProgressSurface, ProgressSkinRegistration>> = {};
  for (const { skin, surfaces, eligible } of candidates) {
    if (eligible) for (const surface of surfaces) winners[surface] ??= skin;
  }
  const previous = useProgressSkins.getState();
  if (
    Object.keys(winners).length !== Object.keys(previous).length ||
    Object.entries(winners).some(([surface, skin]) => previous[surface as ProgressSurface] !== skin)
  ) {
    useProgressSkins.setState(winners, true);
  }
}

export function registerProgressSkin(
  skin: ProgressSkinRegistration,
  surfaces: readonly ProgressSurface[],
  eligible: boolean,
) {
  const candidate = { skin, surfaces, eligible };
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
