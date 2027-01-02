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

describe("Java names in XML files", () => {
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
    ["a CDI interceptor", "<beans><interceptors><class>com.acme.Foo</class></interceptors></beans>"],
    ["a CDI stereotype", "<beans><alternatives><stereotype>com.acme.Foo</stereotype></alternatives></beans>"],
    ["a Log4j 1 renderer", '<log4j:configuration><renderer renderedClass="com.acme.Foo"/></log4j:configuration>'],
    ["an orm.xml result", '<entity-mappings><entity-result entity-class="com.acme.Foo"/></entity-mappings>'],
    ["a named query's result", "<entity-mappings><result-class>com.acme.Foo</result-class></entity-mappings>"],
    ["a Hibernate cache", '<hibernate-configuration><class-cache class="com.acme.Foo"/></hibernate-configuration>'],
    ["a mapped collection", '<hibernate-mapping><bag collection-type="com.acme.Foo"/></hibernate-mapping>'],
    ["a logback appender", '<configuration><appender name="A" class="com.acme.Foo"/></configuration>'],
    ["a logback conversion rule", '<configuration><conversionRule converterClass="com.acme.Foo"/></configuration>'],
    ["a logback include", '<included><appender class="com.acme.Foo"/></included>'],
    ["a logback logger of a class", '<configuration><logger name="com.acme.Foo" level="INFO"/></configuration>'],
    [
      "a Log4j 1 layout",
      '<log4j:configuration><appender><layout class="com.acme.Foo"/></appender></log4j:configuration>',
    ],
    ["a Log4j 2 logger", '<Configuration><Loggers><AsyncLogger name="com.acme.Foo"/></Loggers></Configuration>'],
    ["a JPA entity", "<persistence><persistence-unit><class>com.acme.Foo</class></persistence-unit></persistence>"],
    [
      "a JPA provider",
      "<persistence><persistence-unit><provider>\n com.acme.Foo\n</provider></persistence-unit></persistence>",
    ],
    ["an orm.xml entity", '<entity-mappings><entity class="com.acme.Foo"/></entity-mappings>'],
    [
      "an orm.xml target",
      '<entity-mappings><entity><one-to-many target-entity="com.acme.Foo"/></entity></entity-mappings>',
    ],
    [
      "a Hibernate mapping",
      '<hibernate-configuration><session-factory><mapping class="com.acme.Foo"/></session-factory></hibernate-configuration>',
    ],
    ["a mapped class", '<hibernate-mapping><class name="com.acme.Foo" table="foo"/></hibernate-mapping>'],
    ["a mapped subclass", '<hibernate-mapping><joined-subclass name="com.acme.Foo"/></hibernate-mapping>'],
    ["a Hibernate user type", '<hibernate-mapping><class><property type="com.acme.Foo"/></class></hibernate-mapping>'],
    [
      "a JSF managed bean",
      "<faces-config><managed-bean><managed-bean-class>com.acme.Foo</managed-bean-class></managed-bean></faces-config>",
    ],
    [
      "a JSF phase listener",
      "<faces-config><lifecycle><phase-listener>com.acme.Foo</phase-listener></lifecycle></faces-config>",
    ],
    [
      "a JSF factory",
      "<faces-config><factory><faces-context-factory>com.acme.Foo</faces-context-factory></factory></faces-config>",
    ],
    ["a Struts action", '<struts><package name="p"><action name="a" class="com.acme.Foo"/></package></struts>'],
    [
      "a Struts exception mapping",
      '<struts><package><global-exception-mappings><exception-mapping exception="com.acme.Foo"/></global-exception-mappings></package></struts>',
    ],
    ["a TestNG class", '<suite><test><classes><class name="com.acme.Foo"/></classes></test></suite>'],
    ["a TestNG listener", '<suite><listeners><listener class-name="com.acme.Foo"/></listeners></suite>'],
  ])("reads %s", (_, doc) => {
    expect(seg(doc, "Foo")).toMatchObject({ name: "com.acme.Foo", type: true, within: "com.acme" });
    expect(seg(doc, "acme")).toMatchObject({ name: "com.acme", type: false });
  });

  it.each([
    ["a logback logger", '<configuration><logger name="com.acme.web"/></configuration>'],
    ["Log4j 2 plugin packages", '<Configuration packages="com.acme.web, org.x"/>'],
    ["an orm.xml package", "<entity-mappings><package>com.acme.web</package></entity-mappings>"],
    ["a Hibernate mapping's package", '<hibernate-mapping package="com.acme.web"/>'],
    ["a TestNG package", '<suite><packages><package name="com.acme.web"/></packages></suite>'],
    ["a TestNG package with those below it", '<suite><packages><package name="com.acme.web.*"/></packages></suite>'],
  ])("reads a package in %s", (_, doc) => {
    expect(seg(doc, "web")).toMatchObject({ name: "com.acme.web", type: false, within: "com.acme.web" });
  });

  it.each([
    ["a logback property", '<configuration><property name="com.acme.Foo" value="x"/></configuration>'],
    ["a MyBatis mapper", '<configuration><mappers><mapper class="com.acme.Foo"/></mappers></configuration>'],
    ["an appender's name", '<configuration><appender name="com.acme.Foo"/></configuration>'],
    ["a persistence unit's property", '<persistence><property name="com.acme.Foo" value="x"/></persistence>'],
    ["a Hibernate property", '<hibernate-configuration><property name="com.acme.Foo"/></hibernate-configuration>'],
    ["a mapped property's name", '<hibernate-mapping><property name="com.acme.Foo"/></hibernate-mapping>'],
    ["a Struts constant", '<struts><constant name="com.acme.Foo" value="true"/></struts>'],
    ["a TestNG suite's name", '<suite name="com.acme.Foo"/>'],
    ["a wildcard inside a package", '<suite><package name="com.acme.*.Foo"/></suite>'],
    ["a wildcard after a class", '<configuration><appender class="com.acme.Foo.*"/></configuration>'],
  ])("finds no name in %s", (_, doc) => {
    expect(seg(doc, "acme")).toBeNull();
    expect(seg(doc, "Foo")).toBeNull();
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
