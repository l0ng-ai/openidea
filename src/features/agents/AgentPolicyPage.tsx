/**
 * Settings › Agents › Permissions: default task approval mode together with
 * Allowed / Blocked command rules so security decisions live in one place.
 * Project scope edits the project's own blocked commands, which only ever add
 * to the user's; the rest of the page is user settings.
 */
import { useEffect, useMemo, useState } from "react";
import clsx from "clsx";
import { executeAction } from "@/platform/actions";
import { call, commands, isTauri } from "@/platform/ipc";
import { tx } from "@/platform/i18n";
import { validateAgentSecurity } from "@/platform/workflowSettings";
import { FormGroup, GlobListEditor, Row, Section, Select } from "@/features/settings/components/Form";
import { useSettingsDialog, stagedOnly } from "@/features/settings/model/staging";
import { Button, Icon, T, type SelectOption } from "@/ui";
import { useSettingsForm } from "@/workbench/contributions";
import { IDE_MCP_SETTINGS_PAGE } from "./mcpModel";
import styles from "./AgentPolicy.module.css";

const APPROVAL_OPTIONS: ReadonlyArray<SelectOption<string>> = [
  { value: "bypass", label: "Without asking for approval" },
  { value: "auto", label: "Auto" },
  { value: "ask", label: "Asking for approval" },
];

export function AgentPolicyPage() {
  const form = useSettingsForm();
  const rawApprovals = form.useValue("agents.newTaskApprovals");
  const newTaskApprovals = rawApprovals === "ask" || rawApprovals === "auto" ? rawApprovals : "bypass";
  const rawSecurity = form.useValue("agentSecurity");
  const policy = useMemo(() => validateAgentSecurity(rawSecurity), [rawSecurity]);
  const bypassed = newTaskApprovals === "bypass";

  return (
    <div className={styles.body} role="region" aria-label={tx("Permissions")}>
      {form.scope === "project" ? (
        <ProjectBlockedCommands form={form} />
      ) : (
        <FormGroup className={styles.alignedForm}>
          <Section title="Default Approval Mode" stackFields>
            <Row
              label="New tasks start"
              hint={
                newTaskApprovals === "auto"
                  ? "The agent's auto mode decides what to ask you about (Claude Code's Auto, Codex's Auto review). Agents without one start asking for approval."
                  : "Controls whether agents pause to ask before running shell commands or tools."
              }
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

            {newTaskApprovals === "auto" && (
              <div className={styles.notice} role="status">
                <Icon name="warning" size={14} />
                <span>
                  <T>
                    In an agent's auto mode, command rules apply only to the commands it asks about. It can run a
                    blocked command without asking.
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
      )}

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

/**
 * This project's blocked commands: the entries of its own file, not the merged list (a
 * project only ever adds to the user's rules, and its file can't hold the rest of the page).
 * The staged form value drives the list, so pending edits survive the keyed page host's
 * remounts and Reset lands here too; a failed read keeps the editor unavailable instead of
 * turning an unknown list into an editable empty one.
 */
function ProjectBlockedCommands({ form }: { form: ReturnType<typeof useSettingsForm> }) {
  const canReadLayers = isTauri();
  // Only an edit this dialog actually staged counts: `form.useValue` falls back to the
  // effective settings, which fold the user's and built-in blocks in and must not be
  // mistaken for a project edit.
  const staged = useSettingsDialog((s) => stagedOnly(s, "project", "agentSecurity.blockedCommands")) as
    | string[]
    | null
    | undefined;
  // Replaced when the dialog applies its edits: the file is read again.
  const applied = useSettingsDialog((s) => s.base);
  const [disk, setDisk] = useState<string[] | null | "error">(null);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let live = true;
    call(commands.settingsProjectBlockedCommands())
      .then((own) => {
        if (live) setDisk(own);
      })
      .catch(() => {
        if (live) setDisk("error");
      });
    return () => {
      live = false;
    };
  }, [attempt, applied]);
  if (!canReadLayers) return null;
  if (disk === "error") {
    return (
      <FormGroup className={styles.alignedForm}>
        <Section title="Blocked Commands" stackFields>
          <div className={styles.notice} role="alert">
            <Icon name="warning" size={14} />
            <span>
              <T>Could not read this project's blocked commands. Editing stays off until it loads.</T>
            </span>
            <Button
              size="small"
              onClick={() => {
                setDisk(null);
                setAttempt((n) => n + 1);
              }}
            >
              <T>Retry</T>
            </Button>
          </div>
        </Section>
      </FormGroup>
    );
  }
  // The staged value wins: pending edits and Reset flow through the form, disk only seeds it.
  const blocked =
    staged === undefined ? disk : validateAgentSecurity({ blockedCommands: staged ?? [] }).blockedCommands;
  if (blocked == null) return null;
  return (
    <FormGroup className={styles.alignedForm}>
      <Section title="Blocked Commands" stackFields>
        <div className={styles.rulesGrid}>
          <section className={styles.ruleColumn} aria-label={tx("Blocked Commands")}>
            <h4 className={styles.ruleTitle}>
              <T>This Project</T>
            </h4>
            <p className={styles.hint}>
              <T>Always rejected here, even when allowed. Supports * and ? wildcards.</T>
            </p>
            <GlobListEditor
              fullWidth
              value={blocked}
              onChange={(blockedCommands) => {
                form.set("agentSecurity.blockedCommands", blockedCommands);
              }}
              placeholder="rm -rf *"
              emptyText="No blocked commands"
              itemLabel="Blocked command pattern"
              aria-label="Blocked commands"
            />
          </section>
        </div>
        <p className={clsx(styles.hint, styles.rulesFootnote)}>
          <T>
            These add to your user-level blocked commands; a project cannot allow what you block. Allowed commands and
            approval modes are user settings.
          </T>
        </p>
      </Section>
    </FormGroup>
  );
}
