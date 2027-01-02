import type { DbCompletion } from "@/platform/ipc";
import { projectionAt } from "./analyze";
import { quoteIdent } from "./complete";
import { identifierKey, nameMatcher, type SqlDriver } from "./dialect";
import { identName } from "./lexer";

/** Replace just the star. The original qualifier, spacing and comments stay in the document. */
export function expandColumnList(text: string, pos: number, driver: SqlDriver, model: DbCompletion) {
  const projection = projectionAt(text, pos, driver);
  if (!projection) return null;
  const { star, qualifier, refs } = projection;
  const eq = nameMatcher(driver);
  const targets = qualifier ? refs.filter((r) => eq(r.alias ?? r.name, identName(qualifier))) : refs;
  if (qualifier && targets.length !== 1) return null;
  const owners = new Set(targets.map((r) => identifierKey(r.alias ?? r.name, driver)));
  if (owners.size !== targets.length) return null;

  const names: string[] = [];
  for (const ref of targets) {
    const schema = ref.schema ?? model.defaultSchema;
    const matches = model.tables.filter((t) => eq(t.name, ref.name) && (!schema || eq(t.schema, schema)));
    if (matches.length !== 1 || !matches[0]!.columns.length) return null;
    const owner = ref.aliasAt ?? ref;
    const prefix = qualifier ? qualifier.text : refs.length > 1 ? text.slice(owner.from, owner.to) : "";
    for (const column of matches[0]!.columns) {
      const name = quoteIdent(column.name, driver);
      names.push(prefix && (!qualifier || names.length) ? `${prefix}.${name}` : name);
    }
  }
  return { from: star.from, to: star.to, insert: names.join(", ") };
}
