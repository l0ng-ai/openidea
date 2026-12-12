import { IpcError } from "./ipc";

export type ProjectTrustScope = "current" | "local";

type TrustContext = [isCurrent?: () => boolean];
type ProjectTrustPrompt = (
  path: string,
  scope: ProjectTrustScope,
  requireTrust: boolean,
  ...context: TrustContext
) => Promise<boolean>;

let prompt: ProjectTrustPrompt | null = null;

export function provideProjectTrustPrompt(value: ProjectTrustPrompt): () => void {
  prompt = value;
  return () => {
    if (prompt === value) prompt = null;
  };
}

export async function confirmProjectTrust(
  path: string,
  scope: ProjectTrustScope = "current",
  requireTrust = false,
  ...context: TrustContext
): Promise<void> {
  if (context[0]?.() === false || (prompt && !(await prompt(path, scope, requireTrust, ...context)))) {
    throw new IpcError({ kind: "cancelled", message: "Project opening cancelled" });
  }
}
