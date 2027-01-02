import { describe, expect, it } from "vitest";
import {
  defaultMavenParent,
  mavenParentOptions,
  relativeMavenPath,
  withMavenModule,
  withMavenParent,
} from "./mavenParent";

const maven = (pom: string, packaging: string, artifactId = pom) => ({
  pom,
  dir: pom.includes("/") ? pom.slice(0, pom.lastIndexOf("/")) : "",
  artifactId,
  displayName: artifactId,
  groupId: "org.example",
  version: "1.0",
  packaging,
});
const options = mavenParentOptions(
  {
    maven: {
      projects: [
        maven("pom.xml", "pom", "root"),
        maven("services/pom.xml", "pom", "services"),
        maven("services/app/pom.xml", "jar", "app"),
      ],
    },
  } as never,
  "/p/",
);
const root = options[0]!;

describe("the parent of a new Maven module", () => {
  it("offers every Maven project, and the nearest aggregator by itself", () => {
    expect(options.map((o) => [o.value, o.label])).toEqual([
      ["/p/pom.xml", "root"],
      ["/p/services/pom.xml", "services (services)"],
      ["/p/services/app/pom.xml", "app (services/app)"],
    ]);
    expect(defaultMavenParent(options, "/p")).toBe("/p/pom.xml");
    expect(defaultMavenParent(options, "/p/tools")).toBe("/p/pom.xml");
    expect(defaultMavenParent(options, "/p/services")).toBe("/p/services/pom.xml");
    // A project with code of its own is no aggregator.
    expect(defaultMavenParent(options, "/p/services/app/src")).toBe("/p/services/pom.xml");
    expect(defaultMavenParent([options[2]!], "/p")).toBe("");
  });

  it("finds relative paths, on Windows too", () => {
    expect(relativeMavenPath("/p", "/p/services/orders")).toBe("services/orders");
    expect(relativeMavenPath("/p/services", "/p/orders")).toBe("../orders");
    expect(relativeMavenPath("D:\\p\\services\\orders", "D:/p/pom.xml")).toBe("../../pom.xml");
  });

  it("adds the module after the listed ones, not in a comment or a profile", () => {
    const text = `<?xml version="1.0"?>
<!-- <modules><module>old</module></modules> -->
<project xmlns="http://maven.apache.org/POM/4.0.0">
  <artifactId>root</artifactId>
  <packaging>pom</packaging>
  <profiles>
    <profile>
      <modules>
        <module>it</module>
      </modules>
    </profile>
  </profiles>
  <modules>
    <module>core</module>
  </modules>
</project>
`;
    const added = text.replace("<module>core</module>\n", "<module>core</module>\n    <module>services/a</module>\n");
    expect(withMavenModule(text, "services/a")).toBe(added);
    expect(withMavenModule(added, "services/a")).toBe(added);
  });

  it("keeps an existing module listed by a relative directory or its POM", () => {
    for (const path of ["./services/orders/", "services/./orders", "services/orders/pom.xml"]) {
      const text = `<project><packaging>pom</packaging><modules><module>${path}</module></modules></project>`;
      expect(withMavenModule(text, "services/orders")).toBe(text);
    }
  });

  it.each(["<![CDATA[services/orders]]>", "services/&#x6f;rders", "services/<!-- api -->orders"])(
    "compares the XML text of a module path in %s",
    (path) => {
      const text = `<project><packaging>pom</packaging><modules><module>${path}</module></modules></project>`;
      expect(withMavenModule(text, "services/orders")).toBe(text);
    },
  );

  it("decodes a module path only once and escapes a newly inserted path", () => {
    const text = "<project><packaging>pom</packaging><modules><module>a&amp;b</module></modules></project>";
    expect(withMavenModule(text, "a&b")).toBe(text);
    expect(withMavenModule(text, "a&amp;b")).toContain("<module>a&amp;amp;b</module>");
  });

  it("distinguishes other module directories and custom POMs", () => {
    const text =
      "<project><packaging>pom</packaging><modules><module>../orders</module><module>orders/custom.xml</module></modules></project>";
    expect(withMavenModule(text, "orders")).toContain("<module>orders</module>");
  });

  it("makes a project without modules an aggregator", () => {
    const text =
      "<project>\r\n  <artifactId>app</artifactId>\r\n  <version>1</version>\r\n  <name>App</name>\r\n</project>\r\n";
    expect(withMavenModule(text, "a&b")).toBe(
      "<project>\r\n  <artifactId>app</artifactId>\r\n  <version>1</version>\r\n  <packaging>pom</packaging>\r\n  <name>App</name>\r\n" +
        "  <modules>\r\n    <module>a&amp;b</module>\r\n  </modules>\r\n</project>\r\n",
    );
    expect(withMavenModule("<project>\n  <packaging>jar</packaging>\n  <modules/>\n</project>", "a")).toBe(
      "<project>\n  <packaging>pom</packaging>\n  <modules>\n    <module>a</module>\n  </modules>\n</project>",
    );
  });

  it("gives the module its parent and inherits what they share", () => {
    const text = `<project>
    <modelVersion>4.0.0</modelVersion>

    <groupId>org.example</groupId>
    <artifactId>child</artifactId>
    <version>2.0</version>
    <dependencies>
        <dependency>
            <groupId>org.example</groupId>
        </dependency>
    </dependencies>
</project>
`;
    expect(withMavenParent(text, root, "../../pom.xml")).toBe(`<project>
    <modelVersion>4.0.0</modelVersion>
    <parent>
        <groupId>org.example</groupId>
        <artifactId>root</artifactId>
        <version>1.0</version>
        <relativePath>../../pom.xml</relativePath>
    </parent>
    <artifactId>child</artifactId>
    <version>2.0</version>
    <dependencies>
        <dependency>
            <groupId>org.example</groupId>
        </dependency>
    </dependencies>
</project>
`);
  });

  it("replaces a parent the module was generated with", () => {
    const text =
      "<project>\n  <parent>\n    <artifactId>boot</artifactId>\n  </parent>\n  <artifactId>c</artifactId>\n  <version>1.0</version>\n</project>";
    expect(withMavenParent(text, root, "../pom.xml")).toBe(
      "<project>\n  <parent>\n    <groupId>org.example</groupId>\n    <artifactId>root</artifactId>\n    <version>1.0</version>\n  </parent>\n  <artifactId>c</artifactId>\n</project>",
    );
  });

  it("refuses a file that is no POM", () => {
    expect(() => withMavenModule("", "a")).toThrow("no <project>");
  });
});
