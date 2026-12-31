import { afterEach, describe, expect, it } from "vitest";
import { highlightTree, tagHighlighter, tags as t } from "@lezer/highlight";
import type { DocBackend, LanguageInfo } from "../backend";
import { useProject } from "@/platform/project";
import { REQUIREMENTS_UI_MODE } from "@/platform/pythonManifests";
import {
  _resetLanguages,
  findLanguageDescription,
  languageDescriptionFor,
  loadLanguageInfos,
  loadSupport,
} from "./languages";

afterEach(() => {
  _resetLanguages();
  useProject.setState({ project: null });
});

describe("requirements language mode", () => {
  it("selects the mode for requirements files only", () => {
    expect(findLanguageDescription(null, "/p/requirements.txt")?.name).toBe(REQUIREMENTS_UI_MODE);
    expect(findLanguageDescription(null, "/p/requirements-dev.txt")?.name).toBe(REQUIREMENTS_UI_MODE);
    expect(findLanguageDescription(null, "/p/dev-requirements.txt")?.name).toBe(REQUIREMENTS_UI_MODE);
    expect(findLanguageDescription(null, "/p/requirements/base.txt")?.name).toBe(REQUIREMENTS_UI_MODE);
    // A pip-compile input keeps the built-in mode that claims `.in` files.
    expect(findLanguageDescription(null, "/p/requirements/prod.in")?.name).toBe("Properties files");
    expect(findLanguageDescription(null, "/p/requirements/constraints.txt")).toBeNull();
    expect(findLanguageDescription(null, "/p/notes.txt")).toBeNull();
    expect(findLanguageDescription(null, "/p/README.txt")).toBeNull();
    expect(findLanguageDescription(null, "/p/requirements/notes.txt")?.name).toBe(REQUIREMENTS_UI_MODE);
    // The folder of a project or workspace member is not a `requirements` folder.
    useProject.setState({ project: { root: "/w/requirements" } as never });
    expect(findLanguageDescription(null, "/w/requirements/notes.txt")).toBeNull();
    expect(findLanguageDescription(null, "/w/requirements/requirements.txt")?.name).toBe(REQUIREMENTS_UI_MODE);
    expect(findLanguageDescription(null, "/w/requirements/requirements/base.txt")?.name).toBe(REQUIREMENTS_UI_MODE);
    expect(findLanguageDescription(null, "/w/requirements/requirements.txt", "")?.name).toBe(REQUIREMENTS_UI_MODE);
  });

  it("leaves plain text files with other names unchanged", async () => {
    const plaintext = {
      id: "plaintext",
      name: "Plain Text",
      extensions: ["txt", "text"],
      uiMode: null,
      lineComment: null,
      blockComment: null,
      indent: null,
    } as LanguageInfo;
    const backend = {
      languages: async () => [plaintext],
      languageOf: async () => ({ language: "plaintext" }),
    } as Partial<DocBackend> as DocBackend;
    await loadLanguageInfos(backend);
    expect((await languageDescriptionFor("/p/README.txt", undefined, backend))?.name ?? null).toBeNull();
    expect((await languageDescriptionFor("/p/requirements.txt", undefined, backend))?.name).toBe(REQUIREMENTS_UI_MODE);
    expect((await languageDescriptionFor("/p/requirements/base.txt", undefined, backend))?.name).toBe(
      REQUIREMENTS_UI_MODE,
    );
    expect((await languageDescriptionFor("/p/requirements/prod.in", undefined, backend))?.name ?? null).toBeNull();
  });

  it("highlights options, requirements, markers, URLs, paths and continuations", async () => {
    const desc = findLanguageDescription(null, "/p/requirements.txt");
    expect(desc?.name).toBe(REQUIREMENTS_UI_MODE);
    const support = await loadSupport(desc!);
    expect(support).not.toBeNull();
    const source = [
      "# web requirements",
      "--index-url https://pypi.org/simple",
      "--extra-index-url=https://example.com/simple",
      "-r requirements/base.txt",
      "-e .",
      "requests[security,socks]>=2.31,<3.0 ; python_version >= \"3.8\" and os_name != 'nt'",
      "pkg @ git+https://github.com/org/repo.git#egg=pkg",
      "./local/path",
      "../other",
      "numpy==1.26.4 \\",
      "    --hash=sha256:abc \\",
      "    --hash=sha256:def",
      "",
      "# note \\",
      "django",
    ].join("\n");
    const highlighter = tagHighlighter([
      { tag: t.comment, class: "comment" },
      { tag: t.keyword, class: "keyword" },
      { tag: t.variableName, class: "variable" },
      { tag: t.attributeName, class: "attribute" },
      { tag: t.propertyName, class: "property" },
      { tag: t.operator, class: "operator" },
      { tag: t.punctuation, class: "punctuation" },
      { tag: t.number, class: "number" },
      { tag: t.string, class: "string" },
      { tag: t.link, class: "link" },
      { tag: t.escape, class: "escape" },
    ]);
    const tokens: Array<[string, string]> = [];
    highlightTree(support!.language.parser.parse(source), highlighter, (from, to, cls) => {
      tokens.push([source.slice(from, to), cls]);
    });
    expect(tokens).toEqual([
      ["# web requirements", "comment"],
      ["--index-url", "keyword"],
      ["https://pypi.org/simple", "link"],
      ["--extra-index-url", "keyword"],
      ["=", "operator"],
      ["https://example.com/simple", "link"],
      ["-r", "keyword"],
      ["requirements/base.txt", "link"],
      ["-e", "keyword"],
      [".", "link"],
      ["requests", "variable"],
      ["[", "punctuation"],
      ["security", "attribute"],
      [",", "punctuation"],
      ["socks", "attribute"],
      ["]", "punctuation"],
      [">=", "operator"],
      ["2.31", "number"],
      [",", "punctuation"],
      ["<", "operator"],
      ["3.0", "number"],
      [";", "punctuation"],
      ["python_version", "property"],
      [">=", "operator"],
      ['"3.8"', "string"],
      ["and", "keyword"],
      ["os_name", "property"],
      ["!=", "operator"],
      ["'nt'", "string"],
      ["pkg", "variable"],
      ["@", "operator"],
      ["git+https://github.com/org/repo.git#egg=pkg", "link"],
      ["./local/path", "link"],
      ["../other", "link"],
      ["numpy", "variable"],
      ["==", "operator"],
      ["1.26.4", "number"],
      ["\\", "escape"],
      ["--hash", "keyword"],
      ["=", "operator"],
      ["sha256:abc", "string"],
      ["\\", "escape"],
      ["--hash", "keyword"],
      ["=", "operator"],
      ["sha256:def", "string"],
      ["# note \\", "comment"],
      ["django", "variable"],
    ]);
  });
});
