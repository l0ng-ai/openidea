import { IpcError } from "./ipc";

export type ProjectTrustScope = "current" | "local";

type TrustDecision = boolean | "restricted";
let prompt: ((path: string, scope: ProjectTrustScope, requireTrust: boolean) => Promise<TrustDecision>) | null = null;

export function provideProjectTrustPrompt(value: NonNullable<typeof prompt>): () => void {
  prompt = value;
  return () => {
    if (prompt === value) prompt = null;
  };
}

export async function confirmProjectTrust(
  path: string,
  scope: ProjectTrustScope = "current",
  requireTrust = false,
): Promise<"trusted" | "restricted"> {
  const decision = await prompt?.(path, scope, requireTrust);
  if (decision === false || (decision === "restricted" && requireTrust)) {
    throw new IpcError({ kind: "cancelled", message: "Project opening cancelled" });
  }
  return decision === "restricted" ? "restricted" : "trusted";
}
