import { CompletionContext } from "@codemirror/autocomplete";
import { EditorState } from "@codemirror/state";
import { beforeEach, describe, expect, it, vi } from "vitest";

const findFiles = vi.hoisted(() => vi.fn());
vi.mock("@/platform/ipc", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/platform/ipc")>()),
  call: (value: unknown) => value,
  commands: { findFiles },
}));

import { navigationEpoch } from "@/editor/navigationProviders";
import { forgetTemplates, resolveTemplate, templateCompletion, templateNameAt, templateNavigation } from "./templates";

/** `|` marks the caret inside the string. */
const at = (language: string, marked: string) =>
  templateNameAt(language, marked.replace("|", ""), marked.indexOf("|"))?.name ?? null;

describe("template names", () => {
  it.each([
    '{% extends "ba|se.html" %}',
    "{%- extends 'ba|se.html' -%}",
    '{% include "ba|se.html" ignore missing %}',
    '{% include ["a.html", "ba|se.html"] %}',
    '{% include narrow if small else "ba|se.html" %}',
    '{% import "ba|se.html" as forms %}',
    '{% from "ba|se.html" import field %}',
    '{% include [\n  "a.html",\n  "ba|se.html",\n] %}',
  ])("reads the tag %s", (text) => expect(at("jinja-html", text)).toBe("base.html"));

  it.each([
    'render_template("ba|se.html", title="x")',
    "flask.render_template(\n    'ba|se.html',\n)",
    'stream_template("ba|se.html")',
    'render_template(["a.html", "ba|se.html"])',
    'env.get_template("ba|se.html")',
    'templates.TemplateResponse("ba|se.html", {"request": request})',
    'templates.TemplateResponse(request, "ba|se.html")',
    'templates.TemplateResponse(request=request, name="ba|se.html")',
    'templates.TemplateResponse(request, template="ba|se.html")',
    'templates.TemplateResponse(request=request, template="ba|se.html")',
    'templates.TemplateResponse(request, name="ba|se.html")',
    'templates.TemplateResponse(request, name=["a.html", "ba|se.html"])',
    'templates.TemplateResponse(request=request, name=["a.html", "ba|se.html"])',
    'templates.TemplateResponse(request=request, name=("a.html", "ba|se.html"))',
    'templates.TemplateResponse(request=request, template=["a.html", "ba|se.html"])',
    'return render(request, "ba|se.html", {"products": products})',
    'shortcuts.render(self.request, template_name="ba|se.html")',
    'django.shortcuts.render(request, "ba|se.html")',
    'render(request, template="ba|se.html")',
    'render(request=request, template_name="ba|se.html")',
    'render(request, template_name=["a.html", "ba|se.html"])',
    'render(request, template_name = ["a.html", "ba|se.html"])',
    'render(request, template=["a.html", "ba|se.html"])',
    'render(request, template=("a.html", "ba|se.html"))',
    'render(request, ["a.html", "ba|se.html"])',
    'render_to_string("ba|se.html", {"order": order})',
    'loader.render_to_string(template_name="ba|se.html")',
    'render_to_string(template="ba|se.html")',
    'render_to_string(template_name=["a.html", "ba|se.html"])',
    'render_template(template_name="ba|se.html")',
    'render_template("a.html", template_name="ba|se.html")',
    'render_template(template_name_or_list=["a.html", "ba|se.html"])',
    'render_template(template_name_or_list=["ba|se.html", "a.html"])',
    'render_template(template_name_or_list=("a.html", "ba|se.html"))',
    'render_template(\n    template_name_or_list=["a.html", "ba|se.html"]\n)',
    'class ProductList(ListView):\n    template_name = "ba|se.html"',
    'class ProductList(ListView):\n    template_name: str = "ba|se.html"',
    'path("", TemplateView.as_view(template_name="ba|se.html"))',
    '@register.inclusion_tag("ba|se.html")\ndef results(poll):',
    '@register.inclusion_tag(\n    "ba|se.html",\n    takes_context=True,\n)',
    'register.inclusion_tag(filename="ba|se.html")(results)',
    'TemplateResponse(self.request, "ba|se.html", {})',
    'TemplateResponse(request=self.request, name="ba|se.html")',
    'TemplateResponse(request, template="ba|se.html")',
    'class ProductList(ListView):\n    template_name: str = "ba|se.html"',
    'template_name: Annotated[Optional[str], doc] = "ba|se.html"',
    'def page(request, template_name: str = "ba|se.html"):',
    'def page(\n    request,\n    template_name: "str" = "ba|se.html",\n):',
    'class Reset(PasswordResetView):\n    email_template_name = "ba|se.html"',
    'PasswordResetView.as_view(html_email_template_name="ba|se.html")',
    'form.save(subject_template_name="ba|se.html")',
    'class ProductAdmin(admin.ModelAdmin):\n    change_list_template = "ba|se.html"',
    'class ProductAdmin(admin.ModelAdmin):\n    delete_selected_confirmation_template: str = "ba|se.html"',
    'class Users(UserAdmin):\n    change_user_password_template = "ba|se.html"',
    'class Site(admin.AdminSite):\n    app_index_template = "ba|se.html"',
  ])("reads the call %s", (text) => expect(at("python", text)).toBe("base.html"));

  it.each([
    ["jinja-html", '<a href="ba|se.html">'],
    ["jinja-html", '{{ "ba|se.html" }}'],
    ["jinja-html", '{% set page = "ba|se.html" %}'],
    ["jinja-html", '{% include "a.html" if kind == "ba|se.html" %}'],
    ["jinja-html", '{% extends "a.html" %} <p title="ba|se.html">'],
    ["jinja-html", '{% from "a.html" import "ba|se.html" %}'],
    ["python", 'render_template("a.html", title="ba|se.html")'],
    ["python", 'my_render_template("ba|se.html")'],
    ["python", 'print("ba|se.html")'],
    ["python", 'render("ba|se.html")'],
    ["python", 'render(request, "a.html", {"page": "ba|se.html"})'],
    ["python", 'render(request, "a.html", {"template_name": "ba|se.html"})'],
    ["python", 'render(request, "a.html", title="ba|se.html")'],
    ["python", 'render(request, "a.html", username="ba|se.html")'],
    ["python", 'render(request, username="ba|se.html")'],
    ["python", 'render(request, my_template="ba|se.html")'],
    ["python", 'render_template("a.html", username="ba|se.html")'],
    ["python", 'render_template("a.html", username = "ba|se.html")'],
    ["python", 'render_template("a.html", filename="ba|se.html")'],
    ["python", 'render_template("a.html", my_template="ba|se.html")'],
    ["python", 'render_template("a.html", my_template_name="ba|se.html")'],
    ["python", 'render_template("a.html", template_name_extra="ba|se.html")'],
    ["python", 'render_template("a.html", username=["ba|se.html"])'],
    ["python", 'render_to_string("a.html", username="ba|se.html")'],
    ["python", 'templates.TemplateResponse(request=request, filename="ba|se.html")'],
    ["python", 'templates.TemplateResponse(request=request, filename = "ba|se.html")'],
    ["python", 'templates.TemplateResponse(request, username="ba|se.html")'],
    ["python", 'templates.TemplateResponse(request, filename=["ba|se.html"])'],
    ["python", 'my_TemplateResponse(request=request, template="ba|se.html")'],
    ["python", 'self.render(request, "ba|se.html")'],
    ["python", 'prerender(request, "ba|se.html")'],
    ["python", '@register.inclusion_tag("a.html", name="ba|se.html")'],
    ["python", '@register.simple_tag("ba|se.html")'],
    ["python", 'if template_name == "ba|se.html":'],
    ["python", 'if template_name: page = "ba|se.html"'],
    ["python", 'def page(template_name: str, title="ba|se.html"):'],
    ["python", 'def page(template_name: Optional[str], title="ba|se.html"):'],
    ["python", 'def page(template_name: str, title: Optional[str] = "ba|se.html"):'],
    ["python", 'template_name_suffix = "ba|se.html"'],
    ["python", 'template_name: str = Field(title="ba|se.html")'],
    ["python", 'my_template = "ba|se.html"'],
    ["python", 'reindex_template = "ba|se.html"'],
    ["python", 'TemplateResponse(self.request, "a.html", {"page": "ba|se.html"})'],
  ])("leaves other strings alone: %s %s", (language, text) => expect(at(language, text)).toBeNull());

  const files = [
    "/p/app/templates/base.html",
    "/p/app/templates/shop/item.html",
    "/p/app/shop/templates/base.html",
    "/p/other/templates/base.html",
    "/p/other/templates/only.html",
  ];

  it("resolves in the file's own templates folder first, then the closest", () => {
    expect(resolveTemplate("base.html", "/p/app/templates/shop/item.html", files)).toEqual([files[0]]);
    expect(resolveTemplate("base.html", "/p/app/shop/templates/x.html", files)).toEqual([files[2]]);
    expect(resolveTemplate("base.html", "/p/other/views.py", files)).toEqual([files[3]]);
    expect(resolveTemplate("base.html", "/p/app/views.py", files)).toEqual([files[0], files[2]]);
    expect(resolveTemplate("only.html", "/p/app/views.py", files)).toEqual([files[4]]);
    expect(resolveTemplate("shop/item.html", "/p/app/views.py", files)).toEqual([files[1]]);
    for (const name of ["", "item.html", "/base.html", "../templates/base.html", "missing.html"])
      expect(resolveTemplate(name, "/p/app/views.py", files)).toEqual([]);
  });

  describe("with the project's files", () => {
    beforeEach(() => {
      forgetTemplates();
      findFiles.mockReset();
      findFiles.mockResolvedValue(
        [...files, "/p/.venv/lib/templates/pkg.html", "/p/templates.py"].map((path) => ({ path })),
      );
    });

    it("navigates from the name's own range", async () => {
      const text = '{% extends "base.html" %}';
      const match = await templateNavigation("jinja-html", "/p/app/templates/shop/item.html", text, 14);
      expect(text.slice(match!.from, match!.to)).toBe("base.html");
      expect(match!.targets.map((t) => t.path)).toEqual([files[0]]);
      expect(await templateNavigation("jinja-html", "/p/a.html", '{% extends "no.html" %}', 14)).toBeNull();
    });

    it("completes each name once, without the file itself or installed packages", async () => {
      const doc = '{% include "sh';
      const result = await templateCompletion(
        "jinja-html",
        files[4]!,
      )(new CompletionContext(EditorState.create({ doc }), doc.length, true));
      expect(result!.from).toBe(doc.length - 2);
      expect(result!.options.map((o) => o.label)).toEqual(["base.html", "shop/item.html"]);
    });

    it("completes a name inside a keyword list", async () => {
      const doc = 'render_template(template_name_or_list=["a.html", "sh';
      const result = await templateCompletion(
        "python",
        files[4]!,
      )(new CompletionContext(EditorState.create({ doc }), doc.length, true));
      expect(result!.from).toBe(doc.length - 2);
      expect(result!.options.map((o) => o.label)).toEqual(["base.html", "shop/item.html"]);
    });

    it("ignores a keyword suffix argument", async () => {
      const doc = 'render_template("a.html", username="sh';
      expect(
        await templateCompletion(
          "python",
          files[4]!,
        )(new CompletionContext(EditorState.create({ doc }), doc.length, true)),
      ).toBeNull();
      expect(findFiles).not.toHaveBeenCalled();
    });

    it("leaves navigation alone when no template name was read", () => {
      const epoch = navigationEpoch();
      forgetTemplates();
      expect(navigationEpoch()).toBe(epoch);
    });

    it("invalidates navigation once the names were read, and reads them again", async () => {
      await templateNavigation("jinja-html", "/p/a.html", '{% extends "base.html" %}', 14);
      const epoch = navigationEpoch();
      forgetTemplates();
      expect(navigationEpoch()).toBe(epoch + 1);
      forgetTemplates();
      expect(navigationEpoch()).toBe(epoch + 1);
      await templateNavigation("jinja-html", "/p/a.html", '{% extends "base.html" %}', 14);
      expect(findFiles).toHaveBeenCalledTimes(2);
    });
  });
});
