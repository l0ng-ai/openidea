import { useCallback } from "react";
import { HighlightedText, Icon } from "@/ui";
import { useFilePresentation } from "@/ui/filePresentation";
import { ChooserPopup } from "./ChooserPopup";
import { scratchFileRows, type ScratchFile, type ScratchFileRow } from "./scratchFiles";
import { openScratch } from "./scratches";
import { closeChooser } from "./store";
import styles from "./ScratchChooser.module.css";

/** IDEA's Show Scratch Files popup: every scratch file, the last changed one first. */
export function ScratchFilesPopup({ files }: { files: readonly ScratchFile[] }) {
  const rowsFor = useCallback((filter: string) => scratchFileRows(files, filter), [files]);
  return (
    <ChooserPopup
      title="Scratch Files"
      placeholder="Filter files"
      listLabel="Scratch Files"
      emptyText={files.length ? "No matching files" : "No scratch files"}
      rowsFor={rowsFor}
      getKey={(r) => r.file.path}
      onPick={(r) => void openScratch(r.file.path)}
      onClose={closeChooser}
      renderRow={(r) => <FileRow row={r} />}
    />
  );
}

function FileRow({ row: { file, matches } }: { row: ScratchFileRow }) {
  const { icon } = useFilePresentation(file.path);
  return (
    <>
      <Icon name={icon} size={16} className={styles.icon} />
      <span className={styles.label} title={file.path}>
        <HighlightedText text={file.name} indices={matches ?? undefined} />
      </span>
      {file.folder && <span className={styles.folder}>{file.folder}</span>}
    </>
  );
}
