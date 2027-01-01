//! Android Gradle plugin modules as the Gradle sync reported them (`gradle-model.gradle`):
//! their build variants (build type × product flavors), the source sets each variant merges,
//! its generated source folders, `applicationId`, Gradle tasks and launcher activity.
//! The variants are derived here from the DSL, as AGP derives them (`variantFilter` aside).

use crate::gradle::{GradleModel, GradleTestTask, ReportedProject, ReportedRoot, rel};
use serde::{Deserialize, Serialize};
use specta::Type;
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

/// `android { … }` of a module, as written.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReportedAndroid {
    /// `application`, `library`, `test`, `dynamic-feature` or `kmp-library`.
    #[serde(rename = "type")]
    pub kind: String,
    #[serde(default)]
    pub namespace: Option<String>,
    /// The platform folder name (`android-36`), or a bare API level from older reports.
    #[serde(default)]
    pub compile_sdk: Option<String>,
    #[serde(default)]
    pub min_sdk: Option<u32>,
    #[serde(default)]
    pub target_sdk: Option<u32>,
    #[serde(default)]
    pub application_id: Option<String>,
    #[serde(default)]
    pub application_id_suffix: Option<String>,
    #[serde(default)]
    pub test_build_type: Option<String>,
    /// The `test<Variant>UnitTest` tasks Gradle has; `None` in reports from before they were read.
    #[serde(default)]
    pub unit_test_tasks: Option<Vec<String>>,
    #[serde(default)]
    pub build_types: Vec<BuildType>,
    #[serde(default)]
    pub flavor_dimensions: Vec<String>,
    #[serde(default)]
    pub product_flavors: Vec<Flavor>,
    #[serde(default)]
    pub source_sets: Vec<AndroidSourceSet>,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BuildType {
    pub name: String,
    #[serde(default)]
    pub application_id_suffix: Option<String>,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Flavor {
    pub name: String,
    #[serde(default)]
    pub dimension: Option<String>,
    #[serde(default)]
    pub application_id: Option<String>,
    #[serde(default)]
    pub application_id_suffix: Option<String>,
    /// AGP's `isDefault` flag on a product flavor, used to pick the default variant (#15224).
    #[serde(default)]
    pub is_default: bool,
}

/// A DSL source set (`main`, `debug`, `free`, `freeDebug`, `test`, `androidTestFree`, …); absolute folders.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct AndroidSourceSet {
    pub name: String,
    /// Java and Kotlin folders.
    #[serde(default)]
    pub src: Vec<String>,
    #[serde(default)]
    pub res: Vec<String>,
    #[serde(default)]
    pub resources: Vec<String>,
    #[serde(default)]
    pub assets: Vec<String>,
    #[serde(default)]
    pub aidl: Vec<String>,
    #[serde(default)]
    pub manifest: Option<String>,
}

/// A build variant: `freeDebug` is the `free` flavor built with the `debug` build type.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct AndroidVariant {
    pub name: String,
    pub build_type: String,
    /// One flavor per dimension, in dimension order.
    pub flavors: Vec<String>,
}

/// An Android module of the last Gradle sync, with its selected variant.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct AndroidModule {
    /// Gradle path (`:app`); the key of `languages.android.buildVariants`.
    pub path: String,
    /// Absolute module folder.
    pub dir: String,
    pub kind: String,
    pub namespace: Option<String>,
    pub compile_sdk: Option<String>,
    pub min_sdk: Option<u32>,
    pub target_sdk: Option<u32>,
    pub variants: Vec<AndroidVariant>,
    /// The chosen variant, else the first `debug` one; empty when the module has no variants.
    pub selected: String,
    /// `applicationId` of the selected variant (applications and dynamic features).
    pub application_id: Option<String>,
    /// `:app:assembleFreeDebug`.
    pub assemble_task: Option<String>,
    /// `:app:testFreeDebugUnitTest`; null when the variant has no unit tests.
    pub unit_test_task: Option<String>,
    /// `:app:connectedFreeDebugAndroidTest`, for the test build type only.
    pub android_test_task: Option<String>,
    /// The activity with a `MAIN` / `LAUNCHER` intent filter, fully qualified.
    pub launcher_activity: Option<String>,
    /// Java and Kotlin folders of the selected variant's source sets (the debugger's sources).
    pub source_roots: Vec<String>,
}

pub(crate) fn cap(s: &str) -> String {
    let mut c = s.chars();
    c.next().map(|f| f.to_uppercase().chain(c).collect()).unwrap_or_default()
}

/// `free` + `demo` → `freeDemo`.
fn camel(parts: &[&str]) -> String {
    let mut out = String::new();
    for (i, p) in parts.iter().enumerate() {
        out.push_str(&if i == 0 { (*p).to_owned() } else { cap(p) });
    }
    out
}

impl ReportedAndroid {
    /// Flavor combinations × build types, in AGP's order.
    pub fn variants(&self) -> Vec<AndroidVariant> {
        // Flavors grouped by dimension, in dimension order; a single dimension may be left unnamed.
        let mut groups: Vec<Vec<&str>> = Vec::new();
        if !self.product_flavors.is_empty() {
            // Without `flavorDimensions`, the dimensions the flavors name, in first-seen order.
            let dims: Vec<&str> = if self.flavor_dimensions.is_empty() {
                let mut seen: Vec<&str> = Vec::new();
                for f in &self.product_flavors {
                    let dim = f.dimension.as_deref().unwrap_or("");
                    if !seen.contains(&dim) {
                        seen.push(dim);
                    }
                }
                seen
            } else {
                self.flavor_dimensions.iter().map(String::as_str).collect()
            };
            let single = dims.len() == 1;
            for dim in dims.iter().copied() {
                let flavors = self
                    .product_flavors
                    .iter()
                    .filter(|f| f.dimension.as_deref().unwrap_or(if single { dim } else { "" }) == dim)
                    .map(|f| f.name.as_str())
                    .collect::<Vec<_>>();
                if !flavors.is_empty() {
                    groups.push(flavors);
                }
            }
        }
        let mut combos: Vec<Vec<&str>> = vec![Vec::new()];
        for group in &groups {
            combos =
                combos.iter().flat_map(|c| group.iter().map(move |f| [c.as_slice(), &[*f][..]].concat())).collect();
        }
        let mut out = Vec::new();
        for combo in &combos {
            for bt in &self.build_types {
                let name = if combo.is_empty() { bt.name.clone() } else { camel(combo) + &cap(&bt.name) };
                out.push(AndroidVariant {
                    name,
                    build_type: bt.name.clone(),
                    flavors: combo.iter().map(|f| (*f).to_owned()).collect(),
                });
            }
        }
        out
    }

    /// The chosen variant when the module has it, else a `debug` variant matching every flavor
    /// marked `isDefault`, else the first `debug` one, else the first.
    pub fn select(&self, chosen: Option<&str>) -> Option<AndroidVariant> {
        let variants = self.variants();
        let defaults: Vec<&str> =
            self.product_flavors.iter().filter(|flavor| flavor.is_default).map(|flavor| flavor.name.as_str()).collect();
        let matches_defaults = |variant: &AndroidVariant| {
            !defaults.is_empty() && defaults.iter().all(|name| variant.flavors.iter().any(|flavor| flavor == name))
        };
        variants
            .iter()
            .find(|v| Some(v.name.as_str()) == chosen)
            .or_else(|| variants.iter().find(|v| v.build_type == "debug" && matches_defaults(v)))
            .or_else(|| variants.iter().find(|v| v.build_type == "debug"))
            .or(variants.first())
            .cloned()
    }

    /// `testFreeDebugUnitTest`: the `Test` task running `variant`'s local unit tests, when Gradle has
    /// it. Before a sync read the tasks, only those of the test build type count: AGP always has them.
    fn unit_test_task(&self, variant: &AndroidVariant) -> Option<String> {
        let name = format!("test{}UnitTest", cap(&variant.name));
        let exists = match &self.unit_test_tasks {
            Some(tasks) => tasks.contains(&name),
            None => variant.build_type == self.test_build_type(),
        };
        exists.then_some(name)
    }

