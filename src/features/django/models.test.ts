import { CompletionContext } from "@codemirror/autocomplete";
import { EditorState } from "@codemirror/state";
import { beforeEach, describe, expect, it, vi } from "vitest";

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
    fsReadText: (path: string) => ok(ipc.files[path]),
  },
}));

const { forgetModels, isModels, lookupAt, lookupCompletion, lookupOptions, modelFields, parseModels, projectModels } =
  await import("./models");

const SHOP = `from django.db import models


class Stamped(models.Model):
    created = models.DateTimeField(auto_now_add=True)
    owner = models.ForeignKey("blog.Author", related_name="%(class)s_items", on_delete=models.CASCADE)

    class Meta:
        abstract = True


class Category(Stamped):
    name = models.CharField(max_length=50)
# a comment at column 0 doesn't end the class
    parent = models.ForeignKey(
        "self",
        null=True,
        on_delete=models.CASCADE,
    )


class Coffee(Stamped):
    name: str = models.CharField(max_length=100)
    price = models.DecimalField(max_digits=6, decimal_places=2)
    category = models.ForeignKey(Category, related_name="coffees", on_delete=models.CASCADE)
    tags = models.ManyToManyField("Tag", related_name="+")
    roaster = models.ForeignKey("blog.Author", related_query_name="roasted", on_delete=models.CASCADE)


class Tag(models.Model):
  label = models.CharField(max_length=10)
`;
const BLOG = `from django.db import models


class Author(models.Model):
    name = models.CharField(max_length=50)


class Tag(models.Model):
    slug = models.SlugField()
`;

const fields = modelFields([...parseModels(SHOP, "shop"), ...parseModels(BLOG, "blog")]);
const labels = (key: string, path: string[]) => lookupOptions(fields, key, path).map((o) => o.label);

