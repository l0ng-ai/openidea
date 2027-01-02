/** Pure helpers of the database tools: clipboard formats, edits, labels. */
import type {
  CsvFormat_Serialize as CsvFormat,
  DbCellValue,
  DbColor,
  DbDriver,
  DbProperty,
  DbRowEdit,
  DbSnowflakeAuth,
  DbSortKey,
  DbSsh,
  DbSslMode,
  DataSource,
} from "@/platform/ipc";
import type { SshConfigValid } from "@/platform/remoteSettings";
import { DUCKDB_JDBC_PREFIX, blankSnowflake, vendorOf, vendorOfScheme } from "./vendors";

export type Cell = string | null;

const NUMERIC_TYPE = /int|num|dec|real|float|double|money|serial|^bit$|^fixed\b/i;
const NUMBER = /^-?\d+(\.\d+)?(e[+-]?\d+)?$/i;

/** Numbers are right-aligned (IDEA): by type, else when every sampled value is one. */
export function isNumericColumn(type: string, sample: readonly Cell[]): boolean {
  // ENUM contains "num", and wrappers such as Nullable(Enum8(…)) keep it, but even digit-only labels are strings.
  if (/\benum(?:8|16)?\b/i.test(type)) return false;
  if (type && !/^(null|unknown)?$/i.test(type)) return NUMERIC_TYPE.test(type) && !/point|interval|\[\]$/i.test(type);
  const values = sample.filter((v): v is string => v !== null);
  return values.length > 0 && values.every((v) => NUMBER.test(v));
}

const quoted = (text: string) => `"${text.replace(/"/g, '""')}"`;
/** Whether a reader finds the separator before the text ends, as in `a|` followed by `||`. */
const runsInto = (text: string, separator: string) => (text + separator).indexOf(separator) < text.length;
/** Unquoted, a reader ends the field at the separator, the record at a CR or LF, and drops a leading U+FEFF. */
const needsQuotes = (text: string, separator: string, quote = '"') =>
  runsInto(text, separator) || text.includes(quote) || /^\uFEFF|[\r\n]/.test(text);

