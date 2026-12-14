import { useEffect, useId, useState } from "react";
import type { AgentModelProtocol, AgentModelService, AgentModelServices, AgentProvider } from "@/bindings";
import { tx } from "@/platform/i18n";
import { Dialog, EditableCombo, IconButton, Input, Select, T } from "@/ui";
import { useSettingsForm } from "@/workbench/contributions";
import { confirm } from "@/workbench/messages";
import type { CommandsBackend } from "./registry";
import { Row } from "./AgentSettingsRow";
import styles from "./AgentList.module.css";

const protocols: Record<string, [AgentModelProtocol, ...AgentModelProtocol[]]> = {
  claude: ["anthropic", "anthropicBearer"],
  codex: ["responses"],
  gemini: ["gemini"],
  qwen: ["chatCompletions"],
  opencode: ["chatCompletions", "responses", "anthropic"],
};
const labels: Record<AgentModelProtocol, string> = {
  anthropic: "Anthropic Messages (API key)",
  anthropicBearer: "Anthropic Messages (Bearer token)",
  responses: "OpenAI Responses",
  chatCompletions: "OpenAI Chat Completions",
  gemini: "Gemini",
};
const defaults: Record<AgentModelProtocol, string> = {
  anthropic: "https://api.anthropic.com",
  anthropicBearer: "",
  responses: "https://api.openai.com/v1",
  chatCompletions: "https://api.openai.com/v1",
  gemini: "https://generativelanguage.googleapis.com",
};

function assign(data: AgentModelServices, agent: string, id: string): AgentModelServices {
  return {
    ...data,
    services: data.services.map((service) => {
      const others = service.agents.filter((a) => a !== agent);
      return { ...service, agents: id === service.id ? [...others, agent] : others };
    }),
  };
}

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
  const [base, setBase] = useState<AgentModelServices | null>(null);
  const [error, setError] = useState(false);
  const [editing, setEditing] = useState<AgentModelService | null>(null);
  const form = useSettingsForm();
  const field = form.useExternal<AgentModelServices | null>("agents.modelServices", base, async (value) => {
    if (!api || !value) return value;
    const saved = await api.save(value);
    await refresh();
    return saved;
  });
  useEffect(() => {
    if (!supported || !api) return;
    let live = true;
    api.load().then(
      (data) => {
        if (live && data) setBase(data);
      },
      () => {
        if (live) setError(true);
      },
    );
    return () => {
      live = false;
    };
  }, [supported, api]);

  const data = field.value;
  if (!api || !supported) return null;
  if (error)
    return (
      <Row label={<T>Model service</T>}>
        <span role="alert" className={styles.error}>
          <T>Could not load model services.</T>
        </span>
      </Row>
    );
  if (!data) return null;
  const compatible = data.services.filter((s) => supported.includes(s.protocol));
  const current = compatible.find((s) => s.agents.includes(agent.id));
  const remove = async (service: AgentModelService) => {
    if (
      await confirm({
        title: tx("Remove model service"),
        message: tx`Remove ${service.name} from all agents? They will use their own settings for new sessions.`,
        ok: tx("Remove"),
        icon: "warning",
      })
    )
      field.set({ ...data, services: data.services.filter((s) => s.id !== service.id) });
  };
  return (
    <Row
      label={<T>Model service</T>}
      hint={
        current
          ? tx`Default model: ${current.model}. Overrides matching environment variables for new sessions.`
          : undefined
      }
    >
      <div className={styles.field}>
        <Select
          aria-label="Model service"
          disabled={field.saving}
          value={current?.id ?? ""}
          options={[
            { value: "", label: "Use agent settings" },
            ...compatible.map((s) => ({
              value: s.id,
              label: s.name,
              verbatim: true,
              detail: s.model,
              verbatimDetail: true,
            })),
          ]}
          onChange={(id) => field.set(assign(data, agent.id, id))}
        />
        <IconButton
          icon="plus"
          title="Add model service"
          disabled={field.saving}
          onClick={() =>
            setEditing({
              id: crypto.randomUUID(),
              name: "",
              protocol: supported[0],
              baseUrl: defaults[supported[0]],
              model: "",
              agents: [],
              apiKey: "",
              hasKey: false,
            })
          }
        />
        {current && (
          <>
            <IconButton
              icon="edit"
              title="Edit model service"
              disabled={field.saving}
              onClick={() => setEditing(current)}
            />
            <IconButton
              icon="trash"
              title="Remove model service"
              disabled={field.saving}
              onClick={() => void remove(current)}
            />
          </>
        )}
      </div>
      {editing && (
        <ServiceDialog
          initial={editing}
          protocols={editing.agents.length > 1 ? [editing.protocol] : supported}
          services={data.services}
          test={api.test}
          close={() => setEditing(null)}
          save={(service) => {
            const services = data.services.some((s) => s.id === service.id)
              ? data.services.map((s) => (s.id === service.id ? service : s))
              : [...data.services, service];
            field.set(assign({ ...data, services }, agent.id, service.id));
            setEditing(null);
          }}
        />
      )}
    </Row>
  );
}

