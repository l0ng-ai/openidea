import { createElement, type ComponentType, type ReactNode } from "react";
import { create } from "zustand";

/** The operation the host is currently showing, as seen by its skin. */
export interface ProgressSnapshot {
  title: string;
  message: string | null;
  /** 0..1, or null when indeterminate. */
  fraction: number | null;
  done: boolean;
}

export interface ProgressSlotProps {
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
}

export const useProgressSkin = create<{ skin: ProgressSkinRegistration | null }>(() => ({ skin: null }));

const candidates = new Set<{ skin: ProgressSkinRegistration; eligible: boolean }>();

function refresh() {
  const skin = [...candidates].find((candidate) => candidate.eligible)?.skin ?? null;
  if (skin !== useProgressSkin.getState().skin) useProgressSkin.setState({ skin });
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
