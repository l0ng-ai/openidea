import { useEffect, useState } from "react";
import type { AiModel, AiService, AiProtocol, AiSelection } from "@/bindings";
import { tx } from "@/platform/i18n";
import { Button, Checkbox, Dialog, EmptyState, IconButton, Input, SearchField, Select, T } from "@/ui";
import { useSettingsPageFocus } from "@/workbench/contributions";
import { confirm } from "@/workbench/messages";
import { modelServices, protocolLabels, useModelServices } from "@/workbench/modelServices";
import { AgentMasterDetailShell, MasterRow, masterStyles as master } from "./AgentMasterDetail";
import { agentsFor } from "./agentProtocols";
import { tauriCommands } from "./registry";
import { newService, parseNewApi, presets, validEndpoint } from "./servicePresets";
import styles from "./ModelServicesPage.module.css";

const protocols = Object.entries(protocolLabels).map(([value, label]) => ({
  value: value as AiProtocol,
  label,
  detail: agentsFor(value as AiProtocol),
  verbatimDetail: true,
}));
function hasName(services: AiService[], name: string) {
  return services.some((s) => s.name.trim().toLowerCase() === name.trim().toLowerCase());
}
function uniqueName(services: AiService[], name: string) {
  let result = name;
  for (let i = 2; hasName(services, result); i++) result = name + " " + i;
  return result;
}

function AddService({
  services,
  add,
  close,
}: {
  services: AiService[];
  add: (s: AiService) => void;
  close: () => void;
}) {
  const [preset, setPreset] = useState("newApi");
  const [name, setName] = useState(uniqueName(services, presets[preset]!.brand));
  const [text, setText] = useState("");
  const imported = text ? parseNewApi(text) : null;
  const duplicate = !!name.trim() && hasName(services, name);
  return (
    <Dialog
      open
      title="Add Provider"
      width={440}
      onClose={close}
      buttons={[
        {
          label: "Add",
          role: "default",
          disabled: !name.trim() || duplicate || (!!text && !imported),
          onClick: () => add({ ...newService(preset, name.trim()), ...imported }),
        },
        { label: "Cancel", role: "cancel", onClick: close },
      ]}
    >
      <div className={styles.dialog}>
        <label>
          <T>Preset</T>
          <Select
            aria-label="Preset"
            value={preset}
            options={Object.entries(presets).map(([value, p]) => ({ value, label: p.brand }))}
            onChange={(value) => {
              setPreset(value);
              setText("");
              setName(uniqueName(services, tx(presets[value]!.brand)));
            }}
          />
        </label>
        <label>
          <T>Name</T>
          <Input
            aria-label="Name"
            data-autofocus
            autoSelect
            value={name}
            invalid={duplicate}
            onChange={(e) => setName(e.target.value)}
          />
        </label>
        {duplicate && (
          <span role="alert">
            <T>A provider with this name already exists.</T>
          </span>
        )}
        {preset === "newApi" && (
          <>
            <label>
              <T>New API connection JSON (optional)</T>
              <Input
                type="password"
                aria-label="New API connection JSON (optional)"
                value={text}
                placeholder="Paste connection JSON or configure manually"
                invalid={!!text && !imported}
                onChange={(e) => setText(e.target.value)}
              />
            </label>
            {text && !imported && (
              <span role="alert">
                <T>Expected a New API channel connection with a URL and key.</T>
              </span>
            )}
            {imported && <span className={styles.hint}>{imported.baseUrl}</span>}
          </>
        )}
      </div>
    </Dialog>
  );
}

