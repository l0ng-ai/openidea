//! The `projectGenerators` extension point: New Project generators contributed by
//! plugins in the same TOML format as OpenIDEA's built-in `generators/<id>.toml`.
//!
//! ```toml
//! [[contributes.projectGenerators]]
//! path = "generators/liferay.toml"
//! ```
//!
//! Generators appear in **Welcome › New Project** and **File › New Project** as soon
//! as the plugin is enabled (even before any project is open). Any literal program
//! referenced by `requires`, `steps`, or `after` derives a `process:<program>`
//! capability, matching `languages` and `runDetectors`.

use ide_extension::{Capability, Disposable, ExtensionPoint, Package, Placement, Prepared, check_relative, decode};
use serde::Deserialize;
use std::path::PathBuf;

pub const POINT_ID: &str = "projectGenerators";
const MAX_GENERATOR_BYTES: u64 = 256 << 10;

#[derive(Clone, Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct Decl {
    path: PathBuf,
}

pub struct ProjectGeneratorsPoint;

impl ExtensionPoint for ProjectGeneratorsPoint {
    fn id(&self) -> &'static str {
        POINT_ID
    }

    fn placement(&self) -> Placement {
        Placement::Workspace
    }

    fn prepare(&self, pkg: &Package, decl: toml::Value) -> Result<Prepared, String> {
        let d: Decl = decode(POINT_ID, decl)?;
        check_relative(&d.path, "path")?;
        if d.path.extension().and_then(|e| e.to_str()) != Some("toml") {
            return Err(format!("project generator {:?}: expected a `.toml` file", d.path));
        }
        let source = pkg.read_text(&d.path)?;
        if source.len() as u64 > MAX_GENERATOR_BYTES {
            return Err(format!("project generator {:?}: larger than 256 KiB", d.path));
        }
        let mut parsed = ide_scaffold::parse_plugin_generator(&source)
            .map_err(|e| format!("project generator {:?}: {e}", d.path))?;

        let icon_file = if parsed.icon().ends_with(".svg") {
            let icon_path = PathBuf::from(parsed.icon());
            let svg = super::icons::read_icon(pkg, &icon_path, super::icons::MAX_SVG)?;
            parsed.set_icon_svg(svg);
            Some(icon_path)
        } else {
            None
        };

        let key = parsed.id().to_owned();
        let label = format!("project generator `{key}`");
        let plugin_id = pkg.id().to_owned();
        let mut caps: Vec<Capability> = parsed.programs().iter().map(|p| Capability::Process(p.clone())).collect();
        for host in parsed.remote_hosts() {
            let cap: Capability = format!("net:{host}")
                .parse()
                .map_err(|e| format!("project generator {:?}: invalid remote host {host:?}: {e}", d.path))?;
            caps.push(cap);
        }

        let mut prepared = Prepared::new(label, move || {
            let seq = ide_scaffold::register_plugin_generator(&plugin_id, parsed);
            Ok(Disposable::new(move || ide_scaffold::unregister_plugin_generator(seq)))
        })
        .key(key)
        .file(d.path);

        if let Some(icon_path) = icon_file {
            prepared = prepared.file(icon_path);
        }

        for cap in caps {
            prepared = prepared.capability(cap);
        }

        Ok(prepared)
    }
}
