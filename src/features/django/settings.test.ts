import { CompletionContext } from "@codemirror/autocomplete";
import { EditorState } from "@codemirror/state";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const ok = <T>(data: T) => Promise.resolve({ status: "ok" as const, data });
const ipc = vi.hoisted(() => ({ files: {} as Record<string, string>, invalidate: vi.fn() }));
vi.mock("@/editor/navigationProviders", () => ({ invalidateNavigationProviders: ipc.invalidate }));
vi.mock("@/platform/ipc", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  commands: {
    findFilesNamed: (name: string) => ok(Object.keys(ipc.files).filter((p) => p.endsWith(`/${name}`))),
    fsReadDir: (dir: string) => {
      const below = Object.keys(ipc.files).filter((p) => p.startsWith(`${dir}/`));
      const names = new Set(below.map((p) => p.slice(dir.length + 1).split("/")[0]!));
      return ok([...names].map((name) => ({ name, kind: `${dir}/${name}` in ipc.files ? "file" : "dir" })));
    },
    fsReadText: (path: string) => ok(ipc.files[path] ?? ""),
  },
}));

import { useProject } from "@/platform/project";

const {
  forgetSettings,
  isSettings,
  mentionsDjangoSettings,
  parseSettings,
  projectSettings,
  settingAccessAt,
  settingAccessIn,
  settingReferenceAt,
  settingReferenceIn,
  settingsCompletion,
  settingsNavigation,
  settingsNavigationIn,
  settingsQualifiers,
} = await import("./settings");

beforeEach(() => {
  forgetSettings();
  ipc.files = {};
  ipc.invalidate.mockClear();
  useProject.setState({ project: { root: "/p" } as never });
});

afterEach(() => {
  useProject.setState({ project: null });
});

