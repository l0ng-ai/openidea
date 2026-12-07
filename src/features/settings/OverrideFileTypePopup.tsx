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

export function openOverrideFileTypePopup(
  path: string,
  current: string | null,
  languages: readonly { id: string; name: string }[],
  row?: HTMLElement,
): void {
  const nameCounts = new Map<string, number>();
  for (const { name } of languages) nameCounts.set(name, (nameCounts.get(name) ?? 0) + 1);
  const options = languages.map(({ id, name }) => ({
    value: id,
    label: name,
    keywords: id,
    detail: (nameCounts.get(name) ?? 0) > 1 ? id : undefined,
    verbatim: true,
    verbatimDetail: true,
  }));
  const rect = row?.getBoundingClientRect();
  const anchor: PopupAnchor = rect ? { getBoundingClientRect: () => rect } : "center";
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
      placement="right-start"
      aria-label={tx("Override File Type")}
      className={styles.popup}
      trapFocus
    >
      <div className={styles.heading}>{tx("Override File Type")}</div>
      <SelectListbox
        searchable
        value={current}
        options={languages}
        listClassName={styles.list}
        searchLabel="Filter languages"
        empty={<div className={styles.empty}>{tx("No languages match.")}</div>}
        onChoose={(language) => {
          close();
          void executeAction("file.overrideFileType", { path, language });
        }}
        aria-label="Languages"
      />
    </Popup>
  );
}
