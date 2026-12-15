/**
 * Full custom configuration form for "Deploy to Host" inside Run/Debug Configurations:
 * Deployment tab (Maven Build / Upload File / Gradle Build, Target Host table, Target Directory,
 * After deploy command + Learn Sample), Advanced tab (log command + auto-open terminal),
 * Before launch tasks, and Run tool window / confirmation options.
 */
import { useEffect, useId, useMemo, useState } from "react";
import { buildToolProjectDirectory, useBuildModel } from "@/platform/buildModel";
import { tx, useTxTemplate } from "@/platform/i18n";
import { isTauri } from "@/platform/ipc";
import { relativePath, useProject } from "@/platform/project";
import { isRemoteWindow } from "@/platform/remote";
import { sshLabel } from "@/platform/remoteSettings";
import { useWorkflowSettings } from "@/platform/workflowSettings";
import { Button, Checkbox, Dialog, IconButton, Input, Select, type SelectOption, Tabs, T } from "@/ui";
import type { RunConfigFormProps } from "@/workbench/contributions";
import { BeforeLaunchTasks } from "../BeforeLaunchTasks";
import { CommandManagementDialog } from "./CommandManagementDialog";
import { HostPickerDialog } from "./HostManagementDialog";
import {
  defaultBuildArgs,
  parseDeployParams,
  SAMPLE_DEPLOY_COMMANDS,
  serializeDeployParams,
  validateDeployParams,
  type DeployMode,
  type DeployToHostParams,
} from "./model";
import { openHostsManager } from "./store";
import styles from "./DeployToHost.module.css";

type DeployTab = "deployment" | "advanced";

const MODE_OPTIONS: ReadonlyArray<{ value: DeployMode; label: string }> = [
  { value: "maven", label: "Maven Build" },
  { value: "upload", label: "Upload File" },
  { value: "gradle", label: "Gradle Build" },
];

function SampleCommandsDialog({
  open,
  onSelect,
  onClose,
}: {
  open: boolean;
  onSelect: (command: string) => void;
  onClose: () => void;
}) {
  if (!open) return null;
  return (
    <Dialog
      open
      width={540}
      title="Sample After-Deploy Commands"
      onClose={onClose}
      buttons={[{ label: "Close", role: "cancel" }]}
    >
      <div className={styles.dialogBody}>
        <div className={styles.listBox} role="list" aria-label={tx("Sample commands")}>
          {SAMPLE_DEPLOY_COMMANDS.map((sample) => (
            <div key={sample.id} role="listitem" className={styles.listRow}>
              <div className={styles.listMeta}>
                <div className={styles.listTitle}>{tx(sample.name)}</div>
                <div className={styles.listSub}>{sample.command}</div>
              </div>
              <Button
                size="small"
                onClick={() => {
                  onSelect(sample.command);
                  onClose();
                }}
              >
                <T>Use</T>
              </Button>
            </div>
          ))}
        </div>
      </div>
    </Dialog>
  );
}

