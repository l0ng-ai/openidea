import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { LanguageInfo_Serialize as LanguageInfo, Settings } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { PageContext } from "../components/context";
import { DEFAULT_SETTINGS } from "../model/schema";
import { closeSettings, openSettings, stagedValue, useSettingsDialog } from "../model/staging";
import { RecognizedFileTypes } from "../pages/FileTypes";

function language(id: string, name: string, extension: string): LanguageInfo {
  return { id, name, extensions: [extension], uiMode: null, lineComment: null, blockComment: null, indent: null };
}
const FILE_TYPES_CONTEXT = { pageId: "editor.files", scope: "global" } as const;
const PROJECT_CONTEXT = { pageId: "editor.files", scope: "project" } as const;

const types = () => within(screen.getByRole("listbox", { name: "Recognized file types" }));
const patternsOf = (name: string) => screen.getByRole("listbox", { name: `File name patterns of ${name}` });
const filter = (value: string) =>
  fireEvent.change(screen.getByRole("textbox", { name: "Filter file types" }), { target: { value } });

function toolbarOf(list: HTMLElement) {
  return within(screen.getAllByRole("toolbar").find((bar) => bar.getAttribute("aria-controls") === list.id)!);
}

function addPattern(list: HTMLElement, pattern: string) {
  fireEvent.click(toolbarOf(list).getByRole("button", { name: "Add" }));
  const input = within(list).getByRole("textbox", { name: "Pattern" });
  fireEvent.change(input, { target: { value: pattern } });
  fireEvent.keyDown(input, { key: "Enter" });
}

/** Opens File Types with `files` applied, in `scope`. */
async function openPage(files: Partial<Settings["files"]> = {}, scope: "global" | "project" = "global") {
  const languages = [language("ini", "INI", "conf"), language("python", "Python", "py")];
  mockIPC((cmd) => (cmd === "languages" ? languages : null));
  const settings = structuredClone(DEFAULT_SETTINGS) as Settings;
  useProject.setState({ settings: { ...settings, files: { ...settings.files, ...files } } as Settings, project: null });
  openSettings("editor.files");
  if (scope === "project") useSettingsDialog.setState((s) => ({ globalBase: structuredClone(s.base) }));
  render(
    <PageContext.Provider value={scope === "global" ? FILE_TYPES_CONTEXT : PROJECT_CONTEXT}>
      <RecognizedFileTypes />
    </PageContext.Provider>,
  );
  await types().findByRole("option", { name: "Python" });
}

const staged = (key: string, scope: "global" | "project" = "global") =>
  stagedValue(useSettingsDialog.getState(), scope, key);
const button = (name: string) => screen.getByRole("button", { name });
const type = (label: string, value: string) =>
  fireEvent.change(within(screen.getByRole("dialog")).getByRole("textbox", { name: label }), { target: { value } });
const ok = () => within(screen.getByRole("dialog")).getByRole("button", { name: "OK" });