/** Tab-separated values (Excel / IDEA "Copy"): NULL is empty, tabs / newlines become spaces. */
export function toTsv(header: readonly string[] | null, rows: ReadonlyArray<readonly Cell[]>): string {
  const clean = (v: Cell) => {
    const text = (v ?? "").replace(/[\t\r\n]+/g, " ");
    // Paste reads a leading quote as a delimiter and a leading U+FEFF as a byte-order mark.
    return /^["\uFEFF]/.test(text) ? quoted(text) : text;
  };
  // A final empty record would look like a trailing newline to the paste reader.
  const lines = rows.map((r, i) => (i === rows.length - 1 && r.length === 1 && !r[0] ? '""' : r.map(clean).join("\t")));
  if (header) lines.unshift(header.map(clean).join("\t"));
  return lines.join("\n");
}

/**
 * Every value on a single `, `-separated line (IDEA's One-Row extractor, for
 * `IN (…)` lists): NULL for nulls, numbers unquoted, everything else
 * single-quoted with `'` doubled. `literal` writes a value of column `col`.
 */
export function toOneRow(rows: ReadonlyArray<readonly Cell[]>, literal: (v: Cell, col: number) => string): string {
  return rows.flatMap((r) => r.map(literal)).join(", ");
}

/** RFC 4180 CSV; NULL is an empty field. */
export function toCsv(header: readonly string[] | null, rows: ReadonlyArray<readonly Cell[]>): string {
  const field = (v: Cell) => {
    const s = v ?? "";
    return needsQuotes(s, ",") || s.includes("\t") ? quoted(s) : s;
  };
  const record = (row: readonly Cell[]) => (row.length === 1 && !row[0] ? '""' : row.map(field).join(","));
  const lines = rows.map(record);
  if (header) lines.unshift(record(header));
  return lines.join("\r\n");
}

/** How delimited text is written, but for what stands between two values. */
export type SeparatedStyle = Omit<CsvFormat, "id" | "name" | "valueSeparator" | "columnHeader" | "rowHeader">;

/** IDEA's Pipe- and Semicolon-separated, and where a new format of the user's own starts. */
export const SEPARATED_STYLE: SeparatedStyle = {
  rowSeparator: "\n",
  nullText: "",
  rowPrefix: "",
  rowSuffix: "",
  quote: '"',
  quoteEscape: "doubled",
  quoting: "whenNeeded",
};

/**
 * Delimited text in the given style. The row separator ends every record, the last one too. When needed, the
 * values that would not read back as written are quoted: those that hold a separator, a quote or a line break,
 * that start with U+FEFF or that equal the text of NULL (an empty text, when NULL is written as nothing), and
 * an empty text alone in its row, as readers drop a blank line.
 */
export function toSeparated(
  separator: string,
  header: readonly string[] | null,
  rows: ReadonlyArray<readonly Cell[]>,
  style: SeparatedStyle = SEPARATED_STYLE,
): string {
  const { quote, quoting } = style;
  // Where a backslash escapes, readers take one before any character as an escape, so it is escaped too.
  const backslash = style.quoteEscape === "backslash";
  const escaped = (v: string) =>
    backslash ? v.replaceAll("\\", "\\\\").replaceAll(quote, `\\${quote}`) : v.replaceAll(quote, quote + quote);
  const needed = (v: string, alone: boolean) =>
    v === style.nullText ||
    (alone && !v) ||
    needsQuotes(v, separator, quote) ||
    runsInto(v, style.rowSeparator) ||
    (backslash && v.includes("\\"));
  const field = (v: Cell, _: number, row: readonly Cell[]) => {
    if (v === null) return style.nullText;
    const quoted = quoting === "always" || (quoting === "whenNeeded" && needed(v, row.length === 1));
    return quoted ? quote + escaped(v) + quote : v;
  };
  return [...(header ? [header] : []), ...rows]
    .map((r) => style.rowPrefix + r.map(field).join(separator) + style.rowSuffix + style.rowSeparator)
    .join("");
}

/** Rows of RFC 4180 text with separator `sep` (quoted fields, `""`, CR LF); a trailing newline adds no row. */
export function parseDelimited(text: string, sep: string, skipBlankLines = false): string[][] {
  return readDelimited(text, sep, false, skipBlankLines)!;
}

function readDelimited(text: string, sep: string, clipboardCsv: boolean, skipBlankLines = false): string[][] | null {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;
  let i = text.charCodeAt(0) === 0xfeff ? 1 : 0;
  let recordStart = i;
  for (; i < text.length; i++) {
    const ch = text[i]!;
    if (quoted) {
      if (ch !== '"') field += ch;
      else if (text[i + 1] === '"') {
        field += '"';
        i++;
      } else {
        const next = text[i + 1];
        if (clipboardCsv && next !== sep && next !== "\r" && next !== "\n" && next !== undefined) return null;
        quoted = false;
      }
    } else if (ch === '"' && field === "") quoted = true;
    else if (clipboardCsv && (ch === "\t" || ch === '"')) return null;
    else if (ch === sep) {
      row.push(field);
      field = "";
    } else if (ch === "\n" || ch === "\r") {
      if (!skipBlankLines || i > recordStart) {
        row.push(field);
        rows.push(row);
      }
      if (ch === "\r" && text[i + 1] === "\n") i++;
      recordStart = i + 1;
      row = [];
      field = "";
    } else field += ch;
  }
  if (clipboardCsv && quoted) return null;
  if (i > recordStart) {
    row.push(field);
    rows.push(row);
  }
  return rows;
}

/** Only an explicit multi-column target disambiguates CSV from lines of comma-containing prose. */
export function parseGridPaste(text: string, selectedColumns: number): string[][] {
  if (selectedColumns > 1 && text.includes(",")) {
    const csv = readDelimited(text, ",", true);
    const width = csv?.[0]?.length ?? 0;
    if (csv && width > 1 && width <= selectedColumns && csv.every((row) => row.length === width)) return csv;
  }
  return parseDelimited(text, "\t");
}

/** Count separators outside quoted fields in the first record, preferring commas on a tie. */
export function guessSeparator(text: string): string {
  const counts = new Map([
    [",", 0],
    ["\t", 0],
    [";", 0],
  ]);
  let quoted = false;
  let fieldStart = true;
  for (let i = text.charCodeAt(0) === 0xfeff ? 1 : 0; i < text.length; i++) {
    const ch = text[i]!;
    if (quoted) {
      if (ch === '"' && text[i + 1] === '"') i++;
      else if (ch === '"') quoted = false;
    } else if (ch === "\r" || ch === "\n") break;
    else if (counts.has(ch)) {
      counts.set(ch, counts.get(ch)! + 1);
      fieldStart = true;
    } else {
      quoted = fieldStart && ch === '"';
      fieldStart = false;
    }
  }
  let best = ",";
  for (const [sep, count] of counts) if (count > counts.get(best)!) best = sep;
  return best;
}

/**
 * Insert edits importing `rows` into a table with `columns`: by header name
 * (case-insensitive; unknown names skipped) or by position. `emptyAsNull`
 * turns empty fields into NULL.
 */
export function importEdits(
  rows: readonly string[][],
  columns: readonly string[],
  header: boolean,
  emptyAsNull: boolean,
): { edits: DbRowEdit[]; mapped: string[] } {
  // The exact name first: a table can have both `name` and `Name`.
  const target = (h: string) => {
    const name = h.trim();
    return columns.find((c) => c === name) ?? columns.find((c) => c.toLowerCase() === name.toLowerCase()) ?? null;
  };
  const map: Array<string | null> = header
    ? (rows[0] ?? []).map(target)
    : columns.slice(
        0,
        rows.reduce((width, row) => Math.max(width, row.length), 0),
      );
  const body = header ? rows.slice(1) : rows;
  const edits: DbRowEdit[] = body
    .filter((r) => r.some((v) => v !== ""))
    .map((r) => ({
      kind: "insert",
      values: map.flatMap((column, i) =>
        column === null ? [] : [{ column, value: emptyAsNull && (r[i] ?? "") === "" ? null : (r[i] ?? null) }],
      ),
    }));
  return { edits, mapped: map.filter((c): c is string => c !== null) };
}

/** Pending changes of the table editor. Row indices refer to the loaded page. */
export interface PendingEdits {
  /** row → column → new value. */
  updates: Map<number, Map<string, Cell>>;
  deletes: Set<number>;
  /** New rows: column → value (absent columns use their default). */
  inserts: Array<Map<string, Cell>>;
}

export const emptyEdits = (): PendingEdits => ({ updates: new Map(), deletes: new Set(), inserts: [] });

/** One displayed row of a rectangular edit, mapped to its loaded or pending row index. */
export type GridEditRow = { row: number; values: Cell[] };

/** Stage the whole block together. Missing fields on appended rows keep their database defaults. */
export function stageGridEdits(
  edits: PendingEdits,
  loaded: number,
  left: number,
  rows: GridEditRow[],
  columnName: (col: number) => string | null,
  original: (row: number, col: number) => Cell,
): PendingEdits {
  const updates = new Map(edits.updates);
  const inserts = [...edits.inserts];
  for (const { row, values } of rows) {
    const inserted = row >= loaded;
    const fields = new Map(inserted ? inserts[row - loaded] : updates.get(row));
    values.forEach((value, offset) => {
      const col = left + offset;
      const name = columnName(col);
      if (name === null) return; // Computed columns still occupy their clipboard position.
      if (!inserted && original(row, col) === value) fields.delete(name);
      else fields.set(name, value);
    });
    if (inserted) {
      if (row - loaded < inserts.length) inserts[row - loaded] = fields;
      else if (fields.size) inserts.push(fields);
    } else if (fields.size) updates.set(row, fields);
    else updates.delete(row);
  }
  return { ...edits, updates, inserts };
}

export function hasEdits(e: PendingEdits): boolean {
  return e.updates.size > 0 || e.deletes.size > 0 || e.inserts.length > 0;
}

/** Whether any of `rows` has a pending change. Rows from `loaded` on are the inserted ones. */
export function rowsHaveEdits(e: PendingEdits, rows: readonly number[], loaded: number): boolean {
  return rows.some((r) => (r >= loaded ? r - loaded < e.inserts.length : e.deletes.has(r) || !!e.updates.get(r)?.size));
}

/**
 * `e` with a new row after the inserted ones for each of `rows` (Duplicate Row), in row order: the row's values as
 * shown (`valueAt`, pending edits included) for the columns in `copy`. The others — the primary key — stay absent,
 * so the database fills them in (auto-increment, default) and a duplicate never collides with its original.
 */
export function duplicateRows(
  e: PendingEdits,
  rows: readonly number[],
  copy: ReadonlyArray<{ name: string; index: number }>,
  valueAt: (row: number, col: number) => Cell,
): PendingEdits {
  const added = [...rows]
    .sort((a, b) => a - b)
    .map((row) => new Map(copy.map((c) => [c.name, valueAt(row, c.index)] as const)));
  return { ...e, inserts: [...e.inserts, ...added] };
}

/** `e` without the pending changes of `rows` (Revert Selected): their edits and deletes, and the inserted rows among them. */
export function revertRows(e: PendingEdits, rows: readonly number[], loaded: number): PendingEdits {
  const picked = new Set(rows);
  const insertsGone = new Set(rows.filter((r) => r >= loaded).map((r) => r - loaded));
  return {
    updates: new Map([...e.updates].filter(([r]) => !picked.has(r))),
    deletes: new Set([...e.deletes].filter((r) => !picked.has(r))),
    inserts: e.inserts.filter((_, i) => !insertsGone.has(i)),
  };
}

/** The DML requests for `edits` of a page with `columns` / `rows`, keyed by `primaryKey`. */
export function buildRowEdits(
  columns: readonly string[],
  rows: ReadonlyArray<readonly Cell[]>,
  primaryKey: readonly string[],
  edits: PendingEdits,
): DbRowEdit[] {
  const keyOf = (row: number): DbCellValue[] =>
    primaryKey.map((c) => ({ column: c, value: rows[row]?.[columns.indexOf(c)] ?? null }));
  const out: DbRowEdit[] = [];
  for (const [row, changes] of edits.updates) {
    if (edits.deletes.has(row) || !changes.size) continue;
    out.push({ kind: "update", key: keyOf(row), values: [...changes].map(([column, value]) => ({ column, value })) });
  }
  for (const row of [...edits.deletes].sort((a, b) => a - b)) out.push({ kind: "delete", key: keyOf(row) });
  for (const ins of edits.inserts)
    out.push({ kind: "insert", values: [...ins].map(([column, value]) => ({ column, value })) });
  return out;
}

/** IDEA's default name of a file data source: the file name without its extension (`shop.db` → `shop`). */
export function fileSourceName(file: string): string {
  const base = file.split(/[\\/]/).pop() ?? file;
  return base.replace(/\.[^.]+$/, "") || base;
}

export function supportsExplain(source?: Pick<DataSource, "vendor" | "driver"> | null): boolean {
  return source?.driver !== "jdbc" || source.vendor === "duckdb";
}

/** The tree / menu icon of a data source (IDEA shows the vendor's mark). */
export function sourceIcon(s: Pick<DataSource, "vendor" | "driver">): string {
  return vendorOf(s).icon;
}

export function sourceLabel(s: Pick<DataSource, "name" | "driver" | "vendor">): string {
  return `${s.name} (${vendorOf(s).label})`;
}

/** The token of a data source colour (tree rows, console tab). */
export function colorVar(color: DbColor | null | undefined): string | undefined {
  return color ? `var(--db-color-${color})` : undefined;
}

/** `*` / `?` wildcard match of the Schemas tab (case-sensitive, like the server's names). */
export function matchesPattern(name: string, pattern: string): boolean {
  if (!/[*?]/.test(pattern)) return name === pattern;
  const re = pattern
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*/g, ".*")
    .replace(/\?/g, ".");
  return new RegExp(`^${re}$`).test(name);
}

