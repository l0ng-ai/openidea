import { expect, it } from "vitest";
import { javaSites, xmlSites } from "./navigation";
import { forNamespace, matchesLocation, parseConfig } from "./config";

it("locates declarations by package, namespace and statement id, skipping comments and annotations", () => {
  const java =
    'package com.demo; interface ProductMapper { @Override Product find(@Param("id") long id); /* int ignored(); */ int update(); }';
  const xml = `<mapper namespace="com.demo.ProductMapper"><!-- <insert id="ignored"/> --><select resultType="Product" id='find'> <![CDATA[<update id="skip"/>]]> </select><update id="update"/></mapper>`;
  for (const sites of [javaSites(java), xmlSites(xml)]) {
    expect(sites.map((s) => s.method)).toEqual([undefined, "find", "update"]);
    expect(sites.every((s) => s.namespace === "com.demo.ProductMapper")).toBe(true);
  }
  expect(xml.slice(xmlSites(xml)[1]!.from, xmlSites(xml)[1]!.to)).toBe("find");
});

it("resolves annotated packages, multiple resource roots and Spring wildcards across modules", () => {
  const rules = parseConfig(
    "/service/InventoryConfiguration.java",
    `
    @MapperScan(basePackages={InventoryConfiguration.BASE, "demo.archive"}, sqlSessionFactoryRef="inventoryFactory")
    class InventoryConfiguration {
      static final String BASE="demo.support";
      static final String XML="classpath*:mapper/support/**/*.xml";
      void configure(){Resource[] paths=merge(resolver.getResources(XML),resolver.getResources("classpath:/mapper/archive/*.xml"));factory.setMapperLocations(paths);}
    }`,
  );
  expect(rules[0]).toMatchObject({
    packages: ["demo.support", "demo.archive"],
    factory: "inventoryFactory",
    locations: ["mapper/support/**/*.xml", "mapper/archive/*.xml"],
  });
  expect(forNamespace(rules, "demo.support.sub.WorkMapper")).toHaveLength(1);
  expect(forNamespace(rules, "demo.supportX.WorkMapper")).toHaveLength(0);
  const root = "/dal/src/main/resources/mapper/";
  const matches = (path: string) => rules[0]!.locations.some((p) => matchesLocation(root + path, p));
  expect(matches("support/WorkMapper.xml")).toBe(true);
  expect(matches("support/a/b/Other.xml")).toBe(true);
  expect(matches("archive/sub/WorkMapper.xml")).toBe(false);
  expect(matches("wrong/WorkMapper.xml")).toBe(false);
});
