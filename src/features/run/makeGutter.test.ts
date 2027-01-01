import { EditorView } from "@codemirror/view";
import { afterEach, expect, it, vi } from "vitest";
import { iconAreaExtension } from "@/editor/core/cm/iconArea";
import { useProject } from "@/platform/project";
import * as ui from "@/ui";
import { makeConfig, makeEntries, makeGutter } from "./makeGutter";
import * as store from "./store";

it("places one icon per rule, including double colons and repeated targets", () => {
  const text = [
    ".PHONY: proto test",
    ".SUFFIXES: .o .c",
    "%.o: %.c",
    "proto: $(INPUTS)",
    "\t@echo generated: ok",
    "test:: proto",
    "test:: more",
    "clean lint: ; echo ok",
    " # comment: not a target",
    "构建: # comment",
  ].join("\r\n");
  expect(makeEntries(text)).toEqual([
    { name: "proto", line: 3 },
    { name: "test", line: 5 },
    { name: "test", line: 6 },
    { name: "clean lint", line: 7 },
    { name: "构建", line: 9 },
  ]);
});

it("ignores assignments, continued values, recipes, directives and macro bodies", () => {
  const lines = [
    "A := one",
    "B ::= two",
    "C :::= three",
    "D ?= a:b",
    "E += x:y",
    "PATHS = \\",
    "foo:bar",
    "export F := z",
    "include foo:bar",
    "debug: private CFLAGS += -g",
    "$(eval fake: dependency)",
    "override define RULE",
    "hidden:",
    "endef",
    "$(TARGET):",
    "--help:",
    "all: build",
  ];
  expect(makeEntries(lines.join("\n"))).toEqual([{ name: "all", line: lines.length - 1 }]);
});

it("places no icon on recipe lines that start with .RECIPEPREFIX", () => {
  const text = ".RECIPEPREFIX = >\nbuild:\n> echo done: ok\nother: dep\n.RECIPEPREFIX =\nlast:\n\techo done: ok\n";
  expect(makeEntries(text)).toEqual([
    { name: "build", line: 1 },
    { name: "other", line: 3 },
    { name: "last", line: 5 },
  ]);
  const branches = "ifdef GT\n.RECIPEPREFIX = >\nelse\nb:\n\techo tab: x\nendif\n";
  expect(makeEntries(branches)).toEqual([{ name: "b", line: 3 }]);
});

it("reuses the configuration in this directory, keeping overrides and isolating .mk files", () => {
  const root = makeConfig([], "/p", "/p/Makefile", "test").config;
  expect(root).toMatchObject({ command: "make", args: ["test"], cwd: null, isTest: true });
  const rootConfig = { ...root, id: "make:test" };
  const nested = { ...root, id: "make:test:app", command: "gmake", cwd: "app", env: { MODE: "fast" } };
  const configs = [rootConfig, nested];
  expect(makeConfig(configs, "/p", "/p/Makefile", "test")).toEqual({ config: rootConfig, saved: true });
  expect(makeConfig(configs, "/p", "/p/app/makefile", "test")).toEqual({ config: nested, saved: true });
  expect(makeConfig(configs, "/p", "/p/app/tasks.mk", "test")).toMatchObject({
    saved: false,
    config: { command: "make", args: ["-f", "tasks.mk", "test"], cwd: "app" },
  });
  expect(makeConfig(configs, "/p", "/p/other/GNUmakefile", "check")).toMatchObject({
    saved: false,
    config: { args: ["check"], cwd: "other", isTest: true },
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  useProject.setState({ project: null, settings: null });
  store.useRun.setState({ configs: [] });
});

it.each(["Makefile", "makefile", "GNUmakefile", "local.mk"])("uses the Run icon group and menu in %s", async (file) => {
  useProject.setState({ project: { root: "/p", trusted: true } as never });
  vi.spyOn(store, "loadConfigs").mockResolvedValue();
  const show = vi.spyOn(ui, "showContextMenu").mockImplementation(() => {});
  const path = "/p/" + file;
  const ctx = { doc: 1, path, language: "makefile", uiMode: null, readOnly: false };
  const view = new EditorView({
    doc: "clean lint: ; echo ok",
    parent: document.body,
    extensions: [iconAreaExtension, makeGutter(ctx)],
  });
  try {
    const marker = () => view.dom.querySelector<HTMLButtonElement>("button[aria-label=\"Run 'clean lint'\"]");
    await vi.waitFor(() => expect(marker()).not.toBeNull());
    marker()!.click();
    await vi.waitFor(() =>
      expect(show).toHaveBeenCalledWith(expect.anything(), [
        expect.objectContaining({ label: "Run 'make clean'" }),
        expect.objectContaining({ label: "Run 'make lint'" }),
      ]),
    );
    useProject.setState({ settings: { editor: { gutterIconsDisabled: ["run"] } } as never });
    view.dispatch({ changes: { from: 0, insert: "# comment\n" } });
    await vi.waitFor(() => expect(marker()).toBeNull());
  } finally {
    view.destroy();
  }
});
