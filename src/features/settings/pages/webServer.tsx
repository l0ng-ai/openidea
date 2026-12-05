/**
 * Web Server: sign-in credentials and bind options for `openidea-server --web`.
 * Global only; the server reads them from the global settings.toml on startup.
 */
import { useId, useState } from "react";
import { useTx } from "@/platform/i18n";
import { Input } from "@/ui";
import { Row } from "../components/Form";
import { useSetting } from "../components/context";
import type { PageSpec } from "./spec";
import { TOOLS_GROUP } from "./tools";

function PasswordRow() {
  const id = useId();
  const tx = useTx();
  const [password, setPassword] = useSetting<string>("webServer.password", "global");
  const [draft, setDraft] = useState<string | null>(null);
  const [visible, setVisible] = useState(false);
  return (
    <Row label="Password" htmlFor={id} hint={tx("Sign-in password for the web IDE. Default: user")}>
      <Input
        id={id}
        type={visible ? "text" : "password"}
        autoComplete="new-password"
        value={draft ?? password}
        onChange={(e) => setDraft(e.target.value)}
        onBlur={() => {
          if (draft !== null) setPassword(draft);
          setDraft(null);
        }}
      />
      <button
        type="button"
        onClick={() => setVisible((v) => !v)}
        aria-label={visible ? "Hide password" : "Show password"}
      >
        {visible ? tx("Hide") : tx("Show")}
      </button>
    </Row>
  );
}

function PortRow() {
  const id = useId();
  const tx = useTx();
  const [port, setPort] = useSetting<number | null>("webServer.port", "global");
  const [draft, setDraft] = useState<string | null>(null);
  const invalid = draft !== null && parsePort(draft) === null;
  return (
    <Row
      label="Port"
      htmlFor={id}
      hint={invalid ? tx("Enter a port between 1 and 65535.") : tx("Used when --port and OPENIDEA_PORT are absent.")}
    >
      <Input
        id={id}
        inputMode="numeric"
        placeholder="8080"
        invalid={invalid}
        value={draft ?? (port == null ? "" : String(port))}
        onChange={(e) => {
          setDraft(e.target.value);
          const next = parsePort(e.target.value);
          if (e.target.value.trim() === "" || next !== null) setPort(next);
        }}
        onBlur={() => setDraft(null)}
      />
    </Row>
  );
}

function parsePort(text: string): number | null {
  const trimmed = text.trim();
  if (!/^\d{1,5}$/.test(trimmed)) return null;
  const value = Number(trimmed);
  return value >= 1 && value <= 65535 ? value : null;
}

function HostRow() {
  const id = useId();
  const tx = useTx();
  const [host, setHost] = useSetting<string | null>("webServer.host", "global");
  const empty = host == null || host.trim() === "";
  return (
    <Row label="Host" htmlFor={id} hint={empty ? tx("Used when --host and OPENIDEA_HOST are absent.") : undefined}>
      <Input
        id={id}
        placeholder="127.0.0.1"
        value={host ?? ""}
        onChange={(e) => setHost(e.target.value.trim() === "" ? null : e.target.value)}
      />
    </Row>
  );
}

export const WEB_SERVER_PAGE: PageSpec = {
  id: "tools.webServer",
  title: "Web Server",
  group: TOOLS_GROUP,
  order: 606,
  keywords: ["web", "browser", "login", "credentials", "token", "headless", "openidea-server", "port", "host"],
  sections: [
    {
      title: "Sign-in",
      options: [
        {
          kind: "text",
          key: "webServer.username",
          label: "Username",
          hint: "Sign-in username for the web IDE. Default: user",
        },
        {
          kind: "custom",
          label: "Password",
          component: PasswordRow,
        },
        {
          kind: "text",
          key: "webServer.token",
          label: "Access token",
          hint: "Optional fixed token that also authenticates (?token= links and the Bearer header). Empty means the sign-in form is the only way in.",
        },
      ],
    },
    {
      title: "Listener",
      options: [
        { kind: "custom", label: "Port", component: PortRow },
        { kind: "custom", label: "Host", component: HostRow },
      ],
    },
  ],
};
