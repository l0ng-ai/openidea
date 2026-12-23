/**
 * Settings › Account: signing in to the optional OpenIDEA account in the web browser, the
 * computers it is signed in on, and its data. Everything here applies at once.
 */
import { useCallback, useEffect, useId, useRef, useState, type ReactNode } from "react";
import type { AccountProfile, RequestId, AccountSession } from "@/bindings";
import { formatPrettyDay } from "@/platform/dateFormat";
import { save } from "@/platform/dialog";
import { tx } from "@/platform/i18n";
import { call, commands, isCancelled, nextRequestId, onIdeEvent } from "@/platform/ipc";
import { Button, Spinner, T } from "@/ui";
import { confirm } from "@/workbench/messages";
import styles from "./AccountPage.module.css";

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

type State =
  | { kind: "loading" }
  | { kind: "failed"; error: string }
  | { kind: "signedOut" }
  | { kind: "signedIn"; profile: AccountProfile };

export function AccountPage() {
  const [state, setState] = useState<State>({ kind: "loading" });
  const [error, setError] = useState<string | null>(null);
  const latest = useRef(0);

  const load = useCallback(async () => {
    const mine = ++latest.current;
    let next: State;
    try {
      const profile = await call(commands.accountProfile());
      next = profile ? { kind: "signedIn", profile } : { kind: "signedOut" };
    } catch (e) {
      next = { kind: "failed", error: message(e) };
    }
    if (mine === latest.current) setState(next);
  }, []);

  useEffect(() => {
    void load();
    return onIdeEvent("accountChanged", () => void load());
  }, [load]);

  const run = async (work: () => Promise<unknown>) => {
    setError(null);
    try {
      await work();
    } catch (e) {
      if (!isCancelled(e)) setError(message(e));
    }
  };
  const signOut = () => run(() => call(commands.accountSignOut()));

  return (
    <div className={styles.page}>
      {state.kind === "loading" && <Spinner size={16} label={tx("Loading…")} />}
      {state.kind === "failed" && (
        <Section title="Account">
          <p className={styles.error} role="alert">
            {state.error}
          </p>
          <div className={styles.actions}>
            <Button
              onClick={() => {
                setState({ kind: "loading" });
                void load();
              }}
            >
              Try Again
            </Button>
            <Button onClick={() => void signOut()}>Sign Out</Button>
          </div>
        </Section>
      )}
      {state.kind === "signedOut" && <SignIn run={run} />}
      {state.kind === "signedIn" && (
        <>
          <Section title="Account">
            <div className={styles.profile}>
              <Picture profile={state.profile} />
              <div className={styles.names}>
                <span className={styles.name}>{state.profile.displayName}</span>
                {state.profile.identities.map((i) => (
                  <span key={i.provider} className={styles.hint}>
                    {tx`GitHub: ${i.login}`}
                  </span>
                ))}
              </div>
              <Button onClick={() => void signOut()}>Sign Out</Button>
            </div>
            {state.profile.banned && (
              <p className={styles.error}>
                <T>This account can't write reviews or replies.</T>
              </p>
            )}
          </Section>
          <Computers key={state.profile.id} run={run} />
          <Data run={run} />
        </>
      )}
      {error && (
        <p className={styles.error} role="alert">
          {error}
        </p>
      )}
    </div>
  );
}

type Run = (work: () => Promise<unknown>) => Promise<void>;

function Section({ title, children }: { title: string; children: ReactNode }) {
  const id = useId();
  return (
    <section className={styles.section} aria-labelledby={id}>
      <h2 id={id} className={styles.heading}>
        <T>{title}</T>
      </h2>
      {children}
    </section>
  );
}

function Picture({ profile }: { profile: AccountProfile }) {
  const [failed, setFailed] = useState(false);
  return (
    <span className={styles.picture} aria-hidden>
      {profile.avatarUrl && !failed ? (
        <img src={profile.avatarUrl} alt="" draggable={false} onError={() => setFailed(true)} />
      ) : (
        (profile.displayName.trim()[0] ?? "?").toUpperCase()
      )}
    </span>
  );
}