/** The table editor's ORDER BY field for a sort: `name DESC, id`. */
export function formatOrderBy(sort: readonly DbSortKey[]): string {
  return sort.map((k) => (k.descending ? `${k.column} DESC` : k.column)).join(", ");
}

/** Parses the ORDER BY field (`col [ASC|DESC], …`, names matched case-insensitively); null when a part isn't a column. */
export function parseOrderBy(text: string, columns: readonly string[]): DbSortKey[] | null {
  const out: DbSortKey[] = [];
  for (const part of text
    .split(",")
    .map((p) => p.trim())
    .filter(Boolean)) {
    const m = /^("?)([^"]+?)\1(?:\s+(asc|desc))?$/i.exec(part);
    const column = m && columns.find((c) => c.toLowerCase() === m[2]!.trim().toLowerCase());
    if (!column) return null;
    out.push({ column, descending: m[3]?.toLowerCase() === "desc" });
  }
  return out;
}

/** Schemas tab › Object filter: `name` matches one of its patterns (comma / space separated; empty: all). */
export function passesObjectFilter(name: string, filter: string | null | undefined): boolean {
  const patterns = (filter ?? "").split(/[\s,]+/).filter(Boolean);
  return !patterns.length || patterns.some((p) => matchesPattern(name.toLowerCase(), p.toLowerCase()));
}

