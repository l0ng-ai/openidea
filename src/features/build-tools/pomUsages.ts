/**
 * Find Usages for Maven `${property}` references and `<properties>` declarations across the
 * project's POMs and parent chain, contributed to the IDE's Find Usages framework.
 */
import { registerUsageProvider } from "@/editor/api";
import { call, commands, isTauri } from "@/platform/ipc";
import { isPomTarget } from "./pomDuplicateDependencies";

export function registerPomUsages(): () => void {
  return registerUsageProvider(async (query, request) => {
    if (!isTauri() || query.doc < 0 || !isPomTarget(query.path)) return null;
    // `null` means the caret is not on a Maven property; `[]` means a property with no usages.
    return call(commands.mavenPropertyUsages(query.path, query.pos, request));
  });
}
