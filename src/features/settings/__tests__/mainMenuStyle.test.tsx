import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { usePlatform } from "@/platform/platformInfo";
import { validateAppearanceExtras } from "../model/behaviorSchema";
import { useSettingsDialog } from "../model/staging";
import { BEHAVIOR_PAGES } from "../pages/behavior";

const savedPlatform = usePlatform.getState();
const savedDialog = useSettingsDialog.getState();
afterEach(() => {
  usePlatform.setState(savedPlatform);
  useSettingsDialog.setState(savedDialog);
});
const option = BEHAVIOR_PAGES.find((p) => p.id === "appearance")!
  .sections!.find((s) => s.title === "UI Options")!
  .options.find((o) => o.kind === "custom")!;
if (option.kind !== "custom") throw new Error("UI Options missing");
const MainMenuStyleRow = option.component;

describe("Main menu appearance setting", () => {
  it.each(["windows", "linux"])("offers both styles on a frameless %s title bar", async (os) => {
    usePlatform.setState({ os, framelessTitleBar: true });
    render(<MainMenuStyleRow />);
    const select = screen.getByRole("button", { name: "Main menu" });
    expect(select).toHaveTextContent("Hamburger button");
    fireEvent.click(select);
    fireEvent.click(await screen.findByRole("option", { name: "Merged with main toolbar" }));
    expect(select).toHaveTextContent("Merged with main toolbar");
    expect(useSettingsDialog.getState().staged["global|appearance.mainMenuStyle"]?.value).toBe("merged");
  });

  it.each(["macos", "web", "linux"])("hides the setting without the frameless menu (%s)", (os) => {
    usePlatform.setState({ os, framelessTitleBar: false });
    render(<MainMenuStyleRow />);
    expect(screen.queryByText("Main menu")).toBeNull();
    expect(screen.queryByRole("button", { name: "Main menu" })).toBeNull();
    act(() => usePlatform.setState({ os: "windows", framelessTitleBar: true }));
    expect(screen.getByRole("button", { name: "Main menu" })).toBeInTheDocument();
  });

  it("defaults the native title bar off and keeps only a boolean", () => {
    expect(validateAppearanceExtras({}).nativeTitleBar).toBe(false);
    expect(validateAppearanceExtras({ nativeTitleBar: "yes" }).nativeTitleBar).toBe(false);
    expect(validateAppearanceExtras({ nativeTitleBar: true }).nativeTitleBar).toBe(true);
  });

  it("preserves the hamburger default for existing or invalid settings", () => {
    expect(validateAppearanceExtras({}).mainMenuStyle).toBe("hamburger");
    expect(validateAppearanceExtras({ mainMenuStyle: "unknown" }).mainMenuStyle).toBe("hamburger");
    expect(validateAppearanceExtras({ mainMenuStyle: "merged" }).mainMenuStyle).toBe("merged");
    expect(validateAppearanceExtras({ mainMenuStyle: "toolbar" }).mainMenuStyle).toBe("toolbar");
  });
});

describe("Native title bar setting", () => {
  const nativeOption = BEHAVIOR_PAGES.find((p) => p.id === "appearance")!
    .sections!.find((s) => s.title === "UI Options")!
    .options.find((o) => o.kind === "custom" && o.label === "Use native window title bar")!;
  if (nativeOption.kind !== "custom") throw new Error("native title bar option missing");
  const NativeTitleBarRow = nativeOption.component;

  it("stages the choice on a Linux desktop", () => {
    usePlatform.setState({ os: "linux", framelessTitleBar: true });
    render(<NativeTitleBarRow />);
    fireEvent.click(screen.getByRole("checkbox", { name: /Use native window title bar/ }));
    expect(useSettingsDialog.getState().staged["global|appearance.nativeTitleBar"]?.value).toBe(true);
  });

  it.each([
    { os: "windows", framelessTitleBar: true },
    { os: "macos", framelessTitleBar: false },
    { os: "linux", framelessTitleBar: false },
  ])("is hidden where the desktop frame is not an option (%j)", (platform) => {
    usePlatform.setState(platform);
    render(<NativeTitleBarRow />);
    expect(screen.queryByText("Use native window title bar")).toBeNull();
  });
});
