//! What the incremental build needs from a class file (JVMS §4): its name, supertypes, the
//! classes its constant pool refers to, and fingerprints of its API and of its compile-time
//! constants. Bounds-checked: a malformed file is `None`, never a panic.
use std::collections::{BTreeMap, BTreeSet};

/// A class file, as the dependency graph and the API diff see it.
#[derive(Clone, Debug, PartialEq)]
pub struct ClassFile {
    /// Internal name (`com/acme/Order$Line`).
    pub name: String,
    pub super_name: Option<String>,
    pub interfaces: Vec<String>,
    /// Classes named in the constant pool: references, descriptors, signatures, annotation types.
    pub refs: BTreeSet<String>,
    /// What other classes compile against: non-private, non-synthetic members and their
    /// signatures, supertypes, nested classes, permitted subclasses, record components.
    pub api: u64,
    /// The compile-time constants (`static final` fields with a `ConstantValue`), which javac
    /// copies into the classes that use them: a change can't be traced through references.
    /// Field name → fingerprint of its type, access and value.
    pub constants: BTreeMap<String, u64>,
    pub mapping: Option<Mapping>,
}

/// How JPA maps a class, by its own annotations.
#[derive(Clone, Copy, Debug, serde::Deserialize, serde::Serialize, PartialEq)]
pub enum Mapping {
    /// `@Embeddable` or `@MappedSuperclass`: whether its fields or getters are mapped depends on
    /// the entities that use it.
    Shared,
    /// `@Entity`, with a fingerprint of what decides that for the classes it uses.
    Entity(u64),
    /// `@StaticMetamodel`: a class a metamodel generator wrote.
    Metamodel,
}

const ACC_PRIVATE: u16 = 0x0002;
const ACC_SYNTHETIC: u16 = 0x1000;

struct Bytes<'a> {
    data: &'a [u8],
    pos: usize,
}

impl<'a> Bytes<'a> {
    fn take(&mut self, n: usize) -> Option<&'a [u8]> {
        let end = self.pos.checked_add(n)?;
        let slice = self.data.get(self.pos..end)?;
        self.pos = end;
        Some(slice)
    }
    fn u1(&mut self) -> Option<u8> {
        Some(self.take(1)?[0])
    }
    fn u2(&mut self) -> Option<u16> {
        let b = self.take(2)?;
        Some(u16::from_be_bytes([b[0], b[1]]))
    }
    fn u4(&mut self) -> Option<u32> {
        let b = self.take(4)?;
        Some(u32::from_be_bytes([b[0], b[1], b[2], b[3]]))
    }
}

#[derive(Clone, Debug)]
enum Entry {
    Empty,
    Utf8(String),
    Class(u16),
    String(u16),
    /// Integer, float, long, double: the raw bytes.
    Number(Vec<u8>),
    NameAndType(u16),
    MethodType(u16),
    Other,
}

struct Pool(Vec<Entry>);

impl Pool {
    fn utf8(&self, index: u16) -> Option<&str> {
        match self.0.get(index as usize)? {
            Entry::Utf8(s) => Some(s),
            _ => None,
        }
    }
    fn class(&self, index: u16) -> Option<&str> {
        match self.0.get(index as usize)? {
            Entry::Class(name) => self.utf8(*name),
            _ => None,
        }
    }
    /// A `ConstantValue`'s value, as bytes.
    fn constant(&self, index: u16) -> Option<Vec<u8>> {
        match self.0.get(index as usize)? {
            Entry::Number(bytes) => Some(bytes.clone()),
            Entry::String(utf8) => Some(self.utf8(*utf8)?.as_bytes().to_vec()),
            _ => None,
        }
    }
}

/// FNV-1a: stable across Rust versions, so recorded fingerprints stay comparable.
#[derive(Clone, Copy)]
struct Fnv(u64);