export function ModelServicesPage() {
  const field = useModelServices(modelServices);
  const data = field.value;
  const { focus, consume } = useSettingsPageFocus();
  const [selected, setSelected] = useState(focus ?? "");
  const [adding, setAdding] = useState(false);
  const [query, setQuery] = useState("");
  const [names, setNames] = useState<Record<string, string>>({});
  useEffect(() => {
    if (focus) consume();
  }, [focus, consume]);
  useEffect(() => {
    if (!field.available) return;
    void tauriCommands.providers().then(
      (agents) => setNames(Object.fromEntries(agents.map((a) => ["agent/" + a.id, a.name]))),
      () => {},
    );
  }, [field.available]);
  if (field.unsupported)
    return (
      <EmptyState>
        {field.unsupported === "desktop" ? (
          <T>Update OpenIDEA on the paired computer to manage providers.</T>
        ) : (
          <T>Update the remote OpenIDEA server to manage providers.</T>
        )}
      </EmptyState>
    );
  if (field.error)
    return (
      <p role="alert">
        <T>Could not load providers.</T>
      </p>
    );
  if (!field.available || !data)
    return (
      <p>
        <T>Loading…</T>
      </p>
    );
  const { services, bindings } = data;
  const visible = services.filter((s) => s.name.toLowerCase().includes(query.toLowerCase()));
  const current = visible.find((s) => s.id === selected) ?? visible[0];
  const linked = Object.entries(bindings).filter(([, selection]) => selection?.serviceId === current?.id);
  const uses = linked.map(([id]) => names[id] ?? id).join(", ");
  const add = (service: AiService) => {
    field.set({ ...data, services: [...services, service] });
    setQuery("");
    setSelected(service.id);
    setAdding(false);
  };
  const remove = async (service: AiService) => {
    if (
      !(await confirm({
        title: tx("Remove Provider"),
        message: uses
          ? tx`Remove ${service.name}? These agents will use their own settings: ${uses}`
          : tx`Remove ${service.name}?`,
        ok: tx("Remove"),
        icon: "warning",
      }))
    )
      return;
    const next = { ...bindings };
    for (const [id] of linked) delete next[id];
    field.set({ ...data, services: services.filter((s) => s.id !== service.id), bindings: next });
  };
  return (
    <>
      <AgentMasterDetailShell
        id="agents.modelServices"
        listDefaultSize="30%"
        listMinSize="112px"
        listToolbar={
          <div className={master.toolbarRow}>
            <SearchField
              className={master.searchField}
              value={query}
              onChange={setQuery}
              placeholder="Search providers"
              aria-label="Search providers"
            />
            <IconButton icon="plus" title="Add Provider" disabled={field.saving} onClick={() => setAdding(true)} />
          </div>
        }
        listContent={
          <div role="list">
            {visible.map((service) => (
              <MasterRow
                key={service.id}
                selected={current === service}
                onSelect={() => setSelected(service.id)}
                title={service.name}
                subtitle={tx`Enabled models: ${service.models.filter((m) => m.enabled).length}`}
              />
            ))}
            {!visible.length && (
              <div className={master.emptyList}>{services.length ? <T>No results</T> : <T>No providers</T>}</div>
            )}
          </div>
        }
        detailContent={
          current ? (
            <ServiceEditor
              key={current.id}
              service={current}
              original={field.current?.services.find((s) => s.id === current.id)}
              duplicateName={hasName(
                services.filter((s) => s.id !== current.id),
                current.name,
              )}
              uses={uses}
              selections={linked.flatMap(([, s]) => (s ? [s] : []))}
              saving={field.saving}
              update={(value) =>
                field.set({ ...data, services: services.map((s) => (s.id === current.id ? value : s)) })
              }
              remove={() => void remove(current)}
              duplicate={() =>
                add({
                  ...current,
                  id: crypto.randomUUID(),
                  name: uniqueName(services, current.name),
                  apiKey: null,
                  hasKey: false,
                })
              }
            />
          ) : (
            !services.length && (
              <div className={styles.empty}>
                <p className={master.detailDescription}>
                  <T>Connect a provider once, then choose a model for each coding agent.</T>
                </p>
                <Button icon="plus" onClick={() => setAdding(true)}>
                  Add Provider
                </Button>
              </div>
            )
          )
        }
        footerNote={tx("Choose a provider and model in Coding Agents › Launch. Changes apply to new sessions.")}
      />
      {adding && <AddService services={services} add={add} close={() => setAdding(false)} />}
    </>
  );
}

