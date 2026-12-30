import { useEffect, useState } from "react";
import { call, commands, type FileMatches, type FunctionExtent } from "@/platform/ipc";
import type { MatchRow } from "./session";

/** Functions by the file's entry in the results, so a new search asks again. */
const asked = new WeakMap<FileMatches, Promise<readonly FunctionExtent[]>>();
/** The last answer per path, shown until the new search's arrives (no flicker while typing). */
const known = new Map<string, readonly FunctionExtent[]>();
const MAX_KNOWN = 200;
const ASK_DELAY_MS = 80;

function functionsOf(file: FileMatches): Promise<readonly FunctionExtent[]> {
  let functions = asked.get(file);
  if (!functions) {
    functions = call(commands.syntaxFunctions(file.path)).then((found) => {
      known.delete(file.path);
      known.set(file.path, found);
      if (known.size > MAX_KNOWN) known.delete(known.keys().next().value!);
      return found;
    });
    asked.set(file, functions);
  }
  return functions;
}

/**
 * The innermost of `functions` (enclosing ones first) at the position. A syntax node can start after
 * its line's first words (`export function`, `const f = () =>`): those belong to the function too.
 */
export function enclosingFunction(
  functions: readonly FunctionExtent[],
  { line, col }: { line: number; col: number },
): string | null {
  const around = functions.findLast(
    ({ range: { start, end } }) =>
      (start.line < line || (start.line === line && start.col <= col)) &&
      (line < end.line || (line === end.line && col < end.col)),
  );
  const declared =
    around?.range.start.line === line
      ? undefined
      : functions.find(({ range: { start } }) => start.line === line && start.col > col);
  return (declared ?? around)?.name ?? null;
}

/** Name of the function or method a result is in; null when it is in none, or until known. */
export function useEnclosingFunction(row: MatchRow): string | null {
  const { file } = row;
  const [loaded, setLoaded] = useState<{ file: FileMatches; functions: readonly FunctionExtent[] } | null>(null);
  useEffect(() => {
    let alive = true;
    // Rows that only pass by while the list scrolls ask for nothing.
    const timer = setTimeout(() => {
      functionsOf(file).then(
        (functions) => alive && setLoaded({ file, functions }),
        () => {},
      );
    }, ASK_DELAY_MS);
    return () => {
      alive = false;
      clearTimeout(timer);
    };
  }, [file]);
  const functions = loaded?.file === file ? loaded.functions : known.get(file.path);
  return functions ? enclosingFunction(functions, row) : null;
}
