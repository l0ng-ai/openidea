import { useEffect, useRef, useState } from "react";
import clsx from "clsx";
import { useTx } from "@/platform/i18n";
import { Input, Popup, SearchField, T } from "@/ui";
import { createChecker, type CheckResult } from "./checker";
import { closeCheckRegExp, useCheckRegExp, type Session } from "./session";
import { checkedSource } from "./literal";
import styles from "./CheckRegExpPopup.module.css";

export function CheckRegExpHost() {
  const session = useCheckRegExp((s) => s.session);
  return session && <CheckRegExpPopup key={session.id} session={session} />;
}

function CheckRegExpPopup({ session }: { session: Session }) {
  const { view, literal, anchor } = session;
  const source = useCheckRegExp((s) => s.source);
  const [sample, setSample] = useState("");
  const [checked, setChecked] = useState<{ result: CheckResult; sample: string } | null>(null);
  const checker = useRef<ReturnType<typeof createChecker> | null>(null);
  const tx = useTx();

  useEffect(() => () => checker.current?.dispose(), []);
  useEffect(() => {
    checker.current ??= createChecker();
    checker.current.check(checkedSource(source, literal.flags), literal.flags, sample, (result) =>
      setChecked({ result, sample }),
    );
  }, [source, literal.flags, sample]);

  return (
    <Popup
      open
      anchor={anchor ?? "center"}
      onClose={(reason) => {
        closeCheckRegExp();
        if (reason === "escape") view.focus();
      }}
      // The sample is often copied from another application.
      closeOnDeactivate={false}
      trapFocus
      aria-label={tx("Check RegExp")}
      className={styles.popup}
    >
      <span className={styles.label}>
        <T>RegExp:</T>
      </span>
      <div className={styles.expression}>
        <span aria-hidden>/</span>
        <Input
          mono
          aria-label="Regular expression"
          className={styles.source}
          value={source}
          readOnly={view.state.readOnly}
          invalid={checked?.result.kind === "invalid"}
          onChange={(e) => useCheckRegExp.setState({ source: e.target.value })}
        />
        <span>/{literal.flags}</span>
      </div>
      <span className={styles.label}>
        <T>Sample:</T>
      </span>
      <SearchField
        multiline
        leadingIcon={null}
        clearable={false}
        aria-label="Sample text"
        className={styles.sample}
        data-autofocus
        value={sample}
        onChange={setSample}
      />
      <Status checked={checked} />
    </Popup>
  );
}

function Status({ checked }: { checked: { result: CheckResult; sample: string } | null }) {
  const tx = useTx();
  let text = "";
  let tone: string | undefined;
  if (checked) {
    const { result, sample } = checked;
    switch (result.kind) {
      case "match":
        tone = styles.match;
        if (result.from === 0 && result.to === sample.length) text = tx("Matches the whole sample");
        else if (result.from === result.to) text = tx("Matches an empty string in the sample");
        else text = tx`Matches part of the sample: ${sample.slice(result.from, result.to)}`;
        break;
      case "noMatch":
        text = tx("No match");
        break;
      case "invalid":
        tone = styles.error;
        text = tx`Invalid expression: ${result.message}`;
        break;
      case "unsupported":
        tone = styles.warning;
        text = tx`Can't check: the IDE's web view doesn't support ${result.syntax}`;
        break;
      case "pending":
        text = tx("Checking…");
        break;
      case "timeout":
        tone = styles.warning;
        text = tx("Stopped: the match takes too long (possibly catastrophic backtracking)");
        break;
      case "failed":
        tone = styles.error;
        text = tx("Could not run the check");
        break;
    }
  }
  return (
    <div role="status" className={clsx(styles.status, tone)}>
      {text}
    </div>
  );
}
