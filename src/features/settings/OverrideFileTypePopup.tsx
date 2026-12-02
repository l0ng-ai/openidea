import { create } from "zustand";
import { executeAction } from "@/platform/actions";
import { tx } from "@/platform/i18n";
import { Popup, SelectListbox, type PopupAnchor, type SelectOption } from "@/ui";
import styles from "./OverrideFileTypePopup.module.css";

interface OverrideRequest {
  path: string;
  current: string | null;
  languages: readonly SelectOption[];
  anchor: PopupAnchor;
  seq: number;
}

const useOverridePopup = create<{ request: OverrideRequest | null }>(() => ({ request: null }));
let seq = 0;

/**
 * IDEA's Override File Type list popup, opened from a menu row: typing filters the languages,
 * Enter applies one.
 */
export function openOverrideFileTypePopup(
  path: string,
  current: string | null,
  languages: readonly { id: string; name: string }[],
): void {
  const options = languages.map((l) => ({ value: l.id, label: l.name, verbatim: true }));
  // Next to the chosen row, whether the pointer or the keyboard chose it.
  const row = document.activeElement?.closest("[role='menuitem']")?.getBoundingClientRect();
  const anchor: PopupAnchor = row ? { x: row.right, y: row.top } : "center";
  // Open once the menu has closed and given focus back, so the popup returns focus there.
  setTimeout(() => useOverridePopup.setState({ request: { path, current, languages: options, anchor, seq: ++seq } }));
}

const close = () => useOverridePopup.setState({ request: null });

export function OverrideFileTypeHost() {
  const request = useOverridePopup((s) => s.request);
  if (!request) return null;
  const { path, current, languages, anchor } = request;
  return (
    <Popup
      key={request.seq}
      open
      onClose={close}
      anchor={anchor}
      aria-label={tx("Override File Type")}
      className={styles.popup}
      trapFocus
    >
      <div className={styles.heading}>{tx("Override File Type")}</div>
      <SelectListbox
        searchable
        value={current}
        options={languages}
        searchLabel="Filter languages"
        empty={<div className={styles.empty}>{tx("No matching languages")}</div>}
        onChoose={(language) => {
          close();
          if (language !== current) void executeAction("file.overrideFileType", { path, language });
        }}
        aria-label="Languages"
      />
    </Popup>
  );
}
