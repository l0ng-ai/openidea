/**
 * Settings › Agents › Automations: configures background scheduler execution,
 * default-on OS login/boot service registration, sleep prevention, misfire catch-up,
 * and automatic worktree garbage collection.
 */
import clsx from "clsx";
import type { AutomationMisfirePolicy, AutomationPreventSleep } from "@/bindings";
import { FormGroup, NumberInput, Row, Section, Select, Toggle } from "@/features/settings/components/Form";
import { useSetting } from "@/features/settings/components/context";
import { closeSettings } from "@/features/settings/model/staging";
import { useTx } from "@/platform/i18n";
import { Button, Icon, T, type SelectOption } from "@/ui";
import {
  defaultAutomationsBackend,
  openAutomations,
  refreshAutomations,
  useAutomations,
  useAutomationsSync,
  type AutomationsBackend,
} from "./automationsModel";
import page from "./SettingsPage.module.css";
import styles from "./Automations.module.css";

const PREVENT_SLEEP_OPTIONS: ReadonlyArray<SelectOption<AutomationPreventSleep>> = [
  { value: "ac", label: "While plugged into AC power" },
  { value: "always", label: "Always (AC and battery)" },
  { value: "never", label: "Never" },
];

const GLOBAL_MISFIRE_OPTIONS: ReadonlyArray<SelectOption<AutomationMisfirePolicy>> = [
  { value: "runOnce", label: "Run once on wake (coalesce missed ticks)" },
  { value: "skip", label: "Skip missed runs until next scheduled tick" },
];

export function AutomationsSettingsPage({ backend = defaultAutomationsBackend }: { backend?: AutomationsBackend }) {
  useAutomationsSync(backend);
  const tx = useTx();
  const host = useAutomations((s) => s.snapshot.host);

  const [keepAliveLocal, setKeepAliveLocal] = useSetting<boolean>("agents.automations.keepAliveInBackground");
  const [keepRemoteDaemon, setKeepRemoteDaemon] = useSetting<boolean>("agents.automations.keepRemoteDaemonAlive");
  const [autoStartService, setAutoStartService] = useSetting<boolean>("agents.automations.autoStartService");
  const [preventSleep, setPreventSleep] = useSetting<AutomationPreventSleep>("agents.automations.preventSleep");
  const [misfirePolicy, setMisfirePolicy] = useSetting<AutomationMisfirePolicy>("agents.automations.misfirePolicy");
  const [autoCleanWorktrees, setAutoCleanWorktrees] = useSetting<boolean>("agents.automations.autoCleanWorktrees");
  const [maxDirtyWorktrees, setMaxDirtyWorktrees] = useSetting<number>("agents.automations.maxDirtyWorktrees");

  return (
    <div className={clsx(page.page, styles.settingsPage)} data-testid="automations-settings-page">
      <p className={page.lead}>
        <T>
          Agent Automations run recurring prompts on your local host or remote daemon without any cloud service. Turn on
          Keep automations running when OpenIDEA is closed if you also want schedules to run via a user login service
          when the app is closed.
        </T>
      </p>

      <div className={styles.schedulerStrip}>
        <div className={styles.schedulerTop}>
          <div className={styles.schedulerMeta}>
            <span className={clsx(styles.statusDot, host.activeSchedules > 0 && styles.statusDotOn)} />
            <span className={styles.rowTitle}>
              {host.remote ? tx("Remote Daemon Scheduler") : tx("Local Host Scheduler")}
            </span>
            <span className={styles.tag}>
              {host.activeSchedules === 1 ? tx("1 active schedule") : tx`${host.activeSchedules} active schedules`}
            </span>
            <span className={styles.tag}>
              {host.bootServiceRegistered ? tx("OS login service registered") : tx("OS login service idle")}
            </span>
          </div>
          <div className={styles.rowActions}>
            {host.activeSchedules > 0 && (
              <Button
                size="small"
                icon="pause"
                onClick={() => void backend.pauseAll(true).then(() => refreshAutomations(backend))}
              >
                <T>Pause All</T>
              </Button>
            )}
            <Button
              size="small"
              onClick={() => {
                void openAutomations()
                  .catch(() => {})
                  .finally(closeSettings);
              }}
            >
              <T>Open Automations</T>
            </Button>
          </div>
        </div>
        {host.bootServicePath && <div className={styles.schedulerPath}>{host.bootServicePath}</div>}
        {host.bootServiceError && (
          <div className={styles.schedulerError}>
            <Icon name="warning" size={12} /> {host.bootServiceError}
          </div>
        )}
        {host.linuxLingerEnabled === false && (
          <div className={styles.schedulerWarning}>
            <Icon name="warning" size={12} />{" "}
            <T>
              Linux user systemd lingering is disabled. Run loginctl enable-linger $USER so remote schedules survive
              reboot before SSH login.
            </T>
          </div>
        )}
      </div>

      <FormGroup className={styles.alignedForm}>
        <Section title="Background & Reboot Survival" stackFields>
          <Toggle
            label="Keep local scheduler running in background when editor windows close"
            checked={keepAliveLocal ?? true}
            onChange={setKeepAliveLocal}
            hint="Keeps active local schedules running after the last window closes."
          />
          <Toggle
            label="Keep remote daemon alive across disconnects while schedules are active"
            checked={keepRemoteDaemon ?? true}
            onChange={setKeepRemoteDaemon}
            hint="Prevents openidea-server --daemon from exiting on idle timeout while remote schedules are enabled."
          />
          <Toggle
            label="Keep automations running when OpenIDEA is closed"
            checked={autoStartService ?? false}
            onChange={setAutoStartService}
            hint="Registers a lightweight --scheduler user login service when enabled and at least one schedule is active, and unregisters it when turned off or when all schedules are paused or deleted."
          />
          <Row label="Prevent system idle sleep while schedules are active">
            <Select
              aria-label={tx("Prevent system idle sleep while schedules are active")}
              value={preventSleep ?? "ac"}
              options={PREVENT_SLEEP_OPTIONS}
              onChange={setPreventSleep}
            />
          </Row>
        </Section>

        <Section title="Execution & Worktree Cleanup" stackFields>
          <Row
            label="Default missed schedule policy"
            hint="Determines what happens when the machine wakes from sleep or boots after one or more missed cron ticks."
          >
            <Select
              aria-label={tx("Default missed schedule policy")}
              value={misfirePolicy ?? "runOnce"}
              options={GLOBAL_MISFIRE_OPTIONS}
              onChange={setMisfirePolicy}
            />
          </Row>
          <Toggle
            label="Auto-delete temporary worktrees when a run makes zero file changes"
            checked={autoCleanWorktrees ?? true}
            onChange={setAutoCleanWorktrees}
            hint="Preserves the full conversation transcript while reclaiming clean Git worktrees on disk."
          />
          <Row
            label="Maximum retained dirty worktrees per automation"
            hint="Older completed worktrees with uncommitted or unmerged changes beyond this cap are pruned automatically."
          >
            <NumberInput
              aria-label={tx("Maximum retained dirty worktrees per automation")}
              value={maxDirtyWorktrees ?? 5}
              onChange={setMaxDirtyWorktrees}
              min={1}
              max={50}
              integer
            />
          </Row>
        </Section>
      </FormGroup>
    </div>
  );
}
