/** The files of a user scope, for its pane of the Project view. */
import { call, commands } from "@/platform/ipc";
import { currentScopeContext, inScope, onlyFilePatterns } from "@/platform/scopes";

/** Files a scope pane lists at most. */
export const SCOPE_FILES_LIMIT = 20000;
/** Every project file: a scope the backend can't match is looked for in all of them. */
const ALL_FILES = 0xffffffff;
/** Files matched before other work gets a turn. */
const CHUNK = 5000;

/**
 * The files of the scope called `name`; `truncated` when there are more than the limit. Stops with
 * null once `outdated`.
 */
export async function scopeFiles(
  name: string,
  outdated: () => boolean = () => false,
): Promise<{ paths: string[]; truncated: boolean } | null> {
  const pattern = currentScopeContext().scopes.find((s) => s.name === name)?.pattern;
  if (!pattern?.trim()) return { paths: [], truncated: false };
  if (onlyFilePatterns(pattern)) return call(commands.scopeFiles(pattern, SCOPE_FILES_LIMIT));
  const all = await call(commands.scopeFiles("file:*", ALL_FILES));
  const ctx = currentScopeContext();
  const paths: string[] = [];
  for (let i = 0; i < all.paths.length; i += CHUNK) {
    // oxlint-disable-next-line no-await-in-loop -- each chunk waits for its turn
    if (i) await new Promise((resolve) => setTimeout(resolve));
    if (outdated()) return null;
    for (const path of all.paths.slice(i, i + CHUNK)) if (inScope(name, path, ctx)) paths.push(path);
    if (paths.length > SCOPE_FILES_LIMIT) return { paths: paths.slice(0, SCOPE_FILES_LIMIT), truncated: true };
  }
  return { paths, truncated: false };
}
