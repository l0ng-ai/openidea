import { beforeEach, describe, expect, it, vi } from "vitest";
import { Text } from "@codemirror/state";
import type { commands } from "@/platform/ipc";

const isTauri = vi.hoisted(() => vi.fn(() => true));
const fsEntryKind = vi.hoisted(() => vi.fn<typeof commands.fsEntryKind>());
const fsProbe = vi.hoisted(() => vi.fn<typeof commands.fsProbe>());
vi.mock("@/platform/ipc", async (orig) => {
  const real = await orig<typeof import("@/platform/ipc")>();
  return {
    ...real,
    isTauri,
    commands: {
      ...real.commands,
      fsEntryKind,
      fsProbe,
    },
  };
});

const { npmDependencyAt, npmDependencyReference } = await import("./npmDependencies");

const at = (src: string, marker = "|") => {
  const offset = src.indexOf(marker);
  return { text: Text.of(src.replace(marker, "").split("\n")), offset };
};

/** Directs `fsEntryKind` at a set of existing dirs and files. */
const fileSystem = (dirs: string[], files: string[]) => {
  fsEntryKind.mockImplementation(async (path: string) => {
    if (dirs.includes(path)) return { status: "ok", data: "dir" as const };
    if (files.includes(path)) return { status: "ok", data: "file" as const };
    return { status: "error", error: { kind: "notFound" as const, message: `no ${path}` } };
  });
  fsProbe.mockImplementation(async (path: string) => {
    if (files.includes(path)) return { status: "ok", data: { size: 1, binary: false, tooLarge: false } };
    return { status: "error", error: { kind: "notFound" as const, message: `no ${path}` } };
  });
};

beforeEach(() => {
  isTauri.mockReturnValue(true);
  fsEntryKind.mockReset();
  fsProbe.mockReset();
});

describe("npm dependency detection", () => {
  it("finds the dependency name and its exact string bounds", () => {
    const source = `{\n  "dependencies": {\n    "reac|t": "^18.2.0"\n  }\n}`;
    const { text, offset } = at(source);
    const from = source.replace("|", "").indexOf('"react"') + 1;
    expect(npmDependencyAt(text, offset)).toEqual({ package: "react", part: "name", from, to: from + 5 });
    expect(npmDependencyAt(text, from)).toMatchObject({ package: "react", part: "name" });
    expect(npmDependencyAt(text, from + 5)).toMatchObject({ package: "react", part: "name" });
    expect(npmDependencyAt(text, from - 1)).toBeNull();
  });

  it("finds the version string", () => {
    const source = `{\n  "dependencies": {\n    "react": "^18.|2.0"\n  }\n}`;
    const { text, offset } = at(source);
    const from = source.replace("|", "").indexOf('"^18.2.0"') + 1;
    expect(npmDependencyAt(text, offset)).toEqual({ package: "react", part: "version", from, to: from + 7 });
  });

  it("finds scoped packages, name and version", () => {
    const source = `{\n  "dependencies": {\n    "@types/no|de": "^20.11.0"\n  }\n}`;
    const { text, offset } = at(source);
    expect(npmDependencyAt(text, offset)).toMatchObject({ package: "@types/node", part: "name" });
    const version = at(`{\n  "dependencies": {\n    "@types/node": "^20.|11.0"\n  }\n}`);
    expect(npmDependencyAt(version.text, version.offset)).toMatchObject({
      package: "@types/node",
      part: "version",
    });
  });

  it("finds dependencies in all four sections, top-level only", () => {
    for (const section of ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"]) {
      const { text, offset } = at(`{\n  "${section}": {\n    "re|act": "^18.2.0"\n  }\n}`);
      expect(npmDependencyAt(text, offset)).toMatchObject({ package: "react", part: "name" });
    }
    // The same key nested one level deeper is not a dependency section.
    const nested = at(`{\n  "overrides": {\n    "re|act": "^18.2.0"\n  }\n}`);
    expect(npmDependencyAt(nested.text, nested.offset)).toBeNull();
    const deep = at(`{\n  "scripts": {\n    "dependencies": {\n      "re|act": "^1"\n    }\n  }\n}`);
    expect(npmDependencyAt(deep.text, deep.offset)).toBeNull();
  });

  it("ignores non-dependency strings: other keys, arrays, invalid package names", () => {
    for (const source of [
      '{\n  "na|me": "app"\n}',
      '{\n  "dependencies": ["rea|ct"]\n}',
      '{\n  "dependencies": {\n    "Rea|ct": "^18.2.0"\n  }\n}',
      '{\n  "dependencies": {\n    "./lo|cal": "file:."\n  }\n}',
      '{\n  "dependencies": {\n    "_pri|vate": "^1"\n  }\n}',
    ]) {
      const { text, offset } = at(source);
      expect(npmDependencyAt(text, offset)).toBeNull();
    }
  });

  it("ignores alias, workspace and URL version protocols", () => {
    for (const version of ["npm:react@^18", "workspace:*", "github:user/repo", "git+https://x/y.git"]) {
      const source = `{\n  "dependencies": {\n    "react": "${version.slice(0, 6)}|${version.slice(6)}"\n  }\n}`;
      const { text, offset } = at(source);
      expect(npmDependencyAt(text, offset)).toBeNull();
    }
  });

  it("matches a version while it is being typed (unclosed string)", () => {
    const { text, offset } = at(`{\n  "dependencies": {\n    "react": "^18.|\n  }\n}`);
    expect(npmDependencyAt(text, offset)).toMatchObject({ package: "react", part: "version" });
  });
});

