import type { RouteSource } from "@/bindings";
import { call, commands } from "@/platform/ipc";

/** The commands that list a language's files that may declare routes. */
export type RouteSourcesCommand = Extract<keyof typeof commands, `${string}RouteSources`>;

const primed = new Map<RouteSourcesCommand, RouteSource[]>();

/** Hands an index about to scan the project the sources already read for it; they are let go right after. */
export function primeRouteSources(command: RouteSourcesCommand, sources: RouteSource[]): void {
  primed.set(command, sources);
  setTimeout(() => primed.delete(command));
}

/** The project's files that may declare routes, as `command` finds them. */
export function readRouteSources(command: RouteSourcesCommand): Promise<RouteSource[]> {
  const sources = primed.get(command);
  return sources ? Promise.resolve(sources) : call(commands[command]());
}
