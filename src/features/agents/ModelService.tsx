import type { AgentProvider, AiProtocol, AiSelection } from "@/bindings";
import { tx } from "@/platform/i18n";
import { IconButton, Select, type SelectOption, T } from "@/ui";
import { compatibleServices, ModelPicker, useModelServices } from "@/workbench/modelServices";
import type { CommandsBackend } from "./registry";
import { Row } from "./AgentSettingsRow";
import styles from "./AgentList.module.css";
const agentProtocols: Record<
  string,
  {
    protocols: [AiProtocol, ...AiProtocol[]];
    needs: string;
    emptyHint: string;
  }
> = {
  claude: {
    protocols: ["anthropic", "anthropicBearer"],
    needs: "Needs Anthropic Messages",
    emptyHint: "Requires an Anthropic Messages model in Providers.",
  },
  codex: {
    protocols: ["responses"],
    needs: "Needs OpenAI Responses",
    emptyHint: "Requires an OpenAI Responses model in Providers.",
  },
  gemini: {
    protocols: ["gemini"],
    needs: "Needs Gemini",
    emptyHint: "Requires a Gemini model in Providers.",
  },
  qwen: {
    protocols: ["chatCompletions"],
    needs: "Needs OpenAI Chat Completions",
    emptyHint: "Requires an OpenAI Chat Completions model in Providers.",
  },
  opencode: {
    protocols: ["chatCompletions", "responses", "anthropic"],
    needs: "Needs OpenAI or Anthropic",
    emptyHint: "Requires an OpenAI or Anthropic model in Providers.",
  },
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
  const spec = agentProtocols[agent.base ?? agent.id];
  const field = useModelServices(spec ? api : undefined, refresh);
  if (!spec || !field.available) return null;
  if (field.error)
    return (
      <Row label={<T>Provider</T>}>
        <span role="alert" className={styles.error}>
          <T>Could not load providers.</T>
        </span>
      </Row>
    );
  const data = field.value;
  if (!data) return null;
  const consumer = "agent/" + agent.id;
  const services = compatibleServices(data, spec.protocols);
  const compatibleIds = new Set(services.map((s) => s.id));
  const incompatible = data.services.filter((s) => !compatibleIds.has(s.id));
  const selection = data.bindings[consumer];
  const current = services.find((s) => s.id === selection?.serviceId);
  const options: SelectOption[] = [
    { value: "", label: "Use agent settings" },
    ...services.map((s) => ({ value: s.id, label: s.name, verbatim: true })),
    ...(incompatible.length
      ? [
          { value: "__incompatible__", label: "Incompatible", section: true },
          ...incompatible.map((s) => ({
            value: "__incompatible__:" + s.id,
            label: s.name,
            verbatim: true,
            detail: spec.needs,
            disabled: true,
          })),
        ]
      : []),
  ];
  const change = (value?: AiSelection) => {
    const bindings = { ...data.bindings };
    if (value) bindings[consumer] = value;
    else delete bindings[consumer];
    field.set({ ...data, bindings });
  };
  return (
    <>
      <Row label={<T>Provider</T>} hint={!services.length ? tx(spec.emptyHint) : undefined}>
        <div className={styles.field}>
          <Select
            aria-label="Provider"
            disabled={field.saving}
            value={current?.id ?? ""}
            options={options}
            onChange={(id) => {
              if (id === current?.id) return;
              const first = services.find((s) => s.id === id)?.models[0];
              change(first ? { serviceId: id, model: first.id, protocol: first.protocol, overrides: {} } : undefined);
            }}
          />
          <IconButton
            icon="settings"
            title="Manage Providers"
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
