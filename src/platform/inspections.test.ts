import { afterEach, describe, expect, it } from "vitest";
import type { Diagnostic } from "@/bindings";
import {
  JAVA_C_STYLE_ARRAY_DECLARATION_INSPECTION,
  activeProfileId,
  applyProfile,
  applyProfileMixed,
  applyProfileSeverity,
  areReplaced,
  copyProfileName,
  defaultLevelOf,
  effectiveProfileId,
  inspectionProfile,
  isTypoStyled,
  listProfiles,
  newProfileKey,
  overridesOf,
  producerInspectionId,
  profileDescription,
  profileLabel,
  subscribeInspectionProfile,
  validateInspections,
  validateProfileName,
} from "./inspections";
import { useProject } from "./project";

const diag = (code: string | null, severity: Diagnostic["severity"] = "warning", server?: string): Diagnostic => ({
  range: { start: { line: 0, col: 0 }, end: { line: 0, col: 1 } },
  severity,
  message: `m ${code}`,
  source: "Ruff",
  code,
  server,
});

describe("inspection profiles", () => {
  afterEach(() => useProject.setState({ project: null, settings: null }));

  it("validates leniently", () => {
    expect(
      validateInspections({
        profile: "project",
        default: { "lsp:ruff": { enabled: false, severity: "loud" }, empty: {}, x: { severity: "typo" } },
        defaultDescription: " Team rules ",
        project: 3,
        projectDescription: "Project rules",
      }),
    ).toEqual({
      profile: "project",
      default: { "lsp:ruff": { enabled: false }, x: { severity: "typo" } },
      project: {},
      defaultDescription: "Team rules",
      projectDescription: "Project rules",
      ideProfiles: {},
      projectProfiles: {},
    });
    expect(validateInspections(undefined).profile).toBe("default");
    expect(effectiveProfileId(validateInspections({ profile: "project" }), false)).toBe("default");
  });

  it("maps built-in producers to their inspections", () => {
    expect(producerInspectionId("file-references")).toBe("builtin:file-references");
    expect(producerInspectionId("thymeleaf-references")).toBe("builtin:thymeleaf-references");
    expect(producerInspectionId("ruff")).toBe("lsp:ruff");
  });

  it("drops disabled inspections and remaps severities", () => {
    const items = [diag("F401"), diag("E501", "error"), diag(null, "info")];
    expect(applyProfile({}, "ruff", items)).toBe(items);
    expect(applyProfile({ "lsp:ruff": { enabled: false } }, "ruff", items)).toEqual([]);
    const out = applyProfile(
      {
        "lsp:ruff": { severity: "error" },
        "lsp:ruff:F401": { severity: "weakWarning" },
        "lsp:ruff:E501": { enabled: false },
      },
      "ruff",
      items,
    );
    expect(out.map((d) => [d.code, d.severity])).toEqual([
      ["F401", "info"],
      [null, "error"],
    ]);
    expect(applyProfile({ "lsp:ruff": { severity: "none" } }, "ruff", [diag("x")])[0]!.severity).toBe("hint");
  });

  it("groups mixed results by reporting server", () => {
    const out = applyProfileMixed({ "lsp:ruff": { enabled: false } }, [
      diag("a", "warning", "ruff"),
      diag("b", "warning", "ty"),
    ]);
    expect(out.map((d) => d.code)).toEqual(["b"]);
  });

  it("follows the project's choice of profile and notifies on content changes", () => {
    const calls: number[] = [];
    const off = subscribeInspectionProfile(() => calls.push(1));
    const settings = {
      inspections: { profile: "project", default: { a: { enabled: false } }, project: { b: { enabled: false } } },
    };
    useProject.setState({ settings: settings as never });
    expect(activeProfileId()).toBe("default");
    expect(inspectionProfile()).toEqual({ a: { enabled: false } });
    useProject.setState({ project: { root: "/p" } as never });
    expect(activeProfileId()).toBe("project");
    expect(inspectionProfile()).toEqual({ b: { enabled: false } });
    useProject.setState({ settings: JSON.parse(JSON.stringify(settings)) });
    off();
    expect(calls.length).toBe(2);
  });

  it("gives the Typo inspection its default level and marks typo-level diagnostics", () => {
    const typo = { ...diag(null, "info"), source: "Spelling" };
    const [shown] = applyProfile({}, "spelling", [typo]);
    expect(shown!.severity).toBe("info");
    expect(isTypoStyled(shown!)).toBe(true);
    const [asError] = applyProfile({ "builtin:spelling": { severity: "error" } }, "spelling", [typo]);
    expect(asError!.severity).toBe("error");
    expect(isTypoStyled(asError!)).toBe(false);
    expect(applyProfile({ "builtin:spelling": { enabled: false } }, "spelling", [typo])).toEqual([]);
    // Any inspection can be shown at the Typo level.
    expect(isTypoStyled(applyProfile({ "lsp:ruff": { severity: "typo" } }, "ruff", [diag("x")])[0]!)).toBe(true);
  });

  it("leaves java-analyzer's C-style arrays to the built-in inspection while that is on", () => {
    const off = { [JAVA_C_STYLE_ARRAY_DECLARATION_INSPECTION]: { enabled: false } };
    const array = diag("c-style-array", "hint", "java-analyzer");
    const other = diag("redundant-cast", "hint", "java-analyzer");
    expect(applyProfile({}, "java-analyzer", [array, other])).toEqual([other]);
    expect(applyProfile(off, "java-analyzer", [array, other])).toEqual([array, other]);
    // The profile can turn the server's off as well.
    const none = { ...off, "lsp:java-analyzer:c-style-array": { enabled: false } };
    expect(applyProfile(none, "java-analyzer", [array, other])).toEqual([other]);
    // Inspect Code has only the server's report.
    expect(applyProfileMixed({}, [array, other])).toEqual([array, other]);
    // Another server's code of that name is its own.
    const foreign = diag("c-style-array", "hint", "jdtls");
    expect(applyProfile({}, "jdtls", [foreign])).toEqual([foreign]);

    expect(areReplaced({}, [array])).toBe(true);
    expect(areReplaced(off, [array])).toBe(false);
    expect(areReplaced({}, [array, other])).toBe(false);
    expect(areReplaced({}, [foreign])).toBe(false);
    expect(areReplaced({}, [])).toBe(false);
  });

  it("shows marksman's unresolved-link code (2) as a warning unless a profile changes it", () => {
    const link = (severity: Diagnostic["severity"] = "error"): Diagnostic => diag("2", severity, "marksman");
    const other = diag("1", "error", "marksman");
    expect(defaultLevelOf("lsp:marksman:2")).toBe("warning");
    expect(applyProfile({}, "marksman", [link()])[0]!.severity).toBe("warning");
    expect(applyProfile({}, "marksman", [other])[0]!.severity).toBe("error");
    expect(applyProfileSeverity({}, "marksman", [link()])[0]!.severity).toBe("warning");
    expect(applyProfile({ "lsp:marksman:2": { severity: "error" } }, "marksman", [link()])[0]!.severity).toBe("error");
    expect(applyProfileSeverity({ "lsp:marksman:2": { severity: "error" } }, "marksman", [link()])[0]!.severity).toBe(
      "error",
    );
    // A profile's server-level severity still overrides the code's default.
    expect(applyProfile({ "lsp:marksman": { severity: "error" } }, "marksman", [link()])[0]!.severity).toBe("error");
    // Settings from the global Default profile reach the diagnostics too.
    useProject.setState({
      settings: { inspections: { default: { "lsp:marksman:2": { severity: "error" } } } } as never,
    });
    expect(applyProfileMixed(inspectionProfile(), [link()])[0]!.severity).toBe("error");
  });

  it("shows PHPStan results as warnings, each identifier turned off or re-graded on its own", () => {
    const phpstan = (code: string | null): Diagnostic => ({ ...diag(code, "warning", "phpstan"), source: "PHPStan" });
    const items = [phpstan("constant.notFound"), phpstan("return.type"), phpstan(null)];
    expect(producerInspectionId("phpstan")).toBe("builtin:phpstan");
    expect(applyProfile({}, "phpstan", items).map((d) => d.severity)).toEqual(["warning", "warning", "warning"]);
    const out = applyProfile(
      {
        "builtin:phpstan:constant.notFound": { enabled: false },
        "builtin:phpstan:return.type": { severity: "error" },
      },
      "phpstan",
      items,
    );
    expect(out.map((d) => [d.code, d.severity])).toEqual([
      ["return.type", "error"],
      [null, "warning"],
    ]);
    expect(applyProfile({ "builtin:phpstan": { enabled: false } }, "phpstan", items)).toEqual([]);
  });

  it("lists, labels and resolves copied profiles", () => {
    const s = validateInspections({
      profile: "ide:strict",
      default: { a: { enabled: false } },
      ideProfiles: {
        strict: { name: "Strict", description: " Team rules ", overrides: { b: { severity: "error" } } },
        bad: 3,
      },
      projectProfiles: { team: { name: "Team", overrides: {} } },
    });
    expect(s.ideProfiles.bad).toEqual({ name: "bad", overrides: {} });
    expect(s.ideProfiles.strict!.description).toBe("Team rules");
    expect(listProfiles(s, true).map((p) => [p.id, p.label, p.level])).toEqual([
      ["project", "Project Default", "project"],
      ["project:team", "Team", "project"],
      ["default", "Default", "ide"],
      ["ide:bad", "bad", "ide"],
      ["ide:strict", "Strict", "ide"],
    ]);
    expect(listProfiles(s, false).map((p) => p.id)).toEqual(["default", "ide:bad", "ide:strict"]);
    expect(effectiveProfileId(s, false)).toBe("ide:strict");
    expect(effectiveProfileId({ ...s, profile: "project:team" }, false)).toBe("default");
    expect(effectiveProfileId({ ...s, profile: "ide:gone" }, true)).toBe("default");
    expect(overridesOf(s, "ide:strict")).toEqual({ b: { severity: "error" } });
    expect(profileLabel(s, "project")).toBe("Project Default");
    expect(profileDescription(s, "ide:strict")).toBe("Team rules");
    expect(profileDescription(s, "project:team")).toBe("");
    expect(profileDescription(s, "default")).toBe("");
    expect(validateProfileName("Strict", "ide", s)).toMatch(/already exists/);
    expect(validateProfileName("Strict", "project", s)).toBeNull();
    expect(validateProfileName("Strict", "ide", s, "ide:strict")).toBeNull();
    expect(validateProfileName("  ", "ide", s)).toMatch(/empty/);
    expect(copyProfileName("Strict", "ide", s)).toBe("Strict copy");
    expect(newProfileKey("Strict copy!", s.ideProfiles)).toBe("strict-copy");
    expect(newProfileKey("Strict", s.ideProfiles)).toBe("strict-2");
  });
});
