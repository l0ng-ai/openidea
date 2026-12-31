import { useEffect, useRef, useState, type RefObject } from "react";
import clsx from "clsx";
import type {
  AgentContextCategory,
  AgentContextUsage,
  AgentCost,
  AgentLimit,
  AgentTask,
  AgentTokens,
  AgentUsage,
} from "@/bindings";
import { hostSupports } from "@/platform/hostCommands";
import { call, commands } from "@/platform/ipc";
import { useTx } from "@/platform/i18n";
import { reducedMotion } from "@/platform/motion";
import { Button, Icon, Popup, T, tooltipAttrs } from "@/ui";
import {
  contextShareLabel,
  costLabel,
  groupContextCategories,
  limitParts,
  meterTone,
  turnTokensLabel,
  usageLabel,
} from "../composerModel";
import { isBusy } from "../model";
import { resendMessage, useAgents } from "../store";
import { limitKey } from "../storeState";
import styles from "../Session.module.css";

const RING_RADIUS = 5;
const RING_CIRCUMFERENCE = 2 * Math.PI * RING_RADIUS;

function severityClassName(percent: number): string | undefined {
  const severity = meterTone(percent);
  return severity === "danger" ? styles.meterDanger : severity === "warning" ? styles.meterWarning : undefined;
}

export function ContextMeter({
  task,
  usage,
  limits,
  reportKey,
  refreshLimits,
  cost,
  turnTokens,
  now,
  onOpenMemory,
  onOpenUsageFacet,
}: {
  task: AgentTask;
  usage: AgentUsage | null;
  limits: readonly AgentLimit[];
  reportKey?: string;
  refreshLimits?: boolean;
  cost: AgentCost | null;
  turnTokens: AgentTokens | null;
  now: number;
  onOpenMemory?: (button: RefObject<HTMLButtonElement | null>) => void;
  onOpenUsageFacet?: (facet: "mcp" | "skills" | "memory" | "plugins") => void;
}) {
  const tx = useTx();
  const label = usage ? usageLabel(usage) : null;
  const alertLimits = limits
    .filter((l) => l.resetsMs == null || l.resetsMs > now)
    .map((limit) => limitParts(limit, now))
    .filter((item) => meterTone(item.percent) !== undefined);
  const alertDetails = alertLimits.map((item) => item.detail).join(" · ");
  const baseHint = label ? `${tx("Context window")} · ${label.short}` : tx("Session Info");
  const hint = alertDetails ? `${baseHint} · ${alertDetails}` : baseHint;
  const anchor = useRef<HTMLButtonElement>(null);
  const [phase, setPhase] = useState<"closed" | "open" | "closing">("closed");
  const open = phase === "open";
  const close = () => setPhase(reducedMotion() ? "closed" : "closing");
  useEffect(() => {
    if (phase !== "closing") return;
    const timer = window.setTimeout(() => setPhase("closed"), 100);
    return () => window.clearTimeout(timer);
  }, [phase]);

  const contextSeverity = label ? meterTone(label.percent) : undefined;
  const contextSeverityClass = label ? severityClassName(label.percent) : undefined;
  const dashOffset = label ? RING_CIRCUMFERENCE * (1 - label.percent / 100) : RING_CIRCUMFERENCE;

  return (
    <>
      <button
        type="button"
        ref={anchor}
        className={styles.meterButton}
        data-tone={contextSeverity}
        aria-label={hint}
        aria-haspopup="dialog"
        aria-expanded={open}
        {...tooltipAttrs(open ? undefined : hint, undefined, true)}
        onClick={() => (open ? close() : setPhase("open"))}
      >
        {label ? (
          <span className={clsx(styles.meterContext, contextSeverityClass)} data-tone={contextSeverity}>
            <svg className={styles.usageRing} viewBox="0 0 14 14" aria-hidden>
              <circle className={styles.usageRingTrack} cx="7" cy="7" r={RING_RADIUS} />
              <circle
                className={styles.usageRingArc}
                cx="7"
                cy="7"
                r={RING_RADIUS}
                strokeDasharray={RING_CIRCUMFERENCE}
                strokeDashoffset={dashOffset}
                strokeOpacity={label.percent > 0 ? 1 : 0}
                transform="rotate(-90 7 7)"
                data-percent={label.percent}
              />
            </svg>
            <span className={styles.meterValue}>{label.percent}%</span>
          </span>
        ) : (
          <Icon name="info" size={13} />
        )}
      </button>
      <Popup
        open={phase !== "closed"}
        onClose={close}
        anchor={anchor}
        placement="top-end"
        trapFocus={open}
        role={open ? "dialog" : "presentation"}
        aria-label={tx("Session Info")}
        className={phase === "closing" ? styles.contextClosing : styles.contextPopover}
      >
        <SessionInfoDetails
          task={task}
          usage={usage}
          limits={limits}
          reportKey={reportKey}
          refreshLimits={refreshLimits}
          cost={cost}
          turnTokens={turnTokens}
          now={now}
          onClose={close}
          onOpenMemory={onOpenMemory && (() => onOpenMemory(anchor))}
          onOpenUsageFacet={onOpenUsageFacet}
          closing={!open}
        />
      </Popup>
    </>
  );
}

