import { describe, expect, it } from "vitest";
import type { DbColumnInfo } from "@/platform/ipc";
import { diffSchemas, differenceKeys, migrationSql, type TableSnapshot } from "./schemaCompare";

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
