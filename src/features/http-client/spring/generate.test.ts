import { afterEach, describe, expect, it, vi } from "vitest";
import { EditorView } from "@codemirror/view";
import { _addEditor, _removeEditor, iconAreaSource, type TextEditorHandle } from "@/editor/api";
import { useProject } from "@/platform/project";
import { provideEditorService, provideNotificationService } from "@/workbench/contributions";
import { springControllers } from "./endpoints";
import { GENERATE_REQUEST } from "./actionIds";
import { generateRequests, springEditorExtension, springMenuItems } from "./editor";

// No backend here: the file commands answer like a project without Spring
// configuration files (empty configs, the files the body lookup probes missing).
vi.mock("@/platform/ipc", async (importOriginal) => {
  const m = await importOriginal<typeof import("@/platform/ipc")>();
  return {
    ...m,
    call: async (p: Promise<unknown>) => await p,
    commands: {
      ...m.commands,
      // The backend reports the scratches folder `/`-separated on every OS.
      fsScratchesDir: async () => "C:/Users/me/AppData/Roaming/ai.l0ng.openidea/scratches",
      fsCreateFile: async () => null,
      fsReadText: async () => "",
    },
  };
});

const SCRATCH = "C:/Users/me/AppData/Roaming/ai.l0ng.openidea/scratches/generated-requests.http";

const JAVA = `package com.example.demo.web;

import org.springframework.web.bind.annotation.*;

@RestController
@RequestMapping("/api")
public class DemoController {
    @PostMapping("/h66")
    public String h66() { return "ok"; }
}
`;

const notifications: { level: string; title: string; body?: unknown }[] = [];

function fakeEditor(path: string, dispatched: { changes?: { insert?: string } }[]): TextEditorHandle {
  return {
    view: {
      state: { doc: { toString: () => "" } },
      dispatch: (spec: { changes?: { insert?: string } }) => void dispatched.push(spec),
    },
    ctx: { doc: 1, path, language: "http", uiMode: null, readOnly: false },
  } as unknown as TextEditorHandle;
}

describe("generate requests from a mapping", () => {
  it("hides the Spring mapping icons independently of generating a request", async () => {
    const path = "/p/DemoController.java";
    const view = new EditorView({
      doc: JAVA,
      extensions: springEditorExtension({ doc: 1, path, language: "java", uiMode: null, readOnly: false }),
    });
    const { settings } = useProject.getState();
    const icons = () => view.state.facet(iconAreaSource)[0]!.markers(view).size;
    try {
      await vi.waitFor(() => expect(icons()).toBe(2));
      useProject.setState({
        settings: { ...settings, editor: { ...settings?.editor, gutterIconsDisabled: ["springRequests"] } },
      });
      expect(icons()).toBe(0);
      expect(springMenuItems(path, JAVA, JAVA.indexOf("return"))).toContainEqual(
        expect.objectContaining({ action: GENERATE_REQUEST }),
      );
    } finally {
      view.destroy();
      useProject.setState({ settings });
    }
  });

  it("marks mappings with collection return types in the gutter", async () => {
    const path = "/p/DriverConnectionController.java";
    const source = `package demo;

import java.util.List;
import java.util.Map;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.*;

@RestController
@RequestMapping("/demo")
public class DriverConnectionController {
    @PostMapping("/driver/connect")
    public ResponseEntity<String> connect() { return ResponseEntity.ok(""); }

    @PostMapping("/driver/connect2")
    public Map<String, Object> connect2() { return ResponseEntity.ok(new HashMap<>()); }

    @PostMapping("/driver/connect3")
    public List<String> list() { return ResponseEntity.ok(Collections.emptyList()); }

    public void helper() {}
}
`;
    const view = new EditorView({
      doc: source,
      extensions: springEditorExtension({ doc: 1, path, language: "java", uiMode: null, readOnly: false }),
    });
    try {
      await vi.waitFor(() => expect(view.state.facet(iconAreaSource)[0]!.markers(view).size).toBe(4));
    } finally {
      view.destroy();
    }
  });

  afterEach(() => {
    notifications.length = 0;
  });

  it("opens the scratch at its UI path and appends the request", async () => {
    const opened: string[] = [];
    const dispatched: { changes?: { insert?: string } }[] = [];
    provideEditorService({ openFile: async (path: string) => void opened.push(path) } as never);
    provideNotificationService({
      notify: (n: { level: string; title: string; body?: unknown }) => void notifications.push(n),
    } as never);
    const editor = fakeEditor(SCRATCH, dispatched);
    _addEditor(editor);
    try {
      const controller = springControllers(JAVA)[0]!;
      await generateRequests("D:/p/src/main/java/com/example/demo/web/DemoController.java", JAVA, [
        { endpoint: controller.endpoints[0]! },
      ]);
    } finally {
      _removeEditor(editor);
    }

    expect(notifications).toEqual([]);
    // The scratch is opened — and found again by the editor registry — as the
    // `C:/…` path every other path in the UI uses, not as a native `C:\…` one.
    expect(opened).toEqual([SCRATCH]);
    expect(dispatched[0]?.changes?.insert).toContain("### DemoController.h66");
    expect(dispatched[0]?.changes?.insert).toContain("POST http://localhost:8080/api/h66");
  });
});