function SessionInfoDetails({
  task,
  usage,
  limits,
  reportKey,
  refreshLimits,
  cost,
  turnTokens,
  now,
  onClose,
  onOpenMemory,
  onOpenUsageFacet,
  closing,
}: {
  task: AgentTask;
  usage: AgentUsage | null;
  limits: readonly AgentLimit[];
  reportKey?: string;
  refreshLimits?: boolean;
  cost: AgentCost | null;
  turnTokens: AgentTokens | null;
  now: number;
  onClose: () => void;
  onOpenMemory?: () => void;
  onOpenUsageFacet?: (facet: "mcp" | "skills" | "memory" | "plugins") => void;
  closing: boolean;
}) {
  const info = useAgents((s) => (reportKey ? s.limitInfo.get(reportKey) : undefined));
  const requestKey = limitKey(task.provider, task.id, task.model);
  const [completed, setCompleted] = useState<string>();
  const canRead = refreshLimits && hostSupports("agent_refresh_usage_limits");
  const readingLimits = canRead && completed !== requestKey;
  useEffect(() => {
    if (!canRead) return;
    // Take one snapshot when opening or changing model. A report arriving later
    // must not cause another request, even if its reset time already passed.
    const state = useAgents.getState();
    const key = state.limits.has(requestKey) ? requestKey : task.provider;
    const updated = state.limitInfo.get(key)?.updated;
    const now = Date.now();
    const expired = state.limits.get(key)?.some((w) => w.resetsMs != null && w.resetsMs <= now);
    if (updated != null && !expired && now - updated < 300_000) return;
    let current = true;
    void call(commands.agentRefreshUsageLimits(task.id))
      .catch(() => {})
      .finally(() => {
        if (current) setCompleted(requestKey);
      });
    return () => {
      current = false;
    };
  }, [canRead, requestKey, task.id, task.provider]);

  const canReadAccount = task.status !== "archived" && hostSupports("agent_account");
  const [account, setAccount] = useState<string | null>(null);
  useEffect(() => {
    if (!canReadAccount) return;
    let current = true;
    call(commands.agentAccount(task.id)).then(
      (value) => {
        if (current) setAccount(value);
      },
      () => {},
    );
    return () => {
      current = false;
    };
  }, [canReadAccount, task.id]);

  const canQueryBreakdown = Boolean(usage && task.capabilities?.contextUsage && task.status !== "archived");
  const [report, setReport] = useState<AgentContextUsage | null>(null);
  const [error, setError] = useState("");
  const [sending, setSending] = useState(false);
  const tx = useTx();

  useEffect(() => {
    if (!canQueryBreakdown) return;
    let current = true;
    call(commands.agentContextUsage(task.id)).then(
      (value) => {
        if (current) setReport(value);
      },
      (e) => {
        if (current) setError(String(e));
      },
    );
    return () => {
      current = false;
    };
  }, [canQueryBreakdown, task.id]);

  const effectiveUsed = report?.totalTokens ?? usage?.used ?? 0;
  const effectiveMax = report?.maxTokens ?? usage?.size ?? 0;
  const summary = effectiveMax > 0 ? usageLabel({ used: effectiveUsed, size: effectiveMax, cost: null }) : null;
  const grouped = report ? groupContextCategories(report.categories) : null;
  const reservedTokens = report?.reservedTokens ?? (grouped?.bufferTokens || null);
  const usedBarPct = effectiveMax > 0 ? Math.max(0, Math.min(100, (effectiveUsed / effectiveMax) * 100)) : 0;
  const reservedBarPct =
    effectiveMax > 0 && reservedTokens != null && reservedTokens > 0
      ? Math.max(0, Math.min(100 - usedBarPct, (reservedTokens / effectiveMax) * 100))
      : 0;
  const limitItems = limits.map((limit) => ({
    window: limit.window,
    expired: limit.resetsMs != null && limit.resetsMs <= now,
    ...limitParts(limit, now),
  }));
  const canCompact = Boolean(usage && task.commands.some((c) => c.name === "compact"));
  const contextSeverity = summary ? meterTone(summary.percent) : undefined;
  const contextSeverityClass = summary ? severityClassName(summary.percent) : undefined;

  const compact = async () => {
    setSending(true);
    try {
      await resendMessage(task.id, "/compact");
      onClose();
    } catch (e) {
      setError(String(e));
      setSending(false);
    }
  };

  return (
    <div className={styles.contextDetails} inert={closing}>
      <div className={styles.sessionInfoHeader}>
        <strong>
          <T>Session Info</T>
        </strong>
        {(report?.model || task.model) && (
          <span className={styles.sessionInfoModel}>{report?.model || task.model}</span>
        )}
      </div>

      {cost && (
        <div
          className={styles.sessionInfoRow}
          {...tooltipAttrs(tx("What the session has cost so far, as the agent reports it"), undefined, true)}
        >
          <span>
            <T>Session Cost</T>
          </span>
          <strong className={styles.sessionInfoStrong}>{costLabel(cost)}</strong>
        </div>
      )}

      {usage && summary && (
        <div className={styles.sessionInfoSection}>
          <div className={styles.sessionInfoSectionTitle}>
            <T>Context Window</T>
          </div>
          <div className={clsx(styles.sessionInfoRow, contextSeverityClass)} data-tone={contextSeverity}>
            <span>{summary.detail}</span>
            <span className={styles.sessionInfoPercent}>{summary.percent}%</span>
          </div>
          <div className={styles.contextProgressTrack} aria-hidden>
            <span
              className={clsx(styles.contextProgressFill, contextSeverityClass)}
              style={{ width: `${usedBarPct}%` }}
            />
            {reservedBarPct > 0 && (
              <span className={styles.contextReservedFill} style={{ width: `${reservedBarPct}%` }} />
            )}
          </div>
          {reservedBarPct > 0 && reservedTokens != null && (
            <span
              className={styles.contextReservedLegend}
              {...tooltipAttrs(
                tx("{tokens} tokens").replace("{tokens}", reservedTokens.toLocaleString()),
                undefined,
                true,
              )}
            >
              <i className={styles.contextReservedSwatch} aria-hidden />
              <span>
                <T>Reserved for response</T>
              </span>
            </span>
          )}
          {canQueryBreakdown && error && (
            <p className={styles.sessionInfoError} role="alert">
              {!report && tx("Context details unavailable") + " · "}
              {error}
            </p>
          )}
          {canQueryBreakdown && !error && !report && (
            <span className={styles.sessionInfoMuted} role="status">
              <T>Loading context details…</T>
            </span>
          )}
          {grouped && grouped.system.length > 0 && (
            <BreakdownGroup
              title="System"
              items={grouped.system}
              maxTokens={effectiveMax}
              onSelectMcp={
                onOpenUsageFacet
                  ? () => {
                      onClose();
                      onOpenUsageFacet("mcp");
                    }
                  : undefined
              }
              onSelectSkills={
                onOpenUsageFacet
                  ? () => {
                      onClose();
                      onOpenUsageFacet("skills");
                    }
                  : undefined
              }
            />
          )}
          {grouped && grouped.userContext.length > 0 && (
            <BreakdownGroup
              title="User Context"
              items={grouped.userContext}
              maxTokens={effectiveMax}
              onSelectMemory={
                onOpenMemory
                  ? () => {
                      onClose();
                      onOpenMemory();
                    }
                  : undefined
              }
              onSelectMcp={
                onOpenUsageFacet
                  ? () => {
                      onClose();
                      onOpenUsageFacet("mcp");
                    }
                  : undefined
              }
              onSelectSkills={
                onOpenUsageFacet
                  ? () => {
                      onClose();
                      onOpenUsageFacet("skills");
                    }
                  : undefined
              }
            />
          )}
          {report?.isAutoCompactEnabled && report.autoCompactThreshold != null && (
            <span className={styles.sessionInfoMuted}>
              {tx("Auto-compact at {count} tokens").replace("{count}", report.autoCompactThreshold.toLocaleString())}
            </span>
          )}
          {report?.isAutoCompactEnabled === false && (
            <span className={styles.sessionInfoMuted}>
              <T>Auto-compact is off</T>
            </span>
          )}
        </div>
      )}

      {turnTokens && (
        <div className={styles.sessionInfoRow} {...tooltipAttrs(tx("Tokens of the last turn"), undefined, true)}>
          <span>
            <T>Last turn</T>
          </span>
          <span className={styles.sessionInfoValue}>{turnTokensLabel(turnTokens)}</span>
        </div>
      )}

      {account && (
        <div className={styles.sessionInfoRow}>
          <span>
            <T>Account</T>
          </span>
          <span className={styles.sessionInfoAccount} {...tooltipAttrs(account, undefined, true)}>
            {account}
          </span>
        </div>
      )}

      {(limitItems.length > 0 || refreshLimits) && (
        <div className={clsx(styles.sessionInfoSection, (usage || cost || turnTokens) && styles.sessionInfoDivided)}>
          <div
            className={styles.sessionInfoSectionTitle}
            {...tooltipAttrs(info ? tx`Last update: ${new Date(info.updated).toLocaleString()}` : undefined)}
          >
            <T>Usage limits</T>
            {info?.plan && <span className={styles.limitPlan}>{info.plan}</span>}
          </div>
          <div className={styles.limitsList}>
            {!limitItems.length && (
              <span className={styles.sessionInfoMuted}>{readingLimits ? tx("Loading…") : tx("Unavailable")}</span>
            )}
            {limitItems.map((item) => {
              if (item.expired)
                return (
                  <div key={item.window} className={styles.limitsRowHeader}>
                    <span className={styles.limitsRowName}>{item.name}</span>
                    <span className={styles.limitsReset}>
                      <T>Refresh required</T>
                    </span>
                  </div>
                );
              const severity = meterTone(item.percent);
              const severityClass = severityClassName(item.percent);
              return (
                <div key={item.window} className={clsx(styles.limitsRow, severityClass)} data-tone={severity}>
                  <div className={styles.limitsRowHeader}>
                    <span className={styles.limitsRowName}>{item.name}</span>
                    <span className={styles.limitsRowPercent}>{item.percent}%</span>
                  </div>
                  <div className={styles.limitsTrack} aria-hidden>
                    <span className={styles.limitsFill} style={{ width: `${item.percent}%` }} />
                  </div>
                  {item.resetIn && <span className={styles.limitsReset}>{tx`Resets in ${item.resetIn}`}</span>}
                </div>
              );
            })}
          </div>
        </div>
      )}

      {canCompact && (
        <Button
          size="small"
          className={styles.contextCompact}
          disabled={sending || isBusy(task.status)}
          onClick={() => void compact()}
        >
          <T>Compact Conversation</T>
        </Button>
      )}
    </div>
  );
}

