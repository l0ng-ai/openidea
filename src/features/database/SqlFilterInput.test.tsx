import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { useState } from "react";
import { SqlFilterInput } from "./SqlFilterInput";

describe("table SQL completion", () => {
  it.each(["where", "order"] as const)("suggests the current table columns in %s", (kind) => {
    function Example() {
      const [value, setValue] = useState("");
      return (
        <SqlFilterInput
          value={value}
          onChange={setValue}
          onKeyDown={vi.fn()}
          kind={kind}
          schema="main"
          table="users"
          columns={[
            { name: "email", type: "text" },
            { name: "id", type: "integer" },
          ]}
          driver="sqlite"
        />
      );
    }
    render(<Example />);
    const input = screen.getByRole("textbox");
    fireEvent.change(input, { target: { value: "ema", selectionStart: 3 } });
    expect(screen.getByRole("option", { name: /email/i })).toBeTruthy();
    expect(screen.queryByRole("option", { name: /^id /i })).toBeNull();
    fireEvent.keyDown(input, { key: "Enter" });
    expect((input as HTMLInputElement).value).toBe("email");
  });
});

describe("empty field completion", () => {
  const columns = [
    { name: "email", type: "text" },
    { name: "id", type: "integer" },
    { name: "name", type: "text" },
  ];
  function Example({ kind, columns: cols = columns }: { kind: "where" | "order"; columns?: typeof columns }) {
    const [value, setValue] = useState("");
    return (
      <SqlFilterInput
        value={value}
        onChange={setValue}
        onKeyDown={vi.fn()}
        kind={kind}
        schema="main"
        table="users"
        columns={cols}
        driver="sqlite"
      />
    );
  }

  it.each(["where", "order"] as const)("focusing an empty %s field lists every column", (kind) => {
    render(<Example kind={kind} />);
    const input = screen.getByRole("textbox");
    fireEvent.focus(input);
    for (const c of columns) expect(screen.getByRole("option", { name: new RegExp(c.name) })).toBeTruthy();
  });

  it.each(["where", "order"] as const)("Ctrl+Space lists every column in an empty or cleared %s field", (kind) => {
    render(<Example kind={kind} />);
    const input = screen.getByRole("textbox");
    fireEvent.focus(input);
    fireEvent.keyDown(input, { key: "Escape" });
    expect(screen.queryByRole("listbox")).toBeNull();
    fireEvent.keyDown(input, { key: " ", ctrlKey: true });
    expect(screen.getAllByRole("option").length).toBeGreaterThanOrEqual(columns.length);
    fireEvent.change(input, { target: { value: "e", selectionStart: 1 } });
    expect(screen.getByRole("option", { name: /email/i })).toBeTruthy();
    fireEvent.change(input, { target: { value: "", selectionStart: 0 } });
    fireEvent.keyDown(input, { key: " ", ctrlKey: true });
    for (const c of columns) expect(screen.getByRole("option", { name: new RegExp(c.name) })).toBeTruthy();
  });

  it("shows columns beyond the first 30 and scrolls the active one into view", () => {
    const scroll = vi.fn();
    const define = Object.getOwnPropertyDescriptor(Element.prototype, "scrollIntoView");
    Object.defineProperty(Element.prototype, "scrollIntoView", { value: scroll, configurable: true, writable: true });
    try {
      const many = Array.from({ length: 40 }, (_, i) => ({
        name: `col_${String(i).padStart(2, "0")}`,
        type: "text",
      }));
      render(<Example kind="where" columns={many} />);
      const input = screen.getByRole("textbox");
      fireEvent.focus(input);
      const options = screen.getAllByRole("option");
      expect(options.filter((o) => o.textContent?.includes("col_"))).toHaveLength(40);
      for (let i = 0; i < 35; i++) fireEvent.keyDown(input, { key: "ArrowDown" });
      const active = options.find((o) => o.getAttribute("aria-selected") === "true");
      expect(active?.textContent).toContain("col_35");
      expect(scroll).toHaveBeenCalled();
    } finally {
      if (define) Object.defineProperty(Element.prototype, "scrollIntoView", define);
      else Reflect.deleteProperty(Element.prototype, "scrollIntoView");
    }
  });

  it("keeps typing while the list is open and closes it with Esc", () => {
    render(<Example kind="where" />);
    const input = screen.getByRole("textbox") as HTMLInputElement;
    fireEvent.focus(input);
    fireEvent.change(input, { target: { value: "em", selectionStart: 2 } });
    expect(screen.getByRole("option", { name: /email/i })).toBeTruthy();
    fireEvent.keyDown(input, { key: "Escape" });
    expect(screen.queryByRole("listbox")).toBeNull();
  });
});