impl Fnv {
    fn new() -> Self {
        Fnv(0xcbf2_9ce4_8422_2325)
    }
    fn bytes(&mut self, bytes: &[u8]) {
        for b in bytes {
            self.0 = (self.0 ^ u64::from(*b)).wrapping_mul(0x100_0000_01b3);
        }
        // A separator, so `ab`+`c` and `a`+`bc` differ.
        self.0 = (self.0 ^ 0xff).wrapping_mul(0x100_0000_01b3);
    }
    fn str(&mut self, s: &str) {
        self.bytes(s.as_bytes());
    }
    fn u16(&mut self, v: u16) {
        self.bytes(&v.to_be_bytes());
    }
}

/// Adds the class names a descriptor or signature mentions (`Lcom/acme/Order<Lx/Y;>;`).
fn descriptor_refs(text: &str, out: &mut BTreeSet<String>) {
    let bytes = text.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'L'
            && (i == 0
                || matches!(
                    bytes[i - 1],
                    b'(' | b')'
                        | b'['
                        | b';'
                        | b'<'
                        | b'>'
                        | b'+'
                        | b'-'
                        | b':'
                        | b'*'
                        | b'I'
                        | b'J'
                        | b'Z'
                        | b'B'
                        | b'C'
                        | b'S'
                        | b'F'
                        | b'D'
                        | b'V'
                        | b'^'
                ))
        {
            let start = i + 1;
            let mut end = start;
            while end < bytes.len() && !matches!(bytes[end], b';' | b'<' | b'.') {
                end += 1;
            }
            if end < bytes.len() && end > start {
                let name = &text[start..end];
                if name.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'/' | b'$' | b'_') || b >= 0x80) {
                    out.insert(name.to_owned());
                }
            }
            i = end;
        } else {
            i += 1;
        }
    }
}

fn class_ref(name: &str, out: &mut BTreeSet<String>) {
    if name.starts_with('[') {
        descriptor_refs(name, out);
    } else {
        out.insert(name.to_owned());
    }
}

struct Member {
    access: u16,
    name: String,
    descriptor: String,
    /// Fingerprint of the attributes that are part of the API.
    extra: u64,
    constant: Option<Vec<u8>>,
    /// Whether it is a JPA identifier (`@Id`, `@EmbeddedId`).
    id: bool,
}

/// The JPA annotations among those of a `Runtime*Annotations` attribute, by name
/// (`Entity`, `metamodel/StaticMetamodel`), with a fingerprint of their values.
fn persistence_annotations<'a>(body: &[u8], pool: &'a Pool) -> Vec<(&'a str, u64)> {
    let mut b = Bytes { data: body, pos: 0 };
    let mut out = Vec::new();
    for _ in 0..b.u2().unwrap_or(0) {
        let at = b.pos;
        let mut h = Fnv::new();
        if annotation(&mut b, pool, &mut BTreeSet::new(), &mut h).is_none() {
            break;
        }
        let name = (Bytes { data: body, pos: at }).u2().and_then(|i| pool.utf8(i)).and_then(|ty| {
            ["Ljavax/persistence/", "Ljakarta/persistence/"].iter().find_map(|p| ty.strip_prefix(p))?.strip_suffix(';')
        });
        out.extend(name.map(|name| (name, h.0)));
    }
    out
}

fn attributes(r: &mut Bytes, pool: &Pool, mut on: impl FnMut(&str, &[u8])) -> Option<()> {
    let count = r.u2()?;
    for _ in 0..count {
        let name = pool.utf8(r.u2()?)?.to_owned();
        let len = r.u4()? as usize;
        let body = r.take(len)?;
        on(&name, body);
    }
    Some(())
}

