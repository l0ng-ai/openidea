import { useEffect, useId, useState } from "react";
import { requestTransportSwitch } from "@/features/remote-dev/connectWindow";
import { tx, useTx } from "@/platform/i18n";
import { call, commands, type IrohHostInfo, type ServerServiceStatus } from "@/platform/ipc";
import { localGlobalSettings, useRemote } from "@/platform/remote";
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
  const [status, setStatus] = useState<ServerServiceStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!eligible) return;
    let live = true;
    void call(commands.remoteServiceStatus())
      .then((res) => {
        if (live) {
          setStatus(res);
          setError(null);
        }
      })
      .catch((e: unknown) => {
        if (live) setError(e instanceof Error ? e.message : String(e));
      });
    return () => {
      live = false;
    };
  }, [eligible, host]);

  const activeStatus = eligible ? status : null;
  const activeError = eligible ? error : null;

  const toggle = async () => {
    if (!eligible || !activeStatus) return;
    setBusy(true);
    setError(null);
    try {
      const next = activeStatus.installed
        ? await call(commands.remoteServiceUninstall())
        : await call(commands.remoteServiceInstall());
      setStatus(next);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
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
            ? tr("Installed (stopped)")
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

function TransportSwitch() {
  const tr = useTx();
  const session = useRemote((s) => s.session);
  const disconnected = useRemote((s) => s.lost !== null);
  const reconnecting = useRemote((s) => s.reconnecting);
  const isSsh = Boolean(session && !disconnected && session.target.kind === "ssh");
  const isIroh = Boolean(session && !disconnected && session.target.kind === "iroh");
  const eligible = isSsh || isIroh;
  const sshConfigId = session?.target.kind === "ssh" ? session.target.config : null;
  const irohHostId = session?.target.kind === "iroh" ? session.target.host : null;

  const [hosts, setHosts] = useState<IrohHostInfo[]>([]);
  const [sshConfigs, setSshConfigs] = useState<SshConfigValid[]>([]);
  const [pickedSsh, setPickedSsh] = useState("");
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
  const defaultSsh =
    (currentIroh?.sshConfig && sshConfigs.some((c) => c.id === currentIroh.sshConfig) ? currentIroh.sshConfig : null) ??
    sshConfigs[0]?.id ??
    "";
  const selectedSsh = sshConfigs.some((c) => c.id === pickedSsh) ? pickedSsh : defaultSsh;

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

  const switchToP2p = async () => {
    if (!linkedIroh) return;
    setBusy(true);
    setError(null);
    try {
      await requestTransportSwitch({ kind: "iroh", host: linkedIroh.id });
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const switchToSsh = async () => {
    if (!selectedSsh) return;
    setBusy(true);
    setError(null);
    try {
      if (irohHostId) {
        await call(commands.irohLinkSsh(irohHostId, selectedSsh)).catch(() => {});
      }
      await requestTransportSwitch({ kind: "ssh", config: selectedSsh });
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const forgetP2p = async () => {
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

  if (!eligible) {
    const hint = !session
      ? tr("Open Settings in an SSH or P2P remote window to pair for P2P or switch transports live.")
      : disconnected
        ? tr("Reconnect to the remote host to pair or switch transports.")
        : tr("SSH and P2P transport switching applies only to SSH and P2P remote hosts.");
    return (
      <Row label="P2P (iroh) and transport" hint={hint} disabled>
        <span>{tr("Unavailable")}</span>
      </Row>
    );
  }

  const disabled = busy || reconnecting;
  if (isSsh) {
    const hint = error
      ? error
      : linkedIroh
        ? tr`Paired as ${linkedIroh.name}. Switching to P2P reuses the same running host daemon and keeps terminals, LSPs, and agent sessions alive.`
        : tr("Pairs this SSH host for encrypted P2P (iroh) access in one click without copying a pairing code.");
    return (
      <Row label="P2P (iroh) and transport" hint={hint}>
        {linkedIroh ? (
          <>
            <span>{tr`Paired (${linkedIroh.name})`}</span>
            <Button disabled={disabled} onClick={() => void switchToP2p()}>
              {tr("Switch to P2P")}
            </Button>
            <Button disabled={disabled} onClick={() => void forgetP2p()}>
              {tr("Forget")}
            </Button>
          </>
        ) : (
          <Button disabled={disabled} onClick={() => void pairCurrentSsh()}>
            {busy ? tr("Pairing…") : tr("Pair This Host for P2P")}
          </Button>
        )}
      </Row>
    );
  }

  const sshOptions = sshConfigs.map((c) => ({
    value: c.id,
    verbatim: true,
    verbatimDetail: true,
    label: c.name.trim() || sshLabel(c),
    detail: sshLabel(c),
  }));
  const hint = error
    ? error
    : sshConfigs.length === 0
      ? tr("Add an SSH configuration in Tools › SSH Configurations to switch this P2P window back to SSH.")
      : tr(
          "Switch this window back to SSH on the same running host daemon (for example on LAN or when SFTP file transfers are needed).",
        );

  return (
    <Row label="P2P (iroh) and transport" hint={hint}>
      {sshConfigs.length > 0 ? (
        <>
          <Select
            aria-label={tr("SSH configuration for transport switch")}
            value={selectedSsh || null}
            options={sshOptions}
            disabled={disabled}
            onChange={setPickedSsh}
          />
          <Button disabled={disabled || !selectedSsh} onClick={() => void switchToSsh()}>
            {tr("Switch to SSH")}
          </Button>
        </>
      ) : (
        <span>{tr("Connected via P2P (iroh)")}</span>
      )}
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
    "switch transport",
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
          label: "P2P (iroh) and transport",
          keywords: ["P2P", "iroh", "Switch to P2P", "Switch to SSH", "Pair This Host for P2P"],
          component: TransportSwitch,
        },
      ],
    },
  ],
};
