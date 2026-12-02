/**
 * NetBeans preset for Windows and Linux, matching IDEA's "NetBeans" keymap.
 * Source: JetBrains `NetBeans Keymap` plugin (com.intellij.plugins.netbeanskeymap),
 * `keymaps/NetBeans 6.5.xml`. IDEA action ids are translated by `IDEA_ACTIONS`;
 * actions without an OpenIDEA counterpart are left at the IntelliJ default.
 *
 * Ctrl+Y is intentionally not bound here: NetBeans uses it for Redo, which
 * CodeMirror handles when the keystroke reaches the editor. Delete Line moves
 * to Ctrl+E, and the database Delete Rows action drops Ctrl+Y for the same
 * reason.
 */
import { intellijWindows } from "./intellij-windows";

export const netbeansWindows: Record<string, string[]> = {
  ...intellijWindows,
  "code.commentLine": ["Ctrl+/", "Ctrl+Shift+C"],
  "code.completion": ["Ctrl+Space", "Ctrl+\\"],
  "code.deleteLine": ["Ctrl+E"],
  "code.extendSelection": ["Alt+Shift+."],
  "code.optimizeImports": ["Ctrl+Shift+I"],
  "code.reformat": ["Alt+Shift+F"],
  "code.shrinkSelection": ["Alt+Shift+,"],
  "code.smartTypeCompletion": ["Ctrl+Shift+Space", "Ctrl+Shift+\\"],
  "db.deleteRows": ["Alt+Delete"],
  "editor.closeAllTabs": ["Ctrl+Shift+W", "Ctrl+Shift+F4"],
  "editor.closeTab": ["Ctrl+F4", "Ctrl+W"],
  "editor.moveToPageBottom": ["Alt+Shift+End"],
  "editor.moveToPageTop": ["Alt+Shift+Home"],
  "editor.nextTab": ["Ctrl+PageDown"],
  "editor.prevTab": ["Ctrl+PageUp"],
  "file.save": ["Ctrl+S", "Ctrl+Shift+S"],
  // NetBeans gives Ctrl+Shift+S to Save All (OpenIDEA's file.save), so Save As
  // vacates the key it inherits from the IntelliJ preset.
  "file.saveAs": [],
  "find.replaceInFile": ["Ctrl+H"],
  "find.replaceInPath": ["Ctrl+Shift+H"],
  "navigate.back": ["Alt+Left", "Button4"],
  "navigate.fileStructure": ["Ctrl+F12", "Ctrl+Shift+F12"],
  "navigate.findAction": ["Ctrl+I"],
  "navigate.forward": ["Alt+Right", "Button5"],
  "navigate.gotoClass": ["Ctrl+O"],
  "navigate.gotoFile": ["Alt+Shift+O"],
  "navigate.gotoSymbol": ["Ctrl+Alt+Shift+O"],
  "navigate.nextError": ["F2", "Ctrl+."],
  "navigate.nextMethod": ["Ctrl+Alt+Down"],
  "navigate.prevError": ["Shift+F2", "Ctrl+,"],
  "navigate.previousMethod": ["Ctrl+Alt+Up"],
  "navigate.recentFiles": ["Shift+F4"],
  "navigate.selectIn": ["Ctrl+Shift+1", "Ctrl+Shift+2", "Ctrl+Shift+3", "Ctrl+Shift+9"],
  "navigate.showBookmarks": ["Ctrl+Shift+M"],
  "navigate.superMethod": ["Ctrl+Shift+P"],
  "navigate.typeHierarchy": ["Alt+Shift+F12"],
  "refactor.extractConstant": ["Alt+Shift+C"],
  "refactor.extractField": ["Alt+Shift+E"],
  "refactor.extractMethod": ["Alt+Shift+M"],
  "refactor.extractVariable": ["Alt+Shift+V"],
  "refactor.move": ["Ctrl+M"],
  "refactor.rename": ["Ctrl+R"],
  "run.debug": ["Ctrl+F5"],
  "run.debugContext": ["Ctrl+Shift+F5", "Alt+Shift+F5"],
  "run.run": ["F6"],
  "run.runContext": ["Alt+Shift+F6", "Shift+F6"],
  "run.stop": ["Shift+F5", "Ctrl+Shift+Delete"],
  "toolwindow.project": ["Ctrl+1", "Ctrl+2", "Ctrl+3", "Alt+1"],
  // Clear IntelliJ defaults that conflict with NetBeans bindings above.
  "code.overrideMethods": [],
  "code.implementMethods": [],
  "toolwindow.hideAll": [],
  "code.foldSelection": [],
  "editor.matchBrace": [],
  "navigate.toggleBookmark1": [],
  "navigate.toggleBookmark2": [],
  "navigate.toggleBookmark3": [],
  "navigate.toggleBookmark9": [],
  "navigate.gotoBookmark1": [],
  "navigate.gotoBookmark2": [],
  "navigate.gotoBookmark3": [],
  "code.expressionTypeInfo": [],
  "vcs.shelveSilently": [],
  "code.quickDefinition": [],
  "editor.increaseFontSizeAll": [],
  "editor.decreaseFontSizeAll": [],
  "code.unwrap": [],
  "vcs.changelist.move": [],
  "localHistory.recentChanges": [],
  "python.console.executeSelection": [],
  "toolwindow.closeContent": [],
};
