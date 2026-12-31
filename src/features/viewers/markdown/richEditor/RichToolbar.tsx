/**
 * Strictly CommonMark + GFM formatting toolbar for the TipTap Markdown editor.
 *
 * Only exposes controls that serialize natively to `.md` files:
 * Undo/Redo, Paragraph & H1–H6, Bold, Italic, Strikethrough, Inline Code, Link,
 * Bullet / Ordered / Task Lists, Blockquote, Code Block, Horizontal Rule, Table,
 * and Image — plus a contextual GFM table bar (column alignment & row/col mutations)
 * whenever the caret is inside a table.
 */
import { useEffect, useRef, useState, type MouseEvent } from "react";
import type { Editor } from "@tiptap/react";
import clsx from "clsx";
import { tx } from "@/platform/i18n";
import { Icon, type IconName } from "@/ui";
import { MERMAID_STARTER_GROUPS } from "../mermaidVisualModel";
import { markNextMermaidAutoEdit } from "./NodeViews";
import { activeTableColumnInfo, setGfmColumnAlignment } from "./schema";
import styles from "./MarkdownRichEditor.module.css";

interface RichToolbarProps {
  editor: Editor;
  readOnly: boolean;
}

type PopoverKind = "heading" | "link" | "image" | "diagram" | null;

const HEADING_LEVELS = [1, 2, 3, 4, 5, 6] as const;

function keepSelection(e: MouseEvent) {
  e.preventDefault();
}

