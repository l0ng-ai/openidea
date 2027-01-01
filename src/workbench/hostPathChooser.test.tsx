import { expect, it, vi } from "vitest";
import { act, fireEvent, render, screen } from "@testing-library/react";

vi.mock("@/platform/ipc", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/platform/ipc")>();
  return {
    ...real,
    isTauri: () => true,
    commands: {
      ...real.commands,
      fsReadDir: vi.fn(async () => ({
        status: "ok",
        data: [
          { name: "ext", path: "/work/lib/ext", kind: "dir" },
          { name: "a.jar", path: "/work/lib/a.jar", kind: "file" },
        ],
      })),
    },
  };
});

import { choosePaths } from "@/platform/choosePath";
import { InputDialogsHost } from "./inputDialogs";

it("checks files and folders together when the chooser accepts both", async () => {
  render(<InputDialogsHost />);
  let picked: Promise<string[]> | undefined;
  act(() => {
    picked = choosePaths({
      directory: false,
      allowDirectory: true,
      title: "JAR or Directory…",
      defaultPath: "/work/lib",
    });
  });
  fireEvent.click(await screen.findByRole("checkbox", { name: "ext" }));
  fireEvent.click(screen.getByRole("checkbox", { name: "a.jar" }));
  fireEvent.click(screen.getByRole("button", { name: "OK" }));
  expect(await picked).toEqual(["/work/lib/ext", "/work/lib/a.jar"]);
});