describe("custom file types", () => {
  const previousProject = useProject.getState();
  const ACME = {
    name: "Acme",
    lineComment: ";",
    blockCommentStart: "",
    blockCommentEnd: "",
    keywords: [["rule"], [], [], []],
    ignoreCase: false,
  };
  const ACME_FILES = {
    customFileTypes: { "custom-acme": ACME },
    fileTypes: {
      "custom-acme": { patterns: ["*.conf", "*.acme"], removedPatterns: [], hashbangs: [] },
      ini: { patterns: [], removedPatterns: ["*.conf"], hashbangs: [] },
    },
  };

  afterEach(() => {
    cleanup();
    closeSettings();
    useProject.setState(previousProject);
    clearMocks();
  });

  it("adds a type with patterns, comments and keyword groups", async () => {
    await openPage();
    expect(button("Edit File Type…")).toBeDisabled();
    expect(button("Remove File Type")).toBeDisabled();
    fireEvent.click(button("Add File Type…"));
    expect(ok()).toBeDisabled();
    type("Name", " python ");
    expect(ok()).toBeDisabled();
    expect(screen.getByRole("alert")).toHaveTextContent("already exists");
    type("Name", "Acme Rules");
    type("Line comment", ";;");
    type("Block comment start", "(*");
    expect(ok()).toBeDisabled();
    expect(screen.getByRole("alert")).toHaveTextContent("both a start and an end");
    type("Block comment end", "*)");
    addPattern(within(screen.getByRole("dialog")).getByRole("listbox", { name: "File name patterns" }), "*.conf");
    type("Keywords of group 1", "rule\n\n when \nrule");
    fireEvent.click(screen.getByRole("radio", { name: "3" }));
    type("Keywords of group 3", "allow");
    fireEvent.click(screen.getByRole("checkbox", { name: "Ignore case" }));
    fireEvent.click(ok());

    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(staged("files.customFileTypes")).toEqual({
      "custom-acme-rules": {
        name: "Acme Rules",
        lineComment: ";;",
        blockCommentStart: "(*",
        blockCommentEnd: "*)",
        keywords: [["rule", "when"], [], ["allow"], []],
        ignoreCase: true,
      },
    });
    // As any pattern, it moves from the type that had it.
    expect(staged("files.fileTypes")).toEqual({
      "custom-acme-rules": { patterns: ["*.conf"], removedPatterns: [], hashbangs: [] },
      ini: { patterns: [], removedPatterns: ["*.conf"], hashbangs: [] },
    });
    expect(types().getByRole("option", { name: /^Acme Rules/, selected: true })).toBeInTheDocument();
    expect(within(patternsOf("Acme Rules")).getByRole("option", { name: "*.conf" })).toBeInTheDocument();
  });

  it("selects on a click, edits on a double click, only the user's own types", async () => {
    await openPage(ACME_FILES);
    fireEvent.doubleClick(types().getByRole("option", { name: "Python" }));
    fireEvent.click(types().getByRole("option", { name: /^Acme/ }));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    fireEvent.doubleClick(types().getByRole("option", { name: /^Acme/ }));
    expect(screen.getByRole("dialog", { name: "Edit File Type" })).toBeInTheDocument();
    expect(screen.getByRole("textbox", { name: "Keywords of group 1" })).toHaveValue("rule");
    type("Name", "Acme 2");
    fireEvent.click(ok());
    expect(staged("files.customFileTypes")).toEqual({ "custom-acme": { ...ACME, name: "Acme 2" } });
    expect(staged("files.fileTypes")).toEqual(ACME_FILES.fileTypes);
  });

  it("gives a removed type's patterns back to the definition they came from", async () => {
    await openPage(ACME_FILES);
    fireEvent.click(types().getByRole("option", { name: /^Acme/ }));
    fireEvent.click(button("Remove File Type"));
    expect(types().queryByRole("option", { name: /^Acme/ })).not.toBeInTheDocument();
    expect(staged("files.customFileTypes")).toEqual({});
    expect(staged("files.fileTypes")).toEqual({});
  });

  it("a project changes only the patterns of a type", async () => {
    await openPage(ACME_FILES, "project");
    const acme = types().getByRole("option", { name: /^Acme/ });
    fireEvent.click(acme);
    fireEvent.doubleClick(acme);
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    for (const tool of within(screen.getByRole("toolbar", { name: "Custom file types" })).getAllByRole("button"))
      expect(tool).toBeDisabled();
    addPattern(patternsOf("Acme"), "*.rules");
    expect(staged("files.fileTypes", "project")).toMatchObject({
      "custom-acme": { patterns: ["*.conf", "*.acme", "*.rules"] },
    });
  });
});

describe("filtering recognized file types", () => {
  const previousProject = useProject.getState();

  beforeEach(async () => {
    const languages = [language("javascript", "JavaScript", "js"), language("python", "Python", "py")];
    mockIPC((cmd) => (cmd === "languages" ? languages : null));
    useProject.setState({ settings: structuredClone(DEFAULT_SETTINGS) as Settings, project: null });
    openSettings("editor.files");
    render(
      <PageContext.Provider value={FILE_TYPES_CONTEXT}>
        <RecognizedFileTypes />
      </PageContext.Provider>,
    );
    fireEvent.click(await types().findByRole("option", { name: "JavaScript" }));
  });

  afterEach(() => {
    cleanup();
    closeSettings();
    useProject.setState(previousProject);
    clearMocks();
  });

  it("edits only the visible language and restores the previous selection when cleared", () => {
    addPattern(patternsOf("JavaScript"), "*.example-js");

    filter("Python");
    expect(types().getByRole("option", { name: "Python", selected: true })).toBeInTheDocument();
    expect(screen.queryByRole("listbox", { name: "File name patterns of JavaScript" })).not.toBeInTheDocument();
    const python = patternsOf("Python");
    expect(within(python).getByRole("option", { name: "*.py" })).toBeInTheDocument();
    expect(toolbarOf(python).getByRole("button", { name: "Remove" })).toBeDisabled();
    addPattern(python, "*.example-py");
    addPattern(screen.getByRole("listbox", { name: "Hashbang patterns of Python" }), "example-python");

    filter("");
    expect(types().getByRole("option", { name: /^JavaScript/, selected: true })).toBeInTheDocument();
    expect(within(patternsOf("JavaScript")).getByRole("option", { name: "*.example-js" })).toBeInTheDocument();
    expect(stagedValue(useSettingsDialog.getState(), "global", "files.fileTypes")).toEqual({
      javascript: { patterns: ["*.example-js"], removedPatterns: [], hashbangs: [] },
      python: { patterns: ["*.example-py"], removedPatterns: [], hashbangs: ["example-python"] },
    });
    expect(useProject.getState().settings?.files?.fileTypes).toEqual({});
  });

  it("hides association controls with no matches and keeps a new explicit selection", () => {
    filter("no-matching-language");
    expect(types().queryAllByRole("option")).toHaveLength(0);
    expect(screen.queryAllByRole("listbox", { name: /patterns of/ })).toHaveLength(0);

    filter("*.py");
    fireEvent.click(types().getByRole("option", { name: "Python" }));
    filter("");
    expect(types().getByRole("option", { name: "Python", selected: true })).toBeInTheDocument();
    expect(patternsOf("Python")).toBeInTheDocument();
    expect(useSettingsDialog.getState().staged).toEqual({});
  });
});
