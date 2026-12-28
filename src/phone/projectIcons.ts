import { parseRemoteLocation } from "@/platform/remote";
import type { Workspace } from "@/platform/phoneWorkspace";
import type { ProjectIconSource } from "@/workbench/projectIcon";
import { invokeOn, type PhoneSession } from "./route";
import { badgeLocation } from "./WorkspaceViews";

/**
 * Where the phone reads the icon of the project badged as `root`: the connection to its computer.
 * A project the computer reaches on another host is read through the window that has it open.
 */
export function phoneIconSource(
  root: string,
  entries: readonly Workspace[],
  sessions: ReadonlyMap<string, PhoneSession>,
  live: ReadonlyMap<string, { session: PhoneSession }>,
): ProjectIconSource | null {
  const workspace = entries.find((w) => badgeLocation(w) === root);
  if (!workspace) return null;
  const forwarded = parseRemoteLocation(workspace.path);
  const session = forwarded ? live.get(workspace.key)?.session : sessions.get(workspace.hostId);
  if (!session?.commands.includes("fs_read_image")) return null;
  const detectCommand = session.commands.includes("project_detect_icon") ? "project_detect_icon" : null;
  return {
    connection: session,
    path: forwarded?.path ?? workspace.path,
    read: (path) => invokeOn<string>(session, "fs_read_image", { path }),
    detect: detectCommand
      ? () => invokeOn(session, detectCommand, { root: forwarded?.path ?? workspace.path })
      : async () => null,
  };
}
