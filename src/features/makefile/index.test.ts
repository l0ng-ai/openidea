import { CompletionContext } from "@codemirror/autocomplete";
import { EditorState } from "@codemirror/state";
import { beforeEach, expect, it, vi } from "vitest";
import { navigationEpoch } from "@/editor/navigationProviders";
import { _emitEditorEvent } from "@/editor/api";
import { activate, makefileCompletion, makefileCompletionExtension, makefileNavigation } from "./index";

const files = new Map<string, string>();
const read: string[] = [];
vi.mock("@/editor/lsp/files", () => ({
  readManyFileLines: async (paths: string[]) => {
    read.push(...paths);
    return new Map(paths.map((p) => [p, files.get(p)?.split("\n") ?? null]));
  },
}));

vi.mock("@/platform/ipc", async (original) => ({
  ...(await original<object>()),
  commands: { fsProbe: (path: string) => path },
  call: async (path: string) => {
    const text = files.get(path);
    if (text === undefined) throw new Error("not found");
    return { size: path.startsWith("/dev/") ? 0 : text.length, binary: false, tooLarge: false };
  },
}));

const PATH = "/p/app/Makefile";

beforeEach(() => {
  files.clear();
  read.length = 0;
});

/** `path:line` and the line itself of what the name at `|` leads to. */
async function follow(marked: string) {
  const { doc } = EditorState.create({ doc: marked.replace("|", "") });
  const match = await makefileNavigation(PATH, doc, marked.indexOf("|"));
  return match?.targets.map((t) => `${t.path}:${t.range.start.line} ${t.name ?? ""}`.trim()) ?? null;
}

async function offered(marked: string, explicit = true) {
  const state = EditorState.create({ doc: marked.replace("|", "") });
  const result = await makefileCompletion(PATH)(new CompletionContext(state, marked.indexOf("|"), explicit));
  return result && { names: result.options.map((o) => o.label), text: state.sliceDoc(result.from, result.to) };
}

it("follows a prerequisite to its rules and a variable to its assignments", async () => {
  expect(await follow("all: build-|all\nbuild-all: x")).toEqual([`${PATH}:1 build-all: x`]);
  expect(await follow("all: |t\nt:: a\nt:: b")).toEqual([`${PATH}:1 t:: a`, `${PATH}:2 t:: b`]);
  expect(await follow("F = 1\nF += 2\nt:\n\tcc $(F|)")).toEqual([`${PATH}:0 F = 1`, `${PATH}:1 F += 2`]);
  expect(await follow("CC = 1\nall: C|C")).toBeNull();
  expect(await follow("a|ll: x\nx:")).toBeNull();
});

it("follows includes, from the folder of the open file, and looks in them", async () => {
  files.set("/p/mk/a.mk", "include mk/b.mk ../mk/a.mk\nCC = gcc");
  files.set("/p/app/mk/b.mk", "lint:\n");
  const include = "include ../mk/a.mk gone.mk\n";
  expect(await follow(include.replace("a.mk", "|a.mk"))).toEqual(["/p/mk/a.mk:0"]);
  expect(await follow(include.replace("gone", "|gone"))).toBeNull();
  expect(await follow(`${include}all: |lint`)).toEqual(["/p/app/mk/b.mk:0 lint:"]);
  expect(await follow(`${include}CC ?= cc\nX = $(|CC)`)).toEqual([`${PATH}:1 CC ?= cc`, "/p/mk/a.mk:1 CC = gcc"]);
});

it("reads no file of another network share", async () => {
  expect(await follow("include //evil/share/a.mk\nall: |x")).toBeNull();
  expect(await follow("include //evil/share/|a.mk")).toBeNull();
  expect(read).toEqual([]);
});

it("reads neither a device nor a huge file it includes", async () => {
  files.set("/dev/zero", "x:");
  files.set("/p/app/huge.mk", `x:\n${"#".repeat(1024 * 1024)}`);
  expect(await follow("include /dev/zero huge.mk\nall: |x")).toBeNull();
  expect(read).toEqual([]);
});

it("answers anew once a file it includes, or looked for, is edited", async () => {
  const dispose = activate();
  const edit = (path: string) => {
    const before = navigationEpoch();
    _emitEditorEvent({ type: "docSaved", doc: 1, path });
    return navigationEpoch() > before;
  };
  files.set("/p/app/.env", "PORT = 1");
  const text = "include .env late.mk\nall:\n\techo $(|PORT)";
  expect(await follow(text)).toEqual(["/p/app/.env:0 PORT = 1"]);
  files.set("/p/app/.env", "A = 1\nPORT = 1");
  expect([edit("/p/app/.env"), edit("/p/app/late.mk"), edit("/p/app/main.c")]).toEqual([true, true, false]);
  const epoch = navigationEpoch();
  window.dispatchEvent(new Event("focus"));
  expect(navigationEpoch()).toBeGreaterThan(epoch);
  expect(await follow(text)).toEqual(["/p/app/.env:1 PORT = 1"]);
  expect(await follow("include |new.mk")).toBeNull();
  expect(edit("/p/app/new.mk")).toBe(true);
  dispose();
});

it("completes targets among prerequisites and replaces the whole name", async () => {
  const rules = "build-all:\ntest: \nCC = gcc\n";
  const names = ["build-all", "test"];
  expect(await offered(`${rules}all: |`)).toEqual({ names, text: "" });
  expect(await offered(`${rules}all: test build|-all`, false)).toEqual({ names, text: "build-all" });
  expect((await offered(`${rules}all: x \\\n  t|`))?.names).toEqual(names);
  expect((await offered(`${rules}.PHONY: t|`))?.names).toEqual(names);
  expect((await offered(`${rules}test: b|`))?.names).toEqual(["build-all"]);
  expect(await offered(`${rules}all: |`, false)).toBeNull();
});

it.each(["al|", "all: ; t|", "all: # t|", "all: X = t|", "all:\n\tt|", "all: $(O)/t|"])(
  "offers no targets at %j",
  async (line) => expect(await offered(`test:\n${line}`)).toBeNull(),
);

it("completes variables where one is named, with the included ones", async () => {
  files.set("/p/app/a.mk", "LDFLAGS =");
  const text = "include a.mk\nCC = gcc\nCC += -m64\nall:\n";
  const names = ["CC", "LDFLAGS"];
  expect(await offered(`${text}\t$(C|FLAGS)`, false)).toEqual({ names, text: "CFLAGS" });
  for (const line of ["\t${|}", "all: $(call |", "ifdef |", "all: $(L|", "\t$$$(|"])
    // oxlint-disable-next-line no-await-in-loop -- one case after another
    expect((await offered(text + line))?.names, line).toEqual(names);
});

it.each(["\t$$(C|", "# $(C|", "X = C|", "\t$(wildcard C|"])("offers no variables at %j", async (line) =>
  expect(await offered(`CC = gcc\nall:\n${line}`)).toBeNull(),
);

it("completes only in editable makefiles", () => {
  const doc = { doc: 1, path: PATH, language: "makefile", uiMode: null, readOnly: false };
  expect(makefileCompletionExtension(doc)).not.toEqual([]);
  expect(makefileCompletionExtension({ ...doc, readOnly: true })).toEqual([]);
  expect(makefileCompletionExtension({ ...doc, language: "cmake" })).toEqual([]);
});
