import { afterEach, expect, it } from "vitest";
import { createMemoryPluginsBackend, setPluginsBackend, type PluginsBackend } from "../backend";
import { installFromMarket, usePlugins } from "../store";

afterEach(() => setPluginsBackend(null));

function deferred() {
  let resolve!: (dir: string) => void;
  const promise = new Promise<string>((r) => (resolve = r));
  return { promise, resolve };
}

it("downloads several marketplace plugins at once and installs them one after another", async () => {
  const downloads = new Map([
    ["acme.a", deferred()],
    ["acme.b", deferred()],
  ]);
  const log: string[] = [];
  let installs = 0;
  const backend: PluginsBackend = {
    ...createMemoryPluginsBackend(),
    marketDownload: (id) => {
      log.push(`download ${id}`);
      return downloads.get(id)!.promise;
    },
    previewInstall: async (dir) => {
      log.push(`preview ${dir}`);
      expect(++installs).toBe(1);
      return { id: dir, name: dir, version: "1.0.0", needsConsent: false, capabilities: [] } as never;
    },
    installDir: async (dir) => {
      await new Promise((r) => setTimeout(r, 5));
      installs--;
      log.push(`install ${dir}`);
      return { id: dir, name: dir, version: "1.0.0", status: "running" } as never;
    },
  };
  setPluginsBackend(backend);

  const a = installFromMarket("acme.a", { quiet: true });
  const b = installFromMarket("acme.b", { quiet: true });
  // A second click on a plugin already on its way does nothing.
  expect(await installFromMarket("acme.a")).toBeNull();
  expect(log).toEqual(["download acme.a", "download acme.b"]);
  expect(usePlugins.getState().downloading).toEqual({ "acme.a": true, "acme.b": true });

  downloads.get("acme.b")!.resolve("/dl/b");
  downloads.get("acme.a")!.resolve("/dl/a");
  expect(await Promise.all([a, b])).toEqual(["/dl/a", "/dl/b"]);
  expect(log.slice(2)).toEqual(["preview /dl/b", "install /dl/b", "preview /dl/a", "install /dl/a"]);
  expect(usePlugins.getState().downloading).toEqual({});
});
