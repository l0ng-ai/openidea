import { useState } from "react";
import { create } from "zustand";
import { useTx } from "@/platform/i18n";
import { call, commands, onIdeEvent, type EventOf } from "@/platform/ipc";
import { externalUrlChoices } from "@/platform/externalUrl";
import { URL_HANDLER_TIMEOUT_MS } from "@/platform/openUrl";
import { useProject } from "@/platform/project";
import { Dialog, Icon, Select } from "@/ui";
import styles from "./Web.module.css";

type Prompt = EventOf<"urlApiConfirm">;
const usePrompt = create<{ prompt: Prompt | null }>(() => ({ prompt: null }));

async function offer({ id, root, url }: EventOf<"urlApiProbe">, valid: () => boolean) {
  const current = () => {
    const { project, opening, settings } = useProject.getState();
    return (
      valid() &&
      settings?.debugger?.allowExternalLinks !== false &&
      !opening &&
      project?.root === root &&
      project.trusted
    );
  };
  const choices = current() ? externalUrlChoices(url) : [];
  const selected = await call(
    commands.webUrlApiOffer(
      id,
      choices.map((entry) => entry.label),
    ),
  );
  if (!selected) return;
  const [index, target, expires] = selected;
  const active = () => current() && Date.now() + URL_HANDLER_TIMEOUT_MS < expires;
  let handled = false;
  try {
    // Declining an external link must never try the next plugin or open the browser.
    handled = (await choices[index]?.open(target, active)) ?? false;
  } finally {
    await call(commands.webUrlApiResult(id, handled));
  }
}

function dismiss(id: number) {
  if (usePrompt.getState().prompt?.id === id) usePrompt.setState({ prompt: null });
}

function answer(id: number, choice: number | null) {
  if (usePrompt.getState().prompt?.id !== id) return;
  dismiss(id);
  void call(commands.webUrlApiConfirm(id, choice)).catch((error) => console.warn("Cannot answer link request", error));
}

export function listenForUrlRequests() {
  let generation = 0;
  const offProbe = onIdeEvent("urlApiProbe", (event) => {
    const start = generation;
    void offer(event, () => start === generation).catch((error) => console.warn("Cannot handle external link", error));
  });
  const offConfirm = onIdeEvent("urlApiConfirm", (prompt) => {
    usePrompt.setState({ prompt });
  });
  const offDone = onIdeEvent("urlApiConfirmDone", ({ id }) => dismiss(id));
  const offProject = useProject.subscribe((state, prev) => {
    const { prompt } = usePrompt.getState();
    if (
      (state.opening && !prev.opening) ||
      (prev.project?.trusted && !state.project?.trusted) ||
      state.project?.root !== prev.project?.root ||
      (state.settings?.debugger?.allowExternalLinks === false && prev.settings?.debugger?.allowExternalLinks !== false)
    ) {
      generation++;
      if (prompt) answer(prompt.id, null);
    }
  });
  return () => {
    offProbe();
    offConfirm();
    offDone();
    offProject();
    generation++;
    const { prompt } = usePrompt.getState();
    if (prompt) answer(prompt.id, null);
  };
}

export function UrlApiConfirmHost() {
  const prompt = usePrompt((s) => s.prompt);
  return prompt ? <UrlApiConfirm key={prompt.id} prompt={prompt} /> : null;
}

function UrlApiConfirm({ prompt: { id, url, choices } }: { prompt: Prompt }) {
  const tx = useTx();
  const [index, setIndex] = useState(0);
  const [root, handler] = choices[index]!;
  const host = new URL(url).host;
  return (
    <Dialog
      open
      width={520}
      title={tx("Open Link")}
      onClose={() => answer(id, null)}
      buttons={[
        { label: "Open", role: "extra", onClick: () => answer(id, index) },
        { label: "Cancel", role: "cancel", autoFocus: true },
      ]}
    >
      <div className={styles.linkBody}>
        <div className={styles.linkDestination}>
          <Icon name="web" />
          <div>
            <div className={styles.linkQuestion}>{tx`Allow a plugin to open a link to ${host}?`}</div>
            <div dir="ltr" className={styles.confirmLink}>
              {url}
            </div>
          </div>
        </div>
        <dl className={styles.linkDetails}>
          <dt>
            <Icon name="folder" />
            {tx("Project")}
          </dt>
          <dd>
            {choices.length === 1 ? (
              <bdi>{root}</bdi>
            ) : (
              <Select
                className={styles.linkPicker}
                aria-label={tx("Project and link handler")}
                value={String(index)}
                options={choices.map(([path, label], i) => ({
                  value: String(i),
                  label: path,
                  detail: label,
                  icon: "folder",
                  verbatim: true,
                  verbatimDetail: true,
                }))}
                renderValue={() => <bdi className={styles.linkRoot}>{root}</bdi>}
                onChange={(value) => setIndex(Number(value))}
              />
            )}
          </dd>
          <dt>
            <Icon name="plugin" />
            {tx("Plugin")}
          </dt>
          <dd>
            <bdi>{handler}</bdi>
          </dd>
        </dl>
      </div>
    </Dialog>
  );
}
