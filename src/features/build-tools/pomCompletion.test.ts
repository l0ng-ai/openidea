import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import {
  acceptCompletion,
  CompletionContext,
  currentCompletions,
  nextSnippetField,
  type Completion,
  type CompletionResult,
} from "@codemirror/autocomplete";
import { history, undo } from "@codemirror/commands";
import { indentUnit } from "@codemirror/language";

const { mavenDependencyCompletion, fsReadText } = vi.hoisted(() => ({
  mavenDependencyCompletion: vi.fn(),
  fsReadText: vi.fn(),
}));
vi.mock("@/platform/ipc", async (orig) => {
  const actual = await orig<typeof import("@/platform/ipc")>();
  return {
    ...actual,
    isTauri: () => true,
    commands: { ...actual.commands, mavenDependencyCompletion, fsReadText },
  };
});

const { completionExtension } = await import("@/editor/lsp/completion");
const { lspDoc } = await import("@/editor/lsp/lsp");
const { pomCompletionExtension } = await import("./pomCompletion");
const { useProject } = await import("@/platform/project");

const pom = `<?xml version="1.0" encoding="UTF-8"?>
<project xmlns="http://maven.apache.org/POM/4.0.0">
  <dependencies>
    <dependency>
      <groupId>org.example</groupId>
      <artifactId>exa</artifactId>
      <version>1.0</version>
    </dependency>
  </dependencies>
</project>`;
const artifactId = pom.indexOf("exa");

/** An editor over `text` with the contribution for a pom.xml installed. */
function editor(
  path = "/p/app/pom.xml",
  readOnly = false,
  source = pom,
  caret = Math.min(artifactId + 3, source.length),
) {
  const ctx = { doc: 7, path, language: "xml", uiMode: "XML", readOnly };
  const view = new EditorView({
    parent: document.body,
    state: EditorState.create({
      doc: source,
      selection: { anchor: caret },
      extensions: [history(), indentUnit.of("  "), pomCompletionExtension(ctx)],
    }),
  });
  views.push(view);
  return view;
}

function applyOption(view: EditorView, result: CompletionResult, label: string, detail?: string) {
  const opt = result.options.find((o) => o.label === label && (detail === undefined || o.detail === detail));
  expect(opt).toBeDefined();
  const apply = opt!.apply;
  if (typeof apply === "function") {
    apply(view, opt as Completion, result.from, result.to ?? view.state.selection.main.head);
  } else {
    const insert = apply ?? opt!.label;
    view.dispatch({
      changes: { from: result.from, to: result.to ?? view.state.selection.main.head, insert },
      selection: { anchor: result.from + insert.length },
    });
  }
}

const views: EditorView[] = [];

beforeEach(() => {
  mavenDependencyCompletion.mockReset();
  fsReadText.mockReset();
  fsReadText.mockResolvedValue({ status: "error", error: { kind: "notFound" } });
});
afterEach(() => {
  views.splice(0).forEach((view) => view.destroy());
  useProject.setState({ project: null });
});

