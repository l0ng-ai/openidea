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
  it("names folders with a role only for the roles the theme lists", () => {
    const theme = iconResolver({ ...MAP, roleFolderNames: ["package", "folder-source"] }, name, () => true, {
      hidden: HIDDEN,
      options: {},
    });
    expect(theme.folder("docs", false, false, "/p/docs", "package")).toBe(name("folder-docs"));
    expect(theme.folder("src", true, false, "/p/src", "folder-source")).toBe(name("folder-src"));
    // No name match and no override for the role: the theme's folder, like a plain folder.
    expect(theme.folder("other", false, false, "/p/other", "package")).toBe(name("folder"));
    expect(theme.folder("other", true, false, "/p/other", "package")).toBe(name("folder"));
    // A role the theme doesn't list keeps its icon, and so does every role without the key.
    expect(theme.folder("docs", false, false, "/p/docs", "folder-excluded")).toBeNull();
    expect(resolve().folder("docs", false, false, "/p/docs", "package")).toBeNull();
    // Plain folders are unchanged.
    expect(theme.folder("other", false)).toBe(name("folder"));
  });

  it("keeps the role icon of an unmatched folder only when the theme overrides that role", () => {
    const map: IconThemeMap = {
      ...MAP,
      roleFolderNames: ["package", "folder-source"],
      overrides: { ...MAP.overrides, package: "pkg" },
    };
    const theme = iconResolver(map, name, () => true, { hidden: HIDDEN, options: {} });
    expect(theme.folder("other", false, false, "/p/other", "package")).toBeNull();
    expect(theme.folder("other", true, true, "/p/other", "package")).toBeNull();
    // A role without an override gets the theme's folder; a name match still wins for both.
    expect(theme.folder("other", false, false, "/p/other", "folder-source")).toBe(name("folder"));
    expect(theme.folder("docs", false, false, "/p/docs", "package")).toBe(name("folder-docs"));
  });

  it("counts an override in the selected option of a choice as an override of the role", () => {
    const map: IconThemeMap = {
      ...MAP,
      roleFolderNames: ["package"],
      choices: [
        {
          id: "packages",
          name: "Packages",
          default: "plain",
          options: [
            { id: "plain", name: "Plain", overrides: {} },
            { id: "icon", name: "Icon", overrides: { package: "pkg" } },
          ],
        },
      ],
    };
    const folder = (options = {}) =>
      iconResolver(map, name, () => true, { hidden: HIDDEN, options }).folder(
        "other",
        false,
        false,
        "/p/other",
        "package",
      );
    expect(folder()).toBe(name("folder"));
    expect(folder({ choices: { packages: "plain" } })).toBe(name("folder"));
    expect(folder({ choices: { packages: "icon" } })).toBeNull();
  });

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

  it("offers file icons for code only when asked, and not while file icons are hidden", () => {
    expect(resolve().fileIconsForCode).toBe(false);
    expect(resolve({ fileIconsForCode: true }).fileIconsForCode).toBe(true);
    expect(resolve({ fileIconsForCode: true, hideFiles: true }).fileIconsForCode).toBe(false);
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

describe("icon theme resolver: folders with a role", () => {
  const folderPattern = (pattern: string, icon: string, extra: Partial<IconThemePattern> = {}): IconThemePattern => ({
    ...SPEC,
    pattern,
    icon,
    target: "folder",
    ...extra,
  });
  const ROLE_MAP: IconThemeMap = {
    ...MAP,
    roleFolderNames: ["package", "folder-source"],
    patterns: [
      folderPattern("^src$", "folder-src", { openIcon: "folder-src-open" }),
      folderPattern("/db/changelog$", "folder-db", { path: true }),
      folderPattern("^TESTS?$", "folder-tests", { ignoreCase: true }),
      folderPattern("^angular$", "folder-angular", { group: "angular" }),
    ],
  };
  const roleTheme = (options = {}, map: IconThemeMap = ROLE_MAP) =>
    iconResolver(map, name, () => true, { hidden: HIDDEN, options });
  const folder = (theme: ReturnType<typeof roleTheme>, folderName: string, role: string, path?: string, open = false) =>
    theme.folder(folderName, false, open, path ?? `/p/${folderName}`, role);

  it("applies folder patterns to listed roles, including path patterns and ignore case", () => {
    const theme = roleTheme();
    expect(folder(theme, "src", "folder-source")).toBe(name("folder-src"));
    expect(folder(theme, "changelog", "package", "/p/db/changelog")).toBe(name("folder-db"));
    expect(folder(theme, "changelog", "package", "/p/other/changelog")).toBe(name("folder"));
    expect(folder(theme, "Test", "package")).toBe(name("folder-tests"));
    expect(folder(theme, "tests", "folder-source")).toBe(name("folder-tests"));
  });

  it("matches folder patterns before folderNames, like plain folders", () => {
    const map = { ...ROLE_MAP, folderNames: { src: "folder-docs" } };
    expect(folder(roleTheme({}, map), "src", "package")).toBe(name("folder-src"));
  });

  it("matches folderNames case-insensitively for listed roles", () => {
    const theme = roleTheme();
    expect(folder(theme, "DOCS", "package")).toBe(name("folder-docs"));
    expect(folder(theme, "Docs", "folder-source")).toBe(name("folder-docs"));
  });

  it("uses the pattern's open icon only for a folder holding an open file with hollow folders", () => {
    expect(folder(roleTheme(), "src", "folder-source", undefined, true)).toBe(name("folder-src"));
    const hollow = roleTheme({ hollowFolders: true });
    expect(folder(hollow, "src", "folder-source", undefined, true)).toBe(name("folder-src-open"));
    expect(folder(hollow, "src", "folder-source")).toBe(name("folder-src"));
    // No open variant on a name match; an unmatched folder takes the theme's open folder.
    expect(folder(hollow, "docs", "package", undefined, true)).toBe(name("folder-docs"));
    expect(folder(hollow, "other", "package", undefined, true)).toBe(name("folder-open"));
    expect(folder(roleTheme(), "other", "package", undefined, true)).toBe(name("folder"));
  });

  it("skips patterns of disabled groups, enabling them with the user's pack choice", () => {
    expect(folder(roleTheme(), "angular", "package")).toBe(name("folder"));
    expect(folder(roleTheme({ groups: { angular: true } }), "angular", "package")).toBe(name("folder-angular"));
    expect(folder(roleTheme({ groups: { angular: true } }), "angular", "folder-excluded")).toBeNull();
  });

  it("returns null for roles the theme does not list, even when the name matches", () => {
    const theme = roleTheme();
    for (const role of ["folder-excluded", "folder-test", "gradle-module", "module"]) {
      expect(folder(theme, "src", role)).toBeNull();
      expect(folder(theme, "docs", role)).toBeNull();
    }
  });

  it("treats an empty roleFolderNames like a theme without the key", () => {
    const theme = roleTheme({}, { ...ROLE_MAP, roleFolderNames: [] });
    expect(folder(theme, "src", "folder-source")).toBeNull();
    expect(folder(theme, "docs", "package")).toBeNull();
    expect(theme.folder("src", false)).toBe(name("folder-src"));
    expect(theme.folder("other", false)).toBe(name("folder"));
  });

  it("shows the theme's folder for a listed role with no matching name and no folderNames", () => {
    const { folderNames: _, ...bare } = ROLE_MAP;
    const theme = roleTheme({}, { ...bare, patterns: [] });
    expect(folder(theme, "docs", "package")).toBe(name("folder"));
    expect(theme.folder("docs", true, false, "/p/docs", "package")).toBe(name("folder"));
    expect(theme.folder("docs", false)).toBe(name("folder"));
    const withOverride = roleTheme({}, { ...bare, patterns: [], overrides: { package: "pkg" } });
    expect(folder(withOverride, "docs", "package")).toBeNull();
    expect(withOverride.folder("docs", true, false, "/p/docs", "package")).toBeNull();
  });

  it("hides folder icons for listed roles only, leaving other roles to their role icon", () => {
    const theme = roleTheme({ hideFolders: true });
    expect(folder(theme, "src", "folder-source")).toBe(HIDDEN);
    expect(folder(theme, "other", "package")).toBe(HIDDEN);
    expect(folder(theme, "src", "folder-excluded")).toBeNull();
    expect(theme.folder("src", false)).toBe(HIDDEN);
    expect(
      roleTheme({ hideFolders: true }, { ...ROLE_MAP, roleFolderNames: [] }).folder(
        "src",
        false,
        false,
        "/p/src",
        "package",
      ),
    ).toBeNull();
  });

  it("skips theme icons that are missing, falling through to the next match", () => {
    const theme = iconResolver(ROLE_MAP, name, (n) => n !== name("folder-src"), { hidden: HIDDEN, options: {} });
    expect(folder(theme, "src", "folder-source")).toBe(name("folder"));
    expect(folder(theme, "docs", "folder-source")).toBe(name("folder-docs"));
  });

  it("shows the theme's expanded folder for an unmatched folder of a listed role", () => {
    const map = { ...ROLE_MAP, folderExpanded: "folder-expanded" };
    const theme = roleTheme({}, map);
    expect(theme.folder("other", true, false, "/p/other", "package")).toBe(name("folder-expanded"));
    expect(theme.folder("other", false, false, "/p/other", "package")).toBe(name("folder"));
    const hollow = roleTheme({ hollowFolders: true }, map);
    expect(theme.folder("other", true, true, "/p/other", "package")).toBe(name("folder-expanded"));
    expect(hollow.folder("other", true, true, "/p/other", "package")).toBe(name("folder-open"));
  });
});