describe("column matching", () => {
  const productColumns = ["id", "product_id", "inventory", "shipping", "parent_rowid"];
  function Example({ kind, onKeyDown = vi.fn() }: { kind: "where" | "order"; onKeyDown?: () => void }) {
    const [value, setValue] = useState("");
    return (
      <SqlFilterInput
        value={value}
        onChange={setValue}
        onKeyDown={onKeyDown}
        kind={kind}
        schema="main"
        table="products"
        columns={productColumns.map((name) => ({ name, type: "integer" }))}
        driver="sqlite"
      />
    );
  }
  const type = (input: HTMLElement, value: string) =>
    fireEvent.change(input, { target: { value, selectionStart: value.length } });

  it.each([
    ["where", "proid"],
    ["order", "proid"],
    ["where", "pdt"],
    ["order", "pdt"],
  ] as const)("Ctrl+Space in %s lists columns as the console does (%s)", (kind, typed) => {
    render(<Example kind={kind} />);
    const input = screen.getByRole("textbox") as HTMLInputElement;
    type(input, typed);
    expect(screen.queryByRole("option", { name: /product_id/ })).toBeNull();
    fireEvent.keyDown(input, { key: " ", ctrlKey: true });
    expect(screen.getByRole("option", { name: /product_id/ })).toBeTruthy();
    fireEvent.keyDown(input, { key: "Enter" });
    expect(input.value).toBe("product_id");
  });

  it.each(["where", "order"] as const)("stops loose matching after accepting a completion in %s", (kind) => {
    render(<Example kind={kind} />);
    const input = screen.getByRole("textbox") as HTMLInputElement;
    type(input, "proid");
    fireEvent.keyDown(input, { key: " ", ctrlKey: true });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(input.value).toBe("product_id");
    type(input, "oid");
    expect(screen.queryByRole("option", { name: /product_id/ })).toBeNull();
  });

  it("lists prefix matches first after Ctrl+Space", () => {
    render(<Example kind="where" />);
    const input = screen.getByRole("textbox") as HTMLInputElement;
    type(input, "in");
    fireEvent.keyDown(input, { key: " ", ctrlKey: true });
    const labels = screen.getAllByRole("option").map((o) => o.textContent ?? "");
    const prefixed = labels.map((l) => l.toLowerCase().startsWith("in"));
    expect(prefixed).toEqual([...prefixed].sort((a, b) => Number(b) - Number(a)));
    expect(labels.some((l) => l.startsWith("shipping"))).toBe(true);
    fireEvent.keyDown(input, { key: "Enter" });
    expect(input.value).toBe("inventory");
  });

  it.each(["id = rowid", "id = oid"])("applies %s on Enter while typing", (typed) => {
    const onKeyDown = vi.fn();
    render(<Example kind="where" onKeyDown={onKeyDown} />);
    const input = screen.getByRole("textbox") as HTMLInputElement;
    type(input, typed);
    fireEvent.keyDown(input, { key: "Enter" });
    expect(input.value).toBe(typed);
    expect(onKeyDown).toHaveBeenCalledWith(expect.objectContaining({ key: "Enter" }));
  });

  it("leaves ↓ to the field (its filter history) while typing", () => {
    const onKeyDown = vi.fn();
    render(<Example kind="where" onKeyDown={onKeyDown} />);
    const input = screen.getByRole("textbox") as HTMLInputElement;
    type(input, "id = oid");
    fireEvent.keyDown(input, { key: "ArrowDown" });
    expect(onKeyDown).toHaveBeenCalledWith(expect.objectContaining({ key: "ArrowDown" }));
  });

  it("keeps narrowing the Ctrl+Space list while typing on in the word", () => {
    render(<Example kind="where" />);
    const input = screen.getByRole("textbox") as HTMLInputElement;
    type(input, "p");
    fireEvent.keyDown(input, { key: " ", ctrlKey: true });
    type(input, "pd");
    expect(screen.getByRole("option", { name: /product_id/ })).toBeTruthy();
    type(input, "pd = o");
    expect(screen.queryByRole("option", { name: /product_id/ })).toBeNull();
  });

  it("returns to prefix matching after Ctrl+Space and Esc", () => {
    const onKeyDown = vi.fn();
    render(<Example kind="where" onKeyDown={onKeyDown} />);
    const input = screen.getByRole("textbox") as HTMLInputElement;
    type(input, "id = oi");
    fireEvent.keyDown(input, { key: " ", ctrlKey: true });
    expect(screen.getByRole("option", { name: /product_id/ })).toBeTruthy();
    fireEvent.keyDown(input, { key: "Escape" });
    type(input, "id = oid");
    expect(screen.queryByRole("option", { name: /product_id/ })).toBeNull();
    fireEvent.keyDown(input, { key: "Enter" });
    expect(input.value).toBe("id = oid");
    expect(onKeyDown).toHaveBeenCalledWith(expect.objectContaining({ key: "Enter" }));
  });

  it("returns to prefix matching after Ctrl+Space and leaving the field", () => {
    const onKeyDown = vi.fn();
    render(<Example kind="where" onKeyDown={onKeyDown} />);
    const input = screen.getByRole("textbox") as HTMLInputElement;
    type(input, "id = oi");
    fireEvent.keyDown(input, { key: " ", ctrlKey: true });
    expect(screen.getByRole("option", { name: /product_id/ })).toBeTruthy();
    fireEvent.blur(input);
    fireEvent.focus(input);
    type(input, "id = oid");
    fireEvent.keyDown(input, { key: "Enter" });
    expect(input.value).toBe("id = oid");
    expect(onKeyDown).toHaveBeenCalledWith(expect.objectContaining({ key: "Enter" }));
  });

  it.each([
    ["a click", (input: HTMLElement) => fireEvent.click(input)],
    ["a caret move", (input: HTMLElement) => fireEvent.keyDown(input, { key: "ArrowLeft" })],
  ])("returns to prefix matching after Ctrl+Space and %s", (_, move) => {
    const onKeyDown = vi.fn();
    render(<Example kind="where" onKeyDown={onKeyDown} />);
    const input = screen.getByRole("textbox") as HTMLInputElement;
    type(input, "id = oid");
    fireEvent.keyDown(input, { key: " ", ctrlKey: true });
    expect(screen.getByRole("option", { name: /product_id/ })).toBeTruthy();
    move(input);
    fireEvent.keyDown(input, { key: "Enter" });
    expect(input.value).toBe("id = oid");
    expect(onKeyDown).toHaveBeenCalledWith(expect.objectContaining({ key: "Enter" }));
  });
});

describe("SQL filter typing", () => {
  function Example() {
    const [value, setValue] = useState("");
    return (
      <SqlFilterInput
        value={value}
        onChange={setValue}
        onKeyDown={vi.fn()}
        kind="where"
        schema="main"
        table="users"
        columns={[{ name: "email", type: "text" }]}
        driver="sqlite"
      />
    );
  }
  it.each([
    ["'", "''"],
    ['"', '""'],
    ["(", "()"],
  ])("pairs %s without opening completion", (key, paired) => {
    render(<Example />);
    const input = screen.getByRole("textbox") as HTMLInputElement;
    fireEvent.keyDown(input, { key });
    expect(input.value).toBe(paired);
    expect(input.selectionStart).toBe(1);
    expect(screen.queryByRole("listbox")).toBeNull();
  });
  it.each([" ", "'", '"', "("])("does not automatically complete after %s", (character) => {
    render(<Example />);
    const input = screen.getByRole("textbox");
    fireEvent.change(input, { target: { value: character, selectionStart: 1 } });
    expect(screen.queryByRole("listbox")).toBeNull();
  });
});
