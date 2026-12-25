import { afterEach, describe, expect, it } from "vitest";
import type { Sdk } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { validateSettings } from "../settings/model/schema";
import { useSettingsDialog } from "../settings/model/staging";
import { useSdks } from "../settings/languages/api";
import { javaRuntimeForFilePath, jdkMajorFromHome, moduleKeyForPath } from "./javaRuntime";

const HOME = "/p";
const SETTINGS = (modules: Record<string, { jdk: string }>) => {
  const settings = validateSettings(undefined);
  return {
    ...settings,
    projectStructure: {
      ...settings.projectStructure,
      modules: Object.fromEntries(
        Object.entries(modules).map(([key, { jdk }]) => [
          key,
          { jdk, languageLevel: "" as const, compilerOutput: "", testCompilerOutput: "", dependencies: [] },
        ]),
      ),
    },
  };
};

describe("per-module runtime JDK", () => {
  afterEach(() => {
    useSettingsDialog.setState({ base: validateSettings(undefined), globalBase: validateSettings(undefined) });
    useSdks.setState({ byKind: {} });
    useProject.setState({ project: null });
  });

  it("picks the longest matching IDE module for a path", () => {
    const settings = SETTINGS({ ".": { jdk: "/jdk-11" }, app: { jdk: "/jdk-17" }, "app/core": { jdk: "/jdk-21" } });
    expect(moduleKeyForPath(`${HOME}/app/core/src/main/java/module-info.java`, settings, HOME)).toBe("app/core");
    expect(moduleKeyForPath(`${HOME}/app/web/src/main/java/module-info.java`, settings, HOME)).toBe("app");
    expect(moduleKeyForPath(`${HOME}/README.md`, settings, HOME)).toBe(".");
    expect(moduleKeyForPath("/other/module-info.java", settings, HOME)).toBeNull();
  });

  it("reads the version from a JDK home path or a detected SDK", () => {
    expect(jdkMajorFromHome("C:/Program Files/Eclipse Adoptium/jdk-17.0.9+9", [])).toBe(17);
    expect(jdkMajorFromHome("/Library/Java/JavaVirtualMachines/temurin-21.jdk/Contents/Home", [])).toBe(21);
    const sdk = { home: "/opt/jdk/custom", version: "11.0.22" } as Sdk;
    expect(jdkMajorFromHome("/opt/jdk/custom", [sdk])).toBe(11);
    expect(jdkMajorFromHome("/opt/jdk/unknown", [])).toBeNull();
  });

  it("resolves the runtime version of the module owning the file", () => {
    useProject.setState({ project: { root: HOME, name: "p" } as never });
    useSettingsDialog.setState({
      base: SETTINGS({
        ".": { jdk: "/jdk-11" },
        legacy: { jdk: "/jdk-11" },
        modern: { jdk: "/jdk-21" },
      }),
    });
    expect(javaRuntimeForFilePath(`${HOME}/legacy/src/main/java/module-info.java`)).toBe(11);
    expect(javaRuntimeForFilePath(`${HOME}/modern/src/main/java/module-info.java`)).toBe(21);
    expect(javaRuntimeForFilePath(`${HOME}/README.md`)).toBe(11);
  });
});
