import { CompletionContext, type CompletionResult } from "@codemirror/autocomplete";
import { EditorState } from "@codemirror/state";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { EditorDocContext } from "@/editor/api";

const ok = <T>(data: T) => Promise.resolve({ status: "ok" as const, data });
const ipc = vi.hoisted(() => ({ files: {} as Record<string, string> }));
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

const { forgetModels } = await import("./models");
const { META_OPTIONS, metaAt, metaCandidateAt, metaCompletion, metaCompletionExtension } = await import("./meta");

beforeEach(() => {
  forgetModels();
  ipc.files = {};
});

const complete = (doc: string, path = "/p/shop/models.py", offset = doc.length) => {
  const state = EditorState.create({ doc });
  return metaCompletion(path)(new CompletionContext(state, offset, true));
};

const labels = ["abstract", "app_label", "base_manager_name", "constraints", "db_table", "db_table_comment"];

describe("Django model Meta options", () => {
  it("offers the 23 writable Django 5.1 options with their value types", async () => {
    const doc = `from django.db import models

class Coffee(models.Model):
    class Meta:
        `;
    const result = await complete(doc);
    expect(result?.from).toBe(doc.length);
    expect(result?.validFor instanceof RegExp ? result.validFor.source : null).toBe("^\\w*$");
    expect(result?.options).toHaveLength(23);
    expect(result?.options.map((o) => o.label)).toEqual([
      ...labels,
      "db_tablespace",
      "default_manager_name",
      "default_permissions",
      "default_related_name",
      "get_latest_by",
      "indexes",
      "managed",
      "order_with_respect_to",
      "ordering",
      "permissions",
      "proxy",
      "required_db_features",
      "required_db_vendor",
      "select_on_save",
      "unique_together",
      "verbose_name",
      "verbose_name_plural",
    ]);
    expect(result?.options.map((o) => o.label)).not.toContain("label");
    expect(result?.options.map((o) => o.label)).not.toContain("label_lower");
    const details = Object.fromEntries(result!.options.map((o) => [o.label, o.detail]));
    expect(details).toEqual({
      abstract: "bool",
      app_label: "str",
      base_manager_name: "str",
      constraints: "list[BaseConstraint]",
      db_table: "str",
      db_table_comment: "str",
      db_tablespace: "str",
      default_manager_name: "str",
      default_permissions: "list[str]",
      default_related_name: "str",
      get_latest_by: "str | list[str]",
      indexes: "list[models.Index]",
      managed: "bool",
      order_with_respect_to: "str",
      ordering: "list[str]",
      permissions: "list[tuple[str, str]]",
      proxy: "bool",
      required_db_features: "list[str]",
      required_db_vendor: "str",
      select_on_save: "bool",
      unique_together: "list[tuple[str, ...]]",
      verbose_name: "str",
      verbose_name_plural: "str",
    });
    expect(result?.options.every((o) => o.type === "keyword" && o.boost === 50)).toBe(true);
    expect(META_OPTIONS.map((o) => o.label)).toEqual(result?.options.map((o) => o.label));
  });

  it("completes a partial option name in a model's Meta", async () => {
    const doc = `from django.db import models

class Coffee(models.Model):
    name = models.CharField(max_length=100)

    class Meta:
        ord`;
    const result = await complete(doc);
    expect(result?.from).toBe(doc.length - 3);
    expect(result?.options.map((o) => o.label)).toContain("ordering");
  });

  it("finds the option word and offset directly", () => {
    const doc = `from django.db import models\n\nclass Coffee(models.Model):\n    class Meta:\n        ord`;
    expect(metaAt(doc, doc.length, "/p/shop/models.py")).toEqual({ from: doc.length - 3, word: "ord" });
    expect(metaAt(doc, doc.length - 3, "/p/shop/models.py")).toEqual({ from: doc.length - 3, word: "" });
  });

  it("gates on a bare word inside a class Meta header", () => {
    const doc = (text: string) => EditorState.create({ doc: text }).doc;
    const at = (text: string, pos = text.length) => metaCandidateAt(doc(text), pos);
    const inside = [
      "from django.db import models\n\nclass Coffee(models.Model):\n    class Meta:\n        ord",
      "class Coffee(models.Model):\n    class Meta:\n        ",
      "class Coffee(models.Model):\n    class Meta(Base.Meta):\n        ord",
      "class Coffee(models.Model):\n    class Meta(\n        Base.Meta,\n    ):\n        ord",
      "class Plain:\n    class Meta:\n        ord",
      "class Coffee(models.Model):\n    class Meta:  # options\n        # note\n        ord",
      'class Coffee(models.Model):\n    class Meta:\n        """\nDoc at column 0.\n"""\n        ord',
    ];
    for (const text of inside) expect(at(text), text).toBe(true);
    const outside = [
      "",
      "ord",
      "def helper():\n    ord",
      "class Coffee:\n    ord",
      "class Coffee(models.Model):\n    class Meta:\n        ordering = ",
      "class Coffee(models.Model):\n    class Meta:\n        # ord",
    ];
    for (const text of outside) expect(at(text), text).toBe(false);
  });

  it("never rejects a position where a Meta context is found", () => {
    const docs = [
      `from django.db import models

class Coffee(models.Model):
    class Meta:
        ord`,
      `from django.db import models

class Coffee(models.Model):
    class Meta(
        Base.Meta,
    ):
        ver`,
      `from django.db import models

class Coffee(models.Model):
    class Meta:
        """
Doc at column 0.
"""
        ord`,
      `from django.db import models

class Coffee(models.Model):
    class Meta:
        verbose_name = """
if ready:
"""
        ord`,
      `from django.db import models

class Coffee(models.Model):
    class Meta:
        ordering = [
    "name",
        ]
        ord`,
    ];
    for (const text of docs) {
      const state = EditorState.create({ doc: text });
      for (let pos = 0; pos <= text.length; pos++) {
        if (!metaAt(text, pos, "/p/shop/models.py")) continue;
        expect(metaCandidateAt(state.doc, pos), `${text} at ${pos}`).toBe(true);
      }
    }
  });

  it("does not complete outside Meta in a large document", async () => {
    const filler = "value = 1\n".repeat(5000);
    const functionBody = `import os\n${filler}def helper():\n    ord`;
    expect(await complete(functionBody, "/p/shop/views.py")).toBeNull();
    const topLevel = `import os\n${filler}ord`;
    expect(await complete(topLevel, "/p/shop/views.py")).toBeNull();
  });

  it("still completes Meta options far down a large document", async () => {
    const filler = "value = 1\n".repeat(5000);
    const doc = `from django.db import models\n${filler}\nclass Coffee(models.Model):\n    class Meta:\n        ord`;
    const result = await complete(doc);
    expect(result?.from).toBe(doc.length - 3);
    expect(result?.options.map((o) => o.label)).toContain("ordering");
  });

  it("completes on an empty line and after a closed value", async () => {
    const empty = `from django.db import models\n\nclass Coffee(models.Model):\n    class Meta:\n        `;
    const atEmpty = await complete(empty);
    expect(atEmpty?.from).toBe(empty.length);
    expect(atEmpty?.options).toHaveLength(23);

    const closed = `from django.db import models

class Coffee(models.Model):
    class Meta:
        ordering = [
            "name",
        ]
        ver`;
    const after = await complete(closed);
    expect(after?.from).toBe(closed.length - 3);
    expect(after?.options.map((o) => o.label)).toEqual(expect.arrayContaining(["verbose_name", "verbose_name_plural"]));
  });

  it("reads inherited Meta and Django model import forms and aliases", async () => {
    const inherited = `from django.db import models

class Base(models.Model):
    class Meta:
        abstract = True

class Coffee(Base):
    class Meta(Base.Meta):
        db_t`;
    const result = await complete(inherited, "/p/shop/views.py");
    expect(result?.from).toBe(inherited.length - 4);
    expect(result?.options.map((o) => o.label)).toEqual(
      expect.arrayContaining(["db_table", "db_table_comment", "db_tablespace"]),
    );

    const variants = [
      `from django.db import models as m

class Coffee(m.Model):
    class Meta:
        ord`,
      `import django.db.models

class Coffee(django.db.models.Model):
    class Meta:
        ord`,
      `import django.db.models as dm

class Coffee(dm.Model):
    class Meta:
        ord`,
      `from django.db.models import Model

class Coffee(Model):
    class Meta:
        ord`,
      `from django.db.models import Model as BaseModel

class Coffee(BaseModel):
    class Meta:
        ord`,
    ];
    const results = await Promise.all(variants.map((doc) => complete(doc, "/p/shop/views.py")));
    for (const result of results) expect(result?.options.map((o) => o.label)).toContain("ordering");
  });

  it("does not complete for plain classes or Meta classes outside a model", async () => {
    const cases = [
      `from django.db import models

class Plain:
    class Meta:
        ord`,
      `from django.db import models

class Status(models.TextChoices):
    class Meta:
        ord`,
      `from django.db import models

class Meta:
    ord`,
      `from django.db import models

class Coffee(models.Model):
    def helper(self):
        class Meta:
            ord`,
      `class Plain:
    class Meta:
        ord`,
    ];
    const results = await Promise.all(cases.map((doc) => complete(doc, "/p/shop/views.py")));
    for (const result of results) expect(result).toBeNull();
    // A class in models.py is not a model merely by location: it needs a model base.
    expect(await complete(`class Plain:\n    class Meta:\n        ord`, "/p/shop/models.py")).toBeNull();
    expect(await complete(`class Plain(object):\n    class Meta:\n        ord`, "/p/shop/models.py")).toBeNull();
    const choices = `from django.db import models\n\nclass Status(models.TextChoices):\n    class Meta:\n        ord`;
    expect(await complete(choices, "/p/shop/models.py")).toBeNull();
  });

  it("stays quiet in strings and comments", async () => {
    const head = `from django.db import models\n\nclass Coffee(models.Model):\n    class Meta:\n`;
    const cases = [
      `${head}        """\n        ord`,
      `${head}        # ord`,
      `${head}        ordering = ["name"]  # ord`,
      `${head}        verbose_name = "ord`,
      `${head}        """Docstring.\n        ord\n        """`,
    ];
    const results = await Promise.all(cases.map((doc) => complete(doc)));
    for (const result of results) expect(result).toBeNull();
    const afterDoc = await complete(`${head}        """Docstring."""\n        ord`);
    expect(afterDoc?.options.map((o) => o.label)).toContain("ordering");
    const afterComment = await complete(`${head}        # note\n        ord`);
    expect(afterComment?.options.map((o) => o.label)).toContain("ordering");
  });

  it("does not complete after = or inside list and bracket values", async () => {
    const head = `from django.db import models\n\nclass Coffee(models.Model):\n    class Meta:\n`;
    const cases = [
      "        ordering = ",
      "        ordering = ord",
      "        ordering = [\n            ",
      '        ordering = [\n            "name",\n            ',
      "        constraints = [\n            models.UniqueConstraint(\n                ",
      "        ordering = \\\n            ",
    ];
    const results = await Promise.all(cases.map((tail) => complete(head + tail)));
    for (const result of results) expect(result).toBeNull();
  });

  it("recognizes classes in models.py and models packages, and project model bases", async () => {
    const local = `class Coffee(BaseModel):
    class Meta:
        ord`;
    expect((await complete(local, "/p/shop/models.py"))?.options.map((o) => o.label)).toContain("ordering");
    expect((await complete(local, "/p/shop/models/product.py"))?.options.map((o) => o.label)).toContain("ordering");
    expect(await complete(local, "/p/shop/views.py")).toBeNull();
  });

  it("recognizes a model whose base comes from another project models file", async () => {
    ipc.files = {
      "/p/shop/models.py": `from django.db import models\n\nclass Stamped(models.Model):\n    pass\n`,
    };
    const doc = `from shop.models import Stamped as Base

class Coffee(Base):
    class Meta:
        ord`;
    const result = await complete(doc, "/p/shop/api.py");
    expect(result?.from).toBe(doc.length - 3);
    expect(result?.options.map((o) => o.label)).toContain("ordering");
  });

  it("contributes completion only to editable Python documents", async () => {
    const doc = `from django.db import models\n\nclass Coffee(models.Model):\n    class Meta:\n        ord`;
    const context = (over: Partial<EditorDocContext> = {}) =>
      ({
        path: "/p/shop/views.py",
        language: "python",
        uiMode: null,
        virtual: false,
        readOnly: false,
        doc: 1,
        large: false,
        ...over,
      }) as EditorDocContext;
    const state = (over: Partial<EditorDocContext> = {}) =>
      EditorState.create({ doc, extensions: [metaCompletionExtension(context(over))] });
    expect(state().languageDataAt("openideaCompletion", doc.length)).toHaveLength(1);
    expect(state({ language: "javascript" }).languageDataAt("openideaCompletion", doc.length)).toEqual([]);
    expect(state({ language: "django-html" }).languageDataAt("openideaCompletion", doc.length)).toEqual([]);
    expect(state({ virtual: true }).languageDataAt("openideaCompletion", doc.length)).toEqual([]);
    expect(state({ readOnly: true }).languageDataAt("openideaCompletion", doc.length)).toEqual([]);

    const editable = state();
    const source = editable.languageDataAt<(ctx: CompletionContext) => Promise<CompletionResult | null>>(
      "openideaCompletion",
      doc.length,
    )[0]!;
    const result = await source(new CompletionContext(editable, doc.length, true));
    expect(result?.from).toBe(doc.length - 3);
    expect(result?.options.map((o) => o.label)).toContain("ordering");
  });
});
