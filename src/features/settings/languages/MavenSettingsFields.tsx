/**
 * Settings › Build Tools › Maven › Environment: the three paths IDEA keeps defaults for.
 * Only the user fills the settings file and local repository (both stay empty otherwise);
 * the repository's placeholder shows the effective default the backend resolves — the
 * user settings file's `<localRepository>`, then the Maven home's global
 * `conf/settings.xml`, then `~/.m2/repository` — recomputed when either path changes.
 */
import { useCallback, useEffect, useId, useState } from "react";
import { call, commands } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { Row } from "../components/Form";
import { useSetting } from "../components/context";
import { SdkField } from "./components";
import { mavenHomeProblem } from "./mavenHome";
import { PathField } from "./PathInput";

const HOME_KEY = "languages.java.maven.home";
const SETTINGS_KEY = "languages.java.maven.userSettings";
const REPOSITORY_KEY = "languages.java.maven.localRepository";

/** Shown until the backend's answer arrives, and where it has no default. */
const FALLBACK_PLACEHOLDER = "From settings.xml, else ~/.m2/repository";

/** The local repository a build with this home and user settings reads. */
async function resolveLocalRepository(home: string, userSettings: string): Promise<string> {
  const resolved = await call(
    commands.mavenLocalRepository(home.trim() || null, userSettings.trim() || null),
  ).catch(() => null);
  return resolved ?? FALLBACK_PLACEHOLDER;
}

export function MavenSettingsFields() {
  const [home, setHome] = useSetting<string>(HOME_KEY);
  const [settings, setSettings] = useSetting<string>(SETTINGS_KEY);
  const [repositoryPlaceholder, setRepositoryPlaceholder] = useState(FALLBACK_PLACEHOLDER);
  const root = useProject((s) => s.project?.root);
  const validate = useCallback((path: string) => mavenHomeProblem(path, root), [root]);
  const settingsId = useId();
  const repositoryId = useId();

  // IDEA recomputes the repository default when the home or the settings file changes.
  useEffect(() => {
    let live = true;
    void resolveLocalRepository(home, settings).then((resolved) => {
      if (live) setRepositoryPlaceholder(resolved);
    });
    return () => {
      live = false;
    };
  }, [home, settings]);

  return (
    <>
      <Row
        label="Maven home path"
        hint="Runs sync, builds and Maven run configurations. A chosen home is used instead of the project's mvnw. Bypassed while the Maven daemon is enabled."
      >
        <SdkField
          kind="maven"
          value={home}
          onChange={setHome}
          emptyLabel="Auto"
          emptyDetail="Maven wrapper, else mvn on PATH"
          directory
          browseTitle="Select Maven Home Directory"
          aria-label="Maven home path"
          validate={validate}
        />
      </Row>
      <Row label="User settings file" htmlFor={settingsId} hint="Passed as -s (mirrors, servers, proxies).">
        <PathField
          k={SETTINGS_KEY}
          id={settingsId}
          placeholder="~/.m2/settings.xml"
          title="Select Maven settings.xml"
          file
        />
      </Row>
      <Row label="Local repository" htmlFor={repositoryId} hint="Passed as -Dmaven.repo.local.">
        <PathField
          k={REPOSITORY_KEY}
          id={repositoryId}
          placeholder={repositoryPlaceholder}
          title="Select Local Repository"
        />
      </Row>
    </>
  );
}
