/**
 * The iOS Simulators of an Xcode project's window and which one launches use. The Run feature
 * shows and changes the selection; Xcode run configurations read it through `iosSimulatorFor`.
 */
import { create } from "zustand";
import { tx } from "@/platform/i18n";
import { call, commands, type IosSimulator, type RunConfig } from "@/platform/ipc";
import { notifications } from "./contributions";

const SELECTED_KEY = "openidea.ios.simulator:";
const PINNED_KEY = "openidea.ios.pinned:";

/** A simulator or device kept at the top of the chooser; the name outlives the device missing from the listing. */
export interface PinnedDestination {
  udid: string;
  name: string;
  runtime: string;
}

interface IosSimulatorsState {
  /** null: not an Xcode project, not macOS, or not loaded yet. */
  list: IosSimulator[] | null;
  error: string | null;
  /** The UDID chosen in the toolbar; kept while that simulator is missing. */
  preferred: string | null;
  root: string | null;
  /** Destinations pinned to the top of the chooser, in pin order (kept per project). */
  pinned: PinnedDestination[];
  /** A boot or shutdown under way, by UDID. */
  busy: string | null;
}

export const useIosSimulators = create<IosSimulatorsState>(() => ({
  list: null,
  error: null,
  preferred: null,
  root: null,
  pinned: [],
  busy: null,
}));

function storedSimulator(root: string): string | null {
  try {
    return localStorage.getItem(SELECTED_KEY + root);
  } catch {
    return null;
  }
}

function storedPins(root: string): PinnedDestination[] {
  try {
    const value: unknown = JSON.parse(localStorage.getItem(PINNED_KEY + root) ?? "[]");
    return Array.isArray(value)
      ? value.filter(
          (p): p is PinnedDestination =>
            !!p && typeof p.udid === "string" && typeof p.name === "string" && typeof p.runtime === "string",
        )
      : [];
  } catch {
    return [];
  }
}

/** Pins `s`, or unpins it when pinned already. */
export function togglePinnedIosSimulator(s: PinnedDestination) {
  const { root, pinned } = useIosSimulators.getState();
  const next = pinned.some((p) => p.udid === s.udid)
    ? pinned.filter((p) => p.udid !== s.udid)
    : [...pinned, { udid: s.udid, name: s.name, runtime: s.runtime }];
  useIosSimulators.setState({ pinned: next });
  try {
    if (root) localStorage.setItem(PINNED_KEY + root, JSON.stringify(next));
  } catch {
    /* the pins last for this session */
  }
}

/**
 * The toolbar's simulator: the chosen one while listed, else the backend's default
 * (`pick_simulator`): a booted simulator, then the newest iPhone. The list comes booted first,
 * then newest runtime first.
 */
export function currentIosSimulator(state = useIosSimulators.getState()): IosSimulator | null {
  const list = state.list ?? [];
  return (
    list.find((s) => s.udid === state.preferred) ??
    list.find((s) => !s.physical && s.state === "Booted") ??
    list.find((s) => !s.physical && s.name.startsWith("iPhone")) ??
    list[0] ??
    null
  );
}

/**
 * The simulator UDID to launch `rc` on: `params.simulator` when the configuration pins one,
 * else the toolbar's choice; null when there is none.
 */
export function iosSimulatorFor(rc: RunConfig): string | null {
  return rc.params?.simulator?.trim() || currentIosSimulator()?.udid || null;
}

/** Lists the simulators again; `simctl` has no change feed, so the chooser asks on every opening. */
export async function refreshIosSimulators() {
  const root = useIosSimulators.getState().root;
  try {
    const list = await call(commands.iosSimulators());
    if (useIosSimulators.getState().root === root) useIosSimulators.setState({ list, error: null });
  } catch (err) {
    // Shown only once a listing has confirmed an Xcode project: before that the call also fails
    // in Restricted Mode, on remote hosts and wherever the command is missing.
    const state = useIosSimulators.getState();
    if (state.root === root && state.list !== null)
      useIosSimulators.setState({ error: err instanceof Error ? err.message : String(err) });
  }
}

/** The chooser can be mounted more than once (title bar copies); the store is shared, so the last one out resets it. */
let watchers = 0;

/** Loads the project's simulators until the returned function is called. */
export function watchIosSimulators(root: string): () => void {
  if (watchers++ === 0 || useIosSimulators.getState().root !== root) {
    useIosSimulators.setState({
      root,
      preferred: storedSimulator(root),
      pinned: storedPins(root),
      list: null,
      error: null,
      busy: null,
    });
  }
  void refreshIosSimulators();
  return () => {
    if (--watchers === 0) useIosSimulators.setState({ list: null, error: null, root: null, pinned: [], busy: null });
  };
}

export function selectIosSimulator(udid: string) {
  const { root } = useIosSimulators.getState();
  useIosSimulators.setState({ preferred: udid });
  try {
    if (root) localStorage.setItem(SELECTED_KEY + root, udid);
  } catch {
    /* the choice lasts for this session */
  }
}

type SimulatorAct = "boot" | "shutdown" | "reboot";

async function act(s: IosSimulator, what: SimulatorAct) {
  useIosSimulators.setState({ busy: s.udid });
  try {
    if (what !== "boot") await call(commands.iosSimulatorShutdown(s.udid));
    if (what !== "shutdown") await call(commands.iosSimulatorBoot(s.udid));
  } catch (err) {
    notifications().notify({
      group: "run",
      level: "error",
      key: "ios.simulator",
      title:
        what === "boot"
          ? tx`Could not boot ${s.name}`
          : what === "reboot"
            ? tx`Could not reboot ${s.name}`
            : tx`Could not shut down ${s.name}`,
      body: err instanceof Error ? err.message : String(err),
    });
  } finally {
    useIosSimulators.setState({ busy: null });
    await refreshIosSimulators();
  }
}

export const bootIosSimulator = (s: IosSimulator) => act(s, "boot");
export const shutDownIosSimulator = (s: IosSimulator) => act(s, "shutdown");
/** Shuts the simulator down and boots it again. */
export const rebootIosSimulator = (s: IosSimulator) => act(s, "reboot");

export async function openSimulatorApp() {
  try {
    await call(commands.iosSimulatorOpenApp());
  } catch (err) {
    notifications().notify({
      group: "run",
      level: "error",
      key: "ios.simulator",
      title: tx("Could not open Simulator"),
      body: err instanceof Error ? err.message : String(err),
    });
  }
}