fn members(r: &mut Bytes, pool: &Pool, refs: &mut BTreeSet<String>) -> Option<Vec<Member>> {
    let count = r.u2()?;
    let mut out = Vec::with_capacity(count as usize);
    for _ in 0..count {
        let access = r.u2()?;
        let name = pool.utf8(r.u2()?)?.to_owned();
        let descriptor = pool.utf8(r.u2()?)?.to_owned();
        descriptor_refs(&descriptor, refs);
        let mut extra = Fnv::new();
        let mut constant = None;
        let mut id = false;
        attributes(r, pool, |attr, body| {
            let mut b = Bytes { data: body, pos: 0 };
            match attr {
                "Signature" => {
                    if let Some(sig) = b.u2().and_then(|i| pool.utf8(i)) {
                        descriptor_refs(sig, refs);
                        extra.str("S");
                        extra.str(sig);
                    }
                }
                "ConstantValue" => constant = b.u2().and_then(|i| pool.constant(i)),
                "Exceptions" => {
                    let mut names: Vec<&str> = Vec::new();
                    if let Some(n) = b.u2() {
                        for _ in 0..n {
                            if let Some(c) = b.u2().and_then(|i| pool.class(i)) {
                                names.push(c);
                            }
                        }
                    }
                    names.sort_unstable();
                    extra.str("E");
                    for n in names {
                        extra.str(n);
                    }
                }
                // An annotation element's default value is compiled into its uses.
                "AnnotationDefault" => {
                    extra.str("D");
                    element_value(&mut b, pool, refs, &mut extra);
                }
                "RuntimeVisibleAnnotations" => {
                    id |= persistence_annotations(body, pool).iter().any(|(n, _)| matches!(*n, "Id" | "EmbeddedId"));
                }
                _ => {}
            }
        })?;
        out.push(Member { access, name, descriptor, extra: extra.0, constant, id });
    }
    Some(out)
}

fn read_pool(r: &mut Bytes<'_>) -> Option<Pool> {
    if r.u4()? != 0xCAFE_BABE {
        return None;
    }
    r.u2()?;
    r.u2()?;
    let count = r.u2()?;
    let mut entries = vec![Entry::Empty];
    let mut i = 1;
    while i < count {
        let tag = r.u1()?;
        let entry = match tag {
            1 => {
                let len = r.u2()? as usize;
                Entry::Utf8(simd_cesu8::mutf8::decode_lossy(r.take(len)?).into_owned())
            }
            3 | 4 => Entry::Number(r.take(4)?.to_vec()),
            5 | 6 => Entry::Number(r.take(8)?.to_vec()),
            7 => Entry::Class(r.u2()?),
            8 => Entry::String(r.u2()?),
            9..=11 => {
                r.take(4)?;
                Entry::Other
            }
            12 => {
                r.u2()?;
                Entry::NameAndType(r.u2()?)
            }
            15 => {
                r.take(3)?;
                Entry::Other
            }
            16 => Entry::MethodType(r.u2()?),
            17 | 18 => {
                r.take(4)?;
                Entry::Other
            }
            19 | 20 => {
                r.take(2)?;
                Entry::Other
            }
            _ => return None,
        };
        let wide = matches!(tag, 5 | 6);
        entries.push(entry);
        i += 1;
        if wide {
            if i == count {
                return None;
            }
            entries.push(Entry::Empty);
            i += 1;
        }
    }
    Some(Pool(entries))
}

/// Reads the internal class name (e.g. `com/acme/Order$Line`) from `this_class`.
pub fn class_file_name(data: &[u8]) -> Option<String> {
    let mut r = Bytes { data, pos: 0 };
    let pool = read_pool(&mut r)?;
    r.u2()?; // access_flags
    Some(pool.class(r.u2()?)?.to_owned())
}

/// The access flags and the internal name of the superclass (`None` for `java/lang/Object`).
pub fn class_file_header(data: &[u8]) -> Option<(u16, Option<String>)> {
    let mut r = Bytes { data, pos: 0 };
    let pool = read_pool(&mut r)?;
    let access = r.u2()?;
    r.u2()?; // this_class
    Some((access, pool.class(r.u2()?).map(str::to_owned)))
}

