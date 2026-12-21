//! Pure-Rust JVM `.class` bytecode scanner for Jetpack Compose `@Preview` discovery.
//!
//! Discovers `@Preview` / Multipreview entries in-process without spawning a JVM worker:
//! - Parses JVM class files directly (constant pool, `SourceFile`, `LineNumberTable`,
//!   `RuntimeVisibleAnnotations`, `RuntimeInvisibleAnnotations`, and parameter annotations)
//! - Expands repeatable `@Preview` (`@Preview$Container`) and built-in/custom Multipreview
//!   meta-annotations across `class_dirs` and `classpath` directories / `.jar` archives
//! - Extracts `@file:JvmName` FQCN, constant `@Preview` arguments, `@PreviewParameter`,
//!   and `@PreviewWrapper` metadata.

use crate::compose::{ComposePreviewItem, parse_kotlin_package};
use ide_core::IdeResult;
use std::collections::{HashMap, HashSet};
use std::fs::{self, File};
use std::io::Read;
use std::path::{Path, PathBuf};
use zip::ZipArchive;

const CLASS_MAGIC: u32 = 0xCAFE_BABE;
const ACC_BRIDGE: u16 = 0x0040;
const ACC_SYNTHETIC: u16 = 0x1000;
const ACC_ANNOTATION: u16 = 0x2000;

// Android Configuration.UI_MODE_NIGHT_MASK / UI_MODE_NIGHT_YES
const UI_MODE_NIGHT_MASK: i32 = 0x30;
const UI_MODE_NIGHT_YES: i32 = 0x20;

const COMPOSABLE_DESCRIPTOR: &str = "Landroidx/compose/runtime/Composable;";
const PREVIEW_WRAPPER_DESCRIPTOR: &str = "Landroidx/compose/ui/tooling/preview/PreviewWrapper;";

fn is_preview_descriptor(desc: &str) -> bool {
    matches!(
        desc,
        "Landroidx/compose/ui/tooling/preview/Preview;" | "Lorg/jetbrains/compose/ui/tooling/preview/Preview;"
    )
}

fn is_preview_container_descriptor(desc: &str) -> bool {
    matches!(
        desc,
        "Landroidx/compose/ui/tooling/preview/Preview$Container;"
            | "Lorg/jetbrains/compose/ui/tooling/preview/Preview$Container;"
    )
}

fn is_preview_parameter_descriptor(desc: &str) -> bool {
    matches!(
        desc,
        "Landroidx/compose/ui/tooling/preview/PreviewParameter;"
            | "Lorg/jetbrains/compose/ui/tooling/preview/PreviewParameter;"
    )
}

fn is_ignored_annotation_descriptor(desc: &str) -> bool {
    desc.starts_with("Ljava/")
        || desc.starts_with("Lkotlin/")
        || desc.starts_with("Landroidx/compose/runtime/")
        || desc.starts_with("Lorg/jetbrains/annotations/")
        || is_preview_parameter_descriptor(desc)
        || desc == PREVIEW_WRAPPER_DESCRIPTOR
}

#[derive(Clone, Debug)]
struct PreviewSpec {
    name: String,
    group: String,
    api_level: i32,
    width_dp: Option<u32>,
    height_dp: Option<u32>,
    locale: String,
    font_scale: f32,
    show_system_ui: bool,
    show_background: bool,
    background_color: Option<String>,
    ui_mode: i32,
    night: bool,
    device: String,
    wallpaper: i32,
}

impl Default for PreviewSpec {
    fn default() -> Self {
        Self {
            name: String::new(),
            group: String::new(),
            api_level: -1,
            width_dp: None,
            height_dp: None,
            locale: String::new(),
            font_scale: 1.0,
            show_system_ui: false,
            show_background: false,
            background_color: None,
            ui_mode: 0,
            night: false,
            device: String::new(),
            wallpaper: -1,
        }
    }
}

#[derive(Clone, Debug)]
enum AnnotationValue {
    Int(i32),
    Long(i64),
    Float(f32),
    Double(f64),
    Bool(bool),
    String(String),
    Enum(String),
    Class(String),
    Annotation(RawAnnotation),
    Array(Vec<AnnotationValue>),
}

impl AnnotationValue {
    fn as_i32(&self) -> Option<i32> {
        match *self {
            Self::Int(v) => Some(v),
            Self::Long(v) => Some(v as i32),
            Self::Float(v) => Some(v as i32),
            Self::Double(v) => Some(v as i32),
            _ => None,
        }
    }

    fn as_i64(&self) -> Option<i64> {
        match *self {
            Self::Long(v) => Some(v),
            Self::Int(v) => Some(i64::from(v)),
            Self::Float(v) => Some(v as i64),
            Self::Double(v) => Some(v as i64),
            _ => None,
        }
    }

    fn as_f32(&self) -> Option<f32> {
        match *self {
            Self::Float(v) => Some(v),
            Self::Double(v) => Some(v as f32),
            Self::Int(v) => Some(v as f32),
            Self::Long(v) => Some(v as f32),
            _ => None,
        }
    }

    fn as_str(&self) -> Option<&str> {
        match self {
            Self::String(s) | Self::Enum(s) => Some(s.as_str()),
            _ => None,
        }
    }
}

#[derive(Clone, Debug)]
struct RawAnnotation {
    descriptor: String,
    values: Vec<(String, AnnotationValue)>,
}

impl RawAnnotation {
    fn get(&self, key: &str) -> Option<&AnnotationValue> {
        self.values.iter().rev().find(|(k, _)| k == key).map(|(_, v)| v)
    }
}

