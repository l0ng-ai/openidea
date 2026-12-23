import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EditorState, Text } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { contributedIntentions, contributedQuickFixes, type EditorDocContext } from "@/editor/api";
import { diagnosticsFor, setFileDiagnostics } from "@/editor/lsp/diagnostics";
import {
  applyProfile,
  BUILTIN_INSPECTIONS,
  diagnosticInspection,
  MAVEN_DUPLICATE_DEPENDENCIES_INSPECTION,
  MAVEN_DUPLICATE_DEPENDENCIES_PRODUCER,
} from "@/platform/inspections";
import { useProject } from "@/platform/project";
import {
  dependencyRemovalRange,
  findDuplicateDependencies,
  isPomTarget,
  pomDuplicateDependenciesExtension,
  pomDuplicateDiagnostics,
} from "./pomDuplicateDependencies";
import { useBuild } from "./store";

const views: EditorView[] = [];

function mountPom(source: string, path = "/p/app/pom.xml", extra: Partial<EditorDocContext> = {}): EditorView {
  const ctx: EditorDocContext = {
    doc: 1,
    path,
    language: "xml",
    uiMode: "XML",
    readOnly: false,
    ...extra,
  };
  const view = new EditorView({
    parent: document.body,
    state: EditorState.create({
      doc: source,
      extensions: [pomDuplicateDependenciesExtension(ctx)],
    }),
  });
  views.push(view);
  return view;
}

beforeEach(() => {
  vi.useFakeTimers();
  useProject.setState({
    project: { name: "p", root: "/p", trusted: true, isGit: true, settings: {} } as never,
    settings: {} as never,
  });
  useBuild.setState({ model: null, root: "/p" } as never);
});

afterEach(() => {
  while (views.length) views.pop()!.destroy();
  setFileDiagnostics("/p/app/pom.xml", MAVEN_DUPLICATE_DEPENDENCIES_PRODUCER, []);
  setFileDiagnostics("/p/app/pom-xc.xml", MAVEN_DUPLICATE_DEPENDENCIES_PRODUCER, []);
  setFileDiagnostics("/p/app/custom-build.xml", MAVEN_DUPLICATE_DEPENDENCIES_PRODUCER, []);
  vi.useRealTimers();
});