/// The source a class file names (`SourceFile`), under the folders of its package:
/// `com/acme/Order.java` for `com/acme/Order$Line`.
pub fn class_file_source(data: &[u8]) -> Option<String> {
    let mut r = Bytes { data, pos: 0 };
    let pool = read_pool(&mut r)?;
    r.u2()?; // access_flags
    let name = pool.class(r.u2()?)?;
    r.u2()?; // super_class
    for _ in 0..r.u2()? {
        r.u2()?;
    }
    let mut refs = BTreeSet::new();
    members(&mut r, &pool, &mut refs)?;
    members(&mut r, &pool, &mut refs)?;
    let mut source = None;
    attributes(&mut r, &pool, |attr, body| {
        if attr == "SourceFile" {
            source = (Bytes { data: body, pos: 0 }).u2().and_then(|i| pool.utf8(i));
        }
    })?;
    let package = name.rfind('/').map_or("", |at| &name[..=at]);
    Some(format!("{package}{}", source?))
}

/// The `access_flags` of a class file (JVMS §4.1), without parsing the rest of
/// the file. `None` for a malformed or non-class file.
pub fn class_file_access(data: &[u8]) -> Option<u16> {
    let mut r = Bytes { data, pos: 0 };
    let _pool = read_pool(&mut r)?;
    r.u2()
}

/// A compile-time constant: the value of a `static final` field's `ConstantValue`.
#[derive(Clone, Debug, PartialEq)]
pub enum ConstantValue {
    String(String),
    /// `int`, `long`, `short`, `byte`.
    Integer(i64),
    /// `float`, `double`.
    Float(f64),
    Boolean(bool),
    Char(char),
}

const ACC_STATIC: u16 = 0x0008;

/// The compile-time constants of a class file (static fields with a `ConstantValue`), in
/// declaration order; `None` when it isn't a well-formed class file.
pub fn constant_fields(data: &[u8]) -> Option<Vec<(String, ConstantValue)>> {
    let mut r = Bytes { data, pos: 0 };
    let pool = read_pool(&mut r)?;
    r.take(6)?; // access_flags, this_class, super_class
    let interfaces = r.u2()?;
    r.take(2 * interfaces as usize)?;
    let mut refs = BTreeSet::new();
    let fields = members(&mut r, &pool, &mut refs)?;
    Some(
        fields
            .into_iter()
            .filter(|f| f.access & ACC_STATIC != 0)
            .filter_map(|f| {
                let bytes = f.constant?;
                let int = || Some(i64::from(i32::from_be_bytes(bytes.as_slice().try_into().ok()?)));
                let value = match f.descriptor.as_str() {
                    "Ljava/lang/String;" => ConstantValue::String(String::from_utf8(bytes).ok()?),
                    "I" | "S" | "B" => ConstantValue::Integer(int()?),
                    "J" => ConstantValue::Integer(i64::from_be_bytes(bytes.as_slice().try_into().ok()?)),
                    "Z" => ConstantValue::Boolean(int()? != 0),
                    "C" => ConstantValue::Char(char::from_u32(u32::try_from(int()?).ok()?)?),
                    "F" => ConstantValue::Float(f64::from(f32::from_be_bytes(bytes.as_slice().try_into().ok()?))),
                    "D" => ConstantValue::Float(f64::from_be_bytes(bytes.as_slice().try_into().ok()?)),
                    _ => return None,
                };
                Some((f.name, value))
            })
            .collect(),
    )
}

/// A value of an annotation element, as the class file stores it.
#[derive(Clone, Debug, PartialEq)]
pub enum ElementValue {
    String(String),
    Integer(i64),
    Float(f64),
    Boolean(bool),
    Char(char),
    Enum { ty: String, name: String },
    Class(String),
    Annotation(AnnotationUse),
    Array(Vec<ElementValue>),
}

/// An annotation applied in a class or member attribute.
#[derive(Clone, Debug, PartialEq)]
pub struct AnnotationUse {
    /// Dot-separated type name (`org.springframework.web.bind.annotation.RequestMapping`).
    pub ty: String,
    pub values: Vec<(String, ElementValue)>,
}

