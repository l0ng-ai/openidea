import { beforeAll, describe, expect, it } from "vitest";
import type { LanguageSupport } from "@codemirror/language";
import { languages } from "@codemirror/language-data";
import { EditorState } from "@codemirror/state";
import { javaSegmentAt } from "./names";

let xml: LanguageSupport;
beforeAll(async () => {
  xml = await languages.find((l) => l.name === "XML")!.load();
});

/** The segment at the `nth` occurrence of `at` (one character in) of `doc`. */
function seg(doc: string, at: string, nth = 1) {
  let i = -1;
  for (let n = 0; n < nth; n++) i = doc.indexOf(at, i + 1);
  return javaSegmentAt(EditorState.create({ doc, extensions: [xml] }), i + 1);
}
const beans = (body: string) => `<?xml version="1.0"?>\n<!-- c -->\n<beans xmlns="x">\n${body}\n</beans>`;

describe("Java names in Spring and web.xml files", () => {
  it("splits a class name into package and type segments", () => {
    const doc = beans('<bean class="com.acme.Outer$Inner"/>');
    expect(seg(doc, "acme")).toMatchObject({ name: "com.acme", type: false, within: "com.acme" });
    expect(seg(doc, "Outer")).toMatchObject({ name: "com.acme.Outer", type: true });
    expect(seg(doc, "Inner")).toMatchObject({ name: "com.acme.Outer$Inner", type: true });
  });

  it("reads the entries of a package list and the text of a web.xml element", () => {
    expect(seg(beans('<context:component-scan base-package="a.b, c.d"/>'), "c.")).toMatchObject({
      name: "c",
      type: false,
      within: "c.d",
    });
    const web = "<web-app>\n<servlet>\n<servlet-class>\n  com.acme.Foo\n</servlet-class>\n</servlet>\n</web-app>";
    expect(seg(web, "Foo")).toMatchObject({ name: "com.acme.Foo", type: true });
  });

  it("reads a class field's last segment as the class, and a package list as packages only", () => {
    expect(seg(beans('<bean class="com.acme.worker"/>'), "worker")).toMatchObject({ type: true, within: "com.acme" });
    expect(seg(beans('<context:component-scan base-package="com.ACME.web"/>'), "web")).toMatchObject({
      type: false,
      within: "com.ACME.web",
    });
    expect(seg(beans('<bean class="Outer$Inner"/>'), "Outer")).toMatchObject({ name: "Outer", type: true, within: "" });
    expect(seg(beans('<bean class="com.acme.服務"/>'), "服務")).toMatchObject({ name: "com.acme.服務", type: true });
  });

  it.each([
    "class",
    "type",
    "key-type",
    "value-type",
    "implement-interface",
    "default-impl",
    "expected-type",
    "proxy-interface",
    "factory-class",
  ])("reads a class in the %s attribute", (attribute) => {
    expect(seg(beans(`<x ${attribute}="com.acme.Foo"/>`), "Foo")).toMatchObject({ name: "com.acme.Foo", type: true });
  });

  it.each(["servlet-class", "filter-class", "listener-class", "exception-type"])(
    "reads a class in the text of %s",
    (element) => {
      const web = `<web-fragment>\n<${element}>com.acme.Foo</${element}>\n</web-fragment>`;
      expect(seg(web, "Foo")).toMatchObject({ name: "com.acme.Foo", type: true });
    },
  );

  it("knows the files by their root element, with a namespace prefix or a DOCTYPE", () => {
    const bean = '<bean class="com.acme.Foo"/>';
    expect(seg(`<beans:beans xmlns:beans="x">${bean}</beans:beans>`, "acme")).not.toBeNull();
    expect(
      seg(`<!DOCTYPE beans PUBLIC "-//SPRING//DTD BEAN//EN" "x.dtd">\n<beans>${bean}</beans>`, "acme"),
    ).not.toBeNull();
    expect(seg(`<project>${bean}</project>`, "acme")).toBeNull();
    expect(seg(`<mapper namespace="a.B">${bean}</mapper>`, "acme")).toBeNull();
  });

  it.each([
    ["a tag name", "<com.acme.Foo/>", "acme"],
    ["an attribute name", '<a com.acme="x"/>', "acme"],
    ["a comment", "<!-- com.acme.Foo -->", "acme"],
    ["a commented-out bean", '<!-- <bean class="com.acme.Foo"/> -->', "acme"],
    ["a long comment", `<!--${" ".repeat(5000)}\n<bean class="com.acme.Foo"/>\n-->`, "acme"],
    ["CDATA", "<x><![CDATA[ com.acme.Foo ]]></x>", "acme"],
    ["another attribute", '<property name="url" value="com.acme.Foo"/>', "acme"],
    ["a property set by a namespace attribute", '<bean class="a.B" p:type="com.acme.Foo"/>', "acme"],
    ["a value holding more than names", '<bean class="classpath:com.acme.Foo"/>', "acme"],
    ["a single word", '<bean class="acme"/>', "acme"],
  ])("finds no name in %s", (_, body, at) => {
    expect(seg(beans(body), at)).toBeNull();
  });
});
