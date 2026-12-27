import { create } from "zustand";

// ---------------------------------------------------------------------------
// Search Everywhere's `/plugins` command lists installed plugins and toggles
// them in place. The plugins feature contributes its store through this
// extension point so the search feature never imports it directly.

/** The plugin fields Search Everywhere needs to list and toggle a plugin. */
export interface SearchablePlugin {
  id: string;
  name: string;
  version: string;
  /** Extra searchable text (id, description, authors, contribution labels), lower-cased. */
  searchText?: string;
  description?: string;
  enabled: boolean;
  /** A toggle for this plugin is in flight. */
  busy?: boolean;
}

export interface SearchPluginsProvider {
  list(): readonly SearchablePlugin[];
  ready(): boolean;
  toggle(id: string, enabled: boolean): Promise<void>;
  /** Calls `listener` when the list or busy state changes; returns an unsubscribe function. */
  subscribe?(listener: () => void): (() => void) | void;
}

const useSearchPluginsState = create<{ plugins: readonly SearchablePlugin[]; ready: boolean }>(() => ({
  plugins: [],
  ready: false,
}));

let provider: SearchPluginsProvider | null = null;
let unsubscribeProvider: (() => void) | null = null;
let registration = 0;

function samePlugins(a: readonly SearchablePlugin[], b: readonly SearchablePlugin[]): boolean {
  return (
    a.length === b.length &&
    a.every((p, i) => {
      const q = b[i]!;
      return (
        p.id === q.id &&
        p.name === q.name &&
        p.version === q.version &&
        p.searchText === q.searchText &&
        p.description === q.description &&
        p.enabled === q.enabled &&
        !!p.busy === !!q.busy
      );
    })
  );
}

function syncProvider() {
  const previous = useSearchPluginsState.getState();
  const plugins = provider ? [...provider.list()] : [];
  const ready = provider ? provider.ready() : false;
  if (previous.ready === ready && samePlugins(previous.plugins, plugins)) return;
  useSearchPluginsState.setState({ plugins, ready });
}

/** Registers the provider behind `/plugins`; the returned disposer unregisters it. */
export function provideSearchPlugins(next: SearchPluginsProvider | null): () => void {
  const id = ++registration;
  unsubscribeProvider?.();
  unsubscribeProvider = null;
  provider = next;
  if (next) {
    const unsubscribe = next.subscribe?.(syncProvider);
    unsubscribeProvider = typeof unsubscribe === "function" ? unsubscribe : null;
    syncProvider();
  } else {
    syncProvider();
  }
  return () => {
    if (id !== registration) return;
    registration++;
    unsubscribeProvider?.();
    unsubscribeProvider = null;
    provider = null;
    syncProvider();
  };
}

async function toggleSearchPlugin(id: string, enabled: boolean): Promise<void> {
  try {
    await provider?.toggle(id, enabled);
  } finally {
    if (provider) syncProvider();
  }
}

/** Reactive state of the `/plugins` provider and its toggle action. */
export function useSearchPlugins(): {
  plugins: readonly SearchablePlugin[];
  ready: boolean;
  toggle: (id: string, enabled: boolean) => Promise<void>;
} {
  const plugins = useSearchPluginsState((s) => s.plugins);
  const ready = useSearchPluginsState((s) => s.ready);
  return { plugins, ready, toggle: toggleSearchPlugin };
}