function ServiceDialog({
  initial,
  protocols,
  services,
  test,
  save,
  close,
}: {
  initial: AgentModelService;
  protocols: AgentModelProtocol[];
  services: AgentModelService[];
  test: (service: AgentModelService) => Promise<string[]>;
  save: (service: AgentModelService) => void;
  close: () => void;
}) {
  const id = useId();
  const [draft, setDraft] = useState(initial);
  const [models, setModels] = useState<string[] | null>(null);
  const [testing, setTesting] = useState(false);
  const [failure, setFailure] = useState(false);
  const change = (patch: Partial<AgentModelService>) => {
    if ("baseUrl" in patch || "protocol" in patch) patch.apiKey = null;
    if ("baseUrl" in patch || "protocol" in patch || "apiKey" in patch) {
      setFailure(false);
      setModels(null);
    }
    setDraft({ ...draft, ...patch });
  };
  const value = {
    ...draft,
    name: draft.name.trim(),
    model: draft.model.trim(),
    baseUrl: draft.baseUrl.trim().replace(/\/+$/, ""),
    apiKey: draft.apiKey?.trim() ?? null,
  };
  const duplicate = value.name && services.some((s) => s.id !== draft.id && s.name === value.name);
  const changed = value.protocol !== initial.protocol || value.baseUrl !== initial.baseUrl;
  const needsKey = changed && initial.hasKey && !value.apiKey;
  const valid = validEndpoint(value.baseUrl);
  const canTest = valid && !needsKey && !testing;
  const canSave = canTest && value.name && !duplicate && value.model && !/[{}]/.test(value.model);
  const probe = async () => {
    setTesting(true);
    setFailure(false);
    setModels(null);
    try {
      setModels(await test(value));
    } catch {
      setFailure(true);
    } finally {
      setTesting(false);
    }
  };
  return (
    <Dialog
      open
      onClose={close}
      title={initial.name ? "Edit model service" : "Add model service"}
      width={550}
      buttons={[
        {
          label: testing ? "Testing…" : "Test Connection",
          role: "extra",
          disabled: !canTest,
          onClick: () => void probe(),
        },
        { label: "OK", role: "default", disabled: !canSave, onClick: () => save(value) },
        { label: "Cancel", role: "cancel", onClick: close },
      ]}
    >
      <div className={`${styles.form} ${styles.dialogForm}`}>
        <Row
          label={<T>Name</T>}
          htmlFor={id + "-name"}
          hint={
            duplicate ? (
              <T>A model service with this name already exists.</T>
            ) : initial.agents.length > 1 ? (
              tx`Changes apply to all linked agents: ${initial.agents.join(", ")}`
            ) : undefined
          }
        >
          <div className={styles.field}>
            <Input
              id={id + "-name"}
              data-autofocus
              value={draft.name}
              invalid={!!duplicate}
              onChange={(e) => change({ name: e.target.value })}
            />
          </div>
        </Row>
        <Row label={<T>Protocol</T>}>
          <div className={styles.field}>
            <Select
              aria-label="Protocol"
              value={draft.protocol}
              disabled={testing || protocols.length === 1}
              options={protocols.map((p) => ({ value: p, label: labels[p] }))}
              onChange={(protocol) => change({ protocol, baseUrl: defaults[protocol], apiKey: null, model: "" })}
            />
          </div>
        </Row>
        <Row
          label={<T>Base URL</T>}
          htmlFor={id + "-url"}
          hint={
            value.baseUrl && !valid ? <T>Use HTTPS or local HTTP. Omit credentials, query and fragment.</T> : undefined
          }
        >
          <div className={styles.field}>
            <Input
              mono
              id={id + "-url"}
              disabled={testing}
              value={draft.baseUrl}
              invalid={!!value.baseUrl && !valid}
              onChange={(e) => change({ baseUrl: e.target.value })}
            />
          </div>
        </Row>
        <Row
          label={<T>API key</T>}
          htmlFor={id + "-key"}
          hint={needsKey ? <T>Enter a new key for the changed endpoint.</T> : undefined}
        >
          <div className={styles.field}>
            <Input
              id={id + "-key"}
              type="password"
              autoComplete="new-password"
              disabled={testing}
              value={draft.apiKey ?? ""}
              placeholder={initial.hasKey && !changed ? "Saved key · enter to replace" : "Optional for local services"}
              onChange={(e) => change({ apiKey: e.target.value || null })}
            />
          </div>
        </Row>
        <Row
          label={<T>Model ID</T>}
          htmlFor={id + "-model"}
          hint={
            failure ? (
              <span role="alert" className={styles.error}>
                <T>Could not list models. Check the URL and key, or enter the model ID manually.</T>
              </span>
            ) : models ? (
              <span role="status">{tx`Connected. Models found: ${models.length}`}</span>
            ) : (
              <T>Enter a model ID or use Test Connection to list models.</T>
            )
          }
        >
          <div className={styles.field}>
            <EditableCombo
              id={id + "-model"}
              value={draft.model}
              aria-label="Model ID"
              liveEdit
              options={(models ?? []).map((model) => ({ label: model, value: model, verbatim: true }))}
              onChange={(model) => change({ model })}
            />
          </div>
        </Row>
      </div>
    </Dialog>
  );
}

function validEndpoint(value: string) {
  try {
    const url = new URL(value);
    return (
      /^https?:\/\//.test(value) &&
      !/[{}\\\s?#]/.test(value) &&
      !url.username &&
      !url.password &&
      (url.protocol === "https:" ||
        (url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)))
    );
  } catch {
    return false;
  }
}
