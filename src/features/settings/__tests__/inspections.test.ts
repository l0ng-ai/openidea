import { describe, expect, it } from "vitest";
import {
  buildInspectionTree,
  canResetToEmpty,
  checkState,
  copyProfile,
  defaultSeverityOf,
  deleteProfile,
  emptyProfileOverrides,
  exportInspectionProfile,
  filterInspectionTree,
  importProfile,
  inspectionIds,
  InspectionProfileParseError,
  isEmptyProfile,
  parseInspectionProfile,
  pathToInspection,
  reconcileGroupFilter,
  renameProfile,
  setEnabled,
  setLevel,
  setOption,
  setProfileDescription,
  withProfileOverrides,
  type InspectionNode,
} from "../pages/editor/inspectionsModel";
import { splitPageTarget } from "../model/staging";
import { JAVA_SERIAL_VERSION_INSPECTION, profileDescription, validateInspections } from "@/platform/inspections";
import { NATURAL_LANGUAGES_PAGE, SPELLING_PAGE } from "../pages/editor/spelling";
import { INSPECTIONS_PAGE } from "../pages/editor/inspections";
import { EDITOR_PAGES } from "../pages/editor";

const languages = [
  { name: "Python", servers: ["basedpyright", "ruff"] },
  { name: "Markdown", servers: [] },
  { name: "TypeScript", servers: ["typescript-language-server"] },
  { name: "JavaScript", servers: ["typescript-language-server"] },
];
const seen = [
  { producer: "ruff", code: "F401", source: "Ruff", sample: "`os` imported but unused" },
  { producer: "custom-ls", code: "X1", source: "custom", sample: "" },
];

const find = (nodes: readonly InspectionNode[], key: string): InspectionNode | undefined => {
  for (const n of nodes) {
    if (n.key === key) return n;
    const hit = find(n.children, key);
    if (hit) return hit;
  }
  return undefined;
};

describe("plugin inspections", () => {
  it("list each plugin by name under Plugins, from seen codes and stored overrides", () => {
    const tree = buildInspectionTree(
      [],
      [{ producer: "plugin:acme.license", code: "missing-header", source: "", sample: "No licence header" }],
      [{ "lsp:plugin:acme.license:old-code": { enabled: false }, "lsp:plugin:acme.other": { severity: "warning" } }],
      new Map([["plugin:acme.license", "License Header"]]),
    );
    const plugins = find(tree, "group:Plugins")!;
    expect(plugins.children.map((n) => [n.id, n.name])).toEqual([
      ["lsp:plugin:acme.license", "License Header"],
      ["lsp:plugin:acme.other", "acme.other"],
    ]);
    expect(plugins.children[0]!.children.map((n) => n.id)).toEqual([
      "lsp:plugin:acme.license:missing-header",
      "lsp:plugin:acme.license:old-code",
    ]);
    expect(plugins.children[0]!.description).toContain("License Header plugin");
    expect(find(tree, "group:Other")).toBeUndefined();
  });
});

describe("PHPStan inspections", () => {
  it("list each identifier below PHPStan, from seen codes and stored overrides", () => {
    const tree = buildInspectionTree(
      [{ name: "PHP", servers: ["intelephense"] }],
      [
        {
          producer: "phpstan",
          code: "return.type",
          source: "PHPStan",
          sample: "Should return int but returns string.",
        },
        { producer: "build", code: "E0308", source: "rustc", sample: "" },
      ],
      [{ "builtin:phpstan:constant.notFound": { enabled: false }, "builtin:build:E1": { enabled: false } }],
    );
    const php = find(tree, "group:PHP")!;
    expect(php.children.map((n) => n.id)).toEqual([
      "lsp:intelephense",
      "builtin:phpstan",
      "builtin:php-unnecessary-stop-statement",
      "builtin:php-traditional-array-literal",
      "builtin:php-unnecessary-double-quotes",
      "builtin:php-isset-nested-access",
      "builtin:php-void-return-value",
      "builtin:php-array-push-single-element",
      "builtin:php-str-functions",
      "builtin:php-dirname-file",
      "builtin:php-isset-coalesce",
      "builtin:php-is-null",
      "builtin:php-get-class",
      "builtin:php-type-cast",
      "builtin:php-combined-assignment",
      "builtin:php-alias-function",
      "builtin:php-short-ternary",
      "builtin:php-redundant-cast",
      "builtin:php-static-closure",
      "builtin:php-nullsafe",
      "builtin:php-first-class-callable",
      "builtin:php-implode-order",
      "builtin:php-unnecessary-else-branch",
      "builtin:php-switch-match",
    ]);
    const phpstan = find(tree, "PHP/builtin:phpstan")!;
    expect(phpstan.children.map((n) => [n.id, n.name])).toEqual([
      ["builtin:phpstan:constant.notFound", "constant.notFound"],
      ["builtin:phpstan:return.type", "return.type"],
    ]);
    expect(phpstan.children[1]!.description).toBe(
      "PHPStan problems with code return.type.\n\nExample: Should return int but returns string.",
    );
    expect(pathToInspection(tree, "builtin:phpstan:return.type")).toEqual([
      "group:PHP",
      "PHP/builtin:phpstan",
      "PHP/builtin:phpstan:return.type",
    ]);
    // Other built-in checks stay single inspections.
    expect(find(tree, "General/builtin:build")!.children).toEqual([]);
    expect(checkState({ "builtin:phpstan:constant.notFound": { enabled: false } }, phpstan)).toBe("mixed");
  });
});

