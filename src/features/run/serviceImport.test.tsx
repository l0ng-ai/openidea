import { afterEach, expect, it } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { RunConfig } from "@/platform/ipc";
import { pickServices, ServiceImportHost } from "./serviceImport";

afterEach(cleanup);

const config = (id: string) => ({ id, name: id, kind: "spring-boot" }) as RunConfig;

it("selects or clears every configuration with Select All", async () => {
  render(<ServiceImportHost />);
  const configs = ["a", "b", "c"].map(config);
  const picked = pickServices("spring-boot", configs, new Set(["a", "b", "c"]));
  const all = await screen.findByRole("checkbox", { name: "Select All" });
  expect(all).toBeChecked();

  fireEvent.click(all);
  for (const id of ["a", "b", "c"]) expect(screen.getByRole("checkbox", { name: id })).not.toBeChecked();
  expect(screen.getByRole("button", { name: "OK" })).toBeDisabled();

  fireEvent.click(screen.getByRole("checkbox", { name: "b" }));
  expect(all).toHaveAttribute("aria-checked", "mixed");

  fireEvent.click(all);
  expect(all).toBeChecked();
  fireEvent.click(screen.getByRole("checkbox", { name: "a" }));
  fireEvent.click(screen.getByRole("button", { name: "OK" }));
  expect(await picked).toEqual(new Set(["b", "c"]));
});
