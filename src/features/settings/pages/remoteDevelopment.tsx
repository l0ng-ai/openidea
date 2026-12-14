import { useEffect, useId, useState } from "react";
import { tx, useTx } from "@/platform/i18n";
import { call, commands, type IrohHostInfo, type ServerServiceStatus } from "@/platform/ipc";
import { localGlobalSettings, targetName, useRemote } from "@/platform/remote";
import { DEFAULT_REMOTE_IDLE_MINUTES, MAX_REMOTE_IDLE_MINUTES, formatIdleDuration } from "@/platform/remoteIdle";
import { sshLabel, type SshConfigValid, validateRemote } from "@/platform/remoteSettings";
import { Button, Input, Select } from "@/ui";
import { Row } from "../components/Form";
import { useSetting } from "../components/context";
import type { PageSpec } from "./spec";
import { TOOLS_GROUP } from "./tools";
import styles from "./Pages.module.css";

const PRESETS = [30, 60, DEFAULT_REMOTE_IDLE_MINUTES, 480, 1440];
const SCALES = { minutes: 1, hours: 60, days: 1440 };
type Unit = keyof typeof SCALES;

function CustomDuration({ minutes, setMinutes }: { minutes: number; setMinutes: (n: number) => void }) {
  const id = useId();
  const [unit, setUnit] = useState<Unit>(() =>
    minutes % 1440 === 0 ? "days" : minutes % 60 === 0 ? "hours" : "minutes",
  );
  const [draft, setDraft] = useState<string | null>(null);
  const scale = SCALES[unit];
  // Changing the unit only changes the display; it must never round or stage a new timeout.
  const display = (n: number) => String(Number((n / scale).toFixed(6)));
  const parse = (text: string) => {
    const decimal = text.trim().replace(",", ".");
    if (!/^(?:\d+(?:\.\d*)?|\.\d+)$/.test(decimal)) return null;
    const value = Number(decimal) * scale;
    const rounded = Math.round(value);
    if (rounded < 1 || rounded > MAX_REMOTE_IDLE_MINUTES) return null;
    if (Number(decimal) === Number(display(minutes))) return minutes;
    return Math.abs(value - rounded) <= Number.EPSILON * Math.max(1, value) ? rounded : null;
  };
  const invalid = draft !== null && parse(draft) === null;
  return (
    <Row
      label="Custom duration"
      htmlFor={id}
      hint={invalid ? tx("Enter a duration equivalent to 1–65,535 whole minutes.") : undefined}
    >
      <Input
        id={id}
        className={styles.durationAmount}
        inputMode="decimal"
        invalid={invalid}
        value={draft ?? display(minutes)}
        onChange={(e) => {
          setDraft(e.target.value);
          const next = parse(e.target.value);
          if (next !== null) setMinutes(next);
        }}
        onBlur={() => setDraft(null)}
      />
      <Select<Unit>
        aria-label="Duration unit"
        value={unit}
        options={[
          { value: "minutes", label: "Minutes" },
          { value: "hours", label: "Hours" },
          { value: "days", label: "Days" },
        ]}
        onChange={(next) => {
          setUnit(next);
          setDraft(null);
        }}
      />
    </Row>
  );
}

function IdleTimeout() {
  const tr = useTx();
  const session = useRemote((s) => s.session);
  const disconnected = useRemote((s) => s.lost !== null);
  const [minutes, setMinutes] = useSetting<number>("remoteDevelopment.idleTimeoutMinutes");
  const [customAt, setCustomAt] = useState<number | null>(null);
  const id = useId();
  const host = session?.host;
  const seconds = session?.idlePolicy?.overrideSeconds;
  if (session && !disconnected && seconds != null) {
    return (
      <Row label="Stop backend when idle" hint={tr`Set by OPENIDEA_SERVER_IDLE_TIMEOUT_SECONDS on ${host}.`}>
        {formatIdleDuration(seconds)}
      </Row>
    );
  }
  const disabled = !session?.idlePolicy || disconnected;
  const value =
    minutes === 0 ? "never" : customAt === minutes || !PRESETS.includes(minutes) ? "custom" : String(minutes);
  const hint = !session
    ? tr("Open Settings in a remote project window to change its backend timeout.")
    : disconnected
      ? tr("Reconnect to the remote host to change its backend timeout.")
      : !session.idlePolicy
        ? tr("This backend does not support a configurable idle timeout.")
        : minutes === 0
          ? tr`Idle shutdown is off on ${host}. You can still stop the backend manually.`
          : tr`The timer starts when the last window disconnects from ${host} and no terminals, runs, debug sessions, or agent tasks are active.`;
  const custom = (next: number) => {
    setCustomAt(next);
    setMinutes(next);
  };
  return (
    <>
      <Row label="Stop backend when idle" htmlFor={id} hint={hint} disabled={disabled}>
        <Select
          id={id}
          aria-label="Stop backend when idle"
          disabled={disabled}
          value={value}
          options={[
            ...PRESETS.map((n) => {
              const duration = formatIdleDuration(n * 60);
              return {
                value: String(n),
                label: n === DEFAULT_REMOTE_IDLE_MINUTES ? tr`After ${duration} (default)` : tr`After ${duration}`,
              };
            }),
            { value: "custom", label: "Custom…" },
            { value: "never", label: "Never" },
          ]}
          onChange={(next) => {
            if (next === "custom") custom(minutes || DEFAULT_REMOTE_IDLE_MINUTES);
            else {
              setCustomAt(null);
              setMinutes(next === "never" ? 0 : Number(next));
            }
          }}
        />
      </Row>
      {!disabled && value === "custom" && <CustomDuration minutes={minutes} setMinutes={custom} />}
    </>
  );
}

