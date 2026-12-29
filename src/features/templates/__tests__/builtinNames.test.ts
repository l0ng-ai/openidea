import { describe, expect, it } from "vitest";
import en from "@/platform/locales/text/en.json";
import zh from "@/platform/locales/text/zh.json";
import { BUILTIN_CODE_TEMPLATES, BUILTIN_FILE_TEMPLATES } from "../files/builtins";
import { BUILTIN_TEMPLATES } from "../live/builtins";

/** Names that read the same in Chinese. */
const AS_WRITTEN = new Set(["Dockerfile", "Jupyter Notebook"]);

describe("built-in template names", () => {
  it("are translated where the New menu and dialog show them", () => {
    const texts = zh as Record<string, string>;
    const names = [...BUILTIN_FILE_TEMPLATES, ...BUILTIN_CODE_TEMPLATES].map((t) => t.name);
    expect(names.filter((name) => !AS_WRITTEN.has(name) && !texts[name])).toEqual([]);
  });

  it.each(["Django", "Flask", "HTTP Request"])("are translated for the %s live template group", (group) => {
    const texts = zh as Record<string, string>;
    const sources = en as Record<string, string>;
    const live = BUILTIN_TEMPLATES.filter((t) => t.group === group);
    expect(live.length).toBeGreaterThan(0);
    const strings = [...new Set(live.flatMap((t) => [t.group, t.description]))];
    expect(strings.filter((text) => !texts[text])).toEqual([]);
    expect(strings.filter((text) => sources[text] !== text)).toEqual([]);
  });
});
