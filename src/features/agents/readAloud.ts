/**
 * Read Aloud for agent replies: the webview's speech synthesis (system voices, no network for
 * local ones) reads a reply's prose. Code blocks, tables, images and HTML are skipped, links
 * read as their text. One reply speaks at a time; Thai passages use a Thai voice.
 */
import { Marked, type Token } from "marked";
import { create } from "zustand";

interface ReadAloudState {
  /** Speech synthesis exists and has at least one voice. */
  available: boolean;
  /** The reply text being read, or null. */
  speaking: string | null;
}

export const useReadAloud = create<ReadAloudState>(() => ({ available: false, speaking: null }));

const lexer = new Marked();
/** Longer passages are split at sentence ends: some engines stop long utterances early. */
const MAX_CHUNK = 240;
const THAI = /[\u0E00-\u0E7F]/;
const EMOJI = /[\p{Extended_Pictographic}\uFE0F\u200D]/gu;

function synth(): SpeechSynthesis | null {
  return typeof window !== "undefined" && "speechSynthesis" in window ? window.speechSynthesis : null;
}

function inline(tokens: Token[] | undefined): string {
  let out = "";
  for (const t of tokens ?? []) {
    switch (t.type) {
      case "image":
      case "html":
        break;
      case "br":
        out += " ";
        break;
      case "codespan":
      case "escape":
        out += t.text;
        break;
      default:
        out += "tokens" in t && Array.isArray(t.tokens) ? inline(t.tokens) : "text" in t ? String(t.text) : "";
    }
  }
  return out;
}

function blocks(tokens: Token[], out: string[]) {
  for (const t of tokens) {
    switch (t.type) {
      case "heading":
      case "paragraph":
        out.push(inline(t.tokens));
        break;
      case "text":
        out.push(t.tokens ? inline(t.tokens) : t.text);
        break;
      case "blockquote":
        blocks(t.tokens ?? [], out);
        break;
      case "list":
        for (const item of t.items) blocks(item.tokens, out);
        break;
      default:
        // code, table, html, hr, space: nothing to read.
        break;
    }
  }
}

/** The passages of a Markdown reply worth reading aloud, one per paragraph or list item. */
export function speakableParts(markdown: string): string[] {
  const out: string[] = [];
  blocks(lexer.lexer(markdown), out);
  return (
    out
      // Emoji would be read out by name ("airplane").
      .map((p) => p.replace(EMOJI, "").replace(/\s+/g, " ").trim())
      .filter((p) => /[\p{L}\p{N}]/u.test(p))
  );
}

/** Splits a passage at sentence ends so no piece is much longer than `max`. */
export function chunks(part: string, max = MAX_CHUNK): string[] {
  if (part.length <= max) return [part];
  const sentences = part.match(/[^.!?。！？]+[.!?。！？]*\s*/g) ?? [part];
  const out: string[] = [];
  let current = "";
  for (const s of sentences) {
    if (current && current.length + s.length > max) {
      out.push(current.trim());
      current = "";
    }
    current += s;
  }
  if (current.trim()) out.push(current.trim());
  return out;
}

function voiceFor(text: string, voices: SpeechSynthesisVoice[]): SpeechSynthesisVoice | null {
  if (!THAI.test(text)) return null;
  const thai = voices.filter((v) => v.lang.toLowerCase().startsWith("th"));
  return thai.find((v) => v.localService) ?? thai[0] ?? null;
}

let session = 0;

/** Stops whatever reply is being read. */
export function stopReading() {
  session++;
  synth()?.cancel();
  useReadAloud.setState({ speaking: null });
}

/** Reads `text` aloud, or stops if it is the reply being read. */
export function toggleReadAloud(text: string) {
  const speech = synth();
  if (!speech) return;
  const wasSpeaking = useReadAloud.getState().speaking === text;
  stopReading();
  if (wasSpeaking) return;
  const pieces = speakableParts(text).flatMap((p) => chunks(p));
  if (!pieces.length) return;
  const id = session;
  const voices = speech.getVoices();
  pieces.forEach((piece, i) => {
    const utterance = new SpeechSynthesisUtterance(piece);
    const voice = voiceFor(piece, voices);
    if (voice) {
      utterance.voice = voice;
      utterance.lang = voice.lang;
    }
    if (i === pieces.length - 1) {
      const done = () => {
        if (session === id) useReadAloud.setState({ speaking: null });
      };
      utterance.onend = done;
      utterance.onerror = done;
    }
    speech.speak(utterance);
  });
  useReadAloud.setState({ speaking: text });
}

/** Tracks whether the system has voices; they load asynchronously in some engines. */
export function installReadAloud(): () => void {
  const speech = synth();
  if (!speech) return () => {};
  const update = () => useReadAloud.setState({ available: speech.getVoices().length > 0 });
  update();
  speech.addEventListener("voiceschanged", update);
  return () => {
    speech.removeEventListener("voiceschanged", update);
    stopReading();
  };
}