/**
 * Whether a console of `driver` gets the active-schema dropdown (a server with
 * several schemas / databases to switch between; SQLite has one database only).
 */
export function schemaSwitchable(driver: DbDriver | null | undefined): boolean {
  return (
    driver === "postgres" ||
    driver === "mysql" ||
    driver === "sqlServer" ||
    driver === "oracle" ||
    driver === "snowflake"
  );
}

/** The schema a console's statements run in: its pick, else the connection's default. */
export function activeSchema(picked: string | null | undefined, defaultSchema: string | null | undefined): string {
  return picked || defaultSchema || "";
}

/**
 * The databases / schemas the tree shows (Schemas tab): all of them, or the
 * ones matching a chosen name or pattern; `keep` (the connected database) always stays.
 */
export function shownNames(
  names: readonly string[],
  all: boolean | undefined,
  chosen: readonly string[] | undefined,
  keep?: string | null,
): string[] {
  if (all !== false) return [...names];
  const picks = (chosen ?? []).map((p) => p.trim()).filter(Boolean);
  return names.filter((n) => n === keep || picks.some((p) => matchesPattern(n, p)));
}

/**
 * Connected targets idle for longer than their data source's Auto-disconnect
 * (`lastUsed`: ms of the last statement / introspection; `busy`: running or holding a transaction).
 */
