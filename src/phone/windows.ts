import { nextRequestId, type ProjectInfo } from "@/platform/ipc";
import { tx } from "@/platform/i18n";
import { useMobileShell } from "@/workbench/mobile/store";
import { routeEntry, workspaceIdentity, type Catalog } from "./catalog";
import { invokeOn, releaseChannels, reopenOnPhone, type PhoneSession } from "./route";
import { useActiveWorkspace, type Workspace } from "@/platform/phoneWorkspace";

export interface PhoneWindow {
  workspace: Workspace;
  project: ProjectInfo;
  session: PhoneSession;
  identity?: string;
  navigation: ReturnType<typeof useMobileShell.getState>;
  task?: string;
}

export const sameRoute = (a: Workspace, b: Workspace) => a.hostId === b.hostId && a.path === b.path;

export function isWindow(w: PhoneWindow, connection: number, view: number | null) {
  return w.session.connection === connection && (view === null || view === w.session.view);
}

function release(session: PhoneSession) {
  void releaseChannels(session).catch((error: unknown) => console.warn("Cannot release phone channels", error));
}

export async function detachView(session: PhoneSession) {
  await invokeOn(session, "close_project");
}

/** A switch stages a new scoped backend window. No command is routed through a temporary global selection. */
export class PhoneWindows {
  readonly live = new Map<string, PhoneWindow>();
  current?: PhoneWindow;

  async stage(catalog: Catalog, session: PhoneSession, workspace: Workspace): Promise<PhoneWindow> {
    const existing = this.live.get(workspace.key);
    if (existing && sameRoute(existing.workspace, workspace) && existing.session.connection === session.connection) {
      const current = existing.session.commands.includes("project_current")
        ? await invokeOn<ProjectInfo | null>(existing.session, "project_current")
        : existing.project;
      if (current && current.root === existing.project.root && this.live.get(workspace.key) === existing) {
        // The view survives, but callbacks dispatched before parking must remain stale.
        existing.session = { ...existing.session };
        existing.project = current;
        existing.workspace = { ...routeEntry(catalog, workspace, existing.identity), open: true, missing: false };
        return existing;
      }
    }
    const candidate = { ...session, view: nextRequestId() };
    try {
      const project = await reopenOnPhone(candidate, workspace.path);
      const identity = await workspaceIdentity(candidate, project);
      if (existing && !sameRoute(existing.workspace, workspace) && (!identity || existing.identity !== identity)) {
        throw new Error(tx("This route reaches a different backend. The current project is still open."));
      }
      const route = routeEntry(catalog, workspace, identity);
      const initial = useMobileShell.getInitialState();
      return {
        session: candidate,
        project,
        workspace: { ...route, open: true, missing: false },
        identity,
        navigation: route.page ? { ...initial, page: route.page } : initial,
      };
    } catch (error) {
      this.discard(candidate);
      throw error;
    }
  }

  discard(session: PhoneSession) {
    void detachView(session).catch((error: unknown) => console.warn("Cannot detach the staged phone view", error));
  }

  park() {
    const previous = this.current;
    if (!previous) return;
    previous.navigation = useMobileShell.getState();
    previous.task = useActiveWorkspace.getState().viewingTask ?? undefined;
    release(previous.session);
    this.current = undefined;
  }

  activate(view: PhoneWindow) {
    const existing = this.live.get(view.workspace.key);
    if (existing !== view) {
      if (existing) {
        this.discard(existing.session);
        view.navigation = existing.navigation;
        view.task = existing.task;
      }
      this.live.set(view.workspace.key, view);
    }
    this.current = view;
  }

  remove(view: PhoneWindow) {
    if (this.current === view) this.current = undefined;
    if (this.live.get(view.workspace.key) === view) this.live.delete(view.workspace.key);
  }

  clear() {
    for (const view of this.live.values()) this.remove(view);
  }
}
