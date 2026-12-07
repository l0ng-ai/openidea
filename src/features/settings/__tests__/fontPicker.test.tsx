import { useState } from "react";
import { afterEach, beforeEach, expect, it } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { useSystemFontStore } from "@/platform/systemFonts";
import { FontPicker } from "../components/FontPicker";

beforeEach(() => {
  useSystemFontStore.setState({
    status: "ready",
    source: "native",
    fonts: [
      { name: "Andale Mono", monospaced: true },
      { name: "Helvetica", monospaced: false },
      { name: "Inter", monospaced: false },
      { name: "JetBrains Mono", monospaced: true },
    ],
  });
});

afterEach(cleanup);

function Picker({ initial }: { initial: string }) {
  const [value, setValue] = useState(initial);
  return <FontPicker label="UI font" value={value} onChange={setValue} defaultFamily="Inter" />;
}

const picker = (value: string) => render(<Picker initial={value} />);

it("selects the current family when the list opens and marks the default one", () => {
  picker("Helvetica");
  fireEvent.focus(screen.getByRole("combobox", { name: "UI font" }));
  const options = screen.getAllByRole("option");
  expect(options.map((o) => o.getAttribute("aria-selected"))).toEqual(["false", "true", "false", "false"]);
  expect(screen.getByRole("option", { name: /Inter/ }).textContent).toBe("InterDefault");
  expect(screen.getByRole("option", { name: /JetBrains Mono/ }).textContent).toBe("JetBrains MonoBundled");
});

it("shows the default family while the field is cleared", () => {
  picker("Helvetica");
  const input = screen.getByRole("combobox", { name: "UI font" });
  fireEvent.focus(input);
  fireEvent.change(input, { target: { value: "" } });
  expect(input).toHaveProperty("value", "");
  expect(input.getAttribute("placeholder")).toBe("Inter");
  // Typing filters the list; nothing is preselected then.
  fireEvent.change(input, { target: { value: "Mono" } });
  expect(screen.getAllByRole("option").every((o) => o.getAttribute("aria-selected") === "false")).toBe(true);
});
