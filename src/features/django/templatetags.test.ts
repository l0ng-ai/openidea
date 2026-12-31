import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { _addEditor, _removeEditor, type TextEditorHandle } from "@/editor/api";
import { commands } from "@/platform/ipc";
import { forgetTemplateLibraries, parseTemplateLibrary, templateLibraries } from "./templatetags";

const findFiles = vi.spyOn(commands, "findFiles");
const fsReadTexts = vi.spyOn(commands, "fsReadTexts");
const fsReadText = vi.spyOn(commands, "fsReadText");

const ok = <T>(data: T) => Promise.resolve({ status: "ok" as const, data });
const sources = new Map<string, string>();
const handles: TextEditorHandle[] = [];

function serve(files: Record<string, string>) {
  sources.clear();
  for (const [path, text] of Object.entries(files)) sources.set(path, text);
  const paths = [...sources.keys()];
  findFiles.mockImplementation(() => ok(paths.map((path) => ({ path, relPath: path, score: 0, indices: [] }))));
  fsReadTexts.mockImplementation((requested: string[]) => ok(requested.map((path) => sources.get(path) ?? null)));
  fsReadText.mockImplementation((path: string) => {
    const text = sources.get(path);
    return text === undefined
      ? Promise.resolve({ status: "error" as const, error: { kind: "unknown", message: "missing" } as never })
      : ok(text);
  });
}

function openEditor(path: string, text: string): TextEditorHandle {
  const handle = {
    view: { state: { doc: { toString: () => text } } },
    ctx: { path, doc: 1, language: "python", uiMode: null, readOnly: false, virtual: false },
  } as unknown as TextEditorHandle;
  _addEditor(handle);
  handles.push(handle);
  return handle;
}

beforeEach(() => {
  forgetTemplateLibraries();
  sources.clear();
  findFiles.mockReset().mockResolvedValue({ status: "ok", data: [] });
  fsReadTexts.mockReset().mockResolvedValue({ status: "ok", data: [] });
  fsReadText.mockReset().mockRejectedValue(new Error("missing"));
});

afterEach(() => {
  for (const handle of handles.splice(0)) _removeEditor(handle);
  forgetTemplateLibraries();
});

describe("project Django template libraries", () => {
  it("leaves out the libraries the settings load into every template", async () => {
    const register = "register = template.Library()\n@register.filter\ndef price(value): ...\n";
    const settings = `TEMPLATES = [{"OPTIONS": {"builtins": ["shop.templatetags.shop_tags"]}}]\n`;
    serve({
      "/p/shop/templatetags/shop_tags.py": register,
      "/p/shop/templatetags/other.py": register,
      "/p/site/settings.py": settings,
    });
    const findFilesNamed = vi
      .spyOn(commands, "findFilesNamed")
      .mockImplementation((name) => ok(name === "settings.py" ? ["/p/site/settings.py"] : []));
    expect((await templateLibraries()).map((library) => library.name)).toEqual(["other"]);
    findFilesNamed.mockRestore();
  });

  it("finds modules and packages under templatetags, skips other files and unions same-named libraries", async () => {
    serve({
      "/p/app/templatetags/shop_tags.py": `from django import template
register = template.Library()

@register.tag
def money(parser, token): ...
@register.filter
def price(value): ...`,
      "/p/app/templatetags/extra/__init__.py": `from django import template
register = template.Library()

@register.filter
def init_filter(value): ...`,
      "/p/app/templatetags/extra/tags.py": `from django import template
register = template.Library()

@register.simple_tag
def extra_tag(): ...`,
      "/p/app1/templatetags/common.py": `from django import template
register = template.Library()

@register.tag
def common_tag(parser, token): ...`,
      "/p/app2/templatetags/common.py": `from django import template
register = template.Library()

@register.filter
def common_filter(value): ...`,
      "/p/app/templatetags/__init__.py": "",
      "/p/app/templatetags/notes.txt": "@register.filter\ndef ignored(value): ...",
      "/p/.venv/lib/python3.13/site-packages/pkg/templatetags/ignored.py": "@register.filter\ndef ignored(value): ...",
      "/p/app/node_modules/x/templatetags/ignored.py": "@register.filter\ndef ignored(value): ...",
      "/p/app/my_templatetags/other.py": "@register.filter\ndef ignored(value): ...",
    });
    const libraries = await templateLibraries();
    expect(libraries.map((library) => library.name).sort()).toEqual(["common", "extra", "shop_tags"]);
    const shop = libraries.find((library) => library.name === "shop_tags")!;
    expect(shop.path).toBe("/p/app/templatetags/shop_tags.py");
    expect([...shop.tags]).toEqual(["money"]);
    expect([...shop.filters]).toEqual(["price"]);
    const extra = libraries.find((library) => library.name === "extra")!;
    expect([...extra.tags].sort()).toEqual(["extra_tag"]);
    expect([...extra.filters].sort()).toEqual(["init_filter"]);
    const common = libraries.find((library) => library.name === "common")!;
    expect([...common.tags]).toEqual(["common_tag"]);
    expect([...common.filters]).toEqual(["common_filter"]);
    expect(findFiles).toHaveBeenCalledWith("templatetags/", 5000);
  });

  it("caches the scan, retries an empty result and forgets on request", async () => {
    findFiles.mockResolvedValue({ status: "ok", data: [] });
    expect(await templateLibraries()).toEqual([]);
    expect(findFiles).toHaveBeenCalledTimes(1);
    serve({ "/p/app/templatetags/shop.py": "@register.filter\ndef price(value): ..." });
    const libraries = await templateLibraries();
    expect(libraries.map((library) => library.name)).toEqual(["shop"]);
    expect([...libraries[0]!.filters]).toEqual(["price"]);
    expect(findFiles).toHaveBeenCalledTimes(2);
    await templateLibraries();
    expect(findFiles).toHaveBeenCalledTimes(2);
    forgetTemplateLibraries();
    await templateLibraries();
    expect(findFiles).toHaveBeenCalledTimes(3);
  });

  it("reads open editors before disk and falls back to single reads when the batch fails", async () => {
    serve({
      "/p/app/templatetags/open.py": "@register.filter\ndef disk_filter(value): ...",
      "/p/app/templatetags/disk.py": "@register.filter\ndef disk_only(value): ...",
    });
    openEditor("/p/app/templatetags/open.py", "@register.filter\ndef editor_filter(value): ...");
    fsReadTexts.mockImplementation(() =>
      Promise.resolve({ status: "error" as const, error: { kind: "unknown", message: "no batch" } as never }),
    );
    fsReadText.mockImplementation((path: string) =>
      path === "/p/app/templatetags/disk.py"
        ? ok("@register.filter\ndef single_filter(value): ...")
        : Promise.reject(new Error("missing")),
    );
    const libraries = await templateLibraries();
    expect(fsReadTexts).toHaveBeenCalledWith(["/p/app/templatetags/disk.py"]);
    const open = libraries.find((library) => library.name === "open")!;
    expect([...open.filters]).toEqual(["editor_filter"]);
    const disk = libraries.find((library) => library.name === "disk")!;
    expect([...disk.filters]).toEqual(["single_filter"]);
  });
});

