/** Apart from `ops`, which the Get from VCS window has no use for. */
export function errorMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}