    fn test_build_type(&self) -> &str {
        self.test_build_type.as_deref().unwrap_or("debug")
    }

    /// Source set names `variant` merges, lowest priority first: `main`, the flavors, the flavor
    /// combination, the build type, the variant. `prefix` is `""`, `test`, `androidTest` or `testFixtures`.
    fn set_names(variant: &AndroidVariant, prefix: &str) -> Vec<String> {
        let mut names = vec!["main".to_owned()];
        // AGP gives the first dimension the highest priority: it is merged last among the flavors.
        names.extend(variant.flavors.iter().rev().cloned());
        if variant.flavors.len() > 1 {
            names.push(camel(&variant.flavors.iter().map(String::as_str).collect::<Vec<_>>()));
        }
        if !variant.flavors.is_empty() {
            names.push(variant.build_type.clone());
        }
        names.push(variant.name.clone());
        names.dedup();
        names
            .into_iter()
            .map(|n| match (prefix, n.as_str()) {
                ("", _) => n,
                (p, "main") => p.to_owned(),
                (p, _) => format!("{p}{}", cap(&n)),
            })
            .collect()
    }

    fn sets<'a>(&'a self, names: &[String]) -> Vec<&'a AndroidSourceSet> {
        names.iter().filter_map(|n| self.source_sets.iter().find(|s| s.name == *n)).collect()
    }

    /// The `applicationId` `variant` installs as (applications only).
    pub fn application_id(&self, variant: &AndroidVariant) -> Option<String> {
        // A dynamic feature installs inside its base application: it has no applicationId of its own.
        if self.kind != "application" {
            return None;
        }
        let flavor = |name: &str| self.product_flavors.iter().find(|f| f.name == name);
        let base = variant
            .flavors
            .iter()
            .find_map(|f| flavor(f.as_str())?.application_id.clone())
            .or_else(|| self.application_id.clone())
            .or_else(|| self.namespace.clone())
            // AGP before 7 falls back to the main manifest's `package`.
            .or_else(|| self.main_manifest_package())?;
        let mut id = base;
        let suffixes = std::iter::once(self.application_id_suffix.as_deref())
            // In dimension order, as AGP's `computeApplicationIdSuffix` concatenates them.
            .chain(variant.flavors.iter().map(|f| flavor(f.as_str()).and_then(|f| f.application_id_suffix.as_deref())))
            .chain(std::iter::once(
                self.build_types
                    .iter()
                    .find(|b| b.name == variant.build_type)
                    .and_then(|b| b.application_id_suffix.as_deref()),
            ));
        for s in suffixes.flatten().filter(|s| !s.is_empty()) {
            if !s.starts_with('.') {
                id.push('.');
            }
            id.push_str(s);
        }
        Some(id)
    }

    fn main_manifest_package(&self) -> Option<String> {
        let main = self.source_sets.iter().find(|s| s.name == "main")?;
        manifest_package(&crate::xml::read_text(Path::new(main.manifest.as_deref()?))?)
    }

    /// The launcher activity of `variant`: from its merged manifest once a build wrote one (it
    /// holds the dependencies' activities and resolved `manifestPlaceholders`), else from its
    /// source sets' manifests, the highest-priority one first. Relative names resolve against
    /// the namespace, else the manifests' `package` (AGP before 7), else the variant's
    /// `applicationId`. A name still holding a `${placeholder}` is unknown until a build.
    pub fn launcher_activity(&self, variant: &AndroidVariant, build_dir: Option<&Path>) -> Option<String> {
        if let Some(merged) = build_dir.and_then(|b| merged_manifest(b, &variant.name)) {
            return launcher_in_manifest(&merged).filter(|n| !n.contains("${")).map(|name| {
                match (name.strip_prefix('.'), manifest_package(&merged)) {
                    (Some(rest), Some(package)) => format!("{package}.{rest}"),
                    _ => name,
                }
            });
        }
        let names = Self::set_names(variant, "");
        let manifests: Vec<String> = self
            .sets(&names)
            .iter()
            .rev()
            .filter_map(|s| crate::xml::read_text(Path::new(s.manifest.as_deref()?)))
            .collect();
        let name = manifests.iter().find_map(|m| launcher_in_manifest(m)).filter(|n| !n.contains("${"))?;
        let package = self
            .namespace
            .clone()
            .or_else(|| manifests.iter().find_map(|m| manifest_package(m)))
            .or_else(|| self.application_id(variant));
        Some(match (name.strip_prefix('.'), package) {
            (Some(rest), Some(ns)) => format!("{ns}.{rest}"),
            (None, Some(ns)) if !name.contains('.') => format!("{ns}.{name}"),
            _ => name,
        })
    }

    /// Java and Kotlin folders of `variant`'s source sets, lowest priority first.
    pub fn source_roots(&self, variant: &AndroidVariant) -> Vec<String> {
        self.sets(&Self::set_names(variant, "")).iter().flat_map(|s| s.src.iter().cloned()).collect()
    }

    /// Resource (`res/`) folders of `variant`'s source sets, lowest priority first
    /// (`main`, flavors, flavor combination, build type, variant).
    pub fn variant_res_dirs(&self, variant: &AndroidVariant) -> Vec<PathBuf> {
        let mut out = Vec::new();
        for set in self.sets(&Self::set_names(variant, "")) {
            for dir in &set.res {
                let p = PathBuf::from(dir);
                if !out.contains(&p) {
                    out.push(p);
                }
            }
        }
        out
    }

    /// Asset (`assets/`) folders of `variant`'s source sets, lowest priority first.
    pub fn variant_asset_dirs(&self, variant: &AndroidVariant) -> Vec<PathBuf> {
        let mut out = Vec::new();
        for set in self.sets(&Self::set_names(variant, "")) {
            for dir in &set.assets {
                let p = PathBuf::from(dir);
                if !out.contains(&p) {
                    out.push(p);
                }
            }
        }
        out
    }

    /// `AndroidManifest.xml` paths of `variant`'s source sets, lowest priority first.
    pub fn variant_manifests(&self, variant: &AndroidVariant) -> Vec<PathBuf> {
        let mut out = Vec::new();
        for set in self.sets(&Self::set_names(variant, "")) {
            if let Some(m) = &set.manifest {
                let p = PathBuf::from(m);
                if !out.contains(&p) {
                    out.push(p);
                }
            }
        }
        out
    }

    /// Folders of `variant`: its source sets', its generated sources', and every other variant's
    /// source set folders as [`ReportedRoot::Hidden`] (left unmarked, as in Android Studio).
    pub fn roots(&self, variant: &AndroidVariant, build_dir: Option<&Path>) -> Vec<(PathBuf, ReportedRoot)> {
        let mut out: Vec<(PathBuf, ReportedRoot)> = Vec::new();
        let mut seen = std::collections::HashSet::new();
        let mut push = |dir: PathBuf, kind: ReportedRoot| {
            if seen.insert(dir.clone()) {
                out.push((dir, kind));
            }
        };
        let test_build = variant.build_type == self.test_build_type();
        let groups: [(&str, bool); 4] = [("", false), ("test", true), ("testFixtures", true), ("androidTest", true)];
        for (prefix, test) in groups {
            if prefix == "androidTest" && !test_build {
                continue;
            }
            let (src, res) = if test {
                (ReportedRoot::Test, ReportedRoot::TestResources)
            } else {
                (ReportedRoot::Source, ReportedRoot::Resources)
            };
            // Highest priority first, so a folder two sets share takes the variant's role.
            for set in self.sets(&Self::set_names(variant, prefix)).into_iter().rev() {
                for d in set.src.iter().chain(&set.aidl) {
                    push(PathBuf::from(d), src);
                }
                for d in set.res.iter().chain(&set.resources).chain(&set.assets) {
                    push(PathBuf::from(d), res);
                }
            }
        }
        if let Some(build) = build_dir {
            let generated = build.join("generated");
            let v = &variant.name;
            let dir_name = if variant.flavors.is_empty() {
                variant.build_type.clone()
            } else {
                format!(
                    "{}/{}",
                    camel(&variant.flavors.iter().map(String::as_str).collect::<Vec<_>>()),
                    variant.build_type
                )
            };
            let for_variant = |v: &str| {
                [
                    format!("aidl_source_output_dir/{v}/out"),
                    format!("ap_generated_sources/{v}/out"),
                    format!("data_binding_base_class_source_out/{v}/out"),
                    format!("ksp/{v}/kotlin"),
                    format!("ksp/{v}/java"),
                    format!("source/kapt/{v}"),
                    format!("source/kaptKotlin/{v}"),
                ]
            };
            push(generated.join(format!("source/buildConfig/{dir_name}")), ReportedRoot::Source);
            for d in for_variant(v) {
                push(generated.join(d), ReportedRoot::Source);
            }
            for d in for_variant(&format!("{v}UnitTest")) {
                push(generated.join(d), ReportedRoot::Test);
            }
            if test_build {
                push(generated.join(format!("source/buildConfig/androidTest/{dir_name}")), ReportedRoot::Test);
                for d in for_variant(&format!("{v}AndroidTest")) {
                    push(generated.join(d), ReportedRoot::Test);
                }
            }
        }
        for set in &self.source_sets {
            for d in set.src.iter().chain(&set.aidl).chain(&set.res).chain(&set.resources).chain(&set.assets) {
                push(PathBuf::from(d), ReportedRoot::Hidden);
            }
        }
        out
    }
}