export function idleTargets(
  connected: Iterable<string>,
  sources: readonly DataSource[],
  lastUsed: ReadonlyMap<string, number>,
  busy: (target: string) => boolean,
  now: number,
): string[] {
  const out: string[] = [];
  const activeSiblings = new Set<string>();
  for (const t of connected) {
    const { id, database } = splitTarget(t);
    const secs = sources.find((s) => s.id === id)?.options?.autoDisconnectSecs;
    if (!secs) continue;
    if (!busy(t) && now - (lastUsed.get(t) ?? now) >= secs * 1000) out.push(t);
    else if (database) activeSiblings.add(id);
  }
  // Disconnecting the source row also disconnects its other databases.
  return out.filter((t) => !activeSiblings.has(t));
}

export function newSourceId(): string {
  const rnd =
    typeof crypto !== "undefined" && "randomUUID" in crypto ? crypto.randomUUID() : `${Date.now()}-${Math.random()}`;
  return rnd.replace(/[^a-zA-Z0-9-]/g, "").slice(0, 36);
}

/** What a failed connection needs from the user before retrying. */
export type ConnectRemedy = "password" | "sshSecret" | "trustHostKey" | null;

/**
 * Classifies a connection error: an unknown SSH host key to confirm, a missing
 * or rejected SSH password / passphrase, or a database password. A changed host
 * key is never offered for trust.
 */
export function connectRemedy(
  kind: string | undefined,
  message: string,
  source?: Pick<DataSource, "ssh" | "auth">,
): ConnectRemedy {
  if (/^Unknown SSH host key/.test(message)) return "trustHostKey";
  if (kind !== "permissionDenied") return null;
  if (/^SSH host key .* has changed/.test(message)) return null;
  if (/^SSH (password|key passphrase) required|^cannot decrypt SSH key/.test(message)) return "sshSecret";
  if (/^SSH authentication failed/.test(message))
    // With OpenSSH config + agent there is nothing to type unless a key is encrypted.
    return source?.ssh?.auth === "openSsh" ? null : "sshSecret";
  if (message.startsWith("SSH ") || source?.auth === "windows" || source?.auth === "pgpass") return null;
  return "password";
}

/** The SSH user@host of a data source, for prompts. */
export function sshLabel(source: Pick<DataSource, "ssh">): string {
  const ssh = source.ssh;
  if (!ssh?.host) return "";
  return `${ssh.user ? `${ssh.user}@` : ""}${ssh.host}${ssh.port ? `:${ssh.port}` : ""}`;
}

/** The SSH configuration a tunnel connects with; undefined for the inline fields or a missing one. */
export function sshConfigOf(
  ssh: DbSsh | null | undefined,
  configs: readonly SshConfigValid[],
): SshConfigValid | undefined {
  const id = ssh?.config?.trim();
  return id ? configs.find((c) => c.id === id) : undefined;
}

/** The SSH settings in effect: those of the chosen SSH configuration, else the inline fields. */
export function effectiveSsh(ssh: DbSsh | null | undefined, configs: readonly SshConfigValid[]): DbSsh | null {
  if (!ssh) return null;
  const c = sshConfigOf(ssh, configs);
  return c
    ? { ...ssh, host: c.host, port: c.port, user: c.user, auth: c.auth, keyFile: c.keyFile, saveSecret: c.saveSecret }
    : ssh;
}

