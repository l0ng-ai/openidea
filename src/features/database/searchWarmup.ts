/**
 * Loads the completion model of every connected data source, so Search Everywhere lists its
 * tables before a console or table editor was opened. It connects to nothing and never prompts:
 * the loader reads only sources that are connected already and swallows errors.
 */
import { allowsPassiveConsoleMetadata, loadCompletion, sourceById, useDatabase } from "./store";

function warmTargets(): string[] {
  return [...useDatabase.getState().connected].filter(
    // Snowflake asks before reading a whole account; see introspection.ts.
    (target) => allowsPassiveConsoleMetadata(target) && sourceById(target)?.driver !== "snowflake",
  );
}

/** Starts loading what is missing; cached and in-flight models are reused. */
export function warmSearchIndex(): void {
  for (const target of warmTargets()) void loadCompletion(target);
}

/** Loads again whenever a data source gets connected. Returns the function that stops it. */
export function watchConnectionsForSearch(): () => void {
  warmSearchIndex();
  return useDatabase.subscribe((state, previous) => {
    if (state.connected !== previous.connected) warmSearchIndex();
  });
}
