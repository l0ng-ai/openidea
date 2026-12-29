/** SQL taken out of another language's file: what the extractors (`csharp`, `go`, `mapper`) give the SQL tools. */

/** The SQL of a file, as one text the SQL tools read. */
export interface EmbeddedSql {
  /** The file's text with only SQL left (same length, so offsets are the file's own). */
  text: string;
  /** The SQL text taken from the file, as ranges of offsets: the positions the SQL tools apply to. */
  segments: Array<{ from: number; to: number }>;
  /** The statements, each up to past its `;`: coloured one by one (else the whole text is one). */
  statements?: Array<{ from: number; to: number }>;
  /** The host's own syntax inside the segments (MyBatis' `#{id}`): what is typed in it is not SQL. */
  parameters?: Array<{ from: number; to: number; closed: boolean }>;
  /** Statements taken by their look alone (no marker says they are SQL): their problems are warnings. */
  guessed?: Array<{ from: number; to: number }>;
}

/** Whether offset `pos` is in (or right after) the file's SQL text, and not inside a parameter. */
export const inEmbeddedSql = (sql: EmbeddedSql, pos: number): boolean =>
  sql.segments.some((s) => pos >= s.from && pos <= s.to) &&
  !sql.parameters?.some((p) => pos > p.from && (p.closed ? pos < p.to : pos <= p.to));
