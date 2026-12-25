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

  // `javac -h` escapes both UTF-16 units of a character outside the BMP.
  it.each([
    ["a method", "p.Nat.m𝒳", "Java_p_Nat_m_0d835_0dcb3"],
    ["the start of a method", "p.Nat.𠮷田_x", "Java_p_Nat__0d842_0dfb7_07530_1x"],
    ["a nested class", "p.Nat$In𝒳.go", "Java_p_Nat_00024In_0d835_0dcb3_go"],
  ])("mangles a supplementary character in %s", (_, fqn, symbol) => {
    expect(mangleJni(fqn)).toBe(symbol);
    const method = fqn.slice(fqn.lastIndexOf(".") + 1);
    expect(unmangleJni(symbol)).toEqual({ fqn: fqn.slice(0, fqn.lastIndexOf(".")), method });
  });

  it("unmangles a symbol and drops an overload signature", () => {
    expect(unmangleJni(SYMBOL)).toEqual({
      fqn: "org.example.native_demo.NativeBridge",
      method: "setPort",
    });
    expect(unmangleJni("Java_a_b_Foo_bar__II")).toEqual({ fqn: "a.b.Foo", method: "bar" });
    expect(unmangleJni("not_a_symbol")).toBeNull();
  });

  // Names as `javac -h` writes them.
  it.each([
    ["no arguments", "Java_a_b_1c_Codec_open__", "a.b_c.Codec", "open"],
    ["a primitive", "Java_a_b_1c_Codec_open__I", "a.b_c.Codec", "open"],
    ["an array first", "Java_a_b_1c_Codec_open___3ILjava_lang_String_2", "a.b_c.Codec", "open"],
    ["a nested array", "Java_a_b_1c_Codec_open___3_3La_b_1c_Codec_2", "a.b_c.Codec", "open"],
    ["a name with an underscore, no arguments", "Java_a_b_1c_Codec__1raw__", "a.b_c.Codec", "_raw"],
    ["a name with an underscore", "Java_a_b_1c_Codec__1raw__J", "a.b_c.Codec", "_raw"],
    ["a unicode name, no arguments", "Java_a_b_1c_Codec__0043e_0043a__", "a.b_c.Codec", "ок"],
    ["a unicode name", "Java_a_b_1c_Codec__0043e_0043a__B", "a.b_c.Codec", "ок"],
    ["a nested class", "Java_a_b_1c_Codec_00024In_1ner_f__", "a.b_c.Codec$In_ner", "f"],
  ])("reads the name of an overload with %s", (_, symbol, fqn, method) => {
    expect(unmangleJni(symbol)).toEqual({ fqn, method });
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
