import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import { VerbatimTextContext } from "@/platform/i18n";
import { CheckboxGroup, RadioGroup, SegmentedControl, type ChoiceOption } from "./ChoiceGroup";
import { Slider } from "./Slider";
import { ColorInput } from "./ColorInput";

const options: ChoiceOption<"a" | "b" | "c">[] = [
  { value: "a", label: "Alpha", detail: "First" },
  { value: "b", label: "Beta", disabled: true },
  { value: "c", label: "Gamma", icon: "folder" },
];

describe("RadioGroup", () => {
  it("checks the value, describes options by their detail and reports the chosen one", () => {
    const onChange = vi.fn();
    render(<RadioGroup aria-label="Letter" value="c" options={options} onChange={onChange} />);
    expect(screen.getByRole("radiogroup", { name: "Letter" })).toBeInTheDocument();
    expect(screen.getByRole("radio", { name: "Gamma" })).toBeChecked();
    expect(screen.getByRole("radio", { name: "Alpha" })).toHaveAccessibleDescription("First");
    expect(screen.getByRole("radio", { name: "Beta" })).toBeDisabled();
    fireEvent.click(screen.getByRole("radio", { name: "Alpha" }));
    expect(onChange).toHaveBeenCalledWith("a");
  });
});

describe("SegmentedControl", () => {
  it("has one Tab stop and moves with the arrow keys past disabled options, wrapping", () => {
    const onChange = vi.fn();
    render(<SegmentedControl aria-label="Letter" value="a" options={options} onChange={onChange} />);
    const [alpha, beta, gamma] = screen.getAllByRole("radio");
    expect([alpha, beta, gamma].map((b) => b!.getAttribute("tabindex"))).toEqual(["0", "-1", "-1"]);
    expect(alpha).toHaveAttribute("aria-checked", "true");
    expect(alpha).toHaveAttribute("data-tooltip", "First");
    expect(gamma!.querySelector("svg")).not.toBeNull();
    fireEvent.keyDown(alpha!, { key: "ArrowRight" });
    expect(onChange).toHaveBeenLastCalledWith("c");
    expect(gamma).toHaveFocus();
    fireEvent.keyDown(gamma!, { key: "ArrowRight" });
    expect(onChange).toHaveBeenCalledTimes(1); // back to the selected Alpha: no change
    expect(alpha).toHaveFocus();
    fireEvent.keyDown(alpha!, { key: "End" });
    expect(onChange).toHaveBeenLastCalledWith("c");
    fireEvent.click(beta!);
    expect(onChange).toHaveBeenCalledTimes(2);
  });

  it("shows a plugin's text as written below a VerbatimTextContext", () => {
    render(
      <VerbatimTextContext.Provider value={true}>
        <SegmentedControl value={null} options={[{ value: "x", label: "Cancel" }]} onChange={() => {}} />
      </VerbatimTextContext.Provider>,
    );
    expect(screen.getByRole("radio", { name: "Cancel" })).toHaveAttribute("tabindex", "0");
  });
});

describe("CheckboxGroup", () => {
  it("reports the checked values in the order of the options", () => {
    const onChange = vi.fn();
    render(<CheckboxGroup aria-label="Letters" values={["c"]} options={options} onChange={onChange} />);
    expect(screen.getByRole("group", { name: "Letters" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("checkbox", { name: "Alpha" }));
    expect(onChange).toHaveBeenLastCalledWith(["a", "c"]);
    fireEvent.click(screen.getByRole("checkbox", { name: "Gamma" }));
    expect(onChange).toHaveBeenLastCalledWith([]);
  });
});

describe("Slider", () => {
  it("shows its value with the step's precision and reports numbers", () => {
    const onChange = vi.fn();
    render(<Slider aria-label="Opacity" value={0.5} min={0} max={1} step={0.05} unit="%" onChange={onChange} />);
    const slider = screen.getByRole("slider", { name: "Opacity" });
    expect(slider).toHaveAttribute("aria-valuetext", "0.50%");
    fireEvent.change(slider, { target: { value: "0.7000000000000001" } });
    expect(onChange).toHaveBeenCalledWith(0.7);
  });
});

describe("ColorInput", () => {
  it("reports valid #rrggbb text in lower case and flags anything else", () => {
    const onChange = vi.fn();
    render(<ColorInput aria-label="Accent" value="#112233" onChange={onChange} />);
    const field = screen.getByRole("textbox", { name: "Accent" });
    fireEvent.change(field, { target: { value: "#ABCDEF" } });
    expect(onChange).toHaveBeenCalledWith("#abcdef");
    fireEvent.change(field, { target: { value: "blue" } });
    expect(field).toHaveAttribute("aria-invalid", "true");
    expect(onChange).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("button", { name: "Color picker" }));
    expect(screen.getByRole("dialog", { name: "Color picker" })).toBeInTheDocument();
  });
});
