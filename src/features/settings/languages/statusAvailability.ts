/** Keeps a language's status bar widget out of projects that don't use the language. */
import { call, commands, isTauri, onIdeEvent, type ProjectInfo } from "@/platform/ipc";
import { useFormFactor } from "@/platform/formFactor";
import { useProject } from "@/platform/project";
import { setStatusWidgetAvailable } from "@/workbench/statusBarWidgets";

// Share concurrent status checks without caching an inventory across index updates.
let pending: { project: ProjectInfo | null; extensions: Promise<Set<string>> } | undefined;
export function indexedExtensions(): Promise<Set<string>> {
  const { project } = useProject.getState();
  if (pending?.project === project) return pending.extensions;
  const extensions = call(commands.indexFileExtensions())
    .then((counts) => new Set(counts.map((c) => c.extension)))
    .finally(() => {
      if (pending?.extensions === extensions) pending = undefined;
    });
  pending = { project, extensions };
  return extensions;
}

/**
 * Re-checks the project on a scan or a change to its file set. Without a project,
 * or when the check fails, the widget stays available in the menu.
 */
export function trackStatusWidgetAvailability(
  id: string,
  applies: () => Promise<boolean>,
  onChecked?: (root: string | null) => void,
): () => void {
  let sequence = 0;
  let files: number | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const refresh = async () => {
    const request = ++sequence;
    const root = useProject.getState().project?.root;
    if (!root || !isTauri() || useFormFactor.getState().formFactor === "phone") {
      setStatusWidgetAvailable(id, true);
      onChecked?.(null);
      return;
    }
    const available = await applies().catch(() => undefined);
    if (request !== sequence) return;
    if (available === undefined) files = undefined;
    setStatusWidgetAvailable(id, available ?? true);
    onChecked?.(available ? root : null);
  };
  const schedule = () => {
    sequence++;
    pending = undefined;
    clearTimeout(timer);
    timer = setTimeout(() => void refresh(), 300);
  };
  const reset = () => {
    clearTimeout(timer);
    files = undefined;
    onChecked?.(null);
    void refresh();
  };
  reset();
  const off = [
    onIdeEvent("indexState", (e) => {
      // Content-only updates (even writes to ignored logs) also emit an idle index state.
      if (e.indexing) files = undefined;
      else if (files !== e.files) {
        files = e.files;
        schedule();
      }
    }),
    onIdeEvent("fsChanged", (e) => {
      // A rename can change the project's languages without changing its file count.
      if (e.created.length || e.removed.length) schedule();
    }),
    onIdeEvent("projectRootsChanged", schedule),
    onIdeEvent("settingsChanged", schedule),
    useFormFactor.subscribe((s, prev) => {
      if (s.formFactor !== prev.formFactor) reset();
    }),
    useProject.subscribe((s, prev) => {
      if (s.project?.root !== prev.project?.root) reset();
    }),
  ];
  return () => {
    sequence++;
    clearTimeout(timer);
    off.forEach((dispose) => dispose());
    onChecked?.(null);
    setStatusWidgetAvailable(id, true);
  };
}
