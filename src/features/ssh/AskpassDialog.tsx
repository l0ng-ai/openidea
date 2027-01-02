/** The oldest pending askpass prompt as a modal: password / text field, or Yes / No for a host key. */
import { useState } from "react";
import { useTx } from "@/platform/i18n";
import { Checkbox, Dialog, Input } from "@/ui";
import { answerAskpass, askpassAnswer, askpassTitle, isKeyPassphrase, useAskpass, type AskpassPrompt } from "./askpass";
import styles from "./Ssh.module.css";

export function AskpassHost() {
  const head = useAskpass((s) => s.queue[0]);
  return head ? <AskpassDialog key={head.id} prompt={head} /> : null;
}

function AskpassDialog({ prompt: p }: { prompt: AskpassPrompt }) {
  const tx = useTx();
  const [text, setText] = useState("");
  const [remember, setRemember] = useState(true);
  const done = (choice: Parameters<typeof askpassAnswer>[1]) =>
    answerAskpass(p, askpassAnswer(p.kind, choice), remember);
  const cancel = () => done(null);

  if (p.kind === "allow") {
    // Written by `Logins::answer`. The project's name stays as it is in every language.
    const [, project, server] =
      /^Allow the dev container of (.+) to use .* asks for (\S+) now\.$/s.exec(p.prompt) ?? [];
    return (
      <Dialog
        open
        icon="question"
        title={tx("Git Logins")}
        onClose={cancel}
        width={480}
        buttons={[
          { label: "Allow", onClick: () => answerAskpass(p, "yes", false) },
          { label: "Don't Allow", onClick: () => answerAskpass(p, "no", false) },
        ]}
      >
        {/* Not a button: an Enter meant for the terminal must not answer. */}
        <div className={styles.prompt} tabIndex={-1} data-autofocus>
          {tx`Allow the dev container of ${project} to use your Git logins? It asks for ${server} now.`}
        </div>
        <p className={styles.note}>
          {tx(
            "While the window is open, programs in the container can get your login for any Git server. You can change this later in Settings › Version Control › Git.",
          )}
        </p>
      </Dialog>
    );
  }

  if (p.kind === "confirm")
    return (
      <Dialog
        open
        icon="warning"
        title={tx("SSH")}
        onClose={cancel}
        width={480}
        buttons={[
          { label: "Yes", role: "default", onClick: () => done({ confirm: true }) },
          { label: "No", onClick: () => done({ confirm: false }) },
          { label: "Cancel", role: "cancel" },
        ]}
      >
        <div className={styles.prompt}>{p.prompt}</div>
      </Dialog>
    );

  return (
    <Dialog
      open
      title={tx(askpassTitle(p))}
      onClose={cancel}
      width={440}
      buttons={[
        { label: "OK", role: "default", onClick: () => done({ text }) },
        { label: "Cancel", role: "cancel" },
      ]}
    >
      <form
        className={styles.form}
        onSubmit={(e) => {
          e.preventDefault();
          done({ text });
        }}
      >
        <label className={styles.prompt} htmlFor="askpass-input">
          {p.prompt}
        </label>
        <Input
          id="askpass-input"
          data-autofocus
          type={p.kind === "secret" ? "password" : "text"}
          value={text}
          onChange={(e) => setText(e.target.value)}
        />
        {p.remember && (
          <Checkbox
            checked={remember}
            onChange={setRemember}
            label={tx(isKeyPassphrase(p.prompt) ? "Save passphrase" : "Remember for this host")}
          />
        )}
      </form>
    </Dialog>
  );
}
