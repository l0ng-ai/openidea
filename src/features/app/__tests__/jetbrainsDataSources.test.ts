import { describe, expect, it } from "vitest";
import { parseJetbrainsDataSources } from "../jetbrainsDataSources";

const xml = (body: string) => `<component name="DataSourceManagerImpl">${body}</component>`;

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
    expect(id).not.toBe("");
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
