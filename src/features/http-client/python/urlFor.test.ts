import { CompletionContext } from "@codemirror/autocomplete";
import { EditorState } from "@codemirror/state";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { commands, emitLocalIdeEvent } from "@/platform/ipc";
import { ipcPath } from "@/platform/paths";
import { useProject } from "@/platform/project";
import { pythonRoutes, type PythonSource } from "./routes";
import { registerPythonEndpointProvider } from "./routeIndex";
import {
  isUrlForLanguage,
  projectFlaskEndpoints,
  urlForCompletion,
  urlForCompletionExtension,
  urlForNameAt,
  urlForNavigation,
} from "./urlFor";

const scanSources = vi.spyOn(commands, "pythonRouteSources");
const readText = vi.spyOn(commands, "fsReadText");

const source = (rel: string, text: string): PythonSource => ({ path: `/p/${rel}`, rel, text });
const flaskRoutes = (files: Record<string, string>) =>
  pythonRoutes(Object.entries(files).map(([rel, text]) => source(rel, text))).filter((r) => r.framework === "Flask");

const at = (text: string, needle: string) => {
  const from = text.indexOf(needle);
  const before = text.slice(0, from);
  return { line: before.split("\n").length - 1, col: from - (before.lastIndexOf("\n") + 1) };
};

let dispose: (() => void) | undefined;

beforeEach(() => {
  dispose = registerPythonEndpointProvider();
  useProject.setState({ project: { root: "/p", trusted: true } as never });
  scanSources.mockReset();
  readText.mockReset();
});

afterEach(() => {
  dispose?.();
  dispose = undefined;
  scanSources.mockReset();
  readText.mockReset();
  useProject.setState({ project: null });
});

const APP = `from flask import Flask
from views import bp
app = Flask(__name__)
app.register_blueprint(bp, url_prefix="/api")

@app.route("/")
def index(): ...

@app.route("/home", endpoint="home")
def home_view(): ...

@app.post("/login")
async def login(): ...

def custom(): ...
def view_func(): ...
app.add_url_rule("/custom", "custom_ep", custom)
app.add_url_rule("/view", view_func=view_func, endpoint="view_ep")
app.add_url_rule("/default", view_func=view_func)
app.add_url_rule("/none", view_func=view_func, endpoint=None)
`;

const VIEWS = `from flask import Blueprint
bp = Blueprint("admin", __name__)

@bp.route("/")
def index(): ...

@bp.get("/items")
def items(): ...

@bp.route("/named", endpoint="custom")
def named(): ...

def other(): ...
bp.add_url_rule("/other", "other_ep", other)
bp.add_url_rule("/default", view_func=other)
`;

