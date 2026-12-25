import { describe, expect, it } from "vitest";
import { jdkSourceCoordinates } from "./jdkSource";

describe("jdkSourceCoordinates", () => {
  it("skips the module segment of JDK 9+ sources", () => {
    expect(jdkSourceCoordinates("/jdk21/lib/src.zip!/java.base/java/lang/String.java")).toEqual({
      simple: "String",
      pkg: "java.lang",
    });
    expect(jdkSourceCoordinates("/jdk21/lib/src.zip!/java.desktop/javax/swing/JButton.java")).toEqual({
      simple: "JButton",
      pkg: "javax.swing",
    });
    expect(jdkSourceCoordinates("/jdk/lib/src.zip!/jdk.compiler/com/sun/tools/javac/Main.java")).toEqual({
      simple: "Main",
      pkg: "com.sun.tools.javac",
    });
  });

  it("handles JDK 8 rt.jar class paths", () => {
    expect(jdkSourceCoordinates("/jdk8/jre/lib/rt.jar!/java/util/List.class")).toEqual({
      simple: "List",
      pkg: "java.util",
    });
  });

  it("accepts Windows archive paths", () => {
    expect(jdkSourceCoordinates("C:\\jdk\\lib\\src.zip!\\java.base\\java\\time\\LocalDate.java")).toEqual({
      simple: "LocalDate",
      pkg: "java.time",
    });
  });

  it("reduces nested classes to their outer class", () => {
    expect(jdkSourceCoordinates("/jdk/lib/src.zip!/java.base/java/util/HashMap$Node.java")).toEqual({
      simple: "HashMap",
      pkg: "java.util",
    });
  });

  it("rejects module-info, package-info and non-class entries", () => {
    expect(jdkSourceCoordinates("/jdk/lib/src.zip!/java.base/module-info.java")).toBeNull();
    expect(jdkSourceCoordinates("/jdk/lib/src.zip!/java.base/java/lang/package-info.java")).toBeNull();
    expect(jdkSourceCoordinates("/jdk/lib/src.zip!/java.base/java/lang/String.java.bak")).toBeNull();
  });

  it("rejects paths that are not JDK archives", () => {
    expect(jdkSourceCoordinates("/m2/guava.jar!/com/google/common/Base.java")).toBeNull();
    expect(jdkSourceCoordinates("/project/src/main/java/App.java")).toBeNull();
    expect(jdkSourceCoordinates("/jdk/lib/src.zip!")).toBeNull();
    expect(jdkSourceCoordinates("")).toBeNull();
  });

  it("keeps default-package classes with an empty package", () => {
    expect(jdkSourceCoordinates("/jdk/lib/src.zip!/java.base/Printer.java")).toEqual({ simple: "Printer", pkg: "" });
  });
});