/** Whether the SSH tab names a host to tunnel through (always, when the tunnel is off). */
export function sshTunnelReady(ssh: DbSsh | null | undefined, configs: readonly SshConfigValid[]): boolean {
  if (!ssh?.enabled) return true;
  if (ssh.config?.trim()) return !!sshConfigOf(ssh, configs)?.host.trim();
  return !!ssh.host?.trim();
}

/**
 * Connection target (backend `split_target`): a data source id for its configured
 * database, or `<id>:<database>` for another database of the same server.
 */
export function splitTarget(target: string): { id: string; database: string | null } {
  const i = target.indexOf(":");
  return i < 0 ? { id: target, database: null } : { id: target.slice(0, i), database: target.slice(i + 1) || null };
}

/** The target of database `database` of data source `id`; the connected one is the data source itself. */
export function targetOf(id: string, database: string | null, current: string | null): string {
  return !database || database === current ? id : `${id}:${database}`;
}

/** Key of the Database tree node of database `name` of data source `id`. */
export const databaseKey = (id: string, name: string, catalog = false) =>
  `${id}/@${catalog ? encodeURIComponent(name) : name}`;

export const treeIdentifier = (name: string, catalog?: string) =>
  catalog === undefined ? name : encodeURIComponent(name);

export const schemaNodeKey = (id: string, schema: string, catalog?: string) =>
  catalog === undefined ? `${id}/${schema}` : `${databaseKey(id, catalog, true)}/${treeIdentifier(schema, catalog)}`;

/**
 * `expanded` without the Database tree nodes that show what target `id` loaded (a data source
 * id: the source and all its databases). Once that is forgotten, an expanded node would wait
 * for children nothing loads until it is expanded again.
 */
export function collapseTarget(expanded: ReadonlySet<string>, id: string): Set<string> {
  const { id: source, database } = splitTarget(id);
  const under = (key: string, node: string) => key === node || key.startsWith(`${node}/`);
  const shows = database
    ? (key: string) => under(key, databaseKey(source, database)) || under(key, id)
    : (key: string) => under(key, source) || key.startsWith(`${source}:`);
  return new Set([...expanded].filter((key) => !shows(key)));
}

const SSL_MODES: Record<string, DbSslMode> = {
  disable: "disable",
  disabled: "disable",
  prefer: "prefer",
  preferred: "prefer",
  require: "require",
  required: "require",
  "verify-ca": "verifyCa",
  verify_ca: "verifyCa",
  "verify-full": "verifyFull",
  verify_identity: "verifyFull",
  "verify-identity": "verifyFull",
};

const SNOWFLAKE_AUTHENTICATORS: Record<string, DbSnowflakeAuth> = {
  snowflake_jwt: "keyPair",
  snowflake: "password",
  programmatic_access_token: "token",
  oauth: "oAuth",
  externalbrowser: "browser",
};

/** Applies a parameter of a Snowflake JDBC URL that names a connection setting. */
function snowflakeParameter(source: Partial<DataSource>, name: string, value: string): boolean {
  const settings = (source.snowflake ??= blankSnowflake());
  switch (name.toLowerCase()) {
    case "db":
    case "database":
      source.database = value;
      return true;
    case "schema":
      source.options = { ...source.options, defaultSchema: value } as DataSource["options"];
      return true;
    case "warehouse":
      settings.warehouse = value;
      return true;
    case "role":
      settings.role = value;
      return true;
    case "private_key_file":
      settings.privateKeyFile = value;
      return true;
    case "authenticator": {
      const auth = SNOWFLAKE_AUTHENTICATORS[value.toLowerCase()];
      if (auth) settings.auth = auth;
      return !!auth;
    }
    default:
      return false;
  }
}

const decoded = (s: string) => {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
};

/** A MongoDB URL without its password: data source files can be shared. Atlas's `<db_password>` is no password. */
export function splitMongoPassword(url: string): { url: string; password: string | null } {
  const m = /^(\s*mongodb(?:\+srv)?:\/\/[^:/@]*):([^/]*)(@.*)$/i.exec(url);
  if (!m) return { url, password: null };
  const password = m[2]!;
  return { url: m[1]! + m[3]!, password: !password || /^<.*>$/.test(password) ? null : decoded(password) };
}

/**
 * One host fills the fields, and its options become driver properties. An SRV record or several
 * hosts only connect as a URL.
 */
