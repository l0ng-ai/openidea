//! Installing a marketplace plugin with the plugins it needs, from a signed index on disk.
use ide_extension::install_set::{InstallProblem, InstallSet};
use ide_extension::package::{self, Index, IndexDependency, IndexEntry, KeyEntry, Publisher, PublisherKey};
use ide_host::plugins::{Consent, ConsentedPackage, PluginHost, PluginInfo, PluginStatus};
use ide_plugin::Limits;
use std::path::{Path, PathBuf};
use std::sync::Arc;

struct Market {
    tmp: tempfile::TempDir,
    host: PluginHost,
    index: Index,
}

fn key(seed: u8) -> PublisherKey {
    PublisherKey::from_seed([seed; 32])
}

impl Market {
    fn new() -> Self {
        let tmp = tempfile::tempdir().unwrap();
        let host = host_on(tmp.path());
        let keys = [key(1), key(2)].iter().map(|k| KeyEntry::new(k.public_base64())).collect();
        let publishers = vec![Publisher { id: "acme".into(), name: "ACME".into(), keys }];
        Self { tmp, host, index: Index { format: package::INDEX_FORMAT, publishers, ..Index::default() } }
    }

    fn plugins_dir(&self) -> PathBuf {
        self.tmp.path().join("plugins")
    }

    /// Lists a manifest-only plugin signed with `signer`; `depends` as `id`, `id ^1.0` or `id?`.
    fn publish(&mut self, id: &str, version: &str, depends: &[&str], signer: u8) {
        let depends: Vec<IndexDependency> = depends
            .iter()
            .map(|d| {
                let (d, optional) = d.strip_suffix('?').map_or((*d, false), |d| (d, true));
                let (id, version) = d.split_once(' ').map_or((d, None), |(id, v)| (id, Some(v.to_owned())));
                IndexDependency { id: id.into(), version, optional }
            })
            .collect();
        let mut manifest = format!(
            "id = \"{id}\"\nname = \"{id}\"\nversion = \"{version}\"\nengines.openidea = \"^1.5\"\n\
             [capabilities]\nrequired = [\"project.read\"]\n"
        );
        for d in &depends {
            manifest += &format!("[[depends]]\nid = \"{}\"\noptional = {}\n", d.id, d.optional);
            if let Some(v) = &d.version {
                manifest += &format!("version = \"{v}\"\n");
            }
        }
        let src = self.tmp.path().join(format!("src-{id}-{version}"));
        std::fs::create_dir_all(&src).unwrap();
        std::fs::write(src.join("plugin.toml"), manifest).unwrap();
        let files = self.host.package_files_of(&src).unwrap();
        let digest = package::package_digest(&src, &files).unwrap();
        let file = format!("{id}-{version}.oiplugin");
        let sig = key(signer).sign("acme", id, version, &digest);
        package::pack(&src, &files, &self.tmp.path().join(&file), Some(&sig)).unwrap();
        let mut entry: IndexEntry = serde_json::from_value(serde_json::json!({
            "id": id, "name": id, "version": version, "publisher": "acme", "download": file, "digest": digest,
            "engine": "^1.5",
        }))
        .unwrap();
        entry.depends = depends;
        self.index.plugins.push(entry);
    }

    fn refresh(&self) {
        let path = self.tmp.path().join("index.json");
        std::fs::write(&path, serde_json::to_string(&self.index).unwrap()).unwrap();
        self.host.set_market_url(Some(path.to_string_lossy().into_owned()));
        self.host.refresh_market().unwrap();
    }

    fn set(&self, id: &str, optional: &[&str]) -> InstallSet {
        let optional: Vec<String> = optional.iter().map(|o| (*o).to_owned()).collect();
        self.host.market_install_set(id, &optional).unwrap()
    }

    fn download(&self, set: &InstallSet) -> Vec<ConsentedPackage> {
        let package = |id: &str, version: &str| ConsentedPackage {
            path: ide_core::IpcPath(self.host.download_market_version(id, Some(version)).unwrap()),
            consent: Consent::default(),
        };
        set.plugins.iter().map(|p| package(&p.id, &p.version)).collect()
    }

    fn install(&self, id: &str) -> Vec<PluginInfo> {
        self.host.install_set(&self.download(&self.set(id, &[]))).unwrap()
    }

    fn installed(&self) -> Vec<String> {
        installed(&self.host)
    }
}

fn host_on(root: &Path) -> PluginHost {
    let host = PluginHost::new(root.join("plugins"), Arc::new(|_: Option<&str>, _| {}), Limits::default()).unwrap();
    host.load_all();
    host
}

fn installed(host: &PluginHost) -> Vec<String> {
    let mut all: Vec<String> =
        host.list(None).plugins.iter().map(|p| format!("{} {} {:?}", p.id, p.version, p.status)).collect();
    all.sort();
    all
}

#[test]
fn a_plugin_installs_with_everything_it_needs() {
    let mut m = Market::new();
    m.publish("acme.app", "1.0.0", &["acme.mid ^1.0", "acme.extra?"], 1);
    m.publish("acme.mid", "1.1.0", &["acme.base"], 1);
    m.publish("acme.base", "2.0.0", &[], 1);
    m.publish("acme.extra", "1.0.0", &[], 1);
    m.refresh();

    let set = m.set("acme.app", &[]);
    assert_eq!(set.plugins.iter().map(|p| p.id.as_str()).collect::<Vec<_>>(), ["acme.base", "acme.mid", "acme.app"]);
    assert_eq!(set.optional[0].id, "acme.extra");
    let infos = m.host.install_set(&m.download(&set)).unwrap();
    assert!(infos.iter().all(|p| p.status == PluginStatus::Static), "{:?}", m.installed());
    assert_eq!(m.installed(), ["acme.app 1.0.0 Static", "acme.base 2.0.0 Static", "acme.mid 1.1.0 Static"]);

    let with = m.set("acme.app", &["acme.extra"]);
    assert!(with.plugins.iter().any(|p| p.id == "acme.extra"));
}