describe("inspections tree", () => {
  const tree = buildInspectionTree(languages, seen, [{ "lsp:ruff:E501": { severity: "typo" } }]);

  it("groups servers by language with seen and configured codes, built-ins by category", () => {
    expect(tree.map((g) => g.name)).toEqual([
      "C/C++",
      "C#",
      "CSS",
      "Dependencies",
      "Django",
      "EditorConfig",
      "General",
      "Gherkin",
      "GitHub Actions",
      "Gradle",
      "HTML",
      "HTTP Client",
      "Java",
      "JavaScript",
      "JavaScript and TypeScript",
      "Markdown",
      "Maven",
      "Other",
      "PHP",
      "Proofreading",
      "Properties files",
      "Python",
      "RegExp",
      "SQL",
      "Thymeleaf",
      "TypeScript",
      "Version control",
      "XML",
      "YAML",
    ]);
    const python = find(tree, "group:Python")!;
    expect(python.children.map((n) => n.id)).toEqual([
      "lsp:basedpyright",
      "lsp:ruff",
      // The Python built-ins the IDE decides itself (no server checks class rules or installs).
      "builtin:python-requirements",
      "builtin:python-circular-bases",
      "builtin:python-override",
      "builtin:python-abstract-method",
      "builtin:python-redundant-override",
      "builtin:python-method-may-be-static",
      "builtin:python-simplify-boolean-check",
      "builtin:python-assignment-to-loop-or-with-parameter",
      "builtin:python-single-quoted-docstring",
      "builtin:python-shadowing-names",
      "builtin:python-unnecessary-backslash",
      "builtin:python-method-first-arg-assignment",
      "builtin:python-chained-comparisons",
      "builtin:python-redundant-parentheses",
      "builtin:python-comparison-with-none",
      "builtin:python-list-creation",
      "builtin:python-incorrect-docstring",
      "builtin:python-missing-docstring",
      "builtin:python-nested-decorators",
      "builtin:python-dict-creation",
      "builtin:python-shadowing-builtins",
      "builtin:python-augment-assignment",
      "builtin:python-decorator-outside-class",
      "builtin:python-default-argument",
      "builtin:python-division-by-zero",
      "builtin:python-set-function-to-literal",
      "builtin:python-broad-exception",
      "builtin:python-property-definition",
      "builtin:python-duplicate-dict-keys",
      "builtin:python-trailing-semicolon",
    ]);
    expect(find(tree, "group:Django")!.children.map((n) => n.id)).toEqual([
      "builtin:django-missing-template",
      "builtin:django-unresolved-url",
      "builtin:django-unresolved-partial",
      "builtin:django-unloaded-tag",
      "builtin:django-unloaded-filter",
      "builtin:jinja-missing-template",
      "builtin:django-url-arguments",
      "builtin:django-close-tag",
      "builtin:django-broken-line-comment",
      "builtin:django-duplicated-block-names",
      "builtin:django-end-block-names",
      "builtin:django-unresolved-static-reference",
      "builtin:django-extends-tag-position",
      "builtin:django-comparison-whitespace",
    ]);
    expect(python.children[1]!.children.map((n) => n.id)).toEqual(["lsp:ruff:E501", "lsp:ruff:F401"]);
    expect(find(tree, "Python/lsp:ruff:F401")!.description).toContain("imported but unused");
    expect(find(tree, "group:Other")!.children.map((n) => n.id)).toEqual(["lsp:custom-ls"]);
    expect(find(tree, "group:JavaScript and TypeScript")!.children.map((n) => n.id)).toEqual([
      "builtin:js-shorthand-object-property",
      "builtin:js-operator-assignment",
      "builtin:js-arrow-function-braces",
      "builtin:js-string-concatenation-template",
    ]);
    expect(find(tree, "group:RegExp")!.children.map((n) => n.id)).toEqual([
      "builtin:regexp-duplicate-alternation-branch",
      "builtin:regexp-empty-alternation-branch",
      "builtin:regexp-repeated-space",
      "builtin:regexp-duplicate-character-in-class",
      "builtin:regexp-suspicious-back-reference",
      "builtin:regexp-octal-escape",
      "builtin:regexp-single-char-alternation",
      "builtin:regexp-unnecessary-non-capturing-group",
      "builtin:regexp-redundant-escape",
      "builtin:regexp-simplifiable",
      "builtin:regexp-unexpected-anchor",
    ]);
    expect(find(tree, "group:HTML")!.children.map((n) => n.id)).toEqual([
      "builtin:html-required-alt-attribute",
      "builtin:html-extra-closing-tag",
      "builtin:html-required-title-element",
      "builtin:html-empty-self-closing-tag",
      "builtin:html-duplicate-id",
      "builtin:html-deprecated-tag",
      "builtin:html-missing-closing-tag",
    ]);
    expect(find(tree, "group:General")!.children.map((n) => n.id)).toContain("builtin:file-references");
    expect(find(tree, "group:YAML")!.children.map((n) => n.id)).toEqual([
      "builtin:yaml-recursive-alias",
      "builtin:yaml-incompatible-types",
    ]);
    expect(find(tree, "group:Java")!.children.map((n) => n.id)).toEqual([
      JAVA_SERIAL_VERSION_INSPECTION,
      "builtin:java-unnecessary-label-on-break-statement",
      "builtin:java-for-loop-replaceable-by-while",
      "builtin:java-long-literal-lowercase-l",
      "builtin:java-unnecessary-block-statement",
      "builtin:java-multiple-variables-in-declaration",
      "builtin:java-default-not-last-case-in-switch",
      "builtin:java-missorted-modifiers",
      "builtin:java-text-label-in-switch-statement",
      "builtin:java-c-style-array-declaration",
      "builtin:java-unnecessary-semicolon",
    ]);
    // A server of several languages appears under each, as the same inspection.
    expect(find(tree, "JavaScript/lsp:typescript-language-server")!.description).toContain("TypeScript, JavaScript");
  });

  it("filters by name, code and group, keeping ancestors", () => {
    const out = filterInspectionTree(tree, "f401");
    expect(out.map((g) => g.name)).toEqual(["Python"]);
    expect(inspectionIds(out[0]!)).toEqual(["lsp:ruff", "lsp:ruff:F401"]);
    expect(filterInspectionTree(tree, "python ruff")[0]!.children.map((n) => n.id)).toEqual(["lsp:ruff"]);
    expect(filterInspectionTree(tree, "")).toHaveLength(tree.length);
  });

  it("derives tri-state checkboxes and toggles whole subtrees", () => {
    const python = find(tree, "group:Python")!;
    const ruff = find(tree, "Python/lsp:ruff")!;
    const f401 = find(tree, "Python/lsp:ruff:F401")!;
    const e501 = find(tree, "Python/lsp:ruff:E501")!;
    let o = setEnabled({}, f401, false, tree);
    expect(o).toEqual({ "lsp:ruff:F401": { enabled: false } });
    expect(checkState(o, ruff)).toBe("mixed");
    expect(checkState(o, python)).toBe("mixed");
    o = setEnabled(o, ruff, false, tree);
    expect(checkState(o, ruff)).toBe("off");
    expect(checkState(o, f401)).toBe("off");
    expect(checkState(o, e501)).toBe("off");
    // A child without its own override is still off while its parent producer is disabled.
    expect(checkState({ "lsp:ruff": { enabled: false } }, f401)).toBe("off");
    // Re-enabling one child code under a disabled server re-enables the server while keeping siblings off.
    o = setEnabled({ "lsp:ruff": { enabled: false } }, f401, true, tree);
    expect(o).toEqual({ "lsp:ruff:E501": { enabled: false } });
    expect(checkState(o, ruff)).toBe("mixed");
    expect(checkState(o, f401)).toBe("on");
    expect(checkState(o, e501)).toBe("off");
    o = setEnabled(o, python, true, tree);
    // The Python group has inspections that are off by default, so turning it on records them.
    expect(o).toEqual({
      "builtin:python-augment-assignment": { enabled: true },
      "builtin:python-missing-docstring": { enabled: true },
    });
    expect(checkState(o, python)).toBe("on");
  });

  it("drops a built-in inspection's severity override when set back to its default level", () => {
    let o = setLevel({}, "builtin:spelling", "warning");
    expect(o).toEqual({ "builtin:spelling": { severity: "warning" } });
    o = setLevel(o, "builtin:spelling", "typo");
    expect(o).toEqual({});
  });

  it("defaults marksman's unresolved-link code to Warning and keeps an Error override", () => {
    expect(defaultSeverityOf("lsp:marksman:2")).toBe("warning");
    let o = setLevel({}, "lsp:marksman:2", "error");
    expect(o).toEqual({ "lsp:marksman:2": { severity: "error" } });
    o = setLevel(o, "lsp:marksman:2", "warning");
    expect(o).toEqual({});
  });

  it("keeps an inspection that is off by default off until turned on", () => {
    const serial = find(tree, `Java/${JAVA_SERIAL_VERSION_INSPECTION}`)!;
    expect(checkState({}, serial)).toBe("off");
    let o = setEnabled({}, serial, true);
    expect(o).toEqual({ [JAVA_SERIAL_VERSION_INSPECTION]: { enabled: true } });
    expect(checkState(o, serial)).toBe("on");
    o = setEnabled(o, serial, false);
    expect(o).toEqual({});
    // Turning a whole group on or off only records what differs from each default.
    const java = find(tree, "group:Java")!;
    expect(setEnabled({}, java, true)).toEqual({ [JAVA_SERIAL_VERSION_INSPECTION]: { enabled: true } });
  });

  it("keeps severity and enabled overrides independent", () => {
    let o = setLevel({}, "lsp:ruff", "error");
    o = setEnabled(o, find(tree, "Python/lsp:ruff")!, false);
    expect(o["lsp:ruff"]).toEqual({ severity: "error", enabled: false });
    o = setLevel(o, "lsp:ruff", undefined);
    expect(o["lsp:ruff"]).toEqual({ enabled: false });
  });

  it("registers as Editor › Inspections", () => {
    expect(EDITOR_PAGES).toContain(INSPECTIONS_PAGE);
    expect(INSPECTIONS_PAGE.keywords).toContain("Weak Warning");
  });
});

