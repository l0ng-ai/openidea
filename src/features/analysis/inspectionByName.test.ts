import { afterEach, describe, expect, it } from "vitest";
import type { Diagnostic } from "@/platform/ipc";
import {
  applyProfileSeverity,
  CONFLICT_MARKERS_PRODUCER,
  noteDiagnosticCodes,
  type ProfileOverrides,
} from "@/platform/inspections";
import { inspectionChoices } from "./AnalysisDialogs";
import { filterInspectionFiles, type InspectedFileResult } from "./inspect";

function diag(server: string, code: string | null, severity: Diagnostic["severity"] = "warning"): Diagnostic {
  return {
    range: { start: { line: 0, col: 0 }, end: { line: 0, col: 1 } },
    severity,
    message: `${server}/${code ?? "no-code"}`,
    source: server,
    code,
    server,
  };
}

function file(path: string, diagnostics: Diagnostic[]): InspectedFileResult {
  return { path, relPath: path, diagnostics };
}

describe("filterInspectionFiles", () => {
  it("keeps only the target producer", () => {
    const files = [
      file("/p/a.ts", [diag("eslint", "no-unused-vars"), diag("tsc", null, "error")]),
      file("/p/b.ts", [diag("tsc", null, "error")]),
    ];
    const out = filterInspectionFiles(files, { producer: "eslint" }, {});
    expect(out).toHaveLength(1);
    expect(out[0]!.diagnostics).toHaveLength(1);
    expect(out[0]!.diagnostics[0]!.server).toBe("eslint");
  });

  it("keeps only the target code of a producer", () => {
    const files = [file("/p/a.ts", [diag("eslint", "no-unused-vars"), diag("eslint", "no-console")])];
    const out = filterInspectionFiles(files, { producer: "eslint", code: "no-console" }, {});
    expect(out).toHaveLength(1);
    expect(out[0]!.diagnostics.map((d) => d.code)).toEqual(["no-console"]);
  });

  it("drops files left with no diagnostics", () => {
    const files = [file("/p/a.ts", [diag("tsc", null, "error")])];
    expect(filterInspectionFiles(files, { producer: "eslint" }, {})).toEqual([]);
  });

  it("keeps a profile-disabled inspection at the profile's severity", () => {
    const files = [file("/p/a.ts", [diag("eslint", "no-unused-vars", "warning")])];
    const profile: ProfileOverrides = { "lsp:eslint": { enabled: false, severity: "error" } };
    const out = filterInspectionFiles(files, { producer: "eslint" }, profile);
    expect(out).toHaveLength(1);
    expect(out[0]!.diagnostics[0]!.severity).toBe("error");
  });

  it("prefers a code-level severity over the producer's", () => {
    const files = [file("/p/a.ts", [diag("eslint", "no-unused-vars", "warning")])];
    const profile: ProfileOverrides = {
      "lsp:eslint": { severity: "weakWarning" },
      "lsp:eslint:no-unused-vars": { severity: "error" },
    };
    const out = filterInspectionFiles(files, { producer: "eslint" }, profile);
    expect(out[0]!.diagnostics[0]!.severity).toBe("error");
  });
});

describe("applyProfileSeverity", () => {
  it("remaps severity without dropping disabled inspections", () => {
    const items = [diag("eslint", "no-unused-vars", "warning"), diag("eslint", "no-console", "info")];
    const out = applyProfileSeverity({ "lsp:eslint": { enabled: false, severity: "error" } }, "eslint", items);
    expect(out).toHaveLength(2);
    expect(out.map((d) => d.severity)).toEqual(["error", "error"]);
  });

  it("marks typo severities", () => {
    const out = applyProfileSeverity({ "lsp:eslint": { severity: "typo" } }, "eslint", [
      diag("eslint", "x", "warning"),
    ]);
    expect(out[0]!.severity).toBe("info");
    expect((out[0] as { typo?: boolean }).typo).toBe(true);
  });

  it("returns the input untouched when nothing changes", () => {
    const items = [diag("eslint", "x", "warning")];
    expect(applyProfileSeverity({}, "eslint", items)).toBe(items);
  });
});

describe("inspectionChoices", () => {
  afterEach(() => localStorage.clear());

  it("lists each language server and its codes, not the checks of the IDE or of plugins", () => {
    noteDiagnosticCodes("eslint", [diag("eslint", "no-unused-vars"), diag("eslint", "no-console")]);
    noteDiagnosticCodes(CONFLICT_MARKERS_PRODUCER, [diag(CONFLICT_MARKERS_PRODUCER, "conflict")]);
    noteDiagnosticCodes("plugin:todo", [diag("plugin:todo", "todo")]);
    expect(inspectionChoices().map((c) => [c.label, c.target])).toEqual([
      ["eslint", { producer: "eslint" }],
      ["no-console", { producer: "eslint", code: "no-console" }],
      ["no-unused-vars", { producer: "eslint", code: "no-unused-vars" }],
    ]);
  });
});
