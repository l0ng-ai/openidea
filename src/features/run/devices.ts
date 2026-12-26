/**
 * Run devices contributed by plugins (simulators, emulators, phones) or built into the
 * IDE (Android): the providers that apply to a configuration, the device chosen for it
 * (per project and provider) and what running on it adds to the configuration.
 */
import { create } from "zustand";
import { call, commands, type Device, type DeviceProvider, type RunConfig } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import type { MenuItem } from "@/ui";

const SELECTED_KEY = "openidea.run.device:";

export const providerKey = (p: Pick<DeviceProvider, "pluginId" | "id">) => `${p.pluginId}/${p.id}`;

/** `pluginId` of the providers built into the IDE. */
export const BUILTIN = "openidea";

/**
 * A provider of the IDE itself: lists and prepares its devices in the frontend instead of
 * through a plugin. Shown whenever it is registered (e.g. in Android projects), even when no
 * configuration matches `appliesTo`; runs only use its device when one does.
 */
export interface BuiltinDeviceProvider extends DeviceProvider {
  list: () => Promise<Device[]>;
  /**
   * The id runs use once the device is ready (an emulator booted); the device's own id without it.
   * Gives up when `signal` aborts (the run was stopped).
   */
  prepare?: (id: string, signal?: AbortSignal) => Promise<string>;
  /** Which configurations it may apply to at all, before `appliesTo` is matched. */
  accepts?: (config: RunConfig) => boolean;
  /** Rows after the devices (launch, stop, pair), for the chosen device. */
  menuItems?: (selected: Device | undefined) => MenuItem[];
  /**
   * Device-dependent environment that needs more than `${device.id}`/`${device.name}`
   * (Android adds the adb source alongside the prepared serial).
   */
  deviceEnv?: (device: Device, preparedId?: string) => Record<string, string>;
}

interface DevicesState {
  providers: DeviceProvider[];
  /** Registered built-in providers, after the plugins' ones. */
  builtins: BuiltinDeviceProvider[];
  /** Last listing per provider key. */
  devices: Record<string, Device[]>;
  loading: Record<string, boolean>;
  errors: Record<string, string>;
  /** Chosen device per provider key (this project). */
  selected: Record<string, Device>;
}

export const useDevices = create<DevicesState>(() => ({
  providers: [],
  builtins: [],
  devices: {},
  loading: {},
  errors: {},
  selected: {},
}));

export function isBuiltin(p: DeviceProvider): p is BuiltinDeviceProvider {
  return p.pluginId === BUILTIN && "list" in p;
}

/** Adds (or replaces, by id) a built-in provider; `null` removes the one with `id`. */
export function setBuiltinProvider(id: string, provider: BuiltinDeviceProvider | null): void {
  useDevices.setState((s) => {
    const rest = s.builtins.filter((p) => p.id !== id);
    return { builtins: provider ? [...rest, provider] : rest };
  });
}

function projectRoot(): string | null {
  return useProject.getState().project?.root ?? null;
}

function storedSelection(root: string): Record<string, Device> {
  try {
    const raw = JSON.parse(localStorage.getItem(SELECTED_KEY + root) ?? "{}") as unknown;
    return raw && typeof raw === "object" ? (raw as Record<string, Device>) : {};
  } catch {
    return {};
  }
}

function storeSelection(root: string, selected: Record<string, Device>) {
  try {
    localStorage.setItem(SELECTED_KEY + root, JSON.stringify(selected));
  } catch {
    /* storage unavailable: the choice lasts for this session */
  }
}

/** Re-reads the providers of the live plugins (and this project's stored choices). */
export async function loadDeviceProviders(): Promise<void> {
  const startRoot = projectRoot();
  let providers: DeviceProvider[] = [];
  try {
    providers = await call(commands.pluginDeviceProviders());
  } catch {
    /* no plugin host (browser, tests) */
  }
  if (projectRoot() !== startRoot) return;
  useDevices.setState({ providers, selected: startRoot ? storedSelection(startRoot) : {} });
}

const refreshSeq = new Map<string, number>();

