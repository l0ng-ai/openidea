/**
 * Settings › Agents › Observability: configures local cross-task observability indexing,
 * Dead-Weight Context Report thresholds, and opt-in OpenTelemetry (OTLP/HTTP JSON) trace export.
 */
import clsx from "clsx";
import { FormGroup, NumberInput, Row, Section, Toggle } from "@/features/settings/components/Form";
import { useSetting } from "@/features/settings/components/context";
import { closeSettings } from "@/features/settings/model/staging";
import { Button, Input, T } from "@/ui";
import { openWorkspaceObservability } from "./observabilityModel";
import page from "./SettingsPage.module.css";

export function ObservabilitySettingsPage() {
  const [enabled, setEnabled] = useSetting<boolean>("agents.observability.enabled");
  const [minSessions, setMinSessions] = useSetting<number>("agents.observability.deadWeightMinSessions");
  const [otlpEndpoint, setOtlpEndpoint] = useSetting<string>("agents.observability.otlpEndpoint");
  const [otlpAutoExport, setOtlpAutoExport] = useSetting<boolean>("agents.observability.otlpAutoExport");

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
          <Toggle
            label="Auto-export finished turns"
            hint="Push OpenTelemetry gen_ai.* trace spans to the configured OTLP endpoint automatically."
            checked={otlpAutoExport ?? false}
            disabled={!otlpEndpoint?.trim()}
            onChange={(v) => setOtlpAutoExport(v)}
          />
        </Section>
      </FormGroup>

      <div style={{ marginTop: "var(--space-3)" }}>
        <Button
          size="small"
          icon="toolwindow-profiler"
          onClick={() => {
            closeSettings();
            openWorkspaceObservability();
          }}
        >
          <T>Open Agent Observability</T>
        </Button>
      </div>
    </div>
  );
}
