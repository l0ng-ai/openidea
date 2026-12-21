/**
 * Files edited without a project (LightEdit) open in Restricted Mode: no language servers and no
 * formatters. A banner leads to a dialog that trusts the file, or its whole folder.
 */
import { useEffect } from "react";
import { create } from "zustand";
import { executeAction, registerActions } from "@/platform/actions";
import { call, commands, onIdeEvent } from "@/platform/ipc";
import { dirname, useProject } from "@/platform/project";
import { isVirtualUri } from "@/platform/virtualDocs";
import { Checkbox, Dialog, T } from "@/ui";
import {
  maybeEditorService,
  registerEditorBanner,
  registerOverlay,
  type EditorBannerContribution,
} from "@/workbench/contributions";
import { showError } from "@/workbench/messages";
import { PathLine } from "./PathLine";
import styles from "./trust.module.css";

/** The backend's answer for the loose files shown so far. */
const useFileTrust = create<{ trusted: ReadonlyMap<string, boolean> }>(() => ({ trusted: new Map() }));
const usePrompt = create<{ path: string | null; folder: boolean }>(() => ({ path: null, folder: false }));

async function refresh(path: string): Promise<void> {
  const trusted = await commands.fileTrustStatus(path);
  useFileTrust.setState((s) => ({ trusted: new Map(s.trusted).set(path, trusted) }));
}

const fileTrustBanner: EditorBannerContribution = {
  id: "lightEdit.fileTrust",
  order: -20,
  useBanner: (path) => {
    const loose = useProject((s) => s.lightEdit) && !isVirtualUri(path);
    const trusted = useFileTrust((s) => s.trusted.get(path));
    useEffect(() => {
      if (loose) void refresh(path).catch(() => undefined);
    }, [loose, path]);
    return loose && trusted === false
      ? {
          text: "Restricted Mode: language features and formatting are off for this file.",
          level: "warning",
          actions: [
            { label: "Trust File…", run: () => void executeAction("lightEdit.trustFile", path) },
            { label: "Open as Project", run: () => void executeAction("lightEdit.openProject", path) },
          ],
        }
      : null;
  },
};

function FileTrustDialog() {
  const { path, folder } = usePrompt();
  const close = () => usePrompt.setState({ path: null, folder: false });
  const trust = async () => {
    if (!path) return;
    close();
    try {
      await call(commands.fileTrustSet(path, true, folder));
    } catch (e) {
      return showError("Cannot Trust File", e instanceof Error ? e.message : String(e));
    }
    // The banner the dialog was opened from is gone.
    maybeEditorService()?.focus?.();
  };
  return (
    <Dialog
      open={!!path}
      icon="warning"
      width={600}
      className={styles.trustDialog}
      blockWorkbenchShortcuts
      title="Trust File?"
      onClose={close}
      buttons={[
        { label: "Stay in Restricted Mode", role: "cancel", autoFocus: true },
        { label: folder ? "Trust Folder" : "Trust File", role: "default", onClick: () => void trust() },
      ]}
      footerStart={
        <Checkbox
          checked={folder}
          onChange={(folder) => usePrompt.setState({ folder })}
          className={styles.folderOption}
          label={
            <span className={styles.folderLabel}>
              <span className={styles.folderPrefix}>
                <T>Trust all files and projects in</T>
              </span>{" "}
              <PathLine path={path ? dirname(path) : ""} />
            </span>
          }
        />
      }
    >
      <div className={styles.promptContent}>
        <PathLine path={path ?? ""} />
        <p>
          <T>
            Language servers and formatters for this file may execute potentially malicious code from the file or from
            tools and configuration in its folder.
          </T>
        </p>
        <p className={styles.restrictedPreview}>
          <T>If you don't trust the source, stay in Restricted Mode, where you can still view and edit the file.</T>
        </p>
        {folder && (
          <p role="status">
            <T>
              Projects in this folder, now and later, will open trusted without asking, also if you restricted it
              before.
            </T>
          </p>
        )}
      </div>
    </Dialog>
  );
}

async function promptForFile(arg: unknown): Promise<void> {
  const path = typeof arg === "string" ? arg : maybeEditorService()?.activePath();
  if (!path || isVirtualUri(path)) return;
  if (!(await commands.fileTrustStatus(path))) usePrompt.setState({ path, folder: false });
}

export function activateFileTrust(): () => void {
  const disposers = [
    registerEditorBanner(fileTrustBanner),
    registerOverlay({ id: "lightEdit.trustDialog", component: FileTrustDialog }),
    registerActions([
      {
        id: "lightEdit.trustFile",
        title: "Trust File…",
        category: "File",
        when: "lightEdit",
        run: ({ arg }) => promptForFile(arg),
      },
      {
        id: "lightEdit.revokeFileTrust",
        title: "Revoke File Trust",
        category: "File",
        hidden: true,
        run: async ({ arg }) => {
          if (typeof arg === "string") await call(commands.fileTrustSet(arg, false, false));
        },
      },
    ]),
    onIdeEvent("fileTrustChanged", () => {
      for (const path of useFileTrust.getState().trusted.keys()) void refresh(path).catch(() => undefined);
    }),
  ];
  return () => {
    usePrompt.setState({ path: null, folder: false });
    disposers.reverse().forEach((dispose) => dispose());
  };
}
