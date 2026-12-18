import { call, commands, nextRequestId, type SymbolKind, type WorkspaceSymbol } from "@/platform/ipc";
import { tx } from "@/platform/i18n";
import { maybeEditorService, notifications } from "@/workbench/contributions";

const TYPE_KINDS = new Set<SymbolKind>(["class", "interface", "enum", "struct"]);

/** Some servers put more before the package (`app.jar com.x`); a bare suffix match would also take `com.ax` or `a.x` for `x`. */
function inPackage(container: string | null, pkg: string): boolean {
  const c = container ?? "";
  if (c === pkg) return true;
  return pkg !== "" && c.endsWith(pkg) && /[^\w$.]$/.test(c.slice(0, -pkg.length));
}

/** Opens the source of a JVM class (`com.x.Order$Line[]` opens `com.x.Order`); `false` and a notification when none is found. */
export async function jumpToClass(className: string): Promise<boolean> {
  const outer = className.replace(/(\[\])+$/, "").split("$")[0]!;
  const dot = outer.lastIndexOf(".");
  const simple = outer.slice(dot + 1);
  const pkg = dot < 0 ? "" : outer.slice(0, dot);
  let hit: WorkspaceSymbol | undefined;
  try {
    const symbols = await call(commands.lspWorkspaceSymbols(nextRequestId(), simple));
    hit = symbols.find((s) => s.name === simple && TYPE_KINDS.has(s.kind) && inPackage(s.container, pkg));
  } catch {
    hit = undefined;
  }
  return openSymbol(hit, className);
}

async function openSymbol(hit: WorkspaceSymbol | undefined, name: string): Promise<boolean> {
  const editor = maybeEditorService();
  if (!hit || !editor) {
    notifications().notify({ level: "warning", title: tx`Could not find the source of ${name}.` });
    return false;
  }
  const { line, col } = hit.location.range.start;
  await editor.openFile(hit.location.path, { selection: { line, col } });
  return true;
}

/**
 * The type a debugger value's type name names, as adapters write it: `ArrayList`, `com.x.Order$Line[]`
 * (`com.x.Order.Line`), `List<String>`, Go's `*github.com/a-b/pkg.Point`, Rust's `&app::Point`, C's
 * `const struct Point *`. `null` for what has no declaration of its own (Go's `[]int`,
 * `map[string]int`, `func()`, a Java `int[]`).
 */
export function typeSourceName(typeName: string): { simple: string; qualifier: string } | null {
  let bare = typeName
    .trim()
    .replace(/^(?:[*&]|(?:mut|const|volatile|struct|class|enum|union)\s+)+/, "")
    .replace(/<.*$/s, "")
    .replace(/(?:\s*(?:[*&]|\bconst\b))+$/, "");
  const array = /(\[\])+$/.test(bare);
  bare = bare.replace(/(\[\])+$/, "");
  // A nested class is its own declaration; an anonymous or local one (`Order$1`) opens its outer class.
  const nested = bare.split("$");
  while (nested.length > 1 && !/^[A-Za-z_]\w*$/.test(nested.at(-1)!)) nested.pop();
  const m = /^(?:([\w.:/-]+)(?:\.|::))?([A-Za-z_]\w*)$/.exec(nested.join("."));
  if (!m || (array && /^[a-z]/.test(m[2]!))) return null;
  return { simple: m[2]!, qualifier: m[1] ?? "" };
}

/**
 * IDEA's Jump to Type Source for a debugger value: opens the declaration of its type. The type in the
 * qualifier's package wins, then the only one whose container ends in the qualifier's last segment.
 * A one-segment qualifier no container matches is dropped (Go's `main.Point`: gopls containers are
 * import paths); an unqualified name opens only when one type has it.
 */
export async function jumpToTypeSource(typeName: string): Promise<boolean> {
  const name = typeSourceName(typeName);
  let hit: WorkspaceSymbol | undefined;
  if (name) {
    const { simple, qualifier } = name;
    try {
      const symbols = await call(commands.lspWorkspaceSymbols(nextRequestId(), simple));
      const types = symbols.filter((s) => s.name === simple && TYPE_KINDS.has(s.kind));
      const last = qualifier.split(/\.|::|\//).pop()!;
      const bySegment = types.filter((s) => inPackage(s.container, last));
      const only = (list: WorkspaceSymbol[]) => (list.length === 1 ? list[0] : undefined);
      hit = !qualifier
        ? only(types)
        : (types.find((s) => inPackage(s.container, qualifier)) ??
          only(bySegment) ??
          (last === qualifier && !bySegment.length ? only(types) : undefined));
    } catch {
      hit = undefined;
    }
  }
  return openSymbol(hit, typeName);
}
