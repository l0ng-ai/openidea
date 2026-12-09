/**
 * The built-in Android device provider of the title bar device chooser (`devices.ts`):
 * phones and running emulators from `adb`, AVDs from the emulator (`ide-android`), and the
 * emulator / Wi-Fi pairing actions. Registered while the project has Android modules.
 *
 * Ids: a phone or an emulator without a known AVD is its adb serial; an AVD, running or
 * not, is `avd:<name>`, so the choice survives restarting it. `prepare` (what runs use,
 * through `onDevice`) answers the serial, starting the AVD first when it is not running.
 */
import { call, commands, type AndroidRunTargets, type Device } from "@/platform/ipc";
import { mainAndroidModule, useAndroidModules } from "@/platform/android";
import { tx } from "@/platform/i18n";
import type { MenuItem } from "@/ui";
import {
  BUILTIN,
  refreshDevices,
  selectDevice,
  setBuiltinProvider,
  useDevices,
  type BuiltinDeviceProvider,
} from "./devices";

export const ANDROID_PROVIDER = "android-devices";
const AVD = "avd:";
/** How long a started emulator gets to come online. */
const BOOT_TIMEOUT_MS = 180_000;
const POLL_MS = 2_000;

/** Readable labels for `adb devices` states. */
function stateLabel(state: string): string {
  switch (state) {
    case "unauthorized":
      return tx("Unauthorized: allow USB debugging on the device");
    case "offline":
      return tx("Offline");
    case "no permissions":
      return tx("No permissions: check the udev rules");
    default:
      return state;
  }
}

/** `API 35`, unless the AVD's name already says it (`Pixel 9 API 35`). */
const api = (level: number | null, name = "") =>
  level === null || name.includes(`API ${level}`) ? null : tx`API ${level}`;
const join = (...parts: (string | null | undefined)[]) => parts.filter(Boolean).join(" · ") || null;

/** The chooser's devices: physical devices, then running emulators, then the AVDs that are not running. */
export function androidDeviceList(targets: AndroidRunTargets): Device[] {
  const physical: Device[] = [];
  const emulators: Device[] = [];
  for (const d of targets.devices) {
    const online = d.state === "device";
    const state = online ? null : stateLabel(d.state);
    if (d.serial.startsWith("emulator-")) {
      const avd = targets.avds.find((a) => a.serial === d.serial);
      emulators.push({
        id: avd ? AVD + avd.name : d.serial,
        name: avd?.displayName ?? d.model?.replaceAll("_", " ") ?? d.serial,
        detail: join(avd ? api(avd.apiLevel, avd.displayName) : null, d.serial, state),
        group: tx("Running Emulators"),
        running: online,
      });
    } else {
      physical.push({
        id: d.serial,
        name: d.model?.replaceAll("_", " ") ?? d.serial,
        detail: join(d.serial.includes(":") ? tx("Wi-Fi") : null, state),
        group: tx("Physical Devices"),
        running: online,
      });
    }
  }
  const stopped: Device[] = targets.avds
    .filter((a) => !a.serial)
    .map((a) => ({
      id: AVD + a.name,
      name: a.displayName,
      detail: api(a.apiLevel, a.displayName),
      group: tx("Virtual Devices"),
      running: false,
    }));
  return [...physical, ...emulators, ...stopped];
}

/** The last listing: the serial behind each device id, and why AVDs could not be listed. */
let last: { serials: Map<string, string>; avds: Set<string>; avdError: string | null } = {
  serials: new Map(),
  avds: new Set(),
  avdError: null,
};

async function list(): Promise<Device[]> {
  const targets = await call(commands.androidRunTargets());
  const serials = new Map<string, string>();
  for (const d of targets.devices) {
    const avd = targets.avds.find((a) => a.serial === d.serial);
    serials.set(avd ? AVD + avd.name : d.serial, d.serial);
  }
  last = { serials, avds: new Set(targets.avds.map((a) => a.name)), avdError: targets.avdError };
  return androidDeviceList(targets);
}

/** AVD name of a device id, or null for a phone. */
export const avdOf = (id: string) => (id.startsWith(AVD) ? id.slice(AVD.length) : null);