#[derive(Debug, Default)]
struct ScannedMethod {
    name: String,
    access: u16,
    composable: bool,
    first_line: i32,
    annotations: Vec<RawAnnotation>,
    preview_wrapper_provider: Option<String>,
    parameter_provider: Option<String>,
    parameter_limit: Option<i32>,
    parameter_provider_count: u32,
}

#[derive(Debug, Default)]
struct ScannedClass {
    internal_name: Option<String>,
    source_file: Option<String>,
    access: u16,
    class_annotations: Vec<RawAnnotation>,
    methods: Vec<ScannedMethod>,
}

/// Scans compiled `.class` files in `class_dirs` (with `classpath` for Multipreview
/// meta-annotation lookup) and returns all matching Jetpack Compose `@Preview` entries.
pub fn scan_compose_previews(
    class_dirs: &[PathBuf],
    classpath: &[PathBuf],
    source_file: Option<&Path>,
    expected_package: Option<&str>,
) -> IdeResult<Vec<ComposePreviewItem>> {
    let target_file_name = source_file.and_then(|p| p.file_name()).and_then(|n| n.to_str());
    let mut target_package = normalize_package(expected_package);
    if target_package.is_none()
        && let Some(src) = source_file
        && let Ok(text) = fs::read_to_string(src)
    {
        target_package = parse_kotlin_package(&text);
    }

    let existing_class_dirs: Vec<PathBuf> = class_dirs.iter().filter(|d| d.is_dir()).cloned().collect();
    if existing_class_dirs.is_empty() {
        return Ok(Vec::new());
    }

    let mut lookup_entries = existing_class_dirs.clone();
    let mut seen: HashSet<PathBuf> = existing_class_dirs.iter().cloned().collect();
    for entry in classpath {
        if entry.exists() && seen.insert(entry.clone()) {
            lookup_entries.push(entry.clone());
        }
    }

    let mut lookup = ClassBytecodeLookup::new(lookup_entries);
    let mut meta_cache: HashMap<String, Vec<PreviewSpec>> = HashMap::new();
    let mut seen_classes: HashSet<String> = HashSet::new();
    let mut results = Vec::new();

    for class_dir in &existing_class_dirs {
        let mut class_files = Vec::new();
        collect_class_files(class_dir, &mut class_files);
        class_files.sort();

        for class_file in class_files {
            let Some(file_name) = class_file.file_name().and_then(|n| n.to_str()) else {
                continue;
            };
            if file_name == "R.class" || file_name.starts_with("R$") || file_name == "BuildConfig.class" {
                continue;
            }
            let Ok(bytes) = fs::read(&class_file) else {
                continue;
            };
            let Some(scanned) = parse_class(&bytes, false) else {
                continue;
            };
            let Some(internal_name) = scanned.internal_name.as_deref() else {
                continue;
            };
            if !seen_classes.insert(internal_name.to_owned()) {
                continue;
            }
            if (scanned.access & ACC_ANNOTATION) != 0 {
                continue;
            }
            if let Some(expected_file) = target_file_name {
                if scanned.source_file.as_deref() != Some(expected_file) {
                    continue;
                }
                if let Some(expected_pkg) = target_package.as_deref() {
                    let class_pkg = package_of_internal_name(internal_name);
                    if expected_pkg != class_pkg {
                        continue;
                    }
                }
            }

            let fqcn = internal_name.replace('/', ".");
            for method in &scanned.methods {
                if should_skip_method(method) {
                    continue;
                }
                let specs = expand_method_previews(&method.annotations, &mut lookup, &mut meta_cache);
                if specs.is_empty() {
                    continue;
                }
                for (idx, spec) in specs.iter().enumerate() {
                    let id = format!("{fqcn}#{}#{idx}", method.name);
                    let display_name = format_display_name(&method.name, &spec.name, idx, specs.len());
                    results.push(ComposePreviewItem {
                        id,
                        fqcn: fqcn.clone(),
                        method: method.name.clone(),
                        display_name,
                        name: spec.name.clone(),
                        group: spec.group.clone(),
                        api_level: spec.api_level,
                        width_dp: spec.width_dp,
                        height_dp: spec.height_dp,
                        locale: spec.locale.clone(),
                        font_scale: spec.font_scale,
                        show_system_ui: spec.show_system_ui,
                        show_background: spec.show_background,
                        background_color: spec.background_color.clone(),
                        ui_mode: spec.ui_mode,
                        night: spec.night,
                        device: spec.device.clone(),
                        wallpaper: spec.wallpaper,
                        preview_wrapper_provider: method.preview_wrapper_provider.clone(),
                        parameter_provider: method.parameter_provider.clone(),
                        parameter_limit: method.parameter_limit,
                        parameter_count: method.parameter_provider_count,
                        source_file: scanned.source_file.clone(),
                        line_number: method.first_line,
                    });
                }
            }
        }
    }

    results.sort_by(|a, b| {
        let la = if a.line_number > 0 { a.line_number } else { i32::MAX };
        let lb = if b.line_number > 0 { b.line_number } else { i32::MAX };
        la.cmp(&lb)
            .then_with(|| a.fqcn.cmp(&b.fqcn))
            .then_with(|| a.method.cmp(&b.method))
            .then_with(|| a.id.cmp(&b.id))
    });

    Ok(results)
}

fn collect_class_files(dir: &Path, out: &mut Vec<PathBuf>) {
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        if path.is_dir() {
            collect_class_files(&path, out);
        } else if path.extension().is_some_and(|e| e == "class") {
            out.push(path);
        }
    }
}

fn should_skip_method(method: &ScannedMethod) -> bool {
    if (method.access & (ACC_SYNTHETIC | ACC_BRIDGE)) != 0 {
        return true;
    }
    if method.name == "<init>" || method.name == "<clinit>" {
        return true;
    }
    if method.name.ends_with("$default") || method.name.contains("$lambda") {
        return true;
    }
    !method.composable
}

