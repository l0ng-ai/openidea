import { useEffect, useState } from "react";
import type { AiCatalog, AiModel, AiService, AiProtocol, AiSelection } from "@/bindings";
import { call, commands } from "@/platform/ipc";
import { usePairedHost } from "@/platform/hostCommands";
import { hasMachineRoute } from "@/platform/tauriCore";
import { Select } from "@/ui";
import { useSettingsForm } from "./contributions/settings";

export interface ModelServicesApi {
  load(): Promise<AiCatalog>;
  save(services: AiCatalog): Promise<AiCatalog>;
  test(service: AiService): Promise<string[]>;
  testModel(service: AiService, model: AiModel): Promise<void>;
}

export const modelServices: ModelServicesApi = {
  load: () => call(commands.agentModelServices()),
  save: (services) => call(commands.agentSetModelServices(services)),
  test: (service) => call(commands.agentTestModelService(service)),
  testModel: async (service, model) => {
    await call(commands.agentTestModel(service, model));
  },
};
export const protocolLabels: Record<AiProtocol, string> = {
  anthropic: "Anthropic Messages (API key)",
  anthropicBearer: "Anthropic Messages (Bearer token)",
  responses: "OpenAI Responses",
  chatCompletions: "OpenAI Chat Completions",
  gemini: "Gemini",
};

const providerCommands = [
  "agent_model_services",
  "agent_set_model_services",
  "agent_test_model_service",
  "agent_test_model",
];

export function useModelServices(backend: ModelServicesApi | undefined, refresh?: () => Promise<void>) {
  const paired = usePairedHost();
  const unsupported = paired && !providerCommands.every((cmd) => paired.commands.includes(cmd));
  // A disconnected phone keeps its route but cannot load again until recovery installs a session.
  const api = unsupported || (!paired && hasMachineRoute()) ? undefined : backend;
  const [base, setBase] = useState<AiCatalog | null>(null);
  const [error, setError] = useState(false);
  const form = useSettingsForm();
  const field = form.useExternal<AiCatalog | null>(
    "catalog",
    base,
    async (value) => {
      if (!api || !value) return value;
      const saved = await api.save(value);
      await refresh?.();
      return saved;
    },
    "agents.modelServices",
  );
  useEffect(() => {
    if (!api) return;
    let live = true;
    api.load().then(
      (data) => {
        if (live) {
          setError(false);
          setBase(data);
        }
      },
      () => {
        if (live) setError(true);
      },
    );
    return () => {
      live = false;
    };
  }, [api, paired]);
  return { ...field, error, available: !!api, unsupported: unsupported ? (paired.host ? "server" : "desktop") : null };
}

export function compatibleServices(catalog: AiCatalog, protocols: AiProtocol[]) {
  return catalog.services
    .map(({ id, name, models }) => ({
      id,
      name,
      models: models.filter((m) => m.enabled && protocols.includes(m.protocol)),
    }))
    .filter((s) => s.models.length);
}

export function ModelPicker({
  models,
  selection,
  onChange,
  disabled,
}: {
  models: AiModel[];
  selection: AiSelection;
  onChange: (value: AiSelection) => void;
  disabled: boolean;
}) {
  return (
    <Select
      aria-label="Model"
      searchable
      disabled={disabled}
      value={String(models.findIndex((m) => m.id === selection.model && m.protocol === selection.protocol))}
      options={models.map((m, i) => ({
        value: String(i),
        label: m.id,
        verbatim: true,
        detail: protocolLabels[m.protocol],
      }))}
      onChange={(value) => {
        const m = models[Number(value)]!;
        onChange({
          ...selection,
          model: m.id,
          protocol: m.protocol,
          overrides: m.protocol === selection.protocol ? selection.overrides : {},
        });
      }}
    />
  );
}
