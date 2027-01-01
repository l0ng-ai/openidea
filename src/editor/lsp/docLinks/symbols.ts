/** `workspace/symbol` lookups shared by the per-language documentation link rules. */
import { call, commands, nextRequestId, type Location, type WorkspaceSymbol } from "@/platform/ipc";

export interface DocTarget {
  path: string;
  line: number;
  col: number;
}

export async function symbols(query: string): Promise<WorkspaceSymbol[]> {
  return call(commands.lspWorkspaceSymbols(nextRequestId(), query)).catch(() => []);
}

/**
 * Whether a Java symbol's `container` is `pkg`. Some servers put the archive or module first
 * (`app.jar com.x`, `java.base java.lang`); a bare suffix match would also take `com.ax` for `x`.
 */
export function inJavaPackage(container: string | null, pkg: string): boolean {
  const c = container ?? "";
  if (c === pkg) return true;
  return pkg !== "" && c.endsWith(pkg) && /[^\w$.]$/.test(c.slice(0, -pkg.length));
}

/** The one place `hits` name (the same place listed twice counts once); null when none or several. */
export function unique(hits: { location: Location }[]): DocTarget | null {
  const places = new Map(
    hits.map((s) => {
      const { path, range } = s.location;
      return [`${path}:${range.start.line}:${range.start.col}`, { path, ...range.start }] as const;
    }),
  );
  return places.size === 1 ? [...places.values()][0]! : null;
}