/// One element (method) of an annotation declaration.
#[derive(Clone, Debug, PartialEq)]
pub struct AnnotationMember {
    pub name: String,
    /// Java type name (`java.lang.String[]`, `org.springframework...RequestMethod[]`).
    pub ty: String,
    pub default: Option<ElementValue>,
    pub annotations: Vec<AnnotationUse>,
}

/// An annotation declaration (`@interface`) with its meta-annotations and elements.
#[derive(Clone, Debug, PartialEq)]
pub struct AnnotationDecl {
    pub name: String,
    pub annotations: Vec<AnnotationUse>,
    pub members: Vec<AnnotationMember>,
}

const ACC_ANNOTATION: u16 = 0x2000;

/// Java type name of a method descriptor's return type (`()[Ljava/lang/String;` → `java.lang.String[]`).
fn method_return_type(desc: &str) -> String {
    desc.rfind(')').map_or_else(|| descriptor_type(desc), |at| descriptor_type(&desc[at + 1..]))
}

/// Java type name of a field descriptor (`Ljava/lang/String;` → `java.lang.String`,
/// `[Lfoo/Bar;` → `foo.Bar[]`).
fn descriptor_type(desc: &str) -> String {
    let mut rest = desc;
    let mut dims = 0;
    while let Some(after) = rest.strip_prefix('[') {
        dims += 1;
        rest = after;
    }
    let base = match rest {
        "B" => "byte".to_owned(),
        "C" => "char".to_owned(),
        "D" => "double".to_owned(),
        "F" => "float".to_owned(),
        "I" => "int".to_owned(),
        "J" => "long".to_owned(),
        "S" => "short".to_owned(),
        "Z" => "boolean".to_owned(),
        "V" => "void".to_owned(),
        other => other.strip_prefix('L').and_then(|s| s.strip_suffix(';')).unwrap_or(other).replace('/', "."),
    };
    format!("{base}{}", "[]".repeat(dims))
}

/// The value of a constant-pool numeric entry, decoded by the element value tag.
fn numeric_value(pool: &Pool, index: u16, tag: u8) -> Option<ElementValue> {
    let bytes = pool.constant(index)?;
    let i32v = || -> Option<i64> { Some(i64::from(i32::from_be_bytes(bytes.as_slice().try_into().ok()?))) };
    let i64v = || -> Option<i64> { Some(i64::from_be_bytes(bytes.as_slice().try_into().ok()?)) };
    let f32v = || -> Option<f64> { Some(f64::from(f32::from_be_bytes(bytes.as_slice().try_into().ok()?))) };
    let f64v = || -> Option<f64> { Some(f64::from_be_bytes(bytes.as_slice().try_into().ok()?)) };
    Some(match tag {
        b'B' | b'I' | b'S' => ElementValue::Integer(i32v()?),
        b'J' => ElementValue::Integer(i64v()?),
        b'F' => ElementValue::Float(f32v()?),
        b'D' => ElementValue::Float(f64v()?),
        b'Z' => ElementValue::Boolean(i32v()? != 0),
        b'C' => ElementValue::Char(char::from_u32(u32::try_from(i32v()?).ok()?)?),
        _ => return None,
    })
}

fn read_element_value(r: &mut Bytes, pool: &Pool) -> Option<ElementValue> {
    let tag = r.u1()?;
    match tag {
        b'B' | b'C' | b'D' | b'F' | b'I' | b'J' | b'S' | b'Z' => numeric_value(pool, r.u2()?, tag),
        b's' => Some(ElementValue::String(pool.utf8(r.u2()?)?.to_owned())),
        b'e' => {
            let ty = descriptor_type(pool.utf8(r.u2()?)?);
            let name = pool.utf8(r.u2()?)?.to_owned();
            Some(ElementValue::Enum { ty, name })
        }
        b'c' => Some(ElementValue::Class(descriptor_type(pool.utf8(r.u2()?)?))),
        b'@' => Some(ElementValue::Annotation(read_annotation_use(r, pool)?)),
        b'[' => {
            let count = r.u2()? as usize;
            let mut items = Vec::with_capacity(count.min(1024));
            for _ in 0..count {
                items.push(read_element_value(r, pool)?);
            }
            Some(ElementValue::Array(items))
        }
        _ => None,
    }
}

