/** Main menu for the frameless title bar, with hamburger and persistent title modes. */
import { useEffect, useEffectEvent, useLayoutEffect, useRef, useState, type KeyboardEvent } from "react";
import clsx from "clsx";
import { useContextKeys } from "@/platform/context";
import { useProject } from "@/platform/project";
import { lookup, t, useI18n } from "@/platform/i18n";
import { commands, type MenuNode } from "@/platform/ipc";
import { usePlatform } from "@/platform/platformInfo";
import { keyboardDispatchSuspended, letterOf } from "@/platform/keymap";
import { isImeKey } from "@/platform/ime";
import { hiddenMenuEntries, useWorkflowSettings } from "@/platform/workflowSettings";
import { useOtherVcsRoots } from "@/platform/gitEnabled";
import { Icon, MenuList, Popup, mnemonicIndex, type MenuItem } from "@/ui";
import { useChromeIconSize } from "@/ui/density";
import menuStyles from "@/ui/Menu.module.css";
import { javaFileNameOf, menuLabelParams } from "./menuLabels";
import styles from "./TitleBar.module.css";
import { toolbarMenuWidth } from "./toolbarLabelWidth";

function label(id: string, fallback: string): string {
  const key = `menu.${id}`;
  if (lookup(key) === undefined) return fallback;
  return t(key, menuLabelParams(usePlatform.getState().os));
}

type Submenu = Extract<MenuNode, { kind: "submenu" }>;
const isSubmenu = (n: MenuNode): n is Submenu => n.kind === "submenu";

const MNEMONICS: Record<string, string> = {
  file: "F",
  edit: "E",
  view: "V",
  navigate: "N",
  code: "C",
  refactor: "R",
  build: "B",
  run: "U",
  git: "S",
  tools: "T",
  window: "W",
  help: "H",
};

function titleLabel(text: string, letter: string | undefined) {
  if (!letter) return text;
  const index = mnemonicIndex(text, letter);
  if (index < 0)
    return (
      <span>
        {text}(<u>{letter}</u>)
      </span>
    );
  return (
    <span>
      {text.slice(0, index)}
      <u>{text[index]}</u>
      {text.slice(index + 1)}
    </span>
  );
}

export function menuItems(nodes: MenuNode[]): MenuItem[] {
  return nodes.map((n): MenuItem => {
    switch (n.kind) {
      case "separator":
        return { kind: "separator" };
      case "placeholder":
        if (n.id === "recent.local" || n.id.startsWith("recent.section:")) {
          return { kind: "header", label: label(n.id, n.label), verbatim: n.id.startsWith("recent.section:") };
        }
        return { id: n.id, label: label(n.id, n.label), disabled: true };
      case "submenu":
        return {
          id: n.id,
          label: n.current == null ? label(n.id, n.label) : n.label,
          verbatim: n.current != null,
          current: n.current ?? undefined,
          icon: n.current ? "check" : undefined,
          submenu: menuItems(n.children),
        };
      case "action":
        return {
          kind: "action",
          action: n.id,
          arg: n.arg ?? undefined,
          label: n.arg ? n.label : label(n.id, n.label),
          ...(n.checked != null && { checked: n.checked }),
        };
    }
  });
}

/**
 * Alt is not a lone press if it starts during a drag, even if the pointer
 * is released before Alt (e.g. a rectangular editor selection).
 */
export function onLoneAlt(target: Window, onAlt: () => void): () => void {
  let armed = false;
  const pointers = new Set<number>();
  const down = (e: globalThis.KeyboardEvent) => {
    armed = e.key === "Alt" && !e.repeat && !e.ctrlKey && !e.shiftKey && !e.metaKey && pointers.size === 0;
  };
  const up = (e: globalThis.KeyboardEvent) => {
    const fire = armed && e.key === "Alt";
    armed = false;
    if (!fire) return;
    e.preventDefault();
    onAlt();
  };
  const pointerDown = (e: PointerEvent) => {
    pointers.add(e.pointerId);
    armed = false;
  };
  const pointerEnd = (e: PointerEvent) => pointers.delete(e.pointerId);
  const cancel = () => {
    pointers.clear();
    armed = false;
  };
  target.addEventListener("keydown", down, true);
  target.addEventListener("keyup", up, true);
  target.addEventListener("pointerdown", pointerDown, true);
  target.addEventListener("pointerup", pointerEnd, true);
  target.addEventListener("pointercancel", pointerEnd, true);
  target.addEventListener("blur", cancel);
  return () => {
    target.removeEventListener("keydown", down, true);
    target.removeEventListener("keyup", up, true);
    target.removeEventListener("pointerdown", pointerDown, true);
    target.removeEventListener("pointerup", pointerEnd, true);
    target.removeEventListener("pointercancel", pointerEnd, true);
    target.removeEventListener("blur", cancel);
  };
}

