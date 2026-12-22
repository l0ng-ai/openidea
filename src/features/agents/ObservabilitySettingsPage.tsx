/**
 * Settings › Agents › Observability: configures local cross-task observability indexing,
 * Dead-Weight Context Report thresholds, opt-in OpenTelemetry (OTLP/HTTP JSON) trace export,
 * and the current project's AI provenance auto-save.
 */
import clsx from "clsx";
import type { ProvenanceAutoSave } from "@/bindings";
import { FormGroup, NumberInput, Row, Section, Toggle } from "@/features/settings/components/Form";
import { usePageContext, useSetting } from "@/features/settings/components/context";
import { closeSettings, stageMapEntry } from "@/features/settings/model/staging";
import { choosePath } from "@/platform/choosePath";
import { useProject } from "@/platform/project";
import { Button, IconButton, Input, T } from "@/ui";
import { openWorkspaceObservability } from "./observabilityModel";
import page from "./SettingsPage.module.css";

const PROVENANCE_KEY = "agents.observability.provenance";

/** Kept per project in user settings, keyed by the project root, so a repository can't turn it on. */
function ProvenanceSection() {
  const root = useProject((s) => s.project?.root ?? null);
  const { pageId } = usePageContext();
  const [all] = useSetting<Record<string, ProvenanceAutoSave> | undefined>(PROVENANCE_KEY, "global");
  const stored = root ? all?.[root] : undefined;
  const entry = { enabled: stored?.enabled ?? false, folder: stored?.folder ?? "" };
  const set = (next: Required<ProvenanceAutoSave>) => {
    if (root) stageMapEntry(pageId, "global", PROVENANCE_KEY, [root], next);
  };
  const browse = async () =>
    choosePath({
      directory: true,
      title: "Choose AI Provenance Folder",
      defaultPath: entry.folder || root || undefined,
    });

  return (
    <Section title="AI Provenance">
      <Toggle
        label="Save AI provenance after every turn"
        hint="Writes each agent session's changed files, with the turns and agents that changed them, as Markdown and JSON. Includes file and branch names and the first line of each prompt. Applies to this project only."
        checked={entry.enabled}
        disabled={!root}
        onChange={async (enabled) => {
          if (enabled && !entry.folder.trim()) {
            const folder = await browse();
            if (folder) set({ enabled, folder });
            return;
          }
          set({ ...entry, enabled });
        }}
      />
      <Row
        label="Folder"
        hint="Absolute, or relative to the project root, for example docs/ai-provenance."
        disabled={!root}
      >
        <span className={page.pathRow}>
          <Input
            value={entry.folder}
            placeholder="./docs/ai-provenance"
            disabled={!root}
            aria-label="AI provenance folder"
            onChange={(e) => set({ ...entry, folder: e.target.value })}
          />
          <IconButton
            icon="folder-open"
            size="small"
            title="Browse…"
            disabled={!root}
            onClick={async () => {
              const folder = await browse();
              if (folder) set({ ...entry, folder });
            }}
          />
        </span>
      </Row>
    </Section>
  );
}

export function ObservabilitySettingsPage() {
  const [enabled, setEnabled] = useSetting<boolean>("agents.observability.enabled");
  const [minSessions, setMinSessions] = useSetting<number>("agents.observability.deadWeightMinSessions");
  const [otlpEndpoint, setOtlpEndpoint] = useSetting<string>("agents.observability.otlpEndpoint");

  return (
    <div className={clsx(page.page)} data-testid="observability-settings-page">
      <p className={page.lead}>
        <T>
          Agent Observability tracks MCP servers, built-in tools, skills, memory/rules, and plugin usage per task, turn,
          and subagent locally with zero mandatory cloud dependency.
        </T>
      </p>

      <FormGroup>
        <Section title="Local Ledger & Dead-Weight Analysis">
          <Toggle
            label="Enable local observability index"
            hint="Persist compact per-task JSONL usage summaries for cross-task workspace analytics."
            checked={enabled ?? true}
            onChange={(v) => setEnabled(v)}
          />
          <Row
            label="Dead-weight session threshold"
            hint="Minimum attached sessions with zero invocations before flagging an unused MCP server, plugin, or skill."
          >
            <NumberInput
              value={minSessions ?? 3}
              min={1}
              max={50}
              onChange={(v) => setMinSessions(Math.max(1, Math.min(50, Math.round(v))))}
            />
          </Row>
        </Section>

        <Section title="OpenTelemetry Export (OTLP/HTTP JSON)">
          <Row
            label="OTLP traces endpoint"
            hint="Optional OTLP/HTTP JSON collector URL (e.g. http://127.0.0.1:4318/v1/traces). Leave blank for local JSON export only."
          >
            <Input
              value={otlpEndpoint ?? ""}
              placeholder="http://127.0.0.1:4318/v1/traces"
              onChange={(e) => setOtlpEndpoint(e.target.value)}
            />
          </Row>
        </Section>

        <ProvenanceSection />
      </FormGroup>

      <div style={{ marginTop: "var(--space-3)" }}>
        <Button
          size="small"
          icon="toolwindow-profiler"
          onClick={() => {
            void openWorkspaceObservability()
              .catch(() => {})
              .finally(closeSettings);
          }}
        >
          <T>Open Agent Observability</T>
        </Button>
      </div>
    </div>
  );
}
