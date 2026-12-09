import { beforeEach, expect, it } from "vitest";
import { adoptSession, handleDebugEvent, selectSession, useDebug } from "../state";

beforeEach(() => {
  useDebug.setState({ sessions: {}, active: null, console: {} });
});

it("keeps the selected tab when its session is stopped", () => {
  adoptSession(1, { name: "AdminApplication" });
  adoptSession(2, { name: "TransportApplication" });
  adoptSession(3, { name: "BaseApplication" });
  selectSession(2);
  expect(useDebug.getState().active).toBe(2);

  handleDebugEvent(2, { kind: "terminated" });

  const st = useDebug.getState();
  expect(st.active).toBe(2);
  expect(st.sessions[2]?.status).toBe("terminated");
  expect(st.sessions[1]?.status).toBe("running");
});

it("hands selection back to the parent when a child session finishes", () => {
  adoptSession(1, { name: "Parent" });
  adoptSession(2, { name: "Child", parent: 1 });
  selectSession(2);
  expect(useDebug.getState().active).toBe(2);

  handleDebugEvent(2, { kind: "terminated" });

  expect(useDebug.getState().active).toBe(1);
});
