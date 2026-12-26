import { beforeEach, expect, it, vi } from "vitest";

const ipc = vi.hoisted(() => ({ files: {} as Record<string, string>, fsReadText: vi.fn() }));
vi.mock("@/platform/ipc", async (original) => ({
  ...(await original<typeof import("@/platform/ipc")>()),
  call: async (p: Promise<string>) => p,
  commands: { fsReadText: ipc.fsReadText },
}));

import { isImportedCatalogFile } from "./gradleCatalogs";

const importing = (file: string) => `versionCatalogs { create("deps") { from(files("${file}")) } }\n`;

beforeEach(() => {
  ipc.files = {};
  ipc.fsReadText.mockReset().mockImplementation(async (path: string) => {
    if (path in ipc.files) return ipc.files[path];
    throw { kind: "notFound" };
  });
});

it.each(["/window", "/window/shop"])("finds a build's catalogs in the builds it includes (%s)", async (root) => {
  ipc.files = {
    "/window/shop/settings.gradle": importing("buildSrc/own.toml") + importing("logic/inc.toml"),
    "/window/shop/logic/settings.gradle": importing("deps.toml"),
  };
  const declared = (file: string) => isImportedCatalogFile(`/window/shop/${file}`, root);
  expect(await declared("buildSrc/own.toml")).toBe(true);
  expect(await declared("logic/inc.toml")).toBe(true);
  expect(await declared("logic/deps.toml")).toBe(true);
  expect(await declared("logic/own.toml")).toBe(false);
  expect(await declared("buildSrc/inc.toml")).toBe(false);
});

it("looks past the empty settings of an included build", async () => {
  ipc.files = { "/window/shop/settings.gradle": importing("logic/inc.toml"), "/window/shop/logic/settings.gradle": "" };
  expect(await isImportedCatalogFile("/window/shop/logic/inc.toml", "/window")).toBe(true);
});

it("ends at the top of the file system", async () => {
  ipc.files = { "/settings.gradle": importing("other.toml") };
  expect(await isImportedCatalogFile("/shop/config.toml", "/window")).toBe(false);
  expect(ipc.fsReadText.mock.calls.length).toBeLessThan(20);
});

it("keeps a name that only another build in the window declares out", async () => {
  ipc.files = { "/first/settings.gradle": importing("deps.toml"), "/second/settings.gradle": "" };
  expect(await isImportedCatalogFile("/first/deps.toml", "/window")).toBe(true);
  expect(await isImportedCatalogFile("/second/deps.toml", "/window")).toBe(false);
});

it("asks the project's settings for a file outside its folder", async () => {
  ipc.files = {
    "/window/settings.gradle": importing("../shared/deps.toml"),
    "/shared/settings.gradle": 'val example = "deps.toml"',
  };
  expect(await isImportedCatalogFile("/shared/deps.toml", "/window")).toBe(true);
});