const online = (id: string) =>
  useDevices.getState().devices[`${BUILTIN}/${ANDROID_PROVIDER}`]?.find((d) => d.id === id);

/** Lists until AVD `name` is online; its serial. */
async function waitOnline(name: string): Promise<string> {
  const id = AVD + name;
  const deadline = Date.now() + BOOT_TIMEOUT_MS;
  for (;;) {
    // oxlint-disable-next-line no-await-in-loop -- polls one listing at a time until the emulator is online
    await refreshDevices(androidProvider);
    const serial = last.serials.get(id);
    if (serial && online(id)?.running) return serial;
    if (Date.now() > deadline) throw new Error(tx`${name} did not come online`);
    // oxlint-disable-next-line no-await-in-loop -- the pause between polls
    await new Promise((r) => setTimeout(r, POLL_MS));
  }
}

/** Starts AVD `name` (`cold`: without its snapshot) and chooses it once it is online. */
export async function launchAvd(name: string, cold: boolean): Promise<string> {
  await call(commands.androidLaunchAvd(name, cold));
  const serial = await waitOnline(name);
  const device = online(AVD + name);
  if (device) selectDevice(androidProvider, device);
  return serial;
}

/** Quits the emulator behind device `id`. */
export async function stopEmulator(id: string): Promise<void> {
  const serial = last.serials.get(id) ?? id;
  await call(commands.androidStopEmulator(serial));
  await refreshDevices(androidProvider);
}

/** The serial runs use: an AVD that is not running is started first. */
async function prepare(id: string): Promise<string> {
  const serial = last.serials.get(id);
  if (serial) return serial;
  const name = avdOf(id);
  if (name === null) return id;
  return launchAvd(name, false);
}

function menuItems(selected: Device | undefined): MenuItem[] {
  const items: MenuItem[] = [];
  const name = selected && avdOf(selected.id);
  const running = selected && last.serials.has(selected.id);
  if (name !== null && name !== undefined && last.avds.has(name) && !running) {
    items.push(
      { kind: "action", action: "run.androidLaunchAvd" },
      { kind: "action", action: "run.androidColdBootAvd" },
    );
  }
  if (selected && running && last.serials.get(selected.id)?.startsWith("emulator-")) {
    items.push({ kind: "action", action: "run.androidStopEmulator" });
  }
  if (last.avdError) items.push({ label: tx`AVDs unavailable: ${last.avdError}`, verbatim: true, disabled: true });
  items.push({ kind: "action", action: "run.androidPairWifi" });
  return items;
}

const androidProvider: BuiltinDeviceProvider = {
  pluginId: BUILTIN,
  id: ANDROID_PROVIDER,
  name: "Android",
  // Gradle's device tasks (`:app:installDebug`, `connectedAndroidTest`); the Android run configuration adds its own.
  appliesTo: "(^|[\\s:])(install|connected)[A-Z]\\w*",
  runArgs: [],
  // adb, Gradle's install tasks and the Android run configuration all honour ANDROID_SERIAL.
  env: { ANDROID_SERIAL: "${device.id}" },
  list,
  prepare,
  menuItems,
};

/** The device chosen in the title bar: what the emulator actions act on without an argument. */
export function chosenAndroidDevice(): Device | undefined {
  return useDevices.getState().selected[`${BUILTIN}/${ANDROID_PROVIDER}`];
}

let users = 0;
let unsubscribe: (() => void) | null = null;

/** Registers the provider while the project has Android modules (reference-counted; returns a disposer). */
export function initAndroidDeviceProvider(): () => void {
  if (users++ === 0) {
    const sync = () =>
      setBuiltinProvider(
        ANDROID_PROVIDER,
        mainAndroidModule(useAndroidModules.getState().modules) ? androidProvider : null,
      );
    sync();
    unsubscribe = useAndroidModules.subscribe(sync);
  }
  let done = false;
  return () => {
    if (done) return;
    done = true;
    if (--users === 0) {
      unsubscribe?.();
      unsubscribe = null;
      setBuiltinProvider(ANDROID_PROVIDER, null);
    }
  };
}

/** Lists the Android devices again (after pairing). */
export const refreshAndroidDevices = () => refreshDevices(androidProvider);
