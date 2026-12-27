/**
 * The install / permission dialog: every
 * capability with its risk; optional ones can be refused; high-risk ones are
 * called out as running code on this machine. A plugin that needs others
 * installs with them from one dialog.
 */
import { useRef, useState } from "react";
import { create } from "zustand";
import type { CapabilityInfo, Consent, InstallPreview, InstallProblem, PluginRequirement } from "@/bindings";
import { tx, txPart, useI18n, useTx, VerbatimTextContext } from "@/platform/i18n";
import { Badge, Checkbox, Dialog, T } from "@/ui";
import { localizePluginText } from "./pluginMarkdown";
import {
  errorText,
  setConsentPrompt,
  setInstallSetPrompt,
  type ConsentRequest,
  type InstallSetAnswer,
  type InstallSetPrompt,
  type InstallSetRequest,
} from "./store";
import styles from "./PluginsPage.module.css";

interface PendingConsent {
  kind: "consent";
  id: number;
  req: ConsentRequest;
  resolve: (c: Consent | null) => void;
}

interface PendingSet {
  kind: "set";
  id: number;
  req: InstallSetRequest;
  resolve: (answer: InstallSetAnswer | null) => void;
}

interface PendingProblem {
  kind: "problem";
  id: number;
  name: string;
  problem: InstallProblem;
  resolve: () => void;
}

type Pending = PendingConsent | PendingSet | PendingProblem;

let nextPendingId = 1;

const usePending = create<{ queue: Pending[] }>(() => ({ queue: [] }));

const RISK_LABEL: Record<CapabilityInfo["risk"], { label: string; tone: "neutral" | "warning" | "danger" }> = {
  low: { label: "Low", tone: "neutral" },
  medium: { label: "Medium", tone: "warning" },
  high: { label: "High", tone: "danger" },
};

export function RiskBadge({ risk }: { risk: CapabilityInfo["risk"] }) {
  const { tone, label } = RISK_LABEL[risk];
  return <Badge tone={tone}>{tx(label)}</Badge>;
}

const RISK_ORDER = { high: 0, medium: 1, low: 2 } as const;

export function sortByRisk(caps: readonly CapabilityInfo[]): CapabilityInfo[] {
  return [...caps].sort((a, b) => RISK_ORDER[a.risk] - RISK_ORDER[b.risk] || a.id.localeCompare(b.id));
}

/**
 * The plugin's own words on why it asks (`[capabilities.reasons]`), below the host's description
 * and marked as the plugin's: it explains, it never replaces what the permission allows.
 */
export function CapabilityReason({ cap }: { cap: CapabilityInfo }) {
  const locale = useI18n((s) => s.locale);
  const reason = localizePluginText(cap.reason, cap.reasonLocales, locale);
  if (!reason) return null;
  return (
    <p className={styles.capabilityReason}>
      <span className={styles.capabilityReasonLabel}>
        <T>The plugin says:</T>
      </span>{" "}
      <VerbatimTextContext.Provider value={true}>{reason}</VerbatimTextContext.Provider>
    </p>
  );
}

/** What the plugin exposing the API says it is, in its own words. */
export function CapabilityApiText({ cap }: { cap: CapabilityInfo }) {
  const tx = useTx();
  if (!cap.api) return null;
  const plugin = cap.api.plugin;
  return (
    <p className={styles.capabilityReason}>
      <span className={styles.capabilityReasonLabel}>{tx`${plugin} describes it as:`}</span>{" "}
      <VerbatimTextContext.Provider value={true}>{cap.api.description}</VerbatimTextContext.Provider>
    </p>
  );
}

const JVM_OPTIONS = "; JVM options: ";

