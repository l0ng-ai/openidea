import { useEffect, useLayoutEffect, useRef, useState, type ComponentType, type FunctionComponent } from "react";
import { Button } from "./Button";
import { Dialog } from "./Dialog";
import { EmptyState } from "./Feedback";

/** Loaders of the components that opted into `prefetch`, in registration order. */
const prefetched: Array<() => Promise<unknown>> = [];

type LazyOptions = {
  /**
   * Load this component's code in the background after start-up (see
   * `prefetchLazyComponents`). Only for small popups opened by a shortcut and typed into at once:
   * a prefetched chunk costs parse time and heap in every session, opened or not. A view with a
   * button loads ahead with {@link preloadLazy} when the pointer reaches it.
   */
  prefetch?: boolean;
};

export type LazyComponent<P extends object = Record<string, never>> = FunctionComponent<P> & {
  preload(): Promise<ComponentType<P>>;
};

function reloadPage() {
  window.location.reload();
}

/**
 * Shown in place of a view whose code failed to load. Overlay hosts sit on the
 * workbench frame, so those failures use a dialog the user can close; a tool
 * window or editor keeps its own chrome and only fills the panel.
 */
function ViewLoadFailed() {
  const probe = useRef<HTMLSpanElement>(null);
  const [overlay, setOverlay] = useState<boolean | null>(null);
  const [closed, setClosed] = useState(false);

  useLayoutEffect(() => {
    setOverlay(probe.current?.parentElement?.hasAttribute("data-project-frame") === true);
  }, []);

  if (closed) return null;
  if (overlay === null) return <span ref={probe} hidden />;

  if (overlay) {
    return (
      <Dialog
        open
        onClose={() => setClosed(true)}
        title="Could not load this view"
        buttons={[
          { label: "Reload", role: "default", onClick: reloadPage },
          { label: "Close", role: "cancel" },
        ]}
      >
        {null}
      </Dialog>
    );
  }

  return (
    <EmptyState
      title="Could not load this view"
      actions={
        <Button autoFocus onClick={reloadPage}>
          Reload
        </Button>
      }
    />
  );
}

/**
 * A component whose code loads on first render (rendering nothing until then),
 * so contributions keep heavy views out of the start-up bundle. Deliberately
 * not `React.lazy`: a suspended boundary is revealed ~300 ms late (React's
 * fallback throttling), even when the chunk is already there.
 */
export function lazyComponent<P extends object>(
  load: () => Promise<ComponentType<P>>,
  { prefetch = false }: LazyOptions = {},
): LazyComponent<P> {
  let loaded: ComponentType<P> | null = null;
  let pending: Promise<ComponentType<P>> | null = null;
  const get = () =>
    (pending ??= load().then(
      (component) => (loaded = component),
      (e: unknown) => {
        pending = null; // A failed chunk load may succeed later.
        throw e;
      },
    ));
  if (prefetch) prefetched.push(get);

  function LazyComponent(props: P) {
    const [Component, setComponent] = useState<ComponentType<P> | null>(() => loaded);
    const [failed, setFailed] = useState(false);
    useEffect(() => {
      if (Component || failed) return;
      let live = true;
      get().then(
        (c) => live && setComponent(() => c),
        (e: unknown) => {
          console.error("could not load view", e);
          if (live) setFailed(true);
        },
      );
      return () => {
        live = false;
      };
    }, [Component, failed]);
    if (Component) return <Component {...props} />;
    if (failed) return <ViewLoadFailed />;
    return null;
  }
  LazyComponent.preload = get;
  return LazyComponent;
}

/** Starts loading `component`, if it is lazy, before the click that shows it. */
export function preloadLazy(component: object | undefined): void {
  // A failed load is tried again, and reported, when the component renders.
  if (component && "preload" in component) (component as LazyComponent).preload().catch(() => {});
}

/**
 * A lazy component first mounted when `useShown()` holds (a dialog opens), so an
 * always-registered overlay doesn't load its code at start-up. It stays mounted
 * afterwards: the component still decides what to render when closed.
 */
export function lazyWhen<P extends object>(
  useShown: () => boolean,
  load: () => Promise<ComponentType<P>>,
  options?: LazyOptions,
): ComponentType<P> {
  const Lazy = lazyComponent(load, options);
  let shown = false;
  return function LazyWhen(props: P) {
    const now = useShown();
    shown ||= now;
    return shown ? <Lazy {...props} /> : null;
  };
}

/**
 * Loads the code of the lazy components marked `prefetch` one at a time while the
 * app is idle, so those views show at once when first opened. The others load
 * when first rendered. Call after start-up.
 */
export function prefetchLazyComponents(): () => void {
  let cancelled = false;
  let next = 0;
  let stopWaiting: (() => void) | undefined;
  const idle = (f: () => void) =>
    typeof requestIdleCallback === "function" ? requestIdleCallback(f, { timeout: 10_000 }) : setTimeout(f, 200);
  const step = () => {
    if (cancelled || next >= prefetched.length) return;
    // A hidden window pays no background download/parse/heap until it is actually shown.
    if (document.hidden) {
      if (!stopWaiting) {
        const onVisible = () => {
          if (document.hidden) return;
          stopWaiting?.();
          stopWaiting = undefined;
          idle(step);
        };
        document.addEventListener("visibilitychange", onVisible);
        stopWaiting = () => document.removeEventListener("visibilitychange", onVisible);
      }
      return;
    }
    void prefetched[next++]!()
      .catch(() => {})
      .finally(() => idle(step));
  };
  idle(step);
  return () => {
    cancelled = true;
    stopWaiting?.();
  };
}
