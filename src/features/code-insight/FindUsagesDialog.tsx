/**
 * Edit › Find Usages › Find Usages Settings…: the options of a search, which Find then runs.
 * Cancel and Escape neither save nor search.
 */
import { useId, useState } from "react";
import { create } from "zustand";
import { useProject } from "@/platform/project";
import { useTx } from "@/platform/i18n";
import { Checkbox, Dialog, Select } from "@/ui";
import { setUsageFileSet, useUsageFileSets } from "./UsageAccessFilter";
import {
  saveFindUsagesOptions,
  useFindUsagesOptions,
  type FindUsagesOptionsState,
  type FindUsagesScope,
} from "./findUsagesOptions";
import { canSearchLibraries, findUsages, rerunShownUsagesPopup, useUsagesOptions, useUsagesPopup } from "./usages";
import { caretContext, type CaretContext } from "./ipc";
import styles from "./FindUsagesDialog.module.css";

interface DialogState {
  open: boolean;
  allowLibraries: boolean;
  search: () => void;
}

const useDialog = create<DialogState>(() => ({ open: false, allowLibraries: true, search: () => {} }));

/** Find searches again for the open Show Usages popup, else for the symbol at `caret`. */
export function openFindUsagesSettings(caret: CaretContext | null = caretContext()) {
  const popup = useUsagesPopup.getState();
  useDialog.setState({
    open: true,
    allowLibraries: popup.open ? popup.scope !== null : canSearchLibraries(caret?.path),
    search: popup.open ? rerunShownUsagesPopup : () => void findUsages(caret),
  });
}

export function closeFindUsagesSettings() {
  useDialog.setState({ open: false });
}

function initialScope(): FindUsagesScope {
  const { scope } = useFindUsagesOptions.getState();
  if (scope === "libraries") return scope;
  return useUsageFileSets.getState()[useProject.getState().project?.root ?? ""] ?? scope;
}

interface Draft extends FindUsagesOptionsState {
  openInNewTab: boolean;
}

export function FindUsagesDialog({
  onClose = closeFindUsagesSettings,
  allowLibraries = true,
  onFind,
}: {
  onClose?: () => void;
  /** Offer Project and Libraries; only servers that can widen their search have it. */
  allowLibraries?: boolean;
  /** Runs the search once the options are saved. */
  onFind?: () => void;
}) {
  const tx = useTx();
  const scopeId = useId();
  const [draft, setDraft] = useState<Draft>(() => ({
    skipSingle: useFindUsagesOptions.getState().skipSingle,
    searchTextOccurrences: useFindUsagesOptions.getState().searchTextOccurrences,
    scope: initialScope(),
    openInNewTab: useUsagesOptions.getState().openInNewTab,
  }));

  const scopeOptions: { value: FindUsagesScope; label: string }[] = [
    { value: "all", label: tx("Project Files") },
    { value: "production", label: tx("Project Production Files") },
    { value: "test", label: tx("Project Test Files") },
  ];
  if (allowLibraries || draft.scope === "libraries")
    scopeOptions.push({ value: "libraries", label: tx("Project and Libraries") });

  const find = () => {
    const { openInNewTab, ...options } = draft;
    saveFindUsagesOptions(options);
    useUsagesOptions.setState({ openInNewTab });
    const root = useProject.getState().project?.root;
    if (root) setUsageFileSet(root, draft.scope === "libraries" ? "all" : draft.scope);
    onClose();
    onFind?.();
  };

  return (
    <Dialog
      open
      title="Find Usages"
      onClose={onClose}
      width={460}
      buttons={[
        { label: "Find", role: "default", autoFocus: true, onClick: find },
        { label: "Cancel", role: "cancel" },
      ]}
    >
      <div className={styles.body}>
        <Checkbox
          label="Open results in new tab"
          checked={draft.openInNewTab}
          onChange={(openInNewTab) => setDraft((d) => ({ ...d, openInNewTab }))}
        />
        <Checkbox
          label="Search for text occurrences"
          checked={draft.searchTextOccurrences}
          onChange={(searchTextOccurrences) => setDraft((d) => ({ ...d, searchTextOccurrences }))}
        />
        <Checkbox
          label="Skip results tab with one usage"
          checked={draft.skipSingle}
          onChange={(skipSingle) => setDraft((d) => ({ ...d, skipSingle }))}
        />
        <div className={styles.scopeRow}>
          <label htmlFor={scopeId}>{tx("Scope")}</label>
          <Select<FindUsagesScope>
            id={scopeId}
            className={styles.scopeSelect}
            aria-label={tx("Scope")}
            value={draft.scope}
            options={scopeOptions}
            onChange={(scope) => setDraft((d) => ({ ...d, scope }))}
          />
        </div>
      </div>
    </Dialog>
  );
}

export function FindUsagesSettingsOverlay() {
  const { open, allowLibraries, search } = useDialog();
  return open ? <FindUsagesDialog allowLibraries={allowLibraries} onFind={search} /> : null;
}
