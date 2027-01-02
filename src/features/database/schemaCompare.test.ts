import { describe, expect, it } from "vitest";
import type { DbColumnInfo, DbDriver } from "@/platform/ipc";
import { columnText, diffSchemas, differenceKeys, migrationSql, type TableSnapshot } from "./schemaCompare";

const col = (name: string, dataType: string, extra: Partial<DbColumnInfo> = {}): DbColumnInfo => ({
  name,
  dataType,
  nullable: true,
  default: null,
  primaryKey: false,
  ...extra,
});

const users = (columns: DbColumnInfo[], indexes: TableSnapshot["indexes"] = []): TableSnapshot => ({
  name: "users",
  kind: "table",
  columns,
  indexes,
  foreignKeys: [],
});

const SOURCE: TableSnapshot[] = [
  users(
    [
      col("id", "int", { nullable: false, primaryKey: true }),
      col("email", "varchar(255)", { nullable: false }),
      col("age", "int", { default: "0" }),
    ],
    [
      { name: "PRIMARY", unique: true, columns: ["id"] },
      { name: "users_email", unique: true, columns: ["email"] },
    ],
  ),
  {
    name: "orders",
    kind: "table",
    columns: [col("id", "int", { nullable: false, primaryKey: true }), col("user_id", "int")],
    indexes: [
      { name: "PRIMARY", unique: true, columns: ["id"] },
      { name: "orders_user", unique: false, columns: ["user_id"] },
    ],
    foreignKeys: [
      { schema: "app", table: "orders", columns: ["user_id"], refSchema: "app", refTable: "users", refColumns: ["id"] },
    ],
  },
];

const TARGET: TableSnapshot[] = [
  users(
    [col("ID", "INT", { nullable: false, primaryKey: true }), col("email", "varchar(100)"), col("nickname", "text")],
    [{ name: "PRIMARY", unique: true, columns: ["id"] }],
  ),
  { name: "legacy", kind: "table", columns: [col("x", "int")], indexes: [], foreignKeys: [] },
];

