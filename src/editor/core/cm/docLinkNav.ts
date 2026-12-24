/**
 * Navigation for the `{@link}` targets a rendered doc comment shows (docRender.ts marks
 * them with `DOC_LINK_TARGET_ATTRIBUTE`): a symbol name the language server never
 * resolved to a href. The name resolves through `workspace/symbol` under the same rule
 * the per-language documentation link rules apply (docLinks/symbols.ts): only a unique
 * match navigates — an ambiguous or unknown name stays selectable prose rather than a
 * guess.
 */
import type { Location } from "@/bindings";
import { openCodeLocation } from "@/editor/api";
import { call, commands, nextRequestId } from "@/platform/ipc";

/**
 * The simple name a `{@link}` target asks for: member syntax (`Foo#bar(int)`), generics
 * (`Map<K, V>`) and qualification (`com.x.Bar`, `Vec::new`) stripped. Null for anything
 * that is not a plain identifier, so prose like `{@link foo bar.py}` never queries.
 */
function docLinkQuery(target: string): string | null {
  const head = target.replace(/\(.*$/, "").replace(/<.*$/, "");
  if (/\s/.test(head)) return null;
  const name = head.split(/[#.:]/).filter(Boolean).pop();
  return name !== undefined && /^[A-Za-z_$][\w$]*$/.test(name) ? name : null;
}

/** Distinct declarations of exactly `target`'s simple name, in the server's order. */
async function docLinkTargets(target: string): Promise<Location[]> {
  const name = docLinkQuery(target);
  if (!name) return [];
  const symbols = await call(commands.lspWorkspaceSymbols(nextRequestId(), name)).catch(() => []);
  const seen = new Set<string>();
  const out: Location[] = [];
  for (const s of symbols) {
    if (s.name !== name) continue;
    const key = `${s.location.path}:${s.location.range.start.line}:${s.location.range.start.col}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(s.location);
  }
  return out;
}

/** Opens the declaration a rendered `{@link}` names; unique matches only, else nothing. */
export async function openRenderedDocLink(target: string): Promise<void> {
  const targets = await docLinkTargets(target);
  if (targets.length !== 1) return;
  const { path, range } = targets[0]!;
  void openCodeLocation(path, { line: range.start.line, col: range.start.col });
}
