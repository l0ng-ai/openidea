import { useCallback } from "react";
import { HighlightedText, Icon, fileIconName, lazyComponent } from "@/ui";
import { ChooserPopup } from "./ChooserPopup";
import { chooserRows, type LanguageRow, type ScratchLanguage } from "./model";
import { closeChooser, rememberLanguage, useScratch } from "./store";
import { createScratch } from "./scratches";
import styles from "./ScratchChooser.module.css";

const ScratchFilesPopup = lazyComponent(() => import("./ScratchFilesPopup").then((m) => m.ScratchFilesPopup));

/** Overlay: IDEA's "New Scratch File" popup (searchable languages, recent first) and its list of scratch files. */
export function ScratchChooserHost() {
  const languages = useScratch((s) => s.languages);
  const files = useScratch((s) => s.files);
  const seq = useScratch((s) => s.seq);
  if (languages) return <ScratchChooser key={seq} languages={languages} />;
  return files && <ScratchFilesPopup key={seq} files={files} />;
}

function ScratchChooser({ languages }: { languages: readonly ScratchLanguage[] }) {
  const recent = useScratch((s) => s.recent);
  const rowsFor = useCallback(
    (filter: string): (LanguageRow | null)[] => {
      const options = chooserRows(languages, recent, filter);
      if (filter.trim()) return options;
      const firstOther = options.findIndex(({ lang }) => !recent.includes(lang.id));
      return firstOther > 0 ? [...options.slice(0, firstOther), null, ...options.slice(firstOther)] : options;
    },
    [languages, recent],
  );

  return (
    <ChooserPopup
      title="New Scratch File"
      placeholder="Filter languages"
      listLabel="Languages"
      emptyText="No matching languages"
      rowsFor={rowsFor}
      getKey={(r) => r.lang.id}
      onPick={(r) => {
        rememberLanguage(r.lang.id);
        void createScratch(r.lang);
      }}
      onClose={closeChooser}
      renderRow={(r) => (
        <>
          <Icon name={fileIconName(`scratch.${r.lang.ext}`)} size={16} className={styles.icon} />
          <span className={styles.label} title={r.lang.name}>
            <HighlightedText text={r.lang.name} indices={r.matches ?? undefined} />
          </span>
        </>
      )}
    />
  );
}
