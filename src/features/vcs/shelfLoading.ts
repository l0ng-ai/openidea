/** Reads the shelved changelists; apart from their view, for the tab counts. */
import type { ShelvedChangeList } from "@/bindings";
import { call, commands } from "@/platform/ipc";
import { useShelf } from "./shelfState";
import { useVcs } from "./store";

export async function loadShelves(): Promise<ShelvedChangeList[]> {
  const root = useVcs.getState().root;
  const shelves = await call(commands.vcsShelves());
  if (useVcs.getState().root !== root) return shelves;
  useShelf.setState({ shelves, loaded: true, diffs: {} });
  for (const entry of shelves) {
    void call(commands.vcsShelfDiff(entry.id))
      .then((files) => {
        if (useShelf.getState().shelves !== shelves) return;
        useShelf.setState((state) => ({ diffs: { ...state.diffs, [entry.id]: files } }));
      })
      .catch(() => undefined);
  }
  return shelves;
}

/** Reloads the shelves only when the list on disk changed (cheap enough to run after each VCS refresh). */
export async function syncShelves(): Promise<void> {
  const root = useVcs.getState().root;
  const shelves = await call(commands.vcsShelves());
  const current = useShelf.getState();
  if (
    useVcs.getState().root !== root ||
    (current.loaded && JSON.stringify(current.shelves) === JSON.stringify(shelves))
  )
    return;
  await loadShelves();
}
