import { afterEach, describe, expect, it, vi } from "vitest";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { contributedIntentions, type EditorDocContext } from "@/editor/api";
import { findLanguageDescription, loadSupport } from "@/editor/core/cm/languages";
import { appendGeneratedRequests } from "./generatedRequests";
import { springEditorExtension } from "./spring/editor";
import { requestUrlAt, urlIntentionExtension } from "./urlIntention";

vi.mock("./generatedRequests", () => ({ appendGeneratedRequests: vi.fn(async () => {}) }));

const MODES: Record<string, string> = {
  java: "Java",
  kotlin: "Kotlin",
  python: "Python",
  ruby: "Ruby",
  go: "Go",
  php: "PHP",
  swift: "Swift",
  typescript: "TypeScript",
  typescriptreact: "TSX",
  json: "JSON",
  yaml: "YAML",
  toml: "TOML",
  properties: "Properties files",
  dotenv: "Properties files",
  xml: "XML",
};

async function stateOf(text: string, language: string, extensions: (ctx: EditorDocContext) => unknown = () => []) {
  const support = await loadSupport(findLanguageDescription(MODES[language]!, "")!);
  const ctx: EditorDocContext = { doc: 1, path: "/p/f", language, uiMode: MODES[language]!, readOnly: false };
  return EditorState.create({
    doc: text.replace("|", ""),
    selection: { anchor: text.indexOf("|") },
    extensions: [support!, extensions(ctx) as never],
  });
}

/** The URL of the request for `text` with the caret at `|`; null when there is none. */
async function url(text: string, language: string): Promise<string | null> {
  const state = await stateOf(text, language);
  return requestUrlAt(state, state.selection.main.head, language);
}

