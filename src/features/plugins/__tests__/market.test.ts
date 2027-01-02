import { describe, expect, it } from "vitest";
import type { MarketPlugin } from "@/bindings";
import { formatDownloads, groupMarket, monogram, suggestedFor, suggestionPaths } from "../market";
import { installAllFromMarket } from "../store";

const plugin = (id: string, more: Partial<MarketPlugin> = {}): MarketPlugin => ({
  id,
  name: id.split(".")[1]!,
  version: "1.0.0",
  description: "",
  authors: [],
  publisher: id.split(".")[0]!,
  download: `${id}.oiplugin`,
  digest: "x",
  capabilities: [],
  engine: "^1.0",
  categories: [],
  icon: null,
  installed: null,
  compatible: true,
  publisherName: null,
  ...more,
});

const ids = (list: readonly MarketPlugin[]) => list.map((m) => m.id);

describe("groupMarket", () => {
  const market = [
    plugin("acme.rare", { downloads: 3 }),
    plugin("acme.popular", { downloads: 500, featured: true }),
    plugin("bob.maven", { suggest: ["pom.xml"] }),
    plugin("bob.done", { suggest: ["pom.xml"], installed: "1.0.0" }),
  ];
  const suggested = suggestedFor(market, new Set(["pom.xml"]));

  it("sorts the full list without duplicating picks and suggestions above explicit results", () => {
    const list = [
      plugin("acme.rare", { downloads: 3, publishedAt: 100, updatedAt: 400 }),
      plugin("acme.popular", { downloads: 500, featured: true }),
      plugin("bob.maven", { downloads: 20, publishedAt: 200, updatedAt: 200 }),
    ];
    const updated = groupMarket(list, "", true, suggested, "updatedAt");
    expect(updated.suggested).toEqual([]);
    expect(updated.featured).toEqual([]);
    expect(ids(updated.community)).toEqual(["acme.rare", "bob.maven", "acme.popular"]);
    expect(ids(groupMarket(list, "", true, suggested, "publishedAt").community)).toEqual([
      "bob.maven",
      "acme.rare",
      "acme.popular",
    ]);
    expect(ids(groupMarket(list, "", true, suggested, "name").community)).toEqual([
      "bob.maven",
      "acme.popular",
      "acme.rare",
    ]);
    expect(ids(groupMarket(list, "rare", false, suggested, "downloads").community)).toEqual([
      "acme.popular",
      "bob.maven",
      "acme.rare",
    ]);
    expect(ids(list)).toEqual(["acme.rare", "acme.popular", "bob.maven"]);
  });

  it("breaks equal dates by popularity and leaves undated entries last", () => {
    const list = [
      plugin("a.old", { downloads: 100 }),
      plugin("a.one", { updatedAt: 42 }),
      plugin("a.two", { updatedAt: 42, downloads: 3 }),
    ];
    expect(ids(groupMarket(list, "", false, suggested, "updatedAt").community)).toEqual(["a.two", "a.one", "a.old"]);
  });

  it("ranks by average rating, then review count and popularity, with unrated plugins last", () => {
    const list = [
      plugin("a.unrated", { downloads: 500 }),
      plugin("a.new", { rating: { average: 4.5, count: 4 }, downloads: 100 }),
      plugin("a.best", { rating: { average: 4.6, count: 3 } }),
      plugin("a.older", { rating: { average: 4.5, count: 8 } }),
      plugin("a.popular", { rating: { average: 4.5, count: 8 }, downloads: 10 }),
    ];
    expect(ids(groupMarket(list, "", true, suggested, "rating").community)).toEqual([
      "a.best",
      "a.popular",
      "a.older",
      "a.new",
      "a.unrated",
    ]);
  });

  it("browses suggestions and picks, then every plugin by downloads", () => {
    const g = groupMarket(market, "", true, suggested);
    expect(ids(g.suggested)).toEqual(["bob.maven"]);
    expect(ids(g.featured)).toEqual(["acme.popular"]);
    expect(ids(g.community)).toEqual(["acme.popular", "acme.rare", "bob.done", "bob.maven"]);
  });

  it("lists matches by name first when searching", () => {
    const shown = [plugin("acme.zeta", { downloads: 100 }), plugin("acme.lint-z")];
    const g = groupMarket(shown, "z", false, suggested);
    expect(g.suggested).toEqual([]);
    expect(g.featured).toEqual([]);
    expect(ids(g.community)).toEqual(["acme.zeta", "acme.lint-z"]);
  });

  it("lists each suggestion path once", () => {
    expect(suggestionPaths(market)).toEqual(["pom.xml"]);
    expect([...suggested.keys()]).toEqual(["bob.maven", "bob.done"]);
  });
});

describe("helpers", () => {
  it("formats downloads compactly", () => {
    expect(formatDownloads(42)).toBe("42");
    expect(formatDownloads(1234, "en")).toBe("1.2K");
    expect(formatDownloads(1500, "tr")).toBe("1,5B");
    expect(formatDownloads(1_500_000, "tr")).toBe("1,5M");
  });

  it("gives a plugin without an icon a stable initial and tone", () => {
    expect(monogram("acme.tool", ".env files").letter).toBe("E");
    expect(monogram("acme.tool", "x").tone).toBe(monogram("acme.tool", "renamed").tone);
  });
});

describe("plugins.installFromMarket", () => {
  it("installs the id or ids it is given one after another and ignores anything else", async () => {
    const calls: string[] = [];
    const install = async (id: string) => {
      calls.push(`start ${id}`);
      await Promise.resolve();
      calls.push(`end ${id}`);
      return null;
    };
    await installAllFromMarket(["a.one", 3, "a.two"], install);
    await installAllFromMarket("a.three", install);
    await installAllFromMarket(null, install);
    expect(calls).toEqual(["start a.one", "end a.one", "start a.two", "end a.two", "start a.three", "end a.three"]);
  });
});
