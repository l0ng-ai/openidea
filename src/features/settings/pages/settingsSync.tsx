/**
 * Settings Sync: where the IDE settings sync through — a Git repository (a secret Gist's
 * clone URL works too) or a WebDAV collection — and what syncs. Sync Now runs
 * `file.syncSettings` in the project window.
 */
import { useId, useRef, useState } from "react";
import clsx from "clsx";
import { executeAction, useActions } from "@/platform/actions";
import { useTx } from "@/platform/i18n";
import { call, commands, isTauri } from "@/platform/ipc";
import { ask } from "@/workbench/messages";
import { Button, IconButton, Input, Menu, type MenuItem } from "@/ui";
import { Row, SearchLabel, SettingText } from "../components/Form";
import { useAppliedSetting, useLabelMatch, useSetting } from "../components/context";
import formStyles from "../components/Form.module.css";
import styles from "./SettingsSync.module.css";
import type { PageSpec } from "./spec";

/** The settings key of the sync target the chosen backend reads. */
function targetKey(backend: string): string {
  return backend === "webdav" ? "settingsSync.webdavUrl" : "settingsSync.repository";
}

function SyncNowRow() {
  const tx = useTx();
  const canSync = useActions((s) => s.actions.has("file.syncSettings"));
  const matched = useLabelMatch("Sync Now");
  const [backend] = useSetting<string>("settingsSync.backend");
  const key = targetKey(backend);
  const [staged] = useSetting<string>(key);
  const applied = useAppliedSetting<string>(key).trim();
  const [folder] = useSetting<string>("settingsSync.repositoryFolder");
  const folderApplied = useAppliedSetting<string>("settingsSync.repositoryFolder");
  const pending = staged.trim() !== applied || (backend !== "webdav" && folder.trim() !== folderApplied.trim());
  const disabled = !canSync || pending || !applied;
  const [open, setOpen] = useState(false);
  const chevron = useRef<HTMLButtonElement>(null);
  // Confirm in this window: the action runs in the project window, whose dialog would be hidden
  // behind the standalone Settings window. The prompt mirrors the action's own confirmation.
  const confirmOverwrite = async (mode: "replaceLocal" | "replaceRemote") => {
    const local = mode === "replaceLocal";
    const { button } = await ask({
      title: tx("Settings Sync"),
      body: local
        ? tx(
            "Replace the settings on this computer with the ones in the repository? Changes made here since the last sync are lost. Passwords, paths and other machine-specific settings stay on this computer.",
          )
        : tx(
            "Replace the settings in the repository with this computer's? Settings only other computers have are removed from the repository. Those computers keep their values and may push them back on their next sync.",
          ),
      buttons: [{ id: "ok", label: local ? tx("Overwrite This Computer") : tx("Overwrite Repository"), primary: true }],
      focusCancel: true,
    });
    if (button === "ok")
      void executeAction(local ? "file.syncSettingsReplaceLocal" : "file.syncSettingsReplaceRemote", true);
  };
  const items: MenuItem[] = isTauri()
    ? [
        {
          label: "Overwrite This Computer's Settings…",
          icon: "download",
          disabled,
          run: () => void confirmOverwrite("replaceLocal"),
        },
        {
          label: "Overwrite Repository Settings…",
          icon: "export",
          disabled,
          run: () => void confirmOverwrite("replaceRemote"),
        },
      ]
    : [
        { kind: "action", action: "file.syncSettingsReplaceLocal", icon: "download", disabled },
        { kind: "action", action: "file.syncSettingsReplaceRemote", icon: "export", disabled },
      ];
  return (
    <div className={clsx(styles.syncRow, matched && formStyles.matched)} data-search-match={matched || undefined}>
      <span className={styles.syncSplit}>
        <Button className={styles.syncMain} disabled={disabled} onClick={() => void executeAction("file.syncSettings")}>
          <SearchLabel text="Sync Now" />
        </Button>
        <IconButton
          ref={chevron}
          icon="chevron-down"
          className={styles.syncChevron}
          disabled={disabled}
          title="Overwrite Settings"
          aria-haspopup="menu"
          aria-expanded={open}
          onClick={() => setOpen((v) => !v)}
        />
        <Menu
          open={open}
          onClose={() => setOpen(false)}
          anchor={chevron}
          items={items}
          aria-label={tx("Overwrite Settings")}
        />
      </span>
      {(pending || !applied) && (
        <span className={styles.syncHint}>
          {pending
            ? tx("Apply the changes first.")
            : backend === "webdav"
              ? tx("Enter a server URL first.")
              : tx("Enter a repository URL first.")}
        </span>
      )}
    </div>
  );
}

