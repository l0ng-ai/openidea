/**
 * Read Aloud for agent replies: the webview's speech synthesis (system voices, no network for
 * local ones) reads a reply's prose. Code blocks, tables, images and HTML are skipped, links
 * read as their text. One reply speaks at a time, with the voice and speed of Settings › Agents ›
 * General › Voice; Thai passages use a Thai voice unless the chosen voice is one.
 */
import type { Marked, Token } from "marked";
import { useEffect, useRef } from "react";
import { create } from "zustand";
import { useProject } from "@/platform/project";
import { SPEECH_RATES, speechSynthesisOrNull, speechVoices, subscribeSpeechVoices, voiceFor } from "@/platform/speech";

interface ReadAloudState {
  /** Speech synthesis exists and has at least one voice. */
  available: boolean;
  /** The reply text being read, or null. */
  speaking: string | null;
}

export const useReadAloud = create<ReadAloudState>(() => ({ available: false, speaking: null }));

let lexer: Marked | null = null;
/** The Markdown parser loads on first use: Read Aloud is rare, its parser is not startup code. */
async function markdownLexer(): Promise<Marked> {
  if (!lexer) {
    const { Marked: Parser } = await import("marked");
    lexer = new Parser();
  }
  return lexer;
}

/** Longer passages are split at sentence ends: some engines stop long utterances early. */
const MAX_CHUNK = 240;
const EMOJI = /[\p{Extended_Pictographic}\uFE0F\u200D]/gu;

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
export async function speakableParts(markdown: string): Promise<string[]> {
  const out: string[] = [];
  const parser = await markdownLexer();
  blocks(parser.lexer(markdown), out);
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

let session = 0;

/** Stops whatever reply is being read. */
export function stopReading() {
  session++;
  speechSynthesisOrNull()?.cancel();
  useReadAloud.setState({ speaking: null });
}

/** Reads `text` aloud, or stops if it is the reply being read. */
export function toggleReadAloud(text: string): Promise<void> {
  if (useReadAloud.getState().speaking === text) {
    stopReading();
    return Promise.resolve();
  }
  return readReplyAloud(text);
}

/** Reads `text` aloud from the start, stopping any other reply. */
export async function readReplyAloud(text: string): Promise<void> {
  const speech = speechSynthesisOrNull();
  if (!speech) return;
  stopReading();
  const id = session;
  const pieces = (await speakableParts(text)).flatMap((p) => chunks(p));
  // Another reply started or reading stopped while the Markdown parser loaded.
  if (session !== id || !pieces.length) return;
  const voices = speech.getVoices();
  const agents = useProject.getState().settings?.agents;
  const rate = SPEECH_RATES[agents?.readAloudSpeed ?? "normal"] ?? 1;
  pieces.forEach((piece, i) => {
    const utterance = new SpeechSynthesisUtterance(piece);
    utterance.rate = rate;
    const voice = voiceFor(piece, voices, agents?.readAloudVoice ?? "");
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
  const update = () => useReadAloud.setState({ available: speechVoices().length > 0 });
  update();
  const unsubscribe = subscribeSpeechVoices(update);
  return () => {
    unsubscribe();
    stopReading();
  };
}

/**
 * Reads `text` once `finished` turns true after the component saw it false (a turn ending while
 * shown), when `enabled`. Replies that were already finished when shown are left alone.
 */
export function useReadAloudWhenFinished(finished: boolean, text: string, enabled: boolean) {
  const waited = useRef(!finished);
  useEffect(() => {
    if (!finished) {
      waited.current = true;
      return;
    }
    if (!waited.current) return;
    waited.current = false;
    if (enabled) void readReplyAloud(text);
  }, [finished, enabled, text]);
}