describe("Flask endpoints", () => {
  it("reads app endpoints, endpoint overrides and add_url_rule", () => {
    expect(flaskRoutes({ "app.py": APP }).map((r) => r.endpoint)).toEqual([
      "index",
      "home",
      "login",
      "custom_ep",
      "view_ep",
      "view_func",
      "view_func",
    ]);
    const routes = flaskRoutes({ "app.py": APP });
    expect(routes[0]).toMatchObject({
      endpoint: "index",
      handler: "index",
      handlerLine: at(APP, "def index").line,
      handlerCol: at(APP, "def index").col + 4,
    });
    expect(routes[2]).toMatchObject({ endpoint: "login", handler: "login", handlerLine: at(APP, "def login").line });
    expect(routes[3]).toMatchObject({
      endpoint: "custom_ep",
      handler: "custom",
      handlerLine: at(APP, "def custom").line,
    });
    expect(routes[4]).toMatchObject({ endpoint: "view_ep", handler: "view_func" });
  });

  it("puts blueprint routes under the blueprint's name, also nested", () => {
    const routes = flaskRoutes({ "app.py": APP, "views.py": VIEWS });
    expect(routes.filter((r) => r.module === "views").map((r) => r.endpoint)).toEqual([
      "admin.index",
      "admin.items",
      "admin.custom",
      "admin.other_ep",
      "admin.other",
    ]);
    const nested = `from flask import Flask
from views import parent
app = Flask(__name__)
app.register_blueprint(parent, url_prefix="/p")
`;
    const views = `from flask import Blueprint
parent = Blueprint("parent", __name__)
child = Blueprint("child", __name__)
parent.register_blueprint(child, url_prefix="/child")

@child.route("/x")
def x(): ...
`;
    expect(flaskRoutes({ "app.py": nested, "views.py": views }).map((r) => r.endpoint)).toEqual(["parent.child.x"]);
    // A blueprint name given by keyword, or not a string at runtime, still works or is left out.
    const named = `from flask import Blueprint
bp = Blueprint(name="named", import_name=__name__)
@bp.route("/")
def index(): ...
`;
    expect(flaskRoutes({ "views.py": named }).map((r) => r.endpoint)).toEqual(["named.index"]);
    const dynamic = `from flask import Blueprint
bp = Blueprint(NAME, __name__)
@bp.route("/")
def index(): ...
`;
    expect(flaskRoutes({ "views.py": dynamic }).map((r) => r.endpoint)).toEqual([undefined]);
  });

  it("resolves endpoint constants, skips dynamic endpoints and ignores FastAPI", () => {
    const constants = `from flask import Flask
app = Flask(__name__)
HOME = "home"
@app.route("/", endpoint=HOME)
def index(): ...
@app.route("/other", endpoint=make_name())
def other(): ...
`;
    expect(flaskRoutes({ "app.py": constants }).map((r) => r.endpoint)).toEqual(["home", undefined]);
    const fastapi = `from fastapi import FastAPI
app = FastAPI()
@app.get("/x")
def x(): ...
`;
    expect(pythonRoutes([source("main.py", fastapi)]).map((r) => r.endpoint)).toEqual([undefined]);
  });

  it("keeps the handler position only for a view defined in the same file", () => {
    const routes = flaskRoutes({
      "app.py": `from flask import Flask
from views import imported
app = Flask(__name__)
def local(): ...
app.add_url_rule("/local", view_func=local)
app.add_url_rule("/imported", "imported", imported)
`,
    });
    expect(routes.find((r) => r.endpoint === "local")).toMatchObject({ handlerLine: 3, handlerCol: 4 });
    expect(routes.find((r) => r.endpoint === "imported")).toMatchObject({ handler: "imported" });
    expect(routes.find((r) => r.endpoint === "imported")?.handlerLine).toBeUndefined();
  });
});

const endpointsOf = () => projectFlaskEndpoints().then((endpoints) => endpoints.map((e) => `${e.name} ${e.rel}`));

const scan = (files: Record<string, string>) =>
  scanSources.mockResolvedValue({
    status: "ok",
    data: Object.entries(files).map(([rel, text]) => ({ path: ipcPath(`/p/${rel}`), text })),
  });