/// The namespace of the `android:` attributes, whatever prefix a manifest binds it to.
const ANDROID_NS: &str = "http://schemas.android.com/apk/res/android";

/// The `android:name` of the first `<activity>` / `<activity-alias>` with an `<intent-filter>`
/// holding both the `MAIN` action and the `LAUNCHER` category; `None` for a manifest that is not
/// well-formed XML (AGP rejects it too).
pub fn launcher_in_manifest(text: &str) -> Option<String> {
    let doc = roxmltree::Document::parse(text).ok()?;
    doc.descendants()
        .filter(|n| n.has_tag_name("activity") || n.has_tag_name("activity-alias"))
        .filter(|activity| activity.children().any(|filter| filter.has_tag_name("intent-filter") && launches(filter)))
        .find_map(|activity| android_name(activity).map(str::to_owned))
}

fn android_name<'a>(node: roxmltree::Node<'a, '_>) -> Option<&'a str> {
    node.attribute((ANDROID_NS, "name")).map(str::trim)
}

/// Whether an `<intent-filter>` holds the `MAIN` action and the `LAUNCHER` category.
fn launches(filter: roxmltree::Node) -> bool {
    let holds = |tag: &str, name: &str| filter.children().any(|c| c.has_tag_name(tag) && android_name(c) == Some(name));
    holds("action", "android.intent.action.MAIN") && holds("category", "android.intent.category.LAUNCHER")
}

/// The manifest AGP merged for `variant` into `build_dir`: AGP 8's location, then AGP 7's and 4's.
fn merged_manifest(build_dir: &Path, variant: &str) -> Option<String> {
    let merged = build_dir.join("intermediates/merged_manifest").join(variant);
    [
        merged.join(format!("process{}MainManifest", cap(variant))).join("AndroidManifest.xml"),
        merged.join("AndroidManifest.xml"),
        build_dir.join("intermediates/merged_manifests").join(variant).join("AndroidManifest.xml"),
    ]
    .iter()
    .find_map(|path| crate::xml::read_text(path))
}

/// The `package` attribute of a manifest's `<manifest>` element.
fn manifest_package(text: &str) -> Option<String> {
    let doc = roxmltree::Document::parse(text).ok()?;
    let root = doc.root_element();
    let package = root.has_tag_name("manifest").then(|| root.attribute("package")).flatten()?.trim();
    (!package.is_empty()).then(|| package.to_owned())
}

/// Marks the Android modules in `model` with their selected variant and adds their unit test
/// tasks, with the test source folders they run: the variant `chosen` maps its Gradle path to
/// first, then the others, those with its flavors first, then those of its build type. A folder
/// several variants share is then the chosen one's. When the chosen variant has no unit tests
/// (release, by default since AGP 9), the closest variant with some runs them, and another
/// flavor's folder finds a task too.
pub fn add_unit_test_tasks(
    root: &Path,
    model: &mut GradleModel,
    reported: &[ReportedProject],
    chosen: &BTreeMap<String, String>,
) {
    for p in reported {
        let Some(a) = p.android.as_ref() else { continue };
        // After a failed sync, a module the scripts have moved since is not the one reported.
        let dir = rel(root, Path::new(&p.dir));
        let Some(project) = model.projects.iter_mut().find(|project| project.path == p.path && project.dir == dir)
        else {
            continue;
        };
        project.android = true;
        let Some(selected) = a.select(chosen.get(&p.path).map(String::as_str)) else { continue };
        project.android_variant = Some(selected.name.clone());
        if a.kind == "test" {
            continue;
        }
        let mut variants = a.variants();
        variants.sort_by_key(|v| {
            (v.name != selected.name, v.flavors != selected.flavors, v.build_type != selected.build_type)
        });
        project.test_tasks.get_or_insert_default().extend(variants.iter().filter_map(|v| {
            Some(GradleTestTask {
                name: a.unit_test_task(v)?,
                source_folders: a
                    .sets(&ReportedAndroid::set_names(v, "test"))
                    .iter()
                    .flat_map(|set| &set.src)
                    .map(|dir| rel(root, Path::new(dir)))
                    .collect(),
            })
        }));
    }
}

/// The Android modules of `reported`, with the variant `chosen` maps their Gradle path to.
pub fn modules(reported: &[ReportedProject], chosen: &BTreeMap<String, String>) -> Vec<AndroidModule> {
    reported
        .iter()
        .filter_map(|p| {
            let a = p.android.as_ref()?;
            let variants = a.variants();
            let selected = a.select(chosen.get(&p.path).map(String::as_str));
            let task = |name: String| {
                if p.path == ":" { format!(":{name}") } else { format!("{}:{name}", p.path) }
            };
            let v = selected.as_ref();
            Some(AndroidModule {
                path: p.path.clone(),
                dir: p.dir.clone(),
                kind: a.kind.clone(),
                namespace: a.namespace.clone(),
                compile_sdk: a.compile_sdk.clone(),
                min_sdk: a.min_sdk,
                target_sdk: a.target_sdk,
                selected: v.map(|v| v.name.clone()).unwrap_or_default(),
                application_id: v.and_then(|v| a.application_id(v)),
                assemble_task: v.map(|v| task(format!("assemble{}", cap(&v.name)))),
                unit_test_task: v.filter(|_| a.kind != "test").and_then(|v| a.unit_test_task(v)).map(task),
                android_test_task: v
                    .filter(|v| v.build_type == a.test_build_type() && a.kind != "test")
                    .map(|v| task(format!("connected{}AndroidTest", cap(&v.name)))),
                launcher_activity: v
                    .filter(|_| matches!(a.kind.as_str(), "application" | "dynamic-feature"))
                    .and_then(|v| a.launcher_activity(v, p.build_dir.as_deref().map(Path::new))),
                source_roots: v.map(|v| a.source_roots(v)).unwrap_or_default(),
                variants,
            })
        })
        .collect()
}

/// The `android-<level>` folder name the compile SDK installs as.
pub fn platform_dir(compile_sdk: &str) -> String {
    if compile_sdk.starts_with("android-") { compile_sdk.to_owned() } else { format!("android-{compile_sdk}") }
}

