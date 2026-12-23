import { describe, expect, it, vi } from "vitest";
import {
  type ApplicationConfig,
  fragmentDefinition,
  inBundle,
  messageBasenames,
  propertyDefinition,
  templatesRoot,
  thymeleafReferenceAt,
  thymeleafReferences,
  unresolvedThymeleafReferences,
} from "./references";

const at = (text: string, word: string, n = 0) => {
  let i = -1;
  for (let k = 0; k <= n; k++) i = text.indexOf(word, i + 1);
  return thymeleafReferenceAt(text, i + 1);
};

describe("thymeleafReferences", () => {
  it("finds fragment expressions with and without ~{}", () => {
    const text = `<div th:replace="~{fragments/nav :: menu(active='home')}"></div>
<div th:insert="fragments/footer :: footer"></div>
<div data-th-include="layout"></div>
<div th:with="x=\${cond} ? ~{:: local} : ~{this :: other}"></div>`;
    expect(at(text, "fragments/nav")).toMatchObject({ kind: "template", template: "fragments/nav" });
    expect(at(text, "menu")).toMatchObject({ kind: "fragment", template: "fragments/nav", fragment: "menu" });
    expect(at(text, "footer", 1)).toMatchObject({ kind: "fragment", template: "fragments/footer", fragment: "footer" });
    expect(at(text, "layout")).toMatchObject({ kind: "template", template: "layout" });
    expect(at(text, "local")).toMatchObject({ kind: "fragment", template: "", fragment: "local" });
    expect(at(text, "other")).toMatchObject({ kind: "fragment", template: "", fragment: "other" });
    const menu = thymeleafReferences(text).find((r) => r.kind === "fragment")!;
    expect(text.slice(menu.from, menu.to)).toBe("menu");
  });

  it("finds message keys in attributes and inline expressions", () => {
    const text = `<h1 th:text="#{home.title(\${user})}">x</h1><p>[[#{home.intro}]] [(#{raw-html})]</p>`;
    expect(at(text, "home.title")).toMatchObject({ kind: "message", key: "home.title" });
    expect(at(text, "home.intro")).toMatchObject({ kind: "message", key: "home.intro" });
    expect(at(text, "raw-html")).toMatchObject({ kind: "message", key: "raw-html" });
  });

  it("ignores expressions outside Thymeleaf attributes and dynamic template names", () => {
    expect(thymeleafReferences(`<p title="#{a}">~{b :: c}</p>`)).toEqual([]);
    expect(thymeleafReferences(`<div th:replace="\${view}"></div>`)).toEqual([]);
    expect(thymeleafReferences(`<div th:replace="~{\${view} :: main}"></div>`)).toEqual([]);
  });
});

describe("definitions", () => {
  it("finds a fragment by th:fragment, then by id", () => {
    const text = `<nav th:fragment="menu(active)">\n<footer data-th-fragment='footer'>\n<div id="side">`;
    expect(text.slice(fragmentDefinition(text, "menu")).startsWith("menu(")).toBe(true);
    expect(fragmentDefinition(text, "footer")).toBe(text.indexOf("footer'"));
    expect(fragmentDefinition(text, "side")).toBe(text.indexOf("side"));
    expect(fragmentDefinition(text, "men")).toBe(-1);
  });

  it("finds a property key", () => {
    const text = "# home\nhome.title=Welcome\n  home.intro : Hi\nhome.titles=x";
    expect(propertyDefinition(text, "home.title")).toBe(text.indexOf("home.title="));
    expect(propertyDefinition(text, "home.intro")).toBe(text.indexOf("home.intro"));
    expect(propertyDefinition(text, "home")).toBe(-1);
  });
});