describe("Compare Structure", () => {
  const diffs = diffSchemas(SOURCE, TARGET);

  it("lists added, removed and changed tables with their column and index differences", () => {
    expect(diffs.map((d) => `${d.name}:${d.state}`)).toEqual(["legacy:removed", "orders:added", "users:changed"]);
    const u = diffs.find((d) => d.name === "users")!;
    expect(u.columns.map((c) => `${c.name}:${c.state}:${c.changes.join("+")}`)).toEqual([
      "id:same:",
      "email:changed:type+nullable",
      "age:added:",
      "nickname:removed:",
    ]);
    expect(u.indexes.map((i) => `${i.name}:${i.state}`)).toEqual(["PRIMARY:same", "users_email:added"]);
  });

  it("writes the migration of the selected differences for the target's dialect", () => {
    const all = migrationSql("mysql", "app", diffs, differenceKeys(diffs));
    expect(all).toBe(
      [
        "drop table app.legacy;",
        "create table app.orders\n(\n    id int not null,\n    user_id int,\n    primary key (id)\n);",
        "alter table app.users change column email email varchar(255) not null;",
        "alter table app.users add column age int default 0;",
        "alter table app.users drop column nickname;",
        "create index orders_user on app.orders (user_id);",
        "alter table app.orders add foreign key (user_id) references app.users (id);",
        "create unique index users_email on app.users (email);",
        "",
      ].join("\n"),
    );
    // Only what is picked; identical items never produce SQL.
    const some = migrationSql("postgres", "public", diffs, new Set(["c:users.age", "c:users.id", "t:legacy"]));
    expect(some).toBe("drop table public.legacy;\nalter table public.users add column age int default 0;\n");
  });

  it("pairs key indexes by kind and columns, ignoring server-given constraint names", () => {
    const snapshot = (pk: string, uk: string): TableSnapshot => ({
      name: "orders",
      kind: "table",
      columns: [col("id", "int", { nullable: false, primaryKey: true }), col("code", "varchar(10)")],
      indexes: [
        { name: pk, unique: true, columns: ["id"], key: "primary" },
        { name: uk, unique: true, columns: ["code"], key: "unique" },
      ],
      foreignKeys: [],
    });
    const diffs = diffSchemas(
      [snapshot("orders_pkey", "orders_code_key")],
      [snapshot("PK__orders__A", "UQ__orders__B")],
    );
    expect(diffs[0]!.indexes.map((i) => `${i.name}:${i.state}`)).toEqual(["orders_pkey:same", "orders_code_key:same"]);
    expect(migrationSql("sqlServer", "dbo", diffs, differenceKeys(diffs))).toBe("");
  });

  it("adds a primary key as a key rather than an index", () => {
    const source = [
      users(
        [col("id", "int", { nullable: false, primaryKey: true }), col("note", "text")],
        [{ name: "users_pkey", unique: true, columns: ["id"], key: "primary" }],
      ),
    ];
    const target = [users([col("note", "text")])];
    const diffs = diffSchemas(source, target);
    expect(migrationSql("postgres", "public", diffs, differenceKeys(diffs))).toBe(
      [
        "alter table public.users add column id int not null;",
        "alter table public.users add constraint users_pkey primary key (id);",
        "",
      ].join("\n"),
    );
    expect(migrationSql("mysql", "app", diffs, differenceKeys(diffs))).toBe(
      ["alter table app.users add column id int not null;", "alter table app.users add primary key (id);", ""].join(
        "\n",
      ),
    );
  });

  it("adds and drops unique keys as constraints", () => {
    const withKey = users(
      [col("email", "text")],
      [{ name: "users_email_key", unique: true, columns: ["email"], key: "unique" }],
    );
    const withoutKey = users([col("email", "text")]);
    const added = diffSchemas([withKey], [withoutKey]);
    expect(migrationSql("postgres", "public", added, differenceKeys(added))).toBe(
      "alter table public.users add constraint users_email_key unique (email);\n",
    );
    const removed = diffSchemas([withoutKey], [withKey]);
    expect(migrationSql("postgres", "public", removed, differenceKeys(removed))).toBe(
      "alter table public.users drop constraint users_email_key;\n",
    );
    expect(migrationSql("mysql", "app", removed, differenceKeys(removed))).toBe(
      "alter table app.users drop index users_email_key;\n",
    );
  });

  it("replaces a primary key of other columns", () => {
    const table = (name: string, columns: string[]) =>
      users(
        [col("id", "int", { primaryKey: true }), col("region", "int")],
        [{ name, unique: true, columns, key: "primary" }],
      );
    const diffs = diffSchemas([table("PK__users__A", ["region", "id"])], [table("PK__users__B", ["id"])]);
    expect(migrationSql("sqlServer", "dbo", diffs, differenceKeys(diffs))).toBe(
      [
        "alter table dbo.users drop constraint PK__users__B;",
        "alter table dbo.users add constraint PK__users__A primary key (region, id);",
        "",
      ].join("\n"),
    );
  });

  it("adds MySQL's auto-increment column with the primary key it needs, once", () => {
    const id = col("id", "int", {
      nullable: false,
      primaryKey: true,
      generation: "generated",
      generationKind: "byDefault",
    });
    const key = { name: "PRIMARY", unique: true, columns: ["id"], key: "primary" as const };
    const diffs = diffSchemas([users([id, col("note", "text")], [key])], [users([col("note", "text")])]);
    expect(migrationSql("mysql", "app", diffs, differenceKeys(diffs))).toBe(
      "alter table app.users add column id int not null auto_increment primary key;\n",
    );
  });

  it("writes a unique key as a unique index where no key can be added", () => {
    const columns = [col("email", "text")];
    const key = { name: "sqlite_autoindex_users_1", unique: true, columns: ["email"], key: "unique" as const };
    const added = diffSchemas([users(columns, [key])], [users(columns)]);
    expect(migrationSql("sqlite", "main", added, differenceKeys(added))).toBe(
      "create unique index users_email_uindex on users (email);\n",
    );
    const removed = diffSchemas([users(columns)], [users(columns, [key])]);
    expect(migrationSql("sqlite", "main", removed, differenceKeys(removed))).toMatch(/^-- cannot drop the unique key/);
  });

  it("compares defaults with string literals kept exact", () => {
    const status = (d: string) => [users([col("status", "varchar(10)", { default: d })])];
    const changes = (a: string, b: string) => diffSchemas(status(a), status(b))[0]!.columns[0]!.changes;
    expect(changes("'ACTIVE'", "'active'")).toEqual(["default"]);
    expect(changes("'a  b'", "'a b'")).toEqual(["default"]);
    expect(changes("'it''s'", "'it''S'")).toEqual(["default"]);
    expect(changes("CURRENT_TIMESTAMP", "current_timestamp")).toEqual([]);
    expect(changes("nextval( 'seq'::regclass)", "NEXTVAL('seq'::REGCLASS)")).toEqual([]);
  });

  it("drops a foreign table as one, and compares only its columns with a table's", () => {
    const remote = (name: string): TableSnapshot => ({
      name,
      kind: "foreignTable",
      columns: [col("id", "int"), col("email", "varchar(100)")],
      indexes: [],
      foreignKeys: [],
    });
    const keyed = users(
      [col("id", "int", { primaryKey: true }), col("email", "varchar(255)")],
      [{ name: "users_email", unique: true, columns: ["email"] }],
    );
    const diff = diffSchemas([keyed, remote("orders")], [remote("users"), remote("order_items")]);
    expect(migrationSql("postgres", "reporting", diff, differenceKeys(diff))).toBe(
      [
        "drop foreign table reporting.order_items;",
        "-- create the foreign table reporting.orders (its server and options are not compared)",
        "alter table reporting.users alter column email type varchar(255);",
        "",
      ].join("\n"),
    );
  });

  it("writes no foreign key to a table that is a foreign one in the target", () => {
    const orders: TableSnapshot = {
      name: "orders",
      kind: "table",
      columns: [col("id", "int")],
      indexes: [],
      foreignKeys: [],
    };
    const items: TableSnapshot = { ...orders, name: "order_items", columns: [col("order_id", "int")] };
    const key = {
      schema: "reporting",
      table: "order_items",
      columns: ["order_id"],
      refSchema: "reporting",
      refTable: "orders",
      refColumns: ["id"],
    };
    const note =
      "-- no foreign key (order_id) → orders(id) on reporting.order_items: a key cannot reference a foreign table\n";
    const source = [orders, { ...items, foreignKeys: [key] }];
    const remote: TableSnapshot = { ...orders, kind: "foreignTable" };
    const changed = diffSchemas(source, [remote, items]);
    expect(migrationSql("postgres", "reporting", changed, differenceKeys(changed))).toBe(note);
    const added = diffSchemas(source, [remote]);
    expect(migrationSql("postgres", "reporting", added, differenceKeys(added))).toBe(
      `create table reporting.order_items\n(\n    order_id int\n);\n${note}`,
    );
  });

  it("keeps a foreign key into another schema pointing there", () => {
    const orders = (refSchema: string): TableSnapshot[] => [
      {
        name: "orders",
        kind: "table",
        columns: [col("user_id", "int")],
        indexes: [],
        foreignKeys: [
          { schema: "app", table: "orders", columns: ["user_id"], refSchema, refTable: "users", refColumns: ["id"] },
        ],
      },
    ];
    const target: TableSnapshot[] = [{ ...orders("app")[0]!, foreignKeys: [] }];
    const cross = diffSchemas(orders("shared"), target);
    expect(cross[0]!.foreignKeys.map((k) => k.name)).toEqual(["(user_id) → shared.users(id)"]);
    expect(migrationSql("postgres", "deployment", cross, differenceKeys(cross))).toContain(
      "references shared.users (id);",
    );
    const local = diffSchemas(orders("app"), target);
    expect(migrationSql("postgres", "deployment", local, differenceKeys(local))).toContain(
      "references deployment.users (id);",
    );
    // The same link in both schemas: one into each schema's own users, the other into shared.
    const mixed = diffSchemas(orders("shared"), orders("app"));
    expect(mixed[0]!.foreignKeys.map((k) => k.state)).toEqual(["added", "removed"]);
  });
});

