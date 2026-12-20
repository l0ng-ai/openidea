import { describe, expect, it } from "vitest";
import { isJavaXml, javaSegmentAt } from "./names";

describe("Java names in XML", () => {
  it("knows Spring bean files and web.xml by their root element", () => {
    expect(isJavaXml('<?xml version="1.0"?>\n<!-- a > b -->\n<beans xmlns="x">')).toBe(true);
    expect(isJavaXml('<!DOCTYPE beans PUBLIC "-//SPRING//DTD BEAN//EN" "x.dtd">\n<beans>')).toBe(true);
    expect(isJavaXml("<!DOCTYPE web-app [ <!ENTITY a 'b'> ]>\n<web-app>")).toBe(true);
    expect(isJavaXml("<beans:beans xmlns:beans='x'>")).toBe(true);
    expect(isJavaXml("<web-fragment>")).toBe(true);
    expect(isJavaXml("<project>")).toBe(false);
    expect(isJavaXml("<mapper namespace='a.B'>")).toBe(false);
    expect(isJavaXml("<!-- unclosed <beans>")).toBe(false);
  });

  it("reads a document still missing its root quickly", () => {
    const start = performance.now();
    expect(isJavaXml(" ".repeat(100_000))).toBe(false);
    expect(isJavaXml("<!--".repeat(20_000))).toBe(false);
    expect(performance.now() - start).toBeLessThan(200);
  });

  const seg = (text: string, at: string, nth = 1) => {
    let i = -1;
    for (let n = 0; n < nth; n++) i = text.indexOf(at, i + 1);
    return javaSegmentAt(text, i + 1);
  };

  it("splits a class name into package and type segments", () => {
    const t = '<bean class="com.acme.Outer$Inner"/>';
    expect(seg(t, "acme")).toMatchObject({ name: "com.acme", type: false, within: "com.acme" });
    expect(seg(t, "Outer")).toMatchObject({ name: "com.acme.Outer", type: true });
    expect(seg(t, "Inner")).toMatchObject({ name: "com.acme.Outer$Inner", type: true });
    expect(seg("<a p='a.b, c.d'/>", "c.")).toMatchObject({ name: "c", type: false, within: "c.d" });
    expect(seg("<x>\n  com.acme.Foo\n</x>", "Foo")).toMatchObject({ name: "com.acme.Foo", type: true });
  });

  it.each([
    ["a tag name", "<com.acme.Foo/>", "acme"],
    ["an attribute name", '<a com.acme="x"/>', "acme"],
    ["a comment", "<!-- com.acme.Foo -->", "acme"],
    ["a commented-out bean", '<!-- <bean class="com.acme.Foo"/> -->', "acme"],
    ["CDATA", "<x><![CDATA[ com.acme.Foo ]]></x>", "acme"],
    ["a value holding more than names", '<a v="classpath:com.acme.Foo"/>', "acme"],
    ["a single word", '<a v="acme"/>', "acme"],
  ])("finds no name in %s", (_, text, at) => {
    expect(seg(text, at)).toBeNull();
  });
});
