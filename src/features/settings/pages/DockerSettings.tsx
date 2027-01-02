import { useEffect, useId, useState } from "react";
import clsx from "clsx";
import { tx, useTxTemplate } from "@/platform/i18n";
import { call, commands, isErrorKind, isTauri, type ContainerEngine, type DockerDetection } from "@/platform/ipc";
import { useRemote } from "@/platform/remote";
import { Button, Input, Select, T } from "@/ui";
import { Row } from "../components/Form";
import { useSetting } from "../components/context";
import type { ValidSettings } from "../model/schema";
import gitStyles from "./GitSettings.module.css";
import styles from "./Workflow.module.css";

export function DockerSettings() {
  const [{ engine, executable }, setSettings] = useSetting<ValidSettings["docker"]>("docker");
  const id = useId();
  const txTemplate = useTxTemplate();
  const session = useRemote((s) => s.session);
  const [found, setFound] = useState<DockerDetection & { engine: string; session: typeof session }>();
  useEffect(() => {
    if (!isTauri()) return;
    let active = true;
    void call(commands.dockerDetect(engine)).then(
      (detection) => active && setFound({ ...detection, engine, session }),
      () => undefined,
    );
    return () => {
      active = false;
    };
  }, [engine, session]);
  const detected = found?.engine === engine && found.session === session ? found : undefined;
  const overridden = detected?.overridden ?? false;
  const path = overridden ? (detected?.path ?? "") : engine === "auto" ? "" : executable;
  // Belongs to the choice it was asked for: an edit or Reset hides it, also when it comes later.
  const [tested, setTested] = useState<{ choice: string; ok?: boolean; text?: string }>();
  const choice = `${engine} ${path}`;
  const shown = tested?.choice === choice ? tested : undefined;
  const test = async () => {
    const asked = { choice };
    setTested(asked);
    const answer = await call(commands.dockerTest({ engine, executable })).then(
      (text) => ({ choice, ok: true, text }),
      // The engine's own words stay as they are.
      (e: Error) => ({ choice, ok: false, text: isErrorKind(e, "unavailable") ? e.message : txTemplate(e.message) }),
    );
    setTested((now) => (now === asked ? answer : now));
  };
  const restart = session
    ? tx("Changes apply after the backend on the remote host restarts.")
    : tx("Changes apply after OpenIDEA restarts.");
  return (
    <>
      <Row
        label="Container engine"
        htmlFor={id}
        hint={overridden ? tx("OPENIDEA_DOCKER overrides this setting.") : restart}
      >
        <Select<ContainerEngine>
          id={id}
          aria-label="Container engine"
          disabled={overridden}
          value={engine}
          options={[
            { value: "auto", label: "Auto" },
            { value: "docker", label: "Docker" },
            { value: "podman", label: "Podman" },
          ]}
          onChange={(next) => setSettings({ engine: next, executable: next === engine ? executable : "" })}
        />
      </Row>
      <Row
        label="Executable"
        htmlFor={`${id}-path`}
        hint={
          shown?.text !== undefined && (
            <span className={clsx(gitStyles.testResult, shown.ok ? styles.ok : styles.error)} role="status">
              {shown.text}
            </span>
          )
        }
      >
        <div className={gitStyles.executableControls}>
          <Input
            id={`${id}-path`}
            mono
            value={path}
            disabled={overridden || engine === "auto"}
            placeholder={detected && (detected.path ? tx`Auto-detected: ${detected.path}` : tx("Executable not found"))}
            onChange={(e) => setSettings({ engine, executable: e.target.value })}
          />
          <Button disabled={!!shown && shown.text === undefined} onClick={() => void test()}>
            <T>Test</T>
          </Button>
        </div>
      </Row>
    </>
  );
}
