import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EditorState, type Extension } from "@codemirror/state";
import { EditorView } from "@codemirror/view";

type FsChangedEvent = {
  created: string[];
  modified: string[];
  removed: string[];
};

const hoisted = vi.hoisted(() => ({
  navigation: [] as ((view: EditorView, offset: number) => Promise<{ targets: { path: string }[] } | null>)[],
  contributions: [] as { id: string; extensions: (ctx: unknown) => Extension }[],
  fsListeners: new Set<(event: FsChangedEvent) => void>(),
  files: new Map<string, string>(),
  readCalls: [] as string[],
  setFileDiagnostics: vi.fn(),
  projectRoot: "C:/repo/demo",
  docPath: "C:/repo/demo/src/main/resources/templates/index.html",
}));

vi.mock("@/editor/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/editor/api")>();
  return {
    ...actual,
    registerEditorContribution: (c: (typeof hoisted.contributions)[number]) => {
      hoisted.contributions.push(c);
      return () => {};
    },
    registerNavigationProvider: (provider: (typeof hoisted.navigation)[number]) => {
      hoisted.navigation.push(provider);
      return () => {};
    },
  };
});

vi.mock("@/editor/lsp/diagnostics", () => ({
  setFileDiagnostics: (...args: unknown[]) => hoisted.setFileDiagnostics(...args),
}));

vi.mock("@/editor/lsp/lsp", () => ({
  docOf: () => ({ path: hoisted.docPath, virtual: false }),
}));

vi.mock("@/platform/ipc", () => ({
  isTauri: () => true,
  commands: {
    fsReadText: (path: string) => path,
    fsReadDir: (path: string) => ({ dir: `${path}/` }),
  },
  call: async (path: string | { dir: string }) => {
    if (typeof path !== "string")
      return [...hoisted.files.keys()]
        .filter((file) => file.startsWith(path.dir) && !file.slice(path.dir.length).includes("/"))
        .map((file) => ({ kind: "file", name: file.slice(path.dir.length), path: file }));
    hoisted.readCalls.push(path);
    const content = hoisted.files.get(path);
    if (content === undefined) throw new Error(`ENOENT: ${path}`);
    return content;
  },
  onIdeEvent: (event: string, listener: (e: FsChangedEvent) => void) => {
    if (event === "fsChanged") hoisted.fsListeners.add(listener);
    return () => {
      if (event === "fsChanged") hoisted.fsListeners.delete(listener);
    };
  },
}));

vi.mock("@/platform/project", () => ({
  useProject: {
    getState: () => ({ project: { root: hoisted.projectRoot, folders: [{ root: hoisted.projectRoot }] } }),
  },
  projectFolder: () => ({ root: hoisted.projectRoot }),
}));

import { navigationEpoch } from "@/editor/navigationProviders";
import { activate } from "./index";

activate();
const contribution = hoisted.contributions.find((c) => c.id === "thymeleaf.unresolved")!;

function emitFsChanged(event: Partial<FsChangedEvent>) {
  const full: FsChangedEvent = {
    created: event.created ?? [],
    modified: event.modified ?? [],
    removed: event.removed ?? [],
  };
  for (const listener of hoisted.fsListeners) listener(full);
}

async function flushInspection() {
  await vi.advanceTimersByTimeAsync(700);
}

