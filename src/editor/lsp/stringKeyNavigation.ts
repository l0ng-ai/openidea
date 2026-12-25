/**
 * Go to Declaration on a JavaScript / TypeScript string the language server connects to nothing:
 * as in WebStorm, `'key1'` in `['key1']` goes to the properties of that name in the project's code.
 */
import { call, commands, nextRequestId, type DocId, type Pos } from "@/platform/ipc";
import { cancelRequest } from "@/platform/textSearch";
import type { DeclarationTarget } from "./syntaxFallback";

export const STRING_KEY_LANGUAGES = new Set([
  "javascript",
  "javascriptreact",
  "typescript",
  "typescriptreact",
  "vue",
  "svelte",
]);

/** The project's properties named like the string at `pos`; null when none is. Stops once `superseded`. */
export async function stringKeyTargets(
  doc: DocId,
  pos: Pos,
  superseded: () => boolean,
): Promise<{ name: string; targets: DeclarationTarget[]; limitHit: boolean } | null> {
  const request = nextRequestId();
  const watch = setInterval(() => {
    if (superseded()) cancelRequest(request);
  }, 100);
  try {
    const found = await call(commands.navStringKeys(doc, pos, request));
    if (!found?.targets.length) return null;
    const targets = found.targets.map(({ location, kind, container }) => ({
      ...location,
      name: found.name,
      kind,
      container,
    }));
    return { name: found.name, targets, limitHit: found.limitHit };
  } catch (e) {
    if (!superseded()) console.debug("[nav] string keys", e);
    return null;
  } finally {
    clearInterval(watch);
  }
}