describe("inspection profile management", () => {
  const base = validateInspections({ default: { a: { enabled: false } }, project: { b: { severity: "error" } } });

  it("copies at either level and selects the copy", () => {
    const s1 = copyProfile(base, "default", "Strict", "ide");
    expect(s1.profile).toBe("ide:strict");
    expect(s1.ideProfiles.strict).toEqual({ name: "Strict", overrides: { a: { enabled: false } } });
    expect(s1.default).toBe(base.default);
    const s2 = copyProfile(s1, "project", "Team", "project");
    expect(s2.profile).toBe("project:team");
    expect(s2.projectProfiles.team!.overrides).toEqual({ b: { severity: "error" } });
    // Copies are independent of their source.
    const s3 = withProfileOverrides(s2, "project:team", {});
    expect(s3.projectProfiles.team!.overrides).toEqual({});
    expect(s3.project).toEqual({ b: { severity: "error" } });
  });

  it("renames and deletes copies only", () => {
    const s1 = copyProfile(base, "default", "Strict", "ide");
    expect(renameProfile(s1, "ide:strict", " Lenient ").ideProfiles.strict!.name).toBe("Lenient");
    expect(renameProfile(s1, "default", "X")).toBe(s1);
    const s2 = deleteProfile(s1, "ide:strict");
    expect(s2.ideProfiles).toEqual({});
    expect(s2.profile).toBe("default");
    expect(deleteProfile(s1, "project")).toBe(s1);
    const s3 = deleteProfile(copyProfile(s1, "default", "Team", "project"), "project:team");
    expect(s3.profile).toBe("project");
  });

  it("registers Natural Languages › Spelling under Editor", () => {
    expect(EDITOR_PAGES).toContain(SPELLING_PAGE);
    expect(SPELLING_PAGE.id.startsWith(`${NATURAL_LANGUAGES_PAGE.id}.`)).toBe(true);
    expect(SPELLING_PAGE.keywords).toContain("accepted words");
  });
});