export function RichToolbar({ editor, readOnly }: RichToolbarProps) {
  // Force toolbar re-render on editor selection/transaction changes so active states stay exact.
  const [, setTick] = useState(0);
  const [popover, setPopover] = useState<PopoverKind>(null);
  const [linkUrl, setLinkUrl] = useState("");
  const [imageSrc, setImageSrc] = useState("");
  const [imageAlt, setImageAlt] = useState("");
  const wrapRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const bump = () => setTick((n) => n + 1);
    editor.on("selectionUpdate", bump);
    editor.on("transaction", bump);
    return () => {
      editor.off("selectionUpdate", bump);
      editor.off("transaction", bump);
    };
  }, [editor]);

  useEffect(() => {
    if (!popover) return;
    const onPointerDown = (e: globalThis.MouseEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node | null)) {
        setPopover(null);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        setPopover(null);
        editor.commands.focus();
      }
    };
    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [editor, popover]);

  const activeHeading = HEADING_LEVELS.find((lvl) => editor.isActive("heading", { level: lvl })) ?? null;
  const tableInfo = activeTableColumnInfo(editor);

  const openLinkPopover = () => {
    if (popover === "link") {
      setPopover(null);
      return;
    }
    const existing = editor.getAttributes("link").href;
    setLinkUrl(typeof existing === "string" ? existing : "");
    setPopover("link");
  };

  const applyLink = () => {
    const trimmed = linkUrl.trim();
    if (!trimmed) {
      editor.chain().focus().extendMarkRange("link").unsetLink().run();
    } else {
      editor.chain().focus().extendMarkRange("link").setLink({ href: trimmed }).run();
    }
    setPopover(null);
  };

  const openImagePopover = () => {
    if (popover === "image") {
      setPopover(null);
      return;
    }
    setImageSrc("");
    setImageAlt("");
    setPopover("image");
  };

  const applyImage = () => {
    const src = imageSrc.trim();
    if (src) {
      editor
        .chain()
        .focus()
        .insertContent({
          type: "markdownImage",
          attrs: { src, alt: imageAlt.trim(), title: null },
        })
        .run();
    }
    setPopover(null);
  };

  const insertMermaidDiagram = (starterSource: string) => {
    markNextMermaidAutoEdit();
    const block = {
      type: "codeBlock",
      attrs: { language: "mermaid" },
      content: [{ type: "text", text: starterSource }],
    };
    if (editor.isActive("codeBlock")) {
      const afterPos = editor.state.selection.$from.after();
      editor.chain().focus().insertContentAt(afterPos, block).run();
    } else {
      editor.chain().focus().insertContent(block).run();
    }
    setPopover(null);
  };

  const toolBtn = (
    icon: IconName,
    label: string,
    onClick: () => void,
    options: { active?: boolean; disabled?: boolean } = {},
  ) => (
    <button
      type="button"
      className={clsx(styles.toolBtn, options.active && styles.toolBtnActive)}
      aria-label={label}
      aria-pressed={options.active !== undefined ? options.active : undefined}
      title={label}
      disabled={readOnly || options.disabled}
      onMouseDown={keepSelection}
      onClick={onClick}
    >
      <Icon name={icon} size={15} />
    </button>
  );

  return (
    <div ref={wrapRef} className={styles.toolbarWrap}>
      <div className={styles.toolbar} role="toolbar" aria-label={tx("Markdown formatting")}>
        {toolBtn("undo", tx("Undo"), () => editor.chain().focus().undo().run(), {
          disabled: !editor.can().undo(),
        })}
        {toolBtn("redo", tx("Redo"), () => editor.chain().focus().redo().run(), {
          disabled: !editor.can().redo(),
        })}

        <span className={styles.toolSep} aria-hidden="true" />

        {/* Heading / Paragraph selector (strictly H1-H6 + Paragraph) */}
        <div className={styles.dropdownHost}>
          <button
            type="button"
            className={clsx(styles.toolSelectBtn, activeHeading !== null && styles.toolBtnActive)}
            aria-label={tx("Text style")}
            aria-expanded={popover === "heading"}
            disabled={readOnly || Boolean(tableInfo)}
            onMouseDown={keepSelection}
            onClick={() => setPopover((cur) => (cur === "heading" ? null : "heading"))}
          >
            <span>{activeHeading ? `H${activeHeading}` : tx("Text")}</span>
            <Icon name="chevron-down" size={12} />
          </button>
          {popover === "heading" && !readOnly && (
            <div className={styles.dropdownMenu} role="menu" aria-label={tx("Text style")}>
              <button
                type="button"
                role="menuitem"
                className={clsx(styles.dropdownItem, activeHeading === null && styles.dropdownItemActive)}
                onMouseDown={keepSelection}
                onClick={() => {
                  editor.chain().focus().setParagraph().run();
                  setPopover(null);
                }}
              >
                {tx("Paragraph")}
              </button>
              {HEADING_LEVELS.map((level) => (
                <button
                  key={level}
                  type="button"
                  role="menuitem"
                  className={clsx(styles.dropdownItem, activeHeading === level && styles.dropdownItemActive)}
                  onMouseDown={keepSelection}
                  onClick={() => {
                    editor.chain().focus().setHeading({ level }).run();
                    setPopover(null);
                  }}
                >
                  {`H${level}`}
                </button>
              ))}
            </div>
          )}
        </div>

        <span className={styles.toolSep} aria-hidden="true" />

        {/* Strictly Markdown inline marks */}
        {toolBtn("md-bold", tx("Bold"), () => editor.chain().focus().toggleBold().run(), {
          active: editor.isActive("bold"),
        })}
        {toolBtn("md-italic", tx("Italic"), () => editor.chain().focus().toggleItalic().run(), {
          active: editor.isActive("italic"),
        })}
        {toolBtn("md-strike", tx("Strikethrough"), () => editor.chain().focus().toggleStrike().run(), {
          active: editor.isActive("strike"),
        })}
        {toolBtn("md-inline-code", tx("Inline code"), () => editor.chain().focus().toggleCode().run(), {
          active: editor.isActive("code"),
        })}
        {toolBtn("md-link", tx("Link"), openLinkPopover, {
          active: editor.isActive("link") || popover === "link",
        })}

        <span className={styles.toolSep} aria-hidden="true" />

        {/* Strictly Markdown lists */}
        {toolBtn("md-bullet-list", tx("Bullet list"), () => editor.chain().focus().toggleBulletList().run(), {
          active: editor.isActive("bulletList"),
          disabled: Boolean(tableInfo),
        })}
        {toolBtn("md-ordered-list", tx("Ordered list"), () => editor.chain().focus().toggleOrderedList().run(), {
          active: editor.isActive("orderedList"),
          disabled: Boolean(tableInfo),
        })}
        {toolBtn("md-task-list", tx("Task list"), () => editor.chain().focus().toggleTaskList().run(), {
          active: editor.isActive("taskList"),
          disabled: Boolean(tableInfo),
        })}

        <span className={styles.toolSep} aria-hidden="true" />

        {/* Strictly Markdown block elements */}
        {toolBtn("quote", tx("Blockquote"), () => editor.chain().focus().toggleBlockquote().run(), {
          active: editor.isActive("blockquote"),
          disabled: Boolean(tableInfo),
        })}
        {toolBtn("md-code-block", tx("Code block"), () => editor.chain().focus().toggleCodeBlock().run(), {
          active: editor.isActive("codeBlock"),
          disabled: Boolean(tableInfo),
        })}
        {toolBtn("md-hr", tx("Horizontal rule"), () => editor.chain().focus().setHorizontalRule().run(), {
          disabled: Boolean(tableInfo),
        })}
        {toolBtn(
          "db-table-outline",
          tx("Insert Table"),
          () => editor.chain().focus().insertTable({ rows: 3, cols: 3, withHeaderRow: true }).run(),
          {
            active: Boolean(tableInfo),
            disabled: Boolean(tableInfo),
          },
        )}
        {toolBtn("image", tx("Insert Image"), openImagePopover, {
          active: popover === "image",
        })}
        <div className={styles.dropdownHost}>
          <button
            type="button"
            className={clsx(styles.toolBtn, popover === "diagram" && styles.toolBtnActive)}
            aria-label={tx("Insert Diagram")}
            aria-haspopup="menu"
            aria-expanded={popover === "diagram"}
            title={tx("Insert Diagram")}
            disabled={readOnly || Boolean(tableInfo)}
            onMouseDown={keepSelection}
            onClick={() => setPopover((cur) => (cur === "diagram" ? null : "diagram"))}
          >
            <Icon name="hierarchy" size={15} />
          </button>
          {popover === "diagram" && !readOnly && (
            <div
              className={clsx(styles.dropdownMenu, styles.diagramDropdownMenu)}
              role="menu"
              aria-label={tx("Insert Diagram")}
            >
              {MERMAID_STARTER_GROUPS.map((group) => (
                <div key={group.label} role="group" aria-label={tx(group.label)} className={styles.dropdownGroup}>
                  <div className={styles.dropdownGroupTitle}>{tx(group.label)}</div>
                  {group.items.map((tpl) => (
                    <button
                      key={tpl.id}
                      type="button"
                      role="menuitem"
                      className={styles.dropdownItem}
                      onMouseDown={keepSelection}
                      onClick={() => insertMermaidDiagram(tpl.source)}
                    >
                      {tx(tpl.label)}
                    </button>
                  ))}
                </div>
              ))}
            </div>
          )}
        </div>
      </div>

      {/* Inline Link popover */}
      {popover === "link" && !readOnly && (
        <div className={styles.popoverBar} role="dialog" aria-label={tx("Link")}>
          <input
            type="text"
            className={styles.popoverInput}
            value={linkUrl}
            placeholder={tx("https://example.com or ./file.md")}
            aria-label={tx("Link URL")}
            autoFocus
            onChange={(e) => setLinkUrl(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                applyLink();
              } else if (e.key === "Escape") {
                e.preventDefault();
                setPopover(null);
                editor.commands.focus();
              }
            }}
          />
          <button type="button" className={styles.popoverPrimaryBtn} onClick={applyLink}>
            {tx("Apply")}
          </button>
          {editor.isActive("link") && (
            <button
              type="button"
              className={styles.popoverGhostBtn}
              onClick={() => {
                editor.chain().focus().extendMarkRange("link").unsetLink().run();
                setPopover(null);
              }}
            >
              {tx("Remove")}
            </button>
          )}
        </div>
      )}

      {/* Inline Image popover */}
      {popover === "image" && !readOnly && (
        <div className={styles.popoverBar} role="dialog" aria-label={tx("Insert Image")}>
          <input
            type="text"
            className={styles.popoverInput}
            value={imageSrc}
            placeholder={tx("./assets/image.png")}
            aria-label={tx("Image path")}
            autoFocus
            onChange={(e) => setImageSrc(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                applyImage();
              } else if (e.key === "Escape") {
                e.preventDefault();
                setPopover(null);
                editor.commands.focus();
              }
            }}
          />
          <input
            type="text"
            className={styles.popoverInput}
            value={imageAlt}
            placeholder={tx("Alt text")}
            aria-label={tx("Alt text")}
            onChange={(e) => setImageAlt(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                applyImage();
              } else if (e.key === "Escape") {
                e.preventDefault();
                setPopover(null);
                editor.commands.focus();
              }
            }}
          />
          <button type="button" className={styles.popoverPrimaryBtn} onClick={applyImage}>
            {tx("Insert")}
          </button>
        </div>
      )}

      {/* Contextual GFM Table toolbar (only shown while caret is inside a GFM table) */}
      {tableInfo && !readOnly && (
        <div className={styles.tableBar} role="toolbar" aria-label={tx("Table actions")}>
          {toolBtn("align-left", tx("Align left"), () => setGfmColumnAlignment(editor, "left"), {
            active: tableInfo.align === "left",
          })}
          {toolBtn("align-center", tx("Align center"), () => setGfmColumnAlignment(editor, "center"), {
            active: tableInfo.align === "center",
          })}
          {toolBtn("align-right", tx("Align right"), () => setGfmColumnAlignment(editor, "right"), {
            active: tableInfo.align === "right",
          })}
          <span className={styles.toolSep} aria-hidden="true" />
          <button
            type="button"
            className={styles.tableTextBtn}
            onMouseDown={keepSelection}
            onClick={() => editor.chain().focus().addRowAfter().run()}
          >
            {tx("Insert Row")}
          </button>
          <button
            type="button"
            className={styles.tableTextBtn}
            onMouseDown={keepSelection}
            onClick={() => editor.chain().focus().addColumnAfter().run()}
          >
            {tx("Insert Column")}
          </button>
          <span className={styles.toolSep} aria-hidden="true" />
          <button
            type="button"
            className={styles.tableTextBtn}
            disabled={tableInfo.inHeader}
            onMouseDown={keepSelection}
            onClick={() => editor.chain().focus().deleteRow().run()}
          >
            {tx("Delete Row")}
          </button>
          <button
            type="button"
            className={styles.tableTextBtn}
            disabled={tableInfo.colCount <= 1}
            onMouseDown={keepSelection}
            onClick={() => editor.chain().focus().deleteColumn().run()}
          >
            {tx("Delete Column")}
          </button>
          <span className={styles.toolSep} aria-hidden="true" />
          <button
            type="button"
            className={clsx(styles.tableTextBtn, styles.tableTextBtnDanger)}
            onMouseDown={keepSelection}
            onClick={() => editor.chain().focus().deleteTable().run()}
          >
            {tx("Delete Table")}
          </button>
        </div>
      )}
    </div>
  );
}