describe("Compare Structure of generated and identity columns", () => {
  const orders = (columns: DbColumnInfo[], extra: Partial<TableSnapshot> = {}): TableSnapshot[] => [
    { name: "orders", kind: "table", columns, indexes: [], foreignKeys: [], ...extra },
  ];
  const script = (driver: DbDriver, source: TableSnapshot[], target: TableSnapshot[], from = driver) => {
    const diffs = diffSchemas(source, target);
    return migrationSql(driver, "shop", diffs, differenceKeys(diffs), from);
  };
  const changes = (source: DbColumnInfo, target: DbColumnInfo) =>
    diffSchemas(orders([source]), orders([target]))[0]!.columns[0]!.changes;

  const identity = (dataType = "int", extra: Partial<DbColumnInfo> = {}) =>
    col("id", dataType, {
      nullable: false,
      primaryKey: true,
      generation: "generated",
      generationKind: "always",
      ...extra,
    });
  const total = (expression: string | null, extra: Partial<DbColumnInfo> = {}) =>
    col("total", "int", {
      generation: "computed",
      generationKind: "stored",
      generationExpression: expression,
      ...extra,
    });
  const price = col("price", "int", { nullable: false });
  const plain = col("total", "int");
  /** Dropped and added again by `add`. */
  const rebuilt = (add: string) => [
    "-- the column's checks, foreign key rules, grants and indexes can go with it: only the indexes listed here are created again",
    "alter table shop.orders drop column total;",
    `alter table shop.orders add ${add};`,
  ];
  const lost = "-- the values in shop.orders.total are lost: it becomes a generated column";

  it("creates a table with them in the words of each engine", () => {
    const create = (driver: DbDriver, columns: DbColumnInfo[]) => script(driver, orders(columns), []);
    expect(create("postgres", [identity(), price, total("price * 3")])).toBe(
      [
        "create table shop.orders",
        "(",
        "    id int generated always as identity,",
        "    price int not null,",
        "    total int generated always as (price * 3) stored,",
        "    primary key (id)",
        ");",
        "",
      ].join("\n"),
    );
    const byDefault = { generationKind: "byDefault" as const };
    expect(
      create("mysql", [identity("int", byDefault), price, total("(`price` * 3)", { generationKind: "virtual" })]),
    ).toBe(
      [
        "create table shop.orders",
        "(",
        "    id int not null auto_increment,",
        "    price int not null,",
        "    total int generated always as ((`price` * 3)) virtual,",
        "    primary key (id)",
        ");",
        "",
      ].join("\n"),
    );
    expect(create("sqlServer", [identity("int", { identitySeed: "1000, 5" }), price, total("([price]*(3))")])).toBe(
      [
        "create table shop.orders",
        "(",
        "    id int identity(1000, 5) not null,",
        "    price int not null,",
        "    total as ([price]*(3)) persisted,",
        "    primary key (id)",
        ");",
        "",
      ].join("\n"),
    );
    // Oracle's catalog has the expression and the identity's sequence as the default.
    expect(
      create("oracle", [
        identity("NUMBER", { ...byDefault, identitySeed: "1000, 5", default: '"SHOP"."ISEQ$$_7".nextval' }),
        total('"PRICE"*3', { dataType: "NUMBER", generationKind: "virtual", default: '"PRICE"*3' }),
      ]),
    ).toBe(
      [
        'create table "shop"."orders"',
        "(",
        '    "id" NUMBER generated by default as identity (start with 1000 increment by 5),',
        '    "total" generated always as ("PRICE"*3) virtual, -- Oracle takes the type from the expression: it can differ from the source\'s',
        '    primary key ("id")',
        ");",
        "",
      ].join("\n"),
    );
  });

  it("writes a column whose expression is not known as a plain one, and says so on its line", () => {
    const source = [identity("INTEGER", { generationKind: "byDefault" }), total(null)];
    expect(script("sqlite", orders(source), [])).toBe(
      [
        "create table shop.orders",
        "(",
        "    id INTEGER primary key autoincrement,",
        "    total int -- generated column: its expression is missing",
        ");",
        "",
      ].join("\n"),
    );
    expect(script("sqlite", orders([price, total(null)]), orders([price]))).toBe(
      "-- generated column: its expression is missing\nalter table shop.orders add column total int;\n",
    );
    expect(script("postgres", orders([total(null)]), orders([plain]))).toBe(
      "-- cannot alter shop.orders.total (generated): the source's expression is missing\n",
    );
    // An engine the script writes no generated column for.
    expect(script("snowflake", orders([price, total("price * 3")]), orders([price]), "postgres")).toBe(
      '-- generated column: written as a plain one\nalter table "shop"."orders" add column "total" int;\n',
    );
    expect(script("snowflake", orders([total("price * 3")]), orders([plain]), "postgres")).toBe(
      '-- cannot alter "shop"."orders"."total" (generated): generated columns are not written for this engine\n',
    );
  });

  it("says which expressions were not compared", () => {
    const sides = (source: string | null, target: string | null) =>
      script("sqlite", orders([total(source)]), orders([total(target)]));
    expect(sides(null, null)).toBe(
      "-- not compared: the expression of shop.orders.total could not be read on both sides\n",
    );
    expect(sides("price * 3", null)).toBe(
      "-- not compared: the expression of shop.orders.total could not be read on one side\n",
    );
    expect(sides("price * 3", "price * 3")).toBe("");
  });

  it("gives MySQL's auto-increment to a column after its own index, unless it starts the primary key", () => {
    const region = col("region", "int", { nullable: false, primaryKey: true });
    const create = (columns: DbColumnInfo[], indexes: TableSnapshot["indexes"]) =>
      script("mysql", orders(columns, { indexes }), []);
    const primary = { name: "PRIMARY", unique: true, columns: ["region", "id"] };
    expect(create([region, identity()], [primary, { name: "orders_id", unique: false, columns: ["id"] }])).toBe(
      [
        "create table shop.orders",
        "(",
        "    region int not null,",
        "    id int not null,",
        "    primary key (region, id)",
        ");",
        "create index orders_id on shop.orders (id);",
        "alter table shop.orders change column id id int not null auto_increment;",
        "",
      ].join("\n"),
    );
    const unique = { name: "orders_id", unique: true, columns: ["id"] };
    expect(create([region, identity("int", { primaryKey: false })], [unique])).toBe(
      [
        "create table shop.orders",
        "(",
        "    region int not null,",
        "    id int not null,",
        "    primary key (region)",
        ");",
        "create unique index orders_id on shop.orders (id);",
        "alter table shop.orders change column id id int not null auto_increment;",
        "",
      ].join("\n"),
    );
    expect(create([region, identity()], [primary])).toContain(
      "    id int not null, -- identity column: written as a plain one\n",
    );
  });

  it("adds a generated column after the columns it reads, and drops it before them", () => {
    const source = orders([total("price * 3"), price]);
    const target = orders([col("old", "int"), col("doubled", "int", { ...total("old * 2"), name: "doubled" })]);
    expect(script("postgres", source, target)).toBe(
      [
        "alter table shop.orders drop column doubled;",
        "alter table shop.orders add column price int not null;",
        "alter table shop.orders add column total int generated always as (price * 3) stored;",
        "alter table shop.orders drop column old;",
        "",
      ].join("\n"),
    );
    // One that reads another goes before it.
    const sum = col("sum", "int", { ...total("total + 1"), name: "sum" });
    expect(script("mysql", orders([price]), orders([price, total("price * 3"), sum]))).toBe(
      "alter table shop.orders drop column sum;\nalter table shop.orders drop column total;\n",
    );
    // MySQL takes an auto-increment only together with its key.
    const key = (primaryKey: boolean) => orders([identity("int", { generationKind: "byDefault", primaryKey }), price]);
    expect(script("mysql", key(true), orders([price]))).toBe(
      "alter table shop.orders add column id int not null auto_increment primary key;\n",
    );
    expect(script("mysql", key(false), orders([price]))).toBe(
      "-- identity column: written as a plain one\nalter table shop.orders add column id int not null;\n",
    );
  });

  it("compares expressions, kinds and identities", () => {
    expect(changes(total("price * 3"), plain)).toEqual(["generated"]);
    expect(changes(total("price * 3"), total("price * 2"))).toEqual(["expression"]);
    expect(changes(total("upper('A')"), total("UPPER('A')"))).toEqual([]);
    // A quote in a text: MySQL's way, the other engines', and a text that ends in a backslash there.
    expect(changes(total("concat('it\\'s BIG', name)"), total("concat('it\\'s big', name)"))).toEqual(["expression"]);
    expect(changes(total("'it''s BIG' || name"), total("'it''s big' || name"))).toEqual(["expression"]);
    expect(changes(total("'C:\\' || 'BIG'"), total("'C:\\' || 'big'"))).toEqual(["expression"]);
    expect(changes(total("price * 3"), total("price * 3", { generationKind: "virtual" }))).toEqual(["generated"]);
    expect(changes(total(null), total("price * 3"))).toEqual([]);
    expect(changes(identity(), identity("int", { generationKind: "byDefault" }))).toEqual(["identity"]);
    expect(changes(identity("int", { identitySeed: "1, 1" }), identity("int", { identitySeed: "5, 1" }))).toEqual([
      "identity",
    ]);
    const serial = { generationKind: null, default: "nextval('orders_id_seq'::regclass)" };
    expect(changes(identity(), identity("int", serial))).toEqual(["default", "identity"]);
    // The name of an identity's own sequence in Oracle says nothing.
    expect(changes(identity("NUMBER", { default: "ISEQ$$_7.nextval" }), identity("NUMBER"))).toEqual([]);
  });

  it("changes them in place where the engine can, and drops and adds a generated column elsewhere", () => {
    const expression = (driver: DbDriver) =>
      script(driver, orders([price, total("price * 3")]), orders([price, total("price * 2")]));
    const postgres = rebuilt("column total int generated always as (price * 3) stored");
    expect(expression("postgres")).toBe([...postgres, ""].join("\n"));
    expect(expression("sqlServer")).toBe([...rebuilt("total as price * 3 persisted"), ""].join("\n"));
    const mysql = "alter table shop.orders change column total total int generated always as (price * 3) stored;";
    expect(expression("mysql")).toBe(`${mysql}\n`);
    // A plain column holds values of its own.
    const fromPlain = (driver: DbDriver, generationKind: "stored" | "virtual") =>
      script(driver, orders([total("price * 3", { generationKind })]), orders([plain]));
    expect(fromPlain("postgres", "stored")).toBe([lost, ...postgres, ""].join("\n"));
    expect(fromPlain("mysql", "stored")).toBe([lost, mysql, ""].join("\n"));
    expect(fromPlain("mysql", "virtual")).toBe(
      [lost, ...rebuilt("column total int generated always as (price * 3) virtual"), ""].join("\n"),
    );
  });

  it("leaves a generated column of another engine to be dropped and added by hand", () => {
    const source = orders([total("case\n  when `price` > 5 then 1 end")]);
    expect(script("postgres", source, orders([plain]), "mysql")).toBe(
      [
        "-- cannot alter shop.orders.total (generated): drop it and add it by hand, as the source is another engine: int generated always as (case",
        "--   when `price` > 5 then 1 end) stored",
        "",
      ].join("\n"),
    );
  });

  it("keeps the values of a generated column that becomes a plain one, or leaves it to be done by hand", () => {
    const toPlain = (driver: DbDriver, generationKind: "stored" | "virtual") =>
      script(driver, orders([plain]), orders([total("price * 3", { generationKind })]));
    expect(toPlain("postgres", "stored")).toBe("alter table shop.orders alter column total drop expression;\n");
    expect(toPlain("mysql", "stored")).toBe("alter table shop.orders change column total total int;\n");
    for (const [driver, kind] of [
      ["postgres", "virtual"],
      ["mysql", "virtual"],
      ["sqlServer", "stored"],
    ] as const)
      expect(toPlain(driver, kind)).toBe(
        "-- cannot alter shop.orders.total (generated): add a plain column, copy the values into it and drop this one\n",
      );
    expect(toPlain("sqlite", "stored")).toBe(
      "-- SQLite cannot alter shop.orders.total (generated): rebuild the table\n",
    );
  });

  it("changes the identity of a column where the engine can", () => {
    const [always, byDefault] = [identity(), identity("int", { generationKind: "byDefault" })];
    const none = col("id", "int", { nullable: false, primaryKey: true });
    const alter = (driver: DbDriver, source: DbColumnInfo, target: DbColumnInfo) =>
      script(driver, orders([source]), orders([target]));
    expect(alter("postgres", always, { ...none, nullable: true, default: "nextval('orders_id_seq')" })).toBe(
      [
        "alter table shop.orders alter column id set not null;",
        "alter table shop.orders alter column id drop default;",
        "alter table shop.orders alter column id add generated always as identity;",
        "select setval(d.objid, greatest((select max(id) + 1 from shop.orders), 1), false) from pg_depend d join pg_attribute a on a.attrelid = d.refobjid and a.attnum = d.refobjsubid where d.refobjid = 'shop.orders'::regclass and a.attname = 'id' and d.deptype = 'i';",
        "",
      ].join("\n"),
    );
    expect(alter("postgres", byDefault, always)).toBe(
      "alter table shop.orders alter column id set generated by default;\n",
    );
    const [first, other] = [identity("int", { identitySeed: "1, 1" }), identity("int", { identitySeed: "1000, 5" })];
    expect(alter("postgres", other, first)).toBe(
      "alter table shop.orders alter column id set start with 1000 set increment by 5;\n",
    );
    // A new start would number Oracle's next rows from it.
    expect(alter("oracle", other, first)).toBe(
      [
        'alter table "shop"."orders" modify ("id" generated always as identity (increment by 5));',
        '-- cannot alter "shop"."orders"."id" (identity): the start stays, a new one (1000) can give out numbers the column already holds',
        "",
      ].join("\n"),
    );
    expect(alter("postgres", none, always)).toBe("alter table shop.orders alter column id drop identity;\n");
    expect(alter("mysql", byDefault, none)).toBe(
      "alter table shop.orders change column id id int not null auto_increment;\n",
    );
    expect(alter("mysql", none, byDefault)).toBe("alter table shop.orders change column id id int not null;\n");
    // A new type keeps the auto-increment.
    expect(alter("mysql", { ...byDefault, dataType: "bigint" }, byDefault)).toBe(
      "alter table shop.orders change column id id bigint not null auto_increment;\n",
    );
    expect(alter("oracle", none, always)).toBe('alter table "shop"."orders" modify ("id" drop identity);\n');
    expect(alter("oracle", byDefault, always)).toBe(
      'alter table "shop"."orders" modify ("id" generated by default as identity);\n',
    );
    for (const driver of ["sqlServer", "snowflake"] as const)
      expect(alter(driver, always, none)).toMatch(/^-- cannot alter .* \(identity\): rebuild the table\n$/);
  });

  it("creates the keys and indexes of a column it drops and adds again", () => {
    const keys: Partial<TableSnapshot> = {
      indexes: [
        { name: "orders_total", unique: false, columns: ["price", "total"] },
        { name: "orders_total_key", unique: true, columns: ["total"], key: "unique" },
        { name: "orders_price", unique: false, columns: ["price"] },
      ],
    };
    expect(
      script("postgres", orders([price, total("price * 3")], keys), orders([price, total("price * 2")], keys)),
    ).toBe(
      [
        "drop index shop.orders_total;",
        "alter table shop.orders drop constraint orders_total_key;",
        ...rebuilt("column total int generated always as (price * 3) stored"),
        "-- only the columns and uniqueness of the next index are known: check the rest",
        "create index orders_total on shop.orders (price, total);",
        "alter table shop.orders add constraint orders_total_key unique (total);",
        "",
      ].join("\n"),
    );
  });

  it("shows what fills a column in the list of differences", () => {
    expect([
      columnText("postgres", total("price * 3")),
      columnText("postgres", plain),
      columnText("sqlServer", total("([price]*(3))")),
      columnText("sqlite", total(null, { nullable: false })),
      columnText("mysql", identity()),
      columnText("postgres", col("state", "text", { nullable: false, default: "'new'::text" })),
    ]).toEqual([
      "int generated always as (price * 3) stored",
      "int",
      "int as ([price]*(3)) persisted",
      "int generated not null",
      "int not null auto_increment",
      "text not null default 'new'::text",
    ]);
  });
});
