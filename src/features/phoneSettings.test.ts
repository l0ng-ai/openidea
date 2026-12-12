import { expect, it } from "vitest";
import { getAction } from "@/platform/actions";
import { useFormFactor } from "@/platform/formFactor";
import { useSettingsPages } from "@/workbench/contributions";
import { activatePhoneFeatures } from "./index";

it("registers phone settings before More without starting their tool windows or background services", () => {
  const previous = useFormFactor.getState();
  useFormFactor.setState({ formFactor: "phone", touch: true });
  const phone = activatePhoneFeatures();
  const pages = () => useSettingsPages.getState().pages;
  try {
    const initial = pages();
    expect(getAction("tools.install")).toBeUndefined();
    expect(getAction("todo.refresh")).toBeUndefined();

    phone.start("todo");
    expect(getAction("todo.refresh")).toBeDefined();
    expect(getAction("tools.install")).toBeUndefined();
    phone.start();
    expect(getAction("tools.install")).toBeDefined();

    expect([...pages().keys()].filter((id) => !initial.has(id))).toEqual([]);
    for (const id of [
      "languages.servers",
      "editor.todo",
      "editor.vim",
      "vcs.github",
      "editor.liveTemplates",
      "editor.general.postfixCompletion",
      "editor.fileTemplates",
    ]) {
      expect(initial.get(id)?.component, id).toBeDefined();
      expect(pages().get(id), id).toBe(initial.get(id));
    }
  } finally {
    phone.dispose();
    useFormFactor.setState(previous);
  }
  expect(pages().has("languages.servers")).toBe(false);
});
