/**
 * Settings › Agents › Permissions: default task approval mode together with
 * Allowed / Blocked command rules so security decisions live in one place.
 */
import { useMemo } from "react";
import clsx from "clsx";
import { executeAction } from "@/platform/actions";
import { tx } from "@/platform/i18n";
import { validateAgentSecurity } from "@/platform/workflowSettings";
import { FormGroup, GlobListEditor, Row, Section, Select } from "@/features/settings/components/Form";
import { Icon, T, type SelectOption } from "@/ui";
import { useSettingsForm } from "@/workbench/contributions";
import { IDE_MCP_SETTINGS_PAGE } from "./mcpModel";
import styles from "./AgentPolicy.module.css";

const APPROVAL_OPTIONS: ReadonlyArray<SelectOption<string>> = [
  { value: "bypass", label: "Without asking for approval" },
  { value: "ask", label: "Asking for approval" },
];

export function AgentPolicyPage() {
  const form = useSettingsForm();
  const rawApprovals = form.useValue("agents.newTaskApprovals");
  const newTaskApprovals = rawApprovals === "ask" ? "ask" : "bypass";
  const rawSecurity = form.useValue("agentSecurity");
  const policy = useMemo(() => validateAgentSecurity(rawSecurity), [rawSecurity]);
  const bypassed = newTaskApprovals === "bypass";

  return (
    <div className={styles.body} role="region" aria-label={tx("Permissions")}>
      <FormGroup className={styles.alignedForm}>
        <Section title="Default Approval Mode" stackFields>
          <Row
            label="New tasks start"
            hint="Controls whether agents pause to ask before running shell commands or tools."
          >
            <Select
              aria-label={tx("New tasks start")}
              value={newTaskApprovals}
              options={APPROVAL_OPTIONS}
              onChange={(value) => form.set("agents.newTaskApprovals", value)}
            />
          </Row>
        </Section>

        <Section title="Command Rules" stackFields>
          {bypassed && (
            <div className={styles.notice} role="status">
              <Icon name="warning" size={14} />
              <span>
                <T>
                  Command rules are skipped while new tasks start without asking for approval. Switch above to “Asking
                  for approval” to enforce these patterns.
                </T>
              </span>
            </div>
          )}

          <div className={clsx(styles.rulesGrid, bypassed && styles.rulesBypassed)}>
            <section className={styles.ruleColumn} aria-label={tx("Allowed Commands")}>
              <h4 className={styles.ruleTitle}>
                <T>Allowed Commands</T>
              </h4>
              <p className={styles.hint}>
                <T>Run without asking, with or without extra arguments.</T>
              </p>
              <GlobListEditor
                fullWidth
                value={policy.allowedCommands}
                onChange={(allowedCommands) => form.set("agentSecurity", { ...policy, allowedCommands })}
                placeholder="cargo test"
                emptyText="No allowed commands"
                itemLabel="Allowed command pattern"
                aria-label="Allowed commands"
              />
            </section>

            <section className={styles.ruleColumn} aria-label={tx("Blocked Commands")}>
              <h4 className={styles.ruleTitle}>
                <T>Blocked Commands</T>
              </h4>
              <p className={styles.hint}>
                <T>Always rejected, even when allowed. Supports * and ? wildcards.</T>
              </p>
              <GlobListEditor
                fullWidth
                value={policy.blockedCommands}
                onChange={(blockedCommands) => form.set("agentSecurity", { ...policy, blockedCommands })}
                placeholder="rm -rf *"
                emptyText="No blocked commands"
                itemLabel="Blocked command pattern"
                aria-label="Blocked commands"
              />
            </section>
          </div>

          <p className={clsx(styles.hint, styles.rulesFootnote)}>
            <T>Commands with substitutions, redirections or variable assignments always ask.</T>
          </p>
        </Section>
      </FormGroup>

      <div className={styles.footerNote}>
        <T>IDE MCP Server tool confirmation is configured in</T>
        <button
          type="button"
          className={styles.link}
          onClick={() => void executeAction("file.settings", IDE_MCP_SETTINGS_PAGE)}
        >
          <T>Agents › MCP › IDE Server</T>
        </button>
      </div>
    </div>
  );
}