function BreakdownGroup({
  title,
  items,
  maxTokens,
  onSelectMemory,
  onSelectMcp,
  onSelectSkills,
}: {
  title: "System" | "User Context";
  items: readonly AgentContextCategory[];
  maxTokens: number;
  onSelectMemory?: () => void;
  onSelectMcp?: () => void;
  onSelectSkills?: () => void;
}) {
  const tx = useTx();
  return (
    <div className={styles.contextBreakdownGroup}>
      <div className={styles.contextBreakdownTitle}>
        <T>{title}</T>
      </div>
      <ul className={styles.contextBreakdownList}>
        {items.map((c) => {
          const lower = c.name.toLowerCase();
          const action =
            c.name === "Memory files"
              ? onSelectMemory
              : lower.includes("mcp")
                ? onSelectMcp
                : lower.includes("skill")
                  ? onSelectSkills
                  : undefined;
          return (
            <li
              key={c.name}
              className={styles.contextBreakdownRow}
              {...tooltipAttrs(tx("{tokens} tokens").replace("{tokens}", c.tokens.toLocaleString()), undefined, true)}
            >
              {action ? (
                <button type="button" className={styles.contextBreakdownLink} onClick={action}>
                  {tx(c.name)}
                </button>
              ) : (
                <span>{tx(c.name)}</span>
              )}
              <span className={styles.contextBreakdownShare}>{contextShareLabel(c.tokens, maxTokens)}</span>
            </li>
          );
        })}
      </ul>
    </div>
  );
}
