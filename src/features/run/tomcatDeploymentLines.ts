/**
 * Localized Tomcat deployment lifecycle lines (`LocalStrings*.properties`), mirroring the
 * locale-aware startup detection in `tomcat.ts`. zh_CN, ja, ko and fr carry stable wording
 * for these lines across Tomcat 8.5–11; locales without a matching bundle fall back to
 * English, which the same patterns still match.
 */

const XML_DESCRIPTOR = String.raw`(?:.*?[/\\])?([^/\\]+?)\.xml`;

/** `hostConfig.deployDescriptor` — `Deploying deployment descriptor [<path><name>.xml]` */
const TOMCAT_DEPLOYING_PATTERNS = [
  /Deploying deployment descriptor \[/,
  /正在部署部署描述符\[/,
  /配備記述子 \[/,
  /배치 descriptor \[/,
  /Déploiement du descripteur de configuration \[/,
];

/** `hostConfig.deployDescriptor` — captures the descriptor XML file name. */
const TOMCAT_DEPLOYING_DESCRIPTOR = [
  new RegExp(`Deploying deployment descriptor \\[${XML_DESCRIPTOR}\\]`),
  new RegExp(`正在部署部署描述符\\[${XML_DESCRIPTOR}\\]`),
  new RegExp(`配備記述子 \\[${XML_DESCRIPTOR}\\] を配備します`),
  new RegExp(`배치 descriptor \\[${XML_DESCRIPTOR}\\]을\\(를\\) 배치합니다`),
  new RegExp(`Déploiement du descripteur de configuration \\[${XML_DESCRIPTOR}\\]`),
];

/** `hostConfig.deployDescriptor.finished` — the localized duration stays bracketed as in English. */
const TOMCAT_FINISHED_DURATION = [
  /Deployment of deployment descriptor \[.*?[/\\]([^/\\]+?)\.xml\] has finished in \[([0-9,.]+)\] ms/,
  /部署描述符\[.*?[/\\]([^/\\]+?)\.xml\]的部署已在\[([0-9,.]+)\]ms内完成/,
  /配備記述子 \[.*?[/\\]([^/\\]+?)\.xml\] の展開が \[([0-9,.]+)\] ミリ秒で完了しました/,
  /배치 descriptor \[.*?[/\\]([^/\\]+?)\.xml\]의 배치가 \[([0-9,.]+)\] 밀리초 내에 완료되었습니다/,
  /Le traitement du descripteur de déploiement \[.*?[/\\]([^/\\]+?)\.xml\] a pris \[([0-9,.]+)\] ms/,
];

/** `hostConfig.deployDescriptor.error` — captures the descriptor XML file name. */
const TOMCAT_DEPLOY_ERROR_DESCRIPTOR = [
  new RegExp(`Error deploying deployment descriptor \\[${XML_DESCRIPTOR}\\]`),
  new RegExp(`部署描述符\\[${XML_DESCRIPTOR}\\]时出错`),
  new RegExp(`配備記述子 \\[${XML_DESCRIPTOR}\\] を配備中のエラーです`),
  new RegExp(`배치 descriptor \\[${XML_DESCRIPTOR}\\]을\\(를\\) 배치하는 중 오류 발생`),
  new RegExp(`Erreur lors du déploiement du descripteur de configuration \\[${XML_DESCRIPTOR}\\]`),
];

/** `standardContext.startFailed` — captures the context path (`/demo`). */
const TOMCAT_CONTEXT_START_FAILED = [
  /Context \[([^\]]*)\] startup failed due to previous errors/,
  /由于之前的错误，Context\[([^\]]*)\]启动失败/,
  /以前のエラーのためにコンテキストの起動が失敗しました \[([^\]]*)\]/,
  /이전 오류들로 인해 컨텍스트 \[([^\]]*)\]의 시작이 실패했습니다/,
  /Erreur de démarrage du contexte \[([^\]]*)\] suite aux erreurs précédentes/,
];

/** `hostConfig.undeploy` — captures the context path. */
const TOMCAT_UNDEPLOYING = [
  /Undeploying context \[([^\]]*)\]/,
  /正在取消部署上下文\[([^\]]*)\]/,
  /コンテキストパス \[([^\]]*)\] のWebアプリケーションの配備を解除します/,
  /컨텍스트 \[([^\]]*)\]의 배치를 제거합니다/,
  /Retrait de l'application web ayant pour chemin de contexte \[([^\]]*)\]/,
];

/** Whether `line` announces that Tomcat started deploying a deployment descriptor (any JVM locale). */
export function isTomcatDeployingLine(line: string): boolean {
  return TOMCAT_DEPLOYING_PATTERNS.some((re) => re.test(line));
}

/** The descriptor XML file name of a localized deploying line, if any. */
export function tomcatDeployingDescriptor(line: string): string | undefined {
  return firstMatch(TOMCAT_DEPLOYING_DESCRIPTOR, line);
}

/** The descriptor XML file name and duration of a localized deployment-finished line, if any. */
export function tomcatFinishedDeployment(line: string): { descriptor: string; durationMs: string } | undefined {
  for (const re of TOMCAT_FINISHED_DURATION) {
    const m = re.exec(line);
    if (m) return { descriptor: m[1]!, durationMs: m[2]! };
  }
  return undefined;
}

/** The descriptor XML file name of a localized deployment-error line, if any. */
export function tomcatDeployErrorDescriptor(line: string): string | undefined {
  return firstMatch(TOMCAT_DEPLOY_ERROR_DESCRIPTOR, line);
}

/** The context path of a localized context-startup-failed line, if any. */
export function tomcatFailedContext(line: string): string | undefined {
  return firstMatch(TOMCAT_CONTEXT_START_FAILED, line);
}

/** The context path of a localized undeploying line, if any. */
export function tomcatUndeployingContext(line: string): string | undefined {
  return firstMatch(TOMCAT_UNDEPLOYING, line);
}

function firstMatch(patterns: RegExp[], line: string): string | undefined {
  for (const re of patterns) {
    const m = re.exec(line);
    if (m) return m[1]!;
  }
  return undefined;
}
