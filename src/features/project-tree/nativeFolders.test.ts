import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const ipc = vi.hoisted(() => ({ fsReadDir: vi.fn() }));
vi.mock("@/platform/ipc", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/platform/ipc")>();
  return { ...original, commands: { ...original.commands, ...ipc } };
});

import { menuGroupItems, prepareMenuGroups } from "@/workbench/contributions";
import { isNativeFolder, registerNativeFolderMenu } from "./nativeFolders";

const files = (...names: string[]) => new Set(names);

describe("isNativeFolder", () => {
  it("finds the native folders of a Flutter app", () => {
    const app = files("pubspec.yaml", ".metadata", "lib");
    for (const name of ["android", "ios", "macos", "linux", "windows", "web"])
      expect(isNativeFolder(name, app)).toBe(true);
    expect(isNativeFolder("lib", app)).toBe(false);
  });

  it("does not take a Dart package's folders for native ones", () => {
    expect(isNativeFolder("android", files("pubspec.yaml"))).toBe(false);
  });

  it("finds the native folders of React Native and Capacitor apps", () => {
    expect(isNativeFolder("ios", files("package.json", "metro.config.js"))).toBe(true);
    expect(isNativeFolder("android", files("package.json", "capacitor.config.ts"))).toBe(true);
    expect(isNativeFolder("macos", files("package.json", "capacitor.config.ts"))).toBe(false);
  });

  it("ignores an android folder of any other project", () => {
    expect(isNativeFolder("android", files("package.json"))).toBe(false);
  });
});

describe("Open In ▸ OpenIDEA", () => {
  let dispose: () => void;
  const entry = (name: string, kind = "file") => ({ name, path: `/app/${name}`, kind, targetKind: null });
  beforeEach(() => {
    dispose = registerNativeFolderMenu();
    ipc.fsReadDir.mockReset();
    ipc.fsReadDir.mockImplementation(async () => ({
      status: "ok",
      data: [entry("pubspec.yaml"), entry(".metadata"), entry("android", "dir"), entry("lib", "dir")],
    }));
  });
  afterEach(() => dispose());

  const items = async (path: string, dir = true) => {
    const ctx = { paths: [path], dirs: [dir] };
    await prepareMenuGroups("projectView", ctx);
    return menuGroupItems("openIn", ctx);
  };

  it("opens a native folder as a project", async () => {
    expect(await items("/app/android")).toMatchObject([
      { kind: "action", action: "file.openProjectPath", arg: "/app/android", label: "OpenIDEA" },
      { kind: "separator" },
    ]);
  });

  it("is absent on other folders and on files", async () => {
    expect(await items("/app/lib")).toEqual([]);
    expect(await items("/app/android", false)).toEqual([]);
  });
});
