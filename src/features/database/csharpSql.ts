/**
 * SQL in C# string literals, as Rider injects it: highlighted as SQL and given the SQL file's
 * tools (see `embeddedSql`); SQL Server's dialect until a data source is bound. See `sql/csharp`
 * for what is SQL.
 */
import type { Extension } from "@codemirror/state";
import type { EditorDocContext } from "@/editor/api";
import { embeddedSqlExtension } from "./embeddedSql";
import { csharpSql, escapeForCSharp } from "./sql/csharp";

/** Nothing over the code insight size limit (`ctx.large`), like the SQL console. */
export function csharpSqlExtension(ctx: EditorDocContext): Extension {
  if (ctx.large) return [];
  return embeddedSqlExtension(ctx.path, csharpSql, {
    fallback: "sqlServer",
    injected: true,
    escape: escapeForCSharp,
  });
}