describe("Django settings constants", () => {
  it("reads module-level assignments with their name ranges", () => {
    const text = `DEBUG = True
ALLOWED_HOSTS: list[str] = []
DATABASES = {
    "default": {},
}
if os.environ.get("CI"):
    CI = True
`;
    expect(parseSettings("/p/settings.py", text)).toEqual([
      { name: "DEBUG", path: "/p/settings.py", range: { start: { line: 0, col: 0 }, end: { line: 0, col: 5 } } },
      {
        name: "ALLOWED_HOSTS",
        path: "/p/settings.py",
        range: { start: { line: 1, col: 0 }, end: { line: 1, col: 13 } },
      },
      { name: "DATABASES", path: "/p/settings.py", range: { start: { line: 2, col: 0 }, end: { line: 2, col: 9 } } },
      { name: "CI", path: "/p/settings.py", range: { start: { line: 6, col: 4 }, end: { line: 6, col: 6 } } },
    ]);
  });

  it("skips comments, strings, def/class bodies and non-assignments", () => {
    const text = `"""Settings.
DEBUG = "not a setting"
"""
import os
DEBUG = True
ALLOWED_HOSTS: list[str] = ["localhost"]
SOME = dict(
    key = 1,
)
if os.environ.get("CI"):
    CI = True
# SECRET_KEY = "commented"
TEMPLATE = "INSTALLED_APPS = []"
__all__ = ["DEBUG"]
COUNT == 1
COUNT += 1
WALRUS := 1
a, b = 1, 2
from django.conf import settings
def helper(
    arg,
):
    INNER = 1
    def nested():
        DEEPER = 2
async def fetch():
    ASYNC_LOCAL = 3
class Config(
    Base,
):
    """
Doc at column 0.
"""
    FIELD = 1
    def method(self):
        LOCAL = 2
try:
    TRY_SETTING = 4
AFTER = 3
`;
    const names = parseSettings("/p/settings.py", text).map((d) => d.name);
    expect(names).toEqual(["DEBUG", "ALLOWED_HOSTS", "SOME", "CI", "TEMPLATE", "TRY_SETTING", "AFTER"]);
  });

  it("keeps repeated assignments of a name", () => {
    const found = parseSettings("/p/settings.py", "DEBUG = True\nDEBUG = False\n");
    expect(found.map((d) => [d.name, d.range.start.line])).toEqual([
      ["DEBUG", 0],
      ["DEBUG", 1],
    ]);
  });

  it("recognizes the imports of django.conf.settings", () => {
    expect([...settingsQualifiers(["from django.conf import settings"])]).toEqual(["settings"]);
    expect([...settingsQualifiers(["from django.conf import settings as s"])]).toEqual(["s"]);
    expect([...settingsQualifiers(["from django.conf import settings, urls"])]).toEqual(["settings"]);
    expect([...settingsQualifiers(["from django import conf"])]).toEqual(["conf.settings"]);
    expect([...settingsQualifiers(["from django import conf as c"])]).toEqual(["c.settings"]);
    expect([...settingsQualifiers(["import django.conf"])]).toEqual(["django.conf.settings"]);
    expect([...settingsQualifiers(["import django.conf as dc"])]).toEqual(["dc.settings"]);
    expect([...settingsQualifiers(["import os", "from django.conf import settings"])]).toEqual(["settings"]);
    expect([...settingsQualifiers(["from django.conf import urls"])]).toEqual([]);
  });

  it("gates on a top-level django.conf.settings import", () => {
    const doc = (text: string) => EditorState.create({ doc: text }).doc;
    const imports = [
      "from django.conf import settings",
      "from django.conf import settings as s",
      "from django.conf import settings, urls",
      "from django import conf",
      "from django import conf as c",
      "import django.conf",
      "import django.conf as dc",
      "import os\nfrom django.conf import settings",
      "from django.conf import (\n    settings,\n)",
      "from django import (\n    conf,\n)",
      "import os, django.conf as dc",
      "x = 1; from django.conf import settings",
    ];
    for (const text of imports) expect(mentionsDjangoSettings(doc(text)), text).toBe(true);
    const others = [
      "",
      "import os\nprint(1)",
      "from django.db import models",
      "# from django.conf import settings",
      "  # from django.conf import settings",
      'x = "from django.conf import settings"',
      '"""from django.conf import settings"""',
      '"""\nfrom django.conf import settings\n"""',
      "def helper():\n    from django.conf import settings",
      "class Config:\n    import django.conf",
      "\tfrom django import conf",
    ];
    for (const text of others) expect(mentionsDjangoSettings(doc(text)), text).toBe(false);
  });

  it("finds the settings attribute being typed", () => {
    const at = (text: string) => settingAccessAt(text, text.length);
    const basic = "from django.conf import settings\nsettings.DE";
    expect(at(basic)).toEqual({ qualifier: "settings", word: "DE", from: basic.length - 2 });
    const empty = "from django.conf import settings\nsettings.";
    expect(at(empty)).toEqual({ qualifier: "settings", word: "", from: empty.length });
    const assigned = "from django.conf import settings\nx = settings.DE";
    expect(at(assigned)).toEqual({ qualifier: "settings", word: "DE", from: assigned.length - 2 });
    const alias = "from django.conf import settings as s\ns.DE";
    expect(at(alias)).toEqual({ qualifier: "s", word: "DE", from: alias.length - 2 });
    const conf = "from django import conf\nconf.settings.";
    expect(at(conf)).toEqual({ qualifier: "conf.settings", word: "", from: conf.length });
    const django = "import django.conf\ndjango.conf.settings.DE";
    expect(at(django)).toEqual({ qualifier: "django.conf.settings", word: "DE", from: django.length - 2 });
    const dc = "import django.conf as dc\ndc.settings.DE";
    expect(at(dc)).toEqual({ qualifier: "dc.settings", word: "DE", from: dc.length - 2 });
    expect(at("settings.DE")).toBeNull();
    expect(at("from django.conf import settings\nobj.settings.DE")).toBeNull();
    expect(at("from django.conf import settings\nobj. settings.DE")).toBeNull();
    expect(at("from django.conf import settings\nmysettings.DE")).toBeNull();
    expect(at("from django.conf import settings\nsettings.foo.DE")).toBeNull();
    expect(at('from django.conf import settings\nx = "settings.DE')).toBeNull();
    expect(at("from django.conf import settings\n# settings.DE")).toBeNull();
  });

  it("finds the settings name under the offset", () => {
    const text = "from django.conf import settings\nprint(settings.DEBUG)";
    const at = text.indexOf("DEBUG");
    expect(settingReferenceAt(text, at)).toEqual({ name: "DEBUG", from: at, to: at + 5 });
    expect(settingReferenceAt(text, at + 2)).toEqual({ name: "DEBUG", from: at, to: at + 5 });
    expect(settingReferenceAt(text, at + 5)).toEqual({ name: "DEBUG", from: at, to: at + 5 });
    expect(settingReferenceAt(text, at - 1)).toBeNull();
    const alias = "from django.conf import settings as s\ns.DEBUG";
    expect(settingReferenceAt(alias, alias.indexOf("DEBUG") + 2)).toMatchObject({ name: "DEBUG" });
    const conf = "from django import conf\nconf.settings.DEBUG";
    expect(settingReferenceAt(conf, conf.indexOf("DEBUG") + 1)).toMatchObject({ name: "DEBUG" });
    const django = "import django.conf\ndjango.conf.settings.DEBUG";
    expect(settingReferenceAt(django, django.indexOf("DEBUG") + 1)).toMatchObject({ name: "DEBUG" });
    const str = 'from django.conf import settings\nx = "settings.DEBUG"';
    expect(settingReferenceAt(str, str.indexOf("DEBUG") + 1)).toBeNull();
    const comment = "from django.conf import settings\n# settings.DEBUG";
    expect(settingReferenceAt(comment, comment.indexOf("DEBUG") + 1)).toBeNull();
    const obj = "from django.conf import settings\nobj.settings.DEBUG";
    expect(settingReferenceAt(obj, obj.indexOf("DEBUG") + 1)).toBeNull();
    const spacedObj = "from django.conf import settings\nobj. settings.DEBUG";
    expect(settingReferenceAt(spacedObj, spacedObj.indexOf("DEBUG") + 1)).toBeNull();
    expect(settingReferenceAt("settings.DEBUG", 9)).toBeNull();
    expect(settingReferenceAt("from django.conf import settings\nsettings.DEBUG", 100)).toBeNull();
  });

  it("finds the settings attribute being typed in a document snapshot", () => {
    const basic = "from django.conf import settings\nsettings.DE";
    const basicDoc = EditorState.create({ doc: basic }).doc;
    expect(settingAccessIn(basicDoc, basic.length)).toEqual({
      qualifier: "settings",
      word: "DE",
      from: basic.length - 2,
    });
    const empty = "from django.conf import settings\nsettings.";
    const emptyDoc = EditorState.create({ doc: empty }).doc;
    expect(settingAccessIn(emptyDoc, empty.length)).toEqual({ qualifier: "settings", word: "", from: empty.length });
    const tabbed = "from\tdjango\timport\tconf\nconf.settings.DE";
    const tabbedDoc = EditorState.create({ doc: tabbed }).doc;
    expect(settingAccessIn(tabbedDoc, tabbed.length)).toEqual({
      qualifier: "conf.settings",
      word: "DE",
      from: tabbed.length - 2,
    });
    const noImport = "settings.DE";
    expect(settingAccessIn(EditorState.create({ doc: noImport }).doc, noImport.length)).toBeNull();
    const obj = "from django.conf import settings\nobj. settings.DE";
    expect(settingAccessIn(EditorState.create({ doc: obj }).doc, obj.length)).toBeNull();
  });

  it("finds the settings name under the offset in a document snapshot", () => {
    const text = "from django.conf import settings\nprint(settings.DEBUG)";
    const doc = EditorState.create({ doc: text }).doc;
    const at = text.indexOf("DEBUG");
    expect(settingReferenceIn(doc, at)).toEqual({ name: "DEBUG", from: at, to: at + 5 });
    expect(settingReferenceIn(doc, at + 2)).toEqual({ name: "DEBUG", from: at, to: at + 5 });
    expect(settingReferenceIn(doc, at + 5)).toEqual({ name: "DEBUG", from: at, to: at + 5 });
    expect(settingReferenceIn(doc, at - 1)).toBeNull();
    expect(settingReferenceIn(doc, 0)).toBeNull();
    expect(settingReferenceIn(doc, doc.length)).toBeNull();
    expect(settingReferenceIn(doc, -1)).toBeNull();
    expect(settingReferenceIn(doc, doc.length + 1)).toBeNull();
    const lineStart = "from django.conf import settings\nDEBUG";
    expect(settingReferenceIn(EditorState.create({ doc: lineStart }).doc, lineStart.length - 1)).toBeNull();
    const digits = "from django.conf import settings\nsettings.123";
    const digitDoc = EditorState.create({ doc: digits }).doc;
    expect(settingReferenceIn(digitDoc, digits.indexOf("2"))).toEqual({
      name: "123",
      from: digits.indexOf("123"),
      to: digits.indexOf("123") + 3,
    });
    const obj = "from django.conf import settings\nobj.settings.DEBUG";
    expect(settingReferenceIn(EditorState.create({ doc: obj }).doc, obj.indexOf("DEBUG") + 1)).toBeNull();
    const str = 'from django.conf import settings\nx = "settings.DEBUG"';
    expect(settingReferenceIn(EditorState.create({ doc: str }).doc, str.indexOf("DEBUG") + 1)).toBeNull();
  });
});

