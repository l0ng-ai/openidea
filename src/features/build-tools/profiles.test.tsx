import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { useI18n } from "@/platform/i18n";
import type { BuildModel, MavenModel, ProjectInfo } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { MavenView } from "./BuildToolView";
import styles from "./BuildTools.module.css";
import { profilesArg } from "./model";
import { resetBuild, useBuild } from "./store";

vi.mock("@/platform/ipc", async (original) => {
  const real = await original<typeof import("@/platform/ipc")>();
  return {
    ...real,
    isTauri: () => true,
    call: (value: unknown) => value,
    commands: {
      ...real.commands,
      buildModel: () => Promise.resolve({ maven: null, gradle: [] }),
      runConfigs: () => Promise.resolve([]),
      buildSync: () => Promise.resolve({ maven: null, gradle: [] }),
      cancelRequest: () => Promise.resolve(),
    },
  };
});

const maven: MavenModel = {
  syncedAt: 1,
  stale: false,
  syncError: null,
  profiles: [
    { id: "dev", activeByDefault: true },
    { id: "test3", activeByDefault: true },
    { id: "luckin", activeByDefault: false },
  ],
  projects: [],
};

const model: BuildModel = { maven, gradle: [] };

beforeEach(() => {
  localStorage.clear();
  resetBuild();
  useProject.setState({ project: { root: "/p", trusted: true } as ProjectInfo });
  useBuild.setState({
    root: "/p",
    model,
    expanded: { maven: new Set(["mvn:profiles"]), gradle: new Set() },
  });
});

afterEach(() => {
  resetBuild();
});

it("renders activeByDefault profiles with a grey default check, cycles through explicit -P and -P!, and never translates profile IDs", () => {
  const prevTexts = useI18n.getState().texts;
  useI18n.setState({ texts: { ...prevTexts, dev: "开发" } });
  try {
    render(<MavenView />);

    // Profile IDs stay verbatim even when a locale contains a translation for "dev".
    const devBox = screen.getByRole("checkbox", { name: "dev" });
    const test3Box = screen.getByRole("checkbox", { name: "test3" });
    const luckinBox = screen.getByRole("checkbox", { name: "luckin" });

    const defaultClass = styles.profileDefault!;
    expect(devBox).toBeChecked();
    expect(devBox.closest("label")).toHaveClass(defaultClass);
    expect(test3Box).toBeChecked();
    expect(test3Box.closest("label")).toHaveClass(defaultClass);
    expect(luckinBox).not.toBeChecked();
    expect(luckinBox.closest("label")).not.toHaveClass(defaultClass);

    // Click test3 once: default (grey) -> explicitly enabled (solid accent check, included in -P).
    act(() => fireEvent.click(test3Box));
    expect(test3Box).toBeChecked();
    expect(test3Box.closest("label")).not.toHaveClass(defaultClass);
    expect(profilesArg(maven.profiles, useBuild.getState().settings.maven.profiles)).toBe("test3");

    // Click luckin too: both test3 and luckin are included in -P.
    act(() => fireEvent.click(luckinBox));
    expect(profilesArg(maven.profiles, useBuild.getState().settings.maven.profiles)).toBe("test3,luckin");

    // Click test3 again: explicitly enabled -> explicitly disabled (unchecked, passed as !test3).
    act(() => fireEvent.click(test3Box));
    expect(test3Box).not.toBeChecked();
    expect(profilesArg(maven.profiles, useBuild.getState().settings.maven.profiles)).toBe("!test3,luckin");

    // Click test3 a third time: explicitly disabled -> back to default (grey check).
    act(() => fireEvent.click(test3Box));
    expect(test3Box).toBeChecked();
    expect(test3Box.closest("label")).toHaveClass(defaultClass);
    expect(profilesArg(maven.profiles, useBuild.getState().settings.maven.profiles)).toBe("luckin");
  } finally {
    useI18n.setState({ texts: prevTexts });
  }
});
