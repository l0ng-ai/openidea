/**
 * SQL in MyBatis mapper XML: the statements of `<select>`, `<insert>`, `<update>`, `<delete>`
 * and `<sql>` are highlighted as SQL and get the SQL file's tools (see `embeddedSql`). See
 * `sql/mapper` for what is SQL.
 */
import type { Extension } from "@codemirror/state";
import type { EditorDocContext } from "@/editor/api";
import { embeddedSqlExtension } from "./embeddedSql";
import { isMapper, mapperSql } from "./sql/mapper";

/** The SQL support of MyBatis mapper `ctx.path` (inert in other XML files). */
export function mapperExtension(ctx: EditorDocContext): Extension {
  if (ctx.large) return [];
  return embeddedSqlExtension(ctx.path, (text) => (isMapper(text) ? mapperSql(text) : null));
}