export function DeployToHostSettings({ config, all, errors, template, onChange, onFormErrors }: RunConfigFormProps) {
  const txTemplate = useTxTemplate();
  const root = useProject((s) => s.project?.root ?? null);
  const buildModel = useBuildModel((s) => (s.root === root ? s.model : null));
  const sshConfigs = useWorkflowSettings((s) => s.ssh.configs);

  const [activeTab, setActiveTab] = useState<DeployTab>("deployment");
  const [hostPickerOpen, setHostPickerOpen] = useState(false);
  const [cmdPickerOpen, setCmdPickerOpen] = useState(false);
  const [sampleOpen, setSampleOpen] = useState(false);

  const fileId = useId();
  const buildArgsId = useId();
  const dirId = useId();
  const afterId = useId();
  const logCmdId = useId();

  const parsed = useMemo(() => parseDeployParams(config.params), [config.params]);

  const formErrors = useMemo(
    () => (template ? {} : validateDeployParams(parsed, sshConfigs)),
    [template, parsed, sshConfigs],
  );

  useEffect(() => {
    onFormErrors?.(formErrors);
  }, [formErrors, onFormErrors]);

  const updateParams = (patch: Partial<DeployToHostParams>) => {
    const next: DeployToHostParams = { ...parsed, ...patch };
    onChange({
      ...config,
      params: serializeDeployParams(next),
    });
  };

  const buildProjects: SelectOption[] = useMemo(() => {
    if (!root || parsed.mode === "upload") return [];
    if (parsed.mode === "maven") {
      return (buildModel?.maven?.projects ?? []).map((p) => {
        const value = buildToolProjectDirectory(root, p.dir);
        return { value, label: `${p.displayName} (${value})`, verbatim: true };
      });
    }
    return (buildModel?.gradle ?? []).flatMap((build) =>
      build.projects.map((p) => {
        const value = buildToolProjectDirectory(root, p.dir);
        return { value, label: `${p.name} (${value})`, verbatim: true };
      }),
    );
  }, [root, buildModel, parsed.mode]);

  const pickFile = async () => {
    if (!isTauri() || isRemoteWindow()) return;
    const { open } = await import("@/platform/dialog");
    const picked = await open({
      directory: false,
      multiple: false,
      defaultPath: root ?? undefined,
      title: tx("Select Deployment File"),
    });
    const path = Array.isArray(picked) ? picked[0] : picked;
    if (!path) return;
    const value = root && path.startsWith(`${root}/`) ? relativePath(root, path) : path;
    updateParams({ file: value });
  };

  const mergedErrors = { ...errors, ...formErrors };

  return (
    <div className={styles.root}>
      {!template && (
        <div className={styles.topChecks}>
          <Checkbox
            checked={!!config.allowParallel}
            onChange={(allowParallel) => onChange({ ...config, allowParallel })}
            label="Allow multiple instances"
          />
        </div>
      )}

      <Tabs
        variant="compact"
        className={styles.tabs}
        activeId={activeTab}
        onSelect={(id) => setActiveTab(id as DeployTab)}
        aria-label={tx("Deploy to Host sections")}
        items={[
          { id: "deployment", label: "Deployment" },
          { id: "advanced", label: "Advanced" },
        ]}
      />

      <div className={styles.body}>
        {activeTab === "deployment" ? (
          <div className={styles.fieldGrid}>
            <span className={styles.fieldLabel}>
              <T>File</T>
            </span>
            <div className={styles.fieldControl}>
              <div className={styles.radioRow} role="radiogroup" aria-label={tx("Deployment source")}>
                {MODE_OPTIONS.map((opt) => (
                  <label key={opt.value} className={styles.radioOption}>
                    <input
                      type="radio"
                      name={`deploy-mode-${config.id}`}
                      value={opt.value}
                      checked={parsed.mode === opt.value}
                      onChange={() => {
                        const prevDefault = defaultBuildArgs(parsed.mode);
                        const nextArgs =
                          !parsed.buildArgs || parsed.buildArgs === prevDefault
                            ? defaultBuildArgs(opt.value)
                            : parsed.buildArgs;
                        updateParams({ mode: opt.value, buildArgs: nextArgs });
                      }}
                    />
                    <span>{tx(opt.label)}</span>
                  </label>
                ))}
              </div>

              {parsed.mode === "upload" ? (
                <>
                  <div className={styles.inlineRow}>
                    <Input
                      id={fileId}
                      mono
                      className={styles.grow}
                      invalid={!!mergedErrors.file}
                      value={parsed.file}
                      placeholder="target/app.war"
                      aria-label="Deployment file path"
                      onChange={(e) => updateParams({ file: e.target.value })}
                    />
                    <IconButton
                      icon="folder-open"
                      size="small"
                      title="Browse…"
                      aria-label="Browse deployment file"
                      disabled={!isTauri() || isRemoteWindow()}
                      onClick={() => void pickFile()}
                    />
                  </div>
                  {mergedErrors.file && (
                    <span className={styles.errorText} role="alert">
                      {txTemplate(mergedErrors.file)}
                    </span>
                  )}
                </>
              ) : (
                <>
                  {buildProjects.length > 0 && (
                    <Select
                      value={parsed.buildProjectDir || buildProjects[0]!.value}
                      options={buildProjects}
                      aria-label={parsed.mode === "maven" ? "Maven project" : "Gradle project"}
                      onChange={(buildProjectDir) => updateParams({ buildProjectDir })}
                    />
                  )}
                  <div className={styles.inlineRow}>
                    <Input
                      id={buildArgsId}
                      mono
                      className={styles.grow}
                      value={parsed.buildArgs}
                      placeholder={parsed.mode === "maven" ? "clean package -DskipTests" : "build -x test"}
                      aria-label={parsed.mode === "maven" ? "Maven goals" : "Gradle tasks"}
                      onChange={(e) => updateParams({ buildArgs: e.target.value })}
                    />
                  </div>
                  <div className={styles.inlineRow}>
                    <Input
                      id={fileId}
                      mono
                      className={styles.grow}
                      value={parsed.file}
                      placeholder="Artifact path (leave empty to auto-detect .war / .jar)"
                      aria-label="Artifact path override"
                      onChange={(e) => updateParams({ file: e.target.value })}
                    />
                    <IconButton
                      icon="folder-open"
                      size="small"
                      title="Browse…"
                      aria-label="Browse artifact file"
                      disabled={!isTauri() || isRemoteWindow()}
                      onClick={() => void pickFile()}
                    />
                  </div>
                </>
              )}
            </div>

            <span className={styles.fieldLabel}>
              <T>Target Host</T>
            </span>
            <div className={styles.fieldControl}>
              <div className={styles.inlineRow}>
                <Button size="small" icon="plus" onClick={() => setHostPickerOpen(true)}>
                  <T>Add</T>
                </Button>
                <Button size="small" onClick={openHostsManager}>
                  <T>Manage Hosts…</T>
                </Button>
              </div>
              <div className={styles.tableBox}>
                {parsed.targetHosts.length === 0 ? (
                  <div className={styles.tableEmpty}>
                    <T>No target hosts selected.</T>
                  </div>
                ) : (
                  <table className={styles.table}>
                    <thead>
                      <tr>
                        <th>
                          <T>Host</T>
                        </th>
                        <th>
                          <T>Tag</T>
                        </th>
                        <th style={{ width: 32 }} />
                      </tr>
                    </thead>
                    <tbody>
                      {parsed.targetHosts.map((hostId) => {
                        const h = sshConfigs.find((c) => c.id === hostId);
                        return (
                          <tr key={hostId}>
                            <td>
                              {h ? (
                                <span>{h.name.trim() ? `${h.name.trim()} (${sshLabel(h)})` : sshLabel(h)}</span>
                              ) : (
                                <span className={styles.errorText}>{tx`${hostId} (missing)`}</span>
                              )}
                            </td>
                            <td>{h?.tag.trim() ? <span className={styles.tagBadge}>{h.tag.trim()}</span> : ""}</td>
                            <td>
                              <IconButton
                                icon="minus"
                                size="small"
                                title="Remove host"
                                aria-label="Remove host"
                                onClick={() =>
                                  updateParams({
                                    targetHosts: parsed.targetHosts.filter((id) => id !== hostId),
                                  })
                                }
                              />
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                )}
              </div>
              {parsed.targetHosts.length > 1 && (
                <span className={styles.hintText}>
                  <T>Hosts are deployed sequentially and stop on the first failure without automatic rollback.</T>
                </span>
              )}
              {mergedErrors.targetHosts && (
                <span className={styles.errorText} role="alert">
                  {txTemplate(mergedErrors.targetHosts)}
                </span>
              )}
            </div>

            <label htmlFor={dirId} className={styles.fieldLabel}>
              <T>Target Directory</T>
            </label>
            <div className={styles.fieldControl}>
              <Input
                id={dirId}
                mono
                invalid={!!mergedErrors.targetDir}
                value={parsed.targetDir}
                placeholder="/opt/app"
                onChange={(e) => updateParams({ targetDir: e.target.value })}
              />
              {mergedErrors.targetDir && (
                <span className={styles.errorText} role="alert">
                  {txTemplate(mergedErrors.targetDir)}
                </span>
              )}
            </div>

            <label htmlFor={afterId} className={styles.fieldLabel}>
              <T>After deploy</T>
            </label>
            <div className={styles.fieldControl}>
              <div className={styles.inlineRow}>
                <Input
                  id={afterId}
                  mono
                  className={styles.grow}
                  value={parsed.afterDeploy}
                  placeholder="Optional remote command after upload"
                  onChange={(e) => updateParams({ afterDeploy: e.target.value })}
                />
                <Button size="small" onClick={() => setCmdPickerOpen(true)}>
                  <T>Select Command</T>
                </Button>
                <Button size="small" onClick={() => setSampleOpen(true)}>
                  <T>Learn Sample</T>
                </Button>
              </div>
              <span className={styles.hintText}>
                <T>Saved in .openidea/run.toml — do not include passwords or secrets here.</T>
              </span>
            </div>
          </div>
        ) : (
          <div className={styles.fieldGrid}>
            <label htmlFor={logCmdId} className={styles.fieldLabel}>
              <T>Command</T>
            </label>
            <div className={styles.fieldControl}>
              <textarea
                id={logCmdId}
                className={styles.textarea}
                rows={4}
                value={parsed.logCommand}
                placeholder={tx("tail -f /opt/tomcat/logs/catalina.out")}
                onChange={(e) => updateParams({ logCommand: e.target.value })}
              />
              <Checkbox
                checked={parsed.autoOpenTerminal}
                onChange={(autoOpenTerminal) => updateParams({ autoOpenTerminal })}
                label="Automatic open after deploy"
              />
              <span className={styles.hintText}>
                <T>Opens an SSH terminal tab on each target host and runs this command after deployment succeeds.</T>
              </span>
            </div>
          </div>
        )}
      </div>

      <div className={styles.sectionDivider}>
        <span className={styles.sectionTitle}>
          <T>Before launch</T>
        </span>
        <BeforeLaunchTasks
          config={config}
          all={all}
          tasks={config.beforeLaunch ?? []}
          onChange={(beforeLaunch) => onChange({ ...config, beforeLaunch })}
        />
        {errors.beforeLaunch && (
          <span className={styles.errorText} role="alert">
            {txTemplate(errors.beforeLaunch)}
          </span>
        )}
      </div>

      <div className={styles.footerChecks}>
        <Checkbox
          checked={config.openToolWindow !== false}
          onChange={(openToolWindow) => onChange({ ...config, openToolWindow })}
          label="Activate tool window"
        />
        <Checkbox
          checked={parsed.showBeforeLaunch}
          onChange={(showBeforeLaunch) => updateParams({ showBeforeLaunch })}
          label="Show configuration before launch"
        />
      </div>

      <HostPickerDialog
        open={hostPickerOpen}
        selectedIds={parsed.targetHosts}
        onConfirm={(targetHosts) => updateParams({ targetHosts })}
        onClose={() => setHostPickerOpen(false)}
      />

      <CommandManagementDialog
        open={cmdPickerOpen}
        onSelect={(afterDeploy) => updateParams({ afterDeploy })}
        onClose={() => setCmdPickerOpen(false)}
      />

      <SampleCommandsDialog
        open={sampleOpen}
        onSelect={(afterDeploy) => updateParams({ afterDeploy })}
        onClose={() => setSampleOpen(false)}
      />
    </div>
  );
}