describe("project layout", () => {
  const basenames = (properties: string, ...yaml: string[]) => messageBasenames({ properties, yaml });

  it("resolves the templates folder", () => {
    expect(templatesRoot("/p/web/src/main/resources/templates/fragments/nav.html")).toBe(
      "/p/web/src/main/resources/templates",
    );
    expect(templatesRoot("/p/templates/a/b.html")).toBe("/p/templates");
    expect(templatesRoot("/p/static/index.html")).toBeNull();
  });

  it("reads Spring's message basenames", () => {
    expect(basenames("", "")).toEqual(["messages"]);
    expect(basenames("spring.messages.basename=i18n.messages, classpath:labels\n")).toEqual([
      "i18n/messages",
      "labels",
    ]);
    expect(basenames("", "spring:\n  messages:\n    basename: i18n/messages\n")).toEqual(["i18n/messages"]);
    expect(basenames("", "spring:\r\n  messages:\r\n    basename: i18n/messages\r\n")).toEqual(["i18n/messages"]);
    expect(inBundle("messages_zh_CN.properties", "i18n/messages")).toBe(true);
    expect(inBundle("messages.properties", "messages")).toBe(true);
    expect(inBundle("messagesx.properties", "messages")).toBe(false);
  });

  it.each([
    ["other keys before it", "    encoding: UTF-8\n    cache-duration: 1h\n    basename: i18n/a"],
    ["comments and blank lines", "    # bundles\n\n    basename: i18n/a # main"],
    ["quotes and a comment", `    basename: "i18n/a" # main`],
    ["a nested key before it", "    extra:\n      basename: wrong\n    basename: i18n/a"],
  ])("reads a YAML basename with %s", (_, body) => {
    expect(basenames("", `spring:\n  messages: # i18n\n${body}\n    fallback-to-system-locale: false\n`)).toEqual([
      "i18n/a",
    ]);
  });

  it.each([
    ["an indented list", "    basename: # bundles\n      - i18n/a\n      # second\n      - 'i18n/b' # b"],
    ["a list at the key's indent", "    basename:\n    - i18n/a\n    - i18n/b"],
    ["an inline list", `    basename: [i18n/a, "i18n/b"] # both`],
    ["a quoted comma-separated value", `    basename: "i18n/a, i18n/b"`],
  ])("reads YAML basenames from %s", (_, body) => {
    expect(basenames("", `spring:\n  messages:\n${body}\n    encoding: UTF-8\n  mvc:\n    x:\n    - y\n`)).toEqual([
      "i18n/a",
      "i18n/b",
    ]);
  });

  it("reads dotted YAML keys and ignores a basename outside spring.messages", () => {
    expect(basenames("", "spring.messages:\n  encoding: UTF-8\n  basename: i18n/a\n")).toEqual(["i18n/a"]);
    expect(basenames("", "spring.messages.basename: i18n/a\n")).toEqual(["i18n/a"]);
    expect(basenames("", "app:\n  messages:\n    basename: other\n")).toEqual(["messages"]);
    expect(basenames("", "spring:\n  messages:\n    basename:\n    encoding: UTF-8\n")).toEqual(["messages"]);
  });

  it("takes the first YAML document and prefers application.properties", () => {
    const document = (base: string) => `spring:\n  messages:\n    basename: ${base}\n`;
    expect(basenames("", `${document("a")}---\n${document("b")}`, document("c"))).toEqual(["a"]);
    expect(basenames("", "spring.messages.basename: a\n---\nspring.messages.basename: b\n")).toEqual(["a"]);
    expect(basenames("", "server:\n  port: 1\n", document("c"))).toEqual(["c"]);
    expect(basenames("spring.messages.basename=p\n", document("a"))).toEqual(["p"]);
  });

  it("joins the continuation lines of a property", () => {
    expect(basenames("spring.messages.basename=i18n/a,\\\n    i18n/b\nx=y\n")).toEqual(["i18n/a", "i18n/b"]);
    expect(basenames("spring.messages.basename=\\\r\n  i18n/a, \\\r\n  i18n/b\r\nx=y\r\n")).toEqual([
      "i18n/a",
      "i18n/b",
    ]);
  });
});