/** Parameterised permission text, translated independently of the granted host/path. */
export function capabilityDescription(cap: CapabilityInfo): string {
  // The host appends the agent's contributed JVM flags (`…; JVM options: -XX:…`).
  const flagsAt = cap.id === "java.agent" ? cap.description.indexOf(JVM_OPTIONS) : -1;
  if (flagsAt >= 0) {
    const description = txPart(cap.description.slice(0, flagsAt));
    const flags = cap.description.slice(flagsAt + JVM_OPTIONS.length);
    return tx`${description}; JVM options: ${flags}`;
  }
  if (cap.id.startsWith("plugin:") && cap.api) {
    const plugin = cap.api.plugin;
    return tx`Call an API of the ${plugin} plugin, which answers with its own permissions`;
  }
  if (cap.id === "database.sources")
    return tx("Manage its own database sources and store their passwords in trusted projects");
  if (cap.id === "ide.commands") {
    return tx(
      "Run any IDE action or other plugins' commands as if you chose them, including running programs, committing and pushing",
    );
  }
  if (cap.id === "net:ask") {
    return tx(
      "Ask to connect to a host that is not on the list the first time it tries; you allow or refuse each host, and can revoke the allowed ones",
    );
  }
  if (cap.id.startsWith("net.http:setting:")) {
    const key = cap.id.slice("net.http:setting:".length);
    return tx`Connect to the host set in the \`${key}\` setting over unencrypted HTTP (from the machine the project is on)`;
  }
  if (cap.id.startsWith("net:setting:")) {
    const key = cap.id.slice("net:setting:".length);
    return tx`Connect to the host set in the \`${key}\` setting (from the machine the project is on)`;
  }
  if (cap.id.startsWith("net:")) {
    const host = cap.id.slice(4);
    return tx`Connect to ${host} (from the machine the project is on)`;
  }
  if (cap.id.startsWith("net.http:")) {
    const host = cap.id.slice(9);
    return tx`Connect to ${host} over unencrypted HTTP (from the machine the project is on)`;
  }
  if (cap.id.startsWith("ipc:")) {
    const path = cap.id.slice(4);
    return tx`Connect to local socket ${path} — equivalent to running arbitrary code on the project machine`;
  }
  if (cap.id.startsWith("process:")) {
    const bin = cap.id.slice(8);
    return tx`Run ${bin} — equivalent to running arbitrary code on this machine`;
  }
  if (cap.id.startsWith("fs.read:setting:")) {
    const key = cap.id.slice("fs.read:setting:".length);
    return tx`Read files under the folder set in the \`${key}\` setting, outside the project`;
  }
  if (cap.id.startsWith("fs.read:")) {
    const path = cap.id.slice(8);
    return tx`Read files under ${path}, outside the project`;
  }
  if (cap.id.startsWith("fs.write:")) {
    const path = cap.id.slice(9);
    return tx`Change files under ${path}, outside the project`;
  }
  if (cap.id.startsWith("lsp:")) {
    const server = cap.id.slice(4);
    return tx`Send requests to the ${server} language server, which reads and changes the project's files`;
  }
  if (cap.id.startsWith("url.handle:")) {
    const host = cap.id.slice("url.handle:".length);
    return tx`Open ${host} links you click inside the IDE instead of the browser`;
  }
  return tx(cap.description);
}

const enqueue = (pending: Pending) => usePending.setState((s) => ({ queue: [...s.queue, pending] }));

function ask(req: ConsentRequest): Promise<Consent | null> {
  return new Promise((resolve) => enqueue({ kind: "consent", id: nextPendingId++, req, resolve }));
}

const installSetPrompt: InstallSetPrompt = {
  ask: (req) => new Promise((resolve) => enqueue({ kind: "set", id: nextPendingId++, req, resolve })),
  explain: (name, problem) =>
    new Promise((resolve) => enqueue({ kind: "problem", id: nextPendingId++, name, problem, resolve })),
};

type Accepted = ReadonlySet<string>;

/** Optional capabilities ticked at first: those granted already, and low-risk ones of a new plugin. */
function initiallyAccepted(caps: readonly CapabilityInfo[], freshInstall: boolean): Accepted {
  return new Set(caps.filter((c) => c.optional && (c.granted || (freshInstall && c.risk === "low"))).map((c) => c.id));
}

function asksHighRisk(caps: readonly CapabilityInfo[], accepted: Accepted): boolean {
  return caps.some((c) => c.risk === "high" && (!c.optional || accepted.has(c.id)));
}