describe("parseTemplateLibrary", () => {
  it("reads decorated registrations with literal and default names, aliases and other decorators", () => {
    const src = `from django import template
register = template.Library()
lib = Library()

@register.filter
def plain_filter(value):
    return value

@register.filter()
def parens_filter(value): ...

@register.filter("quoted_filter")
def named_filter(value): ...

@register.filter(name="kw_filter")
def kw_name_filter(value): ...

@other
@register.tag
def plain_tag(parser, token): ...

@register.tag("quoted_tag")
def quoted_tag_fn(parser, token): ...

@register.tag(name="kw_tag")
def kw_tag_fn(parser, token): ...

@lib.simple_tag
def aliased_simple(): ...

@register.simple_tag
def plain_simple(): ...

@register.simple_tag("simple_quoted")
def simple_fn(): ...

@register.simple_tag(name="simple_kw")
def simple_fn2(): ...

@register.simple_block_tag("block_quoted")
def block_fn(): ...

@register.simple_block_tag
def block_default(): ...

@register.inclusion_tag("shop/card.html")
def card(context): ...

@register.inclusion_tag("shop/card.html", takes_context=True)
def card_default(context): ...

@register.inclusion_tag(
    "shop/card.html",
    name="card_named",
)
def card_fn(context): ...

@some_decorator(1, 2)
@register.filter(
    name="multi_line",
)
@another_decorator
def multi(context): ...`;
    const { tags, filters } = parseTemplateLibrary(src);
    expect([...filters].sort()).toEqual(["kw_filter", "multi_line", "parens_filter", "plain_filter", "quoted_filter"]);
    expect([...tags].sort()).toEqual([
      "aliased_simple",
      "block_default",
      "block_quoted",
      "card",
      "card_default",
      "card_named",
      "kw_tag",
      "plain_simple",
      "plain_tag",
      "quoted_tag",
      "simple_kw",
      "simple_quoted",
    ]);
  });

  it("reads direct registrations, resolves local defs and skips dynamic shapes", () => {
    const src = `from django import template
register = template.Library()

def local_tag(parser, token): ...
def local_filter(value): ...
def tagged(parser, token): ...
def filtered(value): ...
def block_fn(): ...
async def async_tag(parser, token): ...

register.tag("direct_tag", local_tag)
register.filter("direct_filter", local_filter)
register.tag("direct_tag_other", imported_callable)
register.tag(local_tag)
register.filter(local_filter)
register.tag_function(tagged)
register.tag_function(async_tag)
register.filter_function(filtered)
register.simple_tag(local_tag)
register.simple_tag(local_tag, name="simple_direct")
register.simple_tag(local_tag, True, "simple_positional")
register.simple_block_tag(block_fn)
register.inclusion_tag("shop/card.html", local_tag)
register.inclusion_tag("shop/card.html", local_tag, name="incl_direct")
register.inclusion_tag("shop/card.html", local_tag, takes_context=True)
register.filter("only_name")
register.tag(dynamic_tag)
register.tag_function(unknown_fn)
register.filter(name=some_name, filter_func=local_filter)`;
    const { tags, filters } = parseTemplateLibrary(src);
    expect([...tags].sort()).toEqual([
      "async_tag",
      "block_fn",
      "direct_tag",
      "direct_tag_other",
      "incl_direct",
      "local_tag",
      "simple_direct",
      "simple_positional",
      "tagged",
    ]);
    expect([...filters].sort()).toEqual(["direct_filter", "filtered", "local_filter"]);
  });

  it("skips dynamic names, commented or quoted code and other aliases", () => {
    const src = `# @register.filter
# def commented(value): ...
"""
@register.filter
def in_string(value): ...
"""
other = Something()
@other.filter
def other_filter(value): ...

@register.filter(some_name)
def dynamic_positional(value): ...

@register.filter(name=f"prefix_{x}")
def dynamic_keyword(value): ...

@register.filter(name="")
def empty_name(value): ...

@register.inclusion_tag("tpl.html", name=some_name)
def dynamic_inclusion(context): ...

@register.inclusion_tag("tpl.html", name="")
def empty_inclusion(context): ...

@register.register
def not_a_library_method(parser, token): ...`;
    const { tags, filters } = parseTemplateLibrary(src);
    expect([...tags]).toEqual([]);
    expect([...filters]).toEqual([]);
  });
});
