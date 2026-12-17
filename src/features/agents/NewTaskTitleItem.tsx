import { useRef, useState } from "react";
import { BarButton, Icon, IconButton, Menu, type MenuItem } from "@/ui";
import { executeActionFrom } from "@/platform/actions";
import { useAiEnabled } from "@/platform/aiPolicy";
import { useTx } from "@/platform/i18n";
import { shortcutLabel } from "@/platform/keymap";
import { useChromeIconSize } from "@/ui/density";
import { providerLogo } from "./model";
import { draftAgentIcon, openHome, updateDraft, useAgents, useVisibleProviders } from "./store";
import styles from "./NewTaskTitleItem.module.css";

/** Main toolbar: New Agent Task with the selected agent, and ▾ to start one with another agent. */
export function NewTaskTitleItem() {
  const tx = useTx();
  const aiEnabled = useAiEnabled();
  const iconSize = useChromeIconSize();
  const providers = useVisibleProviders();
  const selectedId = useAgents((s) => s.draft.provider);
  const [open, setOpen] = useState(false);
  const chevron = useRef<HTMLButtonElement>(null);
  const installed = providers.filter((p) => p.installed);
  const selected = providers.find((p) => p.id === selectedId) ?? installed[0] ?? providers[0];

  if (!aiEnabled) return null;

  const items: MenuItem[] = [
    ...installed.map((p) => ({
      id: p.id,
      label: p.name,
      verbatim: true,
      icon: providerLogo(p),
      checked: p.id === selected?.id,
      run: () => {
        if (p.id !== selected?.id) updateDraft({ provider: p.id, config: {} });
        openHome();
      },
    })),
    ...(installed.length ? [{ kind: "separator" } as const] : []),
    { kind: "action", action: "agents.addAgent" },
  ];

  return (
    <div className={styles.root}>
      <BarButton
        variant="title"
        className={styles.main}
        tooltip={selected ? tx`New Agent Task with ${selected.name}` : tx("New Agent Task")}
        shortcut={shortcutLabel("agents.newTask")}
        onClick={() => void executeActionFrom("toolbar", "agents.newTask")}
      >
        <Icon name={draftAgentIcon(providers, selectedId)} size={iconSize} />
        <span className={styles.label} data-toolbar-label="">
          {tx("New Task")}
        </span>
      </BarButton>
      <IconButton
        ref={chevron}
        icon="chevron-down"
        className={styles.chevron}
        title="Choose Agent"
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
      />
      <Menu open={open} onClose={() => setOpen(false)} anchor={chevron} items={items} aria-label="Choose Agent" />
    </div>
  );
}
