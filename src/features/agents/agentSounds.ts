import { useProject } from "@/platform/project";
import { isSoundId, playSound } from "@/platform/sound";

/** Longer than windows take to receive the same event. */
const CLAIM_MS = 5000;

/**
 * Plays the sound picked for an agent event in Settings › Notifications. Returns whether the event
 * has one: its notification is then silent.
 */
export function playAgentSound(eventId: string, reason: "finished" | "input" | "failed"): boolean {
  const sound = useProject.getState().settings?.notifications?.agentSounds?.[reason];
  if (!isSoundId(sound)) return false;
  // Browsers offer locks to secure pages only, which the web server's may not be.
  if (!("locks" in navigator)) {
    playSound(sound);
    return true;
  }
  // Several windows can receive the event of one chat: the first to claim it plays.
  void navigator.locks.request(`openidea.agentSound:${eventId}`, { ifAvailable: true }, async (claimed) => {
    if (!claimed) return;
    playSound(sound);
    await new Promise((resolve) => setTimeout(resolve, CLAIM_MS));
  });
  return true;
}
