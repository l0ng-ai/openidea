import type { AgentProvider, AiProtocol, AiSelection } from "@/bindings";
import { IconButton, Select, T } from "@/ui";
import { compatibleServices, ModelPicker, useModelServices } from "@/workbench/modelServices";
import type { CommandsBackend } from "./registry";
import { Row } from "./AgentSettingsRow";
import styles from "./AgentList.module.css";
const protocols: Record<string, [AiProtocol, ...AiProtocol[]]> = {
  claude: ["anthropic", "anthropicBearer"],
  codex: ["responses"],
  gemini: ["gemini"],
  qwen: ["chatCompletions"],
  opencode: ["chatCompletions", "responses", "anthropic"],
};
export function ModelServiceRow({
  agent,
  backend,
  refresh,
}: {
  agent: AgentProvider;
  backend: CommandsBackend;
  refresh: () => Promise<void>;
}) {
  const api = backend.modelServices;
  const supported = protocols[agent.base ?? agent.id];
  const field = useModelServices(supported ? api : undefined, refresh);
  if (!api || !supported) return null;
  if (field.error)
    return (
      <Row label={<T>Model service</T>}>
        <span role="alert" className={styles.error}>
          <T>Could not load model services.</T>
        </span>
      </Row>
    );
  const data = field.value;
  if (!data) return null;
  const consumer = "agent/" + agent.id;
  const services = compatibleServices(data, supported);
  const selection = data.bindings[consumer];
  const current = services.find((s) => s.id === selection?.serviceId);
  const change = (value?: AiSelection) => {
    const bindings = { ...data.bindings };
    if (value) bindings[consumer] = value;
    else delete bindings[consumer];
    field.set({ ...data, bindings });
  };
  return (
    <>
      <Row
        label={<T>Model service</T>}
        hint={!services.length ? <T>Add a compatible model in Model Services.</T> : undefined}
      >
        <div className={styles.field}>
          <Select
            aria-label="Model service"
            disabled={field.saving}
            value={current?.id ?? ""}
            options={[
              { value: "", label: "Use agent settings" },
              ...services.map((s) => ({ value: s.id, label: s.name, verbatim: true })),
            ]}
            onChange={(id) => {
              if (id === current?.id) return;
              const first = services.find((s) => s.id === id)?.models[0];
              change(first ? { serviceId: id, model: first.id, protocol: first.protocol, overrides: {} } : undefined);
            }}
          />
          <IconButton
            icon="settings"
            title="Manage model services"
            action="file.settings"
            actionArg={"agents.modelServices" + (current ? "#" + current.id : "")}
          />
        </div>
      </Row>
      {current && selection && (
        <>
          <Row label={<T>Model</T>} hint={<T>Overrides matching launch variables for new sessions.</T>}>
            <div className={styles.field}>
              <ModelPicker models={current.models} selection={selection} onChange={change} disabled={field.saving} />
            </div>
          </Row>
          {(agent.base ?? agent.id) === "claude" && (
            <Row label={<T>Model aliases</T>}>
              <details>
                <summary>
                  <T>Opus / Sonnet / Haiku</T>
                </summary>
                {["Opus", "Sonnet", "Haiku"].map((name) => {
                  const slot = name.toLowerCase();
                  return (
                    <div className={styles.field} key={slot}>
                      <span>{name}</span>
                      <Select
                        aria-label={name}
                        searchable
                        disabled={field.saving}
                        value={selection.overrides[slot] ?? ""}
                        options={[
                          { value: "", label: "Use agent settings" },
                          ...current.models
                            .filter((m) => m.protocol === selection.protocol)
                            .map((m) => ({ value: m.id, label: m.id, verbatim: true })),
                        ]}
                        onChange={(id) => {
                          const overrides = { ...selection.overrides };
                          if (id) overrides[slot] = id;
                          else delete overrides[slot];
                          change({ ...selection, overrides });
                        }}
                      />
                    </div>
                  );
                })}
              </details>
            </Row>
          )}
        </>
      )}
    </>
  );
}