describe("project settings", () => {
  it("reads settings.py and settings packages, ignoring installed copies", async () => {
    ipc.files = {
      "/p/mysite/settings.py": `DEBUG = True\nSECRET_KEY = "x"\n`,
      "/p/mysite/settings/__init__.py": `from .base import *\n`,
      "/p/mysite/settings/base.py": `INSTALLED_APPS = []\nDEBUG = False\n`,
      "/p/mysite/settings/local/__init__.py": `CACHES = {}\n`,
      "/p/mysite/settings/local/prod.py": `ALLOWED_HOSTS = ["example.com"]\n`,
      "/p/.venv/lib/settings.py": `IGNORED = True\n`,
      "/p/.venv/lib/settings/__init__.py": `IGNORED_PKG = True\n`,
    };
    expect((await projectSettings()).map((d) => `${d.path}:${d.name}`)).toEqual([
      "/p/mysite/settings.py:DEBUG",
      "/p/mysite/settings.py:SECRET_KEY",
      "/p/mysite/settings/base.py:INSTALLED_APPS",
      "/p/mysite/settings/base.py:DEBUG",
      "/p/mysite/settings/local/__init__.py:CACHES",
      "/p/mysite/settings/local/prod.py:ALLOWED_HOSTS",
    ]);
  });

  it("completes constants after settings., deduplicating and sorting", async () => {
    ipc.files = {
      "/p/mysite/settings.py": `DEBUG = True\nSECRET_KEY = "x"\nALLOWED_HOSTS = []\n`,
      "/p/mysite/settings/__init__.py": "",
      "/p/mysite/settings/base.py": `DEBUG = False\nINSTALLED_APPS = []\n`,
    };
    const doc = "from django.conf import settings\nsettings.DE";
    const state = EditorState.create({ doc });
    const result = await settingsCompletion(new CompletionContext(state, state.doc.length, true));
    expect(result?.from).toBe(doc.length - 2);
    expect(result?.validFor instanceof RegExp ? result.validFor.source : null).toBe("^\\w*$");
    expect(result?.options.map((o) => o.label)).toEqual(["ALLOWED_HOSTS", "DEBUG", "INSTALLED_APPS", "SECRET_KEY"]);
    expect(result?.options.find((o) => o.label === "DEBUG")).toMatchObject({
      type: "constant",
      typeText: "mysite/settings.py",
      boost: 50,
    });
    expect(result?.options.find((o) => o.label === "INSTALLED_APPS")).toMatchObject({
      type: "constant",
      typeText: "mysite/settings/base.py",
      boost: 50,
    });
    const empty = EditorState.create({ doc: "from django.conf import settings\nsettings." });
    const afterDot = await settingsCompletion(new CompletionContext(empty, empty.doc.length, true));
    expect(afterDot?.from).toBe(empty.doc.length);
    expect(afterDot?.options.map((o) => o.label)).toEqual(result?.options.map((o) => o.label));
    const alias = EditorState.create({ doc: "from django.conf import settings as s\ns.DE" });
    const aliased = await settingsCompletion(new CompletionContext(alias, alias.doc.length, true));
    expect(aliased?.from).toBe(alias.doc.length - 2);
    expect(aliased?.options.map((o) => o.label)).toContain("DEBUG");
    const docs = [
      "from django import conf\nconf.settings.DE",
      "import django.conf\ndjango.conf.settings.DE",
      "import django.conf as dc\ndc.settings.DE",
    ];
    const results = await Promise.all(
      docs.map((text) => {
        const s = EditorState.create({ doc: text });
        return settingsCompletion(new CompletionContext(s, s.doc.length, true));
      }),
    );
    results.forEach((res, i) => expect(res?.from).toBe(docs[i]!.length - 2));
  });

  it("does not complete without the import, for other objects, or without settings files", async () => {
    ipc.files = { "/p/mysite/settings.py": `DEBUG = True\n` };
    const obj = EditorState.create({ doc: "from django.conf import settings\nobj.settings.DE" });
    expect(await settingsCompletion(new CompletionContext(obj, obj.doc.length, true))).toBeNull();
    const noImport = EditorState.create({ doc: "settings.DE" });
    expect(await settingsCompletion(new CompletionContext(noImport, noImport.doc.length, true))).toBeNull();
    const inString = EditorState.create({ doc: 'from django.conf import settings\nx = "settings.DE' });
    expect(await settingsCompletion(new CompletionContext(inString, inString.doc.length, true))).toBeNull();
    const inComment = EditorState.create({ doc: "from django.conf import settings\n# settings.DE" });
    expect(await settingsCompletion(new CompletionContext(inComment, inComment.doc.length, true))).toBeNull();
    ipc.files = {};
    forgetSettings();
    const state = EditorState.create({ doc: "from django.conf import settings\nsettings.DE" });
    expect(await settingsCompletion(new CompletionContext(state, state.doc.length, true))).toBeNull();
  });

  it("skips non-Django completions in large documents", async () => {
    ipc.files = { "/p/mysite/settings.py": `DEBUG = True\n` };
    const filler = "value = 1\n".repeat(5000);
    const attribute = `import os\n${filler}self.DE`;
    const attributeState = EditorState.create({ doc: attribute });
    expect(await settingsCompletion(new CompletionContext(attributeState, attribute.length, true))).toBeNull();
    const word = `import os\n${filler}DE`;
    const wordState = EditorState.create({ doc: word });
    expect(await settingsCompletion(new CompletionContext(wordState, word.length, true))).toBeNull();
    const django = `from django.conf import settings\n${filler}settings.DE`;
    const djangoState = EditorState.create({ doc: django });
    const result = await settingsCompletion(new CompletionContext(djangoState, django.length, true));
    expect(result?.from).toBe(django.length - 2);
    expect(result?.options.map((o) => o.label)).toContain("DEBUG");
  });

  it("navigates from settings.DEBUG to its assignments", async () => {
    ipc.files = {
      "/p/mysite/settings.py": `DEBUG = True\nSECRET_KEY = "x"\n`,
      "/p/mysite/settings/__init__.py": "",
      "/p/mysite/settings/base.py": `DEBUG = False\n`,
    };
    const text = "from django.conf import settings\nprint(settings.DEBUG)";
    const from = text.indexOf("DEBUG");
    const expected = [
      {
        path: "/p/mysite/settings.py",
        range: { start: { line: 0, col: 0 }, end: { line: 0, col: 5 } },
        name: "DEBUG",
      },
      {
        path: "/p/mysite/settings/base.py",
        range: { start: { line: 0, col: 0 }, end: { line: 0, col: 5 } },
        name: "DEBUG",
      },
    ];
    expect(await settingsNavigation(text, from + 2)).toEqual({ from, to: from + 5, targets: expected });
    expect(await settingsNavigation(text, from + 5)).toEqual({ from, to: from + 5, targets: expected });
    const alias = "from django.conf import settings as s\ns.DEBUG";
    expect(await settingsNavigation(alias, alias.indexOf("DEBUG") + 1)).toMatchObject({ targets: expected });
    const conf = "from django import conf\nconf.settings.DEBUG";
    expect(await settingsNavigation(conf, conf.indexOf("DEBUG") + 1)).toMatchObject({ targets: expected });
    const django = "import django.conf\ndjango.conf.settings.DEBUG";
    expect(await settingsNavigation(django, django.indexOf("DEBUG") + 1)).toMatchObject({ targets: expected });
    const dc = "import django.conf as dc\ndc.settings.DEBUG";
    expect(await settingsNavigation(dc, dc.indexOf("DEBUG") + 1)).toMatchObject({ targets: expected });
    const unknown = text.replace("DEBUG", "UNKNOWN");
    expect(await settingsNavigation(unknown, unknown.indexOf("UNKNOWN") + 1)).toBeNull();
    const str = 'from django.conf import settings\nx = "settings.DEBUG"';
    expect(await settingsNavigation(str, str.indexOf("DEBUG") + 1)).toBeNull();
    const comment = "from django.conf import settings\n# settings.DEBUG";
    expect(await settingsNavigation(comment, comment.indexOf("DEBUG") + 1)).toBeNull();
    const obj = "from django.conf import settings\nobj.settings.DEBUG";
    expect(await settingsNavigation(obj, obj.indexOf("DEBUG") + 1)).toBeNull();
    expect(await settingsNavigation("settings.DEBUG", 9)).toBeNull();
  });

  it("navigates from a document snapshot with edge offsets and varied import whitespace", async () => {
    ipc.files = { "/p/mysite/settings.py": `DEBUG = True\n` };
    const expected = [
      {
        path: "/p/mysite/settings.py",
        range: { start: { line: 0, col: 0 }, end: { line: 0, col: 5 } },
        name: "DEBUG",
      },
    ];
    const text = "from django.conf import settings\nprint(settings.DEBUG)";
    const doc = EditorState.create({ doc: text }).doc;
    const from = text.indexOf("DEBUG");
    expect(await settingsNavigationIn(doc, from)).toEqual({ from, to: from + 5, targets: expected });
    expect(await settingsNavigationIn(doc, from + 2)).toEqual({ from, to: from + 5, targets: expected });
    expect(await settingsNavigationIn(doc, from + 5)).toEqual({ from, to: from + 5, targets: expected });
    expect(await settingsNavigationIn(doc, from - 1)).toBeNull();
    expect(await settingsNavigationIn(doc, 0)).toBeNull();
    expect(await settingsNavigationIn(doc, doc.length)).toBeNull();
    expect(await settingsNavigationIn(doc, -1)).toBeNull();
    expect(await settingsNavigationIn(doc, doc.length + 1)).toBeNull();

    const imports = [
      "from  django  import  conf",
      "from\tdjango\timport\tconf",
      "from django\timport conf",
      "from django \\\n    import conf",
    ];
    const results = await Promise.all(
      imports.map(async (imported) => {
        const variant = `${imported}\nconf.settings.DEBUG`;
        expect([...settingsQualifiers(variant.split("\n"))], imported).toEqual(["conf.settings"]);
        const variantDoc = EditorState.create({ doc: variant }).doc;
        const at = variant.indexOf("DEBUG");
        expect(settingReferenceIn(variantDoc, at + 1), imported).toEqual({
          name: "DEBUG",
          from: at,
          to: at + "DEBUG".length,
        });
        return settingsNavigationIn(variantDoc, at + 1);
      }),
    );
    for (const [i, imported] of imports.entries()) {
      const at = `${imported}\nconf.settings.DEBUG`.indexOf("DEBUG");
      expect(results[i], imported).toEqual({ from: at, to: at + "DEBUG".length, targets: expected });
    }
  });

  it("skips non-Django navigation in large documents", async () => {
    ipc.files = { "/p/mysite/settings.py": `DEBUG = True\n` };
    const filler = "value = 1\n".repeat(5000);
    const attribute = `import os\n${filler}self.DE`;
    const attributeDoc = EditorState.create({ doc: attribute }).doc;
    expect(await settingsNavigationIn(attributeDoc, attribute.length)).toBeNull();
    const word = `import os\n${filler}DE`;
    const wordDoc = EditorState.create({ doc: word }).doc;
    expect(await settingsNavigationIn(wordDoc, word.length)).toBeNull();
    const django = `from django.conf import settings\n${filler}settings.DEBUG`;
    const djangoDoc = EditorState.create({ doc: django }).doc;
    const from = django.length - "DEBUG".length;
    expect(await settingsNavigationIn(djangoDoc, from + 2)).toEqual({
      from,
      to: from + "DEBUG".length,
      targets: [
        {
          path: "/p/mysite/settings.py",
          range: { start: { line: 0, col: 0 }, end: { line: 0, col: 5 } },
          name: "DEBUG",
        },
      ],
    });
  });

  it("asks the index again when it had no settings yet, and drops navigation's hits when settings change", async () => {
    ipc.files = {};
    expect(await projectSettings()).toEqual([]);
    await Promise.resolve();
    ipc.files = { "/p/mysite/settings.py": `DEBUG = True\n` };
    expect((await projectSettings()).map((d) => d.name)).toEqual(["DEBUG"]);
    // Until a settings file changes, the declarations read are kept.
    ipc.files = { "/p/mysite/settings.py": `SECRET_KEY = "x"\n` };
    expect((await projectSettings()).map((d) => d.name)).toEqual(["DEBUG"]);
    forgetSettings();
    expect(ipc.invalidate).toHaveBeenCalled();
    expect((await projectSettings()).map((d) => d.name)).toEqual(["SECRET_KEY"]);
  });

  it("leaves navigation alone when no settings were read", () => {
    // beforeEach already forgot any declarations and cleared the mock: this forget finds nothing used.
    forgetSettings();
    expect(ipc.invalidate).not.toHaveBeenCalled();
  });

  it("knows which changed files can change the settings", () => {
    expect(
      [
        "/p/mysite/settings.py",
        "/p/mysite/settings/base.py",
        "/p/mysite/settings/__init__.py",
        "/p/mysite/settings/local/prod.py",
        "/p/mysite/settings",
        "/p/mysite/settings/local",
        "/p/settings.py",
        "settings.py",
        "settings/base.py",
        "C:/p/mysite/settings.py",
      ].every(isSettings),
    ).toBe(true);
    expect(
      [
        "/p/mysite/views.py",
        "/p/mysite/models.py",
        "/p/mysite/settings_old.py",
        "/p/mysite/settings/base.txt",
        "/p/mysite/settings.py.bak",
      ].some(isSettings),
    ).toBe(false);
  });
});
