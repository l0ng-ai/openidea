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
import { DEFAULT_WORKFLOW, validateAgentSecurity } from "@/platform/workflowSettings";
import { FormGroup, GlobListEditor, Row, Section, Select } from "@/features/settings/components/Form";
import { useSettingsDialog, stagedOnly } from "@/features/settings/model/staging";
import { Icon, T, type SelectOption } from "@/ui";
import { useSettingsForm } from "@/workbench/contributions";
import { IDE_MCP_SETTINGS_PAGE } from "./mcpModel";
import { useAgents } from "./store";
import styles from "./AgentPolicy.module.css";

/** Which agent a new task starts with; "Last used" tracks the previous task's choice. */
function DefaultAgentRow({ form }: { form: ReturnType<typeof useSettingsForm> }) {
  const providers = useAgents((s) => s.providers);
  const value = form.useValue("agents.defaultAgent");
  const pinned = typeof value === "string" ? value : "";
  // The separate Settings window never activates the Agents feature, so its store stays
  // empty: this row discovers the installed providers itself (a real empty list stays empty).
  useEffect(() => {
    if (providers.length > 0 || !isTauri()) return;
    void call(commands.agentProviders())
      .then((found) => useAgents.setState((s) => (s.providers.length > 0 ? s : { providers: found })))
      .catch(() => undefined);
  }, [providers.length]);
  const options: ReadonlyArray<SelectOption<string>> = [
    { value: "", label: "Last used" },
    ...providers.filter((p) => p.installed).map((p) => ({ value: p.id, label: p.name })),
  ];
  return (
    <Row
      label="Default agent"
      hint="Applies when starting a new task; the agent you pick during a task is kept for the next one."
    >
      <Select
        aria-label={tx("Default agent")}
        value={pinned}
        options={options}
        onChange={(v) => form.set("agents.defaultAgent", v)}
      />
    </Row>
  );
}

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
      {form.scope === "project" ? (
        <ProjectBlockedCommands form={form} />
      ) : (
        <FormGroup className={styles.alignedForm}>
          <Section title="New Tasks" stackFields>
            <DefaultAgentRow form={form} />
          </Section>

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
 * This project's blocked commands: the project layer's own entries, not the merged one (a
 * project only ever adds to the user's rules, and its file can't hold the rest of the page).
 * The staged form value drives the list, so pending edits survive the keyed page host's
 * remounts and Reset lands here too; disk is only read once, and a failed read keeps the
 * editor unavailable instead of turning an unknown list into an editable empty one.
 */
function ProjectBlockedCommands({ form }: { form: ReturnType<typeof useSettingsForm> }) {
  const canReadLayers = isTauri();
  // Only an edit this dialog actually staged counts: `form.useValue` falls back to the
  // effective settings, which fold the user's and built-in blocks in and must not be
  // mistaken for a project edit.
  const staged = useSettingsDialog((s) => stagedOnly(s, "project", "agentSecurity.blockedCommands")) as
    | string[]
    | undefined;
  const [disk, setDisk] = useState<string[] | null | "error">(null);
  useEffect(() => {
    let live = true;
    // The project layer folds in the built-in defaults; subtracting only those leaves the
    // project's own stored entries (duplicates the user also blocks stay project-owned —
    // removing the user's block later must not uncover this project).
    commands
      .settingsGetLayer("project")
      .then((project) => {
        if (!live) return;
        const builtin = new Set(DEFAULT_WORKFLOW.agentSecurity.blockedCommands);
        const stored = validateAgentSecurity(project.agentSecurity).blockedCommands;
        setDisk(stored.filter((p) => !builtin.has(p)));
      })
      .catch(() => {
        if (live) setDisk("error");
      });
    return () => {
      live = false;
    };
  }, []);
  if (!canReadLayers) return null;
  if (disk === "error") {
    return (
      <FormGroup className={styles.alignedForm}>
        <Section title="Blocked Commands" stackFields>
          <div className={styles.notice} role="alert">
            <Icon name="warning" size={14} />
            <T>Could not read this project's blocked commands. Editing stays off until it loads.</T>
          </div>
        </Section>
      </FormGroup>
    );
  }
  // The staged value wins: pending edits and Reset flow through the form, disk only seeds it.
  const blocked = staged == null ? disk : validateAgentSecurity({ blockedCommands: staged }).blockedCommands;
  if (blocked == null) return null;
  return (
    <FormGroup className={styles.alignedForm}>
      <Section title="Blocked Commands" stackFields>
        <div className={styles.notice} role="note">
          <Icon name="info" size={14} />
          <span>
            <T>
              These add to your user-level blocked commands; a project cannot allow what you block. Allowed commands and
              approval modes are user settings.
            </T>
          </span>
        </div>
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
      </Section>
    </FormGroup>
  );
}
