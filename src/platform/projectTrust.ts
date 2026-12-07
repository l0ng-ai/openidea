import { IpcError } from "./ipc";

export type ProjectTrustScope = "current" | "local";

let prompt: ((path: string, scope: ProjectTrustScope, requireTrust: boolean) => Promise<boolean>) | null = null;

export function provideProjectTrustPrompt(
  value: (path: string, scope: ProjectTrustScope, requireTrust: boolean) => Promise<boolean>,
): () => void {
  prompt = value;
  return () => {
    if (prompt === value) prompt = null;
  };
}

export async function confirmProjectTrust(
  path: string,
  scope: ProjectTrustScope = "current",
  requireTrust = false,
): Promise<void> {
  if (prompt && !(await prompt(path, scope, requireTrust))) {
    throw new IpcError({ kind: "cancelled", message: "Project opening cancelled" });
  }
}
