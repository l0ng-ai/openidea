import { describe, expect, it } from "vitest";
import { declarationAt, namesForType, pluralize } from "./variableNames";

const names = (before: string) => {
  const found = declarationAt(before);
  return found ? namesForType(found.type) : null;
};

describe("variable names by type (IDEA)", () => {
  it("suggests the type's name and its shorter endings", () => {
    expect(names("    private IMesCheckStandardService c")).toEqual([
      "iMesCheckStandardService",
      "mesCheckStandardService",
      "checkStandardService",
      "standardService",
      "service",
    ]);
    expect(names("            MesProductPlan p")).toEqual(["mesProductPlan", "productPlan", "plan"]);
    expect(names("    UserServiceImpl ")).toEqual(["userService", "service"]);
    expect(names("    HttpURLConnection c")).toEqual(["httpURLConnection", "urlConnection", "connection"]);
  });

  it("names collections, arrays, optionals and generic types by their contents", () => {
    expect(names("List<MesProductCheck> l")).toEqual([
      "mesProductChecks",
      "productChecks",
      "checks",
      "mesProductCheckList",
      "productCheckList",
      "checkList",
      "list",
    ]);
    expect(names("Order[] ")).toEqual(["orders"]);
    expect(names("Optional<User> ")).toEqual(["user", "optionalUser", "userOptional", "optional"]);
    expect(names("Map<String, Order> ")).toEqual(["stringOrderMap", "orderMap", "map"]);
    expect(pluralize("Category")).toBe("Categories");
    expect(pluralize("Box")).toBe("Boxes");
  });

  it.each([
    ["Child", "Children"],
    ["OrderChild", "OrderChildren"],
    ["Person", "People"],
    ["SalesPerson", "SalesPeople"],
    ["Woman", "Women"],
    ["Human", "Humans"],
    ["Mouse", "Mice"],
    ["Index", "Indices"],
    ["Matrix", "Matrices"],
    ["Quiz", "Quizzes"],
    ["Criterion", "Criteria"],
    ["Analysis", "Analyses"],
    ["Axis", "Axes"],
    ["Leaf", "Leaves"],
    ["Knife", "Knives"],
    ["Proof", "Proofs"],
    ["Hero", "Heroes"],
    ["Photo", "Photos"],
    ["Alias", "Aliases"],
    ["Lens", "Lenses"],
    ["Token", "Tokens"],
    ["Status", "Statuses"],
    ["Address", "Addresses"],
    ["Batch", "Batches"],
    ["Day", "Days"],
    ["News", "News"],
    ["UserData", "UserData"],
    ["TimeSeries", "TimeSeries"],
    ["AppSettings", "AppSettings"],
    ["URL", "URLs"],
    ["DNS", "DNSes"],
    ["Iris", "Irises"],
  ])("pluralizes %s", (singular, plural) => {
    expect(pluralize(singular)).toBe(plural);
  });

  it("names collections of irregular nouns", () => {
    expect(names("List<OrderChild> ")).toEqual(["orderChildren", "children", "orderChildList", "childList", "list"]);
    expect(names("Person[] ")).toEqual(["people"]);
    expect(names("List<News> ")).toEqual(["news", "newsList", "list"]);
  });

  it("suggests names after annotations on the type", () => {
    expect(names("    final @NonNull User ")).toEqual(["user"]);
    expect(names("    @Autowired UserService s")).toEqual(["userService", "service"]);
    expect(names("    private @Nullable String ")).toEqual(["string"]);
    expect(names("void run(@NonNull User ")).toEqual(["user"]);
    expect(names("void run(int code, final @org.jspecify.annotations.NonNull IOException ")).toEqual([
      "e",
      "ioException",
      "exception",
    ]);
    expect(names('void run(@Named("a (b)") @NonNull IOException ')).toEqual(["e", "ioException", "exception"]);
    expect(declarationAt("    return new @NonNull User ")).toBeNull();
    expect(declarationAt("class A extends @NonNull User ")).toBeNull();
    expect(declarationAt("public @interface User ")).toBeNull();
    expect(declarationAt("    @NonNull Us")).toBeNull();
    expect(declarationAt("    @Override User findU")).toBeNull();
    expect(declarationAt("    @Override @NonNull User findU")).toBeNull();
  });

  it("names varargs like arrays", () => {
    expect(names("void run(User... ")).toEqual(["users"]);
    expect(names("void run(int code, final User ... u")).toEqual(["users"]);
    expect(names("void run(String... ")).toEqual(["strings"]);
    expect(names("void run(IOException... ")).toEqual(["ioExceptions", "exceptions"]);
    expect(names("void run(List<User>... ")).toEqual(["users", "userLists", "lists"]);
    expect(names("void run(Optional<User>... ")).toEqual(["users", "optionalUsers", "userOptionals", "optionals"]);
    expect(names("    Map<String, User>[] ")).toEqual(["stringUserMaps", "userMaps", "maps"]);
    expect(names("    int[] ")).toEqual(["ints"]);
    expect(declarationAt("void run(User...")).toBeNull();
  });

  it("gives locals and parameters IDEA's short names", () => {
    expect(names("    String ")).toEqual(["s", "string"]);
    expect(names("    private String ")).toEqual(["string"]);
    expect(names("    int ")).toEqual(["i"]);
    expect(names("    } catch (IOException ")).toEqual(["e", "ioException", "exception"]);
    expect(names("void run(Order o")).toEqual(["order"]);
  });

  it("is quiet where no name is declared", () => {
    expect(declarationAt("    return Foo")).toBeNull();
    expect(declarationAt("    return value ")).toBeNull();
    expect(declarationAt("class Foo ")).toBeNull();
    expect(declarationAt("    throw new Error ")).toBeNull();
    expect(declarationAt("@Autowired ")).toBeNull();
    expect(declarationAt("    private c")).toBeNull();
    expect(declarationAt("    var x")).toBeNull();
    expect(declarationAt("    foo.bar")).toBeNull();
    expect(declarationAt("    Foo f")).toEqual({ type: expect.objectContaining({ name: "Foo" }), typed: "f" });
  });
});
