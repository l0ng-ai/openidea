import { expect, it } from "vitest";
import { mavenExternalRoots, resolveMavenDir } from "./mavenRoots";

it("resolves a sibling directory and keeps an absolute one", () => {
  expect(resolveMavenDir("/code/A", "../B")).toBe("/code/B");
  expect(resolveMavenDir("/code/A", "/code/B")).toBe("/code/B");
  expect(resolveMavenDir("/code/A", "core")).toBe("/code/A/core");
});

it("lists an external Maven project and not a module nested inside it", () => {
  const roots = mavenExternalRoots(
    [{ dir: "" }, { dir: "core" }, { dir: "/code/B" }, { dir: "/code/B/mod" }],
    "/code/A",
  );
  expect(roots).toEqual([{ id: "mavenExternal:/code/B", label: "B", path: "/code/B", detail: "/code/B" }]);
});

it("lists the sibling modules an aggregator POM names, each once", () => {
  const projects = [
    { dir: "" },
    { dir: "../core" },
    { dir: "../service-a" },
    { dir: "../core" },
    { dir: "../core/api" },
  ];
  const paths = (shown?: string[]) => mavenExternalRoots(projects, "/ws/boot", shown).map((root) => root.path);
  expect(paths()).toEqual(["/ws/core", "/ws/service-a"]);
  expect(paths(["/ws/boot", "/ws/core"]), "a folder with its own node").toEqual(["/ws/service-a"]);
});