/** The capabilities of one plugin; the optional ones can be refused. */
function CapabilityList({
  caps,
  accepted,
  onChange,
  label,
}: {
  caps: readonly CapabilityInfo[];
  accepted: Accepted;
  onChange: (accepted: Accepted) => void;
  label: string;
}) {
  const tx = useTx();
  const optional = caps.filter((c) => c.optional);
  const count = optional.filter((c) => accepted.has(c.id)).length;
  const toggle = (ids: string[], on: boolean) => {
    const next = new Set(accepted);
    for (const id of ids)
      if (on) next.add(id);
      else next.delete(id);
    onChange(next);
  };
  return (
    <div className={styles.consentList}>
      {optional.length > 1 && (
        <div className={styles.consentSelectAll}>
          <Checkbox
            checked={count === optional.length}
            indeterminate={count > 0 && count < optional.length}
            onChange={() =>
              toggle(
                optional.map((c) => c.id),
                count < optional.length,
              )
            }
            label="Allow all optional permissions"
          />
          <span className={styles.consentCount}>
            {count}/{optional.length}
          </span>
        </div>
      )}
      <ul className={styles.items} aria-label={label}>
        {caps.map((c) => (
          <li key={c.id} className={styles.capabilityItem}>
            <div className={styles.capabilityHeader}>
              {c.optional ? (
                <Checkbox
                  checked={accepted.has(c.id)}
                  onChange={(on) => toggle([c.id], on)}
                  aria-label={tx`Allow ${c.id}`}
                />
              ) : (
                <span className={styles.consentRequired} title={tx("Required")}>
                  •
                </span>
              )}
              <span className={styles.mono}>{c.id}</span>
              <RiskBadge risk={c.risk} />
            </div>
            <p className={styles.capabilityDescription}>{capabilityDescription(c)}</p>
            <CapabilityApiText cap={c} />
            <CapabilityReason cap={c} />
          </li>
        ))}
      </ul>
    </div>
  );
}

/** What to know about where a package comes from. */
function PackageWarnings({ unsigned, signerChanged }: { unsigned: boolean; signerChanged?: boolean }) {
  return (
    <>
      {unsigned && (
        <p className={styles.consentWarning} role="note">
          <T>This package is not signed. Only continue if you trust where it came from.</T>
        </p>
      )}
      {signerChanged && (
        <p className={styles.consentWarning} role="alert">
          <T>
            This version is signed with a different key than the installed one, and the publisher's earlier key doesn't
            vouch for it. Only continue if you know the publisher changed keys.
          </T>
        </p>
      )}
    </>
  );
}

function HighRiskWarning() {
  return (
    <p className={styles.consentWarning} role="alert">
      <T>High-risk permissions are equivalent to running arbitrary code on this machine.</T>
    </p>
  );
}

function ConsentDialog({ pending, onDone }: { pending: PendingConsent; onDone: () => void }) {
  const tx = useTx();
  const { req } = pending;
  const caps = sortByRisk(req.capabilities);
  const [accepted, setAccepted] = useState(() => initiallyAccepted(caps, req.kind === "install" && !req.replaces));
  const high = asksHighRisk(caps, accepted);
  const finish = (consent: Consent | null) => {
    pending.resolve(consent);
    onDone();
  };
  const title = req.kind === "install" ? tx`Install ${req.name} ${req.version}?` : tx`Allow ${req.name} to run?`;
  return (
    <Dialog
      open
      title={title}
      icon={high ? "warning" : "question"}
      width={520}
      onClose={() => finish(null)}
      buttons={[
        { label: tx("Cancel"), role: "cancel", onClick: () => finish(null) },
        {
          label: req.kind === "install" ? tx("Install") : tx("Allow"),
          role: "default",
          onClick: () => finish({ optional: [...accepted], signerChange: !!req.signerChanged }),
        },
      ]}
    >
      <div className={styles.consent}>
        <PackageWarnings unsigned={req.unsigned} signerChanged={req.signerChanged} />
        {caps.length === 0 ? (
          <p>
            <T>This plugin needs no special permissions.</T>
          </p>
        ) : (
          <CapabilityList caps={caps} accepted={accepted} onChange={setAccepted} label={tx("Requested permissions")} />
        )}
        {high && <HighRiskWarning />}
        {req.warnings.map((w) => (
          <p key={w} className={styles.muted}>
            {w}
          </p>
        ))}
      </div>
    </Dialog>
  );
}

