import { describe, expect, it } from "vitest";
import type { MethodSignature } from "@/bindings";
import { signatureChanged, signatureProblem, signatureText } from "./signature";

const info: MethodSignature = {
  methodIdentifier: "=p/src<p{A.java[A~sum~I~I",
  modifier: "public",
  returnType: "int",
  methodName: "sum",
  parameters: [
    { type: "int", name: "a", defaultValue: "null", originalIndex: 0 },
    { type: "int", name: "b", defaultValue: "null", originalIndex: 1 },
  ],
  exceptions: [{ type: "java.io.IOException", typeHandleIdentifier: "=x" }],
  isConstructor: false,
  delegateSupported: true,
};

describe("change signature", () => {
  it("previews the signature like the declaration", () => {
    expect(signatureText(info)).toBe("public int sum(\n    int a,\n    int b\n) throws java.io.IOException");
    expect(signatureText({ ...info, modifier: "", parameters: [], exceptions: [] })).toBe("int sum()");
  });

  it("tells what keeps the signature from being submitted", () => {
    expect(signatureProblem(info)).toBeNull();
    expect(signatureProblem({ ...info, methodName: "2x" })).toBe("Method name is not a valid identifier");
    expect(signatureProblem({ ...info, methodName: "处理" })).toBeNull();
    expect(
      signatureProblem({ ...info, parameters: info.parameters.map((p, i) => ({ ...p, name: `数量${i}` })) }),
    ).toBeNull();
    expect(signatureProblem({ ...info, returnType: " " })).toBe("Return type is not specified");
    const dup = { ...info, parameters: [info.parameters[0]!, { ...info.parameters[1]!, name: "a" }] };
    expect(signatureProblem(dup)).toBe("Duplicate parameter name");
    const added = {
      ...info,
      parameters: [...info.parameters, { type: "String", name: "s", defaultValue: "", originalIndex: -1 }],
    };
    expect(signatureProblem(added)).toBe("Default value is not specified for a new parameter");
    added.parameters[2]!.defaultValue = '""';
    expect(signatureProblem(added)).toBeNull();
  });

  it("shows a constructor without a return type", () => {
    const ctor = { ...info, isConstructor: true, returnType: "", methodName: "Shape" };
    expect(signatureText(ctor)).toBe("public Shape(\n    int a,\n    int b\n) throws java.io.IOException");
    expect(signatureProblem(ctor)).toBeNull();
  });

  it("notices changes, including reordered parameters", () => {
    expect(signatureChanged(info, { ...info })).toBe(false);
    expect(signatureChanged(info, { ...info, parameters: [...info.parameters].reverse() })).toBe(true);
    expect(signatureChanged(info, { ...info, modifier: "private" })).toBe(true);
  });
});

describe("change signature of a Python function", () => {
  const row = (name: string, defaultValue = "", originalIndex = 0) => ({ type: "", name, defaultValue, originalIndex });
  const f: MethodSignature = {
    methodIdentifier: "",
    modifier: "",
    returnType: "",
    methodName: "f",
    parameters: [row("a"), row("b", "2", 1), row("*args", "", 2), row("key", "1", 3), row("**kw", "", 4)],
    exceptions: [],
    isConstructor: false,
    delegateSupported: false,
  };

  it("previews a def with the defaults", () => {
    expect(signatureText(f, "python")).toBe("def f(\n    a,\n    b=2,\n    *args,\n    key=1,\n    **kw\n)");
    expect(signatureText({ ...f, parameters: [row("a"), row("*")] }, "python")).toBe("def f(a, *)");
    const typed = { ...row("a", "1"), type: "int" };
    expect(signatureText({ ...f, returnType: "str", parameters: [typed] }, "python")).toBe("def f(a: int = 1) -> str");
  });

  it("accepts star parameters and markers and refuses names Python rejects", () => {
    expect(signatureProblem(f, "python")).toBeNull();
    expect(
      signatureProblem({ ...f, parameters: [row("a"), row("/", "", 1), row("*", "", 2), row("k", "", 3)] }, "python"),
    ).toBeNull();
    expect(signatureProblem({ ...f, methodName: "class" }, "python")).toBe("Function name is not a valid identifier");
    expect(signatureProblem({ ...f, methodName: "处理" }, "python")).toBeNull();
    expect(signatureProblem({ ...f, parameters: [row("a"), row("1x", "", 1)] }, "python")).toBe(
      "Parameter name is not a valid identifier",
    );
    expect(signatureProblem({ ...f, parameters: [row("a"), row("**a", "", 1)] }, "python")).toBe(
      "Duplicate parameter name",
    );
  });

  it("wants a default for a new parameter but not for *args or a marker", () => {
    expect(signatureProblem({ ...f, parameters: [...f.parameters, row("c", "", -1)] }, "python")).toBe(
      "Default value is not specified for a new parameter",
    );
    expect(signatureProblem({ ...f, parameters: [...f.parameters, row("c", "None", -1)] }, "python")).toBeNull();
    expect(signatureProblem({ ...f, parameters: [row("a"), row("*more", "", -1)] }, "python")).toBeNull();
  });

  it("sees an edited default as a change", () => {
    const edited = { ...f, parameters: f.parameters.map((p) => (p.name === "b" ? { ...p, defaultValue: "3" } : p)) };
    expect(signatureChanged(f, edited)).toBe(true);
    expect(signatureChanged(f, { ...f })).toBe(false);
  });
});

describe("change signature of a Go function", () => {
  const row = (type: string, name: string, originalIndex: number) => ({
    type,
    name,
    defaultValue: "",
    originalIndex,
  });
  const f: MethodSignature = {
    methodIdentifier: "",
    modifier: "",
    returnType: "(Result, error)",
    methodName: "Combine",
    parameters: [row("string", "first", 0), row("string", "second", 1)],
    exceptions: [],
    isConstructor: false,
    delegateSupported: false,
  };

  it("previews a Go declaration", () => {
    expect(signatureText(f, "go")).toBe("func Combine(first string, second string) (Result, error)");
    expect(signatureText({ ...f, parameters: [], returnType: "" }, "go")).toBe("func Combine()");
  });

  it("refuses adding parameters and duplicate names", () => {
    expect(signatureProblem(f, "go")).toBeNull();
    expect(signatureProblem({ ...f, parameters: [...f.parameters, row("int", "x", -1)] }, "go")).toBe(
      "Adding parameters is not supported for Go",
    );
    expect(signatureProblem({ ...f, parameters: [row("string", "first", 0), row("string", "first", 1)] }, "go")).toBe(
      "Duplicate parameter name",
    );
  });

  it("sees reordered and removed parameters", () => {
    expect(signatureChanged(f, { ...f, parameters: [...f.parameters].reverse() })).toBe(true);
    expect(signatureChanged(f, { ...f, parameters: [f.parameters[0]!] })).toBe(true);
  });
});