describe("inspection options and focus (issue #42)", () => {
  it("stores Typo options apart from defaults and keeps them through validation", () => {
    const off = setOption({}, "builtin:spelling", "processCode", false);
    expect(off).toEqual({ "builtin:spelling": { options: { processCode: false } } });
    expect(validateInspections({ default: off }).default).toEqual(off);
    expect(setOption(off, "builtin:spelling", "processCode", true)).toEqual({});
  });

  it("opens Settings on an inspection: page#id, ancestors to expand", () => {
    expect(splitPageTarget("editor.inspections#lsp:ruff:F401")).toEqual({
      pageId: "editor.inspections",
      focus: "lsp:ruff:F401",
    });
    expect(splitPageTarget("editor.general")).toEqual({ pageId: "editor.general", focus: null });
    const tree = buildInspectionTree([], []);
    const path = pathToInspection(tree, "builtin:spelling");
    expect(path).toEqual(["group:Proofreading", "Proofreading/builtin:spelling"]);
    expect(pathToInspection(tree, "nope")).toBeNull();
  });
});

describe("inspection profile descriptions", () => {
  const base = validateInspections({ default: { a: { enabled: false } } });

  it("edits, copies and validates descriptions of every profile", () => {
    let s = setProfileDescription(base, "default", "Team rules");
    expect(profileDescription(s, "default")).toBe("Team rules");
    s = setProfileDescription(s, "project", "Project rules");
    expect(profileDescription(s, "project")).toBe("Project rules");
    s = copyProfile(s, "default", "Strict", "ide");
    expect(s.ideProfiles.strict).toEqual({
      name: "Strict",
      description: "Team rules",
      overrides: { a: { enabled: false } },
    });
    expect(withProfileOverrides(s, "ide:strict", {}).ideProfiles.strict!.description).toBe("Team rules");
    expect(profileDescription(s, "ide:missing")).toBe("");
    expect(setProfileDescription(base, "default", "")).toBe(base);
    expect(setProfileDescription(base, "ide:missing", "x")).toBe(base);
    const validated = validateInspections({
      defaultDescription: " Team rules ",
      projectDescription: " Project rules ",
      ideProfiles: { strict: { name: "Strict", description: " No errors ", overrides: {} } },
    });
    expect(validated.defaultDescription).toBe("Team rules");
    expect(validated.projectDescription).toBe("Project rules");
    expect(validated.ideProfiles.strict!.description).toBe("No errors");
  });

  it("resets a profile to empty, clearing severities and options", () => {
    const tree = buildInspectionTree(languages, seen);
    const empty = emptyProfileOverrides(tree, {}, languages);
    expect(empty).not.toEqual({});
    expect(empty["lsp:ruff"]).toEqual({ enabled: false });
    expect(empty["lsp:ruff:F401"]).toEqual({ enabled: false });
    expect(empty["lsp:basedpyright"]).toEqual({ enabled: false });
    expect(empty["lsp:typescript-language-server"]).toEqual({ enabled: false });
    expect(empty["builtin:spelling"]).toEqual({ enabled: false });
    expect(empty[JAVA_SERIAL_VERSION_INSPECTION]).toBeUndefined();
    // The loaded language-server list alone is enough to know its producers.
    expect(emptyProfileOverrides([], {}, languages)).toMatchObject({
      "lsp:basedpyright": { enabled: false },
      "lsp:ruff": { enabled: false },
      "lsp:typescript-language-server": { enabled: false },
      "builtin:spelling": { enabled: false },
    });
    // Overrides for producers absent from the tree are kept off too.
    expect(emptyProfileOverrides(tree, { "lsp:ghost": { severity: "error" } }, languages)["lsp:ghost"]).toEqual({
      enabled: false,
    });
    expect(isEmptyProfile(empty, tree, languages)).toBe(true);
    expect(isEmptyProfile({}, tree, languages)).toBe(false);
    expect(isEmptyProfile({ "lsp:ruff": { enabled: false } }, tree, languages)).toBe(false);
    expect(isEmptyProfile({ ...empty, "lsp:ruff": { enabled: false, severity: "error" } }, tree, languages)).toBe(
      false,
    );
    expect(
      isEmptyProfile(
        { ...empty, "builtin:spelling": { enabled: false, options: { processCode: false } } },
        tree,
        languages,
      ),
    ).toBe(false);
    expect(isEmptyProfile({ ...empty, [JAVA_SERIAL_VERSION_INSPECTION]: { severity: "error" } }, tree, languages)).toBe(
      false,
    );
    expect(isEmptyProfile({ ...empty, [JAVA_SERIAL_VERSION_INSPECTION]: { enabled: false } }, tree, languages)).toBe(
      false,
    );
    expect(isEmptyProfile({ ...empty, "lsp:unknown": { enabled: false } }, tree, languages)).toBe(true);
    expect(isEmptyProfile({ ...empty, "lsp:unknown": { severity: "error" } }, tree, languages)).toBe(false);
    expect(canResetToEmpty(false, {}, tree, languages)).toBe(false);
    expect(canResetToEmpty(true, {}, tree, languages)).toBe(true);
    expect(canResetToEmpty(true, empty, tree, languages)).toBe(false);
    expect(canResetToEmpty(true, { ...empty, "lsp:unknown": { severity: "error" } }, tree, languages)).toBe(true);
    const s = validateInspections({
      ideProfiles: {
        strict: {
          name: "Strict",
          overrides: {
            "lsp:ruff": { severity: "error" },
            "builtin:spelling": { enabled: false, options: { processCode: false } },
          },
        },
      },
    });
    const cleared = withProfileOverrides(s, "ide:strict", empty);
    expect(cleared.ideProfiles.strict!.overrides["lsp:ruff"]).toEqual({ enabled: false });
    expect(cleared.ideProfiles.strict!.overrides["builtin:spelling"]).toEqual({ enabled: false });
  });
});

