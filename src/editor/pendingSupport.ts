/** Editor support being loaded for an open editor (`languageActivation.ts`). */
const pending = new Set<Promise<unknown>>();

export function trackEditorSupport(loading: Promise<unknown>): void {
  pending.add(loading);
  void loading.finally(() => pending.delete(loading));
}

/** Whether support is still loading, so a caller with nothing to wait for goes on at once. */
export const editorSupportPending = () => pending.size > 0;

/** Resolves once what the open editors asked for is active, or failed: a command given meanwhile finds it. */
export async function editorSupportReady(): Promise<void> {
  // oxlint-disable-next-line no-await-in-loop -- an editor opened meanwhile may ask for more
  while (pending.size) await Promise.all(pending);
}
