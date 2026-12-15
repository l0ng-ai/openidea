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
