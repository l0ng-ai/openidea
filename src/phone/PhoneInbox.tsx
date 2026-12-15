import { useEffect, useRef, useState, type KeyboardEvent } from "react";
import { formatClock, formatTimestamp } from "@/platform/dateFormat";
import { tx, useTx } from "@/platform/i18n";
import {
  Button,
  Checkbox,
  EmptyState,
  Icon,
  IconButton,
  Input,
  SegmentedControl,
  T,
  isIconName,
  listNavigate,
  type MenuItem,
} from "@/ui";
import {
  dismissInboxBanner,
  inboxItemKey,
  markInboxRead,
  muteKey,
  setBannerPreferences,
  setBannerRule,
  toggleTaskMute,
  usePhoneInbox,
  type BannerRule,
  type InboxItem,
} from "./inbox";
import { hostLabels, locationOf, WorkspaceActions } from "./WorkspaceViews";
import type { PhoneHost, TaskTarget, Workspace } from "@/platform/phoneWorkspace";
import styles from "./PhoneInbox.module.css";

interface InboxProps {
  workspaces: readonly Workspace[];
  onOpen: (workspace: Workspace, target: TaskTarget) => void;
}

type Labels = ReadonlyMap<string, string>;
const labelsFor = (workspaces: readonly Workspace[]) =>
  hostLabels(workspaces.map((w) => ({ id: w.hostId, name: w.via ?? w.hostName })));
const taskTitle = (item: InboxItem) => item.title || `${tx("Task")} · ${item.task.slice(0, 8)}`;
const place = (w: Workspace, labels: Labels) => `${w.name} · ${locationOf(w, labels)}`;
const icon = { input: "warning", failed: "error", finished: "success" };
const filters = [
  { value: "all", label: "All" },
  { value: "unread", label: "Unread" },
  { value: "input", label: "Needs Input" },
];

function routes(workspaces: readonly Workspace[], sources: Record<string, { hostId: string }>) {
  const projects = new Map<string, Workspace>();
  for (const workspace of workspaces) {
    const active = sources[workspace.key]?.hostId;
    const current = projects.get(workspace.key);
    if (!current || (current.hostId !== active && workspace.hostId === active)) projects.set(workspace.key, workspace);
  }
  return [...projects.values()];
}

function agentIcon(provider?: string) {
  const name = `agent-${provider?.replace(/^(claude|codex)-acp$/, "$1")}`;
  return isIconName(name) ? name : "toolwindow-agents";
}

function kindLabel(item: InboxItem) {
  if (item.kind === "failed") return tx("Failed or blocked");
  if (item.kind === "finished") return tx("Finished");
  return item.question || item.request?.type === "question" ? tx("Question") : tx("Approval");
}

function open(onOpen: InboxProps["onOpen"], workspace: Workspace, item: InboxItem) {
  markInboxRead(item);
  onOpen(workspace, item.request ? { task: item.task, request: item.request } : { task: item.task });
}

export function PhoneInboxBanner({ workspaces, onOpen }: InboxProps) {
  const t = useTx();
  const item = usePhoneInbox((s) => (s.banner ? s.items.find((i) => inboxItemKey(i) === s.banner) : undefined));
  const sources = usePhoneInbox((s) => s.sources);
  const workspace = item && routes(workspaces, sources).find((w) => w.key === item.workspaceKey);
  if (!item || !workspace) return null;
  const labels = labelsFor(workspaces);
  const scope = place(workspace, labels);
  const location = item.remote || locationOf(workspace, labels);
  return (
    <div
      className={styles.banner}
      data-kind={item.kind}
      role="status"
      onKeyDown={(event) => {
        if (event.key === "Escape") {
          event.stopPropagation();
          dismissInboxBanner();
        }
      }}
    >
      <button
        type="button"
        className={styles.review}
        onClick={() => open(onOpen, workspace, item)}
        aria-label={[t("Review"), taskTitle(item), scope, item.remote && t`Runs on ${item.remote}`, kindLabel(item)]
          .filter(Boolean)
          .join(", ")}
      >
        <Icon name={icon[item.kind]} />
        <span className={styles.text}>
          <strong>{taskTitle(item)}</strong>
          <span>
            {location} · {kindLabel(item)}
          </span>
        </span>
        <span className={styles.link}>{t("Review")}</span>
      </button>
      <IconButton icon="close" title="Dismiss" onClick={dismissInboxBanner} />
    </div>
  );
}