#[test]
fn an_index_without_dependencies_installs_the_plugin_alone() {
    let mut m = Market::new();
    m.publish("acme.app", "1.0.0", &["acme.base"], 1);
    m.index.plugins[0].depends.clear();
    m.refresh();
    let infos = m.install("acme.app");
    assert_eq!((infos.len(), infos[0].status), (1, PluginStatus::Blocked));
}

#[test]
fn a_missing_requirement_is_reported_before_any_download() {
    let mut m = Market::new();
    m.publish("acme.app", "1.0.0", &["acme.gone"], 1);
    m.refresh();
    let set = m.set("acme.app", &[]);
    assert!(set.plugins.is_empty());
    assert!(matches!(set.problem, Some(InstallProblem::Missing { .. })), "{:?}", set.problem);
    assert!(!m.plugins_dir().join(".downloads").exists());
}

#[test]
fn when_one_plugin_fails_none_stays_and_updated_ones_are_back() {
    let mut m = Market::new();
    m.publish("acme.app", "1.0.0", &["acme.base ^1.0"], 1);
    m.publish("acme.base", "1.0.0", &[], 1);
    m.refresh();
    m.install("acme.app");
    let before = m.installed();
    let grants = std::fs::read_to_string(m.plugins_dir().join("grants.json")).unwrap();

    // The update needs a newer base and a new plugin, and is signed with a key
    // nobody vouched for: without the user's word, it is refused last.
    m.publish("acme.app", "2.0.0", &["acme.base ^2.0", "acme.new"], 2);
    m.publish("acme.base", "2.0.0", &[], 1);
    m.publish("acme.new", "1.0.0", &[], 1);
    m.refresh();
    let set = m.set("acme.app", &[]);
    assert_eq!(set.plugins.last().unwrap().id, "acme.app");
    assert_eq!(set.plugins.iter().find(|p| p.id == "acme.base").unwrap().replaces.as_deref(), Some("1.0.0"));
    let mut packages = m.download(&set);
    let error = m.host.install_set(&packages).unwrap_err();
    assert!(error.message.contains("acme.app 2.0.0") && error.message.contains("another key"), "{}", error.message);

    assert_eq!(m.installed(), before);
    assert_eq!(std::fs::read_to_string(m.plugins_dir().join("grants.json")).unwrap(), grants);
    assert!(!m.plugins_dir().join("acme.new").exists());
    assert!(!m.plugins_dir().join("acme.base/2.0.0").exists());
    assert_eq!(installed(&host_on(m.tmp.path())), before, "after a restart too");

    packages.last_mut().unwrap().consent.signer_change = true;
    m.host.install_set(&packages).unwrap();
    assert_eq!(m.installed(), ["acme.app 2.0.0 Static", "acme.base 2.0.0 Static", "acme.new 1.0.0 Static"]);
}

#[test]
fn a_package_that_does_not_check_out_changes_nothing() {
    let mut m = Market::new();
    m.publish("acme.app", "1.0.0", &["acme.base"], 1);
    m.publish("acme.base", "1.0.0", &[], 1);
    m.refresh();
    let packages = m.download(&m.set("acme.app", &[]));
    std::fs::write(packages[1].path.join("plugin.toml"), "not a manifest").unwrap();
    m.host.install_set(&packages).unwrap_err();
    assert!(m.installed().is_empty());
}

#[test]
fn an_update_lists_only_the_permissions_it_gains() {
    let mut m = Market::new();
    m.publish("acme.base", "1.0.0", &[], 1);
    m.refresh();
    let first = m.host.download_market_plugin("acme.base").unwrap();
    assert_eq!(m.host.preview_install(&first).unwrap().gained, ["project.read"]);
    m.install("acme.base");
    m.publish("acme.base", "1.1.0", &[], 1);
    m.refresh();
    let update = m.host.download_market_plugin("acme.base").unwrap();
    assert!(m.host.preview_install(&update).unwrap().gained.is_empty());
}

#[test]
fn an_update_that_needs_other_plugins_is_not_downloaded_ahead() {
    let mut m = Market::new();
    m.publish("acme.app", "1.0.0", &[], 1);
    m.refresh();
    m.install("acme.app");
    m.publish("acme.app", "1.1.0", &[], 1);
    m.refresh();
    assert_eq!(m.host.download_plugin_update("acme.app").unwrap().unwrap().version, "1.1.0");

    m.publish("acme.app", "1.2.0", &["acme.base"], 1);
    m.refresh();
    assert!(m.host.download_plugin_update("acme.app").unwrap().is_none(), "acme.base is missing");
    m.publish("acme.base", "1.0.0", &[], 1);
    m.refresh();
    assert!(m.host.download_plugin_update("acme.app").unwrap().is_none(), "it takes the install page");
    m.install("acme.base");
    assert_eq!(m.host.download_plugin_update("acme.app").unwrap().unwrap().version, "1.2.0");
}