function BootService() {
  const tr = useTx();
  const session = useRemote((s) => s.session);
  const disconnected = useRemote((s) => s.lost !== null);
  const eligible =
    Boolean(session && !disconnected) && (session?.target.kind === "ssh" || session?.target.kind === "iroh");
  const host = session?.host;
  const targetKey = eligible && session ? `${session.target.kind}:${targetName(session.target)}:${session.host}` : null;
  const [statusEntry, setStatusEntry] = useState<{ key: string; value: ServerServiceStatus } | null>(null);
  const [errorEntry, setErrorEntry] = useState<{ key: string; value: string } | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!targetKey) return;
    let live = true;
    void call(commands.remoteServiceStatus())
      .then((res) => {
        if (live) {
          setStatusEntry({ key: targetKey, value: res });
          setErrorEntry(null);
        }
      })
      .catch((e: unknown) => {
        if (live) setErrorEntry({ key: targetKey, value: e instanceof Error ? e.message : String(e) });
      });
    return () => {
      live = false;
    };
  }, [targetKey]);

  const activeStatus = targetKey && statusEntry?.key === targetKey ? statusEntry.value : null;
  const activeError = targetKey && errorEntry?.key === targetKey ? errorEntry.value : null;

  const toggle = async () => {
    if (!targetKey || !activeStatus) return;
    setBusy(true);
    setErrorEntry(null);
    try {
      const next = activeStatus.installed
        ? await call(commands.remoteServiceUninstall())
        : await call(commands.remoteServiceInstall());
      setStatusEntry({ key: targetKey, value: next });
    } catch (e) {
      setErrorEntry({ key: targetKey, value: e instanceof Error ? e.message : String(e) });
    } finally {
      setBusy(false);
    }
  };

  const statusText = !eligible
    ? tr("Unavailable")
    : !activeStatus
      ? tr("Checking…")
      : !activeStatus.supported
        ? tr("Manual startup required")
        : activeStatus.installed && activeStatus.running
          ? tr("Installed (running)")
          : activeStatus.installed
            ? tr("Installed (starts on boot)")
            : tr("Not installed");

  const hint = !session
    ? tr("Open Settings in an SSH or P2P remote window to opt into idle standby on host boot.")
    : disconnected
      ? tr("Reconnect to the remote host to configure its boot service.")
      : !eligible
        ? tr("The boot service applies only to SSH and P2P remote hosts.")
        : activeError
          ? activeError
          : activeStatus?.hint
            ? activeStatus.hint
            : activeStatus?.unitPath
              ? tr`Runs openidea-server --serve in idle standby with zero projects loaded (${activeStatus.unitPath}).`
              : tr`Opt-in: registers a per-user login/boot service on ${host} so P2P connections survive reboots with zero projects loaded until you connect.`;

  return (
    <Row label="Start backend on host boot" hint={hint} disabled={!eligible}>
      <span>{statusText}</span>
      {eligible && activeStatus?.supported && (
        <Button disabled={busy} onClick={() => void toggle()}>
          {activeStatus.installed ? tr("Uninstall Boot Service") : tr("Install Boot Service")}
        </Button>
      )}
    </Row>
  );
}