/** What the page lists of one plugin of a set: of a dependency being updated, only what it gains. */
function shownCapabilities(preview: InstallPreview, root: boolean): CapabilityInfo[] {
  const gained = new Set(preview.gained);
  return sortByRisk(
    root || !preview.replaces ? preview.capabilities : preview.capabilities.filter((c) => gained.has(c.id)),
  );
}

/** Installs a plugin with the plugins it needs: each with its own permissions. */
function InstallSetDialog({ pending, onDone }: { pending: PendingSet; onDone: () => void }) {
  const tx = useTx();
  const { req } = pending;
  const [staged, setStaged] = useState(req.staged);
  const [chosen, setChosen] = useState<Accepted>(new Set());
  const [answers, setAnswers] = useState<Readonly<Record<string, Accepted>>>({});
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const request = useRef(0);

  const root = staged.previews.find((p) => p.id === req.pluginId)!;
  // The chosen plugin first, then what it needs, nearest first.
  const previews = [root, ...staged.previews.filter((p) => p !== root).reverse()];
  const acceptedOf = (p: InstallPreview) => answers[p.id] ?? initiallyAccepted(p.capabilities, !p.replaces);
  const high = previews.some((p) => asksHighRisk(shownCapabilities(p, p === root), acceptedOf(p)));

  const choose = async (id: string, on: boolean) => {
    const next = new Set(chosen);
    if (on) next.add(id);
    else next.delete(id);
    setChosen(next);
    setLoading(true);
    setError(null);
    const current = ++request.current;
    try {
      const result = await req.stage([...next]);
      if (current !== request.current) return;
      if (result.set.problem) setError(installProblemText(result.set.problem));
      else setStaged(result);
    } catch (e) {
      if (current === request.current) setError(errorText(e));
    } finally {
      if (current === request.current) setLoading(false);
    }
  };
  const finish = (answer: InstallSetAnswer | null) => {
    request.current++;
    pending.resolve(answer);
    onDone();
  };
  const install = () =>
    finish({
      staged,
      consents: Object.fromEntries(
        staged.previews.map((p) => [p.id, { optional: [...acceptedOf(p)], signerChange: p.signerChanged }]),
      ),
    });

  // What a ticked plugin adds goes below the checkboxes, which stay where they are.
  const initial = new Set(req.staged.previews.map((p) => p.id));
  const section = (p: InstallPreview) => {
    const caps = shownCapabilities(p, p === root);
    const name = p.name;
    return (
      <section key={p.id} className={styles.setPlugin} aria-label={p.name}>
        {previews.length > 1 && (
          <h3 className={styles.setPluginTitle}>
            <VerbatimTextContext.Provider value={true}>
              <span className={styles.setPluginName}>{p.name}</span>
              <span className={styles.muted}>{p.replaces ? `${p.replaces} → ${p.version}` : p.version}</span>
            </VerbatimTextContext.Provider>
            {p !== root && <Badge tone="neutral">{chosen.has(p.id) ? tx("Optional") : tx("Required")}</Badge>}
          </h3>
        )}
        <PackageWarnings unsigned={p.unsigned} signerChanged={p.signerChanged} />
        {caps.length > 0 ? (
          <CapabilityList
            caps={caps}
            accepted={acceptedOf(p)}
            onChange={(next) => setAnswers((all) => ({ ...all, [p.id]: next }))}
            label={tx`Permissions of ${name}`}
          />
        ) : (
          <p className={styles.setNone}>
            {p.replaces ? tx("No new permissions.") : tx("This plugin needs no special permissions.")}
          </p>
        )}
        {p.warnings.map((w) => (
          <p key={w} className={styles.muted}>
            {w}
          </p>
        ))}
      </section>
    );
  };

  return (
    <Dialog
      open
      title={tx`Install ${root.name} ${root.version}?`}
      icon={high ? "warning" : "question"}
      width={520}
      onClose={() => finish(null)}
      buttons={[
        { label: tx("Cancel"), role: "cancel", onClick: () => finish(null) },
        { label: tx("Install"), role: "default", disabled: loading || error !== null, onClick: install },
      ]}
    >
      <div className={styles.consent}>
        {previews.length > 1 && (
          <p className={styles.setIntro}>
            <T>These plugins are installed together. Each one asks for its own permissions.</T>
          </p>
        )}
        {previews.filter((p) => initial.has(p.id)).map(section)}
        {req.staged.set.optional.length > 0 && (
          <fieldset className={styles.setOptional}>
            <legend>
              <T>Optional plugins it can use</T>
            </legend>
            {req.staged.set.optional.map((p) => (
              <Checkbox
                key={p.id}
                checked={chosen.has(p.id)}
                onChange={(on) => void choose(p.id, on)}
                label={
                  <VerbatimTextContext.Provider value={true}>{`${p.name} ${p.version}`}</VerbatimTextContext.Provider>
                }
              />
            ))}
          </fieldset>
        )}
        {previews.filter((p) => !initial.has(p.id)).map(section)}
        <p className={styles.setStatus} role="status">
          {loading && <T>Downloading…</T>}
        </p>
        {error && (
          <p className={styles.consentWarning} role="alert">
            {error}
          </p>
        )}
        {high && <HighRiskWarning />}
      </div>
    </Dialog>
  );
}

