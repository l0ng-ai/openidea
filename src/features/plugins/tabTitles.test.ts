import { describe, expect, it, vi } from "vitest";
import { TabTitleCache } from "./tabTitles";

const flush = async () => {
  await Promise.resolve();
  await Promise.resolve();
};

describe("editor tab titles", () => {
  it("shares results and misses across repeated renders until explicit invalidation", async () => {
    const query = vi.fn(async (path: string) =>
      path.endsWith("yaml") ? { title: "module: app", tooltip: null } : null,
    );
    const publish = vi.fn();
    const cache = new TabTitleCache(query, publish);
    const paths = new Set(["/p/module.yaml", "/p/other.txt"]);
    cache.sync(paths);
    cache.sync(paths);
    await flush();
    cache.sync(paths);
    expect(query).toHaveBeenCalledTimes(2);
    expect(publish.mock.lastCall?.[0].get("/p/module.yaml")?.pluginTabTitle).toBe("module: app");
    expect(publish.mock.lastCall?.[0].has("/p/other.txt")).toBe(false);
    cache.invalidate("/p/module.yaml");
    cache.sync(paths);
    await flush();
    expect(query).toHaveBeenCalledTimes(3);
  });

  it("ignores a late answer after refresh or closing a file", async () => {
    const resolves: ((p: { title: string; tooltip: null }) => void)[] = [];
    const query = vi.fn(() => new Promise<{ title: string; tooltip: null }>((resolve) => resolves.push(resolve)));
    const publish = vi.fn();
    const cache = new TabTitleCache(query, publish);
    const paths = new Set(["/p/module.yaml"]);
    cache.sync(paths);
    cache.invalidate();
    cache.sync(paths);
    resolves[1]!({ title: "new", tooltip: null });
    await flush();
    resolves[0]!({ title: "old", tooltip: null });
    await flush();
    expect(publish.mock.lastCall?.[0].get("/p/module.yaml")?.pluginTabTitle).toBe("new");
    cache.invalidate();
    cache.sync(paths);
    cache.sync(new Set());
    resolves[2]!({ title: "late", tooltip: null });
    await flush();
    expect(publish.mock.lastCall?.[0].size).toBe(0);
  });
});