fn read_annotation_use(r: &mut Bytes, pool: &Pool) -> Option<AnnotationUse> {
    let ty = descriptor_type(pool.utf8(r.u2()?)?);
    let count = r.u2()? as usize;
    let mut values = Vec::with_capacity(count.min(256));
    for _ in 0..count {
        let name = pool.utf8(r.u2()?)?.to_owned();
        values.push((name, read_element_value(r, pool)?));
    }
    Some(AnnotationUse { ty, values })
}

fn read_annotations(body: &[u8], pool: &Pool) -> Option<Vec<AnnotationUse>> {
    let mut r = Bytes { data: body, pos: 0 };
    let count = r.u2()? as usize;
    let mut out = Vec::with_capacity(count.min(256));
    for _ in 0..count {
        out.push(read_annotation_use(&mut r, pool)?);
    }
    Some(out)
}

/// The declaration of annotation class `data`, or `None` when it isn't an annotation
/// class (or not a well-formed class file).
pub fn annotation_decl(data: &[u8]) -> Option<AnnotationDecl> {
    let mut r = Bytes { data, pos: 0 };
    let pool = read_pool(&mut r)?;
    let access = r.u2()?;
    if access & ACC_ANNOTATION == 0 {
        return None;
    }
    let name = pool.class(r.u2()?)?.replace('/', ".");
    r.u2()?; // super_class
    for _ in 0..r.u2()? {
        r.u2()?; // interfaces
    }
    let mut refs = BTreeSet::new();
    let _fields = members(&mut r, &pool, &mut refs)?;
    let method_count = r.u2()? as usize;
    let mut members_out = Vec::with_capacity(method_count.min(256));
    for _ in 0..method_count {
        let _access = r.u2()?;
        let member_name = pool.utf8(r.u2()?)?.to_owned();
        let descriptor = pool.utf8(r.u2()?)?.to_owned();
        let mut annotations = Vec::new();
        let mut default = None;
        for _ in 0..r.u2()? {
            let attr = pool.utf8(r.u2()?)?.to_owned();
            let len = r.u4()? as usize;
            let body = r.take(len)?;
            match attr.as_str() {
                "RuntimeVisibleAnnotations" | "RuntimeInvisibleAnnotations" => {
                    annotations = read_annotations(body, &pool)?;
                }
                "AnnotationDefault" => {
                    default = Some(read_element_value(&mut Bytes { data: body, pos: 0 }, &pool)?);
                }
                _ => {}
            }
        }
        members_out.push(AnnotationMember {
            name: member_name,
            ty: method_return_type(&descriptor),
            default,
            annotations,
        });
    }
    let mut annotations = Vec::new();
    for _ in 0..r.u2()? {
        let attr = pool.utf8(r.u2()?)?.to_owned();
        let len = r.u4()? as usize;
        let body = r.take(len)?;
        if attr == "RuntimeVisibleAnnotations" || attr == "RuntimeInvisibleAnnotations" {
            annotations = read_annotations(body, &pool)?;
        }
    }
    Some(AnnotationDecl { name, annotations, members: members_out })
}

