import { beforeEach, describe, expect, it } from "vitest";
import { clearHistory, historyEntries, recordHistory, removeHistory, tableHistoryKey } from "./filterHistory";

const users = { id: "pg", schema: "public", table: "users" };
const orders = { id: "pg", schema: "public", table: "orders" };

beforeEach(() => localStorage.clear());

describe("table filter history", () => {
  it("keeps each table's WHERE filters and ORDER BY expressions apart, most recent first", () => {
    recordHistory(users, "where", "status = 'active'");
    recordHistory(users, "where", "id > 100");
    recordHistory(users, "order", "created_at desc");
    recordHistory(orders, "where", "paid");

    expect(historyEntries(users, "where")).toEqual(["id > 100", "status = 'active'"]);
    expect(historyEntries(users, "order")).toEqual(["created_at desc"]);
    expect(historyEntries(orders, "where")).toEqual(["paid"]);
    expect(historyEntries(orders, "order")).toEqual([]);
    expect(tableHistoryKey({ ...users, catalog: "db1" })).not.toBe(tableHistoryKey(users));
  });

  it("moves a repeated filter to the top without duplicating it and trims it", () => {
    recordHistory(users, "where", "a = 1");
    recordHistory(users, "where", "b = 2");
    recordHistory(users, "where", "  a = 1  ");
    expect(historyEntries(users, "where")).toEqual(["a = 1", "b = 2"]);
    recordHistory(users, "where", "   ");
    expect(historyEntries(users, "where")).toEqual(["a = 1", "b = 2"]);
  });

  it("caps the list at 20 entries", () => {
    for (let i = 0; i < 25; i++) recordHistory(users, "where", `n = ${i}`);
    const entries = historyEntries(users, "where");
    expect(entries).toHaveLength(20);
    expect(entries[0]).toBe("n = 24");
    expect(entries.at(-1)).toBe("n = 5");
  });

  it("removes one entry and clears only the requested list", () => {
    recordHistory(users, "where", "a = 1");
    recordHistory(users, "where", "b = 2");
    recordHistory(users, "order", "id");
    expect(removeHistory(users, "where", "a = 1")).toEqual(["b = 2"]);
    expect(historyEntries(users, "order")).toEqual(["id"]);
    expect(clearHistory(users, "order")).toEqual([]);
    expect(historyEntries(users, "order")).toEqual([]);
    expect(historyEntries(users, "where")).toEqual(["b = 2"]);
    expect(removeHistory(users, "where", "b = 2")).toEqual([]);
    expect(historyEntries(users, "where")).toEqual([]);
  });

  it("ignores malformed stored data", () => {
    localStorage.setItem("openidea.database.filterHistory", "{not json");
    expect(historyEntries(users, "where")).toEqual([]);
    localStorage.setItem(
      "openidea.database.filterHistory",
      JSON.stringify({ [tableHistoryKey(users)]: { where: ["ok", 3, "", null], order: "no" } }),
    );
    expect(historyEntries(users, "where")).toEqual(["ok"]);
    expect(historyEntries(users, "order")).toEqual([]);
  });
});
