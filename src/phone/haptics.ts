import { invokeRuntime } from "@/platform/tauriCore";

export type HapticKind = "selection" | "impact" | "confirm" | "longPress";

const isAndroid = () => typeof navigator !== "undefined" && navigator.userAgent.includes("Android");

/** Fire-and-forget native tactile feedback on Android (respects system haptic settings). */
export function triggerHaptic(kind: HapticKind = "selection"): void {
  if (!isAndroid()) return;
  void invokeRuntime("phone_haptic", { kind }).catch(() => {});
}