describe("inspection tree filters", () => {
  const overrides = {
    "lsp:ruff": { severity: "error" as const },
    "lsp:ruff:E501": { severity: "typo" as const },
  };
  const tree = buildInspectionTree(languages, seen, [overrides]);

  it("filters by group and keeps matching ancestors under a query", () => {
    expect(filterInspectionTree(tree, "", { group: "Python" }).map((g) => g.name)).toEqual(["Python"]);
    expect(filterInspectionTree(tree, "", { group: "Rust" })).toEqual([]);
    expect(filterInspectionTree(tree, "f401", { group: "Python" }).map((g) => g.name)).toEqual(["Python"]);
    expect(filterInspectionTree(tree, "f401", { group: "JavaScript" })).toEqual([]);
    const python = filterInspectionTree(tree, "", { group: "Python" });
    expect(python[0]!.children[1]!.children.map((n) => n.id)).toEqual(["lsp:ruff:E501", "lsp:ruff:F401"]);
    expect(filterInspectionTree(tree, "", { group: "General" }).map((g) => g.name)).toEqual(["General"]);
  });

  it("clears a group filter when its group disappears from the tree", () => {
    expect(reconcileGroupFilter(tree, "Python")).toBe("Python");
    expect(reconcileGroupFilter(tree, "Other")).toBe("Other");
    expect(reconcileGroupFilter(tree, "Rust")).toBe("");
    expect(reconcileGroupFilter(tree, "")).toBe("");
    const withoutOther = buildInspectionTree(
      languages,
      seen.filter((c) => c.producer !== "custom-ls"),
    );
    expect(reconcileGroupFilter(withoutOther, "Other")).toBe("");
  });

  it("filters by effective severity, inheriting a server's or producer's level", () => {
    const errors = filterInspectionTree(tree, "", { overrides, severity: "error" });
    expect(find(errors, "Python/lsp:ruff")!.children.map((n) => n.id)).toEqual(["lsp:ruff:F401"]);
    expect(find(errors, "Python/lsp:ruff:E501")).toBeUndefined();
    expect(find(errors, "General/builtin:syntax")).toBeDefined();
    expect(find(errors, "Proofreading/builtin:spelling")).toBeUndefined();
    const typos = filterInspectionTree(tree, "", { overrides, severity: "typo" });
    expect(find(typos, "Python/lsp:ruff")!.children.map((n) => n.id)).toEqual(["lsp:ruff:E501"]);
    expect(find(typos, "Proofreading/builtin:spelling")).toBeDefined();
    const reported = filterInspectionTree(tree, "", { overrides, severity: "reported" });
    expect(find(reported, "Python/lsp:ruff")).toBeUndefined();
    expect(find(reported, "Other/lsp:custom-ls")!.children.map((n) => n.id)).toEqual(["lsp:custom-ls:X1"]);
    expect(find(reported, "General/builtin:build")).toBeDefined();
    expect(find(reported, "General/builtin:syntax")).toBeUndefined();
  });
});

