/** Sign-in to a remote MCP server in the web browser: Settings › Agents › MCP › External Servers. */
import clsx from "clsx";
import { useCallback, useEffect, useRef, useState } from "react";
import type { McpProbeResult, McpServer, McpSignIn } from "@/bindings";
import type { TakeAddress } from "@/platform/browserSignIn";
import { formatMessage, useTx } from "@/platform/i18n";
import { openExternalUrl } from "@/platform/openUrl";
import { Button, Icon, Input, Spinner, T } from "@/ui";
import { masterStyles } from "./AgentMasterDetail";
import { useAgentErrorText } from "./agentErrorText";
import type { McpBackend } from "./mcpModel";
import styles from "./McpServers.module.css";

/** A sign-in under way or one that failed. */
interface Attempt {
  /** The page in the browser, once it is known. */
  url?: string;
  /** Takes the address the browser ended up at, when it can't come back to this window. */
  take?: TakeAddress;
  abort?: AbortController;
  error?: string;
}

/** A remote server the user gave no `Authorization` header of their own. */
export function takesSignIn(server: McpServer): boolean {
  return (
    server.transport !== "stdio" &&
    !server.pluginId &&
    !server.unapproved &&
    !server.headers.some((header) => header.name.toLowerCase() === "authorization")
  );
}

export function useMcpSignIns(
  backend: McpBackend,
  servers: readonly McpServer[],
  /** A connection test can find that a sign-in is over. */
  probes: Record<string, McpProbeResult>,
  { onSignedIn, onSignedOut }: Record<"onSignedIn" | "onSignedOut", (server: McpServer) => void>,
) {
  /** `null` until the host answered; one of an older version never does. */
  const [signIns, setSignIns] = useState<readonly McpSignIn[] | null>(null);
  const [attempts, setAttempts] = useState<Record<string, Attempt | undefined>>({});
  const running = useRef<Record<string, AbortController | undefined>>({});

  useEffect(() => {
    let alive = true;
    backend.signIns?.().then(
      (list) => alive && setSignIns(list),
      () => alive && setSignIns(null),
    );
    return () => {
      alive = false;
    };
  }, [backend, servers, probes]);

  const signIn = useCallback(
    async (server: McpServer) => {
      if (!backend.signIn) return;
      running.current[server.id]?.abort();
      const abort = new AbortController();
      running.current[server.id] = abort;
      const show = (attempt: Attempt | undefined) => {
        if (running.current[server.id] === abort) setAttempts((all) => ({ ...all, [server.id]: attempt }));
      };
      show({ abort });
      try {
        setSignIns(await backend.signIn(server.id, (url, take) => show({ url, take, abort }), abort.signal));
        show(undefined);
        onSignedIn(server);
      } catch (e: unknown) {
        show(abort.signal.aborted ? undefined : { error: e instanceof Error ? e.message : String(e) });
      }
    },
    [backend, onSignedIn],
  );

  const signOut = useCallback(
    async (server: McpServer) => {
      if (!backend.signOut) return;
      try {
        setSignIns(await backend.signOut(server.id));
        onSignedOut(server);
      } catch (e: unknown) {
        const error = e instanceof Error ? e.message : String(e);
        setAttempts((all) => ({ ...all, [server.id]: { error } }));
      }
    },
    [backend, onSignedOut],
  );

  return { signIns, attempts, signIn, signOut };
}

export function McpSignInSection({
  server,
  signIns,
  attempt,
  probe,
  canSignIn,
  onSignIn,
  onSignOut,
}: {
  server: McpServer;
  signIns: readonly McpSignIn[];
  attempt?: Attempt;
  probe?: McpProbeResult;
  /** The phone app can't finish a sign-in. */
  canSignIn: boolean;
  onSignIn: () => void;
  onSignOut: () => void;
}) {
  const tx = useTx();
  const errorText = useAgentErrorText();
  const current = signIns.find((s) => s.id === server.id);
  const waiting = !!attempt?.abort;
  const refused = !!probe?.error?.startsWith("HTTP 401");
  const signedIn = !!current && !current.expired;
  const needed = current?.expired || refused;

  let status = tx("Not signed in");
  if (waiting) status = tx("Waiting for sign-in in the browser…");
  else if (signedIn) status = formatMessage(tx("Signed in at {host}"), { host: current.issuer });
  else if (current) status = tx("Sign-in expired");
  else if (refused) status = tx("Sign-in required");

  return (
    <div className={masterStyles.detailSection} data-testid="mcp-sign-in">
      <h4 className={masterStyles.detailSectionTitle}>
        <T>Sign-In</T>
      </h4>
      <div className={styles.signInRow}>
        <span className={styles.signInStatus} aria-live="polite">
          {waiting ? (
            <Spinner size={14} />
          ) : (
            <Icon
              name={signedIn ? "check" : needed ? "warning" : "info"}
              size={14}
              className={signedIn ? styles.signInOk : needed ? styles.signInNeeded : undefined}
            />
          )}
          <span>{status}</span>
        </span>
        {waiting ? (
          <>
            {attempt.url && (
              <Button size="small" onClick={() => void openExternalUrl(attempt.url!)}>
                <T>Open Page Again</T>
              </Button>
            )}
            <Button size="small" onClick={() => attempt.abort?.abort()}>
              <T>Cancel</T>
            </Button>
          </>
        ) : signedIn ? (
          <Button size="small" onClick={onSignOut}>
            <T>Sign Out</T>
          </Button>
        ) : (
          canSignIn && (
            <Button size="small" variant={needed ? "primary" : undefined} onClick={onSignIn}>
              <T>Sign In…</T>
            </Button>
          )
        )}
      </div>
      {attempt?.take && <AddressForm key={attempt.url} take={attempt.take} />}
      {!canSignIn && !signedIn && (
        <div className={clsx(masterStyles.callout, masterStyles.calloutInfo)}>
          <Icon name="info" size={14} />
          <span>
            <T>To sign in, open this project in the OpenIDEA desktop app.</T>
          </span>
        </div>
      )}
      {attempt?.error && (
        <div className={clsx(masterStyles.callout, masterStyles.calloutError)} role="alert">
          <Icon name="error" size={14} />
          <span>{errorText(attempt.error)}</span>
        </div>
      )}
    </div>
  );
}

/** Where the user brings the address the browser was sent to after the sign-in. */
function AddressForm({ take }: { take: TakeAddress }) {
  const tx = useTx();
  const [address, setAddress] = useState("");
  const [refused, setRefused] = useState(false);
  return (
    <form
      className={styles.signInAddress}
      onSubmit={(e) => {
        e.preventDefault();
        setRefused(!take(address));
      }}
    >
      <p>
        <T>
          After you confirm there, the browser shows that it can't open a page at 127.0.0.1. Copy the address of that
          page and paste it here.
        </T>
      </p>
      <div className={styles.signInRow}>
        <Input
          className={styles.signInAddressInput}
          mono
          aria-label={tx("Address of the page")}
          placeholder="http://127.0.0.1:…/callback?…"
          value={address}
          invalid={refused}
          onChange={(e) => {
            setAddress(e.target.value);
            setRefused(false);
          }}
        />
        <Button size="small" type="submit" variant="primary" disabled={!address.trim()}>
          <T>Finish Sign-In</T>
        </Button>
      </div>
      {refused && (
        <div className={clsx(masterStyles.callout, masterStyles.calloutError)} role="alert">
          <Icon name="error" size={14} />
          <span>
            <T>
              This is not the address this sign-in ended at. Copy the whole address, starting with http://127.0.0.1.
            </T>
          </span>
        </div>
      )}
    </form>
  );
}