function SignIn({ run }: { run: Run }) {
  const [request, setRequest] = useState<RequestId | null>(null);
  const waiting = useRef<RequestId | null>(null);
  const cancel = () => {
    if (waiting.current !== null) void commands.cancelRequest(waiting.current);
  };
  // Leaving the page gives the sign-in up: nothing would show how it ended.
  useEffect(() => cancel, []);

  const signIn = () =>
    run(async () => {
      const id = nextRequestId();
      waiting.current = id;
      setRequest(id);
      try {
        await call(commands.accountSignIn(id));
      } finally {
        waiting.current = null;
        setRequest(null);
      }
    });

  return (
    <Section title="Account">
      <p className={styles.text}>
        <T>Sign in to rate and review plugins. Everything else in OpenIDEA works without an account.</T>
      </p>
      <div className={styles.actions}>
        {request === null ? (
          <Button variant="primary" onClick={() => void signIn()}>
            Sign In with GitHub…
          </Button>
        ) : (
          <>
            <Spinner size={14} label={tx("Finish signing in in your web browser.")} />
            <span aria-hidden>
              <T>Finish signing in in your web browser.</T>
            </span>
            <Button autoFocus onClick={cancel}>
              Cancel
            </Button>
          </>
        )}
      </div>
      <p className={styles.hint}>
        <T>
          OpenIDEA receives your public GitHub name and picture, and stores this computer's name with the sign-in. It
          gets no access to your repositories.
        </T>
      </p>
    </Section>
  );
}

function Computers({ run }: { run: Run }) {
  const [sessions, setSessions] = useState<AccountSession[] | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const load = useCallback(
    () =>
      call(commands.accountSessions()).then(
        (list) => {
          setSessions(list);
          setFailed(null);
        },
        (e: unknown) => setFailed(message(e)),
      ),
    [],
  );
  useEffect(() => void load(), [load]);

  return (
    <Section title="Signed-in computers">
      {failed && <p className={styles.error}>{failed}</p>}
      {!sessions && !failed && <Spinner size={14} />}
      {sessions && (
        <ul className={styles.sessions}>
          {sessions.map((s) => (
            <li key={s.id} className={styles.session}>
              <div className={styles.names}>
                <span className={styles.name}>{s.deviceName}</span>
                <span className={styles.hint}>
                  {s.current ? tx("This computer") : tx`Last used: ${formatPrettyDay(s.lastUsedMs)}`}
                </span>
              </div>
              {!s.current && (
                <Button
                  size="small"
                  aria-label={tx`Sign out ${s.deviceName}`}
                  onClick={() =>
                    void run(async () => {
                      await call(commands.accountSessionRevoke(s.id));
                      await load();
                    })
                  }
                >
                  Sign Out
                </Button>
              )}
            </li>
          ))}
        </ul>
      )}
    </Section>
  );
}

function Data({ run }: { run: Run }) {
  const exportData = () =>
    run(async () => {
      const path = await save({
        title: tx("Export Account Data"),
        defaultPath: "openidea-account.json",
        filters: [{ name: "JSON", extensions: ["json"] }],
      });
      if (path) await call(commands.accountExport(path));
    });
  const remove = () =>
    run(async () => {
      const ok = await confirm({
        title: "Delete Account",
        message: tx("Your account, reviews and replies are deleted for good. This cannot be undone."),
        ok: "Delete Account",
        icon: "warning",
        focusCancel: true,
      });
      if (ok) await call(commands.accountDelete());
    });
  return (
    <Section title="Your data">
      <div className={styles.actions}>
        <Button onClick={() => void exportData()}>Export Account Data…</Button>
        <Button onClick={() => void remove()}>Delete Account…</Button>
      </div>
    </Section>
  );
}
