import { describe, expect, it } from "vitest";
import { fileIconName } from "@/ui/icons";
import { templateIcon } from "../files/icon";

const template = (icon: string, extension: string, extra: { defaultName?: string; fileName?: string } = {}) => ({
  icon,
  extension,
  ...extra,
});

describe("template icons (#9311)", () => {
  it("shows the file type icon of a template added in Settings", () => {
    for (const ext of ["ts", "vue", "cs", "py"]) {
      expect(templateIcon(template("file", ext))).toBe(fileIconName(`name.${ext}`));
      expect(templateIcon(template("file", ext))).not.toBe("file");
    }
    expect(templateIcon(template("file", ".ts"))).toBe(fileIconName("name.ts"));
    expect(templateIcon(template("file", "", { defaultName: "Dockerfile" }))).toBe(fileIconName("Dockerfile"));
  });

  it("keeps a template's own icon and the generic one without an extension", () => {
    expect(templateIcon(template("class", "java"))).toBe("class");
    expect(templateIcon(template("file-jupyter", "ipynb"))).toBe("file-jupyter");
    expect(templateIcon(template("file", ""))).toBe("file");
  });
});
