// @vitest-environment jsdom
import { fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RunConfig } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { DEFAULT_SSH_CONFIG } from "@/platform/remoteSettings";
import { DeployToHostSettings } from "./DeployToHostSettings";
import { DEPLOY_TO_HOST_KIND, parseDeployParams, serializeDeployParams } from "./model";

describe("DeployToHostSettings", () => {
  beforeEach(() => {
    useProject.setState({
      project: { root: "/proj", name: "proj", displayName: "proj", trusted: true } as never,
      settings: {
        ssh: {
          configs: [{ ...DEFAULT_SSH_CONFIG, id: "h1", name: "Test Box", host: "10.0.0.1", user: "deploy", tag: "qa" }],
        },
        deployment: { commands: [] },
      } as never,
    });
  });

  afterEach(() => {
    useProject.setState({ project: null, settings: null });
    vi.restoreAllMocks();
  });

  it("renders Deployment and Advanced tabs and updates params & validation", () => {
    let current: RunConfig = {
      id: "d1",
      name: "Deploy QA",
      kind: DEPLOY_TO_HOST_KIND,
      command: "",
      args: [],
      cwd: null,
      env: {},
      detected: false,
      isTest: false,
      debugAdapter: null,
      params: serializeDeployParams({
        mode: "upload",
        file: "target/app.war",
        buildProjectDir: "",
        buildArgs: "",
        targetHosts: ["h1"],
        targetDir: "/opt/app",
        afterDeploy: "",
        logCommand: "",
        autoOpenTerminal: false,
        showBeforeLaunch: false,
      }),
    };
    const onFormErrors = vi.fn();
    const onChange = vi.fn((next: RunConfig) => {
      current = next;
    });

    const { rerender } = render(
      <DeployToHostSettings
        config={current}
        all={[current]}
        errors={{}}
        onChange={onChange}
        onFormErrors={onFormErrors}
      />,
    );

    expect(onFormErrors).toHaveBeenLastCalledWith({});
    expect(screen.getByText("Test Box (deploy@10.0.0.1)")).toBeInTheDocument();
    expect(screen.getByText("qa")).toBeInTheDocument();
    expect(
      screen.getByText("Saved in .openidea/run.toml — do not include passwords or secrets here."),
    ).toBeInTheDocument();
    expect(
      screen.queryByText("Hosts are deployed sequentially and stop on the first failure without automatic rollback."),
    ).not.toBeInTheDocument();

    const multiHost: RunConfig = {
      ...current,
      params: serializeDeployParams({
        ...parseDeployParams(current.params),
        targetHosts: ["h1", "h2"],
      }),
    };
    rerender(
      <DeployToHostSettings
        config={multiHost}
        all={[multiHost]}
        errors={{}}
        onChange={onChange}
        onFormErrors={onFormErrors}
      />,
    );
    expect(
      screen.getByText("Hosts are deployed sequentially and stop on the first failure without automatic rollback."),
    ).toBeInTheDocument();

    fireEvent.click(screen.getByRole("radio", { name: "Maven Build" }));
    expect(onChange).toHaveBeenCalled();
    expect(parseDeployParams(current.params).mode).toBe("maven");
    expect(parseDeployParams(current.params).buildArgs).toBe("clean package -DskipTests");

    rerender(
      <DeployToHostSettings
        config={current}
        all={[current]}
        errors={{}}
        onChange={onChange}
        onFormErrors={onFormErrors}
      />,
    );

    fireEvent.click(screen.getByRole("tab", { name: "Advanced" }));
    fireEvent.click(screen.getByRole("checkbox", { name: "Automatic open after deploy" }));
    expect(parseDeployParams(current.params).autoOpenTerminal).toBe(true);
  });
});