describe("inspection profile JSON export and import", () => {
  const valid = { format: "openidea.inspection-profile", version: 1, name: "Strict", overrides: {} };
  const profileOverrides = {
    "lsp:ruff": { severity: "error" as const },
    "builtin:spelling": { enabled: false, options: { processCode: false } },
  };
  const base = validateInspections({
    defaultDescription: "Team rules",
    ideProfiles: { strict: { name: "Strict", description: "No errors", overrides: profileOverrides } },
  });

  it("exports the selected profile and parses it back", () => {
    const json = exportInspectionProfile(base, "ide:strict");
    expect(JSON.parse(json)).toEqual({
      format: "openidea.inspection-profile",
      version: 1,
      name: "Strict",
      description: "No errors",
      overrides: profileOverrides,
    });
    expect(parseInspectionProfile(json)).toEqual({
      name: "Strict",
      description: "No errors",
      overrides: profileOverrides,
    });
    expect(JSON.parse(exportInspectionProfile(base, "default"))).toEqual({
      format: "openidea.inspection-profile",
      version: 1,
      name: "Default",
      description: "Team rules",
      overrides: {},
    });
    expect(
      parseInspectionProfile(
        JSON.stringify({
          ...valid,
          name: " Strict ",
          description: " Rules ",
          overrides: { "lsp:ruff": { enabled: false, severity: "loud" }, empty: {} },
        }),
      ),
    ).toEqual({ name: "Strict", description: "Rules", overrides: { "lsp:ruff": { enabled: false } } });
  });

  const invalidFiles: [string, RegExp][] = [
    ["not json", /valid JSON/],
    ["[]", /not an OpenIDEA/],
    [JSON.stringify({ ...valid, format: "other" }), /not an OpenIDEA/],
    [JSON.stringify({ ...valid, version: 2 }), /Unsupported inspection profile version 2/],
    [JSON.stringify({ ...valid, name: "  " }), /no name/],
    [JSON.stringify({ ...valid, overrides: [] }), /no inspection overrides/],
  ];
  it.each(invalidFiles)("rejects an invalid profile file: %s", (text, message) => {
    expect(() => parseInspectionProfile(text)).toThrow(InspectionProfileParseError);
    expect(() => parseInspectionProfile(text)).toThrow(message);
  });

  it("imports a profile at the chosen level, replacing or copying on a name clash", () => {
    const incoming = {
      name: "Strict",
      description: " New rules ",
      overrides: { "lsp:ruff": { enabled: false } },
    };
    const replaced = importProfile(base, incoming, "ide", true);
    expect(replaced.profile).toBe("ide:strict");
    expect(replaced.ideProfiles.strict).toEqual({
      name: "Strict",
      description: "New rules",
      overrides: { "lsp:ruff": { enabled: false } },
    });
    const kept = importProfile(base, incoming, "ide", false);
    expect(kept.profile).toBe("ide:strict-copy");
    expect(kept.ideProfiles["strict-copy"]).toEqual({
      name: "Strict copy",
      description: "New rules",
      overrides: { "lsp:ruff": { enabled: false } },
    });
    expect(kept.ideProfiles.strict).toEqual(base.ideProfiles.strict);
    const project = importProfile(base, { name: "Team", overrides: {} }, "project");
    expect(project.profile).toBe("project:team");
    expect(project.projectProfiles.team).toEqual({ name: "Team", overrides: {} });
    const defaultClash = importProfile(base, { name: "Default", overrides: {} }, "ide", true);
    expect(defaultClash.profile).toBe("ide:default-copy");
    expect(defaultClash.ideProfiles["default-copy"]?.name).toBe("Default copy");
  });
});
