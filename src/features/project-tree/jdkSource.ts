/**
 * Attaching a JDK source row to a Java language server.
 *
 * A JDK class in External Libraries is stored as `src.zip!/java.base/java/lang/String.java`
 * (JDK 9+) or `rt.jar!/java/lang/String.class` (JDK 8). Opening that virtual path directly
 * shows the archive text, but no Java server attaches to the document, so Go to Definition
 * only finds names in the same file. The Java servers already index the JDK: jdtls resolves
 * its classes to `jdt://contents/java.base/…` documents, java-analyzer materializes the
 * sources into its cache as real `.java` files. Both answer `workspace/symbol` queries, and
 * the returned `location.path` is a document the server serves — opening it gives full
 * cross-class navigation, the same way IDEA shows SDK sources through the PSI index.
 */

import { call, commands, nextRequestId, type SymbolKind, type WorkspaceSymbol } from "@/platform/ipc";

const TYPE_KINDS = new Set<SymbolKind>(["class", "interface", "enum", "struct"]);

export type JdkSourceCoordinates = { simple: string; pkg: string };

/** Module names of the JDK image, used to skip the module segment of a JDK 9+ source entry. */
const JDK_MODULE = /^(?:java|javax|jdk|sun|com\.sun|org\.(?:w3c|xml|ietf|jcp))(?:\.[a-z0-9]+)+$/i;

/**
 * The Java name behind a JDK library path, or `null` for paths that are not a JDK class.
 * `…/src.zip!/java.base/java/lang/String.java` → `{ simple: "String", pkg: "java.lang" }`;
 * `…/rt.jar!/java/lang/String.class` → the same. Non-class entries (`module-info.java`,
 * `package-info.java`) and anonymous/local classes are ignored.
 */
export function jdkSourceCoordinates(path: string): JdkSourceCoordinates | null {
  // `!` is the archive separator; the `/` after it is a slash on POSIX and a
  // backslash on Windows (`src.zip!\java.base\…`). Find `!`, not `!/`.
  const bang = path.indexOf("!");
  if (bang < 0) return null;
  const archive = path.slice(0, bang).replace(/\\/g, "/");
  if (!/(?:^|\/)src\.zip$/i.test(archive) && !/(?:^|\/)rt\.jar$/i.test(archive)) return null;

  const segments = path
    .slice(bang + 1)
    .replace(/\\/g, "/")
    .split("/")
    .filter(Boolean);
  if (!segments.length) return null;
  // JDK 9+ sources nest packages below a module directory (`java.base/java/lang/String.java`).
  if (segments.length > 1 && JDK_MODULE.test(segments[0]!)) segments.shift();

  const file = segments.pop()!;
  const simple = file.replace(/\.(?:java|class)$/i, "").split("$")[0]!;
  if (!simple || /^\d/.test(simple) || simple === "module-info" || simple === "package-info") return null;
  const pkg = segments.join(".");
  if (!/^[A-Za-z_$][\w$]*$/.test(simple)) return null;
  if (pkg && !/^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*$/.test(pkg)) return null;
  return { simple, pkg };
}

/** Some servers prepend the archive or module to the package (`app.jar com.x`, `java.base java.lang`). */
function inPackage(container: string | null, pkg: string): boolean {
  const c = container ?? "";
  if (c === pkg) return true;
  return pkg !== "" && c.endsWith(pkg) && /[^\w$.]$/.test(c.slice(0, -pkg.length));
}

export type JdkSourceTarget = { path: string; line: number; col: number };

/**
 * The document a Java server holds for `path`, or `null` when no server indexes that class.
 * Callers open the returned path instead of the archive entry so navigation has a provider.
 * The line/column come from the symbol's declaration so the tab lands on the class itself.
 */
export async function resolveJdkSource(path: string): Promise<JdkSourceTarget | null> {
  const coords = jdkSourceCoordinates(path);
  if (!coords) return null;
  try {
    const symbols = await call(commands.lspWorkspaceSymbols(nextRequestId(), coords.simple));
    const hit: WorkspaceSymbol | undefined = symbols.find(
      (s) => s.name === coords.simple && TYPE_KINDS.has(s.kind) && inPackage(s.container, coords.pkg),
    );
    if (!hit) return null;
    return { path: hit.location.path, line: hit.location.range.start.line, col: hit.location.range.start.col };
  } catch {
    return null;
  }
}