const paths = [
  ["openaiPath", "OpenAI path"],
  ["anthropicPath", "Anthropic path"],
  ["geminiPath", "Gemini path"],
] as const;
function ServiceEditor({
  service,
  original,
  uses,
  duplicateName,
  selections,
  saving,
  update,
  remove,
  duplicate,
}: {
  service: AiService;
  original?: AiService;
  uses: string;
  duplicateName: boolean;
  selections: AiSelection[];
  saving: boolean;
  update: (s: AiService) => void;
  remove: () => void;
  duplicate: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState("");
  const [ids, setIds] = useState<string[]>([]);
  const [selected, setSelected] = useState<string[]>([]);
  const [input, setInput] = useState("");
  const [query, setQuery] = useState("");
  const { name, protocol, baseUrl, models, hasKey, apiKey } = service;
  const changed = original && (baseUrl !== original.baseUrl || paths.some(([key]) => service[key] !== original[key]));
  const needsKey = changed && hasKey && apiKey === null;
  const valid = validEndpoint(baseUrl);
  const disabled = saving || busy;
  const ready = !disabled && valid && !needsKey;
  const id = input.trim();
  const canAdd = !!id && !/[{}]/.test(id) && !models.some((m) => m.id === id && m.protocol === protocol);
  // The Model ID field also narrows a long fetched list.
  const filter = id.toLowerCase();
  const available = ids.filter(
    (modelId) =>
      !models.some((m) => m.id === modelId && m.protocol === protocol) && modelId.toLowerCase().includes(filter),
  );
  const allSelected = available.length > 0 && available.every((modelId) => selected.includes(modelId));
  const count = selected.length;
  const toggleAll = () => setSelected(allSelected ? [] : available);
  const addSelected = () => {
    const next = [...models];
    for (const modelId of selected) {
      if (!next.some((m) => m.id === modelId && m.protocol === protocol))
        next.push({ id: modelId, enabled: true, protocol });
    }
    patch({ models: next });
    setSelected([]);
    setInput("");
  };
  const addSingle = () => {
    patch({ models: [...models, { id, enabled: true, protocol }] });
    setInput("");
    setQuery("");
  };
  const patch = (changes: Partial<AiService>) => {
    if (!changes.models && changes.name === undefined) {
      setIds([]);
      setStatus("");
    }
    if (changes.baseUrl !== undefined && changes.baseUrl !== service.baseUrl && apiKey) {
      changes.apiKey = null;
    }
    update({ ...service, ...changes });
  };
  const test = async (model?: AiModel) => {
    if (
      model &&
      !(await confirm({
        title: tx("Test model"),
        message: tx`Send “Reply OK” to ${model.id} at ${service.name}? The provider may charge for this request.`,
        ok: tx("Test model"),
      }))
    )
      return;
    setBusy(true);
    setStatus("");
    try {
      if (model) {
        await modelServices.testModel(service, model);
        setStatus(tx`Model responded: ${model.id}`);
      } else {
        const result = await modelServices.test(service);
        setIds(result);
        setSelected([]);
        setStatus(tx`Connected. Models found: ${result.length}`);
      }
    } catch {
      setStatus(
        model
          ? tx("Model test failed. Check the protocol and model ID.")
          : tx("Could not list models. Check the URL and key, or enter the model ID manually."),
      );
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className={styles.editor}>
      <div className={master.detailHeader}>
        <div className={master.detailHeading}>
          <h3 className={master.detailTitle}>{name || tx("Provider")}</h3>
          {uses && <span className={master.detailMeta}>{tx`Used by: ${uses}`}</span>}
        </div>
        <div className={master.detailActions}>
          <IconButton icon="copy" title="Duplicate without API key" disabled={disabled} onClick={duplicate} />
          <IconButton icon="trash" title="Remove Provider" disabled={disabled} onClick={remove} />
        </div>
      </div>
      <div className={styles.fields}>
        <label htmlFor="service-name">
          <T>Name</T>
        </label>
        <Input
          id="service-name"
          disabled={disabled}
          value={name}
          invalid={duplicateName || !name.trim()}
          onChange={(e) => patch({ name: e.target.value })}
        />
        {duplicateName && (
          <span role="alert" className={styles.hint}>
            <T>A provider with this name already exists.</T>
          </span>
        )}
        <label htmlFor="service-url">
          <T>Base URL</T>
        </label>
        <Input
          id="service-url"
          disabled={disabled}
          mono
          value={baseUrl}
          invalid={!!baseUrl && !valid}
          onChange={(e) => {
            const url = e.target.value.trim();
            patch({
              baseUrl: service.preset === "newApi" && service.openaiPath === "/v1" ? url.replace(/\/v1\/?$/, "") : url,
            });
          }}
        />
        {baseUrl && !valid && (
          <span role="alert" className={styles.hint}>
            <T>Use HTTPS or local/LAN HTTP. Omit credentials, query and fragment.</T>
          </span>
        )}
        <label htmlFor="service-key">
          <T>API key</T>
        </label>
        <div className={styles.line}>
          <Input
            id="service-key"
            type="password"
            disabled={disabled}
            value={apiKey ?? ""}
            invalid={!!needsKey}
            placeholder={hasKey && apiKey === null ? "Saved key · enter to replace" : "Optional for local providers"}
            onChange={(e) => patch({ apiKey: e.target.value.trim() || null })}
          />
          {hasKey && apiKey === null && (
            <IconButton
              icon="trash"
              title="Clear saved key"
              disabled={disabled}
              onClick={() => patch({ apiKey: "" })}
            />
          )}
        </div>
        {needsKey && (
          <span role="alert" className={styles.hint}>
            <T>Enter a new key for the changed endpoint.</T>
          </span>
        )}
        <label htmlFor="service-protocol">
          <T>Protocol</T>
        </label>
        <Select
          id="service-protocol"
          aria-label="Protocol"
          disabled={disabled}
          options={protocols}
          value={protocol}
          onChange={(p) => patch({ protocol: p })}
        />
        <span className={styles.hint}>
          <T>Used for listing and adding models. You can change each model’s protocol below.</T>
        </span>
      </div>
      <details>
        <summary>
          <T>Advanced</T>
        </summary>
        <div className={styles.fields}>
          {paths.map(([key, label]) => (
            <label className={styles.path} key={key}>
              {tx(label)}
              <Input
                mono
                disabled={disabled}
                aria-label={label}
                value={service[key]}
                onChange={(e) => patch({ [key]: e.target.value })}
              />
            </label>
          ))}
          <label className={styles.path}>
            <T>Test timeout (s)</T>
            <Input
              type="number"
              min={1}
              max={120}
              disabled={disabled}
              value={service.timeoutSeconds || ""}
              onChange={(e) => patch({ timeoutSeconds: Number(e.target.value) })}
            />
          </label>
          <span className={styles.hint}>
            <T>Paths are appended to the base URL before the protocol routes.</T>
          </span>
        </div>
      </details>
      <div className={master.detailSection}>
        <div className={master.detailHeader}>
          <h4 className={master.detailSectionTitle}>
            <T>Models</T>
          </h4>
          <Button size="small" disabled={!ready} onClick={() => void test()}>
            {busy ? "Testing…" : "Test Connection"}
          </Button>
        </div>
        {available.length > 0 && (
          <div className={styles.available}>
            <div className={styles.availableHeader}>
              <span className={styles.hint}>
                <T>Select models to add</T>
              </span>
              <Button size="small" variant="ghost" disabled={disabled} onClick={toggleAll}>
                {allSelected ? tx("Clear") : tx("Select All")}
              </Button>
            </div>
            <div className={styles.availableList} role="list">
              {available.map((modelId) => (
                <Checkbox
                  key={modelId}
                  checked={selected.includes(modelId)}
                  disabled={disabled}
                  onChange={(checked) =>
                    setSelected(checked ? [...selected, modelId] : selected.filter((s) => s !== modelId))
                  }
                  label={
                    <span className={styles.modelId} title={modelId}>
                      {modelId}
                    </span>
                  }
                />
              ))}
            </div>
            <Button variant="primary" disabled={disabled || selected.length === 0} onClick={addSelected}>
              {tx`Add selected (${count})`}
            </Button>
          </div>
        )}
        <div className={styles.line}>
          <Input
            aria-label="Model ID"
            mono
            disabled={disabled}
            value={input}
            placeholder="Enter a model ID or select a listed model"
            invalid={!!id && !canAdd}
            onChange={(e) => setInput(e.target.value)}
          />
          <Button disabled={disabled || !canAdd} onClick={addSingle}>
            Add model
          </Button>
        </div>
        <span className={styles.hint} role="status">
          {status || tx("Test Connection lists models without sending a prompt.")}
        </span>
        {models.length > 3 && (
          <SearchField aria-label="Search models" placeholder="Search models" value={query} onChange={setQuery} />
        )}
        {models.map((m) => {
          if (models.length > 3 && !m.id.toLowerCase().includes(query.toLowerCase())) return null;
          const used = selections.some(
            (s) => s.protocol === m.protocol && (s.model === m.id || Object.values(s.overrides).includes(m.id)),
          );
          const edit = (changes: Partial<AiModel>) =>
            patch({ models: models.map((other) => (other === m ? { ...m, ...changes } : other)) });
          return (
            <div className={styles.model} key={m.protocol + ":" + m.id}>
              <Checkbox
                checked={m.enabled}
                disabled={disabled || used}
                onChange={(enabled) => edit({ enabled })}
                label={
                  <span className={styles.modelId} title={m.id}>
                    {m.id}
                  </span>
                }
              />
              <Select
                aria-label={tx`Protocol for ${m.id}`}
                disabled={disabled || used}
                value={m.protocol}
                options={protocols.map((p) => ({
                  ...p,
                  disabled: models.some((other) => other !== m && other.id === m.id && other.protocol === p.value),
                }))}
                onChange={(value) => edit({ protocol: value })}
              />
              <div className={master.detailActions}>
                <IconButton icon="run" title="Test model" disabled={!ready} onClick={() => void test(m)} />
                <IconButton
                  icon="trash"
                  title={used ? "In use by a coding agent" : "Remove model"}
                  disabled={disabled || used}
                  onClick={() => patch({ models: models.filter((other) => other !== m) })}
                />
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}