describe("findDuplicateDependencies", () => {
  it("flags duplicate dependencies with the same groupId and artifactId even when version or scope differ", () => {
    const pom = `<?xml version="1.0" encoding="UTF-8"?>
<project xmlns="http://maven.apache.org/POM/4.0.0">
  <dependencies>
    <dependency>
      <groupId>org.projectlombok</groupId>
      <artifactId>lombok</artifactId>
      <version>1.18.30</version>
    </dependency>
    <dependency>
      <groupId>org.junit.jupiter</groupId>
      <artifactId>junit-jupiter</artifactId>
      <scope>test</scope>
    </dependency>
    <dependency>
      <groupId>org.projectlombok</groupId>
      <artifactId>lombok</artifactId>
      <version>1.18.34</version>
      <scope>provided</scope>
    </dependency>
  </dependencies>
</project>`;
    const doc = Text.of(pom.split("\n"));
    const dups = findDuplicateDependencies(doc);
    expect(dups).toHaveLength(2);
    expect(dups[0]).toMatchObject({ coordinate: "org.projectlombok:lombok", otherLines: [14], closed: true });
    expect(dups[1]).toMatchObject({ coordinate: "org.projectlombok:lombok", otherLines: [4], closed: true });

    const diags = pomDuplicateDiagnostics(doc, dups);
    expect(diags).toHaveLength(2);
    expect(diags[0]!.message).toBe("Duplicate dependency 'org.projectlombok:lombok' (also declared on line 14)");
    expect(diags[0]!.range.start.line).toBe(3); // 0-based line 4
    expect(diags[1]!.message).toBe("Duplicate dependency 'org.projectlombok:lombok' (also declared on line 4)");
    expect(diags[1]!.range.start.line).toBe(13); // 0-based line 14
  });

  it("lists all other lines when a dependency is declared three times", () => {
    const pom = `<project>
  <dependencies>
    <dependency><groupId>g</groupId><artifactId>a</artifactId></dependency>
    <dependency><groupId>g</groupId><artifactId>a</artifactId></dependency>
    <dependency><groupId>g</groupId><artifactId>a</artifactId></dependency>
  </dependencies>
</project>`;
    const doc = Text.of(pom.split("\n"));
    const diags = pomDuplicateDiagnostics(doc);
    expect(diags.map((d) => d.message)).toEqual([
      "Duplicate dependency 'g:a' (also declared on lines 4, 5)",
      "Duplicate dependency 'g:a' (also declared on lines 3, 5)",
      "Duplicate dependency 'g:a' (also declared on lines 3, 4)",
    ]);
  });

  it("treats omitted <type> as jar and distinguishes different types and classifiers", () => {
    const pom = `<project>
  <dependencies>
    <dependency><groupId>io.netty</groupId><artifactId>netty-transport</artifactId></dependency>
    <dependency><groupId>io.netty</groupId><artifactId>netty-transport</artifactId><type>jar</type></dependency>
    <dependency><groupId>io.netty</groupId><artifactId>netty-transport</artifactId><type>pom</type></dependency>
    <dependency><groupId>io.netty</groupId><artifactId>netty-transport</artifactId><classifier>linux-x86_64</classifier></dependency>
    <dependency><groupId>io.netty</groupId><artifactId>netty-transport</artifactId><classifier>osx-aarch_64</classifier></dependency>
    <dependency><groupId>io.netty</groupId><artifactId>netty-transport</artifactId><type>jar</type><classifier>linux-x86_64</classifier></dependency>
  </dependencies>
</project>`;
    const doc = Text.of(pom.split("\n"));
    const dups = findDuplicateDependencies(doc);
    expect(dups.map((d) => [d.coordinate, d.otherLines])).toEqual([
      ["io.netty:netty-transport", [4]],
      ["io.netty:netty-transport", [3]],
      ["io.netty:netty-transport:jar:linux-x86_64", [8]],
      ["io.netty:netty-transport:jar:linux-x86_64", [6]],
    ]);
  });

  it("scopes checks independently across dependencyManagement, profiles, and plugins and ignores plugin configuration", () => {
    const pom = `<project>
  <dependencyManagement>
    <dependencies>
      <dependency><groupId>g</groupId><artifactId>shared</artifactId><version>1.0</version></dependency>
      <dependency><groupId>g</groupId><artifactId>bom</artifactId><type>pom</type><scope>import</scope></dependency>
      <dependency><groupId>g</groupId><artifactId>bom</artifactId><type>pom</type><scope>import</scope></dependency>
    </dependencies>
  </dependencyManagement>
  <dependencies>
    <dependency><groupId>g</groupId><artifactId>shared</artifactId></dependency>
  </dependencies>
  <profiles>
    <profile>
      <id>dev</id>
      <dependencies>
        <dependency><groupId>g</groupId><artifactId>shared</artifactId><version>2.0</version></dependency>
      </dependencies>
    </profile>
    <profile>
      <id>prod</id>
      <dependencies>
        <dependency><groupId>g</groupId><artifactId>shared</artifactId><version>3.0</version></dependency>
        <dependency><groupId>g</groupId><artifactId>only-prod</artifactId></dependency>
        <dependency><groupId>g</groupId><artifactId>only-prod</artifactId></dependency>
      </dependencies>
    </profile>
  </profiles>
  <build>
    <plugins>
      <plugin>
        <artifactId>p1</artifactId>
        <configuration>
          <dependencies>
            <dependency><groupId>g</groupId><artifactId>cfg</artifactId></dependency>
            <dependency><groupId>g</groupId><artifactId>cfg</artifactId></dependency>
          </dependencies>
        </configuration>
        <dependencies>
          <dependency><groupId>g</groupId><artifactId>driver</artifactId></dependency>
          <dependency><groupId>g</groupId><artifactId>driver</artifactId></dependency>
        </dependencies>
      </plugin>
      <plugin>
        <artifactId>p2</artifactId>
        <dependencies>
          <dependency><groupId>g</groupId><artifactId>driver</artifactId></dependency>
        </dependencies>
      </plugin>
    </plugins>
  </build>
</project>`;
    const doc = Text.of(pom.split("\n"));
    const dups = findDuplicateDependencies(doc);
    expect(dups.map((d) => [d.coordinate, doc.lineAt(d.openFrom).number])).toEqual([
      ["g:bom:pom", 5],
      ["g:bom:pom", 6],
      ["g:only-prod", 23],
      ["g:only-prod", 24],
      ["g:driver", 39],
      ["g:driver", 40],
    ]);
  });

  it("ignores XML comments, respects CDATA, DOCTYPE, prefixed POM namespaces, and rejects non-Maven namespaces", () => {
    const commented = `<project xmlns="http://maven.apache.org/POM/4.0.0">
  <!DOCTYPE project [ <!ENTITY x "a>b"> ]>
  <dependencies>
    <!--
    <dependency><groupId>g</groupId><artifactId>a</artifactId></dependency>
    -->
    <dependency><groupId><![CDATA[g]]></groupId><artifactId>a</artifactId></dependency>
  </dependencies>
</project>`;
    expect(findDuplicateDependencies(Text.of(commented.split("\n")))).toEqual([]);

    const prefixed = `<m:project xmlns:m="http://maven.apache.org/POM/4.0.0" desc="a>b">
  <m:dependencies>
    <m:dependency><m:groupId>g</m:groupId><m:artifactId>a</m:artifactId></m:dependency>
    <m:dependency><m:groupId>g</m:groupId><m:artifactId>a</m:artifactId></m:dependency>
  </m:dependencies>
</m:project>`;
    expect(findDuplicateDependencies(Text.of(prefixed.split("\n")))).toHaveLength(2);

    const msbuild = `<Project xmlns="http://schemas.microsoft.com/developer/msbuild/2003">
  <dependencies>
    <dependency><groupId>g</groupId><artifactId>a</artifactId></dependency>
    <dependency><groupId>g</groupId><artifactId>a</artifactId></dependency>
  </dependencies>
</Project>`;
    expect(findDuplicateDependencies(Text.of(msbuild.split("\n")))).toEqual([]);

    const wrongNs = `<project xmlns="http://example.com/custom-project">
  <dependencies>
    <dependency><groupId>g</groupId><artifactId>a</artifactId></dependency>
    <dependency><groupId>g</groupId><artifactId>a</artifactId></dependency>
  </dependencies>
</project>`;
    expect(findDuplicateDependencies(Text.of(wrongNs.split("\n")))).toEqual([]);
  });

  it("resolves project.groupId, parent groupId, properties declared later, and profile-scoped properties safely", () => {
    const pom = `<project>
  <parent>
    <groupId>com.acme</groupId>
    <artifactId>root</artifactId>
    <version>1.0.0</version>
  </parent>
  <dependencies>
    <dependency><groupId>\${project.groupId}</groupId><artifactId>\${core.art}</artifactId></dependency>
    <dependency><groupId>com.acme</groupId><artifactId>core</artifactId></dependency>
  </dependencies>
  <profiles>
    <profile>
      <id>p1</id>
      <properties><scoped.group>org.one</scoped.group></properties>
      <dependencies>
        <dependency><groupId>\${scoped.group}</groupId><artifactId>x</artifactId></dependency>
        <dependency><groupId>org.one</groupId><artifactId>x</artifactId></dependency>
      </dependencies>
    </profile>
    <profile>
      <id>p2</id>
      <dependencies>
        <dependency><groupId>\${scoped.group}</groupId><artifactId>x</artifactId></dependency>
        <dependency><groupId>org.one</groupId><artifactId>x</artifactId></dependency>
      </dependencies>
    </profile>
  </profiles>
  <properties>
    <core.art>core</core.art>
    <cyc.a>\${cyc.b}</cyc.a>
    <cyc.b>\${cyc.a}</cyc.b>
  </properties>
</project>`;
    const doc = Text.of(pom.split("\n"));
    const dups = findDuplicateDependencies(doc);
    // Top-level (lines 8 & 9) and p1 (lines 16 & 17) duplicate; p2 does NOT inherit p1's scoped.group!
    expect(dups.map((d) => [d.coordinate, doc.lineAt(d.openFrom).number])).toEqual([
      ["com.acme:core", 8],
      ["com.acme:core", 9],
      ["org.one:x", 16],
      ["org.one:x", 17],
    ]);
  });

  it("keeps CDATA entity text literal and ignores nested <exclusions> coordinates", () => {
    const pom = `<project>
  <dependencies>
    <dependency>
      <groupId>g</groupId>
      <artifactId><![CDATA[a&amp;b]]></artifactId>
    </dependency>
    <dependency>
      <groupId>g</groupId>
      <artifactId>a&amp;b</artifactId>
    </dependency>
    <dependency>
      <groupId>org.spring</groupId>
      <artifactId>web</artifactId>
      <exclusions>
        <exclusion>
          <groupId>org.spring</groupId>
          <artifactId>logging</artifactId>
        </exclusion>
      </exclusions>
    </dependency>
    <dependency>
      <groupId>org.spring</groupId>
      <artifactId>logging</artifactId>
    </dependency>
  </dependencies>
</project>`;
    expect(findDuplicateDependencies(Text.of(pom.split("\n")))).toEqual([]);
  });

  it("resolves project.parent.* and parent.* properties including derived project.groupId", () => {
    const pom = `<project>
  <parent>
    <groupId>com.acme</groupId>
    <artifactId>parent-root</artifactId>
    <version>2.0.0</version>
  </parent>
  <groupId>\${project.parent.groupId}.services</groupId>
  <dependencies>
    <dependency><groupId>\${project.parent.groupId}</groupId><artifactId>common</artifactId></dependency>
    <dependency><groupId>com.acme</groupId><artifactId>common</artifactId></dependency>
    <dependency><groupId>\${project.groupId}</groupId><artifactId>auth</artifactId></dependency>
    <dependency><groupId>com.acme.services</groupId><artifactId>auth</artifactId></dependency>
  </dependencies>
</project>`;
    const doc = Text.of(pom.split("\n"));
    const dups = findDuplicateDependencies(doc);
    expect(dups.map((d) => [d.coordinate, doc.lineAt(d.openFrom).number])).toEqual([
      ["com.acme:common", 9],
      ["com.acme:common", 10],
      ["com.acme.services:auth", 11],
      ["com.acme.services:auth", 12],
    ]);
  });

  it("bounds billion-laughs property expansion, acyclic empty-leaf DAGs, and cyclic property references without hanging", () => {
    const fan = (ref: string) => `\${${ref}}`.repeat(20);
    const pom = `<project>
  <properties>
    <p0></p0>
    <p1>${fan("p0")}</p1>
    <p2>${fan("p1")}</p2>
    <p3>${fan("p2")}</p3>
    <p4>${fan("p3")}</p4>
    <p5>${fan("p4")}</p5>
    <p6>${fan("p5")}</p6>
    <bomb>\${bomb}\${bomb}\${bomb}\${bomb}\${bomb}\${bomb}\${bomb}\${bomb}\${bomb}\${bomb}</bomb>
    <cyc.a>\${cyc.b}</cyc.a>
    <cyc.b>\${cyc.a}</cyc.b>
  </properties>
  <dependencies>
    <dependency><groupId>g-\${p6}</groupId><artifactId>dag</artifactId></dependency>
    <dependency><groupId>g-\${p6}</groupId><artifactId>dag</artifactId></dependency>
    <dependency><groupId>\${bomb}</groupId><artifactId>x</artifactId></dependency>
    <dependency><groupId>\${bomb}</groupId><artifactId>x</artifactId></dependency>
    <dependency><groupId>\${cyc.a}</groupId><artifactId>y</artifactId></dependency>
    <dependency><groupId>\${cyc.a}</groupId><artifactId>y</artifactId></dependency>
  </dependencies>
</project>`;
    const start = performance.now();
    const dups = findDuplicateDependencies(Text.of(pom.split("\n")));
    expect(performance.now() - start).toBeLessThan(100);
    expect(dups).toHaveLength(6);
  });

  it("handles thousands of duplicates of the same dependency in linear time with capped message length", () => {
    const count = 3000;
    const lines = [
      "<project>",
      "  <dependencies>",
      ...Array.from(
        { length: count },
        () => "    <dependency><groupId>g</groupId><artifactId>a</artifactId></dependency>",
      ),
      "  </dependencies>",
      "</project>",
    ];
    const doc = Text.of(lines);
    const start = performance.now();
    const dups = findDuplicateDependencies(doc);
    const diags = pomDuplicateDiagnostics(doc, dups);
    expect(performance.now() - start).toBeLessThan(300);
    expect(dups).toHaveLength(count);
    expect(diags[0]!.message).toBe(
      `Duplicate dependency 'g:a' (also declared on lines 4, 5, 6, 7, 8, and ${count - 6} more)`,
    );
  });

  it("stays linear on deeply nested malformed XML with many unmatched closing tags", () => {
    const xml = `<project><dependencies>${"<a>".repeat(20_000)}${"</z>".repeat(20_000)}<dependency><groupId>g</groupId><artifactId>a</artifactId></dependency></dependencies></project>`;
    const start = performance.now();
    expect(findDuplicateDependencies(Text.of([xml]))).toEqual([]);
    expect(performance.now() - start).toBeLessThan(200);
  });

  it("handles unclosed <dependency> safely without offering quick fixes or intentions", async () => {
    const pom = `<project>
  <dependencies>
    <dependency><groupId>g</groupId><artifactId>a</artifactId></dependency>
    <dependency><groupId>g</groupId><artifactId>a</artifactId>
  </dependencies>
</project>`;
    const view = mountPom(pom);
    await Promise.resolve();
    const secondStart = pom.lastIndexOf("<dependency>");
    expect(contributedQuickFixes(view, secondStart, secondStart + "<dependency>".length)).toEqual([]);
    view.dispatch({ selection: { anchor: secondStart + 15 } });
    expect(contributedIntentions(view)).toEqual([]);
  });

  it("computes clean line-aligned, EOF, and inline removal ranges", () => {
    const multi = `<project>\n  <dependencies>\n    <dependency>\n      <groupId>g</groupId>\n    </dependency>\n  </dependencies>\n</project>`;
    const doc = Text.of(multi.split("\n"));
    const from = multi.indexOf("<dependency>");
    const to = multi.indexOf("</dependency>") + "</dependency>".length;
    const range = dependencyRemovalRange(doc, from, to);
    expect(multi.slice(0, range.from) + multi.slice(range.to)).toBe(
      `<project>\n  <dependencies>\n  </dependencies>\n</project>`,
    );

    const eof = `<project>\n  <dependency>x</dependency>`;
    const eofDoc = Text.of(eof.split("\n"));
    const eofRange = dependencyRemovalRange(eofDoc, eof.indexOf("<dependency>"), eof.length);
    expect(eof.slice(0, eofRange.from) + eof.slice(eofRange.to)).toBe(`<project>`);

    const inline = `<dependencies><dependency>a</dependency><dependency>b</dependency></dependencies>`;
    const inlineDoc = Text.of([inline]);
    const r2 = dependencyRemovalRange(
      inlineDoc,
      inline.indexOf("<dependency>b"),
      inline.indexOf("b</dependency>") + "b</dependency>".length,
    );
    expect(inline.slice(0, r2.from) + inline.slice(r2.to)).toBe(
      `<dependencies><dependency>a</dependency></dependencies>`,
    );
  });
});

