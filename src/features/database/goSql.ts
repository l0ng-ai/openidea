/**
 * SQL in Go strings, as GoLand injects it: highlighted as SQL and given the SQL file's tools (see
 * `embeddedSql`); PostgreSQL's dialect until a data source is bound. See `sql/go` for what is SQL.
 */
import type { Extension } from "@codemirror/state";
import type { EditorDocContext } from "@/editor/api";
import { embeddedSqlExtension } from "./embeddedSql";
import { escapeForGo, goSql } from "./sql/go";

/** Nothing over the code insight size limit (`ctx.large`), like the SQL console. */
export function goSqlExtension(ctx: EditorDocContext): Extension {
  if (ctx.large) return [];
  return embeddedSqlExtension(ctx.path, goSql, {
    fallback: "postgres",
    injected: true,
    escape: escapeForGo,
  });
}
