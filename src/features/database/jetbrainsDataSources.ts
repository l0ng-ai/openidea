/**
 * The Database tool's data sources of `options/dataSources.xml` (DataGrip, and
 * every JetBrains IDE with the Database tool): each `<data-source>` entry
 * becomes one of OpenIDEA's data sources, stored app-wide (`global`). JetBrains
 * keeps the passwords in its own credential store. A URL OpenIDEA cannot
 * parse keeps the original JDBC URL (`urlOnly`) for manual configuration.
 */
import type { DataSource } from "@/bindings";
import { parseSourceUrl } from "./model";

export interface JetBrainsDataSourcesImport {
  /** The sources to add, in the file's order. */
  sources: DataSource[];
  /** Entries without usable connection details. */
  skipped: number;
}

/** The fields every data source carries, with the defaults the source dialog starts from. */
function blankSource(): DataSource {
  return {
    id: "",
    name: "",
    driver: "postgres",
    vendor: "",
    host: "",
    port: null,
    database: "",
    user: "",
    file: null,
    ssl: "prefer",
    savePassword: false,
    readOnly: false,
    color: null,
    comment: "",
    urlOnly: false,
    url: "",
    jdbcDriver: "",
    sslCaFile: "",
    sslCertFile: "",
    sslKeyFile: "",
    options: {
      transaction: "auto",
      defaultSchema: "",
      timeZone: "",
      startupScript: "",
      keepAliveSecs: null,
      autoDisconnectSecs: null,
      singleDatabase: false,
    },
    introspection: {
      allDatabases: true,
      databases: [],
      allSchemas: true,
      schemas: [],
      showSystem: false,
      showTemplates: false,
      objectFilter: "",
    },
    properties: [],
  };
}

function child(el: Element, tag: string): Element | undefined {
  return Array.from(el.children).find((node) => node.tagName === tag);
}

function childText(el: Element, tag: string): string | null {
  return child(el, tag)?.textContent?.trim() || null;
}

function sourceUser(el: Element): string | null {
  const name = childText(el, "user-name");
  if (name) return name;
  const properties = child(el, "properties");
  for (const property of properties?.children ?? []) {
    if (property.tagName === "property" && property.getAttribute("name") === "user") {
      return property.getAttribute("value")?.trim() || null;
    }
  }
  return null;
}

function dataSourceElements(xml: string | undefined, components: string[]): Element[] {
  if (!xml) return [];
  const doc = new DOMParser().parseFromString(xml, "application/xml");
  if (doc.getElementsByTagName("parsererror").length) return [];
  return Array.from(doc.getElementsByTagName("component"))
    .filter((component) => components.includes(component.getAttribute("name") ?? ""))
    .flatMap((component) => Array.from(component.children).filter((node) => node.tagName === "data-source"));
}

interface PathMacros {
  home?: string;
  projectDir?: string;
}

function expandPath(value: string, macros: PathMacros): string | null {
  let path = value;
  for (const [name, dir] of [
    ["$USER_HOME$", macros.home],
    ["$PROJECT_DIR$", macros.projectDir],
  ] as const) {
    if (dir) path = path.replaceAll(name, () => dir.replace(/[/\\]+$/, ""));
  }
  return /\$[A-Za-z_][\w.-]*\$/.test(path) ? null : path;
}

function sqliteSource(urlPath: string, workingDir: string | null, macros: PathMacros): Partial<DataSource> | null {
  let file = urlPath;
  let readOnly = false;
  if (/^file:/i.test(file)) {
    const [uriPath = "", query = ""] = file.slice(5).split(/\?(.*)/s);
    const params = new URLSearchParams(query);
    if ([...params].some(([key, value]) => key !== "mode" || !["ro", "rw", "rwc"].includes(value))) return null;
    readOnly = params.get("mode") === "ro";
    try {
      file = decodeURIComponent(uriPath.replace(/^\/\/(?:localhost(?=\/)|(?=\/))/i, ""));
    } catch {
      return null;
    }
  }
  file = expandPath(file, macros)?.replace(/^\/([A-Za-z]:[/\\])/, "$1") ?? "";
  if (!file || file === ":memory:" || file.includes("\u0000")) return null;
  const absolute = /^(?:[/\\]|[A-Za-z]:[/\\])/;
  if (!absolute.test(file)) {
    const directory = workingDir && expandPath(workingDir, macros);
    if (!directory || !absolute.test(directory) || /^[A-Za-z]:/.test(file)) return null;
    file = `${directory.replace(/[/\\]+$/, "")}/${file}`;
  }
  return { driver: "sqlite", file, readOnly };
}

/**
 * Data sources of a JetBrains `dataSources.xml`: the IDE-wide one from exported settings, or a
 * project's `.idea/dataSources.xml` when `projectDir` is given (`$PROJECT_DIR$` paths resolve against it
 * and the sources stay project-scoped).
 */
export function parseJetbrainsDataSources(
  xml: string | undefined,
  localXml?: string,
  home?: string,
  projectDir?: string,
): JetBrainsDataSourcesImport {
  const localUsers = new Map<string, string>();
  for (const el of dataSourceElements(localXml, ["dataSourceStorageLocal"])) {
    const uuid = el.getAttribute("uuid")?.trim().toLowerCase();
    const user = sourceUser(el);
    if (uuid && user) localUsers.set(uuid, user);
  }
  const sources: DataSource[] = [];
  let skipped = 0;
  for (const el of dataSourceElements(xml, ["dataSourceStorage", "DataSourceManagerImpl"])) {
    const name = el.getAttribute("name")?.trim() ?? "";
    const uuid = el.getAttribute("uuid")?.trim().toLowerCase() ?? "";
    const url = childText(el, "jdbc-url");
    if (!name || !url) {
      skipped++;
      continue;
    }
    const sqlite = /^(?:jdbc:)?sqlite3?:(.*)$/i.exec(url);
    const parsed = sqlite
      ? sqliteSource(sqlite[1]!, childText(el, "working-dir"), { home, projectDir })
      : (parseSourceUrl(url)?.source ?? { driver: "jdbc" as const, url, urlOnly: true });
    if (!parsed) {
      skipped++;
      continue;
    }
    const defaults = blankSource();
    const source: DataSource = {
      ...defaults,
      ...parsed,
      options: { ...defaults.options, ...parsed.options },
      id: uuid ? `jetbrains-${uuid}` : "",
      name,
      user: localUsers.get(uuid) ?? sourceUser(el) ?? parsed.user ?? "",
      comment: childText(el, "remarks") ?? "",
      global: !projectDir,
    };
    sources.push(source);
  }
  return { sources, skipped };
}
