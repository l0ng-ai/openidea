/**
 * Settings › Agents › Swarm: the machines swarm members may run on, how many run on each at
 * once, which agents may be members there, and the model each agent's members start with. What a
 * swarm does (how many members, who reviews) is up to its coordinator.
 */
import { useEffect, useId, useState } from "react";
import type { AgentConfigOption, AgentProvider, SwarmMachineInfo, SwarmMachineSettings } from "@/bindings";
import { FormGroup, NumberInput, Row, Section } from "@/features/settings/components/Form";
import { SshFolderDialog } from "@/features/settings/components/SshFolderDialog";
import { useSetting } from "@/features/settings/components/context";
import { useModelCatalog } from "@/features/settings/pages/vcs";
import { PageLink } from "@/features/settings/pages/workflowControls";
import { formatMessage, useTx } from "@/platform/i18n";
import { call, commands, isTauri } from "@/platform/ipc";
import { Button, Checkbox, Input, T } from "@/ui";
import { ConfigPickers } from "./ConfigPickers";
import { swarmMachineAgents, swarmMachines } from "./swarm";
import page from "./SettingsPage.module.css";
import styles from "./SwarmSettings.module.css";

const LOCAL = "local";
const DEFAULT_PARALLEL = 4;

type Machines = Record<string, SwarmMachineSettings>;

/** What a machine not set yet uses: this computer is on, another only once turned on. */
const machineSettings = (all: Machines, id: string) => ({
  enabled: all[id]?.enabled ?? id === LOCAL,
  parallel: all[id]?.parallel ?? DEFAULT_PARALLEL,
  excludedAgents: all[id]?.excludedAgents ?? [],
  remoteRepoPath: all[id]?.remoteRepoPath ?? "",
});

