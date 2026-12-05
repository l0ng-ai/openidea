import { useRef, useState } from "react";
import { BarButton, Icon, IconButton, Menu, type MenuItem } from "@/ui";
import { executeAction } from "@/platform/actions";
import { useTx } from "@/platform/i18n";
import { shortcutLabel } from "@/platform/keymap";
import { useChromeIconSize } from "@/ui/density";
import { providerIcon } from "./model";
import { openHome, updateDraft, useAgents } from "./store";
import styles from "./NewTaskTitleItem.module.css";

/** Main toolbar: New Agent Task with the selected agent, and ▾ to start one with another agent. */
export function NewTaskTitleItem() {
  const tx = useTx();
  const iconSize = useChromeIconSize();
  const providers = useAgents((s) => s.providers);
  const selectedId = useAgents((s) => s.draft.provider);
  const [open, setOpen] = useState(false);
  const chevron = useRef<HTMLButtonElement>(null);
  const installed = providers.filter((p) => p.installed);
  const selected = providers.find((p) => p.id === selectedId) ?? installed[0] ?? providers[0];

  const items: MenuItem[] = [
    ...installed.map((p) => ({
      id: p.id,
      label: p.name,
      verbatim: true,
      icon: providerIcon(p.id, p.base),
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
        onClick={() => void executeAction("agents.newTask")}
      >
        <Icon name={selected ? providerIcon(selected.id, selected.base) : "toolwindow-agents"} size={iconSize} />
        <span className={styles.label} data-toolbar-label="">
          {tx("New Task")}
        </span>
      </BarButton>
      <IconButton
        ref={chevron}
        icon="chevron-down"
        iconSize={12}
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