function toggleSnooze() {
  const { snoozedUntil } = usePhoneInbox.getState().preferences;
  setBannerPreferences({ snoozedUntil: snoozedUntil > Date.now() ? 0 : Date.now() + 3_600_000 });
}

function navigate(event: KeyboardEvent<HTMLDivElement>) {
  const items = [...event.currentTarget.querySelectorAll("button")];
  const index = listNavigate(event.key, { items, active: items.indexOf(event.target as HTMLButtonElement) });
  if (index === null) return;
  event.preventDefault();
  items[index]?.focus();
}

export function PhoneInbox({
  workspaces: locations,
  onOpen,
  onBack,
  settingsHost,
}: InboxProps & { onBack?: () => void; settingsHost?: PhoneHost }) {
  const t = useTx();
  const { items, sources, mutedTasks, preferences } = usePhoneInbox();
  const workspaces = routes(settingsHost ? locations.filter((w) => w.hostId === settingsHost.id) : locations, sources);
  const [now, setNow] = useState(Date.now);
  const [settings, setSettings] = useState(false);
  const [filter, setFilter] = useState("all");
  const [selectedHost, setHost] = useState<string>();
  const settingsButton = useRef<HTMLButtonElement>(null);
  const backButton = useRef<HTMLButtonElement>(null);
  const labels = labelsFor(workspaces);
  const host = selectedHost && labels.has(selectedHost) ? selectedHost : undefined;
  const projects = new Map(workspaces.filter((w) => !host || w.hostId === host).map((w) => [w.key, w]));
  const pending = new Map<string, InboxItem[]>();
  for (const item of items) {
    if (item.kind !== "input") continue;
    const key = muteKey(item.workspaceKey, item.task);
    const group = pending.get(key);
    if (group) group.push(item);
    else pending.set(key, [item]);
  }
  const visible = items.filter(
    (i) =>
      projects.has(i.workspaceKey) &&
      !(i.kind === "finished" && pending.has(muteKey(i.workspaceKey, i.task))) &&
      (filter === "all" || (filter === "unread" ? !i.read : i.kind === "input")),
  );
  const watched = [...projects.keys()].map((key) => sources[key]);
  const last = Math.max(0, ...watched.map((s) => s?.synced ?? 0));
  const error = watched.some((s) => s?.status === "failed");
  const syncing = watched.some((s) => s?.status === "syncing");
  const snoozed = preferences.snoozedUntil > now;
  const close = settings && !settingsHost ? () => setSettings(false) : onBack;
  const groups = { input: t("Needs Input"), failed: t("Failed"), finished: t("Ready to Review") };

  useEffect(() => {
    if (!last && !snoozed) return;
    const next = snoozed ? Math.min(60_000, preferences.snoozedUntil - Date.now()) : 60_000;
    const timer = setTimeout(() => setNow(Date.now()), next);
    return () => clearTimeout(timer);
  }, [now, last, snoozed, preferences.snoozedUntil]);
  useEffect(() => {
    if (settings) backButton.current?.focus();
  }, [settings]);

  return (
    <section
      className={styles.inbox}
      data-standalone={settingsHost ? "" : undefined}
      onKeyDown={(event) => {
        if (
          close &&
          event.key === "Escape" &&
          !event.defaultPrevented &&
          event.currentTarget.contains(event.target as Node)
        ) {
          event.stopPropagation();
          close();
          settingsButton.current?.focus();
        }
      }}
    >
      <header className={styles.header}>
        {close && (
          <IconButton
            ref={backButton}
            icon="chevron-left"
            iconSize={19}
            title="Back"
            onClick={() => {
              close();
              settingsButton.current?.focus();
            }}
          />
        )}
        <h2>{settings || settingsHost ? t("Notifications") : t("Inbox")}</h2>
        {!settingsHost && (
          <>
            {!settings && (
              <IconButton
                icon="clock"
                title={snoozed ? t("Resume Banners") : t("Snooze Banners")}
                pressed={snoozed}
                onClick={toggleSnooze}
              />
            )}
            <IconButton
              ref={settingsButton}
              icon={settings ? "check" : "settings"}
              title={settings ? t("Done") : t("Notification Settings")}
              onClick={() => setSettings(!settings)}
            />
          </>
        )}
      </header>
      {settings || settingsHost ? (
        <NotificationSettings workspaces={workspaces} labels={labels} host={settingsHost} snoozed={snoozed} />
      ) : (
        <>
          <div className={styles.filters}>
            <SegmentedControl
              aria-label="Filter notifications"
              className={styles.segments}
              options={filters}
              value={filter}
              onChange={setFilter}
            />
            <WorkspaceActions
              title={t("Filter hosts")}
              value={host ? labels.get(host) : t("All Hosts")}
              items={[
                { label: "All Hosts", checked: !host, run: () => setHost(undefined) },
                ...[...labels].map(([id, label]) => ({
                  id,
                  label,
                  verbatim: true,
                  checked: host === id,
                  run: () => setHost(id),
                })),
              ]}
            />
          </div>
          <div className={styles.list} onKeyDown={navigate}>
            {Object.entries(groups).map(([kind, title]) => {
              const group = visible.filter((i) => i.kind === kind);
              if (!group.length) return null;
              return (
                <section key={kind}>
                  <h3>
                    {title}
                    <span>{group.length}</span>
                  </h3>
                  {group.map((item) => {
                    const workspace = projects.get(item.workspaceKey)!;
                    const scope = place(workspace, labels);
                    const taskKey = muteKey(workspace.key, item.task);
                    const requests = pending.get(taskKey);
                    const status = sources[workspace.key]?.status;
                    const facts = [
                      kindLabel(item),
                      item.request &&
                        requests &&
                        requests.length > 1 &&
                        t`${requests.indexOf(item) + 1} of ${requests.length}`,
                      item.remote && t`Runs on ${item.remote}`,
                      mutedTasks.includes(taskKey) && t("Muted"),
                      !status ? t("Offline") : status === "failed" && t("Refresh needed"),
                    ]
                      .filter(Boolean)
                      .join(" · ");
                    return (
                      <button
                        type="button"
                        key={inboxItemKey(item)}
                        className={styles.row}
                        aria-label={[t("Review"), taskTitle(item), scope, facts, !item.read && t("Unread")]
                          .filter(Boolean)
                          .join(", ")}
                        onClick={() => open(onOpen, workspace, item)}
                      >
                        <Icon name={agentIcon(item.provider)} size={19} />
                        <span className={styles.text}>
                          <span className={styles.line}>
                            <strong className={item.read ? styles.read : undefined}>{taskTitle(item)}</strong>
                            <small>{formatTimestamp(item.updated, Math.max(now, item.updated))}</small>
                          </span>
                          <span>{scope}</span>
                          <span className={styles.facts}>
                            <Icon name={icon[item.kind]} size={14} />
                            {facts}
                          </span>
                        </span>
                        <Icon name="chevron-right" size={14} />
                      </button>
                    );
                  })}
                </section>
              );
            })}
            {!visible.length && (
              <EmptyState title={host || filter !== "all" ? t("No matching tasks") : t("No notifications yet")} />
            )}
          </div>
          <footer className={styles.status} aria-live={error || snoozed || syncing ? "polite" : "off"}>
            <Icon name={error ? "warning" : "history"} size={14} />
            {error
              ? t("Some requests couldn't be checked. Reopen the project to retry.")
              : snoozed
                ? t`Banners snoozed until ${formatClock(new Date(preferences.snoozedUntil))}`
                : syncing
                  ? t("Syncing agent tasks…")
                  : last
                    ? t`Last synced ${formatTimestamp(last, Math.max(now, last))}`
                    : t("Open a project to follow its agent tasks.")}
          </footer>
        </>
      )}
    </section>
  );
}

