/**
 * Settings › Build Tools › Maven › Environment: the three paths IDEA fills in for each other —
 * choosing a Maven home derives `<home>/conf/settings.xml`, and reading that file yields its
 * `localRepository`.
 */
import { useCallback, useId, useRef } from "react";
import { useProject } from "@/platform/project";
import { Row } from "../components/Form";
import { useSetting } from "../components/context";
import { SdkField } from "./components";
import { mavenHomeProblem } from "./mavenHome";
import { PathField } from "./PathInput";
import { readSettingsLocalRepository, repositoryAfterSettingsRead, settingsAfterHomeChange } from "./mavenPaths";

const HOME_KEY = "languages.java.maven.home";
const SETTINGS_KEY = "languages.java.maven.userSettings";
const REPOSITORY_KEY = "languages.java.maven.localRepository";

export function MavenSettingsFields() {
  const [home, setHome] = useSetting<string>(HOME_KEY);
  const [settings, setSettings] = useSetting<string>(SETTINGS_KEY);
  const [repository, setRepository] = useSetting<string>(REPOSITORY_KEY);
  const root = useProject((s) => s.project?.root);
  const validate = useCallback((path: string) => mavenHomeProblem(path, root), [root]);
  const settingsId = useId();
  const repositoryId = useId();
  // The repository this component filled in, so a path the user set is never overwritten.
  const autoRepository = useRef<string | null>(null);

  const fillRepository = async (settingsPath: string) => {
    const found = await readSettingsLocalRepository(settingsPath);
    const next = repositoryAfterSettingsRead(repository, autoRepository.current, found);
    if (next !== null) {
      setRepository(next);
      autoRepository.current = next;
    }
  };

  const changeHome = (next: string) => {
    const filled = settingsAfterHomeChange(settings, home, next);
    setHome(next);
    if (!filled) return;
    setSettings(filled);
    void fillRepository(filled);
  };

  const pickedSettings = (path: string) => {
    void fillRepository(path);
  };

  return (
    <>
      <Row
        label="Maven home path"
        hint="Runs sync, builds and Maven run configurations. A chosen home is used instead of the project's mvnw. Bypassed while the Maven daemon is enabled."
      >
        <SdkField
          kind="maven"
          value={home}
          onChange={changeHome}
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
          onPick={pickedSettings}
          onCommit={pickedSettings}
        />
      </Row>
      <Row label="Local repository" htmlFor={repositoryId} hint="Passed as -Dmaven.repo.local.">
        <PathField
          k={REPOSITORY_KEY}
          id={repositoryId}
          placeholder="From settings.xml, else ~/.m2/repository"
          title="Select Local Repository"
        />
      </Row>
    </>
  );
}
