/**
 * Scripts a debugged page loaded at runtime: js-debug's `loadedSources` includes scripts without
 * a local file (`blob:`, inline, eval) that are opened from a temporary copy and debugged by
 * `sourceReference`.
 */
import { call, commands, type DebugSessionId, type LoadedSource } from "@/platform/ipc";
import { notifications } from "@/workbench/contributions";
import { activeSession, isLive, rootOf, useDebug, type DebugSession } from "../state";
import { useOverlays } from "../ui/popoverStore";

/** The live page session of the active debug session (itself or a child target). */
export function pageSessionForLoadedScripts(): DebugSession | null {
  const s = activeSession();
  if (!s || !isLive(s)) return null;
  if (s.caps?.jsPage) return s;
  const root = rootOf(s);
  return (
    Object.values(useDebug.getState().sessions).find((x) => isLive(x) && x.caps?.jsPage && rootOf(x).id === root.id) ??
    null
  );
}

export async function showLoadedScripts(): Promise<void> {
  const page = pageSessionForLoadedScripts();
  if (!page) return;
  try {
    const sources = await call(commands.debugLoadedSources(page.id));
    useOverlays.setState({ loadedSources: { session: page.id, sources } });
  } catch (e) {
    notifications().notify({
      group: "run",
      level: "error",
      key: "debug.loadedScripts",
      title: "Cannot list loaded scripts",
      body: e instanceof Error ? e.message : String(e),
    });
  }
}

/** The editor path of `source`: its own local path, or a temporary copy of the runtime script. */
export function loadedSourcePath(session: DebugSessionId, source: LoadedSource): Promise<string> {
  return source.path
    ? Promise.resolve(source.path)
    : call(commands.debugOpenLoadedSource(session, source.sourceReference, source.name));
}
