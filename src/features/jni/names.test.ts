import { describe, expect, it } from "vitest";
import { javaNativeAt, jniSymbolAt, mangleJni, unmangleJni } from "./names";

const FQN = "org.example.native_demo.NativeBridge.setPort";
const SYMBOL = "Java_org_example_native_1demo_NativeBridge_setPort";
const JAVA = `package org.example.native_demo;

public class NativeBridge {
    public static native void setPort(int port);
    public static int computePort() { return 42; }
}
`;

const CPP = `JNIEXPORT void JNICALL
${SYMBOL}(JNIEnv *env, jclass clazz, jint port) {
    return;
}
`;

describe("JNI name mangling", () => {
  it("escapes underscores in package names", () => {
    expect(mangleJni(FQN)).toBe(SYMBOL);
  });

  it("mangles nested classes and unicode", () => {
    expect(mangleJni("a.b.Outer$Inner.方法")).toBe("Java_a_b_Outer_00024Inner__065b9_06cd5");
  });

  it("unmangles a symbol and drops an overload signature", () => {
    expect(unmangleJni(SYMBOL)).toEqual({
      fqn: "org.example.native_demo.NativeBridge",
      method: "setPort",
    });
    expect(unmangleJni("Java_a_b_Foo_bar__II")).toEqual({ fqn: "a.b.Foo", method: "bar" });
    expect(unmangleJni("not_a_symbol")).toBeNull();
  });

  it("does not mistake a unicode escape for an overload suffix", () => {
    expect(unmangleJni(mangleJni("a.b.Outer$Inner.方法"))).toEqual({
      fqn: "a.b.Outer$Inner",
      method: "方法",
    });
  });

  it("round-trips a fully qualified name", () => {
    expect(unmangleJni(mangleJni(FQN))).toEqual({
      fqn: "org.example.native_demo.NativeBridge",
      method: "setPort",
    });
  });
});

describe("caret detection", () => {
  it("finds a native method declaration in Java", () => {
    const offset = JAVA.indexOf("setPort") + 3;
    expect(javaNativeAt(JAVA, offset)).toEqual({
      name: "setPort",
      from: JAVA.indexOf("setPort"),
      to: JAVA.indexOf("setPort") + "setPort".length,
      fqn: FQN,
    });
  });

  it("ignores non-native methods", () => {
    expect(javaNativeAt(JAVA, JAVA.indexOf("computePort") + 2)).toBeNull();
  });

  it("finds a JNI function definition in C++", () => {
    const offset = CPP.indexOf("setPort(") + 3;
    expect(jniSymbolAt(CPP, offset)).toEqual({
      symbol: SYMBOL,
      from: CPP.indexOf("Java_org_example"),
      to: CPP.indexOf("Java_org_example") + SYMBOL.length,
    });
  });
});
