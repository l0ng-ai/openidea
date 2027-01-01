/**
 * The Flutter devices of this window's project and which one launches use. The Run feature
 * shows and changes the selection, Run and Debug read it.
 */
import { create } from "zustand";
import { setContext } from "@/platform/context";
import { tx } from "@/platform/i18n";
import {
  call,
  commands,
  onIdeEvent,
  type FlutterDevice,
  type FlutterDeviceList,
  type FlutterEmulator,
  type RunConfig,
} from "@/platform/ipc";
import { notifications } from "./contributions";

const SELECTED_KEY = "openidea.flutter.device:";
/** A cold boot of a large AVD can take minutes; past this the launch is taken to have failed. */
const BOOT_TIMEOUT_MS = 180_000;

interface FlutterDevicesState {
  list: FlutterDeviceList | null;
  /** The device chosen in the toolbar; kept while it is disconnected, so it is used again on return. */
  preferred: string | null;
  root: string | null;
  chooserOpen: boolean;
  /** The emulator started from the chooser, until its device connects. */
  launching: FlutterEmulator | null;
}

export const useFlutterDevices = create<FlutterDevicesState>(() => ({
  list: null,
  preferred: null,
  root: null,
  chooserOpen: false,
  launching: null,
}));

function storedDevice(root: string): string | null {
  try {
    return localStorage.getItem(SELECTED_KEY + root);
  } catch {
    return null;
  }
}

export const isFlutterConfig = (c: RunConfig) =>
  c.kind === "flutter" || (c.debugAdapter === "dart" && c.params?.request === "attach");

export function usableFlutterDevices(list = useFlutterDevices.getState().list): FlutterDevice[] {
  return list?.devices.filter((d) => !d.unavailable) ?? [];
}

/** The toolbar's device: the chosen one while connected, else the best one connected. */
export function currentFlutterDevice(state = useFlutterDevices.getState()): FlutterDevice | null {
  const usable = usableFlutterDevices(state.list);
  return usable.find((d) => d.id === state.preferred) ?? usable[0] ?? null;
}

const VALUE_OPTIONS = new Set(["-t", "--target", "-d", "--device-id", "--flavor", "--dart-entrypoint-args"]);

/** Keep option values with their flags. A Dart entrypoint argument can itself look like a Flutter flag. */
export function flutterRunOptions(args: readonly string[]) {
  const options: ([string] | [string, string])[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    options.push(VALUE_OPTIONS.has(arg) && i + 1 < args.length ? [arg, args[++i]!] : [arg]);
  }
  return options;
}

/** A `flutter run` command line: its entry point, its device and every other argument. */
export function parseFlutterRun(args: readonly string[]) {
  let entry: string | null = null;
  let device: string | null = null;
  const rest: string[] = [];
  for (const option of flutterRunOptions(args[0] === "run" ? args.slice(1) : args)) {
    const [arg, value] = option;
    if (arg === "-t" || arg === "--target") entry = value || null;
    else if (arg.startsWith("--target=")) entry = arg.slice("--target=".length) || null;
    else if (arg === "-d" || arg === "--device-id") device = value || null;
    else if (arg.startsWith("--device-id=")) device = arg.slice("--device-id=".length) || null;
    else rest.push(...option);
  }
  return { entry, device, rest };
}

/** The device `rc` itself names, which wins over the toolbar. */
export function pinnedFlutterDevice(rc: RunConfig): string | null {
  const param = rc.params?.device?.trim();
  if (param) return param;
  return rc.kind === "flutter" ? parseFlutterRun(rc.args).device : null;
}

/** The `-d` value for launching `rc`; null leaves the choice to `flutter`. */
export function flutterDeviceFor(rc: RunConfig): string | null {
  return pinnedFlutterDevice(rc) ?? currentFlutterDevice()?.id ?? null;
}

/**
 * Which device a run of `rc` occupies; null for anything but a Flutter run. Two runs of one
 * configuration on different devices are not the same instance, so they run side by side.
 */
export function flutterInstanceKey(rc: RunConfig): string | null {
  return rc.kind === "flutter" ? flutterDeviceFor(rc) : null;
}

/**
 * `rc` fixed to the device it launches on, so that its session keeps to that device when another
 * one is chosen in the toolbar. `from` is the configuration of the session being rerun: its device
 * is used again while connected.
 */
export function onFlutterDevice(rc: RunConfig, from?: RunConfig): RunConfig {
  if (rc.kind !== "flutter" || pinnedFlutterDevice(rc)) return rc;
  const last = from && pinnedFlutterDevice(from);
  // The toolbar recorded an exact ID. A prefix could now match a different device.
  const device = last && usableFlutterDevices().some((d) => d.id === last) ? last : currentFlutterDevice()?.id;
  return device ? { ...rc, args: [...rc.args, "-d", device] } : rc;
}