/// An Android Gradle plugin id, the plugin's artifact, or a version catalog alias of the plugin.
const ANDROID_PLUGIN_NAMES: &[&str] = &[
    "com.android.application",
    "com.android.library",
    "com.android.test",
    "com.android.dynamic-feature",
    "com.android.kotlin.multiplatform.library",
    "com.android.tools.build:gradle",
    "plugins.android.application",
    "plugins.android.library",
    "plugins.android.test",
    "plugins.android.dynamic.feature",
    "plugins.android.kotlin.multiplatform.library",
    "plugins.androidApplication",
    "plugins.androidLibrary",
    "plugins.androidTest",
    "plugins.androidDynamicFeature",
    "plugins.androidKotlinMultiplatformLibrary",
];

/// Whether the settings or a build script of the Gradle build in `dir` (its modules included)
/// names an Android plugin, before any sync tells. Version catalog aliases of an Android plugin
/// count whatever their name (`alias(libs.plugins.mobileApp)`).
pub fn build_names_android_plugin(dir: &Path) -> bool {
    let names = plugin_names(dir);
    crate::gradle::scripts(dir).iter().any(|script| names_any(script, &names))
}

/// [`ANDROID_PLUGIN_NAMES`] and the accessors (`plugins.mobile.app`) of the build's version
/// catalog aliases of an Android plugin.
fn plugin_names(dir: &Path) -> Vec<String> {
    let mut names: Vec<String> = ANDROID_PLUGIN_NAMES.iter().map(|n| (*n).to_owned()).collect();
    let catalog = std::fs::read_to_string(dir.join("gradle/libs.versions.toml")).ok();
    let plugins = catalog.as_deref().and_then(|t| t.parse::<toml::Table>().ok()).and_then(|mut t| t.remove("plugins"));
    for (alias, plugin) in plugins.as_ref().and_then(toml::Value::as_table).into_iter().flatten() {
        let id = plugin.as_str().map(|s| s.split(':').next().unwrap_or(s)).or_else(|| plugin.get("id")?.as_str());
        if id.is_some_and(|id| ANDROID_PLUGIN_NAMES[..5].contains(&id)) {
            names.push(format!("plugins.{}", alias.replace(['-', '_'], ".")));
        }
    }
    names
}

/// `id("com.android.application")`, `alias(libs.plugins.android.library)`,
/// `alias(libs.plugins.androidApplication)`, `com.android.tools.build:gradle`: whole names only,
/// so `com.android.volley` or `com.android.library.x` do not count.
#[cfg(test)]
fn names_android_plugin(script: &str) -> bool {
    names_any(script, &ANDROID_PLUGIN_NAMES.iter().map(|n| (*n).to_owned()).collect::<Vec<_>>())
}