/** `nodes` without the entries `hidden` names (the backend may not have the latest list yet). */
function withoutHidden(nodes: MenuNode[], hidden: readonly string[]): MenuNode[] {
  if (!hidden.length) return nodes;
  return nodes.flatMap((n): MenuNode[] => {
    if ((n.kind === "submenu" || n.kind === "action") && hidden.includes(n.id)) return [];
    return n.kind === "submenu" ? [{ ...n, children: withoutHidden(n.children, hidden) }] : [n];
  });
}

async function loadMenus(): Promise<Submenu[]> {
  const model: MenuNode[] = await commands.menuModel().catch(() => []);
  return withoutHidden(model, hiddenMenuEntries(undefined, useOtherVcsRoots.getState().present)).filter(isSubmenu);
}

/** The right edges include the gaps between titles. Only reserve the chevron when needed. */
export function visibleMenuCount(ends: number[], available: number, overflow: number): number {
  let count = ends.length;
  if (count && ends[count - 1]! > available) {
    while (count > 1 && ends[count - 1]! + overflow > available) count--;
  }
  return count;
}

type MainMenuProps = {
  onExpandedChange?: (expanded: boolean) => void;
  /** The menu's own row below the title bar ("Separate toolbar"): the titles always show. */
  row?: boolean;
};

export function MainMenu({ row = false, ...props }: MainMenuProps) {
  const merged = useProject((s) => s.settings?.appearance?.mainMenuStyle === "merged");
  return <MainMenuBar key={`${merged}:${row}`} merged={merged} row={row} {...props} />;
}

