import { expect, it } from "vitest";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { GoTypeFromJsonDialog } from "./GoTypeFromJsonDialog";
import { openTypeFromJson, useTypeFromJson } from "./semantic/go/generateFromJson";

it("explains bad input, then writes the type and starts afresh next time", () => {
  const view = new EditorView({ state: EditorState.create({ doc: "package a\n", selection: { anchor: 9 } }) });
  render(<GoTypeFromJsonDialog />);
  act(() => openTypeFromJson(view));
  const json = () => screen.getByLabelText<HTMLTextAreaElement>("JSON:");
  const name = () => screen.getByLabelText<HTMLInputElement>("Type name:");
  const generate = screen.getByRole<HTMLButtonElement>("button", { name: "Generate" });
  expect(generate.disabled).toBe(true);

  fireEvent.change(json(), { target: { value: "{" } });
  fireEvent.click(generate);
  expect(screen.getByRole("alert").textContent).toMatch(/^Invalid JSON: ./);
  fireEvent.change(json(), { target: { value: "42" } });
  expect(screen.queryByRole("alert")).toBeNull();
  fireEvent.click(generate);
  expect(screen.getByRole("alert").textContent).toBe("Enter a JSON object or array");

  fireEvent.change(json(), { target: { value: '{"a": 1}' } });
  fireEvent.change(name(), { target: { value: "func" } });
  expect(screen.getByRole("alert").textContent).toBe("Enter a valid Go type name");
  expect(generate.disabled).toBe(true);
  fireEvent.change(name(), { target: { value: " User " } });
  fireEvent.click(generate);
  expect(view.state.doc.toString()).toBe('package a\n\ntype User struct {\n\tA int `json:"a"`\n}\n');
  expect(useTypeFromJson.getState().request).toBeNull();

  act(() => openTypeFromJson(view));
  expect([name().value, json().value]).toEqual(["GeneratedType", ""]);
});
