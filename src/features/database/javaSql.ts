/**
 * Table and column completion in the SQL strings of Java annotations (native `@Query`, MyBatis's
 * `@Select` …) and after `language=sql` comments, against the file's data source: its SQL
 * resolution scope, or the project's only data source.
 */
import type { CompletionContext } from "@codemirror/autocomplete";
import { EditorState, type Extension } from "@codemirror/state";
import type { EditorDocContext } from "@/editor/api";
import { javaSqlStatements, type SqlLiteral } from "@/editor/core/cm/javaInjections";
import { completionSource } from "./console";
import type { SqlText } from "./sqlSupport";
import { allowsPassiveConsoleMetadata, consoleSource, loadCompletion, loadSources, useDatabase } from "./store";

const literalAt = (state: EditorState, pos: number): SqlLiteral | undefined =>
  javaSqlStatements(state)
    .flat()
    .find((l) => pos >= l.from && pos <= l.to);

/** Java escapes (`\n`, `\"`, `\u0041`) and parameters (`#{id}`, `${column}`). */
const SPECIAL = /\\(?:u+[0-9a-fA-F]{4}|[\s\S])|[#$]\{[^}]*\}?/g;

/**
 * The file with everything but the SQL blanked out (line breaks kept, so offsets are the file's
 * own). Escaped quotes and backslashes read as their character, other escapes as a space,
 * parameters as `?`; each statement ends with a `;`.
 */
export const JAVA_SQL: SqlText = {
  text(state) {
    const doc = state.doc.toString();
    const out = doc.replace(/[^\n]/g, " ").split("");
    for (const statement of javaSqlStatements(state)) {
      let opened = false;
      for (const { from, to } of statement) {
        const sql = doc.slice(from, to);
        for (let i = 0; i < sql.length; i++) out[from + i] = sql[i]!;
        for (const m of sql.matchAll(SPECIAL)) {
          const at = from + m.index;
          for (let i = 0; i < m[0].length; i++) if (out[at + i] !== "\n") out[at + i] = " ";
          if (m[0][0] !== "\\") out[at] = "?";
          else if (m[0] === '\\"') {
            // The opening quote of a `\"name\"` goes next to the name, and so does the closing one.
            out[at + (opened ? 0 : 1)] = '"';
            opened = !opened;
          } else if (m[0] === "\\\\" || m[0] === "\\'") out[at + 1] = m[0][1]!;
        }
      }
      const end = statement.at(-1)!.to;
      if (end < out.length) out[end] = ";";
    }
    return out.join("");
  },
  at: (state, pos) => !!literalAt(state, pos),
  escape(state, pos, text) {
    // Quotes are plain in a text block; a one-line string takes neither them nor line breaks.
    if (literalAt(state, pos)?.textBlock !== false) return text;
    return text.replaceAll('"', '\\"').replaceAll("\n", " ");
  },
};

export function javaSqlExtension(ctx: EditorDocContext): Extension {
  const complete = completionSource(ctx.path, JAVA_SQL);
  const source = async (c: CompletionContext) => {
    if (!literalAt(c.state, c.pos)) return null;
    // A Java file can be the first thing opened: the sources and the schema may not be read yet.
    if (!useDatabase.getState().loaded) await loadSources();
    const id = consoleSource(ctx.path);
    // Wait for the first read, so the popup that opens while typing already lists columns.
    if (id && allowsPassiveConsoleMetadata(id)) await loadCompletion(id);
    return complete(c);
  };
  return EditorState.languageData.of(() => [{ openideaCompletion: source }]);
}