fn format_display_name(method: &str, preview_name: &str, index: usize, total: usize) -> String {
    let trimmed = preview_name.trim();
    if !trimmed.is_empty() {
        return format!("{method} \u{2014} {trimmed}");
    }
    if total > 1 {
        return format!("{method} ({})", index + 1);
    }
    method.to_owned()
}

fn expand_method_previews(
    annotations: &[RawAnnotation],
    lookup: &mut ClassBytecodeLookup,
    meta_cache: &mut HashMap<String, Vec<PreviewSpec>>,
) -> Vec<PreviewSpec> {
    let mut out = Vec::new();
    let mut visiting = HashSet::new();
    for ann in annotations {
        expand_annotation(ann, lookup, meta_cache, &mut visiting, &mut out);
    }
    out
}

fn expand_annotation(
    ann: &RawAnnotation,
    lookup: &mut ClassBytecodeLookup,
    meta_cache: &mut HashMap<String, Vec<PreviewSpec>>,
    visiting: &mut HashSet<String>,
    out: &mut Vec<PreviewSpec>,
) {
    if is_preview_descriptor(&ann.descriptor) {
        out.push(to_preview_spec(ann));
        return;
    }
    if is_preview_container_descriptor(&ann.descriptor) {
        if let Some(AnnotationValue::Array(items)) = ann.get("value") {
            for item in items {
                if let AnnotationValue::Annotation(nested) = item {
                    expand_annotation(nested, lookup, meta_cache, visiting, out);
                }
            }
        }
        return;
    }
    if is_ignored_annotation_descriptor(&ann.descriptor) {
        return;
    }
    // Repeatable custom Multipreview container (e.g. Lpkg/MyPreview$Container;).
    if ann.descriptor.ends_with("$Container;")
        && let Some(AnnotationValue::Array(items)) = ann.get("value")
    {
        let mut expanded_nested = false;
        for item in items {
            if let AnnotationValue::Annotation(nested) = item {
                expand_annotation(nested, lookup, meta_cache, visiting, out);
                expanded_nested = true;
            }
        }
        if expanded_nested {
            return;
        }
    }

    if let Some(cached) = meta_cache.get(&ann.descriptor) {
        out.extend(cached.iter().cloned());
        return;
    }
    if !visiting.insert(ann.descriptor.clone()) {
        return;
    }
    let mut expanded = Vec::new();
    if let Some(internal) = descriptor_to_internal_name(&ann.descriptor)
        && let Some(bytes) = lookup.find_class_bytes(internal)
        && let Some(ann_class) = parse_class(&bytes, true)
    {
        for meta in &ann_class.class_annotations {
            expand_annotation(meta, lookup, meta_cache, visiting, &mut expanded);
        }
    }
    visiting.remove(&ann.descriptor);
    meta_cache.insert(ann.descriptor.clone(), expanded.clone());
    out.extend(expanded);
}

fn descriptor_to_internal_name(desc: &str) -> Option<&str> {
    desc.strip_prefix('L')?.strip_suffix(';')
}

fn descriptor_to_class_name(desc: &str) -> String {
    if let Some(internal) = descriptor_to_internal_name(desc) {
        internal.replace('/', ".")
    } else {
        desc.replace('/', ".")
    }
}

fn to_preview_spec(ann: &RawAnnotation) -> PreviewSpec {
    let mut spec = PreviewSpec::default();
    if let Some(s) = ann.get("name").and_then(AnnotationValue::as_str) {
        spec.name = s.to_owned();
    }
    if let Some(s) = ann.get("group").and_then(AnnotationValue::as_str) {
        spec.group = s.to_owned();
    }
    if let Some(n) = ann.get("apiLevel").and_then(AnnotationValue::as_i32) {
        spec.api_level = n;
    }
    if let Some(n) = ann.get("widthDp").and_then(AnnotationValue::as_i32)
        && n > 0
    {
        spec.width_dp = Some(n as u32);
    }
    if let Some(n) = ann.get("heightDp").and_then(AnnotationValue::as_i32)
        && n > 0
    {
        spec.height_dp = Some(n as u32);
    }
    if let Some(s) = ann.get("locale").and_then(AnnotationValue::as_str) {
        spec.locale = s.to_owned();
    }
    if let Some(f) = ann.get("fontScale").and_then(AnnotationValue::as_f32)
        && f > 0.0
    {
        spec.font_scale = f;
    }
    if let Some(AnnotationValue::Bool(b)) = ann.get("showSystemUi") {
        spec.show_system_ui = *b;
    }
    if let Some(AnnotationValue::Bool(b)) = ann.get("showBackground") {
        spec.show_background = *b;
    }
    if let Some(raw) = ann.get("backgroundColor").and_then(AnnotationValue::as_i64)
        && raw != 0
    {
        spec.background_color = Some(format_background_color(raw));
    }
    if let Some(n) = ann.get("uiMode").and_then(AnnotationValue::as_i32) {
        spec.ui_mode = n;
        spec.night = (n & UI_MODE_NIGHT_MASK) == UI_MODE_NIGHT_YES;
    }
    if let Some(s) = ann.get("device").and_then(AnnotationValue::as_str) {
        spec.device = s.to_owned();
    }
    if let Some(n) = ann.get("wallpaper").and_then(AnnotationValue::as_i32) {
        spec.wallpaper = n;
    }
    spec
}

pub fn format_background_color(raw: i64) -> String {
    let mut unsigned = (raw as u64) & 0xFFFF_FFFF;
    if (unsigned & 0xFF00_0000) == 0 {
        unsigned |= 0xFF00_0000;
    }
    format!("#{unsigned:08X}")
}