describe("Django field lookups", () => {
  it("reads fields: annotated, multi-line, any indentation, past a comment at column 0", () => {
    const shop = parseModels(SHOP, "shop");
    expect(shop.map((m) => [m.key, m.abstract])).toEqual([
      ["shop.Stamped", true],
      ["shop.Category", false],
      ["shop.Coffee", false],
      ["shop.Tag", false],
    ]);
    expect(shop[1]!.fields).toEqual([
      { name: "name", type: "CharField" },
      { name: "parent", type: "ForeignKey", to: "self" },
    ]);
    expect(labels("shop.Tag", [])).toEqual(["pk", "id", "label"]);
  });

  const shapes = (text: string) =>
    parseModels(text, "shop").map((m) => [m.name, m.bases, m.fields.map((f) => f.name)] as const);

  it("reads a class whose bases are on several lines", () => {
    expect(
      shapes(`class Coffee(
    Named,  # the title
    make_base(Priced, "a)"),
    mixins.Stamped,
    metaclass=Meta,
):
    price = models.DecimalField()


class Tea(Named, Stamped
):
    origin = models.CharField()


class Cup(
    Named
): pass
`),
    ).toEqual([
      ["Coffee", ["Named", 'make_base(Priced, "a)")', "Stamped"], ["price"]],
      ["Tea", ["Named", "Stamped"], ["origin"]],
      ["Cup", ["Named"], []],
    ]);
  });

  it("isn't misled by text and brackets at column 0", () => {
    expect(
      shapes(`"""
class Example(models.Model):
    fake = models.CharField()
"""
class Coffee(Named):
    """
Sold by the cup.
"""
    name = models.CharField(
        max_length=10,
)
    price = models.DecimalField()
other = models.CharField()


class Broken(Named):
    a = models.CharField(
    b = models.CharField(default="x)
    c = models.CharField(default="x)
def helper():
    d = models.CharField()


class Open(Named


class Tea(Named):
    origin = models.CharField()
`),
    ).toEqual([
      ["Coffee", ["Named"], ["name", "price"]],
      ["Broken", ["Named"], ["a", "b", "c"]],
      ["Open", [], []],
      ["Tea", ["Named"], ["origin"]],
    ]);
  });

  it("reads a relation's model from to=", () => {
    const [category, coffee] = parseModels(
      `class Category(models.Model):
    parent = models.ForeignKey(on_delete=models.CASCADE, to="self")


class Coffee(models.Model):
    category = models.ForeignKey(to=Category, to_field="slug", on_delete=models.CASCADE)
    tags = models.ManyToManyField(to="blog.Tag")
    maker = models.ForeignKey(to_field="slug", on_delete=models.CASCADE)
    size = models.CharField(to="self")
`,
      "shop",
    );
    expect(category!.fields.map((f) => f.to)).toEqual(["self"]);
    expect(coffee!.fields.map((f) => f.to)).toEqual(["Category", "blog.Tag", undefined, undefined]);
    const related = modelFields([category!, coffee!]);
    expect(lookupOptions(related, "shop.Coffee", ["category", "parent"]).map((o) => o.label)).toContain("coffee");
  });

  it.each([
    ["from django.db import models", "models.Model"],
    ["from django.contrib.gis.db import models as gis", "gis.Model"],
    ["import django.db.models", "django.db.models.Model"],
    ["from django.db.models import CharField, Model", "Model"],
    ["from django.db.models import (\n    CharField,\n    Model as Base,\n)", "Base"],
  ])("keeps the fields of a project model named Model to itself: %s", (imports, base) => {
    const cars = parseModels(`${imports}\n\nclass Car(${base}):\n    plate = models.CharField()\n`, "cars");
    const parts = parseModels(
      `from django.db import models\n\nclass Model(models.Model):\n    year = models.IntegerField()\n\nclass Base(models.Model):\n    x = models.IntegerField()\n`,
      "cars",
    );
    expect(
      modelFields([...parts, ...cars])
        .get("cars.Car")!
        .map((f) => f.name),
    ).toEqual(["pk", "id", "plate"]);
  });

  it("still inherits from the project's own class named Model", () => {
    const core = `from django.db import models as dj\n\nclass Model(dj.Model):\n    created = dj.DateTimeField()\n`;
    const inherits = (text: string) =>
      modelFields([...parseModels(core, "core"), ...parseModels(text, "shop")])
        .get("shop.Coffee")!
        .some((f) => f.name === "created");
    expect(inherits("from core.models import Model\nclass Coffee(Model):\n    pass\n")).toBe(true);
    expect(inherits("from core import models\nclass Coffee(models.Model):\n    pass\n")).toBe(true);
    // Imported over Django's, or Django's only inside a function.
    const django = "from django.db.models import Model";
    expect(inherits(`${django}\nfrom core.models import Model\nclass Coffee(Model):\n    pass\n`)).toBe(true);
    expect(inherits(`from core.models import Model\ndef f():\n    ${django}\nclass Coffee(Model):\n    pass\n`)).toBe(
      true,
    );
    // Defined over the import in the same file.
    const over = parseModels(
      "from django.db.models import Model\nclass Model(Model):\n    created = DateTimeField()\nclass Coffee(Model):\n    pass\n",
      "shop",
    );
    expect(
      modelFields(over)
        .get("shop.Coffee")!
        .map((f) => f.name),
    ).toContain("created");
  });

  it("offers inherited fields, <fk>_id, and reverse relations by their query name", () => {
    expect(labels("shop.Coffee", [])).toEqual([
      "pk",
      "id",
      "created",
      "owner",
      "owner_id",
      "name",
      "price",
      "category",
      "category_id",
      "tags",
      "roaster",
      "roaster_id",
    ]);
    // related_name, "%(class)s" per concrete model, related_query_name; none for "+" nor for the abstract model.
    expect(labels("shop.Category", [])).toContain("coffees");
    expect(labels("blog.Author", [])).toEqual(["pk", "id", "name", "category_items", "coffee_items", "roasted"]);
    expect(labels("shop.Tag", [])).not.toContain("coffee");
  });

  it("points a concrete parent's relations back from the parent alone (multi-table inheritance)", () => {
    const mti = modelFields(
      parseModels(
        `class User(models.Model):\n    name = models.CharField()\n\n\nclass Place(models.Model):\n    owner = models.ForeignKey(User, related_name="places", on_delete=models.CASCADE)\n    host = models.ForeignKey(User, on_delete=models.CASCADE)\n\n\nclass Restaurant(Place):\n    stars = models.IntegerField()\n`,
        "a",
      ),
    );
    expect(
      mti
        .get("a.User")!
        .filter((f) => f.type === "reverse")
        .map((f) => f.name),
    ).toEqual(["places", "place"]);
    // The child still queries the parent's fields.
    expect(lookupOptions(mti, "a.Restaurant", []).map((o) => o.label)).toContain("owner");
  });

  it("resolves models per app", () => {
    // "Tag" in shop's models is shop's own Tag, not blog's.
    expect(labels("shop.Coffee", ["tags"])).toContain("label");
    expect(labels("shop.Coffee", ["owner"])).toContain("name");
  });

  it("offers lookups after a field and after a relation", () => {
    expect(labels("shop.Coffee", ["category"])).toEqual(expect.arrayContaining(["parent", "isnull", "in", "exact"]));
    expect(labels("shop.Coffee", ["category", "coffees", "price"])).toContain("gte");
    expect(labels("shop.Coffee", ["name"])).toContain("icontains");
    expect(labels("shop.Coffee", ["created"])).toEqual(expect.arrayContaining(["year", "hour", "gte"]));
    expect(labels("shop.Coffee", ["price"])).not.toContain("year");
    expect(labels("shop.Coffee", ["nope"])).toEqual([]);
  });

  it("finds the keyword being typed in a query, Q() included", () => {
    expect(lookupAt(`qs = Coffee.objects.filter(`)).toEqual({ model: "Coffee", path: [], word: "" });
    // The cheap `objects` gate tolerates whitespace before the dot, as queryModel does.
    expect(lookupAt(`Coffee.objects . filter(`)).toEqual({ model: "Coffee", path: [], word: "" });
    expect(lookupAt(`Coffee.objects.exclude(Q(price__gt=1)).filter(name="x", category__na`)).toEqual({
      model: "Coffee",
      path: ["category"],
      word: "na",
    });
    expect(lookupAt(`Coffee.objects.filter(Q(name="a") | Q(tags__`)).toMatchObject({ path: ["tags"] });
    expect(lookupAt(`Coffee.objects.filter(name=F("x"), pr`)).toMatchObject({ word: "pr" });
    expect(lookupAt(`Coffee.objects.all().get(\n    name__`)).toMatchObject({ path: ["name"] });
    // A value, a string, and not a query.
    expect(lookupAt(`Coffee.objects.filter(name=na`)).toBeNull();
    expect(lookupAt(`Coffee.objects.filter(name="a, b`)).toBeNull();
    expect(lookupAt(`coffees.filter(name`)).toBeNull();
    expect(lookupAt(`print(Q(name`)).toBeNull();
    expect(lookupAt(`Coffee.obj`)).toBeNull();
  });

  it("finds keywords in create() and update(), Q() inside them too", () => {
    expect(lookupAt(`Coffee.objects.create(`)).toEqual({ model: "Coffee", path: [], word: "" });
    expect(lookupAt(`Coffee.objects.create(nam`)).toEqual({ model: "Coffee", path: [], word: "nam" });
    expect(lookupAt(`Coffee.objects.filter(active=True).update(`)).toEqual({
      model: "Coffee",
      path: [],
      word: "",
    });
    expect(lookupAt(`Coffee.objects.filter(active=True).update(price=1, category__`)).toEqual({
      model: "Coffee",
      path: ["category"],
      word: "",
    });
    expect(lookupAt(`Coffee.objects.create(Q(category__na`)).toEqual({
      model: "Coffee",
      path: ["category"],
      word: "na",
    });
    expect(lookupAt(`Coffee.objects.create(Q(name="x") | Q(tags__`)).toMatchObject({ path: ["tags"] });
    expect(lookupAt(`Coffee.objects.create(price=`)).toBeNull();
    expect(lookupAt(`coffee.create(name`)).toBeNull();
    expect(lookupAt(`Coffee.update(name`)).toBeNull();
  });

  it("finds the field typed in a query method's string argument", () => {
    expect(lookupAt(`Coffee.objects.order_by("-na`)).toEqual({
      model: "Coffee",
      path: [],
      word: "na",
      string: { method: "order_by", minus: true },
    });
    expect(lookupAt(`Coffee.objects.order_by("brand__na`)).toEqual({
      model: "Coffee",
      path: ["brand"],
      word: "na",
      string: { method: "order_by", minus: false },
    });
    expect(lookupAt(`Coffee.objects.filter(active=True).values_list("na`)).toEqual({
      model: "Coffee",
      path: [],
      word: "na",
      string: { method: "values_list", minus: false },
    });
    expect(lookupAt(`Coffee.objects.order_by("name", "brand__`)).toMatchObject({
      path: ["brand"],
      word: "",
    });
    expect(lookupAt(`Coffee.objects.prefetch_related("coffees__`)).toMatchObject({
      path: ["coffees"],
      word: "",
    });
    expect(lookupAt(`Coffee.objects.distinct('na`)).toEqual({
      model: "Coffee",
      path: [],
      word: "na",
      string: { method: "distinct", minus: false },
    });
    // Not a model receiver, not a field-list method, a non-positional string or a closed string.
    expect(lookupAt(`coffees.order_by("na`)).toBeNull();
    expect(lookupAt(`Coffee.order_by("na`)).toBeNull();
    expect(lookupAt(`Coffee.objects.annotate("na`)).toBeNull();
    expect(lookupAt(`Coffee.objects.filter("na`)).toBeNull();
    expect(lookupAt(`Coffee.objects.create("na`)).toBeNull();
    expect(lookupAt(`Coffee.objects.values(name="na`)).toBeNull();
    expect(lookupAt(`Coffee.objects.order_by(F("na`)).toBeNull();
    expect(lookupAt(`name = "na`)).toBeNull();
    expect(lookupAt(`print("na`)).toBeNull();
    expect(lookupAt(`Coffee.objects.order_by("name")`)).toBeNull();
    expect(lookupAt(`Coffee.objects.order_by("name"`)).toBeNull();
  });
});