/// Parses a class file; `None` when it isn't a well-formed one.
pub fn parse(data: &[u8]) -> Option<ClassFile> {
    let mut r = Bytes { data, pos: 0 };
    let pool = read_pool(&mut r)?;
    let mut refs = BTreeSet::new();
    for entry in &pool.0 {
        match entry {
            Entry::Class(name) => class_ref(pool.utf8(*name)?, &mut refs),
            Entry::NameAndType(descriptor) | Entry::MethodType(descriptor) => {
                descriptor_refs(pool.utf8(*descriptor)?, &mut refs)
            }
            _ => {}
        }
    }
    let access = r.u2()?;
    let name = pool.class(r.u2()?)?.to_owned();
    let super_index = r.u2()?;
    let super_name = if super_index == 0 { None } else { Some(pool.class(super_index)?.to_owned()) };
    let mut interfaces = Vec::new();
    for _ in 0..r.u2()? {
        interfaces.push(pool.class(r.u2()?)?.to_owned());
    }
    let fields = members(&mut r, &pool, &mut refs)?;
    let methods = members(&mut r, &pool, &mut refs)?;

    let mut api = Fnv::new();
    // ACC_SUPER and ACC_SYNTHETIC say nothing about what compiles against the class.
    api.u16(access & !(0x0020 | ACC_SYNTHETIC));
    api.str(&name);
    api.str(super_name.as_deref().unwrap_or(""));
    let mut sorted = interfaces.clone();
    sorted.sort();
    for i in &sorted {
        api.str(i);
    }
    let mut class_attrs: Vec<(String, u64)> = Vec::new();
    let mut persistence = Vec::new();
    attributes(&mut r, &pool, |attr, body| {
        let mut b = Bytes { data: body, pos: 0 };
        let mut h = Fnv::new();
        match attr {
            "Signature" => {
                if let Some(sig) = b.u2().and_then(|i| pool.utf8(i)) {
                    descriptor_refs(sig, &mut refs);
                    h.str(sig);
                }
            }
            "PermittedSubclasses" => {
                let mut names = Vec::new();
                for _ in 0..b.u2().unwrap_or(0) {
                    if let Some(c) = b.u2().and_then(|i| pool.class(i)) {
                        names.push(c.to_owned());
                    }
                }
                names.sort();
                names.iter().for_each(|n| h.str(n));
            }
            "Record" => {
                for _ in 0..b.u2().unwrap_or(0) {
                    let (Some(n), Some(d)) = (b.u2().and_then(|i| pool.utf8(i)), b.u2().and_then(|i| pool.utf8(i)))
                    else {
                        break;
                    };
                    h.str(n);
                    h.str(d);
                    let mut component = |attr: &str, body: &[u8]| {
                        if attr == "Signature"
                            && let Some(sig) = (Bytes { data: body, pos: 0 }).u2().and_then(|i| pool.utf8(i))
                        {
                            h.str(sig);
                        }
                    };
                    if attributes(&mut b, &pool, &mut component).is_none() {
                        break;
                    }
                }
            }
            // Nested classes this class declares, and their access.
            "InnerClasses" => {
                let mut nested = Vec::new();
                for _ in 0..b.u2().unwrap_or(0) {
                    let (Some(inner), Some(outer), Some(_), Some(flags)) = (b.u2(), b.u2(), b.u2(), b.u2()) else {
                        break;
                    };
                    let inner = pool.class(inner).unwrap_or("");
                    if outer != 0 && pool.class(outer) == Some(name.as_str()) && flags & ACC_PRIVATE == 0 {
                        nested.push(format!("{inner}:{flags}"));
                    }
                }
                nested.sort();
                nested.iter().for_each(|n| h.str(n));
            }
            "RuntimeVisibleAnnotations" | "RuntimeInvisibleAnnotations" => {
                // Annotation types are dependencies; their values aren't API.
                annotation_types(body, &pool, &mut refs);
                persistence.extend(persistence_annotations(body, &pool));
                return;
            }
            _ => return,
        }
        class_attrs.push((attr.to_owned(), h.0));
    })?;
    class_attrs.sort();
    for (attr, h) in &class_attrs {
        api.str(attr);
        api.bytes(&h.to_be_bytes());
    }
    let mut constants = BTreeMap::new();
    let mut api_members: Vec<(u8, &str, &str, u16, u64)> = Vec::new();
    for (kind, list) in [(0u8, &fields), (1u8, &methods)] {
        for m in list.iter() {
            if kind == 0
                && let Some(value) = &m.constant
            {
                // Private constants are inlined too, but only in their own class.
                if m.access & ACC_PRIVATE == 0 {
                    let mut constant = Fnv::new();
                    constant.str(&m.descriptor);
                    constant.u16(m.access);
                    constant.bytes(value);
                    constants.insert(m.name.clone(), constant.0);
                }
            }
            if m.access & (ACC_PRIVATE | ACC_SYNTHETIC) != 0 || m.name == "<clinit>" {
                continue;
            }
            api_members.push((kind, &m.name, &m.descriptor, m.access & !ACC_SYNTHETIC, m.extra));
        }
    }
    api_members.sort();
    for (kind, name, descriptor, access, extra) in api_members {
        api.bytes(&[kind]);
        api.str(name);
        api.str(descriptor);
        api.u16(access);
        api.bytes(&extra.to_be_bytes());
    }
    let has = |names: &[&str]| persistence.iter().any(|(n, _)| names.contains(n));
    let mapping = if has(&["Embeddable", "MappedSuperclass"]) {
        Some(Mapping::Shared)
    } else if has(&["Entity"]) {
        let mut access = Fnv::new();
        access.str(super_name.as_deref().unwrap_or(""));
        access.bytes(&[fields.iter().any(|f| f.id).into(), methods.iter().any(|m| m.id).into()]);
        persistence.iter().filter(|(n, _)| *n == "Access").for_each(|(_, h)| access.bytes(&h.to_be_bytes()));
        Some(Mapping::Entity(access.0))
    } else {
        has(&["metamodel/StaticMetamodel"]).then_some(Mapping::Metamodel)
    };
    refs.remove(&name);
    refs.retain(|r| !r.starts_with("java/"));
    Some(ClassFile { name, super_name, interfaces, refs, api: api.0, constants, mapping })
}