/// Whether `script` holds one of `names` as a whole name.
fn names_any(script: &str, names: &[String]) -> bool {
    let part_of_name = |c: char| c.is_alphanumeric() || matches!(c, '.' | '_' | '-');
    names.iter().any(|name| {
        script.match_indices(name).any(|(i, _)| {
            let before = script[..i].chars().next_back();
            let after = script[i + name.len()..].chars().next();
            // A catalog alias follows `libs.` (any catalog name); an id or artifact stands alone.
            let starts = if name.starts_with("plugins.") {
                before.is_none_or(|c| c == '.' || !part_of_name(c))
            } else {
                !before.is_some_and(part_of_name)
            };
            starts && !after.is_some_and(part_of_name)
        })
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn android_build_scripts_are_recognised_before_a_sync() {
        assert!(names_android_plugin(r#"plugins { id("com.android.application") version "9.5.3" apply false }"#));
        assert!(names_android_plugin("plugins { alias(libs.plugins.android.library) apply false }"));
        assert!(names_android_plugin("plugins { alias(libs.plugins.androidApplication) apply false }"));
        assert!(names_android_plugin(r#"plugins { id 'com.android.dynamic-feature' }"#));
        assert!(names_android_plugin("classpath 'com.android.tools.build:gradle:8.13.2'"));
        assert!(!names_android_plugin(r#"plugins { kotlin("jvm") version "2.3.0"; application }"#));
        assert!(!names_android_plugin(r#"implementation("com.android.volley:volley:1.2.1")"#), "a library, not AGP");
        assert!(!names_android_plugin("plugins { alias(libs.plugins.androidLibraryLint) }"));
        assert!(!names_android_plugin("val androidLibrary = true // com.android.libraryx"));
        assert!(!names_android_plugin("alias(myplugins.android.application)"), "plugins. needs a left boundary");
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("build.gradle.kts"), r#"plugins { kotlin("jvm") }"#).unwrap();
        assert!(!build_names_android_plugin(dir.path()));
        std::fs::write(dir.path().join("build.gradle.kts"), r#"plugins { id("com.android.library") }"#).unwrap();
        assert!(build_names_android_plugin(dir.path()));
    }

    fn set(dir: &str, name: &str) -> AndroidSourceSet {
        AndroidSourceSet {
            name: name.into(),
            src: vec![format!("{dir}/src/{name}/java"), format!("{dir}/src/{name}/kotlin")],
            res: vec![format!("{dir}/src/{name}/res")],
            resources: vec![format!("{dir}/src/{name}/resources")],
            assets: vec![],
            aidl: vec![format!("{dir}/src/{name}/aidl")],
            manifest: Some(format!("{dir}/src/{name}/AndroidManifest.xml")),
        }
    }

    fn bt(name: &str, suffix: Option<&str>) -> BuildType {
        BuildType { name: name.into(), application_id_suffix: suffix.map(Into::into) }
    }

    fn flavor(name: &str, dim: &str) -> Flavor {
        Flavor { name: name.into(), dimension: Some(dim.into()), ..Flavor::default() }
    }

    /// The fixture's `:app`: 2 build types × 2 flavors in one dimension.
    fn app() -> ReportedAndroid {
        let names = [
            "main",
            "debug",
            "release",
            "free",
            "paid",
            "freeDebug",
            "freeRelease",
            "paidDebug",
            "paidRelease",
            "test",
            "testDebug",
            "testFree",
            "testFreeDebug",
            "testPaid",
            "androidTest",
            "androidTestFree",
            "androidTestFreeDebug",
            "androidTestDebug",
        ];
        ReportedAndroid {
            kind: "application".into(),
            namespace: Some("com.example.notes".into()),
            compile_sdk: Some("android-36".into()),
            application_id: Some("com.example.notes".into()),
            test_build_type: Some("debug".into()),
            build_types: vec![bt("debug", Some(".debug")), bt("release", None)],
            flavor_dimensions: vec!["tier".into()],
            product_flavors: vec![
                Flavor { application_id_suffix: Some(".free".into()), ..flavor("free", "tier") },
                flavor("paid", "tier"),
            ],
            source_sets: names.iter().map(|n| set("/p/app", n)).collect(),
            ..ReportedAndroid::default()
        }
    }

    fn names(v: &[AndroidVariant]) -> Vec<&str> {
        v.iter().map(|v| v.name.as_str()).collect()
    }

    #[test]
    fn variants_cross_flavors_and_build_types() {
        let a = app();
        assert_eq!(names(&a.variants()), ["freeDebug", "freeRelease", "paidDebug", "paidRelease"]);
        assert_eq!(a.select(None).unwrap().name, "freeDebug", "first debug variant by default");
        assert_eq!(a.select(Some("paidRelease")).unwrap().name, "paidRelease");
        assert_eq!(a.select(Some("gone")).unwrap().name, "freeDebug", "a stale choice falls back");
    }

    #[test]
    fn default_flavors_choose_the_debug_variant() {
        let a = ReportedAndroid {
            kind: "application".into(),
            build_types: vec![bt("debug", None), bt("release", None)],
            flavor_dimensions: vec!["product".into(), "channel".into()],
            product_flavors: vec![
                flavor("demo", "product"),
                Flavor { is_default: true, ..flavor("standard", "product") },
                Flavor { is_default: true, ..flavor("google", "channel") },
                flavor("huawei", "channel"),
            ],
            ..ReportedAndroid::default()
        };
        // `demo` comes first, but `standard` and `google` are the declared defaults.
        assert_eq!(a.select(None).unwrap().name, "standardGoogleDebug");
        assert_eq!(a.select(Some("demoHuaweiRelease")).unwrap().name, "demoHuaweiRelease");
        // Only `channel` declares a default: the product flavor stays free to choose.
        let mut one = a.clone();
        one.product_flavors[1].is_default = false;
        assert_eq!(one.select(None).unwrap().name, "demoGoogleDebug");
        // A default with no matching debug variant falls back to the first variant.
        let mut release_only = a.clone();
        release_only.build_types = vec![bt("release", None)];
        assert_eq!(release_only.select(None).unwrap().name, "demoGoogleRelease");
    }

    #[test]
    fn flavorless_and_multi_dimension_variants() {
        let lib = ReportedAndroid {
            kind: "library".into(),
            build_types: vec![bt("debug", None), bt("release", None), bt("staging", None)],
            ..ReportedAndroid::default()
        };
        assert_eq!(names(&lib.variants()), ["debug", "release", "staging"]);
        let multi = ReportedAndroid {
            build_types: vec![bt("debug", None)],
            flavor_dimensions: vec!["api".into(), "mode".into()],
            product_flavors: vec![
                flavor("demo", "mode"),
                flavor("full", "mode"),
                flavor("minApi24", "api"),
                flavor("minApi21", "api"),
            ],
            ..ReportedAndroid::default()
        };
        let variants = multi.variants();
        assert_eq!(
            names(&variants),
            ["minApi24DemoDebug", "minApi24FullDebug", "minApi21DemoDebug", "minApi21FullDebug"]
        );
        assert_eq!(
            ReportedAndroid::set_names(&variants[0], ""),
            ["main", "demo", "minApi24", "minApi24Demo", "debug", "minApi24DemoDebug"]
        );
        assert_eq!(
            ReportedAndroid::set_names(&variants[0], "test"),
            ["test", "testDemo", "testMinApi24", "testMinApi24Demo", "testDebug", "testMinApi24DemoDebug"]
        );
        // A flavor without a dimension in a single-dimension build still counts.
        // Flavors naming their dimensions without `flavorDimensions`: first-seen order.
        let undeclared = ReportedAndroid {
            build_types: vec![bt("debug", None)],
            product_flavors: vec![flavor("free", "tier"), flavor("eu", "region"), flavor("paid", "tier")],
            ..ReportedAndroid::default()
        };
        assert_eq!(names(&undeclared.variants()), ["freeEuDebug", "paidEuDebug"]);
        let single = ReportedAndroid {
            build_types: vec![bt("debug", None)],
            product_flavors: vec![Flavor { name: "a".into(), ..Flavor::default() }],
            ..ReportedAndroid::default()
        };
        assert_eq!(names(&single.variants()), ["aDebug"]);
        assert!(ReportedAndroid::default().select(None).is_none(), "no build types: no variant");
    }

    #[test]
    fn application_ids_take_flavor_and_build_type_suffixes() {
        let a = app();
        let id = |name: &str| a.application_id(&a.select(Some(name)).unwrap());
        assert_eq!(id("freeDebug").as_deref(), Some("com.example.notes.free.debug"));
        assert_eq!(id("paidRelease").as_deref(), Some("com.example.notes"));
        let mut b = app();
        b.product_flavors[1].application_id = Some("com.example.pro".into());
        b.application_id_suffix = Some("beta".into());
        assert_eq!(
            b.application_id(&b.select(Some("paidDebug")).unwrap()).as_deref(),
            Some("com.example.pro.beta.debug")
        );
        let lib = ReportedAndroid { kind: "library".into(), ..app() };
        assert_eq!(lib.application_id(&lib.select(None).unwrap()), None, "libraries have no applicationId");
        let feature = ReportedAndroid { kind: "dynamic-feature".into(), application_id: None, ..app() };
        assert_eq!(feature.application_id(&feature.select(None).unwrap()), None, "installed inside the base app");
    }

    #[test]
    fn application_id_suffixes_follow_dimension_order() {
        // AGP 8.13 installs api24DemoDebug as `com.example.app.api24.demo.debug`.
        let a = ReportedAndroid {
            kind: "application".into(),
            application_id: Some("com.example.app".into()),
            build_types: vec![bt("debug", Some(".debug"))],
            flavor_dimensions: vec!["api".into(), "mode".into()],
            product_flavors: vec![
                Flavor { application_id_suffix: Some(".api24".into()), ..flavor("api24", "api") },
                Flavor { application_id_suffix: Some(".demo".into()), ..flavor("demo", "mode") },
            ],
            ..ReportedAndroid::default()
        };
        let v = a.select(None).unwrap();
        assert_eq!(v.name, "api24DemoDebug");
        assert_eq!(a.application_id(&v).as_deref(), Some("com.example.app.api24.demo.debug"));
    }

    #[test]
    fn application_id_without_id_or_namespace_uses_the_manifest_package() {
        let dir = tempfile::tempdir().unwrap();
        let manifest = dir.path().join("AndroidManifest.xml");
        std::fs::write(&manifest, r#"<manifest package="org.legacy.app"><application/></manifest>"#).unwrap();
        let main = AndroidSourceSet {
            name: "main".into(),
            manifest: Some(manifest.to_string_lossy().into_owned()),
            ..AndroidSourceSet::default()
        };
        let a = ReportedAndroid { application_id: None, namespace: None, source_sets: vec![main], ..app() };
        assert_eq!(
            a.application_id(&a.select(Some("freeDebug")).unwrap()).as_deref(),
            Some("org.legacy.app.free.debug")
        );
        let none = ReportedAndroid { application_id: None, namespace: None, ..app() };
        assert_eq!(none.application_id(&none.select(None).unwrap()), None, "no manifest file");
    }

    #[test]
    fn roots_mark_the_selected_variant_and_hide_the_others() {
        let a = app();
        let roots = a.roots(&a.select(Some("freeDebug")).unwrap(), Some(Path::new("/p/app/build")));
        let kind = |p: &str| roots.iter().find(|(d, _)| d == Path::new(p)).map(|(_, k)| *k);
        assert_eq!(kind("/p/app/src/main/kotlin"), Some(ReportedRoot::Source));
        assert_eq!(kind("/p/app/src/free/kotlin"), Some(ReportedRoot::Source));
        assert_eq!(kind("/p/app/src/debug/java"), Some(ReportedRoot::Source));
        assert_eq!(kind("/p/app/src/freeDebug/kotlin"), Some(ReportedRoot::Source));
        assert_eq!(kind("/p/app/src/main/aidl"), Some(ReportedRoot::Source));
        assert_eq!(kind("/p/app/src/main/res"), Some(ReportedRoot::Resources));
        assert_eq!(kind("/p/app/src/test/kotlin"), Some(ReportedRoot::Test));
        assert_eq!(kind("/p/app/src/testFree/kotlin"), Some(ReportedRoot::Test));
        assert_eq!(kind("/p/app/src/test/resources"), Some(ReportedRoot::TestResources));
        assert_eq!(kind("/p/app/src/androidTest/kotlin"), Some(ReportedRoot::Test));
        assert_eq!(kind("/p/app/src/androidTestFreeDebug/kotlin"), Some(ReportedRoot::Test));
        assert_eq!(kind("/p/app/src/paid/kotlin"), Some(ReportedRoot::Hidden));
        assert_eq!(kind("/p/app/src/release/res"), Some(ReportedRoot::Hidden));
        assert_eq!(kind("/p/app/src/testPaid/kotlin"), Some(ReportedRoot::Hidden));
        assert_eq!(kind("/p/app/build/generated/source/buildConfig/free/debug"), Some(ReportedRoot::Source));
        assert_eq!(
            kind("/p/app/build/generated/data_binding_base_class_source_out/freeDebug/out"),
            Some(ReportedRoot::Source)
        );
        assert_eq!(kind("/p/app/build/generated/aidl_source_output_dir/freeDebug/out"), Some(ReportedRoot::Source));
        assert_eq!(kind("/p/app/build/generated/ksp/freeDebug/kotlin"), Some(ReportedRoot::Source));
        assert_eq!(kind("/p/app/build/generated/ksp/freeDebugUnitTest/kotlin"), Some(ReportedRoot::Test));
        assert_eq!(kind("/p/app/build/generated/source/kapt/freeDebugAndroidTest"), Some(ReportedRoot::Test));
        assert_eq!(kind("/p/app/build/generated/source/buildConfig/paid/debug"), None);

        // Release is not the test build type: its androidTest folders stay unmarked.
        let release = a.roots(&a.select(Some("paidRelease")).unwrap(), None);
        let kind = |p: &str| release.iter().find(|(d, _)| d == Path::new(p)).map(|(_, k)| *k);
        assert_eq!(kind("/p/app/src/paid/kotlin"), Some(ReportedRoot::Source));
        assert_eq!(kind("/p/app/src/release/res"), Some(ReportedRoot::Resources));
        assert_eq!(kind("/p/app/src/free/kotlin"), Some(ReportedRoot::Hidden));
        assert_eq!(kind("/p/app/src/androidTest/kotlin"), Some(ReportedRoot::Hidden));
    }

    #[test]
    fn source_roots_are_the_variants_source_sets_only() {
        let a = app();
        let free_debug = a.select(Some("freeDebug")).unwrap();
        let roots = a.source_roots(&free_debug);
        let sets: Vec<&str> = roots.iter().map(|r| r.split('/').nth(4).unwrap()).collect();
        assert_eq!(sets, ["main", "main", "free", "free", "debug", "debug", "freeDebug", "freeDebug"]);
        assert!(roots.contains(&"/p/app/src/free/kotlin".to_owned()));
    }

    #[test]
    fn modules_name_tasks_and_launcher() {
        let dir = tempfile::tempdir().unwrap();
        let app_dir = dir.path().join("app");
        let main = app_dir.join("src/main");
        std::fs::create_dir_all(&main).unwrap();
        std::fs::write(
            main.join("AndroidManifest.xml"),
            r#"<manifest xmlns:android="http://schemas.android.com/apk/res/android"><application>
                <!-- <activity android:name=".Old"><intent-filter><action android:name="android.intent.action.MAIN"/>
                     <category android:name="android.intent.category.LAUNCHER"/></intent-filter></activity> -->
                <activity android:name=".Settings" />
                <activity android:exported="true" android:name=".MainActivity">
                  <intent-filter><action android:name="android.intent.action.MAIN" />
                  <category android:name="android.intent.category.LAUNCHER" /></intent-filter>
                </activity></application></manifest>"#,
        )
        .unwrap();
        let mut a = app();
        a.source_sets = vec![set(&app_dir.to_string_lossy(), "main")];
        a.unit_test_tasks = Some(vec!["testPaidReleaseUnitTest".into()]);
        let lib = ReportedAndroid {
            kind: "library".into(),
            build_types: vec![bt("debug", None), bt("release", None)],
            ..ReportedAndroid::default()
        };
        let reported = vec![
            ReportedProject {
                path: ":".into(),
                dir: dir.path().to_string_lossy().into(),
                ..ReportedProject::default()
            },
            ReportedProject { path: ":app".into(), android: Some(a), ..ReportedProject::default() },
            ReportedProject { path: ":core".into(), android: Some(lib), ..ReportedProject::default() },
        ];
        let chosen = BTreeMap::from([(":app".to_owned(), "paidRelease".to_owned())]);
        let modules = modules(&reported, &chosen);
        assert_eq!(modules.len(), 2, "plain Gradle projects are not Android modules");
        let app = &modules[0];
        assert_eq!(app.selected, "paidRelease");
        assert_eq!(app.assemble_task.as_deref(), Some(":app:assemblePaidRelease"));
        assert_eq!(app.unit_test_task.as_deref(), Some(":app:testPaidReleaseUnitTest"));
        assert_eq!(app.android_test_task, None, "release is not the test build type");
        assert_eq!(app.launcher_activity.as_deref(), Some("com.example.notes.MainActivity"));
        let core = &modules[1];
        assert_eq!(core.selected, "debug");
        assert_eq!(core.android_test_task.as_deref(), Some(":core:connectedDebugAndroidTest"));
        assert_eq!(core.launcher_activity, None);
        assert_eq!(core.application_id, None);
    }

    #[test]
    fn unit_test_tasks_run_the_chosen_variant_first() {
        let lib = ReportedAndroid {
            kind: "library".into(),
            build_types: vec![bt("debug", None), bt("release", None)],
            source_sets: vec![set("/p/core", "main"), set("/p/core", "test"), set("/p/core", "testRelease")],
            ..ReportedAndroid::default()
        };
        let project = |path: &str, android: Option<ReportedAndroid>| ReportedProject {
            path: path.into(),
            dir: format!("/p{}", path.replace(':', "/")),
            android,
            ..ReportedProject::default()
        };
        let jvm = ReportedProject {
            source_sets: vec![crate::gradle::ReportedSourceSet {
                name: "test".into(),
                test: true,
                src: vec!["/p/jvm/src/test/java".into()],
                test_tasks: vec!["test".into()],
                ..Default::default()
            }],
            ..project(":jvm", None)
        };
        let mut reported = [
            project(":app", Some(app())),
            project(":bench", Some(ReportedAndroid { kind: "test".into(), ..app() })),
            project(":core", Some(lib)),
            jvm,
        ];
        let tasks = |reported: &[ReportedProject], chosen: &[(&str, &str)]| {
            let chosen = chosen.iter().map(|(m, v)| ((*m).to_owned(), (*v).to_owned())).collect();
            let mut model = GradleModel::default();
            crate::gradle::merge_reported_projects(Path::new("/p"), &mut model, reported);
            add_unit_test_tasks(Path::new("/p"), &mut model, reported, &chosen);
            model.projects.into_iter().map(|p| (p.path, p.test_tasks.unwrap())).collect::<BTreeMap<_, _>>()
        };
        let names = |tasks: &[GradleTestTask]| tasks.iter().map(|t| t.name.clone()).collect::<Vec<_>>();

        let mut marked = GradleModel::default();
        crate::gradle::merge_reported_projects(Path::new("/p"), &mut marked, &reported);
        let release = [(":app".to_owned(), "paidRelease".to_owned())].into();
        add_unit_test_tasks(Path::new("/p"), &mut marked, &reported, &release);
        let variants: BTreeMap<_, _> =
            marked.projects.iter().map(|p| (p.path.as_str(), p.android_variant.as_deref())).collect();
        assert_eq!((variants[":app"], variants[":jvm"]), (Some("paidRelease"), None));
        assert!(variants[":bench"].is_some(), "a test module is built like the others");

        let default = tasks(&reported, &[]);
        assert_eq!(names(&default[":app"]), ["testFreeDebugUnitTest", "testPaidDebugUnitTest"], "not read yet");
        assert_eq!(names(&tasks(&reported, &[(":app", "paidRelease")])[":app"])[0], "testPaidDebugUnitTest");
        for p in &mut reported {
            if let Some(a) = &mut p.android {
                a.unit_test_tasks =
                    Some(a.variants().iter().map(|v| format!("test{}UnitTest", cap(&v.name))).collect());
            }
        }
        let default = tasks(&reported, &[]);
        assert_eq!(
            names(&default[":app"]),
            ["testFreeDebugUnitTest", "testFreeReleaseUnitTest", "testPaidDebugUnitTest", "testPaidReleaseUnitTest"]
        );
        assert_eq!(names(&default[":core"]), ["testDebugUnitTest", "testReleaseUnitTest"]);
        assert!(default[":bench"].is_empty(), "a com.android.test module has no unit tests");
        assert_eq!(names(&default[":jvm"]), ["test"], "a JVM module keeps Gradle's own tasks");

        let chosen = tasks(&reported, &[(":app", "paidRelease"), (":core", "gone")]);
        let app = &chosen[":app"];
        assert_eq!(
            names(app),
            ["testPaidReleaseUnitTest", "testPaidDebugUnitTest", "testFreeReleaseUnitTest", "testFreeDebugUnitTest"]
        );
        assert_eq!(names(&chosen[":core"])[0], "testDebugUnitTest", "an unknown variant is the default one");
        let has = |task: &str, dir: &str| {
            app.iter().find(|t| t.name == task).unwrap().source_folders.iter().any(|f| f == dir)
        };
        assert!(has("testPaidReleaseUnitTest", "app/src/test/kotlin"));
        assert!(has("testPaidReleaseUnitTest", "app/src/testPaid/kotlin"));
        assert!(!has("testPaidReleaseUnitTest", "app/src/testFree/kotlin"));
        assert!(has("testFreeDebugUnitTest", "app/src/testFreeDebug/kotlin"));
        assert!(
            app.iter().all(|t| t.source_folders.iter().all(|f| !f.contains("androidTest") && !f.contains("/main/")))
        );
    }

    /// AGP 9 creates unit test tasks for the test build type only: a release variant's tests run
    /// with the debug variant of the same flavor, never with a task Gradle does not have.
    #[test]
    fn unit_test_tasks_are_the_ones_gradle_has() {
        let chosen =
            BTreeMap::from([(":app".to_owned(), "paidRelease".to_owned()), (":core".to_owned(), "release".to_owned())]);
        let tasks = |file: &str| {
            let reported = recorded(file);
            let mut model = GradleModel::default();
            crate::gradle::merge_reported_projects(Path::new("/p"), &mut model, &reported);
            add_unit_test_tasks(Path::new("/p"), &mut model, &reported, &chosen);
            let names = |path: &str| -> Vec<String> {
                let project = model.projects.iter().find(|p| p.path == path).unwrap();
                project.test_tasks.iter().flatten().map(|t| t.name.clone()).collect()
            };
            (names(":app"), names(":core"), modules(&reported, &chosen)[0].unit_test_task.clone())
        };
        let (app, core, task) = tasks("agp-9.5.txt");
        assert_eq!(app, ["testPaidDebugUnitTest", "testFreeDebugUnitTest"]);
        assert_eq!(core, ["testDebugUnitTest"]);
        assert_eq!(task, None);
        let (app, core, task) = tasks("agp-8.13.txt");
        assert_eq!(app[0], "testPaidReleaseUnitTest");
        assert_eq!(core, ["testReleaseUnitTest", "testDebugUnitTest"]);
        assert_eq!(task.as_deref(), Some(":app:testPaidReleaseUnitTest"));
    }

    #[test]
    fn launcher_activity_without_a_namespace_uses_the_manifest_package() {
        let dir = tempfile::tempdir().unwrap();
        let main = dir.path().join("src/main");
        std::fs::create_dir_all(&main).unwrap();
        let manifest = r#"<manifest xmlns:android="http://schemas.android.com/apk/res/android" package="org.old.app">
            <application><activity android:name=".Home"><intent-filter>
            <action android:name="android.intent.action.MAIN"/><category android:name="android.intent.category.LAUNCHER"/>
            </intent-filter></activity></application></manifest>"#;
        std::fs::write(main.join("AndroidManifest.xml"), manifest).unwrap();
        let a = ReportedAndroid {
            kind: "application".into(),
            build_types: vec![bt("debug", None)],
            source_sets: vec![set(&dir.path().to_string_lossy(), "main")],
            ..ReportedAndroid::default()
        };
        let debug = a.select(None).unwrap();
        assert_eq!(a.launcher_activity(&debug, None).as_deref(), Some("org.old.app.Home"));
        std::fs::write(main.join("AndroidManifest.xml"), manifest.replace(r#" package="org.old.app""#, "")).unwrap();
        let with_id = ReportedAndroid { application_id: Some("org.id".into()), ..a };
        assert_eq!(with_id.launcher_activity(&debug, None).as_deref(), Some("org.id.Home"), "the applicationId last");
    }

    #[test]
    fn launcher_activity_prefers_the_merged_manifest() {
        let dir = tempfile::tempdir().unwrap();
        let main = dir.path().join("src/main");
        std::fs::create_dir_all(&main).unwrap();
        let launcher = |name: &str| {
            format!(
                r#"<activity android:name="{name}"><intent-filter><action android:name="android.intent.action.MAIN"/>
                <category android:name="android.intent.category.LAUNCHER"/></intent-filter></activity>"#
            )
        };
        let source = format!(r#"<manifest {NS}><application>{}</application></manifest>"#, launcher("${launcherName}"));
        std::fs::write(main.join("AndroidManifest.xml"), source).unwrap();
        let a = ReportedAndroid {
            kind: "application".into(),
            namespace: Some("com.example".into()),
            build_types: vec![bt("debug", None)],
            source_sets: vec![set(&dir.path().to_string_lossy(), "main")],
            ..ReportedAndroid::default()
        };
        let debug = a.select(None).unwrap();
        let build = dir.path().join("build");
        assert_eq!(a.launcher_activity(&debug, Some(&build)), None, "an unresolved placeholder before a build");
        // As AGP 8.13 writes it: placeholders resolved, names absolute, a library's launcher merged in.
        let merged = build.join("intermediates/merged_manifest/debug/processDebugMainManifest");
        std::fs::create_dir_all(&merged).unwrap();
        let text = format!(
            r#"<manifest {NS} package="com.example.debug"><application>{}</application></manifest>"#,
            launcher("com.example.lib.Splash")
        );
        std::fs::write(merged.join("AndroidManifest.xml"), text).unwrap();
        assert_eq!(a.launcher_activity(&debug, Some(&build)).as_deref(), Some("com.example.lib.Splash"));
    }

    /// The Android namespace as a manifest declares it.
    const NS: &str = r#"xmlns:android="http://schemas.android.com/apk/res/android""#;

    /// `activities` inside a manifest's `<application>`.
    fn manifest(activities: &str) -> String {
        format!("<manifest {NS}><application>{activities}</application></manifest>")
    }

    #[test]
    fn launcher_activity_forms() {
        let alias = manifest(
            r#"<activity android:name="a.b.Real"/><activity-alias android:targetActivity="a.b.Real"
            android:name="a.b.Alias"><intent-filter><action android:name="android.intent.action.MAIN"/>
            <category android:name='android.intent.category.LAUNCHER'/></intent-filter></activity-alias>"#,
        );
        assert_eq!(launcher_in_manifest(&alias).as_deref(), Some("a.b.Alias"));
        let main_only = manifest(
            r#"<activity android:name=".A"><intent-filter><action android:name="android.intent.action.MAIN"/>
            </intent-filter></activity><activity android:name=".B"/>"#,
        );
        assert_eq!(launcher_in_manifest(&main_only), None);
        assert_eq!(launcher_in_manifest(""), None);
        let split = manifest(
            r#"<activity android:name=".A"><intent-filter><action android:name="android.intent.action.MAIN"/>
            </intent-filter><intent-filter><category android:name="android.intent.category.LAUNCHER"/>
            </intent-filter></activity>"#,
        );
        assert_eq!(launcher_in_manifest(&split), None, "MAIN and LAUNCHER in different filters");
        let quoted = format!(
            r#"<manifest {NS} label="x>y" package="a.b"><activity android:label="a>b" android:name=".Q"><intent-filter>
            <action a='>' android:name="android.intent.action.MAIN"/><category android:name="android.intent.category.LAUNCHER"/>
            </intent-filter></activity></manifest>"#
        );
        assert_eq!(launcher_in_manifest(&quoted).as_deref(), Some(".Q"), "`>` inside a value ends no tag");
        assert_eq!(manifest_package(&quoted).as_deref(), Some("a.b"));
        let spaced = manifest(
            r#"<activity android:name=".Settings"></activity ><activity android:label="Hint android:name='.Other'"
            android:name=".Home"><intent-filter><action android:name="android.intent.action.MAIN"/>
            <category android:name="android.intent.category.LAUNCHER"/></intent-filter
            ></activity>"#,
        );
        assert_eq!(
            launcher_in_manifest(&spaced).as_deref(),
            Some(".Home"),
            "`</activity >` closes; a label holds no name"
        );
        let prefixed = r#"<manifest xmlns:tools="http://schemas.android.com/tools"
            xmlns:a = 'http://schemas.android.com/apk/res/android'><activity tools:name=".T" a:name=".P"><intent-filter>
            <action a:name="android.intent.action.MAIN"/><category a:name="android.intent.category.LAUNCHER"/>
            </intent-filter></activity></manifest>"#;
        assert_eq!(launcher_in_manifest(prefixed).as_deref(), Some(".P"), "another prefix of the namespace");
        let similar = manifest(
            r#"<activity android:name=".Extra"><intent-filter><action android:name="android.intent.action.MAIN_EXTRA"/>
            <category android:name="android.intent.category.LAUNCHER"/></intent-filter></activity>
            <activity android:name=".Main"><intent-filter><action android:name="android.intent.action.MAIN"/>
            <category android:name="android.intent.category.LAUNCHER"/></intent-filter></activity>"#,
        );
        assert_eq!(launcher_in_manifest(&similar).as_deref(), Some(".Main"), "exact names only");
        let commented = manifest(
            r#"<!-- <activity android:name=".Old"><intent-filter><action android:name="android.intent.action.MAIN"/>
            <category android:name="android.intent.category.LAUNCHER"/></intent-filter></activity> -->
            <activity android:name="&#46;Main"><intent-filter><action android:name="android.intent.action.MAIN"/>
            <category android:name="android.intent.category.LAUNCHER"/></intent-filter></activity>"#,
        );
        assert_eq!(launcher_in_manifest(&commented).as_deref(), Some(".Main"), "comments skipped, entities decoded");
    }

    #[test]
    fn a_malformed_manifest_names_no_launcher() {
        let truncated = manifest(
            r#"<activity android:name=".Broken" <activity android:name=".Main"><intent-filter>
            <action android:name="android.intent.action.MAIN"/><category android:name="android.intent.category.LAUNCHER"/>
            </intent-filter></activity>"#,
        );
        assert_eq!(launcher_in_manifest(&truncated), None);
        assert_eq!(manifest_package(r#"<manifest package="a.b""#), None);
        let unbound = r#"<manifest><activity android:name=".Main"/></manifest>"#;
        assert_eq!(launcher_in_manifest(unbound), None, "an undeclared prefix");
    }

    fn recorded(name: &str) -> Vec<ReportedProject> {
        let path = Path::new(env!("CARGO_MANIFEST_DIR")).join("testdata/android").join(name);
        crate::gradle::parse_reported_projects(&std::fs::read_to_string(path).unwrap())
    }

    /// `gradle-model.gradle` output of `fixtures/android-app` with AGP 8.13 (Gradle 8.14) and
    /// AGP 9.5 (Gradle 9.9), paths rewritten to `/p`.
    #[test]
    fn real_agp_reports_give_the_same_modules() {
        for file in ["agp-8.13.txt", "agp-9.5.txt"] {
            let reported = recorded(file);
            let modules = modules(&reported, &BTreeMap::new());
            assert_eq!(modules.iter().map(|m| m.path.as_str()).collect::<Vec<_>>(), [":app", ":core"], "{file}");
            let (app, core) = (&modules[0], &modules[1]);
            assert_eq!(names(&app.variants), ["freeDebug", "freeRelease", "paidDebug", "paidRelease"], "{file}");
            assert_eq!(app.selected, "freeDebug");
            assert_eq!(app.application_id.as_deref(), Some("com.example.notes.free.debug"));
            assert_eq!(
                (app.compile_sdk.as_deref(), app.min_sdk, app.target_sdk),
                (Some("android-36"), Some(24), Some(36))
            );
            assert_eq!(app.unit_test_task.as_deref(), Some(":app:testFreeDebugUnitTest"));
            assert_eq!((core.kind.as_str(), core.selected.as_str()), ("library", "debug"));
            assert_eq!(names(&core.variants), ["debug", "release"]);

            let chosen = BTreeMap::from([(":app".to_owned(), "paidRelease".to_owned())]);
            let roots = crate::gradle::reported_source_roots(&reported, &chosen);
            let kind = |p: &str| roots.iter().find(|(d, _, _)| d == Path::new(p)).map(|(_, k, _)| *k);
            assert_eq!(kind("/p/app/src/main/kotlin"), Some(ReportedRoot::Source), "{file}");
            assert_eq!(kind("/p/app/src/paid/kotlin"), Some(ReportedRoot::Source));
            assert_eq!(kind("/p/app/src/release/res"), Some(ReportedRoot::Resources));
            assert_eq!(kind("/p/app/src/main/aidl"), Some(ReportedRoot::Source));
            assert_eq!(kind("/p/app/src/test/kotlin"), Some(ReportedRoot::Test));
            assert_eq!(kind("/p/app/src/free/kotlin"), Some(ReportedRoot::Hidden));
            assert_eq!(kind("/p/app/src/debug/kotlin"), Some(ReportedRoot::Hidden));
            assert_eq!(
                kind("/p/app/src/androidTest/kotlin"),
                Some(ReportedRoot::Hidden),
                "release is not tested on devices"
            );
            assert_eq!(kind("/p/core/src/main/kotlin"), Some(ReportedRoot::Source), "the library keeps its default");
            assert_eq!(kind("/p/core/src/androidTest/kotlin"), Some(ReportedRoot::Test));
            assert_eq!(kind("/p/app/build"), Some(ReportedRoot::Excluded));
        }
    }

    /// A Kotlin Multiplatform module with `androidTarget()` and `com.android.library`, and one with
    /// AGP's `com.android.kotlin.multiplatform.library` (AGP 8.13, Kotlin 2.3).
    #[test]
    fn real_kotlin_multiplatform_reports() {
        let reported = recorded("kmp.txt");
        let modules = modules(&reported, &BTreeMap::new());
        let shared = modules.iter().find(|m| m.path == ":shared").unwrap();
        assert_eq!((shared.kind.as_str(), shared.selected.as_str()), ("library", "debug"));
        assert_eq!(shared.compile_sdk.as_deref(), Some("android-35"));
        let single = modules.iter().find(|m| m.path == ":newkmp").unwrap();
        assert_eq!(single.kind, "kmp-library");
        assert_eq!((single.compile_sdk.as_deref(), single.min_sdk), (Some("36"), Some(26)));
        assert!(single.variants.is_empty() && single.selected.is_empty() && single.assemble_task.is_none());

        let roots = crate::gradle::reported_source_roots(&reported, &BTreeMap::new());
        let kind = |p: &str| roots.iter().find(|(d, _, _)| d == Path::new(p)).map(|(_, k, _)| *k);
        assert_eq!(kind("/p/shared/src/androidMain/kotlin"), Some(ReportedRoot::Source));
        assert_eq!(kind("/p/shared/src/androidUnitTest/kotlin"), Some(ReportedRoot::Test));
        assert_eq!(kind("/p/shared/src/androidInstrumentedTest/kotlin"), Some(ReportedRoot::Test));
    }

    #[test]
    fn platform_folder_names() {
        assert_eq!(platform_dir("android-36"), "android-36");
        assert_eq!(platform_dir("35"), "android-35");
        assert_eq!(platform_dir("android-36.1"), "android-36.1");
    }
}
