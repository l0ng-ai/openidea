/** "Publish .NET Project…": a folder publish profile, or the `dotnet publish` options without one. */
import { useState, type ReactNode } from "react";
import { executeAction } from "@/platform/actions";
import { useContextKeys } from "@/platform/context";
import { useTx } from "@/platform/i18n";
import { basename } from "@/platform/project";
import { Checkbox, Dialog, Input, Select, T } from "@/ui";
import { closePublish, publishOptions, usePublish, type PublishRequest, type PublishSettings } from "./publish";
import styles from "./Publish.module.css";

const RUNTIMES = ["win-x64", "win-arm64", "linux-x64", "linux-arm64", "linux-musl-x64", "osx-x64", "osx-arm64"];

const verbatim = (value: string) => ({ value, label: value, verbatim: true });

function initial(request: PublishRequest, profile: string): PublishSettings {
  const p = request.profiles.find((x) => x.name === profile);
  return {
    profile,
    configuration: p?.configuration || "Release",
    // `dotnet publish` asks for one framework of a multi-targeted project.
    framework: p?.framework || (request.frameworks.length > 1 ? request.frameworks[0]! : ""),
    runtime: "",
    selfContained: false,
    output: "",
  };
}

function PublishDialog({ request }: { request: PublishRequest }) {
  const tx = useTx();
  const building = useContextKeys((c) => !!c["build.running"]);
  const [s, setS] = useState(() => initial(request, request.profiles[0]?.name ?? ""));
  const set = (patch: Partial<PublishSettings>) => setS((old) => ({ ...old, ...patch }));
  const profile = request.profiles.find((p) => p.name === s.profile);
  const configurations = [...new Set([s.configuration, "Release", ...request.configurations])];
  const frameworks = [...new Set([...(s.framework ? [s.framework] : []), ...request.frameworks])];
  const defaultOutput = `bin/${s.configuration}/…/publish`;

  const publish = () => {
    if (building) return;
    closePublish();
    void executeAction("build.dotnetPublish", { file: request.project, options: publishOptions(s) });
  };

  const row = (label: ReactNode, control: ReactNode) => (
    <>
      <span className={styles.label}>{label}</span>
      <div className={styles.control}>{control}</div>
    </>
  );

  return (
    <Dialog
      open
      title={tx`Publish ${basename(request.project)}`}
      onClose={closePublish}
      width={480}
      buttons={[
        {
          label: "Publish",
          role: "default",
          disabled: building,
          title: building ? "A build is running" : undefined,
          onClick: publish,
        },
        { label: "Cancel", role: "cancel" },
      ]}
    >
      <form
        className={styles.form}
        onSubmit={(e) => {
          e.preventDefault();
          publish();
        }}
      >
        {row(
          <T>Publish profile</T>,
          <>
            <Select
              aria-label="Publish profile"
              value={s.profile}
              options={[
                { value: "", label: "None (publish to a folder)" },
                ...request.profiles.map((p) => verbatim(p.name)),
              ]}
              onChange={(v) => setS(initial(request, v))}
            />
            {profile?.directory && <div className={styles.hint}>{tx`Publishes to ${profile.directory}`}</div>}
            {request.hidden > 0 && (
              <div className={styles.hint}>
                <T>Server and container publish profiles are not listed.</T>
              </div>
            )}
          </>,
        )}
        {row(
          <T>Configuration</T>,
          <Select
            aria-label="Configuration"
            value={s.configuration}
            options={configurations.map(verbatim)}
            onChange={(configuration) => set({ configuration })}
          />,
        )}
        {frameworks.length > 1 &&
          row(
            <T>Target framework</T>,
            <Select
              aria-label="Target framework"
              value={s.framework}
              options={frameworks.map(verbatim)}
              onChange={(framework) => set({ framework })}
            />,
          )}
        {!s.profile && (
          <>
            {row(
              <T>Target runtime</T>,
              <Select
                aria-label="Target runtime"
                value={s.runtime}
                options={[{ value: "", label: "Portable" }, ...RUNTIMES.map(verbatim)]}
                onChange={(runtime) => set({ runtime, selfContained: !!runtime && s.selfContained })}
              />,
            )}
            <span />
            <Checkbox
              label="Self-contained (include the .NET runtime)"
              checked={s.selfContained}
              disabled={!s.runtime}
              onChange={(selfContained) => set({ selfContained })}
            />
            {row(
              <T>Output folder</T>,
              <>
                <Input
                  mono
                  aria-label="Output folder"
                  value={s.output}
                  placeholder={defaultOutput}
                  onChange={(e) => set({ output: e.target.value })}
                />
                <div className={styles.hint}>
                  <T>Relative to the project folder</T>
                </div>
              </>,
            )}
          </>
        )}
      </form>
    </Dialog>
  );
}

export function PublishDialogHost() {
  const request = usePublish((s) => s.request);
  return request ? <PublishDialog key={request.project} request={request} /> : null;
}
