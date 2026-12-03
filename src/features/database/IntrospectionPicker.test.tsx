import { act, fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { IntrospectionPicker } from "./IntrospectionPicker";

describe("introspection picker", () => {
  it("selects only the names matching the filter", async () => {
    const onApply = vi.fn(async () => {});
    render(
      <IntrospectionPicker
        title="Choose databases"
        kind="databases"
        names={{
          available: ["chekhov_dev", "dickens_dev", "dickens_uat"],
          visible: ["chekhov_dev"],
          restore: () => ["chekhov_dev"],
        }}
        initial={{ all: false, names: ["chekhov_dev"] }}
        tabIndex={0}
        protectedRules={false}
        editableName={() => true}
        onLoad={() => {}}
        onApply={onApply}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Choose databases" }));
    expect(screen.queryByRole("checkbox", { name: "Select all filtered" })).toBeNull();
    fireEvent.change(screen.getByLabelText("Filter names"), { target: { value: "dickens" } });
    fireEvent.click(screen.getByRole("checkbox", { name: "Select all filtered" }));
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Apply" })));

    expect(onApply).toHaveBeenCalledWith({
      all: false,
      names: ["chekhov_dev", "dickens_dev", "dickens_uat"],
    });
  });
});
