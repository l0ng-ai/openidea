/**
 * The system's text-to-speech voices, through the webview's speech synthesis: what Read Aloud
 * speaks with and what its settings list. Voices come from the device and OS (local ones need
 * no network), and some engines only report them after `voiceschanged`.
 */
import { useSyncExternalStore } from "react";
import type { ReadAloudSpeed } from "@/bindings";

export function speechSynthesisOrNull(): SpeechSynthesis | null {
  if (typeof window === "undefined" || typeof SpeechSynthesisUtterance !== "function") return null;
  const speech = window.speechSynthesis;
  return typeof speech?.getVoices === "function" &&
    typeof speech.speak === "function" &&
    typeof speech.cancel === "function"
    ? speech
    : null;
}

const NO_VOICES: SpeechSynthesisVoice[] = [];
let cached: SpeechSynthesisVoice[] | null = null;

export function speechVoices(): SpeechSynthesisVoice[] {
  if (cached) return cached;
  // An empty list isn't kept: the voices may not be loaded yet.
  try {
    const voices = speechSynthesisOrNull()?.getVoices();
    if (!voices?.length) return NO_VOICES;
    cached = voices;
    return cached;
  } catch {
    return NO_VOICES;
  }
}

const listeners = new Set<() => void>();
let detach: (() => void) | undefined;

function listen(speech: SpeechSynthesis): () => void {
  const update = () => {
    cached = null;
    for (const listener of listeners) listener();
  };
  if (typeof speech.addEventListener === "function" && typeof speech.removeEventListener === "function") {
    speech.addEventListener("voiceschanged", update);
    return () => speech.removeEventListener("voiceschanged", update);
  }
  // Older WebKit may expose only the handler property, or no voice notifications at all.
  if (!("onvoiceschanged" in speech)) return () => {};
  const previous = speech.onvoiceschanged;
  const handler = (event: Event) => {
    if (typeof previous === "function") previous.call(speech, event);
    update();
  };
  speech.onvoiceschanged = handler;
  return () => {
    if (speech.onvoiceschanged === handler) speech.onvoiceschanged = previous;
  };
}

/** Settings and the Agents window share the single legacy handler and can unmount in either order. */
export function subscribeSpeechVoices(changed: () => void): () => void {
  try {
    const speech = speechSynthesisOrNull();
    if (!speech) return () => {};
    detach ??= listen(speech);
  } catch (error) {
    console.warn("Voice change notifications unavailable", error);
    return () => {};
  }
  listeners.add(changed);
  return () => {
    listeners.delete(changed);
    if (!listeners.size) {
      detach?.();
      detach = undefined;
      cached = null;
    }
  };
}

/** The voices installed on this device, updated when the system reports more. */
export function useSpeechVoices(): SpeechSynthesisVoice[] {
  return useSyncExternalStore(subscribeSpeechVoices, speechVoices, () => NO_VOICES);
}

const THAI = /[\u0E00-\u0E7F]/;

/**
 * The voice for one passage: the chosen voice (by name) when the passage is in its script,
 * else a voice for the passage's script (Thai), else null for the system's default voice.
 */
export function voiceFor(
  text: string,
  voices: readonly SpeechSynthesisVoice[],
  chosen = "",
): SpeechSynthesisVoice | null {
  const thai = THAI.test(text);
  const preferred = chosen ? voices.find((v) => v.name === chosen) : undefined;
  if (preferred && isThai(preferred) === thai) return preferred;
  if (!thai) return null;
  const candidates = voices.filter(isThai);
  return candidates.find((v) => v.localService) ?? candidates[0] ?? null;
}

const isThai = (voice: SpeechSynthesisVoice) => voice.lang.toLowerCase().startsWith("th");

export const SPEECH_RATES: Record<ReadAloudSpeed, number> = {
  slow: 0.8,
  normal: 1,
  fast: 1.25,
  faster: 1.5,
  fastest: 2,
};

/** Speaks `text` once with the voice named `chosen` (or the default one) at `speed`, after stopping other speech. */
export function previewVoice(text: string, chosen: string, speed: ReadAloudSpeed) {
  const speech = speechSynthesisOrNull();
  if (!speech) return;
  speech.cancel();
  const utterance = new SpeechSynthesisUtterance(text);
  utterance.rate = SPEECH_RATES[speed] ?? 1;
  const voice = chosen ? speechVoices().find((v) => v.name === chosen) : undefined;
  if (voice) {
    utterance.voice = voice;
    utterance.lang = voice.lang;
  }
  speech.speak(utterance);
}