describe("thymeleaf unresolvedReferences", () => {
  const PATH = "C:/repo/demo/src/main/resources/templates/index.html";
  const views: EditorView[] = [];

  beforeEach(() => {
    vi.useFakeTimers();
    hoisted.files.clear();
    hoisted.readCalls.length = 0;
    hoisted.setFileDiagnostics.mockClear();
    hoisted.docPath = PATH;
  });

  afterEach(() => {
    while (views.length) views.pop()!.destroy();
    vi.useRealTimers();
  });

  function openTemplate(doc: string, path = PATH): EditorView {
    const view = new EditorView({
      state: EditorState.create({
        doc,
        extensions: [contribution.extensions({ path, virtual: false })],
      }),
    });
    views.push(view);
    return view;
  }

  it("ignores unrelated fsChanged created/removed/modified events outside templates and Spring config", async () => {
    openTemplate(`<div th:replace="~{fragments/missing :: header}"></div>`);
    await flushInspection();

    expect(hoisted.setFileDiagnostics).toHaveBeenCalledTimes(1);
    hoisted.readCalls.length = 0;
    hoisted.setFileDiagnostics.mockClear();

    // Unrelated workspace churn (build outputs, git locks, sibling dirs, static assets, own atomic save)
    emitFsChanged({
      created: [
        "C:/repo/demo/target/classes/App.class",
        "C:/repo/demo/.git/index.lock",
        "C:/repo/demo/src/main/resources-extra/templates/nav.html",
        "C:/repo/demo/src/main/resources/static/app.js",
        PATH,
      ],
      removed: ["C:/repo/demo/target/tmp.lock", PATH],
      modified: [
        "C:/repo/demo/src/main/resources-extra/application.yml",
        "C:/repo/demo/src/main/resources/static/app.js",
        PATH,
      ],
    });
    await flushInspection();

    expect(hoisted.readCalls).toEqual([]);
    expect(hoisted.setFileDiagnostics).not.toHaveBeenCalled();
  });

  it("rechecks when another template or Spring application config changes, without republishing identical diagnostics", async () => {
    openTemplate(`<div th:replace="~{fragments/nav :: menu}"></div>`);
    await flushInspection();

    expect(hoisted.setFileDiagnostics).toHaveBeenCalledTimes(1);
    expect(hoisted.setFileDiagnostics.mock.calls[0]![2]).toHaveLength(1);
    hoisted.setFileDiagnostics.mockClear();

    // Another unrelated template changes; diagnostics for fragments/nav stay identical, so do not republish.
    emitFsChanged({ created: ["C:/repo/demo/src/main/resources/templates/fragments/other.html"] });
    await flushInspection();
    expect(hoisted.setFileDiagnostics).not.toHaveBeenCalled();

    // Now the missing fragment template is created; diagnostics should clear.
    hoisted.files.set("C:/repo/demo/src/main/resources/templates/fragments/nav.html", `<nav th:fragment="menu"></nav>`);
    emitFsChanged({ created: ["C:/repo/demo/src/main/resources/templates/fragments/nav.html"] });
    await flushInspection();

    expect(hoisted.setFileDiagnostics).toHaveBeenCalledTimes(1);
    expect(hoisted.setFileDiagnostics.mock.calls[0]![2]).toEqual([]);
  });

  it("rechecks when Spring application.yml changes to set a custom template prefix", async () => {
    openTemplate(`<div th:replace="~{fragments/nav :: menu}"></div>`);
    await flushInspection();
    expect(hoisted.setFileDiagnostics).toHaveBeenCalledTimes(1);
    expect(hoisted.setFileDiagnostics.mock.calls[0]![2]).toHaveLength(1);
    hoisted.setFileDiagnostics.mockClear();

    hoisted.files.set(
      "C:/repo/demo/src/main/resources/application.yml",
      "spring:\r\n  thymeleaf:\r\n    prefix: classpath:/views/\r\n",
    );
    emitFsChanged({ modified: ["C:/repo/demo/src/main/resources/application.yml"] });
    await flushInspection();

    expect(hoisted.setFileDiagnostics).toHaveBeenCalledTimes(1);
    expect(hoisted.setFileDiagnostics.mock.calls[0]![2]).toEqual([]);
  });

  it("rechecks when a template under the custom prefix appears", async () => {
    const resources = "C:/repo/demo/src/main/resources";
    hoisted.files.set(`${resources}/application.properties`, "spring.thymeleaf.prefix=classpath:/views/\n");
    openTemplate(`<div th:replace="~{nav :: menu}"></div>`, `${resources}/views/index.html`);
    await flushInspection();
    expect(hoisted.setFileDiagnostics.mock.lastCall![2]).toHaveLength(1);

    hoisted.files.set(`${resources}/views/nav.html`, `<nav th:fragment="menu"></nav>`);
    emitFsChanged({ created: [`${resources}/views/nav.html`] });
    await flushInspection();
    expect(hoisted.setFileDiagnostics.mock.lastCall![2]).toEqual([]);
  });

  it("goes to templates and message keys from a template under a custom prefix", async () => {
    const resources = "C:/repo/demo/src/main/resources";
    hoisted.docPath = `${resources}/views/index.html`;
    hoisted.files.set(
      `${resources}/application.yml`,
      "spring:\n  thymeleaf:\n    prefix: classpath:/views/\n    suffix: .xhtml\n",
    );
    hoisted.files.set(`${resources}/views/nav.xhtml`, `<nav th:fragment="menu"></nav>`);
    hoisted.files.set(`${resources}/templates/nav.html`, `<nav th:fragment="menu"></nav>`);
    hoisted.files.set(`${resources}/templates/old.html`, "<p></p>");
    hoisted.files.set(`${resources}/messages.properties`, "home.title=Home\n");
    const doc = `<div th:replace="~{nav :: menu}" th:text="#{home.title}"></div><div th:replace="~{old}"></div><p th:insert="~{gone}"></p>`;
    const view = openTemplate(doc, hoisted.docPath);
    const go = async (word: string) =>
      (await hoisted.navigation[0]!(view, doc.indexOf(word)))?.targets.map((target) => target.path);
    expect(await go("nav")).toEqual([`${resources}/views/nav.xhtml`]);
    expect(await go("menu")).toEqual([`${resources}/views/nav.xhtml`]);
    expect(await go("home")).toEqual([`${resources}/messages.properties`]);
    // Another module or profile may use the default folder.
    expect(await go("old")).toEqual([`${resources}/templates/old.html`]);
    expect(await go("gone")).toBeUndefined();
  });

  it("goes to the fragment in the location that defines it, below a folder named templates", async () => {
    const resources = "C:/templates/demo/src/main/resources";
    hoisted.docPath = `${resources}/a/index.html`;
    hoisted.files.set(`${resources}/application.properties`, "spring.thymeleaf.prefix=classpath:/a/\n");
    hoisted.files.set(`${resources}/application-dev.yml`, "spring.thymeleaf.prefix: classpath:/b/\n");
    hoisted.files.set(`${resources}/a/nav.html`, "<p></p>");
    hoisted.files.set(`${resources}/b/nav.html`, `<nav th:fragment="menu"></nav>`);
    hoisted.files.set(`${resources}/templates/old.html`, "<p></p>");
    const doc = `<div th:replace="~{nav :: menu}"></div><div th:replace="~{old}"></div><p th:insert="~{gone}"></p>`;
    const view = openTemplate(doc, hoisted.docPath);
    const go = async (word: string) =>
      (await hoisted.navigation[0]!(view, doc.indexOf(word)))?.targets.map((target) => target.path);
    expect(await go("nav")).toEqual([`${resources}/a/nav.html`]);
    expect(await go("menu")).toEqual([`${resources}/b/nav.html`]);
    expect(await go("old")).toEqual([`${resources}/templates/old.html`]);
    // The profile may load templates from elsewhere.
    await flushInspection();
    expect(hoisted.setFileDiagnostics).not.toHaveBeenCalled();

    hoisted.files.delete(`${resources}/application-dev.yml`);
    emitFsChanged({ removed: [`${resources}/application-dev.yml`] });
    await flushInspection();
    expect(hoisted.setFileDiagnostics.mock.lastCall![2]).toHaveLength(1);
  });

  it("drops cached navigation when the application config changes", () => {
    const resources = "C:/repo/demo/src/main/resources";
    const before = navigationEpoch();
    emitFsChanged({ modified: [`${resources}/templates/a.html`, `${resources}/my-application.yml`] });
    expect(navigationEpoch()).toBe(before);
    emitFsChanged({ modified: [`${resources}/application.yml`] });
    expect(navigationEpoch()).toBe(before + 1);
  });

  it("goes to a message key in the bundles application.yml lists after other settings", async () => {
    const resources = "C:/repo/demo/src/main/resources";
    hoisted.files.set(
      `${resources}/application.yml`,
      "spring:\n  messages:\n    encoding: UTF-8\n    basename:\n      - i18n/web\n      - i18n/mail\n",
    );
    for (const name of ["messages", "i18n/web", "i18n/web_de", "i18n/mail", "i18n/other"])
      hoisted.files.set(`${resources}/${name}.properties`, "home.title=Home\n");
    const doc = `<h1 th:text="#{home.title}"></h1>`;
    const match = await hoisted.navigation[0]!(openTemplate(doc), doc.indexOf("home"));
    expect(match?.targets.map((target) => target.path)).toEqual([
      `${resources}/i18n/web.properties`,
      `${resources}/i18n/web_de.properties`,
      `${resources}/i18n/mail.properties`,
    ]);
  });
});
