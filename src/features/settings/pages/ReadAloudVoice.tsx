/** Settings › Agents › General › Voice: the Read Aloud voice, from the voices on this device. */
import { useMemo } from "react";
import type { ReadAloudSpeed } from "@/bindings";
import { tx } from "@/platform/i18n";
import { previewVoice, useSpeechVoices } from "@/platform/speech";
import { IconButton, type SelectOption } from "@/ui";
import { Row, Select } from "../components/Form";
import { useSetting } from "../components/context";
import styles from "./ReadAloudVoice.module.css";

function languageName(lang: string): string {
  try {
    return (
      new Intl.DisplayNames([document.documentElement.lang || navigator.language], { type: "language" }).of(lang) ??
      lang
    );
  } catch {
    return lang;
  }
}

export function ReadAloudVoice() {
  const [voice, setVoice] = useSetting<string>("agents.readAloudVoice");
  const [speed] = useSetting<ReadAloudSpeed>("agents.readAloudSpeed");
  const voices = useSpeechVoices();
  const options = useMemo(() => {
    // Some engines list a voice twice.
    const seen = new Set<string>();
    const unique = voices.filter((v) => !seen.has(v.name) && seen.add(v.name));
    const listed: SelectOption[] = unique
      .map((v) => ({
        value: v.name,
        label: v.name,
        verbatim: true,
        detail: languageName(v.lang),
        verbatimDetail: true,
        keywords: v.lang,
      }))
      .sort((a, b) => a.detail.localeCompare(b.detail) || a.label.localeCompare(b.label));
    // A voice chosen on another device stays selectable until another one is picked.
    if (voice && !unique.some((v) => v.name === voice))
      listed.unshift({ value: voice, label: voice, verbatim: true, detail: tx("Not on this device") });
    return [{ value: "", label: "Automatic" }, ...listed];
  }, [voices, voice]);
  return (
    <Row
      label="Read Aloud voice"
      hint={
        voices.length
          ? "Voices installed on this device. Automatic uses the system's voice, and a Thai voice for Thai text."
          : "This device has no voices for Read Aloud."
      }
    >
      <span className={styles.control}>
        <Select
          value={voice}
          options={options}
          onChange={setVoice}
          searchable
          alignDetails
          disabled={!voices.length}
          className={styles.voice}
          aria-label="Read Aloud voice"
        />
        <IconButton
          icon="speaker"
          title="Preview"
          disabled={!voices.length}
          onClick={() => previewVoice(tx("This is how agent replies will sound."), voice, speed)}
        />
      </span>
    </Row>
  );
}
