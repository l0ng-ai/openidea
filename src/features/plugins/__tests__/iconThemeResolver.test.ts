import { describe, expect, it } from "vitest";
import { iconResolver, type IconThemeMap, type IconThemePattern } from "../iconThemeResolver";

const name = (icon: string) => `ext:p/t/${icon}`;
const HIDDEN = "ext:p/t/__hidden";

const SPEC: IconThemePattern = {
  pattern: "^.*\\.spec\\.ts$",
  icon: "test",
  target: "file",
  path: false,
  ignoreCase: true,
  group: null,
  openIcon: null,
};

const MAP: IconThemeMap = {
  file: "file",
  folder: "folder",
  folderOpen: "folder-open",
  fileExtensions: { ts: "ts" },
  fileNames: { "readme.md": "readme" },
  folderNames: { docs: "folder-docs" },
  patterns: [
    SPEC,
    {
      pattern: "/fixtures/",
      icon: "fixture",
      target: "file",
      path: true,
      ignoreCase: false,
      group: "extra",
      openIcon: null,
    },
    {
      pattern: "^src$",
      icon: "folder-src",
      target: "folder",
      path: false,
      ignoreCase: false,
      group: null,
      openIcon: "folder-src-open",
    },
    {
      pattern: "^angular\\.json$",
      icon: "angular",
      target: "file",
      path: false,
      ignoreCase: false,
      group: "angular",
      openIcon: null,
    },
  ],
  overrides: { "chevron-right": "arrow", "symbol-class": "klass", folder: "ui-folder", method: "meth" },
  groups: [
    { id: "extra", name: "Extra", enabled: true },
    { id: "angular", name: "Angular", enabled: false },
  ],
  choices: [
    {
      id: "arrows",
      name: "Arrows",
      default: "plain",
      options: [
        { id: "plain", name: "Default", overrides: {} },
        { id: "plus", name: "Plus", overrides: { "chevron-right": "plus" } },
      ],
    },
  ],
  accent: true,
};

const resolve = (options = {}) => iconResolver(MAP, name, () => true, { hidden: HIDDEN, options });