function NotificationSettings({
  workspaces,
  labels,
  host,
  snoozed,
}: {
  workspaces: readonly Workspace[];
  labels: Labels;
  host?: PhoneHost;
  snoozed: boolean;
}) {
  const t = useTx();
  const { items, mutedTasks, sources, preferences: prefs } = usePhoneInbox();
  const [selected, setSelected] = useState<string>();
  const hosts = host ? [[host.id, host.name] as const] : [...labels];
  const scopes = [
    ...hosts.map(([id, name]) => ({ id, name, scope: id, icon: "remote", rule: prefs.hosts[id] })),
    ...workspaces.map((w) => ({
      id: w.key,
      name: place(w, labels),
      scope: w,
      icon: "folder",
      rule: sources[w.key]?.rule,
    })),
  ];
  const rules: Record<BannerRule, string> = {
    default: t("Default"),
    input: t("Input only"),
    failed: t("Failures only"),
    all: t("All banners"),
    muted: t("Muted"),
  };
  const available: MenuItem[] = scopes
    .filter((s) => s.id !== host?.id && !s.rule)
    .map(({ id, name, icon }) => ({
      id,
      icon,
      label: name,
      verbatim: true,
      run: () => setSelected(id),
    }));
  const tasks = new Map(items.map((item) => [muteKey(item.workspaceKey, item.task), item]));
  const unmuted: MenuItem[] = [];
  for (const [id, item] of tasks) {
    const project = workspaces.find((w) => w.key === item.workspaceKey);
    if (!project || mutedTasks.includes(id)) continue;
    unmuted.push({
      id,
      icon: agentIcon(item.provider),
      label: [taskTitle(item), place(project, labels)].join(" · "),
      verbatim: true,
      run: () => toggleTaskMute(item.workspaceKey, item.task),
    });
  }
  if (unmuted.length) available.push({ kind: "header", label: "Mute task banners" }, ...unmuted);
  return (
    <div className={styles.settings}>
      {!host && (
        <>
          <section>
            <h3>
              <T>In-App Banners</T>
            </h3>
            <Checkbox
              label="Questions and approvals"
              checked={prefs.input}
              onChange={(input) => setBannerPreferences({ input })}
            />
            <Checkbox
              label="Failures, once per incident"
              checked={prefs.failed}
              onChange={(failed) => setBannerPreferences({ failed })}
            />
            <Checkbox
              label="Completed tasks"
              checked={prefs.finished}
              onChange={(finished) => setBannerPreferences({ finished })}
            />
            <p>
              <T>Running tasks update in place. The badge only counts unresolved questions and approvals.</T>
            </p>
          </section>
          <section>
            <h3>
              <T>Quiet Hours</T>
            </h3>
            <Checkbox
              label="Silence banners during quiet hours"
              checked={prefs.quiet}
              onChange={(quiet) => setBannerPreferences({ quiet })}
            />
            <div className={styles.times}>
              <Input
                type="time"
                aria-label="Start of quiet hours"
                value={prefs.from}
                disabled={!prefs.quiet}
                onChange={(event) => event.target.value && setBannerPreferences({ from: event.target.value })}
              />
              <T>to</T>
              <Input
                type="time"
                aria-label="End of quiet hours"
                value={prefs.to}
                disabled={!prefs.quiet}
                onChange={(event) => event.target.value && setBannerPreferences({ to: event.target.value })}
              />
            </div>
            {prefs.quiet && prefs.from === prefs.to && (
              <p>
                <T>All day</T>
              </p>
            )}
            <Button variant="ghost" icon="clock" className={styles.link} onClick={toggleSnooze}>
              {snoozed ? t("Resume Banners") : t("Snooze for 1 Hour")}
            </Button>
          </section>
        </>
      )}
      <section>
        <div className={styles.line}>
          <h3>{host ? t("In-App Banners") : t("Banner exceptions")}</h3>
          {!!available.length && <WorkspaceActions title={t("Add exception")} icon="plus" items={available} />}
        </div>
        {scopes
          .filter((s) => s.id === host?.id || s.rule || selected === s.id)
          .map(({ id, name, icon, rule, scope }) => (
            <label key={id} className={styles.rule}>
              <Icon name={icon} />
              <span>{name}</span>
              <WorkspaceActions
                title={t`Banners for ${name}`}
                value={rules[rule ?? "default"]}
                items={(Object.keys(rules) as BannerRule[]).map((option) => ({
                  id: option,
                  label: rules[option],
                  checked: (rule ?? "default") === option,
                  run: () => {
                    setSelected(id);
                    setBannerRule(scope, option);
                  },
                }))}
              />
            </label>
          ))}
        {mutedTasks.map((id) => {
          const [workspaceKey, task] = JSON.parse(id) as [string, string];
          const project = workspaces.find((w) => w.key === workspaceKey);
          if (!project) return null;
          const item = tasks.get(id);
          const title = item ? taskTitle(item) : `${t("Task")} · ${task.slice(0, 8)}`;
          return (
            <div key={id} className={styles.rule}>
              <Icon name={agentIcon(item?.provider)} />
              <span>
                {title}
                <small>{place(project, labels)}</small>
              </span>
              <Button
                variant="ghost"
                aria-label={t`Unmute ${[title, place(project, labels)].join(" · ")}`}
                onClick={() => toggleTaskMute(workspaceKey, task)}
              >
                Unmute
              </Button>
            </div>
          );
        })}
        <p>
          <T>Muted requests stay in the Inbox.</T>
        </p>
      </section>
    </div>
  );
}
