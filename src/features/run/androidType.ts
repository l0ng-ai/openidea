/**
 * Android App run configurations: one per application module of the Gradle sync
 * (`ide-host` `ops/run/android.rs`). The host builds the module's selected variant, installs
 * the APK on the device chosen in the title bar (`ANDROID_SERIAL`, `androidDevices.ts`) and
 * starts it; Stop force-stops the app. Here: the editor's fields, the recovery a failed
 * install offers, and the Logcat offer after a launch.
 */
import { call, commands, type RunConfig } from "@/platform/ipc";
import { ADB_SOURCE_ENV, LOCAL_ADB_SOURCE } from "@/platform/android";
import { executeAction, getAction } from "@/platform/actions";
import { useAndroidModules } from "@/platform/android";
import { buildToolRecovery } from "@/platform/buildToolRecovery";
import { tx } from "@/platform/i18n";
import { isRemoteWindow } from "@/platform/remote";
import { notifications, type RunConfigTypeContribution } from "@/workbench/contributions";
import { confirm } from "@/workbench/messages";
import { chosenDevice } from "./devices";

export const ANDROID_KIND = "android";
const DEFAULT_INSTALL_FLAGS = "-r -t";

/** The application modules of the last sync, for the Module field. */
function moduleOptions(current: string) {
  const options = useAndroidModules
    .getState()
    .modules.filter((m) => m.kind === "application")
    .map((m) => ({ value: m.path, label: m.path, detail: m.selected }));
  if (current && !options.some((o) => o.value === current))
    options.push({ value: current, label: current, detail: "" });
  return options;
}

export const androidType: RunConfigTypeContribution = {
  id: ANDROID_KIND,
  label: "Android App",
  icon: "project-android",
  description: "Build an Android app module's selected variant, install it on the chosen device and start it",
  defaults: { launch: "default", installFlags: DEFAULT_INSTALL_FLAGS },
  // The module sets the folder; the device, not the IDE, holds the app's environment.
  ownsWorkingDirectory: true,
  ownsEnvironment: true,
  terminal: false,
  fields: [
    {
      key: "module",
      label: "Module",
      control: "select",
      required: true,
      hint: "Builds the variant chosen in Build Variants",
      loadOptions: async (value) => moduleOptions(value),
    },
    {
      key: "launch",
      label: "Launch",
      control: "select",
      options: [
        { value: "default", label: "Default Activity" },
        { value: "activity", label: "Specified Activity" },
        { value: "deepLink", label: "Deep Link" },
        { value: "nothing", label: "Nothing" },
      ],
    },
    {
      key: "activity",
      label: "Activity class",
      mono: true,
      required: true,
      placeholder: "e.g. .MainActivity",
      hint: "A name starting with a dot is relative to the module's namespace",
      visible: (p) => p.launch === "activity",
    },
    {
      key: "deepLink",
      label: "URL",
      mono: true,
      required: true,
      placeholder: "myapp://path",
      visible: (p) => p.launch === "deepLink",
    },
    {
      key: "amFlags",
      label: "Launch flags",
      control: "arguments",
      mono: true,
      placeholder: "e.g. --activity-clear-top",
      hint: "Added to am start",
      visible: (p) => p.launch !== "nothing",
    },
    {
      key: "installFlags",
      label: "Install flags",
      control: "arguments",
      mono: true,
      placeholder: DEFAULT_INSTALL_FLAGS,
      hint: "adb install options: -r replaces the installed app, -t allows test-only APKs, -d allows a downgrade",
    },
  ],
  // The device chooser lists this computer's devices, while a remote project builds and runs adb on its host.
  prepareLaunch: async (config) => {
    if (isRemoteWindow())
      throw new Error(
        tx(
          "Android App configurations don't run in remote development yet: the device chooser lists this computer's devices, but the build and adb would run on the remote host",
        ),
      );
    return config;
  },
  commandLine: (p) => (p.module?.trim() ? { command: "adb", args: [] } : null),
};

/** `Uninstall <app id> from <serial> and run again` closes an install failure the installed app causes. */
const UNINSTALL = /\nUninstall (\S+) from (\S+) and run again/;

/**
 * The notification of a failed Android App run: an install blocked by the installed app's
 * signature or version offers to uninstall it (after confirming) and run again.
 */
export function androidRecovery(message: string, config: RunConfig) {
  const match = UNINSTALL.exec(message);
  if (!match) return buildToolRecovery(message);
  const [, applicationId = "", serial = ""] = match;
  const uninstall = async () => {
    const ok = await confirm({
      title: tx`Uninstall ${applicationId}`,
      message: tx`Uninstall ${applicationId} from ${serial}? Its data on the device is deleted.`,
      ok: tx`Uninstall and Run`,
      icon: "warning",
    });
    if (!ok) return;
    try {
      const source = config.env?.[ADB_SOURCE_ENV] || LOCAL_ADB_SOURCE;
      await call(commands.androidUninstall(serial, applicationId, source));
    } catch (e) {
      notifications().notify({
        group: "run",
        level: "error",
        title: tx`Could not uninstall ${applicationId}`,
        body: e instanceof Error ? e.message : String(e),
      });
      return;
    }
    await executeAction("run.runConfig", config.id);
  };
  return { body: message, actions: [{ label: tx("Uninstall and Run…"), run: () => void uninstall() }] };
}

/** After an Android App run started its app: offer the app's log in Logcat. */
export function offerLogcat(launch: RunConfig) {
  const serial = launch.env?.ANDROID_SERIAL;
  if (launch.kind !== ANDROID_KIND || !serial || launch.params?.launch === "nothing") return;
  if (!getAction("logcat.showAppLog")) return;
  const device = chosenDevice(launch)?.device.name ?? serial;
  const source = launch.env?.[ADB_SOURCE_ENV] || LOCAL_ADB_SOURCE;
  const name = launch.name;
  notifications().notify({
    group: "run",
    level: "info",
    key: "run.android-logcat",
    title: tx`${name} is running on ${device}`,
    actions: [{ label: tx("Show Logcat"), run: () => void executeAction("logcat.showAppLog", { serial, source }) }],
  });
}
