/**
 * The Database tool's data sources of `options/dataSources.xml` (DataGrip, and
 * every JetBrains IDE with the Database tool): each `<data-source>` entry
 * becomes one of OpenIDEA's data sources, stored app-wide (`global`). JetBrains
 * keeps the passwords in its own credential store, so a source asks for its
 * password at the first connect. A URL OpenIDEA cannot parse keeps the original
 * JDBC URL (`urlOnly`), so the entry is still there to complete by hand.
 */
import type { DataSource } from "@/bindings";
import { newSourceId, parseSourceUrl } from "@/features/database/model";

export interface JetBrainsDataSourcesImport {
  /** The sources to add, in the file's order. */
  sources: DataSource[];
  /** Entries OpenIDEA can not show: no URL (JetBrains' own data source templates and the like). */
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

/** `<child>text</child>`, direct or nested. */
function childText(el: Element, tag: string): string | null {
  const child = el.getElementsByTagName(tag)[0];
  return child?.textContent?.trim() || null;
}

/** The user name, as `<user-name>` or a `<property name="user">` of the source. */
function sourceUser(el: Element): string {
  const name = el.getElementsByTagName("user-name")[0]?.textContent?.trim();
  if (name) return name;
  for (const property of el.getElementsByTagName("property")) {
    if (property.getAttribute("name") === "user") return property.getAttribute("value")?.trim() ?? "";
  }
  return "";
}

/** The data sources of `options/dataSources.xml`; nothing when the file has none. */
export function parseJetbrainsDataSources(xml: string | undefined): JetBrainsDataSourcesImport {
  const empty = { sources: [] as DataSource[], skipped: 0 };
  if (!xml?.includes("<data-source")) return empty;
  const doc = new DOMParser().parseFromString(xml, "application/xml");
  if (doc.getElementsByTagName("parsererror").length) return empty;
  const sources: DataSource[] = [];
  let skipped = 0;
  for (const el of doc.getElementsByTagName("data-source")) {
    const name = el.getAttribute("name")?.trim() ?? "";
    const url = childText(el, "jdbc-url");
    if (!name || !url) {
      skipped++;
      continue;
    }
    const parsed = parseSourceUrl(url);
    const source: DataSource = {
      ...blankSource(),
      ...(parsed?.source ?? { driver: "jdbc", url, urlOnly: true }),
      id: newSourceId(),
      name,
      user: sourceUser(el),
      comment: childText(el, "remarks") ?? "",
      global: true,
    };
    sources.push(source);
  }
  return { sources, skipped };
}