describe("unresolvedThymeleafReferences", () => {
  const ROOT = "/p/src/main/resources/templates";
  const files: Record<string, string> = {
    [`${ROOT}/fragments/nav.html`]: `<nav th:fragment="menu(active)"></nav><div id="side"></div><title>x</title>`,
    [`${ROOT}/mail/order.v2.html`]: `<p th:ref="body"></p>`,
    [`${ROOT}/fragments/old.htm`]: `<nav th:fragment="menu"></nav>`,
    [`${ROOT}/mail/body.txt`]: `Hi`,
    [`${ROOT}/Page.HTML`]: `<p></p>`,
    ["/p/app/src/main/resources/templates/fragments/nav.html"]: `<nav th:fragment="menu"></nav>`,
  };
  const read = async (path: string) => files[path] ?? null;
  const check = async (
    text: string,
    application: ApplicationConfig = { properties: "", yaml: [] },
    path = `${ROOT}/index.html`,
    project = "/p",
  ) =>
    (await unresolvedThymeleafReferences(path, text, async () => application, project, read)).map((r) =>
      text.slice(r.from, r.to),
    );

  it("reports a missing template once and a fragment the template lacks", async () => {
    expect(await check(`<div th:replace="~{fragments/navx :: menu}"></div>`)).toEqual(["fragments/navx"]);
    expect(await check(`<div th:insert="fragments/nav :: menux"></div>`)).toEqual(["menux"]);
  });

  it("accepts fragments defined by th:fragment, id or tag name", async () => {
    expect(await check(`<div th:replace="~{fragments/nav :: menu('home')}"></div>`)).toEqual([]);
    expect(await check(`<div th:replace="~{fragments/nav :: side}"></div>`)).toEqual([]);
    expect(await check(`<div th:replace="~{fragments/nav :: title}"></div>`)).toEqual([]);
    expect(await check(`<div th:replace="~{mail/order.v2 :: body}"></div>`)).toEqual([]);
    expect(await check(`<div th:replace="~{fragments/old.htm :: menu}"></div>`)).toEqual([]);
    expect(await check(`<div th:replace="~{mail/body.txt}"></div><div th:replace="~{Page.HTML}"></div>`)).toEqual([]);
  });

  it("checks same-template selectors against the edited text", async () => {
    const text = `<p th:fragment="local"></p><div th:insert="~{:: local}"></div><div th:insert="~{this :: gone}"></div>`;
    expect(await check(text)).toEqual(["gone"]);
    const self = `<p th:fragment="item"></p><div th:insert="~{fragments/nav :: item}"></div>`;
    expect(await check(self, undefined, `${ROOT}/fragments/nav.html`)).toEqual([]);
  });

  it("skips the no-op token, expressions, relative names and comments", async () => {
    expect(await check(`<div th:insert="~{_}"></div>`)).toEqual([]);
    expect(await check(`<div th:replace="\${view}"></div><div th:replace="~{\${v} :: main}"></div>`)).toEqual([]);
    expect(await check(`<div th:replace="~{fragments/nav :: \${part}}"></div>`)).toEqual([]);
    expect(await check(`<div th:replace="~{../shared/nav}"></div>`)).toEqual([]);
    expect(await check(`<!-- <div th:replace="~{old :: x}"></div> -->`)).toEqual([]);
    expect(await check(`<div th:insert="~{fragments/nav :: salutation} ?: _"></div>`)).toEqual([]);
    expect(await check(`<div th:insert="~{common :: salutation}?:~{x}"></div>`)).toEqual(["x"]);
  });

  it("keeps a bare include diagnostic when a later expression has a fallback", async () => {
    const text = '<div th:include="missing :: header"></div><div th:insert="~{optional} ?: _"></div>';
    expect(await check(text)).toEqual(["missing"]);
    expect(at(text, "optional")).toMatchObject({ kind: "template", template: "optional" });
  });

  it.each(["acme:\n  thymeleaf: # private settings\n    prefix: local", "acme:\n  spring.thymeleaf.prefix: local"])(
    "keeps diagnostics for unrelated settings: %s",
    async (config) => {
      expect(await check('<div th:insert="~{missing}"></div>', { properties: "", yaml: [config] })).toEqual([
        "missing",
      ]);
    },
  );

  it("skips configuration reads for attributes without fragment references", async () => {
    const config = vi.fn(async () => ({ properties: "", yaml: [] }));
    const text = '<div th:abc="1" data-th-text="${name}"></div><script th:inline="javascript"></script>';
    expect(await unresolvedThymeleafReferences(`${ROOT}/index.html`, text, config, "/p", read)).toEqual([]);
    expect(config).not.toHaveBeenCalled();
  });

  it("keeps checking templates when a sibling Spring section sets a prefix", async () => {
    const application = [
      "spring:",
      "  thymeleaf:",
      "    mode: HTML",
      "    encoding: UTF-8",
      "    cache: false",
      "  mvc:",
      "    view:",
      "      prefix: /WEB-INF/views/",
    ].join("\n");
    expect(await check('<th:block th:include="include :: header" />', { properties: "", yaml: [application] })).toEqual(
      ["include"],
    );
  });

  it("reports nothing outside Spring's default template location", async () => {
    const text = `<div th:replace="~{missing}"></div>`;
    expect(await check(text)).toEqual(["missing"]);
    expect(await check(text, undefined, "/p/templates/index.html")).toEqual([]);
    expect(await check(text, { properties: "# spring.thymeleaf.prefix=classpath:/views/", yaml: [] })).toEqual([
      "missing",
    ]);
    // A nested module may take templates from another module: only fragments of existing templates count.
    const nested = `/p/app/src/main/resources/templates/index.html`;
    const refs = `${text}<div th:insert="~{fragments/nav :: menux}"></div>`;
    expect(await check(refs, undefined, nested)).toEqual(["menux"]);
    expect(await check(text, { properties: "spring.thymeleaf.prefix=classpath:/views/\n", yaml: [] })).toEqual([]);
    expect(await check(text, { properties: "spring.thymeleaf.prefix\r\n", yaml: [] })).toEqual([]);
    expect(
      await check(text, { properties: "", yaml: ["spring:\n  thymeleaf:\n    cache: false\n    suffix: .xhtml\n"] }),
    ).toEqual([]);
    expect(await check(text, { properties: "", yaml: ["spring.thymeleaf:\n  prefix: classpath:/views/\n"] })).toEqual(
      [],
    );
  });

  it("handles many unclosed inline tokens and HTML comments in linear time", async () => {
    const text = `<div th:replace="~{missing}"></div><script>${"[[x".repeat(4000)}${"[(y".repeat(4000)}</script>${"<!-- open ".repeat(4000)}`;
    const start = performance.now();
    expect(await check(text)).toEqual(["missing"]);
    expect(performance.now() - start).toBeLessThan(200);
  });
});
