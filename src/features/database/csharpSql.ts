/**
 * SQL in C# string literals, as Rider injects it: highlighted as SQL and given the SQL file's
 * tools (see `embeddedSql`); SQL Server's dialect until a data source is bound. See `sql/csharp`
 * for what is SQL.
 */
import type { Extension } from "@codemirror/state";
import type { EditorDocContext } from "@/editor/api";
import { embeddedSqlExtension } from "./embeddedSql";
import { csharpSql } from "./sql/csharp";

export function csharpSqlExtension(ctx: EditorDocContext): Extension {
  return embeddedSqlExtension(ctx.path, csharpSql, "sqlServer");
}