function parseMongoUrl(raw: string): { source: Partial<DataSource>; password: string | null } | null {
  const { url, password } = splitMongoPassword(raw);
  const m = /^mongodb(\+srv)?:\/\/(?:([^/]*)@)?([^/?@\s]+)(?:\/([^?]*))?(?:\?(.*))?$/i.exec(url);
  if (!m) return null;
  const srv = !!m[1];
  const hosts = m[3]!.split(",").map((h) => /^(\[[^\]]+\]|[^:[\]]+)(?::(\d+))?$/.exec(h));
  if (hosts.some((h) => !h || (h[2] && !(+h[2] > 0 && +h[2] < 65536)))) return null;
  const source: Partial<DataSource> = {
    driver: "mongodb",
    host: hosts[0]![1]!.replace(/^\[(.*)\]$/, "$1"),
    port: hosts[0]![2] ? +hosts[0]![2] : null,
    user: decoded(m[2] ?? ""),
    database: decoded(m[4] ?? ""),
  };
  const properties: DbProperty[] = [];
  let tls: boolean | undefined;
  let named = srv;
  let insecure = false;
  for (const [name, value] of new URLSearchParams(m[5] ?? "")) {
    const on = value.toLowerCase() === "true";
    switch (name.toLowerCase()) {
      case "tls":
      case "ssl":
        tls = on;
        break;
      case "tlsinsecure":
      case "tlsallowinvalidcertificates":
        named = true;
        insecure ||= on;
        break;
      case "tlscafile":
        named = true;
        source.sslCaFile = value;
        break;
      case "tlscertificatekeyfile":
        named = true;
        source.sslCertFile = value;
        break;
      default:
        properties.push({ name, value });
    }
  }
  if (tls ?? named) source.ssl = insecure ? "require" : "verifyFull";
  else if (tls === false) source.ssl = "disable";
  if (srv || hosts.length > 1) {
    const { host, port, database, ssl } = source;
    return {
      source: { driver: "mongodb", host, port, user: "", database, ...(ssl ? { ssl } : {}), url, urlOnly: true },
      password,
    };
  }
  if (properties.length) source.properties = properties;
  return { source, password };
}

/**
 * Data Source from URL (and the General tab's URL field): `postgres://user:pass@host:5432/db`,
 * `mysql://…`, `mariadb://…`, wire-compatible products (`redshift://`, `tidb://`…), the
 * `jdbc:` forms of those, `jdbc:sqlite:path` / `sqlite:path` and `jdbc:duckdb:`.
 * DuckDB keeps the explicit JDBC URL. For native drivers, SSL parameters fill
 * the SSL tab and other parameters become driver properties.
 */
export function parseSourceUrl(raw: string): { source: Partial<DataSource>; password: string | null } | null {
  const trimmed = raw.trim();
  if (trimmed.startsWith(DUCKDB_JDBC_PREFIX)) {
    if (/[\r\n]/.test(trimmed)) return null;
    return { source: { driver: "jdbc", vendor: "duckdb", url: trimmed, urlOnly: true }, password: null };
  }
  const url = trimmed.replace(/^jdbc:/i, "");
  const sqlite = /^sqlite3?:(?:\/\/)?(.+)$/i.exec(url);
  if (sqlite) {
    const file = sqlite[1]!.replace(/^\/([A-Za-z]:)/, "$1");
    return { source: { driver: "sqlite", file, name: fileSourceName(file) }, password: null };
  }
  if (/^mongodb(?:\+srv)?:/i.test(url)) return parseMongoUrl(url);
  // JDBC thin URLs: `jdbc:oracle:thin:@//host:port/service`.
  const thin = /^(?:oracle|oracledb):thin:@(.+)$/i.exec(url);
  const m =
    /^([a-z][a-z0-9]*):\/\/(?:([^:@/]*)(?::([^@/]*))?@)?([^:/?,]+|\[[^\]]+\])(?::(\d+))?(?:,[^/?]*)?(?:\/([^?]*))?(?:\?(.*))?$/i.exec(
      thin ? `oracle://${thin[1]!.replace(/^\/+/, "")}` : url,
    );
  const vendor = m ? vendorOfScheme(m[1]!) : undefined;
  if (!m || !vendor || vendor.driver === "sqlite") return null;
  const dec = (s: string | undefined) => {
    try {
      return s ? decodeURIComponent(s) : "";
    } catch {
      return s ?? "";
    }
  };
  const port = m[5] ? parseInt(m[5], 10) : null;
  if (port !== null && !(port > 0 && port < 65536)) return null;
  let user = dec(m[2]);
  let password = m[3] !== undefined ? dec(m[3]) : null;
  const host = m[4]!.replace(/^\[(.*)\]$/, "$1");
  const source: Partial<DataSource> = {
    driver: vendor.driver,
    host,
    port,
    user,
    database: dec(m[6]).replace(/\/$/, ""),
  };
  if (vendor.id !== vendor.driver) source.vendor = vendor.id;
  const properties: DbProperty[] = [];
  for (const [k, v] of new URLSearchParams(m[7] ?? "")) {
    switch (k.toLowerCase()) {
      case "user":
        user ||= v;
        break;
      case "password":
        password ??= v;
        break;
      case "sslmode":
      case "ssl-mode": {
        const mode = SSL_MODES[v.toLowerCase()];
        if (mode) source.ssl = mode;
        break;
      }
      case "sslrootcert":
      case "ssl-ca":
        source.sslCaFile = v;
        break;
      case "sslcert":
      case "ssl-cert":
        source.sslCertFile = v;
        break;
      case "sslkey":
      case "ssl-key":
        source.sslKeyFile = v;
        break;
      default:
        if (vendor.driver === "snowflake" && snowflakeParameter(source, k, v)) break;
        properties.push({ name: k, value: v });
    }
  }
  source.user = user;
  if (vendor.driver === "clickhouse") {
    if (m[1]!.toLowerCase() === "https") source.ssl = "verifyFull";
    else if (m[1]!.toLowerCase() === "http") source.ssl = "disable";
  }
  if (properties.length) source.properties = properties;
  return { source, password };
}