/// Adds the types of the annotations in a `Runtime*Annotations` attribute.
fn annotation_types(body: &[u8], pool: &Pool, refs: &mut BTreeSet<String>) {
    let mut b = Bytes { data: body, pos: 0 };
    let Some(count) = b.u2() else { return };
    let mut ignored = Fnv::new();
    for _ in 0..count {
        if annotation(&mut b, pool, refs, &mut ignored).is_none() {
            return;
        }
    }
}

fn annotation(b: &mut Bytes, pool: &Pool, refs: &mut BTreeSet<String>, h: &mut Fnv) -> Option<()> {
    let ty = pool.utf8(b.u2()?)?;
    descriptor_refs(ty, refs);
    h.str(ty);
    for _ in 0..b.u2()? {
        h.str(pool.utf8(b.u2()?)?);
        element_value(b, pool, refs, h)?;
    }
    Some(())
}

/// An annotation element value: its class names go to `refs`, its value (resolved, not the
/// constant pool indices) to `h`.
fn element_value(b: &mut Bytes, pool: &Pool, refs: &mut BTreeSet<String>, h: &mut Fnv) -> Option<()> {
    let tag = b.u1()?;
    h.bytes(&[tag]);
    match tag {
        b'B' | b'C' | b'D' | b'F' | b'I' | b'J' | b'S' | b'Z' => h.bytes(&pool.constant(b.u2()?)?),
        b's' => h.str(pool.utf8(b.u2()?)?),
        b'e' => {
            let ty = pool.utf8(b.u2()?)?;
            descriptor_refs(ty, refs);
            h.str(ty);
            h.str(pool.utf8(b.u2()?)?);
        }
        b'c' => {
            let ty = pool.utf8(b.u2()?)?;
            descriptor_refs(ty, refs);
            h.str(ty);
        }
        b'@' => annotation(b, pool, refs, h)?,
        b'[' => {
            for _ in 0..b.u2()? {
                element_value(b, pool, refs, h)?;
            }
        }
        _ => return None,
    }
    Some(())
}