describe("pomDuplicateDependenciesExtension", () => {
  const duplicatePom = `<project>
  <dependencies>
    <dependency>
      <groupId>org.projectlombok</groupId>
      <artifactId>lombok</artifactId>
      <version>1.18.30</version>
    </dependency>
    <dependency>
      <groupId>org.projectlombok</groupId>
      <artifactId>lombok</artifactId>
      <version>1.18.34</version>
    </dependency>
  </dependencies>
</project>`;

  it("registers in BUILTIN_INSPECTIONS under Maven and reports diagnostics with Remove duplicate dependency quick fix", async () => {
    expect(BUILTIN_INSPECTIONS.find((b) => b.id === MAVEN_DUPLICATE_DEPENDENCIES_INSPECTION)).toMatchObject({
      producer: MAVEN_DUPLICATE_DEPENDENCIES_PRODUCER,
      name: "Duplicate dependencies",
      group: "Maven",
      defaultLevel: "warning",
    });

    const view = mountPom(duplicatePom);
    await Promise.resolve();

    const diags = diagnosticsFor("/p/app/pom.xml");
    expect(diags).toHaveLength(2);
    expect(diags[0]!.severity).toBe("warning");
    expect(diagnosticInspection(MAVEN_DUPLICATE_DEPENDENCIES_PRODUCER, diags[0]!)).toEqual({
      id: MAVEN_DUPLICATE_DEPENDENCIES_INSPECTION,
      name: "Duplicate dependencies",
    });

    // Quick fix matches the diagnostic range on the second <dependency> tag
    const secondStart = duplicatePom.lastIndexOf("<dependency>");
    const fixes = contributedQuickFixes(view, secondStart, secondStart + "<dependency>".length);
    expect(fixes).toHaveLength(1);
    expect(fixes[0]!.label).toBe("Remove duplicate dependency");

    // Caret anywhere inside the duplicate <dependency> block also offers the intention
    const insideSecond = duplicatePom.indexOf("1.18.34");
    view.dispatch({ selection: { anchor: insideSecond } });
    expect(contributedIntentions(view).map((i) => i.label)).toEqual(["Remove duplicate dependency"]);

    // Running the quick fix deletes the duplicate block cleanly and clears both diagnostics
    fixes[0]!.run();
    expect(view.state.doc.toString()).toBe(`<project>
  <dependencies>
    <dependency>
      <groupId>org.projectlombok</groupId>
      <artifactId>lombok</artifactId>
      <version>1.18.30</version>
    </dependency>
  </dependencies>
</project>`);
    vi.advanceTimersByTime(250);
    await Promise.resolve();
    expect(diagnosticsFor("/p/app/pom.xml")).toEqual([]);
  });

  it("supports alternate POMs (pom-*.xml) and respects inspection profile enablement & severity overrides", async () => {
    expect(isPomTarget("/p/app/pom.xml")).toBe(true);
    expect(isPomTarget("/p/app/pom-xc.xml")).toBe(true);
    expect(isPomTarget("/p/app/demo.pom")).toBe(true);
    expect(isPomTarget("/p/app/other.xml")).toBe(false);

    const view = mountPom(duplicatePom, "/p/app/pom-xc.xml");
    await Promise.resolve();
    expect(diagnosticsFor("/p/app/pom-xc.xml")).toHaveLength(2);

    // Profile severity override works via applyProfile
    const raw = pomDuplicateDiagnostics(view.state.doc);
    expect(
      applyProfile(
        { [MAVEN_DUPLICATE_DEPENDENCIES_INSPECTION]: { severity: "error" } },
        MAVEN_DUPLICATE_DEPENDENCIES_PRODUCER,
        raw,
      )[0]!.severity,
    ).toBe("error");

    // Disabling the inspection in project settings clears diagnostics and quick fixes immediately
    useProject.setState({
      settings: {
        inspections: {
          profile: "default",
          default: { [MAVEN_DUPLICATE_DEPENDENCIES_INSPECTION]: { enabled: false } },
          project: {},
          ideProfiles: {},
          projectProfiles: {},
        },
      } as never,
    });
    await Promise.resolve();
    expect(diagnosticsFor("/p/app/pom-xc.xml")).toEqual([]);
    const secondStart = duplicatePom.lastIndexOf("<dependency>");
    expect(contributedQuickFixes(view, secondStart, secondStart + 12)).toEqual([]);
  });

  it("keeps diagnostics while another view of the same POM stays open and clears when the last closes", async () => {
    const v1 = mountPom(duplicatePom);
    const v2 = mountPom(duplicatePom);
    await Promise.resolve();
    expect(diagnosticsFor("/p/app/pom.xml")).toHaveLength(2);

    v1.destroy();
    views.splice(views.indexOf(v1), 1);
    expect(diagnosticsFor("/p/app/pom.xml")).toHaveLength(2);

    v2.destroy();
    views.splice(views.indexOf(v2), 1);
    expect(diagnosticsFor("/p/app/pom.xml")).toEqual([]);
  });

  it("skips virtual and read-only POM views", () => {
    mountPom(duplicatePom, "/p/app/pom.xml", { readOnly: true });
    mountPom(duplicatePom, "/p/app/pom.xml", { virtual: true });
    expect(diagnosticsFor("/p/app/pom.xml")).toEqual([]);
  });

  it("does not attach quick fix to an adjacent non-empty diagnostic range touching <dependency>", async () => {
    const inline = `<project><dependencies><dependency><groupId>g</groupId><artifactId>a</artifactId></dependency><dependency><groupId>g</groupId><artifactId>a</artifactId></dependency></dependencies></project>`;
    const view = mountPom(inline);
    await Promise.resolve();
    const depEnd = inline.indexOf("<dependency>") + "<dependency>".length;
    // Adjacent <groupId> range starts right at depEnd: must NOT get Remove duplicate dependency
    expect(contributedQuickFixes(view, depEnd, depEnd + "<groupId>".length)).toEqual([]);
  });

  it("keeps Compartment gate in sync across detached/hidden tabs and background state creation", async () => {
    const path = "/p/app/custom-build.xml";
    const ctx: EditorDocContext = { doc: 1, path, language: "xml", uiMode: "XML", readOnly: false };
    // Create EditorState BEFORE useBuild finishes loading (background tab / session restore)
    const preState = EditorState.create({
      doc: duplicatePom,
      extensions: [pomDuplicateDependenciesExtension(ctx)],
    });
    useBuild.setState({
      root: "/p",
      model: { maven: { projects: [{ pom: "app/custom-build.xml" }] } },
    } as never);

    // Mount the view later -> gate reconciles immediately and publishes diagnostics
    const view = new EditorView({ parent: document.body, state: preState });
    views.push(view);
    await Promise.resolve();
    await Promise.resolve();
    expect(diagnosticsFor(path)).toHaveLength(2);

    // Detach view DOM (simulating EditorSlot keeping a hidden tab alive) and unlink the POM
    view.dom.remove();
    expect(view.dom.isConnected).toBe(false);
    useBuild.setState({
      root: "/p",
      model: { maven: { projects: [] } },
    } as never);
    await Promise.resolve();
    await Promise.resolve();
    expect(diagnosticsFor(path)).toEqual([]);
  });

  it("activates via Compartment when a custom-named XML file is later linked as a Maven POM and clears when unlinked", async () => {
    mountPom(duplicatePom, "/p/app/custom-build.xml");
    await Promise.resolve();
    expect(diagnosticsFor("/p/app/custom-build.xml")).toEqual([]);

    // Build model loads with app/custom-build.xml linked -> activates automatically
    useBuild.setState({
      root: "/p",
      model: { maven: { projects: [{ pom: "app/custom-build.xml" }] } },
    } as never);
    await Promise.resolve();
    await Promise.resolve();
    expect(diagnosticsFor("/p/app/custom-build.xml")).toHaveLength(2);

    // Unlinking removes the diagnostics
    useBuild.setState({
      root: "/p",
      model: { maven: { projects: [] } },
    } as never);
    await Promise.resolve();
    await Promise.resolve();
    expect(diagnosticsFor("/p/app/custom-build.xml")).toEqual([]);
  });

  it("tears down cleanly on project switch so subsequent profile updates never re-publish outgoing POM diagnostics", async () => {
    mountPom(duplicatePom);
    await Promise.resolve();
    expect(diagnosticsFor("/p/app/pom.xml")).toHaveLength(2);

    // Switch to a different project while the outgoing view is still tearing down
    useProject.setState({
      project: { name: "other", root: "/other", trusted: true, isGit: false, settings: {} } as never,
      settings: {
        inspections: {
          profile: "default",
          default: { [MAVEN_DUPLICATE_DEPENDENCIES_INSPECTION]: { enabled: true } },
          project: {},
          ideProfiles: {},
          projectProfiles: {},
        },
      } as never,
    });
    await Promise.resolve();
    expect(diagnosticsFor("/p/app/pom.xml")).toEqual([]);

    // Further profile changes in the new project must NOT re-publish the old project's POM
    useProject.setState({
      settings: {
        inspections: {
          profile: "project",
          default: {},
          project: { [MAVEN_DUPLICATE_DEPENDENCIES_INSPECTION]: { severity: "error" } },
          ideProfiles: {},
          projectProfiles: {},
        },
      } as never,
    });
    await Promise.resolve();
    expect(diagnosticsFor("/p/app/pom.xml")).toEqual([]);
  });
});