fn normalize_package(pkg: Option<&str>) -> Option<String> {
    let raw = pkg?;
    Some(raw.trim().replace('`', ""))
}

fn package_of_internal_name(internal_name: &str) -> String {
    match internal_name.rfind('/') {
        Some(pos) if pos > 0 => internal_name[..pos].replace('/', "."),
        _ => String::new(),
    }
}

// ---------------------------------------------------------------------------
// Classpath bytecode lookup (dirs + jars)
// ---------------------------------------------------------------------------

struct ClassBytecodeLookup {
    dirs: Vec<PathBuf>,
    jar_paths: Vec<PathBuf>,
    jars: Vec<Option<ZipArchive<File>>>,
    cache: HashMap<String, Option<Vec<u8>>>,
}

impl ClassBytecodeLookup {
    fn new(entries: Vec<PathBuf>) -> Self {
        let mut dirs = Vec::new();
        let mut jar_paths = Vec::new();
        for entry in entries {
            if entry.is_dir() {
                dirs.push(entry);
            } else if entry.is_file() && entry.extension().is_some_and(|e| e.eq_ignore_ascii_case("jar")) {
                jar_paths.push(entry);
            }
        }
        let jars = (0..jar_paths.len()).map(|_| None).collect();
        Self { dirs, jar_paths, jars, cache: HashMap::new() }
    }

    fn find_class_bytes(&mut self, internal_name: &str) -> Option<Vec<u8>> {
        if let Some(cached) = self.cache.get(internal_name) {
            return cached.clone();
        }
        let rel = format!("{internal_name}.class");
        for dir in &self.dirs {
            let candidate = dir.join(&rel);
            if candidate.is_file()
                && let Ok(bytes) = fs::read(&candidate)
            {
                self.cache.insert(internal_name.to_owned(), Some(bytes.clone()));
                return Some(bytes);
            }
        }
        for idx in 0..self.jar_paths.len() {
            if self.jars[idx].is_none() {
                if let Ok(file) = File::open(&self.jar_paths[idx])
                    && let Ok(archive) = ZipArchive::new(file)
                {
                    self.jars[idx] = Some(archive);
                } else {
                    continue;
                }
            }
            if let Some(archive) = self.jars[idx].as_mut()
                && let Ok(mut entry) = archive.by_name(&rel)
            {
                let mut buf = Vec::with_capacity(entry.size().min(1024 * 1024) as usize);
                if entry.read_to_end(&mut buf).is_ok() {
                    self.cache.insert(internal_name.to_owned(), Some(buf.clone()));
                    return Some(buf);
                }
            }
        }
        self.cache.insert(internal_name.to_owned(), None);
        None
    }
}

// ---------------------------------------------------------------------------
// Minimal zero-dependency JVM classfile parser (JVMS §4)
// ---------------------------------------------------------------------------

#[derive(Clone, Debug)]
enum CpEntry {
    Empty,
    Utf8(String),
    Int(i32),
    Float(f32),
    Long(i64),
    Double(f64),
    Class(u16),
    Other,
}

struct ByteReader<'a> {
    data: &'a [u8],
    pos: usize,
}

impl<'a> ByteReader<'a> {
    fn new(data: &'a [u8]) -> Self {
        Self { data, pos: 0 }
    }

    fn read_u8(&mut self) -> Option<u8> {
        let b = *self.data.get(self.pos)?;
        self.pos += 1;
        Some(b)
    }

    fn read_u16(&mut self) -> Option<u16> {
        let slice = self.data.get(self.pos..self.pos + 2)?;
        self.pos += 2;
        Some(u16::from_be_bytes([slice[0], slice[1]]))
    }

    fn read_u32(&mut self) -> Option<u32> {
        let slice = self.data.get(self.pos..self.pos + 4)?;
        self.pos += 4;
        Some(u32::from_be_bytes([slice[0], slice[1], slice[2], slice[3]]))
    }

    fn read_i32(&mut self) -> Option<i32> {
        self.read_u32().map(|v| v as i32)
    }

    fn read_i64(&mut self) -> Option<i64> {
        let slice = self.data.get(self.pos..self.pos + 8)?;
        self.pos += 8;
        Some(i64::from_be_bytes([slice[0], slice[1], slice[2], slice[3], slice[4], slice[5], slice[6], slice[7]]))
    }

    fn read_bytes(&mut self, len: usize) -> Option<&'a [u8]> {
        let end = self.pos.checked_add(len)?;
        let slice = self.data.get(self.pos..end)?;
        self.pos = end;
        Some(slice)
    }

    fn skip(&mut self, len: usize) -> Option<()> {
        let end = self.pos.checked_add(len)?;
        if end > self.data.len() {
            return None;
        }
        self.pos = end;
        Some(())
    }
}

fn cp_utf8(cp: &[CpEntry], idx: u16) -> Option<&str> {
    match cp.get(idx as usize)? {
        CpEntry::Utf8(s) => Some(s.as_str()),
        _ => None,
    }
}

fn cp_class_name(cp: &[CpEntry], idx: u16) -> Option<&str> {
    match cp.get(idx as usize)? {
        CpEntry::Class(name_idx) => cp_utf8(cp, *name_idx),
        _ => None,
    }
}

