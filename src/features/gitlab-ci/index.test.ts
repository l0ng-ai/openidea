import { CompletionContext, type CompletionResult, type CompletionSource } from "@codemirror/autocomplete";
import type { LanguageSupport } from "@codemirror/language";
import { languages } from "@codemirror/language-data";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { afterEach, beforeAll, expect, it, vi } from "vitest";
import { CONTRIBUTED_DEFINITION, contributedAt, type ContributedDefinition } from "@/editor/api";
import { gitlabCiExtension } from "./index";

const { openFile } = vi.hoisted(() => ({ openFile: vi.fn(() => Promise.resolve()) }));
vi.mock("@/workbench/contributions", async (original) => ({
  ...(await original<object>()),
  maybeEditorService: () => ({ openFile }),
}));

let yaml: LanguageSupport;
beforeAll(async () => {
  yaml = await languages.find((l) => l.name === "YAML")!.load();
});

const PATH = "/p/.gitlab-ci.yml";
const TEXT = "build:\n  script: x\n'a: b':\n  needs: [build, gone]\n";

const views: EditorView[] = [];
function open(text = TEXT, path = PATH, context: { virtual?: boolean; large?: boolean } = {}) {
  const ctx = { doc: 1, path, language: "yaml", uiMode: "YAML", readOnly: false, ...context };
  const view = new EditorView({ state: EditorState.create({ doc: text, extensions: [yaml, gitlabCiExtension(ctx)] }) });
  views.push(view);
  return view;
}
const definitionOf = (view: EditorView) => contributedAt<ContributedDefinition>(view.state, CONTRIBUTED_DEFINITION, 0);

afterEach(() => {
  for (const view of views.splice(0)) view.destroy();
  openFile.mockClear();
});

it("goes to the job a needs: names", () => {
  const view = open();
  const definition = definitionOf(view)!;
  const pos = TEXT.indexOf("build,") + 2;
  expect(definition.referenceAt!(view.state, pos)).toMatchObject({ from: pos - 2, to: pos + 3 });
  expect(definition.canHandle!(view.state, pos)).toBe(true);
  expect(definition(view, pos)).toBe(true);
  expect(openFile).toHaveBeenCalledWith(PATH, { selection: { line: 0, col: 0, endLine: 0, endCol: 5 } });

  openFile.mockClear();
  for (const other of [TEXT.indexOf("gone") + 1, TEXT.indexOf("script") + 1]) {
    expect(definition.canHandle!(view.state, other)).toBe(false);
    expect(definition(view, other)).toBe(false);
  }
  expect(openFile).not.toHaveBeenCalled();
});

function complete(marked: string, explicit = false) {
  const pos = marked.indexOf("|");
  const view = open(marked.slice(0, pos) + marked.slice(pos + 1));
  const source = view.state.languageDataAt<CompletionSource>("openideaCompletion", pos)[0]!;
  const result = source(new CompletionContext(view.state, pos, explicit)) as CompletionResult | null;
  return {
    typed: result && view.state.sliceDoc(result.from, result.to ?? pos),
    labels: result?.options.map((option) => option.label),
    pick(label: string) {
      const option = result!.options.find((o) => o.label === label)!;
      (option.apply as (...args: unknown[]) => void)(view, option, result!.from, pos);
      return view.state.doc.toString().slice(TEXT.length);
    },
  };
}

it("completes while typing and on request", () => {
  expect(complete(`${TEXT}c:\n  extends: b|`)).toMatchObject({ typed: "b", labels: ["build", "a: b"] });
  expect(complete(`${TEXT}c:\n  extends: |`).labels).toBeUndefined();
  expect(complete(`${TEXT}c:\n  extends: |`, true).labels).toHaveLength(2);
  // Only what is typed filters the names, so a name can be replaced by another.
  expect(complete(`${TEXT}c:\n  extends: b|gone`)).toMatchObject({ typed: "b" });
});

it.each([
  ["the rest of a name", "c:\n  extends: b|gone # d", "build", "c:\n  extends: build # d"],
  ["not the next item", "c:\n  needs: [b| x]", "build", "c:\n  needs: [build x]"],
  ["a name that needs quotes", "c:\n  extends: a|", "a: b", "c:\n  extends: 'a: b'"],
  ["a name inside quotes", 'c:\n  extends: "a|"', "a: b", 'c:\n  extends: "a: b"'],
])("inserts a name and replaces %s", (_, marked, label, expected) =>
  expect(complete(TEXT + marked).pick(label)).toBe(expected),
);

it("reads .gitlab-ci.yml and files named after it only", () => {
  for (const path of [PATH, "/p/ci/build.gitlab-ci.yml", "/p/.gitlab-ci.yaml"])
    expect(definitionOf(open(TEXT, path))).toBeDefined();
  for (const path of ["/p/ci.yml", "/p/gitlab-ci.yml", "/p/.gitlab-ci.yml.orig"])
    expect(definitionOf(open(TEXT, path))).toBeUndefined();
  expect(definitionOf(open(TEXT, PATH, { virtual: true }))).toBeUndefined();
  expect(definitionOf(open(TEXT, PATH, { large: true }))).toBeUndefined();
});