describe("icon theme resolver", () => {
  it("matches patterns in order before names and extensions", () => {
    const theme = resolve();
    expect(theme.file("A.SPEC.ts")).toBe(name("test"));
    expect(theme.file("a.ts")).toBe(name("ts"));
    expect(theme.file("README.md")).toBe(name("readme"));
    expect(theme.file("x.bin")).toBe(name("file"));
  });

  it("matches path patterns against the normalized path only when one is given", () => {
    const theme = resolve();
    expect(theme.file("a.json", "C:\\p\\fixtures\\a.json")).toBe(name("fixture"));
    expect(theme.file("a.json", "/p/fixtures/a.json")).toBe(name("fixture"));
    expect(theme.file("a.json")).toBe(name("file"));
    expect(theme.file("a.json", "/p/src/a.json")).toBe(name("file"));
  });

  it("follows the groups' defaults and the user's choice of packs", () => {
    expect(resolve().file("angular.json")).toBe(name("file"));
    expect(resolve({ groups: { angular: true } }).file("angular.json")).toBe(name("angular"));
    expect(resolve({ groups: { extra: false } }).file("a.json", "/p/fixtures/a.json")).toBe(name("file"));
  });

  it("uses the open variants for folders holding open files only with hollow folders", () => {
    expect(resolve().folder("src", false, true)).toBe(name("folder-src"));
    expect(resolve({ hollowFolders: true }).folder("src", false, true)).toBe(name("folder-src-open"));
    expect(resolve({ hollowFolders: true }).folder("src", true, false)).toBe(name("folder-src"));
    expect(resolve({ hollowFolders: true }).folder("lib", false, true)).toBe(name("folder-open"));
    expect(resolve().folder("Docs", false)).toBe(name("folder-docs"));
    expect(resolve().folder("lib", true)).toBe(name("folder"));
  });

  it("hides file or folder icons", () => {
    expect(resolve({ hideFiles: true }).file("a.ts")).toBe(HIDDEN);
    expect(resolve({ hideFiles: true }).folder("src", false)).toBe(name("folder-src"));
    expect(resolve({ hideFolders: true }).folder("src", false)).toBe(HIDDEN);
  });

  it("replaces built-in icons, the chosen option first", () => {
    expect(resolve().icon("chevron-right")).toBe(name("arrow"));
    expect(resolve().icon("symbol-class")).toBe(name("klass"));
    expect(resolve({ choices: { arrows: "plus" } }).icon("chevron-right")).toBe(name("plus"));
    expect(resolve({ choices: { arrows: "gone" } }).icon("chevron-right")).toBe(name("arrow"));
    expect(resolve().icon("terminal")).toBeNull();
  });

  it("drops the UI or the symbol icon replacements the user turned off", () => {
    const noUi = resolve({ hideUiIcons: true, choices: { arrows: "plus" } });
    expect(noUi.icon("chevron-right")).toBeNull();
    expect(noUi.icon("folder")).toBeNull();
    expect(noUi.icon("symbol-class")).toBe(name("klass"));
    const noPsi = resolve({ hidePsiIcons: true });
    expect(noPsi.icon("symbol-class")).toBeNull();
    expect(noPsi.icon("method")).toBeNull();
    expect(noUi.icon("method")).toBe(name("meth"));
    expect(noPsi.icon("folder")).toBe(name("ui-folder"));
  });

  it("skips icons the theme does not have and patterns the browser cannot compile", () => {
    const map: IconThemeMap = {
      ...MAP,
      patterns: [
        { ...SPEC, pattern: "(" },
        { ...SPEC, icon: "missing" },
      ],
    };
    const theme = iconResolver(map, name, (n) => n !== name("missing"), { hidden: HIDDEN, options: {} });
    expect(theme.file("a.spec.ts")).toBe(name("ts"));
  });

  describe("groups owned by a choice", () => {
    const pattern = (ext: string, icon: string, group: string | null): IconThemePattern => ({
      ...SPEC,
      pattern: `^.*\\.${ext}$`,
      icon,
      group,
    });
    const FAMILIES: IconThemeMap = {
      ...MAP,
      patterns: [
        pattern("kt", "kt-alt", "alt-kt"),
        pattern("kt", "kt-alt-2", "alt-kt-2"),
        pattern("go", "go-pack", "go"),
      ],
      overrides: {},
      groups: [
        { id: "alt-kt", name: "Kotlin alt", enabled: true },
        { id: "alt-kt-2", name: "Kotlin alt 2", enabled: true },
        { id: "go", name: "Go", enabled: false },
      ],
      choices: [
        {
          id: "family-kt",
          name: "Kotlin",
          default: "base",
          options: [
            { id: "base", name: "Base", overrides: {} },
            { id: "alt", name: "Alt", groups: ["alt-kt"], overrides: {} },
            { id: "alt-2", name: "Alt 2", groups: ["alt-kt-2"], overrides: {} },
          ],
        },
      ],
      fileExtensions: { kt: "kt" },
    };
    const families = (options = {}) => iconResolver(FAMILIES, name, () => true, { hidden: HIDDEN, options });

    it("turns on the groups the selected option lists, and none for the base option", () => {
      expect(families().file("a.kt")).toBe(name("kt"));
      expect(families({ choices: { "family-kt": "alt" } }).file("a.kt")).toBe(name("kt-alt"));
      expect(families({ choices: { "family-kt": "alt-2" } }).file("a.kt")).toBe(name("kt-alt-2"));
      expect(families({ choices: { "family-kt": "gone" } }).file("a.kt")).toBe(name("kt"));
    });

    it("ignores the group's own default and any stored per-group value", () => {
      // `enabled: true` in the theme does not turn an owned group on.
      expect(families().file("a.kt")).toBe(name("kt"));
      expect(families({ groups: { "alt-kt": true } }).file("a.kt")).toBe(name("kt"));
      expect(families({ choices: { "family-kt": "alt" }, groups: { "alt-kt": false } }).file("a.kt")).toBe(
        name("kt-alt"),
      );
    });

    it("leaves the groups no choice lists to their defaults and the user's value", () => {
      expect(families().file("a.go")).toBe(name("file"));
      expect(families({ groups: { go: true } }).file("a.go")).toBe(name("go-pack"));
      expect(families({ choices: { "family-kt": "alt" }, groups: { go: true } }).file("a.go")).toBe(name("go-pack"));
    });

    it("follows the choice's default when the stored value is missing", () => {
      const map: IconThemeMap = {
        ...FAMILIES,
        choices: [{ ...FAMILIES.choices![0]!, default: "alt-2" }],
      };
      const theme = iconResolver(map, name, () => true, { hidden: HIDDEN, options: {} });
      expect(theme.file("a.kt")).toBe(name("kt-alt-2"));
    });
  });

  describe("default folder choice", () => {
    const FOLDERS: IconThemeMap = {
      ...MAP,
      folder: "folder",
      folderExpanded: "folder-expanded",
      folderOpen: "folder-open",
      choices: [
        {
          id: "default-folder",
          name: "Default folder",
          default: "plain",
          options: [
            { id: "plain", name: "Plain", overrides: {} },
            {
              id: "blue",
              name: "Blue",
              folder: "folder-blue",
              folderExpanded: "folder-blue-expanded",
              folderOpen: "folder-blue-open",
              overrides: {},
            },
            { id: "red", name: "Red", folder: "folder-red", overrides: {} },
          ],
        },
        ...MAP.choices!,
      ],
    };
    const folders = (options = {}) => iconResolver(FOLDERS, name, () => true, { hidden: HIDDEN, options });
    const pick = (id: string) => ({ choices: { "default-folder": id } });

    it("keeps the theme's folders for the default option and a stale value", () => {
      for (const theme of [folders(), folders(pick("plain")), folders(pick("gone"))]) {
        expect(theme.folder("lib", false)).toBe(name("folder"));
        expect(theme.folder("lib", true)).toBe(name("folder-expanded"));
      }
    });

    it("replaces the generic folder, expanded folder and hollow folder with the selected option's", () => {
      const blue = folders({ ...pick("blue"), hollowFolders: true });
      expect(blue.folder("lib", false)).toBe(name("folder-blue"));
      expect(blue.folder("lib", true)).toBe(name("folder-blue-expanded"));
      expect(blue.folder("lib", false, true)).toBe(name("folder-blue-open"));
      expect(folders(pick("blue")).folder("lib", false, true)).toBe(name("folder-blue"));
    });

    it("keeps the theme's value for keys the option omits", () => {
      const red = folders({ ...pick("red"), hollowFolders: true });
      expect(red.folder("lib", false)).toBe(name("folder-red"));
      expect(red.folder("lib", true)).toBe(name("folder-expanded"));
      expect(red.folder("lib", false, true)).toBe(name("folder-open"));
    });

    it("leaves named folders and folder patterns alone", () => {
      const blue = folders({ ...pick("blue"), hollowFolders: true });
      expect(blue.folder("docs", false)).toBe(name("folder-docs"));
      expect(blue.folder("src", false)).toBe(name("folder-src"));
      expect(blue.folder("src", false, true)).toBe(name("folder-src-open"));
    });

    it("resolves like a missing theme icon when the option's icon is not in the icon set", () => {
      const theme = iconResolver(FOLDERS, name, (icon) => icon !== name("folder-blue"), {
        hidden: HIDDEN,
        options: pick("blue"),
      });
      expect(theme.folder("lib", false)).toBeNull();
      expect(theme.folder("lib", true)).toBe(name("folder-blue-expanded"));
    });

    it("still hides folders and applies the other choices", () => {
      expect(folders({ ...pick("blue"), hideFolders: true }).folder("lib", false)).toBe(HIDDEN);
      const both = folders({ choices: { "default-folder": "blue", arrows: "plus" } });
      expect(both.icon("chevron-right")).toBe(name("plus"));
      expect(both.folder("lib", false)).toBe(name("folder-blue"));
    });
  });
});
