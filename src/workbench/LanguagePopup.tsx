import { create } from "zustand";
import { tx } from "@/platform/i18n";
import { Popup, SelectListbox, type PopupAnchor, type PopupProps, type SelectOption } from "@/ui";
import styles from "./LanguagePopup.module.css";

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

const useLanguagePopup = create<{ request: OpenRequest | null }>(() => ({ request: null }));
let seq = 0;

/** Rows for `languages`; those that share a name show their id too. */
export function languageOptions(languages: LanguageRequest["languages"]): SelectOption[] {
  const nameCounts = new Map<string, number>();
  for (const { name } of languages) nameCounts.set(name, (nameCounts.get(name) ?? 0) + 1);
  return languages.map(({ id, name }) => ({
    value: id,
    label: name,
    keywords: id,
    detail: (nameCounts.get(name) ?? 0) > 1 ? id : undefined,
    verbatim: true,
    verbatimDetail: true,
  }));
}

/** Opens the searchable list of `languages` to choose a file type from. */
export function openLanguagePopup({ languages, anchor: element, ...request }: LanguageRequest): void {
  const options = languageOptions(languages);
  const rect = element?.getBoundingClientRect();
  const anchor: PopupAnchor = rect ? { getBoundingClientRect: () => rect } : "center";
  // Open once the menu has closed and given focus back, so the popup returns focus there.
  setTimeout(() => useLanguagePopup.setState({ request: { ...request, languages: options, anchor, seq: ++seq } }));
}

const close = () => useLanguagePopup.setState({ request: null });

export function LanguagePopupHost() {
  const request = useLanguagePopup((s) => s.request);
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
