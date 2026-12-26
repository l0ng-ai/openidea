/**
 * The built-in Android device provider of the title bar device chooser (`devices.ts`):
 * phones and running emulators from `adb`, AVDs from the emulator (`ide-android`), and the
 * emulator / Wi-Fi pairing actions. Registered while the project has Android modules.
 *
 * Ids: a phone or an emulator without a known AVD is its adb serial; an AVD, running or
 * not, is `avd:<name>`, so the choice survives restarting it. `prepare` (what runs use,
 * through `onDevice`) answers the serial, starting the AVD first when it is not running.
 */
import { call, commands, type AndroidModule, type AndroidRunTargets, type Device } from "@/platform/ipc";
import {
  ADB_SOURCE_ENV,
  LOCAL_ADB_SOURCE,
  androidDeviceKey,
  mainAndroidModule,
  splitAndroidDeviceKey,
  useAndroidModules,
} from "@/platform/android";
import { useProject } from "@/platform/project";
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
    const source = d.source || LOCAL_ADB_SOURCE;
    const online = d.state === "device";
    const state = online ? null : stateLabel(d.state);
    if (d.serial.startsWith("emulator-")) {
      const avd = targets.avds.find((a) => a.serial === d.serial && (a.source || LOCAL_ADB_SOURCE) === source);
      emulators.push({
        id: androidDeviceKey(source, avd ? AVD + avd.name : d.serial),
        name: avd?.displayName ?? d.model?.replaceAll("_", " ") ?? d.serial,
        detail: join(avd ? api(avd.apiLevel, avd.displayName) : null, d.serial, state),
        group: tx("Running Emulators"),
        running: online,
      });
    } else {
      physical.push({
        id: androidDeviceKey(source, d.serial),
        name: d.model?.replaceAll("_", " ") ?? d.serial,
        detail: join(d.serial.includes(":") ? tx("Wi-Fi") : null, state),
        group: tx("Physical Devices"),
        running: online,
      });
    }
  }
  const stopped: Device[] = targets.avds
    .filter((a) => !a.serial && (!a.source || a.source === LOCAL_ADB_SOURCE))
    .map((a) => ({
      id: androidDeviceKey(a.source, AVD + a.name),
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

/** The newest listing, maybe still running. */
let listing: Promise<Device[]> | null = null;
let listSeq = 0;

const list = (): Promise<Device[]> => (listing = listTargets());

async function listTargets(): Promise<Device[]> {
  // `refreshDevices` keeps only the newest listing, of the project it started in; so does the serial cache.
  const seq = ++listSeq;
  const root = projectRoot();
  const targets = await call(commands.androidRunTargets());
  const serials = new Map<string, string>();
  for (const d of targets.devices) {
    const source = d.source || LOCAL_ADB_SOURCE;
    const avd = targets.avds.find((a) => a.serial === d.serial && (a.source || LOCAL_ADB_SOURCE) === source);
    serials.set(androidDeviceKey(source, avd ? AVD + avd.name : d.serial), d.serial);
  }
  if (seq === listSeq && projectRoot() === root)
    last = {
      serials,
      avds: new Set(
        targets.avds.filter((a) => !a.source || a.source === LOCAL_ADB_SOURCE).map((a) => a.name),
      ),
      avdError: targets.avdError,
    };
  return androidDeviceList(targets);
}

/**
 * Refreshes the devices and waits until the newest listing is in, also one started meanwhile.
 * Throws when that one fails (`refreshDevices` only records it and keeps the previous list).
 */
async function listNow(): Promise<void> {
  await refreshDevices(androidProvider);
  for (;;) {
    const current = listing;
    try {
      // oxlint-disable-next-line no-await-in-loop -- a newer listing replaces the one waited for
      await current;
    } catch (e) {
      if (current === listing) throw e;
    }
    if (current === listing) return;
  }
}

/** AVD name of a device id, or null for a phone. */
export const avdOf = (id: string) => {
  const inner = splitAndroidDeviceKey(id).id;
  return inner.startsWith(AVD) ? inner.slice(AVD.length) : null;
};

const online = (id: string) =>
  useDevices.getState().devices[`${BUILTIN}/${ANDROID_PROVIDER}`]?.find((d) => d.id === id);

const projectRoot = () => useProject.getState().project?.root ?? null;

/** Gives up when `signal` aborted (the run was stopped) or the project is no longer `root`. */
function throwIfLeft(name: string, root: string | null, signal?: AbortSignal): void {
  signal?.throwIfAborted();
  if (projectRoot() !== root) throw new DOMException(tx`${name}: the project was closed`, "AbortError");
}

/**
 * Lists until AVD `name` (just started) is online; its serial. Gives up when `signal` aborts
 * (the run was stopped), the project is no longer `root`, the emulator exits, or after `BOOT_TIMEOUT_MS`.
 */
async function waitOnline(name: string, root: string | null, signal?: AbortSignal): Promise<string> {
  const id = AVD + name;
  const deadline = Date.now() + BOOT_TIMEOUT_MS;
  for (;;) {
    throwIfLeft(name, root, signal);
    // oxlint-disable-next-line no-await-in-loop -- polls one listing at a time until the emulator is online
    const [, exit] = await Promise.all([refreshDevices(androidProvider), call(commands.androidEmulatorExit(name))]);
    throwIfLeft(name, root, signal);
    const serial = last.serials.get(id);
    if (serial && online(id)?.running) return serial;
    if (exit !== null) throw new Error(exit);
    if (Date.now() > deadline) throw new Error(tx`${name} did not come online`);
    // oxlint-disable-next-line no-await-in-loop -- the pause between polls
    await new Promise((r) => setTimeout(r, POLL_MS));
  }
}

/**
 * Starts AVD `name` (`cold`: without its snapshot) and chooses it once it is online, unless the
 * project changed meanwhile. See `waitOnline` for when it gives up.
 */
export async function launchAvd(name: string, cold: boolean, signal?: AbortSignal): Promise<string> {
  const root = projectRoot();
  await call(commands.androidLaunchAvd(name, cold));
  const serial = await waitOnline(name, root, signal);
  const device = online(AVD + name);
  if (device && projectRoot() === root) selectDevice(androidProvider, device);
  return serial;
}

/** Quits the emulator behind device `id`. */
export async function stopEmulator(id: string): Promise<void> {
  const { source, id: inner } = splitAndroidDeviceKey(id);
  const serial = last.serials.get(id) ?? inner;
  await call(commands.androidStopEmulator(serial, source));
  await refreshDevices(androidProvider);
}

/**
 * The serial runs use: an AVD that is not running is started first, one that is still booting
 * is waited for. Lists first: an emulator may have been started or closed outside the IDE.
 */
async function prepare(id: string, signal?: AbortSignal): Promise<string> {
  const root = projectRoot();
  const { source, id: inner } = splitAndroidDeviceKey(id);
  const name = avdOf(id);
  await listNow();
  throwIfLeft(name ?? inner, root, signal);
  const serial = last.serials.get(id);
  if (name === null) return serial ?? inner;
  if (source !== LOCAL_ADB_SOURCE) return serial ?? inner;
  if (!serial) return launchAvd(name, false, signal);
  return online(id)?.running ? serial : waitOnline(name, root, signal);
}

/** What an Android App configuration (`androidType.ts`) and a configuration running adb start with. */
export const ANDROID_APP_PATTERN = "^adb(\\s|$)";

const capitalize = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * What runs on the chosen device: the Android Gradle plugin's device tasks of the synced
 * modules' variants (`install<Variant>`, `uninstall<Variant>`, `connected<Variant>AndroidTest`),
 * alone or with their module's path (`:app:installFreeDebug`). Never a JVM task (`installDist`).
 */
export function deviceTaskPattern(modules: readonly AndroidModule[]): string {
  const tasks = new Set<string>();
  const paths = new Set<string>();
  for (const m of modules) {
    if (!m.variants.length) continue;
    paths.add(escape(m.path === ":" ? ":" : `${m.path}:`));
    for (const v of m.variants) {
      const name = capitalize(v.name);
      tasks.add(`install${name}`).add(`uninstall${name}`).add(`connected${name}AndroidTest`);
    }
  }
  if (!tasks.size) return "(?!)";
  return `(^|\\s)(${[...paths].join("|")})?(${[...tasks].map(escape).join("|")})(\\s|$)`;
}

function menuItems(selected: Device | undefined): MenuItem[] {
  const items: MenuItem[] = [];
  const name = selected && avdOf(selected.id);
  const local = !selected || splitAndroidDeviceKey(selected.id).source === LOCAL_ADB_SOURCE;
  const running = selected && last.serials.has(selected.id);
  if (local && name !== null && name !== undefined && last.avds.has(name) && !running) {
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

let androidProvider: BuiltinDeviceProvider = {
  pluginId: BUILTIN,
  id: ANDROID_PROVIDER,
  name: "Android",
  // Android App configurations and adb itself, and the synced modules' device tasks (`deviceTaskPattern`).
  appliesTo: "(?!)",
  // Gradle (or the Android run configuration) only: not a shell script that mentions `installDebug`.
  accepts: (config) =>
    config.kind === "gradle" || config.kind === "android" || /(^|[\\/])gradlew?(\.bat)?$/.test(config.command),
  runArgs: [],
  env: {},
  // adb, Gradle's install tasks and the Android run configuration all honour ANDROID_SERIAL;
  // the source picks the adb server of the chosen device.
  deviceEnv: (device, preparedId) => {
    const { source, id } = splitAndroidDeviceKey(device.id);
    return { ANDROID_SERIAL: preparedId ?? id, [ADB_SOURCE_ENV]: source };
  },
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
    const sync = () => {
      const modules = useAndroidModules.getState().modules;
      androidProvider = { ...androidProvider, appliesTo: `${ANDROID_APP_PATTERN}|${deviceTaskPattern(modules)}` };
      setBuiltinProvider(ANDROID_PROVIDER, mainAndroidModule(modules) ? androidProvider : null);
    };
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
