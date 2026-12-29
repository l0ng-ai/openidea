import { create } from "zustand";
import { executeAction } from "@/platform/actions";
import { tx } from "@/platform/i18n";
import { Popup, SelectListbox, type PopupAnchor, type PopupProps, type SelectOption } from "@/ui";
import styles from "./OverrideFileTypePopup.module.css";

interface LanguageRequest {
  title: string;
  current: string | null;
  languages: readonly { id: string; name: string }[];
  /** Opens beside it; centered without one. */
  anchor?: HTMLElement;
  placement: PopupProps["placement"];
  onChoose: (language: string) => void;
}

interface OpenRequest extends Omit<LanguageRequest, "languages" | "anchor"> {
  languages: readonly SelectOption[];
  anchor: PopupAnchor;
  seq: number;
}

const useOverridePopup = create<{ request: OpenRequest | null }>(() => ({ request: null }));
let seq = 0;

export function openOverrideFileTypePopup(
  path: string,
  current: string | null,
  languages: readonly { id: string; name: string }[],
  row?: HTMLElement,
): void {
  openLanguagePopup({
    title: tx("Override File Type"),
    current,
    languages,
    anchor: row,
    placement: "right-start",
    onChoose: (language) => void executeAction("file.overrideFileType", { path, language }),
  });
}

/** Opens the searchable list of `languages` to choose a file type from. */
export function openLanguagePopup({ languages, anchor: element, ...request }: LanguageRequest): void {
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
  const rect = element?.getBoundingClientRect();
  const anchor: PopupAnchor = rect ? { getBoundingClientRect: () => rect } : "center";
  // Open once the menu has closed and given focus back, so the popup returns focus there.
  setTimeout(() => useOverridePopup.setState({ request: { ...request, languages: options, anchor, seq: ++seq } }));
}

const close = () => useOverridePopup.setState({ request: null });

export function OverrideFileTypeHost() {
  const request = useOverridePopup((s) => s.request);
  if (!request) return null;
  const { title, current, languages, anchor, placement, onChoose } = request;
  return (
    <Popup
      key={request.seq}
      open
      onClose={close}
      anchor={anchor}
      placement={placement}
      aria-label={title}
      className={styles.popup}
      trapFocus
    >
      <div className={styles.heading}>{title}</div>
      <SelectListbox
        searchable
        value={current}
        options={languages}
        listClassName={styles.list}
        searchLabel="Filter languages"
        empty={<div className={styles.empty}>{tx("No languages match.")}</div>}
        onChoose={(language) => {
          close();
          onChoose(language);
        }}
        aria-label="Languages"
      />
    </Popup>
  );
}
