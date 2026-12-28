/**
 * Go to Declaration on a service type in a `module-info.java` `uses` / `provides ... with`
 * directive, including nested types such as `java.lang.System.LoggerFinder`.
 */
import type { EditorView } from "@codemirror/view";
import { libraryRootPaths, packageLibraryRoots } from "@/editor/api";
import { call, commands, nextRequestId, type WorkspaceSymbol } from "@/platform/ipc";
import { moduleDirectiveAt } from "./javaModuleNavigation";
import { packageRoots, projectSourceRoots } from "./javaPackageNavigation";

export interface ServiceTypeRef {
  /** The fully qualified type name at the caret, e.g. `java.lang.System.LoggerFinder`. */
  name: string;
  from: number;
  to: number;
}

export interface ServiceTypeTarget {
  path: string;
  line?: number;
  col?: number;
}

const TYPE_KINDS = new Set<WorkspaceSymbol["kind"]>(["class", "interface", "enum", "struct"]);

/** The qualified service type at `offset` in a `uses` / `provides ... with` directive. */
export function javaServiceTypeAt(view: EditorView, offset: number): ServiceTypeRef | null {
  const directive = moduleDirectiveAt(view, offset);
  if (!directive) return null;
  const { text, col, from } = directive;
  const ref = (name: string, start: number): ServiceTypeRef | null =>
    col >= start && col <= start + name.length ? { name, from: from + start, to: from + start + name.length } : null;
  const uses = /^\s*uses\s+([\w.]+)/.exec(text);
  if (uses) return ref(uses[1]!, uses[0].length - uses[1]!.length);
  const head = /^\s*provides\s+([\w.]+)/.exec(text);
  if (!head) return null;
  const service = head[1]!;
  const hit = ref(service, head[0].length - service.length);
  if (hit) return hit;
  const withClause = /^\s*with\s+([\w.,\s]+)/.exec(text.slice(head[0].length));
  if (!withClause) return null;
  const body = withClause[1]!;
  const base = head[0].length + withClause[0].length - body.length;
  for (const name of body.matchAll(/[\w.]+/g)) {
    const found = ref(name[0], base + name.index);
    if (found) return found;
  }
  return null;
}

/** Splits `java.lang.System.LoggerFinder` into package, top-level type and nested types. */
export function splitServiceType(name: string): { pkg: string; top: string; nested: string[] } | null {
  const parts = name.split(".");
  const firstType = parts.findIndex((part) => /^[A-Z]/.test(part));
  if (firstType < 0) return null;
  return { pkg: parts.slice(0, firstType).join("."), top: parts[firstType]!, nested: parts.slice(firstType + 1) };
}

function containerMatches(container: string | null, split: NonNullable<ReturnType<typeof splitServiceType>>): boolean {
  // Without a container it may be a type of the same name elsewhere: the sources decide.
  if (!container) return false;
  const value = container.replace(/\$/g, ".");
  return value === split.pkg || value === `${split.pkg}.${split.top}` || value.endsWith(`.${split.pkg}.${split.top}`);
}

/** The source file of `split`, when a package directory with that `.java` exists. */
async function sourceFileTarget(
  view: EditorView,
  path: string,
  ref: ServiceTypeRef,
  split: NonNullable<ReturnType<typeof splitServiceType>>,
): Promise<ServiceTypeTarget | null> {
  if (!split.pkg) return null;
  const own = packageRoots(path, view.state.doc.toString());
  const roots = [...new Set([...own, ...projectSourceRoots()])];
  const packageName = split.pkg;
  const find = (candidates: readonly string[]) =>
    candidates.length
      ? call(commands.fsFindPackageDir([...candidates], packageName, ref.name)).catch(() => null)
      : Promise.resolve(null);
  const dir = (await find(roots)) ?? (await find(packageLibraryRoots()));
  if (!dir) return null;
  const file = `${dir}/${split.top}.java`;
  // The package may be split, its type in another root or a dependency.
  if (!split.nested.length)
    return call(commands.fsProbe(file)).then(
      () => ({ path: file }),
      () => null,
    );
  const text = await call(commands.fsReadText(file)).catch(() => null);
  if (text === null) return null;
  const nested = split.nested[0]!;
  const declaration = new RegExp(`\\b(?:class|interface|enum|record)\\s+${nested}\\b`);
  const line = text.split(/\r?\n/).findIndex((textLine) => declaration.test(textLine));
  return line >= 0 ? { path: file, line, col: 0 } : { path: file };
}

/** First dependency JAR holding the binary class file of `split` (JEP 238 root entry). */
async function classEntryTarget(
  split: NonNullable<ReturnType<typeof splitServiceType>>,
): Promise<ServiceTypeTarget | null> {
  const pkg = split.pkg.replace(/\./g, "/");
  const binary = [split.top, ...split.nested].join("$");
  const roots = libraryRootPaths().filter(
    (root) => /\.jar!$/i.test(root) && !/(?:-sources|-javadoc)\.jar!$/i.test(root),
  );
  const candidates = roots.map((root) => `${root}/${pkg ? `${pkg}/` : ""}${binary}.class`);
  const found = await Promise.all(
    candidates.map(async (candidate) =>
      (await call(commands.fsProbe(candidate)).then(
        () => true,
        () => false,
      ))
        ? candidate
        : null,
    ),
  );
  const path = found.find((hit) => hit !== null);
  return path ? { path } : null;
}

/** ⌘-hover check: a cheap package-directory probe, without LSP symbols or JAR class scans. */
export async function javaServiceTypeProbe(view: EditorView, path: string, ref: ServiceTypeRef): Promise<boolean> {
  const split = splitServiceType(ref.name);
  if (!split?.pkg) return false;
  const own = packageRoots(path, view.state.doc.toString());
  const roots = [...new Set([...own, ...projectSourceRoots()])];
  const find = (candidates: readonly string[]) =>
    candidates.length
      ? call(commands.fsFindPackageDir([...candidates], split.pkg, ref.name)).catch(() => null)
      : Promise.resolve(null);
  return !!(await find(roots)) || !!(await find(packageLibraryRoots()));
}

/** Declaration of `ref`, via workspace symbols, then source tree, then a dependency JAR's class. */
export async function javaServiceTypeTarget(
  view: EditorView,
  path: string,
  ref: ServiceTypeRef,
): Promise<ServiceTypeTarget | null> {
  const split = splitServiceType(ref.name);
  if (!split) return null;
  const leaf = split.nested.at(-1) ?? split.top;
  const symbols = await call(commands.lspWorkspaceSymbols(nextRequestId(), leaf)).catch(() => [] as WorkspaceSymbol[]);
  const hit = symbols.find((s) => s.name === leaf && TYPE_KINDS.has(s.kind) && containerMatches(s.container, split));
  if (hit) return { path: hit.location.path, line: hit.location.range.start.line, col: hit.location.range.start.col };

  const [source, binary] = await Promise.all([sourceFileTarget(view, path, ref, split), classEntryTarget(split)]);
  return source ?? binary;
}