export function SwarmSettingsPage() {
  const [machines, setMachines] = useSetting<Machines>("agents.swarm.machines");
  const [models, setModels] = useSetting<Record<string, string>>("agents.swarm.memberModels");
  const [efforts, setEfforts] = useSetting<Record<string, string>>("agents.swarm.memberEfforts");
  const [list, setList] = useState<SwarmMachineInfo[] | null>(null);
  const [providers, setProviders] = useState<AgentProvider[]>([]);
  useEffect(() => {
    let alive = true;
    void swarmMachines().then((l) => alive && setList(l));
    if (isTauri())
      void call(commands.agentProviders())
        .then((p) => alive && setProviders(p))
        .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, []);
  const all = machines ?? {};
  const update = (id: string, patch: Partial<SwarmMachineSettings>) => {
    const next = { ...machineSettings(all, id), ...patch };
    const { remoteRepoPath, ...rest } = next;
    const entry: SwarmMachineSettings = {
      ...rest,
      ...(remoteRepoPath ? { remoteRepoPath } : {}),
    };
    setMachines({ ...all, [id]: entry });
  };
  const installed = providers.filter((p) => p.installed);
  return (
    <div className={page.page} data-testid="swarm-settings-page">
      <p className={page.lead}>
        <T>
          Where a swarm&apos;s members run and which agents they can be. How many members a task needs and who reviews
          is up to the coordinator: say it in your request.
        </T>
      </p>
      <FormGroup>
        <Section title="Machines">
          {list === null ? null : (
            <ul className={styles.machines}>
              {(list.length ? list : [localFallback()]).map((m) => (
                <MachineRow
                  key={m.id}
                  machine={m}
                  settings={machineSettings(all, m.id)}
                  providers={m.id === LOCAL ? installed : providers}
                  onChange={(patch) => update(m.id, patch)}
                />
              ))}
            </ul>
          )}
          <p className={styles.hint}>
            <T>Other machines are the hosts of</T>{" "}
            <PageLink page="tools.sshConfigurations">
              <T>SSH Configurations</T>
            </PageLink>
            <T>. A member there works in a copy of its branch; its commits come back here.</T>
          </p>
        </Section>
        <Section title="Member Models" stackFields>
          {installed.map((p) => (
            <MemberModel
              key={p.id}
              provider={p}
              model={models?.[p.id] ?? ""}
              effort={efforts?.[p.id] ?? ""}
              onChange={(kind, value) => {
                const [current, set] = kind === "model" ? [models, setModels] : [efforts, setEfforts];
                const next = { ...current };
                if (value) next[p.id] = value;
                else delete next[p.id];
                set(next);
              }}
            />
          ))}
        </Section>
      </FormGroup>
    </div>
  );
}

function localFallback(): SwarmMachineInfo {
  return {
    id: LOCAL,
    label: "This Computer",
    handle: "this-computer",
    enabled: true,
    parallel: 4,
    working: 0,
  };
}

function MachineRow({
  machine,
  settings,
  providers,
  onChange,
}: {
  machine: SwarmMachineInfo;
  settings: ReturnType<typeof machineSettings>;
  providers: AgentProvider[];
  onChange: (patch: Partial<SwarmMachineSettings>) => void;
}) {
  const tx = useTx();
  const parallelId = useId();
  const repoPathId = useId();
  const [browsing, setBrowsing] = useState(false);
  const local = machine.id === LOCAL;
  // Agents found on another machine, once checked over SSH.
  const [checked, setChecked] = useState<string[] | null>(null);
  const found = local ? providers.map((p) => p.id) : checked;
  const [checking, setChecking] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const check = () => {
    setChecking(true);
    setError(null);
    void swarmMachineAgents(machine.id)
      .then(setChecked)
      .catch((e: unknown) => setError(e instanceof Error ? e.message : String(e)))
      .finally(() => setChecking(false));
  };
  const agents = providers.filter((p) => found?.includes(p.id));
  const toggleAgent = (id: string, allowed: boolean) =>
    onChange({
      excludedAgents: allowed
        ? settings.excludedAgents.filter((a) => a !== id)
        : [...settings.excludedAgents.filter((a) => a !== id), id],
    });
  return (
    <li className={styles.machine}>
      <div className={styles.machineHead}>
        <Checkbox
          checked={settings.enabled}
          onChange={(enabled) => onChange({ enabled })}
          label={
            <span className={styles.machineName}>
              {local ? tx("This Computer") : machine.label}
              <span className={styles.handle}>@{machine.handle}</span>
            </span>
          }
        />
        <span className={styles.spacer} />
        {machine.working > 0 && (
          <span className={styles.status}>{formatMessage(tx("{count} working"), { count: machine.working })}</span>
        )}
      </div>
      {settings.enabled && (
        <FormGroup className={styles.machineBody} stackFields>
          <Row label="Members at once" htmlFor={parallelId}>
            <NumberInput
              id={parallelId}
              value={settings.parallel}
              min={1}
              max={32}
              integer
              onChange={(parallel) => onChange({ parallel })}
            />
          </Row>
          {!local && (
            <Row
              label="Remote repository path"
              htmlFor={repoPathId}
              hint="Optional path to an existing Git clone on this machine. Reuses its Git history so only new commits are transferred."
            >
              <div className={styles.repoPicker}>
                <Input
                  id={repoPathId}
                  className={styles.field}
                  value={settings.remoteRepoPath}
                  placeholder="/path/to/repo"
                  spellCheck={false}
                  onChange={(e) => onChange({ remoteRepoPath: e.target.value || undefined })}
                />
                <Button size="small" onClick={() => setBrowsing(true)}>
                  Browse…
                </Button>
              </div>
              {browsing && (
                <SshFolderDialog
                  title="Choose Remote Folder"
                  sshConfig={machine.id}
                  initial={settings.remoteRepoPath.trim()}
                  onChoose={(path) => {
                    onChange({ remoteRepoPath: path });
                    setBrowsing(false);
                  }}
                  onClose={() => setBrowsing(false)}
                />
              )}
            </Row>
          )}
          <Row label="Agents">
            <div className={styles.agents}>
              {found === null && !checking && (
                <Button size="small" onClick={check}>
                  <T>Check Agents</T>
                </Button>
              )}
              {checking && (
                <span className={styles.status}>
                  <T>Checking…</T>
                </span>
              )}
              {found !== null && agents.length === 0 && (
                <span className={styles.status}>
                  <T>No agent found</T>
                </span>
              )}
              {agents.map((p) => (
                <Checkbox
                  key={p.id}
                  checked={!settings.excludedAgents.includes(p.id)}
                  onChange={(allowed) => toggleAgent(p.id, allowed)}
                  label={<span className={styles.agentName}>{p.name}</span>}
                />
              ))}
              {!local && found !== null && !checking && (
                <Button size="small" variant="ghost" onClick={check}>
                  <T>Check Again</T>
                </Button>
              )}
            </div>
            {error && <p className={styles.error}>{error}</p>}
          </Row>
        </FormGroup>
      )}
    </li>
  );
}

/** The model and its effort in one control, as in the composer. */
function MemberModel({
  provider,
  model,
  effort,
  onChange,
}: {
  provider: AgentProvider;
  model: string;
  effort: string;
  onChange: (kind: "model" | "effort", value: string) => void;
}) {
  const tx = useTx();
  const catalog = useModelCatalog(provider);
  const modelOption = catalog?.config.find((o) => o.category === "model");
  const shown = model || modelOption?.current || "";
  const isEffort = (o: AgentConfigOption) => o.category === "thought_level" && o.values.length > 0;
  // Efforts are known per model, and only for models the agent has reported: fall back to the
  // current model's, then to any model's.
  const levels = catalog?.thoughtLevels ?? {};
  const effortOption =
    (shown ? levels[shown]?.find(isEffort) : undefined) ??
    catalog?.config.find(isEffort) ??
    Object.values(levels).flat().find(isEffort);
  // Each list offers a Default entry, the agent's own or ours, that clears the choice; a saved
  // model the agent no longer lists stays visible under its value.
  const isDefault = (value: string) => value.toLowerCase() === "default";
  const pickable = (o: AgentConfigOption, value: string): AgentConfigOption => {
    const listed =
      !value || o.values.some((v) => v.value === value)
        ? o.values
        : [...o.values, { value, name: value, description: null }];
    const agentDefault = listed.find((v) => isDefault(v.value));
    return {
      ...o,
      current: value || (agentDefault?.value ?? ""),
      values: agentDefault ? listed : [{ value: "", name: tx("Default"), description: null }, ...listed],
    };
  };
  const options = [modelOption && pickable(modelOption, model), effortOption && pickable(effortOption, effort)].filter(
    (o): o is AgentConfigOption => !!o,
  );
  if (!modelOption)
    return (
      <Row label={provider.name}>
        <span className={styles.hint}>
          <T>No models reported by this agent yet</T>
        </span>
      </Row>
    );
  return (
    <Row label={provider.name}>
      <ConfigPickers
        config={options}
        provider={provider.id}
        onChange={(id, value) => onChange(id === modelOption.id ? "model" : "effort", isDefault(value) ? "" : value)}
      />
    </Row>
  );
}