describe("project models", () => {
  beforeEach(forgetModels);

  it("asks the index again when it had no models.py yet, and completes the whole keyword", async () => {
    ipc.files = {};
    expect((await projectModels()).fields.size).toBe(0);
    await Promise.resolve();
    ipc.files = { "/p/shop/models.py": SHOP, "/p/blog/models.py": BLOG };
    expect((await projectModels()).fields.has("shop.Coffee")).toBe(true);
    const state = EditorState.create({ doc: `Coffee.objects.filter(category__na` });
    const result = await lookupCompletion("/p/shop/views.py")(new CompletionContext(state, state.doc.length, true));
    expect(result?.from).toBe(22);
    expect(result?.options.map((o) => o.label)).toContain("category__name");
  });

  const completion = (path: string, doc: string) => {
    const state = EditorState.create({ doc });
    return lookupCompletion(path)(new CompletionContext(state, state.doc.length, true));
  };
  const complete = async (path: string, doc: string) => {
    const result = await completion(path, doc);
    return result?.options.map((o) => o.label) ?? [];
  };
  const model = (name: string, field: string, base = "models.Model") => `class ${name}(${base}):\n    ${field}\n`;

  it("reads a models package as one app, subfolders included", async () => {
    ipc.files = {
      "/p/shop/models/__init__.py": "from .product import Product\n",
      "/p/shop/models/base.py": model("Named", "title = models.CharField()"),
      "/p/shop/models/product.py": model("Product", 'brand = models.ForeignKey("Brand")', "Named"),
      "/p/shop/models/catalog/brand.py": model("Brand", "country = models.CharField()"),
      "/p/blog/models.py": model("Post", 'product = models.ForeignKey("shop.Product")'),
    };
    const { fields } = await projectModels();
    expect([...fields.keys()].sort()).toEqual(["blog.Post", "shop.Brand", "shop.Named", "shop.Product"]);
    expect(await complete("/p/shop/views.py", "Product.objects.filter(")).toEqual(
      expect.arrayContaining(["title", "brand", "brand_id", "post"]),
    );
    expect(await complete("/p/blog/views.py", "Post.objects.filter(product__brand__")).toContain(
      "product__brand__country",
    );
  });

  it("prefers the app's own model in a file of its models package", async () => {
    ipc.files = {
      "/p/blog/models.py": model("Tag", "slug = models.SlugField()"),
      "/p/shop/models/__init__.py": model("Tag", "label = models.CharField()"),
      "/p/shop/models/product.py": "",
    };
    const options = await complete("/p/shop/models/product.py", "Tag.objects.filter(");
    expect(options).toContain("label");
    expect(options).not.toContain("slug");
  });

  it("leaves out folders that aren't models packages, installed packages and other files", async () => {
    ipc.files = {
      "/home/models/p/shop/models.py": model("Coffee", "name = models.CharField()"),
      "/home/models/p/shop/forms.py": model("CoffeeForm", "name = forms.CharField()", "forms.Form"),
      "/home/models/p/ml/models/net.py": model("Net", "size = IntegerField()", "Module"),
      "/home/models/p/venv/lib/site-packages/x/models/__init__.py": model("Site", "name = models.CharField()"),
      "/home/models/p/crm/models/__init__.py": model("Lead", "name = models.CharField()"),
      "/home/models/p/crm/models/README.md": model("Doc", "name = models.CharField()"),
      "/home/models/p/crm/models_old/lead.py": model("Old", "name = models.CharField()"),
    };
    expect([...(await projectModels()).fields.keys()].sort()).toEqual(["crm.Lead", "shop.Coffee"]);
  });

  it("keeps apps apart in a folder named models that is a package itself", async () => {
    ipc.files = {
      "/p/models/__init__.py": "",
      "/p/models/shop/models.py": model("Tag", "label = models.CharField()"),
      "/p/models/shop/api/views.py": "",
      "/p/models/blog/models/__init__.py": "",
      "/p/models/blog/models/models.py": model("Tag", "slug = models.SlugField()"),
    };
    expect([...(await projectModels()).fields.keys()].sort()).toEqual(["blog.Tag", "shop.Tag"]);
    expect(await complete("/p/models/shop/api/views.py", "Tag.objects.filter(")).toContain("label");
    expect(await complete("/p/models/blog/views.py", "Tag.objects.filter(")).toContain("slug");
  });

  it("prefers a model to a schema of the same name, and the source to a build copy", async () => {
    ipc.files = {
      "/p/api/models/__init__.py": model("Product", "name: str", "BaseModel"),
      "/p/shop/models/__init__.py": "",
      "/p/shop/models/product.py": model("Product", "title = models.CharField()"),
      "/p/shop/models/schemas/__init__.py": model("Product", "name: str", "BaseModel"),
      "/p/blog/models.py": model("Post", "product = models.ForeignKey(Product)"),
      "/p/build/lib/shop/models.py": model("Product", "old = models.CharField()"),
    };
    const options = await complete("/p/core/views.py", "Product.objects.filter(");
    expect(options).toContain("title");
    expect(options).not.toContain("old");
    // Also where the schema is, and for a relation.
    expect(await complete("/p/api/views.py", "Product.objects.filter(")).toContain("title");
    expect(await complete("/p/blog/views.py", "Post.objects.filter(product__")).toContain("product__title");
  });

  it("keeps a model that only inherits its fields, or has none of its own", async () => {
    ipc.files = {
      "/p/shop/models/__init__.py": model("Named", "title = models.CharField()"),
      "/p/shop/models/product.py": model("Product", "objects = Manager()", "Named"),
      "/p/accounts/models.py": model("User", "objects = Manager()", "AbstractUser"),
      "/p/crm/models/__init__.py": model("User", "phone = models.CharField()"),
      "/p/build/lib/shop/models.py": model("Product", "old = models.CharField()"),
    };
    expect(await complete("/p/shop/views.py", "Product.objects.filter(")).toEqual(["pk", "id", "title"]);
    expect(await complete("/p/accounts/views.py", "User.objects.filter(")).toEqual(["pk", "id"]);
  });

  it("knows a model of a package by the base it imports from Django", async () => {
    ipc.files = {
      "/p/shop/models/__init__.py": "",
      "/p/shop/models/product.py": `from django.db import models\n${model("Product", "objects = Manager()")}`,
      "/p/shop/models/schema.py": model("Product", "name: str", "BaseModel"),
      "/p/build/lib/shop/models.py": model("Product", "old = models.CharField()"),
    };
    expect(await complete("/p/shop/views.py", "Product.objects.filter(")).toEqual(["pk", "id"]);
  });

  it("takes the closest app that has the model", async () => {
    ipc.files = {
      "/p/blog/models.py": model("Tag", "slug = models.SlugField()"),
      "/p/shop/models.py": model("Tag", "label = models.CharField()"),
      "/p/shop/api/models/__init__.py": model("Order", "id: int", "BaseModel"),
      "/p/tests/models.py": model("Dummy", "name = models.CharField()"),
    };
    expect(await complete("/p/shop/api/views.py", "Tag.objects.filter(")).toContain("label");
    // No app of its own around it but `tests`: the folder's name still counts.
    expect(await complete("/p/tests/shop/test_views.py", "Tag.objects.filter(")).toContain("label");
  });

  it("takes the last definition in a file, and reads many classes of the same names quickly", async () => {
    const chain = ["Config(Base)", "Block(Config)", "Layer(Block)", "Output(Layer)"].map(
      (c) => `class ${c}:\n    x = 1\n`,
    );
    ipc.files = {
      "/p/shop/models.py": model("Tag", "old = models.CharField()") + model("Tag", "label = models.CharField()"),
      "/p/ml/models/__init__.py": "",
      ...Object.fromEntries(Array.from({ length: 200 }, (_, i) => [`/p/ml/models/net${i}.py`, chain.join("")])),
    };
    expect(await complete("/p/shop/views.py", "Tag.objects.filter(")).toEqual(["pk", "id", "label"]);
  });

  it("completes fields in create()/update() and in query method string arguments", async () => {
    ipc.files = {
      "/p/shop/models.py": `class Brand(models.Model):
    name = models.CharField()
    parent = models.ForeignKey("self", null=True, on_delete=models.CASCADE)


class Coffee(models.Model):
    name = models.CharField()
    created = models.DateTimeField()
    brand = models.ForeignKey(Brand, related_name="coffees", on_delete=models.CASCADE)
    tags = models.ManyToManyField("Tag")


class Tag(models.Model):
    label = models.CharField()
`,
    };
    const coffee = ["pk", "id", "name", "created", "brand", "brand_id", "tags"];
    // create() and update() take the same field keywords as filter().
    expect(await complete("/p/shop/views.py", "Coffee.objects.create(")).toEqual(coffee);
    expect(await complete("/p/shop/views.py", "Coffee.objects.filter(active=True).update(")).toEqual(coffee);
    expect(await complete("/p/shop/views.py", "Coffee.objects.create(Q(")).toEqual(coffee);

    const orderBy = `Coffee.objects.order_by("-na`;
    const descending = await completion("/p/shop/views.py", orderBy);
    expect(descending?.from).toBe(orderBy.lastIndexOf("-"));
    expect(descending?.options.map((o) => o.label)).toEqual(coffee.map((f) => `-${f}`));
    expect(descending?.options.every((o) => o.type === "property")).toBe(true);
    const second = `Coffee.objects.order_by("name", "-cr`;
    expect((await completion("/p/shop/views.py", second))?.from).toBe(second.lastIndexOf("-"));
    expect(await complete("/p/shop/views.py", `Coffee.objects.order_by("na`)).toContain("name");
    expect(await complete("/p/shop/views.py", `Coffee.objects.order_by("na`)).not.toContain("-name");
    expect(await complete("/p/shop/views.py", `Coffee.objects.order_by("-`)).toContain("-name");
    expect(await complete("/p/shop/views.py", `Coffee.objects.order_by("`)).toContain("name");
    expect(await complete("/p/shop/views.py", `Coffee.objects.order_by("brand__`)).toEqual(
      expect.arrayContaining(["brand__name", "brand__parent", "brand__coffees"]),
    );
    expect(await complete("/p/shop/views.py", `Coffee.objects.order_by("brand__`)).not.toContain("brand__icontains");

    const values = `Coffee.objects.values("na`;
    const valuesResult = await completion("/p/shop/views.py", values);
    expect(valuesResult?.from).toBe(values.lastIndexOf('"') + 1);
    expect(valuesResult?.options.map((o) => o.label)).toContain("name");
    const fieldMethods = ["values", "values_list", "only", "defer", "distinct"];
    const plain = await Promise.all(
      fieldMethods.map((method) => complete("/p/shop/views.py", `Coffee.objects.${method}("na`)),
    );
    const paths = await Promise.all(
      fieldMethods.map((method) => complete("/p/shop/views.py", `Coffee.objects.${method}("brand__`)),
    );
    for (const labels of plain) expect(labels).toContain("name");
    for (const labels of paths) expect(labels).toContain("brand__name");

    // select_related() and prefetch_related() take relations and relation paths only.
    const relationMethods = ["select_related", "prefetch_related"];
    const relations = await Promise.all(
      relationMethods.map((method) => complete("/p/shop/views.py", `Coffee.objects.${method}("bra`)),
    );
    const relationPaths = await Promise.all(
      relationMethods.map((method) => complete("/p/shop/views.py", `Coffee.objects.${method}("brand__`)),
    );
    for (const labels of relations) {
      expect(labels).toEqual(expect.arrayContaining(["brand", "tags"]));
      expect(labels).not.toContain("name");
    }
    for (const labels of relationPaths) {
      expect(labels).toEqual(expect.arrayContaining(["brand__parent", "brand__coffees"]));
      expect(labels).not.toContain("brand__name");
    }

    // Non-model receivers, unrelated methods, strings outside these calls and closed strings stay empty.
    const emptyDocs = [
      `coffees.order_by("na`,
      `Coffee.order_by("na`,
      `Coffee.objects.annotate("na`,
      `Coffee.objects.filter("na`,
      `Coffee.objects.create("na`,
      `Coffee.objects.values(name="na`,
      `Coffee.objects.order_by(F("na`,
      `Coffee.objects.order_by("name")`,
      `Coffee.objects.values("name"`,
      `print("na`,
      `name = "na`,
      `Coffee.objects.order_by(`,
    ];
    const empty = await Promise.all(emptyDocs.map((doc) => complete("/p/shop/views.py", doc)));
    for (const labels of empty) expect(labels).toEqual([]);
  });

  it("knows which changed files can change the models", () => {
    expect(["/p/shop/models.py", "/p/shop/models/__init__.py", "/p/shop/models/a/b.py"].every(isModels)).toBe(true);
    // A folder renamed or moved comes without its files.
    expect(["/p/shop/models", "/p/shop/models/a"].every(isModels)).toBe(true);
    expect(["/p/shop", "/p/shop/views.py", "/p/shop/my_models.py", "/p/shop/models/a.txt"].some(isModels)).toBe(false);
  });
});
