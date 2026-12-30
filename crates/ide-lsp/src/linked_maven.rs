use super::*;

impl LspManager {
    pub(super) fn extend_analyzer_roots(&self, server: &Server, roots: &mut Vec<PathBuf>) {
        if server.root == self.project_root {
            // An explicitly linked external Maven project has to be in the
            // same import. Otherwise the analyzer resolves only the old
            // installed JAR, even while jbuild sees the current sources. The
            // project's own modules come with its POM: java-analyzer loses the
            // links between them when each is a workspace folder as well.
            let own = self.own_maven_modules.read();
            for root in self.jdtls_import_roots.read().iter() {
                if root.is_absolute() && root.is_dir() && !roots.contains(root) && !own.contains(root) {
                    roots.push(root.clone());
                }
            }
        }
        for root in server.nested_java_builds() {
            if !roots.contains(&root) {
                roots.push(root);
            }
        }
    }
}

// External Maven links are dependencies of the opened project, unlike unrelated
// content roots. The analyzer must receive both workspace folders and route
// their documents to one instance; unlinking must restore independent routes.
#[cfg(test)]
mod external_maven_analyzer_tests {
    use super::*;

    #[tokio::test]
    async fn java_analyzer_external_maven_roots_share_one_server_and_unlink() {
        let tmp = tempfile::tempdir().unwrap();
        let base = ide_core::canonicalize(tmp.path()).unwrap();
        let app = base.join("app");
        let producer = base.join("producer");
        let unrelated = base.join("unrelated");
        for root in [&app, &producer, &unrelated] {
            std::fs::create_dir_all(root.join("src/main/java")).unwrap();
            std::fs::write(root.join("pom.xml"), "<project/>").unwrap();
        }
        let languages = Arc::new(LanguageRegistry::load(None).unwrap());
        let manager = LspManager::new(app.clone(), languages, Arc::new(|_: ide_core::IdeEvent| {}));
        let language = LanguageId::new("java");
        let config = manager.languages.get(&language).unwrap();
        let cfg = config.language_servers.iter().find(|s| s.name == "java-analyzer").unwrap();
        manager.set_content_roots(vec![producer.clone(), unrelated.clone()]);
        manager.set_jdtls_import_roots(vec![producer.clone()]);
        let primary = manager.server_for(cfg, &language, &app.join("src/main/java/A.java"));
        let linked = manager.server_for(cfg, &language, &producer.join("src/main/java/B.java"));
        assert_eq!(primary.id, linked.id, "linked source must use the consumer's analyzer");
        assert_eq!(manager.server_workspace_roots(&primary), vec![app.clone(), producer.clone()]);
        let folders = manager.workspace_folders(&primary);
        assert_eq!(folders.as_array().unwrap().len(), 2);
        assert_ne!(manager.server_for(cfg, &language, &unrelated.join("src/main/java/C.java")).id, primary.id);
        // A module of the opened POM keeps the server, which reads it through that POM.
        manager.set_own_maven_modules(vec![producer.clone()]);
        assert_eq!(manager.server_workspace_roots(&primary), vec![app.clone()]);
        assert_eq!(manager.server_for(cfg, &language, &producer.join("src/main/java/B.java")).id, primary.id);
        manager.set_own_maven_modules(Vec::new());
        // Changing the list removes the imported root. The restart helper
        // reroutes already-open documents; here the servers are still idle.
        manager.set_jdtls_import_roots(Vec::new());
        manager.restart_java_analyzer().await;
        let primary = manager.server_for(cfg, &language, &app.join("src/main/java/A.java"));
        let detached = manager.server_for(cfg, &language, &producer.join("src/main/java/B.java"));
        assert_ne!(primary.id, detached.id);
        assert_eq!(manager.server_workspace_roots(&primary), vec![app]);
    }
}