/** Why a plugin can't be installed with what it needs, naming the plugins involved. */
export function installProblemText(problem: InstallProblem): string {
  switch (problem.kind) {
    case "missing": {
      const { by, requirement } = problem.need;
      return tx`${by} requires ${requirement}, which is not in the marketplace.`;
    }
    case "version": {
      const { by, requirement } = problem.need;
      const found = problem.found;
      return problem.installed
        ? tx`${by} requires ${requirement}, but version ${found} is installed and no newer version fits.`
        : tx`${by} requires ${requirement}, but the marketplace has version ${found}.`;
    }
    case "engine": {
      const { by, requirement } = problem.need;
      const version = problem.version;
      return tx`${by} requires ${requirement}. Version ${version} needs a newer OpenIDEA.`;
    }
    case "conflict": {
      const [first, second] = problem.needs as [PluginRequirement, PluginRequirement];
      const [a, wantsA, b, wantsB] = [first.by, first.requirement, second.by, second.requirement];
      return tx`No version suits both plugins: ${a} requires ${wantsA}, and ${b} requires ${wantsB}.`;
    }
    case "cycle": {
      const ring = problem.ring.join(" → ");
      return tx`These plugins require each other, so none of them can start: ${ring}.`;
    }
    case "tooMany":
      return tx("It requires too many other plugins.");
  }
}

function ProblemDialog({ pending, onDone }: { pending: PendingProblem; onDone: () => void }) {
  const tx = useTx();
  const { name, problem } = pending;
  const close = () => {
    pending.resolve();
    onDone();
  };
  return (
    <Dialog
      open
      title={tx`Cannot install ${name}`}
      icon="error"
      width={440}
      onClose={close}
      buttons={[{ label: tx("Close"), role: "default", onClick: close }]}
    >
      <p>{installProblemText(problem)}</p>
      <p>
        <T>Nothing was installed.</T>
      </p>
    </Dialog>
  );
}

/** Overlay rendering the queued consent dialogs one at a time. */
export function ConsentDialogHost() {
  const first = usePending((s) => s.queue[0]);
  if (!first) return null;
  const onDone = () => usePending.setState((s) => ({ queue: s.queue.slice(1) }));
  if (first.kind === "set") return <InstallSetDialog key={first.id} pending={first} onDone={onDone} />;
  if (first.kind === "problem") return <ProblemDialog key={first.id} pending={first} onDone={onDone} />;
  return <ConsentDialog key={first.id} pending={first} onDone={onDone} />;
}

/** Routes the store's consent requests to the dialog. */
export function provideConsentDialog(): () => void {
  setConsentPrompt(ask);
  setInstallSetPrompt(installSetPrompt);
  return () => {
    setConsentPrompt(null);
    setInstallSetPrompt(null);
    for (const p of usePending.getState().queue) p.resolve(null);
    usePending.setState({ queue: [] });
  };
}