/** `a` and `b` would be the same instance of one configuration: one id, and for Flutter one device. */
export function sameRunInstance(a: RunConfig, b: RunConfig): boolean {
  return a.id === b.id && flutterInstanceKey(a) === flutterInstanceKey(b);
}

/** What `flutter -d <query>` matches: an id or name, in full or by its start. */
export function matchFlutterDevice(query: string, devices: readonly FlutterDevice[]): FlutterDevice | null {
  const q = query.toLowerCase();
  return (
    devices.find((d) => d.id.toLowerCase() === q || d.name.toLowerCase() === q) ??
    devices.find((d) => d.id.toLowerCase().startsWith(q) || d.name.toLowerCase().startsWith(q)) ??
    null
  );
}

/**
 * Says so when `rc` is pinned to a device that isn't connected. The launch goes ahead: `flutter`
 * looks for the device itself, and may find one connected a moment ago.
 */
export function warnPinnedFlutterDevice(rc: RunConfig) {
  const { list } = useFlutterDevices.getState();
  const pinned = pinnedFlutterDevice(rc);
  if (!pinned || pinned === "all" || list?.status.kind !== "ready") return;
  if (matchFlutterDevice(pinned, usableFlutterDevices(list))) return;
  notifications().notify({
    group: "run",
    level: "warning",
    key: "flutter.pinnedDevice",
    title: tx`Flutter device “${pinned}” is not connected`,
    body: tx`“${rc.name}” is pinned to this device, so the launch may fail. Connect it, or change the device in the run configuration.`,
  });
}

/** Follows the project's devices (starting its `flutter daemon`) until the returned function is called. */
export function watchFlutterDevices(root: string): () => void {
  let fromEvent = false;
  const load = () => {
    fromEvent = false;
    call(commands.flutterDevices())
      .then((list) => {
        // An event that overtook the answer is newer.
        if (!fromEvent) useFlutterDevices.setState({ list });
      })
      // Restricted Mode: no daemon until the project is trusted.
      .catch(() => useFlutterDevices.setState({ list: null }));
  };
  useFlutterDevices.setState({ root, preferred: storedDevice(root), list: null });
  setContext("flutterProject", true);
  const offDevices = onIdeEvent("flutterDevices", (e) => {
    fromEvent = true;
    useFlutterDevices.setState({ list: e.list });
  });
  const offTrust = onIdeEvent("projectTrustChanged", load);
  load();
  return () => {
    offDevices();
    offTrust();
    setContext("flutterProject", false);
    useFlutterDevices.setState({ list: null, root: null, chooserOpen: false, launching: null });
  };
}

export function selectFlutterDevice(id: string) {
  const { root } = useFlutterDevices.getState();
  useFlutterDevices.setState({ preferred: id });
  try {
    if (root) localStorage.setItem(SELECTED_KEY + root, id);
  } catch {
    /* the choice lasts for this session */
  }
}

export async function restartFlutterDaemon() {
  useFlutterDevices.setState({ list: await call(commands.flutterDaemonRestart()) });
}

/** The chooser's label for starting `e`, as the Flutter plugin words it. */
export function flutterEmulatorLabel(e: FlutterEmulator): string {
  return e.platformType === "ios" ? tx("Open iOS Simulator") : tx`Open Android Emulator: ${e.name}`;
}

/** Starts `e` and selects its device once it connects. */
export async function launchFlutterEmulator(e: FlutterEmulator) {
  useFlutterDevices.setState({ launching: e });
  const booted = (list: FlutterDeviceList | null) => usableFlutterDevices(list).find((d) => d.emulatorId === e.id);
  let stop = () => {};
  const done = new Promise<FlutterDevice | null>((resolve) => {
    const timer = setTimeout(() => resolve(null), BOOT_TIMEOUT_MS);
    const off = useFlutterDevices.subscribe((s) => {
      const device = booted(s.list);
      if (device) resolve(device);
      else if (s.launching !== e) resolve(null);
    });
    stop = () => {
      clearTimeout(timer);
      off();
      resolve(null);
    };
  });
  try {
    await call(commands.flutterEmulatorLaunch(e.id));
  } catch (err) {
    stop();
    if (useFlutterDevices.getState().launching === e) useFlutterDevices.setState({ launching: null });
    notifications().notify({
      group: "run",
      level: "error",
      key: "flutter.emulator",
      title: tx`Could not start ${e.name}`,
      body: err instanceof Error ? err.message : String(err),
    });
    return;
  }
  const device = await done;
  stop();
  // Replaced by another launch, or the project closed.
  if (useFlutterDevices.getState().launching !== e) return;
  useFlutterDevices.setState({ launching: null });
  if (device) selectFlutterDevice(device.id);
  else
    notifications().notify({
      group: "run",
      level: "warning",
      key: "flutter.emulator",
      title: tx`${e.name} did not connect`,
      body: tx("It may still be starting: it appears in the device list once Flutter sees it."),
    });
}