fn decode_mutf8(bytes: &[u8]) -> String {
    if let Ok(s) = std::str::from_utf8(bytes)
        && !bytes.contains(&0xC0)
    {
        return s.to_owned();
    }
    let mut units = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        let b0 = bytes[i];
        if b0 < 0x80 {
            units.push(u16::from(b0));
            i += 1;
        } else if (b0 & 0xE0) == 0xC0 && i + 1 < bytes.len() {
            let b1 = bytes[i + 1];
            units.push((u16::from(b0 & 0x1F) << 6) | u16::from(b1 & 0x3F));
            i += 2;
        } else if (b0 & 0xF0) == 0xE0 && i + 2 < bytes.len() {
            let b1 = bytes[i + 1];
            let b2 = bytes[i + 2];
            units.push((u16::from(b0 & 0x0F) << 12) | (u16::from(b1 & 0x3F) << 6) | u16::from(b2 & 0x3F));
            i += 3;
        } else {
            units.push(0xFFFD);
            i += 1;
        }
    }
    String::from_utf16_lossy(&units)
}

fn parse_class(bytes: &[u8], annotations_only: bool) -> Option<ScannedClass> {
    let mut r = ByteReader::new(bytes);
    if r.read_u32()? != CLASS_MAGIC {
        return None;
    }
    let _minor = r.read_u16()?;
    let _major = r.read_u16()?;

    let cp_count = r.read_u16()? as usize;
    if cp_count == 0 {
        return None;
    }
    let mut cp = vec![CpEntry::Empty; cp_count];
    let mut idx = 1usize;
    while idx < cp_count {
        let tag = r.read_u8()?;
        match tag {
            1 => {
                let len = r.read_u16()? as usize;
                let raw = r.read_bytes(len)?;
                cp[idx] = CpEntry::Utf8(decode_mutf8(raw));
                idx += 1;
            }
            3 => {
                cp[idx] = CpEntry::Int(r.read_i32()?);
                idx += 1;
            }
            4 => {
                cp[idx] = CpEntry::Float(f32::from_bits(r.read_u32()?));
                idx += 1;
            }
            5 => {
                cp[idx] = CpEntry::Long(r.read_i64()?);
                idx += 2;
            }
            6 => {
                cp[idx] = CpEntry::Double(f64::from_bits(r.read_i64()? as u64));
                idx += 2;
            }
            7 => {
                cp[idx] = CpEntry::Class(r.read_u16()?);
                idx += 1;
            }
            9 | 10 | 11 | 12 | 17 | 18 => {
                r.skip(4)?;
                cp[idx] = CpEntry::Other;
                idx += 1;
            }
            15 => {
                r.skip(3)?;
                cp[idx] = CpEntry::Other;
                idx += 1;
            }
            8 | 16 | 19 | 20 => {
                r.skip(2)?;
                cp[idx] = CpEntry::Other;
                idx += 1;
            }
            _ => return None,
        }
    }

    let access = r.read_u16()?;
    let this_class = r.read_u16()?;
    let _super_class = r.read_u16()?;
    let mut scanned = ScannedClass {
        internal_name: cp_class_name(&cp, this_class).map(str::to_owned),
        access,
        ..ScannedClass::default()
    };

    let interfaces_count = r.read_u16()? as usize;
    r.skip(interfaces_count.checked_mul(2)?)?;

    // Skip fields.
    let fields_count = r.read_u16()? as usize;
    for _ in 0..fields_count {
        r.skip(6)?;
        skip_attributes(&mut r)?;
    }

    // Parse or skip methods.
    let methods_count = r.read_u16()? as usize;
    for _ in 0..methods_count {
        let m_access = r.read_u16()?;
        let name_idx = r.read_u16()?;
        let _desc_idx = r.read_u16()?;
        if annotations_only {
            skip_attributes(&mut r)?;
            continue;
        }
        let mut method = ScannedMethod {
            name: cp_utf8(&cp, name_idx).unwrap_or_default().to_owned(),
            access: m_access,
            first_line: -1,
            ..ScannedMethod::default()
        };
        let attrs_count = r.read_u16()? as usize;
        for _ in 0..attrs_count {
            let attr_name_idx = r.read_u16()?;
            let attr_len = r.read_u32()? as usize;
            let attr_bytes = r.read_bytes(attr_len)?;
            let attr_name = cp_utf8(&cp, attr_name_idx).unwrap_or_default();
            match attr_name {
                "RuntimeVisibleAnnotations" | "RuntimeInvisibleAnnotations" => {
                    if let Some(anns) = parse_annotations_attr(attr_bytes, &cp) {
                        for ann in anns {
                            if ann.descriptor == COMPOSABLE_DESCRIPTOR {
                                method.composable = true;
                            } else if ann.descriptor == PREVIEW_WRAPPER_DESCRIPTOR {
                                if let Some(AnnotationValue::Class(cls)) = ann.get("wrapper") {
                                    method.preview_wrapper_provider = Some(cls.clone());
                                }
                            } else {
                                method.annotations.push(ann);
                            }
                        }
                    }
                }
                "RuntimeVisibleParameterAnnotations" | "RuntimeInvisibleParameterAnnotations" => {
                    parse_parameter_annotations_attr(attr_bytes, &cp, &mut method);
                }
                "Code" => {
                    if let Some(line) = parse_first_line_from_code_attr(attr_bytes, &cp)
                        && (method.first_line < 0 || line < method.first_line)
                    {
                        method.first_line = line;
                    }
                }
                _ => {}
            }
        }
        scanned.methods.push(method);
    }

    // Class attributes.
    let class_attrs_count = r.read_u16()? as usize;
    for _ in 0..class_attrs_count {
        let attr_name_idx = r.read_u16()?;
        let attr_len = r.read_u32()? as usize;
        let attr_bytes = r.read_bytes(attr_len)?;
        let attr_name = cp_utf8(&cp, attr_name_idx).unwrap_or_default();
        match attr_name {
            "SourceFile" if !annotations_only && attr_bytes.len() >= 2 => {
                let sf_idx = u16::from_be_bytes([attr_bytes[0], attr_bytes[1]]);
                scanned.source_file = cp_utf8(&cp, sf_idx).map(str::to_owned);
            }
            "RuntimeVisibleAnnotations" | "RuntimeInvisibleAnnotations" => {
                if let Some(anns) = parse_annotations_attr(attr_bytes, &cp) {
                    scanned.class_annotations.extend(anns);
                }
            }
            _ => {}
        }
    }

    Some(scanned)
}

