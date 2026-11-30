/**
 * Xcode schemes run on the iOS Simulator or a connected iPhone or iPad, or on the Mac for a macOS app. The host builds, installs and launches the app at
 * launch (`ide_run::xcode::prepare`); the command line here names what is built.
 */
import type { RunConfigTypeContribution } from "@/workbench/contributions";
import { iosSimulatorFor } from "@/workbench/iosSimulators";

export const xcodeType: RunConfigTypeContribution = {
  id: "xcode",
  label: "Xcode App",
  icon: "file-swift",
  description: "Build an Xcode scheme and run it on the iOS Simulator, a connected device or the Mac",
  // Debug launches the app suspended and attaches lldb-dap to it (`debugXcodeApp`).
  debugAdapter: "lldb-dap",
  fields: [
    {
      key: "container",
      label: "Project or workspace",
      mono: true,
      browse: "directory",
      required: true,
      placeholder: "App.xcodeproj",
    },
    { key: "scheme", label: "Scheme", required: true },
    { key: "configuration", label: "Build configuration", placeholder: "The scheme's" },
    {
      key: "simulator",
      label: "Simulator or device",
      mono: true,
      placeholder: "A booted simulator, else the newest iPhone",
      hint: "A simulator or device UDID (xcrun simctl list devices, xcrun devicectl list devices) pins this configuration to it; macos runs an app that also supports the Mac there",
    },
    { key: "arguments", label: "Launch arguments", mono: true },
  ],
  // A configuration without a pinned simulator runs on the toolbar's choice.
  prepareLaunch: async (config) =>
    config.params?.simulator?.trim()
      ? config
      : { ...config, params: { ...config.params, simulator: iosSimulatorFor(config) ?? "" } },
  commandLine: (p) => {
    const container = p.container?.trim() ?? "";
    if (!container || !p.scheme?.trim()) return null;
    const flag = container.endsWith(".xcworkspace") ? "-workspace" : "-project";
    const configuration = p.configuration?.trim();
    return {
      command: "xcodebuild",
      args: [flag, container, "-scheme", p.scheme.trim(), ...(configuration ? ["-configuration", configuration] : [])],
    };
  },
};
