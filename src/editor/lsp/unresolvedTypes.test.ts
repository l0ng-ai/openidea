import { describe, expect, it } from "vitest";
import { Text } from "@codemirror/state";
import type { Diagnostic } from "@/bindings";
import { toLintDiagnostics } from "./diagnostics";
import { javaUnresolvedTypeClass } from "./unresolvedTypes";

const d = (message: string, over: Partial<Diagnostic> = {}): Diagnostic => ({
  range: { start: { line: 0, col: 0 }, end: { line: 0, col: 4 } },
  severity: "error",
  message,
  source: "jdtls",
  code: null,
  ...over,
});

describe("java unresolved type references", () => {
  it("classes a type a server reports as unresolved, with or without its trailing period", () => {
    expect(javaUnresolvedTypeClass(d("List cannot be resolved to a type"))).toBe("cm-lsp-unresolved-type");
    expect(javaUnresolvedTypeClass(d("ActionDTO cannot be resolved to a type."))).toBe("cm-lsp-unresolved-type");
    // A profile may move the inspection's level; the wording, not the severity, decides.
    expect(javaUnresolvedTypeClass(d("List cannot be resolved to a type", { severity: "warning" }))).toBe(
      "cm-lsp-unresolved-type",
    );
    // jdtls stamps its own source on the diagnostic ("Java", as importsOnPaste's fixture records).
    expect(javaUnresolvedTypeClass(d("List cannot be resolved to a type", { source: "Java" }))).toBe(
      "cm-lsp-unresolved-type",
    );
  });

  it("classes the known problem id whatever the wording or source is", () => {
    // IProblem.UnresolvedType: a JDT LS with a non-English user.language still carries the id.
    expect(
      javaUnresolvedTypeClass(d("List kann nicht zu einem Typ aufgelöst werden", { code: "16777218", source: "Java" })),
    ).toBe("cm-lsp-unresolved-type");
    expect(javaUnresolvedTypeClass(d("List cannot be resolved to a type", { code: "16777218", source: null }))).toBe(
      "cm-lsp-unresolved-type",
    );
  });

  it("classes nothing for another server's same wording, and a translated problem without its id", () => {
    // Another producer of Java diagnostics with the same English wording greys nothing.
    expect(javaUnresolvedTypeClass(d("List cannot be resolved to a type", { source: "java-analyzer" }))).toBeNull();
    // A reworded or translated problem without the id fails safe: no wording match, no grey.
    expect(javaUnresolvedTypeClass(d("List kann nicht zu einem Typ aufgelöst werden", { source: "Java" }))).toBeNull();
    expect(javaUnresolvedTypeClass(d("List kann nicht zu einem Typ aufgelöst werden", { source: null }))).toBeNull();
  });

  it("classes nothing but unresolved types: names, imports, methods and clean code stay", () => {
    // A variable that cannot be resolved is not a type reference.
    expect(javaUnresolvedTypeClass(d("x cannot be resolved to a variable"))).toBeNull();
    // The import statement itself (and a package it names) is not the type reference.
    expect(javaUnresolvedTypeClass(d("The import java.util.Listx cannot be resolved"))).toBeNull();
    // A missing method and a duplicate name have their own inspections.
    expect(javaUnresolvedTypeClass(d("The method add() is undefined for the type Example"))).toBeNull();
    expect(javaUnresolvedTypeClass(d("Duplicate local variable values"))).toBeNull();
  });

  it("rides the diagnostic's lint mark beside its other classes", () => {
    const doc = Text.of(["class Example {", "    List values;", "}"]);
    const [mark] = toLintDiagnostics(doc, [d("List cannot be resolved to a type")], undefined, javaUnresolvedTypeClass);
    expect(mark?.markClass).toBe("cm-lsp-unresolved-type");
    const [deprecated] = toLintDiagnostics(
      doc,
      [d("List cannot be resolved to a type", { deprecated: true })],
      undefined,
      javaUnresolvedTypeClass,
    );
    expect(deprecated?.markClass).toBe("cm-lsp-deprecated cm-lsp-unresolved-type");
    // Outside Java the class is not applied at all.
    const [plain] = toLintDiagnostics(doc, [d("List cannot be resolved to a type")]);
    expect(plain?.markClass).toBeUndefined();
  });
});