/** The password field and Test Connection; the password is saved to the credential store on Apply. */
function PasswordRow() {
  const tx = useTx();
  const id = useId();
  const [password, setPassword] = useSetting<string>("settingsSync.webdavPassword");
  const [busy, setBusy] = useState(false);
  const [outcome, setOutcome] = useState<{ ok: boolean; message?: string } | null>(null);
  const [backend, backendApplied] = [
    useSetting<string>("settingsSync.backend")[0],
    useAppliedSetting<string>("settingsSync.backend"),
  ];
  const [urlStaged, urlApplied] = [
    useSetting<string>("settingsSync.webdavUrl")[0],
    useAppliedSetting<string>("settingsSync.webdavUrl"),
  ];
  const [userStaged, userApplied] = [
    useSetting<string>("settingsSync.webdavUsername")[0],
    useAppliedSetting<string>("settingsSync.webdavUsername"),
  ];
  const passwordApplied = useAppliedSetting<string>("settingsSync.webdavPassword");
  const pending =
    backend !== backendApplied ||
    urlStaged !== urlApplied ||
    userStaged !== userApplied ||
    (password ?? "") !== passwordApplied;
  const url = urlApplied.trim();
  const test = async () => {
    setBusy(true);
    setOutcome(null);
    try {
      await call(commands.settingsSyncTestConnection());
      setOutcome({ ok: true });
    } catch (e) {
      setOutcome({ ok: false, message: e instanceof Error ? e.message : String(e) });
    } finally {
      setBusy(false);
    }
  };
  return (
    <Row
      label="Password"
      htmlFor={id}
      hint={
        <>
          {tx("Kept in the system credential store, never in the settings file.")}
          {outcome && (
            <span className={clsx(styles.testOutcome, !outcome.ok && styles.testFailed)}>
              {outcome.ok ? tx("Connection succeeded.") : outcome.message}
            </span>
          )}
        </>
      }
    >
      <span className={styles.passwordRow}>
        <Input
          id={id}
          type="password"
          className={formStyles.text}
          value={password ?? ""}
          autoComplete="off"
          onChange={(e) => setPassword(e.target.value)}
        />
        <Button disabled={busy || pending || !url || !isTauri()} onClick={() => void test()}>
          <SearchLabel text="Test Connection" />
        </Button>
        {pending && <span className={styles.syncHint}>{tx("Apply the changes first.")}</span>}
      </span>
    </Row>
  );
}

/** The fields of the chosen backend: the Git repository URL, or the WebDAV connection. */
function BackendFields() {
  const [backend] = useSetting<string>("settingsSync.backend");
  if (backend === "webdav")
    return (
      <>
        <SettingText
          k="settingsSync.webdavUrl"
          label="Server URL"
          placeholder="https://dav.jianguoyun.com/dav/"
          hint="A WebDAV directory only you can read and write (Jianguoyun, Nextcloud, Alist…)."
        />
        <SettingText k="settingsSync.webdavUsername" label="Username" placeholder="user@example.com" />
        <PasswordRow />
      </>
    );
  return (
    <>
      <SettingText
        k="settingsSync.repository"
        label="Repository URL"
        hint="A Git repository only you can read and write. A secret Gist's clone URL works too, but anyone with its link can read it. Git signs in with your own credentials; OpenIDEA stores none."
      />
      <SettingText
        k="settingsSync.repositoryFolder"
        label="Folder"
        hint="The folder of the repository the settings are kept in, such as openidea. Leave empty for the repository root, and for a Gist, which has no folders. Settings outside the folder are left as they are."
      />
    </>
  );
}

export const SETTINGS_SYNC_PAGE: PageSpec = {
  id: "general.settingsSync",
  title: "Settings Sync",
  order: 4,
  keywords: ["settings repository", "git", "gist", "webdav", "backup", "share settings", "other computer"],
  sections: [
    {
      options: [
        {
          kind: "select",
          key: "settingsSync.backend",
          label: "Sync via",
          options: [
            { value: "git", label: "Git repository" },
            { value: "webdav", label: "WebDAV" },
          ],
        },
        {
          kind: "custom",
          label: "Repository URL",
          keywords: ["server url", "username", "password", "webdav", "Folder", "Directory"],
          component: BackendFields,
        },
        {
          kind: "toggle",
          key: "settingsSync.auto",
          label: "Sync automatically",
          hint: "On startup and 30 seconds after the settings change. Templates and macros sync on startup and with Sync Now.",
        },
        { kind: "custom", label: "Sync Now", component: SyncNowRow },
      ],
    },
    {
      title: "Sync",
      options: [
        { kind: "toggle", key: "settingsSync.appearance", label: "Appearance and themes" },
        {
          kind: "toggle",
          key: "settingsSync.editor",
          label: "Editor",
          hint: "Fonts, color schemes, code style, inspections and spelling.",
        },
        { kind: "toggle", key: "settingsSync.keymaps", label: "Keymaps" },
        { kind: "toggle", key: "settingsSync.templates", label: "Live, file and postfix templates" },
        { kind: "toggle", key: "settingsSync.macros", label: "Macros" },
        { kind: "toggle", key: "settingsSync.ui", label: "Tool window layouts and view options" },
        {
          kind: "toggle",
          key: "settingsSync.plugins",
          label: "Plugins",
          hint: "Plugins installed on your other computers are offered here; nothing is installed or uninstalled without asking.",
        },
        {
          kind: "toggle",
          key: "settingsSync.other",
          label: "Other settings",
          hint: "Never synced: passwords and tokens, environment variables, arguments, commands and paths, proxy, SSH, deployment, run targets, the download mirror, the MCP server and agent permissions.",
        },
      ],
    },
  ],
};