fn skip_attributes(r: &mut ByteReader<'_>) -> Option<()> {
    let count = r.read_u16()? as usize;
    for _ in 0..count {
        r.skip(2)?;
        let len = r.read_u32()? as usize;
        r.skip(len)?;
    }
    Some(())
}

fn parse_annotations_attr(data: &[u8], cp: &[CpEntry]) -> Option<Vec<RawAnnotation>> {
    let mut r = ByteReader::new(data);
    let count = r.read_u16()? as usize;
    let mut out = Vec::with_capacity(count);
    for _ in 0..count {
        out.push(parse_annotation(&mut r, cp)?);
    }
    Some(out)
}

fn parse_parameter_annotations_attr(data: &[u8], cp: &[CpEntry], method: &mut ScannedMethod) {
    let mut r = ByteReader::new(data);
    let Some(num_params) = r.read_u8() else {
        return;
    };
    for _ in 0..num_params {
        let Some(num_anns) = r.read_u16() else {
            return;
        };
        for _ in 0..num_anns {
            let Some(ann) = parse_annotation(&mut r, cp) else {
                return;
            };
            if !is_preview_parameter_descriptor(&ann.descriptor) {
                continue;
            }
            method.parameter_provider_count = method.parameter_provider_count.saturating_add(1);
            if method.parameter_provider.is_none() {
                if let Some(AnnotationValue::Class(cls)) = ann.get("provider") {
                    method.parameter_provider = Some(cls.clone());
                }
                if let Some(limit) = ann.get("limit").and_then(AnnotationValue::as_i32) {
                    method.parameter_limit = Some(limit);
                }
            }
        }
    }
}

fn parse_annotation(r: &mut ByteReader<'_>, cp: &[CpEntry]) -> Option<RawAnnotation> {
    let type_idx = r.read_u16()?;
    let descriptor = cp_utf8(cp, type_idx)?.to_owned();
    let num_pairs = r.read_u16()? as usize;
    let mut values = Vec::with_capacity(num_pairs);
    for _ in 0..num_pairs {
        let name_idx = r.read_u16()?;
        let name = cp_utf8(cp, name_idx)?.to_owned();
        let val = parse_element_value(r, cp)?;
        values.push((name, val));
    }
    Some(RawAnnotation { descriptor, values })
}

fn parse_element_value(r: &mut ByteReader<'_>, cp: &[CpEntry]) -> Option<AnnotationValue> {
    let tag = r.read_u8()?;
    match tag {
        b'B' | b'C' | b'I' | b'S' => {
            let idx = r.read_u16()? as usize;
            match cp.get(idx)? {
                CpEntry::Int(v) => Some(AnnotationValue::Int(*v)),
                _ => Some(AnnotationValue::Int(0)),
            }
        }
        b'Z' => {
            let idx = r.read_u16()? as usize;
            match cp.get(idx)? {
                CpEntry::Int(v) => Some(AnnotationValue::Bool(*v != 0)),
                _ => Some(AnnotationValue::Bool(false)),
            }
        }
        b'J' => {
            let idx = r.read_u16()? as usize;
            match cp.get(idx)? {
                CpEntry::Long(v) => Some(AnnotationValue::Long(*v)),
                _ => Some(AnnotationValue::Long(0)),
            }
        }
        b'F' => {
            let idx = r.read_u16()? as usize;
            match cp.get(idx)? {
                CpEntry::Float(v) => Some(AnnotationValue::Float(*v)),
                _ => Some(AnnotationValue::Float(0.0)),
            }
        }
        b'D' => {
            let idx = r.read_u16()? as usize;
            match cp.get(idx)? {
                CpEntry::Double(v) => Some(AnnotationValue::Double(*v)),
                _ => Some(AnnotationValue::Double(0.0)),
            }
        }
        b's' => {
            let idx = r.read_u16()?;
            Some(AnnotationValue::String(cp_utf8(cp, idx)?.to_owned()))
        }
        b'e' => {
            let _type_name_idx = r.read_u16()?;
            let const_name_idx = r.read_u16()?;
            Some(AnnotationValue::Enum(cp_utf8(cp, const_name_idx)?.to_owned()))
        }
        b'c' => {
            let class_info_idx = r.read_u16()?;
            let raw = cp_utf8(cp, class_info_idx)?;
            Some(AnnotationValue::Class(descriptor_to_class_name(raw)))
        }
        b'@' => Some(AnnotationValue::Annotation(parse_annotation(r, cp)?)),
        b'[' => {
            let num_values = r.read_u16()? as usize;
            let mut items = Vec::with_capacity(num_values);
            for _ in 0..num_values {
                items.push(parse_element_value(r, cp)?);
            }
            Some(AnnotationValue::Array(items))
        }
        _ => None,
    }
}