/** A row of the console's database › schema switcher. */
export interface SchemaTreeRow {
  value: string;
  label: string;
  verbatim?: boolean;
  icon?: string;
  disabled?: boolean;
  /** Searching a database's name keeps its schemas visible. */
  keywords?: string;
  tree: { depth: number; expanded?: boolean };
}

const TREE_SEP = "\u0000";

/** The switcher value of database `database`, or of its schema `schema`. */
export function schemaTreeValue(database: string, schema?: string): string {
  return schema === undefined ? `d${TREE_SEP}${database}` : `s${TREE_SEP}${database}${TREE_SEP}${schema}`;
}

/** The database (and schema, for a schema row) a switcher value names. */
export function parseSchemaTreeValue(value: string): { database: string; schema: string | null } {
  const [kind, database = "", schema = ""] = value.split(TREE_SEP);
  return { database, schema: kind === "s" ? schema : null };
}

/**
 * Rows of the switcher (IDEA's `database.schema` popup): every database, each expanded one followed
 * by its schemas, a "Loading…" row while `schemasOf` has none for it yet, or the error reading them.
 */
export function schemaTreeRows(
  databases: readonly string[],
  expanded: ReadonlySet<string>,
  schemasOf: (database: string) => readonly string[] | { error: string } | undefined,
): SchemaTreeRow[] {
  const out: SchemaTreeRow[] = [];
  for (const database of databases) {
    const open = expanded.has(database);
    out.push({
      value: schemaTreeValue(database),
      label: database,
      verbatim: true,
      icon: "toolwindow-database",
      tree: { depth: 0, expanded: open },
    });
    if (!open) continue;
    const schemas = schemasOf(database);
    if (!schemas || "error" in schemas) {
      out.push({
        value: `l${TREE_SEP}${database}`,
        label: schemas ? schemas.error : "Loading…",
        verbatim: !!schemas,
        disabled: true,
        keywords: database,
        tree: { depth: 1 },
      });
      continue;
    }
    for (const schema of schemas)
      out.push({
        value: schemaTreeValue(database, schema),
        label: schema,
        verbatim: true,
        icon: "db-schema",
        keywords: database,
        tree: { depth: 1 },
      });
  }
  return out;
}

const naturalOrder = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });
const sortedLists = new WeakMap<object, unknown>();

/**
 * `list` by name, ignoring case, with `t2` before `t10`. The tree asks on every render and a
 * schema can have thousands of tables, so each list is sorted once.
 */
export function inNaturalOrder<T extends { name: string }>(list: readonly T[]): readonly T[] {
  let sorted = sortedLists.get(list) as readonly T[] | undefined;
  if (!sorted) {
    sorted = [...list].sort((a, b) => naturalOrder.compare(a.name, b.name));
    sortedLists.set(list, sorted);
  }
  return sorted;
}