describe("npm dependency references", () => {
  it("opens the installed package's package.json from the dependency name", async () => {
    fileSystem(["/w/node_modules/react"], ["/w/node_modules/react/package.json"]);
    const ref = await npmDependencyReference(
      ...(Object.values(at(`{\n  "dependencies": {\n    "re|act": "^18.2.0"\n  }\n}`)) as [Text, number]),
      "/w/package.json",
    );
    expect(ref).toEqual({
      kind: "file",
      from: expect.any(Number),
      to: expect.any(Number),
      path: "/w/node_modules/react/package.json",
    });
  });

  it("reveals the installed package folder from the version string", async () => {
    fileSystem(["/w/node_modules/react"], ["/w/node_modules/react/package.json"]);
    const ref = await npmDependencyReference(
      ...(Object.values(at(`{\n  "dependencies": {\n    "react": "^18.|2.0"\n  }\n}`)) as [Text, number]),
      "/w/package.json",
    );
    expect(ref).toMatchObject({ kind: "folder", path: "/w/node_modules/react" });
  });

  it("resolves scoped packages", async () => {
    fileSystem(["/w/node_modules/@types/node"], ["/w/node_modules/@types/node/package.json"]);
    const { text, offset } = at(`{\n  "dependencies": {\n    "@types/no|de": "^20.11.0"\n  }\n}`);
    expect(await npmDependencyReference(text, offset, "/w/package.json")).toMatchObject({
      kind: "file",
      path: "/w/node_modules/@types/node/package.json",
    });
  });

  it("walks up to hoisted node_modules above the manifest", async () => {
    fileSystem(["/w/node_modules/react"], ["/w/node_modules/react/package.json"]);
    const { text, offset } = at(`{\n  "dependencies": {\n    "re|act": "^18.2.0"\n  }\n}`);
    expect(await npmDependencyReference(text, offset, "/w/a/b/package.json")).toMatchObject({
      kind: "file",
      path: "/w/node_modules/react/package.json",
    });
  });

  it("reports a dependency that is not installed", async () => {
    fileSystem([], []);
    const { text, offset } = at(`{\n  "dependencies": {\n    "re|act": "^18.2.0"\n  }\n}`);
    expect(await npmDependencyReference(text, offset, "/w/package.json")).toMatchObject({
      kind: "missing",
      value: "react",
    });
  });

  it("answers nothing outside a manifest, offline, or off a dependency entry", async () => {
    fileSystem(["/w/node_modules/react"], ["/w/node_modules/react/package.json"]);
    const { text, offset } = at(`{\n  "dependencies": {\n    "re|act": "^18.2.0"\n  }\n}`);
    expect(await npmDependencyReference(text, offset, "/w/notes.md")).toBeNull();
    isTauri.mockReturnValue(false);
    expect(await npmDependencyReference(text, offset, "/w/package.json")).toBeNull();
    isTauri.mockReturnValue(true);
    const other = at(`{\n  "scripts": {\n    "test": "vi|test"\n  }\n}`);
    expect(await npmDependencyReference(other.text, other.offset, "/w/package.json")).toBeNull();
  });
});