fn parse_first_line_from_code_attr(data: &[u8], cp: &[CpEntry]) -> Option<i32> {
    let mut r = ByteReader::new(data);
    r.skip(4)?; // max_stack, max_locals
    let code_len = r.read_u32()? as usize;
    r.skip(code_len)?;
    let ex_len = r.read_u16()? as usize;
    r.skip(ex_len.checked_mul(8)?)?;
    let attrs_count = r.read_u16()? as usize;
    let mut best: Option<i32> = None;
    for _ in 0..attrs_count {
        let attr_name_idx = r.read_u16()?;
        let attr_len = r.read_u32()? as usize;
        let attr_bytes = r.read_bytes(attr_len)?;
        if cp_utf8(cp, attr_name_idx) == Some("LineNumberTable") {
            let mut lr = ByteReader::new(attr_bytes);
            let entries = lr.read_u16()? as usize;
            for _ in 0..entries {
                let _start_pc = lr.read_u16()?;
                let line = i32::from(lr.read_u16()?);
                if line > 0 {
                    best = Some(match best {
                        Some(cur) => cur.min(line),
                        None => line,
                    });
                }
            }
        }
    }
    best
}

#[cfg(test)]
mod tests {
    use super::*;

    struct ClassBuilder {
        cp: Vec<Vec<u8>>,
    }

    impl ClassBuilder {
        fn new() -> Self {
            Self { cp: Vec::new() }
        }

        fn add_utf8(&mut self, s: &str) -> u16 {
            let mut e = Vec::with_capacity(3 + s.len());
            e.push(1);
            e.extend_from_slice(&(s.len() as u16).to_be_bytes());
            e.extend_from_slice(s.as_bytes());
            self.cp.push(e);
            self.cp.len() as u16
        }

        fn add_int(&mut self, v: i32) -> u16 {
            let mut e = Vec::with_capacity(5);
            e.push(3);
            e.extend_from_slice(&v.to_be_bytes());
            self.cp.push(e);
            self.cp.len() as u16
        }

        fn add_class(&mut self, internal: &str) -> u16 {
            let name_idx = self.add_utf8(internal);
            let mut e = Vec::with_capacity(3);
            e.push(7);
            e.extend_from_slice(&name_idx.to_be_bytes());
            self.cp.push(e);
            self.cp.len() as u16
        }

        fn finish(
            self,
            access: u16,
            this_class: u16,
            super_class: u16,
            methods: &[Vec<u8>],
            class_attrs: &[Vec<u8>],
        ) -> Vec<u8> {
            let mut out = Vec::new();
            out.extend_from_slice(&CLASS_MAGIC.to_be_bytes());
            out.extend_from_slice(&0u16.to_be_bytes());
            out.extend_from_slice(&65u16.to_be_bytes());
            out.extend_from_slice(&((self.cp.len() + 1) as u16).to_be_bytes());
            for entry in &self.cp {
                out.extend_from_slice(entry);
            }
            out.extend_from_slice(&access.to_be_bytes());
            out.extend_from_slice(&this_class.to_be_bytes());
            out.extend_from_slice(&super_class.to_be_bytes());
            out.extend_from_slice(&0u16.to_be_bytes()); // interfaces
            out.extend_from_slice(&0u16.to_be_bytes()); // fields
            out.extend_from_slice(&(methods.len() as u16).to_be_bytes());
            for m in methods {
                out.extend_from_slice(m);
            }
            out.extend_from_slice(&(class_attrs.len() as u16).to_be_bytes());
            for a in class_attrs {
                out.extend_from_slice(a);
            }
            out
        }
    }

    fn attr(name_idx: u16, payload: &[u8]) -> Vec<u8> {
        let mut out = Vec::with_capacity(6 + payload.len());
        out.extend_from_slice(&name_idx.to_be_bytes());
        out.extend_from_slice(&(payload.len() as u32).to_be_bytes());
        out.extend_from_slice(payload);
        out
    }

    #[test]
    fn formats_background_color_with_opaque_alpha_fallback() {
        assert_eq!(format_background_color(0x00112233), "#FF112233");
        assert_eq!(format_background_color(0x80112233), "#80112233");
    }