function P2pPairing() {
  const tr = useTx();
  const session = useRemote((s) => s.session);
  const disconnected = useRemote((s) => s.lost !== null);
  const isSsh = Boolean(session && !disconnected && session.target.kind === "ssh");
  const isIroh = Boolean(session && !disconnected && session.target.kind === "iroh");
  const eligible = isSsh || isIroh;
  const sshConfigId = session?.target.kind === "ssh" ? session.target.config : null;
  const irohHostId = session?.target.kind === "iroh" ? session.target.host : null;

  const [hosts, setHosts] = useState<IrohHostInfo[]>([]);
  const [sshConfigs, setSshConfigs] = useState<SshConfigValid[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!eligible) return;
    let live = true;
    void commands
      .irohHosts()
      .then((found) => {
        if (live) setHosts(found);
      })
      .catch(() => {});
    void localGlobalSettings()
      .then((s) => {
        if (live) setSshConfigs(validateRemote(s).ssh.configs);
      })
      .catch(() => {});
    return () => {
      live = false;
    };
  }, [eligible, sshConfigId, irohHostId]);

  const linkedIroh = isSsh && sshConfigId ? (hosts.find((h) => h.sshConfig === sshConfigId) ?? null) : null;
  const currentIroh = isIroh && irohHostId ? (hosts.find((h) => h.id === irohHostId) ?? null) : null;

  const pairCurrentSsh = async () => {
    setBusy(true);
    setError(null);
    try {
      await call(commands.irohPairCurrentSsh());
      setHosts(await commands.irohHosts());
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const unpair = async () => {
    if (!linkedIroh) return;
    setBusy(true);
    setError(null);
    try {
      await call(commands.irohForgetHost(linkedIroh.id));
      setHosts(await commands.irohHosts());
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const saveSshFallback = async (next: string) => {
    if (!irohHostId) return;
    setBusy(true);
    setError(null);
    try {
      await call(commands.irohLinkSsh(irohHostId, next || null));
      setHosts(await commands.irohHosts());
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  if (!eligible) {
    const hint = !session
      ? tr("Open Settings in an SSH or P2P remote window to configure P2P (iroh) pairing.")
      : disconnected
        ? tr("Reconnect to the remote host to configure P2P (iroh) pairing.")
        : tr("P2P (iroh) pairing applies only to SSH and P2P remote hosts.");
    return (
      <Row label="P2P (iroh) pairing" hint={hint} disabled>
        <span>{tr("Unavailable")}</span>
      </Row>
    );
  }

  if (isSsh) {
    const hint = error
      ? error
      : linkedIroh
        ? tr`Paired as ${linkedIroh.name}. Use the status bar remote indicator to switch between SSH and P2P live.`
        : tr(
            "Pair this SSH host for encrypted P2P (iroh) access in one click. Paired desktops get IDE access and TCP port forwarding to any address reachable from the remote host (like SSH).",
          );
    return (
      <Row label="P2P (iroh) pairing" hint={hint}>
        <span>{linkedIroh ? tr`Paired (${linkedIroh.name})` : tr("Not paired")}</span>
        {linkedIroh ? (
          <Button disabled={busy} onClick={() => void unpair()}>
            {tr("Unpair")}
          </Button>
        ) : (
          <Button disabled={busy} onClick={() => void pairCurrentSsh()}>
            {busy ? tr("Pairing…") : tr("Pair This Host")}
          </Button>
        )}
      </Row>
    );
  }

  const linkedSshValue =
    currentIroh?.sshConfig && sshConfigs.some((c) => c.id === currentIroh.sshConfig) ? currentIroh.sshConfig : "";
  const sshOptions = [
    { value: "", label: "None" },
    ...sshConfigs.map((c) => ({
      value: c.id,
      verbatim: true,
      verbatimDetail: true,
      label: c.name.trim() || sshLabel(c),
      detail: sshLabel(c),
    })),
  ];
  const hint = error
    ? error
    : tr("Linked SSH configuration used when switching back to SSH from the status bar remote indicator.");

  return (
    <Row label="Linked SSH host" hint={hint}>
      <Select
        aria-label={tr("Linked SSH host")}
        value={linkedSshValue}
        options={sshOptions}
        disabled={busy}
        onChange={(next) => void saveSshFallback(next)}
      />
    </Row>
  );
}

export const REMOTE_DEVELOPMENT_PAGE: PageSpec = {
  id: "tools.remoteDevelopment",
  title: "Remote Development",
  group: TOOLS_GROUP,
  order: 604,
  keywords: [
    "SSH",
    "WSL",
    "dev container",
    "P2P",
    "iroh",
    "boot service",
    "pairing",
    "disconnect",
    "shutdown",
    "idle timeout",
  ],
  sections: [
    {
      title: "Remote backend",
      options: [
        {
          kind: "custom",
          label: "Stop backend when idle",
          keywords: ["Idle timeout", "Custom duration", "Never"],
          component: IdleTimeout,
        },
        {
          kind: "select",
          key: "general.closeRemoteWindow",
          label: "When closing a remote window",
          options: [
            { value: "ask", label: "Ask" },
            { value: "keep", label: "Keep backend running" },
            { value: "stop", label: "Stop backend" },
          ],
        },
        {
          kind: "custom",
          label: "Start backend on host boot",
          keywords: ["Boot service", "P2P", "iroh", "systemd", "launchd", "standby"],
          component: BootService,
        },
        {
          kind: "custom",
          label: "P2P (iroh) pairing",
          keywords: ["P2P", "iroh", "Pair This Host", "Linked SSH host", "Unpair"],
          component: P2pPairing,
        },
      ],
    },
  ],
};
