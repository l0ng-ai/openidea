import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";
import { afterEach, expect, it } from "vitest";
import { useProject } from "@/platform/project";
import { loadLanguages } from "../everywhere/deps";

const previous = useProject.getState();

afterEach(() => {
  useProject.setState(previous, true);
  clearMocks();
});

it("offers the custom file types as they are now, on top of the list loaded once", async () => {
  mockIPC((cmd) => (cmd === "languages" ? [{ id: "ini", name: "INI", extensions: ["ini"] }] : null));
  const names = async () => (await loadLanguages()).map((l) => l.name);
  expect(await names()).toEqual(["INI"]);
  useProject.setState({ settings: { files: { customFileTypes: { "custom-acme": { name: "Acme" } } } } as never });
  expect(await names()).toEqual(["INI", "Acme"]);
});
