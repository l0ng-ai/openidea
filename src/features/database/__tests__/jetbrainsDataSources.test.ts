import { describe, expect, it } from "vitest";
import { parseJetbrainsDataSources } from "../jetbrainsDataSources";

const storage = (body: string) => `<component name="dataSourceStorage">${body}</component>`;
const xml = (body: string) => `<application>${storage(body)}</application>`;

describe("parseJetbrainsDataSources", () => {
  it("maps each data source's URL onto OpenIDEA's fields", () => {
    const { sources, skipped } = parseJetbrainsDataSources(
      xml(`
      <data-source source="LOCAL" name="prod" uuid="uuid-1">
        <driver-ref>postgresql</driver-ref>
        <jdbc-url>jdbc:postgresql://db.example.com:5433/app</jdbc-url>
        <user-name>admin</user-name>
        <remarks>the production database</remarks>
      </data-source>`),
    );
    expect(skipped).toBe(0);
    expect(sources).toHaveLength(1);
    const { id, ...source } = sources[0]!;
    expect(id).toBe("jetbrains-uuid-1");
    expect(source).toMatchObject({
      name: "prod",
      driver: "postgres",
      host: "db.example.com",
      port: 5433,
      database: "app",
      user: "admin",
      comment: "the production database",
      global: true,
    });
  });

  it("reads SQLite paths, wire-compatible vendors and the property user name", () => {
    const { sources } = parseJetbrainsDataSources(
      xml(`
      <data-source source="LOCAL" name="local file" uuid="uuid-2">
        <driver-ref>sqlite.xerial</driver-ref>
        <jdbc-url>jdbc:sqlite:/home/me/data/app.db</jdbc-url>
        <properties>
          <property name="user" value="me" />
        </properties>
      </data-source>
      <data-source source="LOCAL" name="analytics" uuid="uuid-3">
        <driver-ref>redshift</driver-ref>
        <jdbc-url>jdbc:redshift://analytics.example.com:5439/dev?ssl=true</jdbc-url>
      </data-source>`),
    );
    expect(sources).toHaveLength(2);
    expect(sources[0]).toMatchObject({
      name: "local file",
      driver: "sqlite",
      file: "/home/me/data/app.db",
      user: "me",
    });
    expect(sources[1]).toMatchObject({
      name: "analytics",
      driver: "postgres",
      vendor: "redshift",
      host: "analytics.example.com",
      database: "dev",
    });
  });

  it("keeps a URL it cannot parse as a URL-only source", () => {
    const { sources } = parseJetbrainsDataSources(
      xml(`
      <data-source source="LOCAL" name="exotic" uuid="uuid-4">
        <driver-ref>presto</driver-ref>
        <jdbc-url>jdbc:presto://coordinator.example.com:8080/catalog</jdbc-url>
      </data-source>`),
    );
    expect(sources).toHaveLength(1);
    expect(sources[0]).toMatchObject({
      name: "exotic",
      driver: "jdbc",
      urlOnly: true,
      url: "jdbc:presto://coordinator.example.com:8080/catalog",
    });
  });

  it("joins local usernames by UUID and decodes XML entities regardless of attribute order", () => {
    const { sources } = parseJetbrainsDataSources(
      xml(`<data-source uuid="one" name="Team &amp; Ops" source="LOCAL">
        <jdbc-url>jdbc:postgresql://url%2Duser@db.example.com/app?sslmode=require&amp;applicationName=Ops</jdbc-url>
        <user-name>shared</user-name>
      </data-source>
      <data-source name="Team &amp; Ops" uuid="two" source="LOCAL">
        <jdbc-url>jdbc:postgresql://url%2Duser@db.example.com/other</jdbc-url>
      </data-source>`),
      `<application><component created-in="DB-1" name="dataSourceStorageLocal">
        <data-source name="Old name" uuid="one"><auth-provider>user-pass</auth-provider><user-name>A &amp; B</user-name></data-source>
        <data-source name="Team &amp; Ops" uuid="unrelated"><user-name>wrong</user-name></data-source>
      </component></application>`,
    );
    expect(sources).toMatchObject([
      { name: "Team & Ops", user: "A & B", ssl: "require", properties: [{ name: "applicationName", value: "Ops" }] },
      { name: "Team & Ops", user: "url-user" },
    ]);
  });

  it("ignores unrelated components and recovers when the optional local XML is malformed", () => {
    const { sources } = parseJetbrainsDataSources(
      `<application>
        <component name="unrelated"><data-source name="other"><jdbc-url>jdbc:postgresql://wrong</jdbc-url></data-source></component>
        ${storage(`<data-source name="right"><jdbc-url>jdbc:postgresql://db</jdbc-url></data-source>`)}
      </application>`,
      `<component name="dataSourceStorageLocal"><data-source`,
    );
    expect(sources).toMatchObject([{ name: "right", host: "db" }]);
  });

  it("resolves absolute SQLite paths, file URLs and explicit SQLite working directories", () => {
    const entry = (name: string, url: string, extra = "") =>
      `<data-source name="${name}"><jdbc-url>${url}</jdbc-url>${extra}</data-source>`;
    const { sources, skipped } = parseJetbrainsDataSources(
      xml(
        [
          entry("home", "jdbc:sqlite:$USER_HOME$/a&amp;b.sqlite"),
          entry("uri", "jdbc:sqlite:file:$USER_HOME$/a%20b.sqlite?mode=ro"),
          entry("Windows", "jdbc:sqlite:file:///C:/Data/a%20b.sqlite"),
          entry("relative", "jdbc:sqlite:relative.sqlite", "<working-dir>$USER_HOME$/db</working-dir>"),
          entry("unresolved", "jdbc:sqlite:$PROJECT_DIR$/a.sqlite"),
          entry("unknown working directory", "jdbc:sqlite:a.sqlite"),
          entry("memory", "jdbc:sqlite:file:shared?mode=memory"),
        ].join(""),
      ),
      undefined,
      "/home/A & B/",
    );
    expect(skipped).toBe(3);
    expect(sources).toMatchObject([
      { driver: "sqlite", file: "/home/A & B/a&b.sqlite" },
      { driver: "sqlite", file: "/home/A & B/a b.sqlite", readOnly: true },
      { driver: "sqlite", file: "C:/Data/a b.sqlite" },
      { driver: "sqlite", file: "/home/A & B/db/relative.sqlite" },
    ]);
  });

  it("skips entries without a URL and reports malformed XML as nothing", () => {
    expect(parseJetbrainsDataSources(undefined)).toEqual({ sources: [], skipped: 0 });
    expect(parseJetbrainsDataSources(xml(`<data-source name="template" source="TEMPLATE" />`))).toEqual({
      sources: [],
      skipped: 1,
    });
    expect(parseJetbrainsDataSources("<component><unclosed>")).toEqual({ sources: [], skipped: 0 });
    const { sources } = parseJetbrainsDataSources(xml(`<data-source source="LOCAL" name="no url" uuid="u" />`));
    expect(sources).toHaveLength(0);
  });
});
