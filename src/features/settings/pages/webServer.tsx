/**
 * Web Server: sign-in credentials for `openidea-server --web`. Written to the
 * global settings.toml the server reads on startup.
 */
import { useSetting } from "../components/context";
import { Input } from "@/ui";
import { Row } from "../components/Form";
import { useId, useState } from "react";
import { useTx } from "@/platform/i18n";
import type { PageSpec } from "./spec";
import { TOOLS_GROUP } from "./tools";

function PasswordRow() {
  const id = useId();
  const tx = useTx();
  const [password, setPassword] = useSetting<string>("webServer.password");
  const [visible, setVisible] = useState(false);
  const [draft, setDraft] = useState<string | null>(null);
  return (
    <Row label="Password" htmlFor={id} hint={tx("Sign-in password for the web IDE. Default: user")}>
      <Input
        id={id}
        type={visible ? "text" : "password"}
        autoComplete="new-password"
        value={draft ?? password}
        onChange={(e) => {
          setDraft(e.target.value);
          setPassword(e.target.value);
        }}
        onBlur={() => setDraft(null)}
      />
      <button
        type="button"
        onClick={() => setVisible((v) => !v)}
        aria-label={visible ? "Hide password" : "Show password"}
      >
        {visible ? "Hide" : "Show"}
      </button>
    </Row>
  );
}

export const WEB_SERVER_PAGE: PageSpec = {
  id: "tools.webServer",
  title: "Web Server",
  group: TOOLS_GROUP,
  order: 606,
  keywords: ["web", "browser", "login", "credentials", "token", "headless", "openidea-server"],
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
  ],
};