function MainMenuBar({ merged, row, onExpandedChange }: MainMenuProps & { merged: boolean; row: boolean }) {
  useI18n((s) => s.locale);
  useContextKeys((s) => javaFileNameOf(s.editorPath));
  const gitEnabled = useWorkflowSettings((w) => w.vcs.git.enabled);
  const otherVcs = useOtherVcsRoots((s) => s.present);
  const iconSize = useChromeIconSize();
  const supportsMnemonics = usePlatform((s) => s.os === "windows" || s.os === "linux");
  const mnemonicsEnabled = useProject((s) => s.settings?.appearance?.menuMnemonics !== false);
  const mnemonics = supportsMnemonics && mnemonicsEnabled;
  const [altHeld, setAltHeld] = useState(false);
  const [menus, setMenus] = useState<Submenu[]>([]);
  const [expanded, setExpanded] = useState(false);
  const [open, setOpen] = useState<number | "overflow" | null>(null);
  const [focused, setFocused] = useState(0);
  const [bar, setBar] = useState<HTMLDivElement | null>(null);
  const slot = useRef<HTMLDivElement>(null);
  const measure = useRef<HTMLDivElement>(null);
  const hamburger = useRef<HTMLButtonElement>(null);
  const previousFocus = useRef<HTMLElement | null>(null);
  const [visible, setVisible] = useState(1);
  const pressedTitle = useRef(false);
  const refocusTitle = useRef(false);
  const persistent = merged || row;
  const count = merged ? Math.min(visible, menus.length) : menus.length;
  const overflow = count < menus.length;
  const entries: (Submenu | null)[] = menus.slice(0, count);
  if (overflow) entries.push(null);
  const openTitle = open === null ? null : open === "overflow" ? count : Math.min(open, count);
  const openMenu = typeof open === "number" ? menus[open] : undefined;

  const rememberFocus = (target: EventTarget | null) => {
    if (
      target instanceof HTMLElement &&
      target !== document.body &&
      target !== hamburger.current &&
      !bar?.contains(target) &&
      !target.closest('[role="menu"]')
    )
      previousFocus.current = target;
  };

  useEffect(() => {
    let disposed = false;
    void loadMenus().then((top) => {
      if (!disposed) setMenus(top);
    });
    return () => {
      disposed = true;
    };
  }, [merged, row, gitEnabled, otherVcs]);
  useEffect(() => {
    if (open === null) return;
    let disposed = false;
    void loadMenus().then((top) => {
      if (!disposed && top.length) setMenus(top);
    });
    return () => {
      disposed = true;
    };
  }, [merged, row, open]);
  useEffect(() => {
    onExpandedChange?.(!merged && expanded);
    return () => onExpandedChange?.(false);
  }, [merged, expanded, onExpandedChange]);

  useLayoutEffect(() => {
    const container = slot.current;
    const copy = measure.current;
    if (!merged || !container || !copy || !menus.length) return;
    const toolbar = container.parentElement;
    const spacers = () => toolbar?.querySelectorAll<HTMLElement>("[data-toolbar-spacer]") ?? [];
    const update = () => {
      let available = container.getBoundingClientRect().width;
      if (toolbar?.querySelector("[data-toolbar-label]")) {
        available = toolbarMenuWidth(toolbar);
      } else {
        for (const spacer of spacers()) {
          available += spacer.getBoundingClientRect().width - (parseFloat(getComputedStyle(spacer).minWidth) || 0);
        }
      }
      const boxes = Array.from(copy.children, (child) => child.getBoundingClientRect());
      const chevron = boxes.pop()!;
      const ends = boxes.map((box) => box.right - boxes[0]!.left);
      const next = visibleMenuCount(ends, available, chevron.right - boxes[boxes.length - 1]!.right);
      if (next !== visible) {
        refocusTitle.current =
          container.contains(document.activeElement) || !!container.querySelector('[aria-expanded="true"]');
        setVisible(next);
        setFocused((i) => Math.min(i, next, menus.length - 1));
        setOpen(null);
      }
    };
    const observer = new ResizeObserver(update);
    observer.observe(container);
    observer.observe(copy);
    for (const spacer of spacers()) observer.observe(spacer);
    if (toolbar) observer.observe(toolbar);
    update();
    return () => observer.disconnect();
  }, [merged, menus, visible]);

  useLayoutEffect(() => {
    if (refocusTitle.current) {
      refocusTitle.current = false;
      (bar?.children[focused] as HTMLElement | undefined)?.focus();
    }
  }, [bar, focused, visible]);

  const close = () => {
    setOpen(null);
    setExpanded(false);
  };
  // MenuList runs the action synchronously after onDone, before Popup unmounts.
  const closeForAction = () => {
    const target = previousFocus.current;
    previousFocus.current = null;
    close();
    if (target?.isConnected) target.focus({ preventScroll: true });
  };
  const expand = async () => {
    const top = await loadMenus();
    if (!top.length) return;
    setMenus(top);
    setExpanded(true);
    setOpen(0);
  };
  const focusTitle = (i: number) => {
    setFocused(i);
    (bar?.children[i] as HTMLElement | undefined)?.focus();
  };
  const onMenuClose = (reason?: string) => {
    if (reason !== "outside") {
      if (reason === "escape" && persistent) focusTitle(openTitle ?? focused);
      return close();
    }
    setTimeout(() => {
      if (pressedTitle.current) pressedTitle.current = false;
      else close();
    });
  };
  // IDEA `ide.windows.main.menu.focus.on.alt`: when off, a lone Alt press does
  // nothing instead of opening or focusing the menu.
  const altMenu = useProject((s) => s.settings?.appearance?.mainMenuAlt !== false);
  const onLoneAltPress = useEffectEvent(() => {
    if (open !== null || expanded) {
      close();
      if (persistent) focusTitle(focused);
    } else if (persistent) {
      if (bar?.contains(document.activeElement)) previousFocus.current?.focus();
      else {
        rememberFocus(document.activeElement);
        focusTitle(0);
      }
    } else {
      rememberFocus(document.activeElement);
      void expand();
    }
  });
  useEffect(() => {
    if (!altMenu) return;
    return onLoneAlt(window, () => onLoneAltPress());
  }, [altMenu]);
  const onMnemonic = useEffectEvent((e: globalThis.KeyboardEvent) => {
    if (
      !mnemonics ||
      e.defaultPrevented ||
      keyboardDispatchSuspended() ||
      isImeKey(e) ||
      !e.altKey ||
      e.ctrlKey ||
      e.metaKey ||
      e.shiftKey ||
      e.getModifierState("AltGraph") ||
      (useContextKeys.getState().popupOpen && open === null && !expanded)
    )
      return;
    const char = letterOf(e);
    const index = menus.findIndex((m) => MNEMONICS[m.id] === char);
    if (index < 0) return;
    e.preventDefault();
    rememberFocus(document.activeElement);
    setFocused(Math.min(index, count));
    setExpanded(!persistent);
    setOpen(index);
  });
  useEffect(() => {
    if (!supportsMnemonics) return;
    const held = (e: globalThis.KeyboardEvent) =>
      setAltHeld(e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey && !e.getModifierState("AltGraph"));
    const clear = () => setAltHeld(false);
    const down = (e: globalThis.KeyboardEvent) => onMnemonic(e);
    // The keymap and focused control get first refusal, including chord prefixes.
    window.addEventListener("keydown", down);
    window.addEventListener("keydown", held, true);
    window.addEventListener("keyup", held, true);
    window.addEventListener("blur", clear);
    return () => {
      window.removeEventListener("keydown", down);
      window.removeEventListener("keydown", held, true);
      window.removeEventListener("keyup", held, true);
      window.removeEventListener("blur", clear);
    };
  }, [supportsMnemonics]);
  const onKeyDown = (e: KeyboardEvent) => {
    if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
      if (!menus.length) return;
      e.preventDefault();
      // A hidden menu opened directly by mnemonic still cycles through the full model.
      const direct = typeof open === "number" && open >= count;
      const size = direct ? menus.length : entries.length;
      const current = direct ? open : (openTitle ?? focused);
      const next = (current + (e.key === "ArrowRight" ? 1 : -1) + size) % size;
      if (open !== null) setOpen(!direct && next === count ? "overflow" : next);
      else focusTitle(next);
    } else if (e.key === "ArrowDown" && open === null) {
      e.preventDefault();
      setOpen(overflow && focused === count ? "overflow" : focused);
    } else if (e.key === "Escape" && open === null) {
      close();
      previousFocus.current?.focus();
    }
  };

  const button = (
    <button
      ref={hamburger}
      type="button"
      className={styles.mainMenuButton}
      aria-label={t("menu.mainMenu")}
      title={t("menu.mainMenu")}
      aria-haspopup="menu"
      aria-expanded={expanded}
      onFocus={(event) => rememberFocus(event.relatedTarget)}
      onClick={() => {
        if (expanded) close();
        else {
          rememberFocus(document.activeElement);
          void expand();
        }
      }}
    >
      <Icon name="main-menu" size={iconSize} />
    </button>
  );
  const more = t("menu.mainMenu");
  const titles = (
    <div
      ref={setBar}
      role="menubar"
      className={styles.menuBar}
      data-mnemonics={(mnemonics && altHeld) || undefined}
      onKeyDown={onKeyDown}
    >
      {entries.map((m, i) => (
        <button
          key={m?.id ?? "overflow"}
          type="button"
          role="menuitem"
          tabIndex={focused === i ? 0 : -1}
          aria-haspopup="menu"
          aria-expanded={openTitle === i}
          aria-label={m ? label(m.id, m.label) : more}
          title={m ? undefined : more}
          aria-keyshortcuts={m && mnemonics && MNEMONICS[m.id] ? `Alt+${MNEMONICS[m.id]}` : undefined}
          className={clsx(styles.menuTitle, !m && styles.menuOverflow, openTitle === i && styles.menuTitleOpen)}
          onFocus={(event) => {
            rememberFocus(event.relatedTarget);
            setFocused(i);
          }}
          onPointerDown={() => {
            pressedTitle.current = true;
            setTimeout(() => {
              pressedTitle.current = false;
            });
          }}
          onPointerEnter={() => {
            if (open !== null) setOpen(m ? i : "overflow");
          }}
          onMouseEnter={() => {
            if (open !== null) setOpen(m ? i : "overflow");
          }}
          onClick={() => {
            rememberFocus(document.activeElement);
            if (openTitle === i) close();
            else setOpen(m ? i : "overflow");
          }}
        >
          {m ? (
            titleLabel(label(m.id, m.label), mnemonics ? MNEMONICS[m.id] : undefined)
          ) : (
            <Icon name="chevron-right" size={iconSize} />
          )}
        </button>
      ))}
      {openTitle !== null && bar?.children[openTitle] && (
        <Popup
          open
          anchor={bar.children[openTitle]}
          placement="bottom-start"
          offset={2}
          role="presentation"
          autoFocus={false}
          restoreFocus={!persistent}
          onClose={onMenuClose}
          className={menuStyles.popup}
        >
          <MenuList
            key={openMenu?.id ?? "overflow"}
            speedSearch={false}
            items={menuItems(openMenu?.children ?? menus.slice(count))}
            onDone={closeForAction}
            aria-label={openMenu ? label(openMenu.id, openMenu.label) : more}
          />
        </Popup>
      )}
    </div>
  );
  if (!merged) return row || expanded ? titles : button;
  return (
    <div ref={slot} data-toolbar-menu="" className={clsx(styles.mainMenuSlot, count === 1 && styles.menuMinimum)}>
      <div ref={measure} className={clsx(styles.menuBar, styles.menuMeasure)} aria-hidden="true" inert>
        {menus.map((m) => (
          <span key={m.id} className={styles.menuTitle}>
            {titleLabel(label(m.id, m.label), mnemonics ? MNEMONICS[m.id] : undefined)}
          </span>
        ))}
        <span className={clsx(styles.menuTitle, styles.menuOverflow)}>
          <Icon name="chevron-right" size={iconSize} />
        </span>
      </div>
      <div className={styles.menuPresentation}>{titles}</div>
    </div>
  );
}