    #[test]
    fn scans_preview_annotation_and_line_number_without_jvm() {
        let tmp = tempfile::tempdir().unwrap();
        let pkg_dir = tmp.path().join("com").join("example");
        fs::create_dir_all(&pkg_dir).unwrap();

        let mut b = ClassBuilder::new();
        let this_cls = b.add_class("com/example/GreetingKt");
        let super_cls = b.add_class("java/lang/Object");
        let method_name = b.add_utf8("GreetingPreview");
        let method_desc = b.add_utf8("()V");
        let rva_name = b.add_utf8("RuntimeVisibleAnnotations");
        let code_name = b.add_utf8("Code");
        let lnt_name = b.add_utf8("LineNumberTable");
        let sf_name = b.add_utf8("SourceFile");
        let sf_val = b.add_utf8("Greeting.kt");
        let composable_desc = b.add_utf8(COMPOSABLE_DESCRIPTOR);
        let preview_desc = b.add_utf8("Landroidx/compose/ui/tooling/preview/Preview;");
        let k_name = b.add_utf8("name");
        let v_name = b.add_utf8("Dark Card");
        let k_ui_mode = b.add_utf8("uiMode");
        let v_ui_mode = b.add_int(0x20);
        let k_width = b.add_utf8("widthDp");
        let v_width = b.add_int(360);

        let mut anns_payload = Vec::new();
        anns_payload.extend_from_slice(&2u16.to_be_bytes());
        // @Composable
        anns_payload.extend_from_slice(&composable_desc.to_be_bytes());
        anns_payload.extend_from_slice(&0u16.to_be_bytes());
        // @Preview(name = "Dark Card", uiMode = 0x20, widthDp = 360)
        anns_payload.extend_from_slice(&preview_desc.to_be_bytes());
        anns_payload.extend_from_slice(&3u16.to_be_bytes());
        anns_payload.extend_from_slice(&k_name.to_be_bytes());
        anns_payload.push(b's');
        anns_payload.extend_from_slice(&v_name.to_be_bytes());
        anns_payload.extend_from_slice(&k_ui_mode.to_be_bytes());
        anns_payload.push(b'I');
        anns_payload.extend_from_slice(&v_ui_mode.to_be_bytes());
        anns_payload.extend_from_slice(&k_width.to_be_bytes());
        anns_payload.push(b'I');
        anns_payload.extend_from_slice(&v_width.to_be_bytes());

        let mut lnt_payload = Vec::new();
        lnt_payload.extend_from_slice(&1u16.to_be_bytes());
        lnt_payload.extend_from_slice(&0u16.to_be_bytes());
        lnt_payload.extend_from_slice(&42u16.to_be_bytes());
        let lnt_attr = attr(lnt_name, &lnt_payload);

        let mut code_payload = Vec::new();
        code_payload.extend_from_slice(&0u16.to_be_bytes()); // max_stack
        code_payload.extend_from_slice(&0u16.to_be_bytes()); // max_locals
        code_payload.extend_from_slice(&1u32.to_be_bytes()); // code_length
        code_payload.push(0xB1); // return
        code_payload.extend_from_slice(&0u16.to_be_bytes()); // exception_table
        code_payload.extend_from_slice(&1u16.to_be_bytes()); // attrs
        code_payload.extend_from_slice(&lnt_attr);

        let mut method = Vec::new();
        method.extend_from_slice(&0x0009u16.to_be_bytes()); // public static
        method.extend_from_slice(&method_name.to_be_bytes());
        method.extend_from_slice(&method_desc.to_be_bytes());
        method.extend_from_slice(&2u16.to_be_bytes());
        method.extend_from_slice(&attr(rva_name, &anns_payload));
        method.extend_from_slice(&attr(code_name, &code_payload));

        let sf_attr = attr(sf_name, &sf_val.to_be_bytes());
        let class_bytes = b.finish(0x0021, this_cls, super_cls, &[method], &[sf_attr]);
        fs::write(pkg_dir.join("GreetingKt.class"), class_bytes).unwrap();

        let previews = scan_compose_previews(
            &[tmp.path().to_path_buf()],
            &[],
            Some(Path::new("Greeting.kt")),
            Some("com.example"),
        )
        .unwrap();
        assert_eq!(previews.len(), 1);
        let p = &previews[0];
        assert_eq!(p.fqcn, "com.example.GreetingKt");
        assert_eq!(p.method, "GreetingPreview");
        assert_eq!(p.display_name, "GreetingPreview \u{2014} Dark Card");
        assert!(p.night);
        assert_eq!(p.width_dp, Some(360));
        assert_eq!(p.line_number, 42);
    }

    #[test]
    fn earlier_overlay_class_dir_shadows_duplicate_class_in_later_dir() {
        fn build_greeting_class(preview_name: &str, width_dp: i32) -> Vec<u8> {
            let mut b = ClassBuilder::new();
            let this_cls = b.add_class("com/example/GreetingKt");
            let super_cls = b.add_class("java/lang/Object");
            let method_name = b.add_utf8("GreetingPreview");
            let method_desc = b.add_utf8("()V");
            let rva_name = b.add_utf8("RuntimeVisibleAnnotations");
            let sf_name = b.add_utf8("SourceFile");
            let sf_val = b.add_utf8("Greeting.kt");
            let composable_desc = b.add_utf8(COMPOSABLE_DESCRIPTOR);
            let preview_desc = b.add_utf8("Landroidx/compose/ui/tooling/preview/Preview;");
            let k_name = b.add_utf8("name");
            let v_name = b.add_utf8(preview_name);
            let k_width = b.add_utf8("widthDp");
            let v_width = b.add_int(width_dp);

            let mut anns_payload = Vec::new();
            anns_payload.extend_from_slice(&2u16.to_be_bytes());
            anns_payload.extend_from_slice(&composable_desc.to_be_bytes());
            anns_payload.extend_from_slice(&0u16.to_be_bytes());
            anns_payload.extend_from_slice(&preview_desc.to_be_bytes());
            anns_payload.extend_from_slice(&2u16.to_be_bytes());
            anns_payload.extend_from_slice(&k_name.to_be_bytes());
            anns_payload.push(b's');
            anns_payload.extend_from_slice(&v_name.to_be_bytes());
            anns_payload.extend_from_slice(&k_width.to_be_bytes());
            anns_payload.push(b'I');
            anns_payload.extend_from_slice(&v_width.to_be_bytes());

            let mut method = Vec::new();
            method.extend_from_slice(&0x0009u16.to_be_bytes());
            method.extend_from_slice(&method_name.to_be_bytes());
            method.extend_from_slice(&method_desc.to_be_bytes());
            method.extend_from_slice(&1u16.to_be_bytes());
            method.extend_from_slice(&attr(rva_name, &anns_payload));

            let sf_attr = attr(sf_name, &sf_val.to_be_bytes());
            b.finish(0x0021, this_cls, super_cls, &[method], &[sf_attr])
        }

        let tmp = tempfile::tempdir().unwrap();
        let overlay = tmp.path().join("overlay");
        let base = tmp.path().join("base");
        fs::create_dir_all(overlay.join("com/example")).unwrap();
        fs::create_dir_all(base.join("com/example")).unwrap();
        fs::write(overlay.join("com/example/GreetingKt.class"), build_greeting_class("Fresh Overlay", 412)).unwrap();
        fs::write(base.join("com/example/GreetingKt.class"), build_greeting_class("Stale Base", 320)).unwrap();

        let previews =
            scan_compose_previews(&[overlay, base], &[], Some(Path::new("Greeting.kt")), Some("com.example")).unwrap();
        assert_eq!(previews.len(), 1);
        assert_eq!(previews[0].name, "Fresh Overlay");
        assert_eq!(previews[0].width_dp, Some(412));
    }
}