describe("POM dependency completion", () => {
  it("asks the backend at the caret and offers its coordinates for the whole value", async () => {
    const view = editor();
    const source = view.state.languageDataAt<(ctx: CompletionContext) => Promise<unknown>>(
      "openideaCompletion",
      artifactId + 3,
    )[0]!;
    mavenDependencyCompletion.mockResolvedValue({
      status: "ok",
      data: {
        from: artifactId,
        to: artifactId + 3,
        kind: "artifactId",
        options: [
          { label: "example-lib", detail: "2.0" },
          { label: "example-api", detail: null },
        ],
      },
    });
    const result = (await source(new CompletionContext(view.state, artifactId + 3, true, view))) as {
      from: number;
      to: number;
      filter: boolean;
      options: { label: string; type: string; detail?: string; apply: string; boost: number }[];
    };
    expect(result).toMatchObject({ from: artifactId, to: artifactId + 3, filter: false });
    expect(result.options).toEqual([
      { label: "example-lib", type: "constant", detail: "2.0", apply: "example-lib", boost: 99 },
      { label: "example-api", type: "constant", detail: undefined, apply: "example-api", boost: 98 },
    ]);
    expect(mavenDependencyCompletion).toHaveBeenCalledWith(7, artifactId + 3, expect.any(Number));
  });

  it("completes coordinates inside a Gradle version catalog", async () => {
    const source = ["[libraries]", 'lib = { module = "andro", version = "1.0" }', ""].join("\n");
    const pos = source.indexOf("andro") + 5;
    const view = editor("/p/gradle/libs.versions.toml", false, source);
    const complete = view.state.languageDataAt<(ctx: CompletionContext) => Promise<unknown>>(
      "openideaCompletion",
      pos,
    )[0]!;
    mavenDependencyCompletion.mockResolvedValue({
      status: "ok",
      data: {
        from: source.indexOf("andro"),
        to: pos,
        kind: "artifactId",
        options: [{ label: "androidx.activity:activity-compose", detail: null }],
      },
    });
    expect(await complete(new CompletionContext(view.state, pos, true, view))).toMatchObject({
      from: source.indexOf("andro"),
      to: pos,
      filter: false,
      options: [{ label: "androidx.activity:activity-compose" }],
    });
    expect(mavenDependencyCompletion).toHaveBeenCalledWith(7, pos, expect.any(Number));
  });

  it("gates arbitrary TOML files on settings catalog declarations", async () => {
    useProject.setState({ project: { root: "/p" } as never });
    fsReadText.mockImplementation(async (path: string) =>
      path === "/p/settings.gradle.kts"
        ? { status: "ok", data: 'versionCatalogs { create("tools") { from(files("gradle/deps.toml")) } }' }
        : { status: "error", error: { kind: "notFound" } },
    );
    const source = ["[libraries]", 'lib = { module = "andro", version = "1.0" }', ""].join("\n");
    const pos = source.indexOf("andro") + 5;
    const view = editor("/p/gradle/deps.toml", false, source);
    await vi.waitFor(() => expect(view.state.languageDataAt("openideaCompletion", pos)).toHaveLength(1));
    const complete = view.state.languageDataAt<(ctx: CompletionContext) => Promise<unknown>>(
      "openideaCompletion",
      pos,
    )[0]!;
    mavenDependencyCompletion.mockResolvedValue({
      status: "ok",
      data: {
        from: source.indexOf("andro"),
        to: pos,
        kind: "artifactId",
        options: [{ label: "androidx.activity:activity-compose", detail: null }],
      },
    });
    expect(await complete(new CompletionContext(view.state, pos, true, view))).toMatchObject({
      options: [{ label: "androidx.activity:activity-compose" }],
    });
  });

  it("does not attach catalog completion to unrelated TOML files", () => {
    const source = ["[libraries]", 'lib = { module = "andro" }', ""].join("\n");
    const view = editor("/p/notes.toml", false, source);
    expect(view.state.languageDataAt("openideaCompletion", 0)).toEqual([]);
    expect(fsReadText).not.toHaveBeenCalled();
  });

  it("offers nothing outside a pom.xml or a read-only one", async () => {
    const other = editor("/p/app/build.xml");
    expect(other.state.languageDataAt("openideaCompletion", artifactId + 3)).toEqual([]);
    const readonly = editor("/p/app/pom.xml", true);
    expect(readonly.state.languageDataAt("openideaCompletion", artifactId + 3)).toEqual([]);
    expect(mavenDependencyCompletion).not.toHaveBeenCalled();
  });

  it("stays silent when the caret moved on, the document changed or the backend failed", async () => {
    const view = editor();
    const source = view.state.languageDataAt<(ctx: CompletionContext) => Promise<unknown>>(
      "openideaCompletion",
      artifactId + 3,
    )[0]!;
    // A stale reply (the user kept typing while the backend answered).
    let resolve!: (value: unknown) => void;
    mavenDependencyCompletion.mockImplementation(() => new Promise((r) => (resolve = r)));
    const pending = source(new CompletionContext(view.state, artifactId + 3, true, view));
    await vi.waitFor(() => expect(mavenDependencyCompletion).toHaveBeenCalled());
    view.dispatch({ changes: { from: artifactId, to: artifactId + 3, insert: "example-lib" } });
    resolve({
      status: "ok",
      data: {
        from: artifactId,
        to: artifactId + 3,
        kind: "artifactId",
        options: [{ label: "example-lib", detail: null }],
      },
    });
    expect(await pending).toBeNull();
    // A failure of the remote lookup never surfaces as an error.
    mavenDependencyCompletion.mockRejectedValue(new Error("offline"));
    expect(await source(new CompletionContext(view.state, artifactId + 3, true, view))).toBeNull();
    // No suggestions: no lookup.
    mavenDependencyCompletion.mockResolvedValue({
      status: "ok",
      data: { from: artifactId, to: artifactId, kind: "artifactId", options: [] },
    });
    expect(await source(new CompletionContext(view.state, artifactId + 3, true, view))).toBeNull();
  });

  it("offers dependency tag expansion right after typing < inside <dependencies> and supports Tab -> artifactId backfill -> single undo", async () => {
    const source = `<?xml version="1.0" encoding="UTF-8"?>
<project xmlns="http://maven.apache.org/POM/4.0.0">
  <dependencies>
    <
  </dependencies>
</project>`;
    const pos = source.indexOf("    <") + "    <".length;
    const view = editor("/p/app/pom.xml", false, source, pos);
    const complete = view.state.languageDataAt<(ctx: CompletionContext) => Promise<CompletionResult | null>>(
      "openideaCompletion",
      pos,
    )[0]!;
    const embeddedAt = view.state.languageDataAt<(state: EditorState, p: number) => boolean>(
      "openideaEmbeddedAt",
      pos,
    )[0]!;
    expect(embeddedAt(view.state, pos)).toBe(true);

    const tagResult = await complete(new CompletionContext(view.state, pos, false, view));
    expect(tagResult).not.toBeNull();
    expect(tagResult!.options.map((o) => o.label)).toEqual(["dependency"]);
    expect(mavenDependencyCompletion).not.toHaveBeenCalled();

    // Expanding `<dependency>` indents inner `<groupId>` / `<artifactId>` and puts caret in `<groupId>|`.
    applyOption(view, tagResult!, "dependency");
    expect(view.state.doc.toString()).toBe(`<?xml version="1.0" encoding="UTF-8"?>
<project xmlns="http://maven.apache.org/POM/4.0.0">
  <dependencies>
    <dependency>
      <groupId></groupId>
      <artifactId></artifactId>
    </dependency>
  </dependencies>
</project>`);
    expect(view.state.sliceDoc(view.state.selection.main.head - 9, view.state.selection.main.head + 10)).toBe(
      "<groupId></groupId>",
    );

    // Tab moves to `<artifactId>|`; typing `lom` and picking lombok atomically backfills `<groupId>` and `<version>`.
    expect(nextSnippetField(view)).toBe(true);
    const artStart = view.state.selection.main.head;
    view.dispatch({ changes: { from: artStart, insert: "lom" }, selection: { anchor: artStart + 3 } });
    const artPos = view.state.selection.main.head;
    mavenDependencyCompletion.mockResolvedValueOnce({
      status: "ok",
      data: {
        from: artStart,
        to: artPos,
        kind: "artifactId",
        options: [
          {
            label: "lombok",
            detail: "org.projectlombok",
            groupId: "org.projectlombok",
            version: "1.18.38",
            managed: false,
          },
          {
            label: "lombok",
            detail: "org.openrewrite.tools",
            groupId: "org.openrewrite.tools",
            version: "1.18.37",
            managed: false,
          },
        ],
      },
    });
    const artResult = await complete(new CompletionContext(view.state, artPos, false, view));
    expect(artResult?.options).toHaveLength(2);
    expect((artResult!.options[0] as Completion & { typeText?: string }).typeText).toBe("1.18.38");

    applyOption(view, artResult!, "lombok", "org.projectlombok");
    expect(view.state.doc.toString()).toBe(`<?xml version="1.0" encoding="UTF-8"?>
<project xmlns="http://maven.apache.org/POM/4.0.0">
  <dependencies>
    <dependency>
      <groupId>org.projectlombok</groupId>
      <artifactId>lombok</artifactId>
      <version>1.18.38</version>
    </dependency>
  </dependencies>
</project>`);

    // A single Undo reverts the entire `<groupId>` + `<artifactId>` + `<version>` backfill at once.
    expect(undo(view)).toBe(true);
    expect(view.state.doc.toString()).toContain("<groupId></groupId>");
    expect(view.state.doc.toString()).toContain("<artifactId>lom</artifactId>");
    expect(view.state.doc.toString()).not.toContain("<version>");
  });

  it("consumes an auto-closed > when expanding <dependency>, works in <dependencyManagement>, and skips comments/non-dependency sections", async () => {
    const autoClosed = `<project><dependencyManagement><dependencies>\n    <d>\n  </dependencies></dependencyManagement></project>`;
    const pos = autoClosed.indexOf("<d>") + 2;
    const view = editor("/p/app/pom.xml", false, autoClosed, pos);
    const complete = view.state.languageDataAt<(ctx: CompletionContext) => Promise<CompletionResult | null>>(
      "openideaCompletion",
      pos,
    )[0]!;
    const result = await complete(new CompletionContext(view.state, pos, false, view));
    applyOption(view, result!, "dependency");
    expect(view.state.doc.toString()).not.toContain("</dependency>>");
    expect(view.state.doc.toString()).toContain("<dependency>\n      <groupId></groupId>");

    // Inside a comment, closing tag, or `<plugins>`, tag completion stays silent.
    mavenDependencyCompletion.mockResolvedValue({ status: "ok", data: null });
    const ignoredCases = [
      "<project><dependencies><!-- < --></dependencies></project>",
      "<project><dependencies></</dependencies></project>",
      "<project><build><plugins><</plugins></build></project>",
      "<project><dependencies><dependency><exclusions><</exclusions></dependency></dependencies></project>",
    ];
    const ignoredResults = await Promise.all(
      ignoredCases.map((ignored) => {
        const caret =
          ignored.indexOf("<!-- <") >= 0
            ? ignored.indexOf("<!-- <") + "<!-- <".length
            : ignored.indexOf("</</") >= 0
              ? ignored.indexOf("</</") + 2
              : ignored.lastIndexOf("<") + 1;
        const v = editor("/p/app/pom.xml", false, ignored, caret);
        const src = v.state.languageDataAt<(ctx: CompletionContext) => Promise<CompletionResult | null>>(
          "openideaCompletion",
          caret,
        )[0]!;
        return src(new CompletionContext(v.state, caret, false, v));
      }),
    );
    for (let i = 0; i < ignoredCases.length; i++) {
      expect(ignoredResults[i], ignoredCases[i]).toBeNull();
    }
  });

  it("offers only missing child tags inside <dependency> without counting tags inside <exclusions>", async () => {
    const source = `<project>
  <dependencies>
    <dependency>
      <artifactId>demo</artifactId>
      <exclusions>
        <exclusion>
          <groupId>org.excluded</groupId>
        </exclusion>
      </exclusions>
      <
    </dependency>
  </dependencies>
</project>`;
    const pos = source.indexOf("      <\n") + "      <".length;
    const view = editor("/p/app/pom.xml", false, source, pos);
    const complete = view.state.languageDataAt<(ctx: CompletionContext) => Promise<CompletionResult | null>>(
      "openideaCompletion",
      pos,
    )[0]!;
    const result = await complete(new CompletionContext(view.state, pos, false, view));
    const labels = result?.options.map((o) => o.label) ?? [];
    // Direct `<groupId>` is missing (the one in `<exclusion>` does not count), while `<artifactId>` and `<exclusions>` are already present.
    expect(labels).toContain("groupId");
    expect(labels).toContain("version");
    expect(labels).toContain("scope");
    expect(labels).not.toContain("artifactId");
    expect(labels).not.toContain("exclusions");
  });

  it("auto-opens on <, advances replacement span as prefix is typed, and expands cleanly via acceptCompletion", async () => {
    const source = `<project>\n  <dependencies>\n    \n  </dependencies>\n</project>`;
    const caret = source.indexOf("    \n") + 4;
    const ctx = { doc: 7, path: "/p/app/pom.xml", language: "xml", uiMode: "XML", readOnly: false };
    const view = new EditorView({
      parent: document.body,
      state: EditorState.create({
        doc: source,
        selection: { anchor: caret },
        extensions: [indentUnit.of("  "), lspDoc.of(ctx), completionExtension(), pomCompletionExtension(ctx)],
      }),
    });
    views.push(view);

    // 1. Type `<` then `d` and accept via real `acceptCompletion` — no stranded `d` after `</dependency>`.
    view.dispatch({
      changes: { from: caret, insert: "<" },
      selection: { anchor: caret + 1 },
      userEvent: "input.type",
    });
    await vi.waitFor(() => expect(currentCompletions(view.state).map((c) => c.label)).toEqual(["dependency"]));
    view.dispatch({
      changes: { from: caret + 1, insert: "d" },
      selection: { anchor: caret + 2 },
      userEvent: "input.type",
    });
    await vi.waitFor(() => expect(currentCompletions(view.state).map((c) => c.label)).toEqual(["dependency"]));
    expect(acceptCompletion(view)).toBe(true);
    expect(view.state.doc.toString()).toBe(
      `<project>\n  <dependencies>\n    <dependency>\n      <groupId></groupId>\n      <artifactId></artifactId>\n    </dependency>\n  </dependencies>\n</project>`,
    );

    // 2. Inside `<dependency>`, type `<` then `s` and accept — expands `<scope></scope>` without trailing `s`.
    const afterArtifact = view.state.doc.toString().indexOf("</artifactId>") + "</artifactId>".length;
    view.dispatch({
      changes: { from: afterArtifact, insert: "\n      <" },
      selection: { anchor: afterArtifact + "\n      <".length },
      userEvent: "input.type",
    });
    await vi.waitFor(() => expect(currentCompletions(view.state).map((c) => c.label)).toContain("scope"));
    const atLt = view.state.selection.main.head;
    view.dispatch({
      changes: { from: atLt, insert: "s" },
      selection: { anchor: atLt + 1 },
      userEvent: "input.type",
    });
    await vi.waitFor(() => expect(currentCompletions(view.state)[0]?.label).toBe("scope"));
    expect(acceptCompletion(view)).toBe(true);
    expect(view.state.doc.toString()).toContain("      <scope></scope>\n    </dependency>");
    expect(view.state.doc.toString()).not.toContain("</scope>s");
  });

  it("inserts missing <groupId> before <artifactId>, omits <version> for managed dependencies, and never overwrites non-empty siblings", async () => {
    // 1. Managed dependency with no <groupId> element at all -> inserts <groupId>, omits <version>.
    const managedPom = `<project>
  <dependencies>
    <dependency>
      <artifactId>spring-boot-starter-w</artifactId>
    </dependency>
  </dependencies>
</project>`;
    const mFrom = managedPom.indexOf("spring-boot-starter-w");
    const mTo = mFrom + "spring-boot-starter-w".length;
    const mView = editor("/p/app/pom.xml", false, managedPom, mTo);
    const mComplete = mView.state.languageDataAt<(ctx: CompletionContext) => Promise<CompletionResult | null>>(
      "openideaCompletion",
      mTo,
    )[0]!;
    mavenDependencyCompletion.mockResolvedValueOnce({
      status: "ok",
      data: {
        from: mFrom,
        to: mTo,
        kind: "artifactId",
        options: [
          {
            label: "spring-boot-starter-web",
            detail: "org.springframework.boot",
            groupId: "org.springframework.boot",
            version: "3.2.5",
            managed: true,
          },
        ],
      },
    });
    const mRes = await mComplete(new CompletionContext(mView.state, mTo, false, mView));
    applyOption(mView, mRes!, "spring-boot-starter-web");
    expect(mView.state.doc.toString()).toBe(`<project>
  <dependencies>
    <dependency>
      <groupId>org.springframework.boot</groupId>
      <artifactId>spring-boot-starter-web</artifactId>
    </dependency>
  </dependencies>
</project>`);

    // 2. Existing non-empty <groupId> and <version> are preserved.
    const existingPom = `<project>
  <dependencies>
    <dependency>
      <groupId>org.custom</groupId>
      <artifactId>li</artifactId>
      <version>9.0</version>
    </dependency>
  </dependencies>
</project>`;
    const eFrom = existingPom.indexOf("li");
    const eTo = eFrom + 2;
    const eView = editor("/p/app/pom.xml", false, existingPom, eTo);
    const eComplete = eView.state.languageDataAt<(ctx: CompletionContext) => Promise<CompletionResult | null>>(
      "openideaCompletion",
      eTo,
    )[0]!;
    mavenDependencyCompletion.mockResolvedValueOnce({
      status: "ok",
      data: {
        from: eFrom,
        to: eTo,
        kind: "artifactId",
        options: [{ label: "lib", detail: "2.0", groupId: "org.example", version: "2.0", managed: false }],
      },
    });
    const eRes = await eComplete(new CompletionContext(eView.state, eTo, false, eView));
    applyOption(eView, eRes!, "lib");
    expect(eView.state.doc.toString()).toBe(`<project>
  <dependencies>
    <dependency>
      <groupId>org.custom</groupId>
      <artifactId>lib</artifactId>
      <version>9.0</version>
    </dependency>
  </dependencies>
</project>`);
  });

  it("handles self-closing <groupId/> / <version/>, <exclusions> children, <groupId> after <artifactId>, unclosed <artifactId>, and CRLF line breaks", async () => {
    // 1. Self-closing `<groupId/>` and `<version/>` are expanded in place instead of duplicated.
    const selfClosingPom = `<project>\n  <dependencies>\n    <dependency>\n      <groupId/>\n      <artifactId>lom</artifactId>\n      <version/>\n    </dependency>\n  </dependencies>\n</project>`;
    const scFrom = selfClosingPom.indexOf("lom");
    const scTo = scFrom + 3;
    const scView = editor("/p/app/pom.xml", false, selfClosingPom, scTo);
    const scComplete = scView.state.languageDataAt<(ctx: CompletionContext) => Promise<CompletionResult | null>>(
      "openideaCompletion",
      scTo,
    )[0]!;
    mavenDependencyCompletion.mockResolvedValueOnce({
      status: "ok",
      data: {
        from: scFrom,
        to: scTo,
        kind: "artifactId",
        options: [
          {
            label: "lombok",
            detail: "org.projectlombok",
            groupId: "org.projectlombok",
            version: "1.18.38",
            managed: false,
          },
        ],
      },
    });
    applyOption(scView, (await scComplete(new CompletionContext(scView.state, scTo, false, scView)))!, "lombok");
    expect(scView.state.doc.toString()).toBe(
      `<project>\n  <dependencies>\n    <dependency>\n      <groupId>org.projectlombok</groupId>\n      <artifactId>lombok</artifactId>\n      <version>1.18.38</version>\n    </dependency>\n  </dependencies>\n</project>`,
    );

    // 2. `<exclusions><exclusion><groupId>` does NOT count as the dependency's own `<groupId>`.
    const exclPom = `<project>\n  <dependencies>\n    <dependency>\n      <artifactId>lom</artifactId>\n      <exclusions>\n        <exclusion>\n          <groupId>org.excluded</groupId>\n        </exclusion>\n      </exclusions>\n    </dependency>\n  </dependencies>\n</project>`;
    const exFrom = exclPom.indexOf("lom");
    const exTo = exFrom + 3;
    const exView = editor("/p/app/pom.xml", false, exclPom, exTo);
    const exComplete = exView.state.languageDataAt<(ctx: CompletionContext) => Promise<CompletionResult | null>>(
      "openideaCompletion",
      exTo,
    )[0]!;
    mavenDependencyCompletion.mockResolvedValueOnce({
      status: "ok",
      data: {
        from: exFrom,
        to: exTo,
        kind: "artifactId",
        options: [
          {
            label: "lombok",
            detail: "org.projectlombok",
            groupId: "org.projectlombok",
            version: "1.18.38",
            managed: false,
          },
        ],
      },
    });
    applyOption(exView, (await exComplete(new CompletionContext(exView.state, exTo, false, exView)))!, "lombok");
    expect(exView.state.doc.toString()).toContain(
      "      <groupId>org.projectlombok</groupId>\n      <artifactId>lombok</artifactId>\n      <version>1.18.38</version>",
    );
    expect(exView.state.doc.toString()).toContain("<groupId>org.excluded</groupId>");

    // 3. `<groupId>` placed after `<artifactId>` is filled in place; unclosed `<artifactId>` stops at `</dependency>`.
    const afterPom = `<project><dependencies><dependency><artifactId>lom</artifactId><groupId></groupId></dependency></dependencies></project>`;
    const aFrom = afterPom.indexOf("lom");
    const aTo = aFrom + 3;
    const aView = editor("/p/app/pom.xml", false, afterPom, aTo);
    const aComplete = aView.state.languageDataAt<(ctx: CompletionContext) => Promise<CompletionResult | null>>(
      "openideaCompletion",
      aTo,
    )[0]!;
    mavenDependencyCompletion.mockResolvedValueOnce({
      status: "ok",
      data: {
        from: aFrom,
        to: aTo,
        kind: "artifactId",
        options: [{ label: "lombok", detail: "org.projectlombok", groupId: "org.projectlombok", version: "1.18.38" }],
      },
    });
    applyOption(aView, (await aComplete(new CompletionContext(aView.state, aTo, false, aView)))!, "lombok");
    expect(aView.state.doc.toString()).toBe(
      `<project><dependencies><dependency><artifactId>lombok</artifactId><version>1.18.38</version><groupId>org.projectlombok</groupId></dependency></dependencies></project>`,
    );

    const unclosedPom = `<project><dependencies><dependency><artifactId>lom</dependency><dependency><artifactId>next</artifactId></dependency></dependencies></project>`;
    const uFrom = unclosedPom.indexOf("lom");
    const uTo = uFrom + 3;
    const uView = editor("/p/app/pom.xml", false, unclosedPom, uTo);
    const uComplete = uView.state.languageDataAt<(ctx: CompletionContext) => Promise<CompletionResult | null>>(
      "openideaCompletion",
      uTo,
    )[0]!;
    mavenDependencyCompletion.mockResolvedValueOnce({
      status: "ok",
      data: {
        from: uFrom,
        to: uTo,
        kind: "artifactId",
        options: [{ label: "lombok", detail: "org.projectlombok", groupId: "org.projectlombok", version: "1.18.38" }],
      },
    });
    applyOption(uView, (await uComplete(new CompletionContext(uView.state, uTo, false, uView)))!, "lombok");
    // Must not touch the following `<dependency>`'s `</artifactId>`!
    expect(uView.state.doc.toString()).toBe(
      `<project><dependencies><dependency><groupId>org.projectlombok</groupId><artifactId>lombok</dependency><dependency><artifactId>next</artifactId></dependency></dependencies></project>`,
    );

    // 4. CRLF `EditorState.lineSeparator.of("\r\n")` preserves line table integrity.
    const crlfDoc =
      "<project>\r\n  <dependencies>\r\n    <dependency>\r\n      <artifactId>lom</artifactId>\r\n    </dependency>\r\n  </dependencies>\r\n</project>";
    const cFrom = crlfDoc.indexOf("lom");
    const cTo = cFrom + 3;
    const cCtx = { doc: 7, path: "/p/app/pom.xml", language: "xml", uiMode: "XML", readOnly: false };
    const cView = new EditorView({
      parent: document.body,
      state: EditorState.create({
        doc: crlfDoc,
        selection: { anchor: cTo },
        extensions: [EditorState.lineSeparator.of("\r\n"), pomCompletionExtension(cCtx)],
      }),
    });
    views.push(cView);
    const cComplete = cView.state.languageDataAt<(ctx: CompletionContext) => Promise<CompletionResult | null>>(
      "openideaCompletion",
      cTo,
    )[0]!;
    mavenDependencyCompletion.mockResolvedValueOnce({
      status: "ok",
      data: {
        from: cFrom,
        to: cTo,
        kind: "artifactId",
        options: [{ label: "lombok", detail: "org.projectlombok", groupId: "org.projectlombok", version: "1.18.38" }],
      },
    });
    applyOption(cView, (await cComplete(new CompletionContext(cView.state, cTo, false, cView)))!, "lombok");
    expect(cView.state.doc.lines).toBe(9);
    for (let ln = 1; ln <= cView.state.doc.lines; ln++) {
      expect(cView.state.doc.line(ln).text).not.toContain("\n");
    }
  });

  it("does not trigger tag expansion when editing an existing opening tag name or linkedTags rename", async () => {
    mavenDependencyCompletion.mockResolvedValue({ status: "ok", data: null });
    const cases: [string, string][] = [
      ["<project><dependencies><dep|endency></dependency></dependencies></project>", "|"],
      ["<project><dependencies><dependency><gro|upId>org.example</groupId></dependency></dependencies></project>", "|"],
      ["<project><dependencies><dependency><sc|>compile</sc></dependency></dependencies></project>", "|"],
      ["<project><dependencies><dependency|>\n  <groupId>a</groupId>\n</dependency></dependencies></project>", "|"],
      ["<project><dependencies><dependency|>\n  <?xml-pi?>\n</dependency></dependencies></project>", "|"],
      ["<project><dependencies><dep|>\n  <groupId>a</groupId>\n</dependency></dependencies></project>", "|"],
      ["<project><dependencies><dependency><sc|></scope></dependency></dependencies></project>", "|"],
      ["<project><dependencies><dependency><|></></dependency></dependencies></project>", "|"],
      ["<project><dependencies><dependency><groupId|/></dependency></dependencies></project>", "|"],
    ];
    const results = await Promise.all(
      cases.map(([raw, marker]) => {
        const caret = raw.indexOf(marker);
        const doc = raw.replace(marker, "");
        const v = editor("/p/app/pom.xml", false, doc, caret);
        const src = v.state.languageDataAt<(ctx: CompletionContext) => Promise<CompletionResult | null>>(
          "openideaCompletion",
          caret,
        )[0]!;
        const embedded = v.state.languageDataAt<(s: EditorState, p: number) => boolean>(
          "openideaEmbeddedAt",
          caret,
        )[0]!;
        expect(embedded(v.state, caret), raw).toBe(false);
        return src(new CompletionContext(v.state, caret, false, v));
      }),
    );
    for (let i = 0; i < cases.length; i++) {
      expect(results[i], cases[i]![0]).toBeNull();
    }
  });
});
