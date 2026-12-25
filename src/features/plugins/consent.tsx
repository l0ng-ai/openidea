/**
 * The install / permission dialog: every
 * capability with its risk; optional ones can be refused; high-risk ones are
 * called out as running code on this machine.
 */
import { useState } from "react";
import { create } from "zustand";
import type { CapabilityInfo, Consent } from "@/bindings";
import { tx, txPart, useI18n, useTx, VerbatimTextContext } from "@/platform/i18n";
import { Badge, Checkbox, Dialog, T } from "@/ui";
import { localizePluginText } from "./pluginMarkdown";
import { setConsentPrompt, type ConsentRequest } from "./store";
import styles from "./PluginsPage.module.css";

interface Pending {
  id: number;
  req: ConsentRequest;
  resolve: (c: Consent | null) => void;
}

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

function ask(req: ConsentRequest): Promise<Consent | null> {
  const id = nextPendingId++;
  return new Promise((resolve) => usePending.setState((s) => ({ queue: [...s.queue, { id, req, resolve }] })));
}

function ConsentDialog({ pending, onDone }: { pending: Pending; onDone: () => void }) {
  const tx = useTx();
  const { req } = pending;
  const caps = sortByRisk(req.capabilities);
  const optional = caps.filter((c) => c.optional);
  const freshInstall = req.kind === "install" && !req.replaces;
  const [accepted, setAccepted] = useState<Set<string>>(
    () => new Set(optional.filter((c) => c.granted || (freshInstall && c.risk === "low")).map((c) => c.id)),
  );
  const allOptionalAccepted = optional.length > 0 && accepted.size === optional.length;
  const someOptionalAccepted = accepted.size > 0 && !allOptionalAccepted;
  const high = caps.some((c) => c.risk === "high" && (!c.optional || accepted.has(c.id)));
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
        {req.unsigned && (
          <p className={styles.consentWarning} role="note">
            <T>This package is not signed. Only continue if you trust where it came from.</T>
          </p>
        )}
        {req.signerChanged && (
          <p className={styles.consentWarning} role="alert">
            <T>
              This version is signed with a different key than the installed one, and the publisher's earlier key
              doesn't vouch for it. Only continue if you know the publisher changed keys.
            </T>
          </p>
        )}
        {caps.length === 0 ? (
          <p>
            <T>This plugin needs no special permissions.</T>
          </p>
        ) : (
          <div className={styles.consentList}>
            {optional.length > 1 && (
              <div className={styles.consentSelectAll}>
                <Checkbox
                  checked={allOptionalAccepted}
                  indeterminate={someOptionalAccepted}
                  onChange={() => setAccepted(allOptionalAccepted ? new Set() : new Set(optional.map((c) => c.id)))}
                  label="Allow all optional permissions"
                />
                <span className={styles.consentCount}>
                  {accepted.size}/{optional.length}
                </span>
              </div>
            )}
            <ul className={styles.items} aria-label={tx("Requested permissions")}>
              {caps.map((c) => (
                <li key={c.id} className={styles.capabilityItem}>
                  <div className={styles.capabilityHeader}>
                    {c.optional ? (
                      <Checkbox
                        checked={accepted.has(c.id)}
                        onChange={(on) =>
                          setAccepted((s) => {
                            const next = new Set(s);
                            if (on) next.add(c.id);
                            else next.delete(c.id);
                            return next;
                          })
                        }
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
                  <CapabilityReason cap={c} />
                </li>
              ))}
            </ul>
          </div>
        )}
        {high && (
          <p className={styles.consentWarning} role="alert">
            <T>High-risk permissions are equivalent to running arbitrary code on this machine.</T>
          </p>
        )}
        {req.warnings.map((w) => (
          <p key={w} className={styles.muted}>
            {w}
          </p>
        ))}
      </div>
    </Dialog>
  );
}

/** Overlay rendering the queued consent dialogs one at a time. */
export function ConsentDialogHost() {
  const first = usePending((s) => s.queue[0]);
  if (!first) return null;
  return (
    <ConsentDialog
      key={first.id}
      pending={first}
      onDone={() => usePending.setState((s) => ({ queue: s.queue.slice(1) }))}
    />
  );
}

/** Routes the store's consent requests to the dialog. */
export function provideConsentDialog(): () => void {
  setConsentPrompt(ask);
  return () => {
    setConsentPrompt(null);
    for (const p of usePending.getState().queue) p.resolve(null);
    usePending.setState({ queue: [] });
  };
}