describe("url_for completion and navigation", () => {
  beforeEach(() => {
    scan({ "app.py": APP, "views.py": VIEWS });
  });

  const complete = async (doc: string) => {
    const state = EditorState.create({ doc });
    return urlForCompletion(new CompletionContext(state, state.doc.length, true));
  };

  it("completes project endpoints in url_for()", async () => {
    const result = await complete('url_for("');
    expect(result?.from).toBe(9);
    expect(result?.validFor).toEqual(/^[\w.-]*$/);
    expect(result?.options.map((o) => o.label)).toEqual([
      "index",
      "home",
      "login",
      "custom_ep",
      "view_ep",
      "view_func",
      "admin.index",
      "admin.items",
      "admin.custom",
      "admin.other_ep",
      "admin.other",
    ]);
    expect(result?.options[0]).toMatchObject({ type: "constant", typeText: "app.py", boost: 50 });
    const keyword = await complete('url_for(endpoint="ad');
    expect(keyword?.from).toBe(18);
    expect(keyword?.options.map((o) => o.label)).toContain("admin.items");
  });

  it("ignores other calls, other arguments and unrelated url_for calls", async () => {
    expect(await complete('render_template("')).toBeNull();
    expect(await complete('url_for("x", next="')).toBeNull();
    expect(await complete('my.url_for("')).toBeNull();
    expect(await complete('not_url_for("')).toBeNull();
    expect(await complete("url_for(")).toBeNull();
    expect(await complete('url_for("x") + "')).toBeNull();
  });

  it("finds the endpoint string in url_for calls", () => {
    const line = '    return url_for("admin.items", next="/")';
    expect(urlForNameAt(line, line.indexOf("items") + 2)).toEqual({
      name: "admin.items",
      from: 20,
      to: 31,
    });
    expect(urlForNameAt('url_for(\n    "admin.items",\n)', 20)).toMatchObject({ name: "admin.items" });
    expect(urlForNameAt('url_for(endpoint="admin.items")', 25)).toMatchObject({ name: "admin.items" });
    expect(urlForNameAt('flask.url_for("admin.items")', 17)).toMatchObject({ name: "admin.items" });
    expect(urlForNameAt('redirect(url_for("admin.items"))', 22)).toMatchObject({ name: "admin.items" });
    expect(urlForNameAt('my.url_for("admin.items")', 16)).toBeNull();
    expect(urlForNameAt('url_for("x", next="admin.items")', 23)).toBeNull();
    expect(urlForNameAt('render_template("admin.items")', 20)).toBeNull();
  });

  it("navigates to the view definition, including a blueprint's", async () => {
    const text = `from flask import url_for\n\nurl = url_for("admin.items")`;
    const match = await urlForNavigation(text.slice(4), 4, text.indexOf("items"));
    expect(match).toMatchObject({
      from: text.indexOf("admin.items"),
      to: text.indexOf("admin.items") + "admin.items".length,
      targets: [
        {
          path: "/p/views.py",
          name: "admin.items",
          range: {
            start: { line: at(VIEWS, "def items").line, col: at(VIEWS, "def items").col + 4 },
            end: { line: at(VIEWS, "def items").line, col: at(VIEWS, "def items").col + 4 + "items".length },
          },
        },
      ],
    });
    expect(await urlForNavigation('url_for("missing")', 0, 12)).toBeNull();
    expect(await urlForNavigation("url_for(make_name())", 0, 12)).toBeNull();
  });

  it("completes endpoints in Jinja url_for expressions and tags", async () => {
    const docs = [
      "{{ url_for('",
      '{% set u = url_for("',
      "{{ url_for(\n  '",
      "{{ url_for(endpoint='",
      `<a href="{{ url_for('`,
    ];
    const results = await Promise.all(docs.map(complete));
    expect(results.map((r) => r?.from)).toEqual(docs.map((doc) => doc.length));
    for (const result of results) expect(result?.options.map((o) => o.label)).toContain("admin.items");
    const partial = '{% set u = url_for("ad';
    const result = await complete(partial);
    expect(result?.from).toBe(partial.length - 2);
    expect(result?.options.map((o) => o.label)).toContain("admin.items");
  });

  it("ignores Jinja text that is not a url_for endpoint", async () => {
    expect(await complete('{% if endpoint == "ad')).toBeNull();
    expect(await complete('{% if "ad')).toBeNull();
    expect(await complete('{{ "ad')).toBeNull();
    expect(await complete("admin.items")).toBeNull();
  });

  it("finds the endpoint string in Jinja url_for calls", () => {
    const tag = "{{ url_for('admin.items') }}";
    expect(urlForNameAt(tag, tag.indexOf("items"))).toMatchObject({ name: "admin.items" });
    const set = '{% set u = url_for("admin.items") %}';
    expect(urlForNameAt(set, set.indexOf("items"))).toMatchObject({ name: "admin.items" });
    const broken = "{{ url_for(\n  'index') }}";
    expect(urlForNameAt(broken, broken.indexOf("index"))).toMatchObject({ name: "index" });
    const keyword = "{{ url_for(endpoint='admin.items') }}";
    expect(urlForNameAt(keyword, keyword.indexOf("items"))).toMatchObject({ name: "admin.items" });
    const html = `<a href="{{ url_for('admin.items') }}">`;
    expect(urlForNameAt(html, html.indexOf("items"))).toMatchObject({ name: "admin.items" });
    const condition = '{% if endpoint == "admin.items" %}';
    expect(urlForNameAt(condition, condition.indexOf("items"))).toBeNull();
    const literal = '{{ "admin.items" }}';
    expect(urlForNameAt(literal, literal.indexOf("items"))).toBeNull();
    expect(urlForNameAt("admin.items", 4)).toBeNull();
  });

  it("navigates from Jinja url_for calls to the view definition", async () => {
    const tag = "{{ url_for('admin.items') }}";
    const base = 3;
    const fromTag = await urlForNavigation(tag.slice(base), base, tag.indexOf("items"));
    expect(fromTag).toMatchObject({
      from: tag.indexOf("admin.items"),
      to: tag.indexOf("admin.items") + "admin.items".length,
      targets: [{ path: "/p/views.py", name: "admin.items" }],
    });
    const set = '{% set u = url_for("admin.items") %}';
    const fromSet = await urlForNavigation(set, 0, set.indexOf("items"));
    expect(fromSet).toMatchObject({
      from: set.indexOf("admin.items"),
      to: set.indexOf("admin.items") + "admin.items".length,
      targets: [{ path: "/p/views.py", name: "admin.items" }],
    });
    const broken = "{{ url_for(\n  'index') }}";
    const fromBroken = await urlForNavigation(broken, 0, broken.indexOf("index"));
    expect(fromBroken).toMatchObject({
      from: broken.indexOf("index"),
      to: broken.indexOf("index") + "index".length,
      targets: [{ path: "/p/app.py", name: "index" }],
    });
    const keyword = "{{ url_for(endpoint='admin.items') }}";
    const fromKeyword = await urlForNavigation(keyword, 0, keyword.indexOf("items"));
    expect(fromKeyword).toMatchObject({
      from: keyword.indexOf("admin.items"),
      to: keyword.indexOf("admin.items") + "admin.items".length,
      targets: [{ path: "/p/views.py", name: "admin.items" }],
    });
    const condition = '{% if endpoint == "admin.items" %}';
    expect(await urlForNavigation(condition, 0, condition.indexOf("items"))).toBeNull();
  });

  it("completes and navigates for an endpoint from add_url_rule", async () => {
    scan({
      "app.py": `from flask import Flask
app = Flask(__name__)
def local(): ...
app.add_url_rule("/local", "local_ep", local)
`,
    });
    expect(await endpointsOf()).toEqual(["local_ep app.py"]);
    const match = await urlForNavigation('url_for("local_ep")', 0, 11);
    expect(match?.targets).toMatchObject([{ path: "/p/app.py", range: { start: { line: 2, col: 4 } } }]);
  });

  it("reads the routes again after a Python file changes", async () => {
    expect(await endpointsOf()).toEqual([
      "index app.py",
      "home app.py",
      "login app.py",
      "custom_ep app.py",
      "view_ep app.py",
      "view_func app.py",
      "admin.index views.py",
      "admin.items views.py",
      "admin.custom views.py",
      "admin.other_ep views.py",
      "admin.other views.py",
    ]);
    readText.mockResolvedValue({
      status: "ok",
      data: `from flask import Flask\napp = Flask(__name__)\n@app.route("/new")\ndef new_view(): ...\n`,
    });
    emitLocalIdeEvent({
      type: "fsChanged",
      created: [],
      modified: [ipcPath("/p/app.py")],
      removed: [],
    });
    expect(await endpointsOf()).toEqual([
      "new_view app.py",
      "admin.index views.py",
      "admin.items views.py",
      "admin.custom views.py",
      "admin.other_ep views.py",
      "admin.other views.py",
    ]);
    expect(scanSources).toHaveBeenCalledTimes(1);
  });

  it("returns no endpoints without a project, and only contributes in editable Python and Jinja", async () => {
    useProject.setState({ project: null });
    expect(await projectFlaskEndpoints()).toEqual([]);
    const doc = { doc: 1, path: "/p/app.py", language: "python", uiMode: "Python", readOnly: false, virtual: false };
    for (const language of ["python", "jinja", "jinja-html"]) {
      expect(urlForCompletionExtension({ ...doc, language })).not.toEqual([]);
      expect(urlForCompletionExtension({ ...doc, language, readOnly: true })).toEqual([]);
      expect(urlForCompletionExtension({ ...doc, language, virtual: true })).toEqual([]);
      expect(isUrlForLanguage(language)).toBe(true);
    }
    expect(urlForCompletionExtension({ ...doc, language: "javascript" })).toEqual([]);
    expect(urlForCompletionExtension({ ...doc, language: "django-html" })).toEqual([]);
    expect(isUrlForLanguage("javascript")).toBe(false);
    expect(isUrlForLanguage("django-html")).toBe(false);
  });
});