describe("requestUrlAt", () => {
  it.each([
    ["java", 'class A { String u = "https://api.example.com/us|ers?page=2"; }'],
    ["kotlin", 'val u = "https://api.example.com/us|ers?page=2"'],
    ["python", 'u = "https://api.example.com/us|ers?page=2"'],
    ["ruby", "u = 'https://api.example.com/us|ers?page=2'"],
    ["go", 'package a\nvar u = "https://api.example.com/us|ers?page=2"'],
    ["php", "<?php $u = 'https://api.example.com/us|ers?page=2';"],
    ["swift", 'let u = "https://api.example.com/us|ers?page=2"'],
    ["typescript", "const u = `https://api.example.com/us|ers?page=2`;"],
    ["json", '{ "u": "https://api.example.com/us|ers?page=2" }'],
    ["yaml", "u: https://api.example.com/us|ers?page=2 # note"],
    ["yaml", 'u: "https://api.example.com/us|ers?page=2"'],
    ["toml", 'u = "https://api.example.com/us|ers?page=2"'],
    ["properties", "u=https://api.example.com/us|ers?page=2"],
    ["dotenv", "U=https://api.example.com/us|ers?page=2"],
  ])("finds the URL in %s: %s", async (language, text) => {
    expect(await url(text, language)).toBe("https://api.example.com/users?page=2");
  });

  it.each([
    ["java", "class A { // https://api.example.com/us|ers\n}"],
    ["python", "# https://api.example.com/us|ers"],
    ["yaml", "a: 1 # https://api.example.com/us|ers"],
    ["properties", "# https://api.example.com/us|ers"],
    ["xml", '<a xmlns="https://api.example.com/us|ers"/>'],
    ["json", '{ "u": "ftp://api.example.com/us|ers" }'],
    ["json", '{ "u": "https://|" }'],
    ["json", '{ "u": "https://a.example.com/x", "v|": 1 }'],
  ])("offers nothing in %s: %s", async (language, text) => {
    expect(await url(text, language)).toBeNull();
  });

  it("takes the URL at the caret, its ends included", async () => {
    const two = (caret: string) => url(`{ "u": "${caret}" }`, "json");
    expect(await two("|http://a.example.com/1 http://b.example.com/2")).toBe("http://a.example.com/1");
    expect(await two("http://a.example.com/1| http://b.example.com/2")).toBe("http://a.example.com/1");
    expect(await two("http://a.example.com/1 http://b.exa|mple.com/2")).toBe("http://b.example.com/2");
  });

  it("separates the URLs of a list", async () => {
    const list = (text: string) => url(text, "dotenv");
    expect(await list("O=https://a.exam|ple.com,https://b.example.com")).toBe("https://a.example.com");
    expect(await list("O=https://a.example.com;https://b.exam|ple.com")).toBe("https://b.example.com");
    expect(await list("O=https://a.example.com/log|in?next=https://b.example.com")).toBe(
      "https://a.example.com/login?next=https://b.example.com",
    );
  });

  it("writes interpolated names as variables", async () => {
    expect(await url("const u = `https://${ho|st}/users/${user.id}/posts`;", "typescript")).toBe(
      "https://{{host}}/users/{{user.id}}/posts",
    );
    expect(await url('u = f"https://a.example.com/us|ers/{user_id}"', "python")).toBe(
      "https://a.example.com/users/{{user_id}}",
    );
    expect(await url('u = "https://a.example.com/us|ers/#{id}"', "ruby")).toBe("https://a.example.com/users/{{id}}");
    expect(await url('{ "u": "https://a.example.com/us|ers/{{id}}" }', "json")).toBe(
      "https://a.example.com/users/{{id}}",
    );
  });

  it("reads each language's own interpolation", async () => {
    expect(await url('val u = "https://a.example.com/us|ers/$id/posts"', "kotlin")).toBe(
      "https://a.example.com/users/{{id}}/posts",
    );
    expect(await url('<?php $u = "https://a.example.com/us|ers/$id";', "php")).toBe(
      "https://a.example.com/users/{{id}}",
    );
    expect(await url("<?php $u = 'https://a.example.com/us|ers?$top=1';", "php")).toBe(
      "https://a.example.com/users?$top=1",
    );
    expect(await url('<?php $u = "https://a.example.com/us|ers/$user[id]";', "php")).toBeNull();
    expect(await url('<?php $u = "https://a.example.com/us|ers/$user->id";', "php")).toBeNull();
    expect(await url('const u = "https://a.example.com/us|ers?$top=1";', "typescript")).toBe(
      "https://a.example.com/users?$top=1",
    );
    expect(await url("U=https://$HOST/us|ers", "dotenv")).toBe("https://{{HOST}}/users");
    expect(await url('u = f"https://a.example.com/|#{section}"', "python")).toBe("https://a.example.com/#{{section}}");
    expect(await url("u: https://a.example.com/|${{github.sha}}/x", "yaml")).toBe(
      "https://a.example.com/{{github.sha}}/x",
    );
    expect(await url("const u = `https://a.example.com/Prod|ucts(${id})/x`;", "typescript")).toBe(
      "https://a.example.com/Products({{id}})/x",
    );
  });

  it.each([
    ["go", 'package a\nvar u = "https://a.example.com/us|ers/%d/posts"'],
    ["python", 'u = "https://a.example.com/us|ers/%(id)s"'],
    ["json", '{ "u": "https://a.example.com/us|ers/<id>/posts" }'],
    ["json", '{ "u": "https://a.example.com/c|af\\u00e9/x" }'],
    ["json", '{ "u": "https://a.example.com/x|\\u0020and more" }'],
    ["json", '{ "u": "https://a.example.com/x|?q=[a b]&c=1" }'],
  ])("offers nothing for a URL it can read only in part, in %s: %s", async (language, text) => {
    expect(await url(text, language)).toBeNull();
  });

  it("offers nothing when part of the URL is an expression", async () => {
    expect(await url("const u = `https://a.example.com/us|ers/${page + 1}/x`;", "typescript")).toBeNull();
    expect(await url('let u = "https://a.example.com/us|ers/\\(id)"', "swift")).toBeNull();
  });

  it("decodes the escapes of JSON, JSX and .properties", async () => {
    expect(await url('{ "u": "https:\\/\\/a.example.com\\/us|ers?a=1\\u0026b=2" }', "json")).toBe(
      "https://a.example.com/users?a=1&b=2",
    );
    expect(await url('const a = <a href="https://a.example.com/us|ers?a=1&amp;b=2" />;', "typescriptreact")).toBe(
      "https://a.example.com/users?a=1&b=2",
    );
    expect(await url("u=https\\://a.example.com/us|ers?a\\=1", "properties")).toBe("https://a.example.com/users?a=1");
  });

  it("ends the URL where the text goes on", async () => {
    const inString = (text: string) => url(`{ "u": "${text}" }`, "json");
    expect(await inString("See https://a.example.com/us|ers.")).toBe("https://a.example.com/users");
    expect(await inString("(https://a.example.com/us|ers)")).toBe("https://a.example.com/users");
    expect(await inString("https://a.example.com/us|ers\\n")).toBe("https://a.example.com/users");
    expect(await inString("https://a.example.com/Foo_(b|ar)")).toBe("https://a.example.com/Foo_(bar)");
    expect(await inString("https://a.example.com/us|ers?ids[]=1&filter[name]=x&only=[1,2]")).toBe(
      "https://a.example.com/users?ids[]=1&filter[name]=x&only=[1,2]",
    );
    expect(await inString("http://[::1]:8080/us|ers")).toBe("http://[::1]:8080/users");
  });
});

describe("Generate Request in HTTP Client", () => {
  let view: EditorView | null = null;
  afterEach(() => {
    view?.destroy();
    view = null;
    vi.mocked(appendGeneratedRequests).mockClear();
  });

  it("adds a GET request to the generated requests", async () => {
    view = new EditorView({
      state: await stateOf('{ "u": "https://a.example.com/us|ers" }', "json", urlIntentionExtension),
    });
    const [action] = contributedIntentions(view);
    expect(action?.label).toBe("Generate Request in HTTP Client");
    await action!.run();
    expect(appendGeneratedRequests).toHaveBeenCalledWith([
      "### GET https://a.example.com/users\nGET https://a.example.com/users\n",
    ]);
  });

  it("is offered once on a URL inside a Spring mapping's method", async () => {
    const source = (body: string) => `import org.springframework.web.bind.annotation.*;
@RestController
class Proxy {
    @GetMapping("/quote")
    String quote() { ${body} }
}
`;
    const offered = async (body: string) => {
      view?.destroy();
      view = new EditorView({
        state: await stateOf(source(body), "java", (ctx) => [springEditorExtension(ctx), urlIntentionExtension(ctx)]),
      });
      const actions = () => contributedIntentions(view!).map((a) => a.id);
      await vi.waitFor(() => expect(actions()).toContain("http.generateSpringControllerRequests"));
      return actions().filter((id) => /generate(?:Spring|Url)Request$/.test(id));
    };
    expect(await offered('return client.get("https://a.example.com/quo|te");')).toEqual(["http.generateUrlRequest"]);
    expect(await offered("ret|urn null;")).toEqual(["http.generateSpringRequest"]);
  });
});
