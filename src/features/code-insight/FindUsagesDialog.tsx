/**
 * Edit › Find Usages › Find Usages Settings: IDEA's Find Usages dialog. Changes
 * stay local until OK; Cancel and Escape do not persist or rerun anything.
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
import {
  activeUsageSearch,
  currentUsagesAllowLibraries,
  rerunShownUsagesPopup,
  setUsagesPopupScope,
  useUsages,
  useUsagesOptions,
  useUsagesPopup,
} from "./usages";
import styles from "./FindUsagesDialog.module.css";

interface DialogState {
  open: boolean;
  allowLibraries: boolean;
  reopenPopup: boolean;
}

const useDialog = create<DialogState>(() => ({ open: false, allowLibraries: true, reopenPopup: false }));

export function openFindUsagesSettings(options?: { allowLibraries?: boolean; reopenPopup?: boolean }) {
  useDialog.setState({
    open: true,
    allowLibraries: options?.allowLibraries ?? currentUsagesAllowLibraries(),
    reopenPopup: options?.reopenPopup ?? false,
  });
}

export function closeFindUsagesSettings() {
  useDialog.setState({ open: false });
}

function initialScope(): FindUsagesScope {
  const popup = useUsagesPopup.getState();
  if (popup.open && popup.scope === "libraries") return "libraries";
  const active = activeUsageSearch(useUsages.getState());
  if (active?.scope === "libraries") return "libraries";
  const root = useProject.getState().project?.root ?? "";
  const projectSet = useUsageFileSets.getState()[root];
  if (projectSet) return projectSet;
  return useFindUsagesOptions.getState().scope;
}

interface Draft extends FindUsagesOptionsState {
  openInNewTab: boolean;
}

export interface FindUsagesDialogProps {
  onClose?: () => void;
  /** Offer Project and Libraries; only servers that can widen their search have it. */
  allowLibraries?: boolean;
  initialScope?: FindUsagesScope;
  /** Re-run the Show Usages popup after OK when it opened the dialog. */
  reopenPopup?: boolean;
  onApply?: (options: FindUsagesOptionsState) => void;
}

export function FindUsagesDialog({
  onClose = closeFindUsagesSettings,
  allowLibraries = true,
  initialScope: givenScope,
  reopenPopup = false,
  onApply,
}: FindUsagesDialogProps) {
  const tx = useTx();
  const scopeId = useId();
  const [draft, setDraft] = useState<Draft>(() => ({
    skipSingle: useFindUsagesOptions.getState().skipSingle,
    searchTextOccurrences: useFindUsagesOptions.getState().searchTextOccurrences,
    scope: givenScope ?? initialScope(),
    openInNewTab: useUsagesOptions.getState().openInNewTab,
  }));

  const scopeOptions: { value: FindUsagesScope; label: string }[] = [
    { value: "all", label: tx("Project Files") },
    { value: "production", label: tx("Project Production Files") },
    { value: "test", label: tx("Project Test Files") },
  ];
  if (allowLibraries || draft.scope === "libraries")
    scopeOptions.push({ value: "libraries", label: tx("Project and Libraries") });

  const save = () => {
    const next: FindUsagesOptionsState = {
      skipSingle: draft.skipSingle,
      searchTextOccurrences: draft.searchTextOccurrences,
      scope: draft.scope,
    };
    saveFindUsagesOptions(next);
    useUsagesOptions.setState({ openInNewTab: draft.openInNewTab });
    const root = useProject.getState().project?.root ?? "";
    if (root) setUsageFileSet(root, draft.scope === "libraries" ? "all" : draft.scope);
    onApply?.(next);
    if (reopenPopup) {
      rerunShownUsagesPopup(draft.scope);
    } else if (useUsagesPopup.getState().open) {
      const current = useUsagesPopup.getState().scope;
      const libraries = draft.scope === "libraries";
      if (libraries !== (current === "libraries")) setUsagesPopupScope(libraries ? "libraries" : "project", true);
      else setUsagesPopupScope(current === "libraries" ? "libraries" : "project", true);
    }
    onClose();
  };

  return (
    <Dialog
      open
      title="Find Usages"
      onClose={onClose}
      width={460}
      buttons={[
        { label: "OK", role: "default", autoFocus: true, onClick: save },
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
  const open = useDialog((s) => s.open);
  const allowLibraries = useDialog((s) => s.allowLibraries);
  const reopenPopup = useDialog((s) => s.reopenPopup);
  return open ? (
    <FindUsagesDialog allowLibraries={allowLibraries} reopenPopup={reopenPopup} onClose={closeFindUsagesSettings} />
  ) : null;
}

export const FindUsagesSettingsDialog = FindUsagesDialog;