/** Lists the devices of `provider` now; keeps the previous list on failure. */
export async function refreshDevices(provider: DeviceProvider): Promise<void> {
  const key = providerKey(provider);
  const startRoot = projectRoot();
  const seq = (refreshSeq.get(key) ?? 0) + 1;
  refreshSeq.set(key, seq);
  useDevices.setState((s) => ({ loading: { ...s.loading, [key]: true } }));
  try {
    const devices = isBuiltin(provider)
      ? await provider.list()
      : await call(commands.pluginDevices(provider.pluginId, provider.id));
    if (refreshSeq.get(key) !== seq || projectRoot() !== startRoot) return;
    useDevices.setState((s) => {
      const { [key]: _gone, ...errors } = s.errors;
      return { devices: { ...s.devices, [key]: devices }, errors };
    });
    // Nothing chosen yet: the device that is already running, as Rider does. The stored choice
    // counts even before `loadDeviceProviders` has restored it.
    const chosen = useDevices.getState().selected[key] ?? (startRoot ? storedSelection(startRoot)[key] : undefined);
    const still = chosen && devices.find((d) => d.id === chosen.id);
    if (still) selectDevice(provider, still);
    else if (!chosen) {
      const running = devices.find((d) => d.running);
      if (running) selectDevice(provider, running);
    }
  } catch (e) {
    if (refreshSeq.get(key) !== seq || projectRoot() !== startRoot) return;
    const message = e instanceof Error ? e.message : String(e);
    useDevices.setState((s) => ({ errors: { ...s.errors, [key]: message } }));
  } finally {
    if (refreshSeq.get(key) === seq) {
      useDevices.setState((s) => ({ loading: { ...s.loading, [key]: false } }));
    }
  }
}

export function selectDevice(provider: DeviceProvider, device: Device): void {
  const key = providerKey(provider);
  const root = projectRoot();
  // Before `loadDeviceProviders` restores them, the other providers' stored choices are kept too.
  const selected = { ...(root ? storedSelection(root) : {}), ...useDevices.getState().selected, [key]: device };
  useDevices.setState({ selected });
  if (root) storeSelection(root, selected);
}

/** What a provider's `appliesTo` is matched against. */
function commandLine(config: RunConfig): string {
  return [config.command, ...config.args, ...Object.values(config.params ?? {})].join(" ");
}

/** The provider whose devices `config` runs on, if any: plugins' first, then built-in ones. */
export function providerFor(
  config: RunConfig | undefined,
  providers: readonly DeviceProvider[] = useDevices.getState().providers,
  builtins: readonly BuiltinDeviceProvider[] = useDevices.getState().builtins,
): DeviceProvider | undefined {
  if (!config) return undefined;
  const line = commandLine(config);
  return [...providers, ...builtins].find((p) => {
    if (isBuiltin(p) && p.accepts && !p.accepts(config)) return false;
    try {
      return new RegExp(p.appliesTo).test(line);
    } catch {
      return false;
    }
  });
}

/**
 * The provider the title bar chooser shows: the one `config` runs on; else, without a selected
 * configuration, the first built-in one (an Android project lists its devices before it has a
 * run configuration). A built-in one is also shown for a configuration that doesn't run on a
 * device, as `inactive` (Android Studio greys its device list out for a JVM test).
 */
export function chooserProvider(
  config: RunConfig | undefined,
  providers: readonly DeviceProvider[],
  builtins: readonly BuiltinDeviceProvider[],
): { provider: DeviceProvider; inactive: boolean } | undefined {
  const matched = providerFor(config, providers, builtins);
  if (matched) return { provider: matched, inactive: false };
  const builtin = builtins[0];
  return builtin && { provider: builtin, inactive: !!config };
}

const expand = (template: string, device: Device) =>
  template.replaceAll("${device.id}", device.id).replaceAll("${device.name}", device.name);

/** The provider and chosen device `config` runs on, if both exist. */
export function chosenDevice(config: RunConfig): { provider: DeviceProvider; device: Device } | undefined {
  const provider = providerFor(config);
  const device = provider && useDevices.getState().selected[providerKey(provider)];
  return provider && device ? { provider, device } : undefined;
}

/**
 * `config` on its chosen device: the provider's run arguments appended (for runs)
 * and its environment added. Unchanged without a provider or a chosen device.
 * `id` replaces the device id (what the provider's `prepare` answered).
 */
export function withDevice(config: RunConfig, mode: "run" | "debug", id?: string): RunConfig {
  const chosen = chosenDevice(config);
  if (!chosen) return config;
  const { provider } = chosen;
  const device = id ? { ...chosen.device, id } : chosen.device;
  const env = { ...config.env };
  for (const [k, v] of Object.entries(provider.env)) env[k] = expand(v, device);
  if (isBuiltin(provider)) Object.assign(env, provider.deviceEnv?.(chosen.device, id));
  const args = mode === "run" ? [...config.args, ...provider.runArgs.map((a) => expand(a, device))] : config.args;
  return { ...config, args, env };
}

/**
 * `withDevice` after the provider got the device ready (booted an emulator); throws
 * what the provider reported when it could not.
 */
export async function onDevice(config: RunConfig, mode: "run" | "debug", signal?: AbortSignal): Promise<RunConfig> {
  const chosen = chosenDevice(config);
  if (!chosen) return config;
  const { provider, device } = chosen;
  const id = isBuiltin(provider)
    ? await (provider.prepare?.(device.id, signal) ?? device.id)
    : await call(commands.pluginDevicePrepare(provider.pluginId, provider.id, device.id));
  return withDevice(config, mode, id);
}
