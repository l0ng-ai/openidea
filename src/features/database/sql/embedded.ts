/** SQL taken out of another language's file: what the extractors (`csharp`, `mapper`) give the SQL tools. */

/** The SQL of a file, as one text the SQL tools read. */
export interface EmbeddedSql {
  /** The file's text with only SQL left (same length, so offsets are the file's own). */
  text: string;
  /** The SQL text taken from the file, as ranges of offsets: the positions the SQL tools apply to. */
  segments: Array<{ from: number; to: number }>;
  /** The statements, each up to past its `;`: coloured one by one (else the whole text is one). */
  statements?: Array<{ from: number; to: number }>;
  /** Statements taken by their look alone (no marker says they are SQL): their problems are warnings. */
  guessed?: Array<{ from: number; to: number }>;
}

/** Whether offset `pos` is in (or right after) the file's SQL text. */
export const inEmbeddedSql = (sql: EmbeddedSql, pos: number): boolean =>
  sql.segments.some((s) => pos >= s.from && pos <= s.to);
