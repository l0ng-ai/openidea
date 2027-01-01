//! Java Flight Recorder recordings (`.jfr`) → stacks.
//!
//! A recording is a sequence of chunks. Each chunk starts with a fixed header, describes its
//! event and value types in a metadata event, and keeps the values events refer to (stack
//! traces, methods, classes, symbols) in constant pools carried by checkpoint events. Integers
//! are LEB128-compressed when the header says so (every JDK writes them that way).
//!
//! Read: CPU samples (`jdk.ExecutionSample`) and allocation samples
//! (`jdk.ObjectAllocationSample`, JDK 16+; `jdk.ObjectAllocationInNewTLAB` /
//! `jdk.ObjectAllocationOutsideTLAB` on older JDKs, whose `profile` settings record those).

use crate::ProfileMode;
use crate::tree::{FrameKey, TreeBuilder};
use std::collections::HashMap;
use std::rc::Rc;

const MAGIC: &[u8; 4] = b"FLR\0";
const HEADER_SIZE: usize = 68;
const METADATA_EVENT: u64 = 0;
const CHECKPOINT_EVENT: u64 = 1;

const EXECUTION_SAMPLE: &str = "jdk.ExecutionSample";
const ALLOCATION_SAMPLE: &str = "jdk.ObjectAllocationSample";
const NEW_TLAB: &str = "jdk.ObjectAllocationInNewTLAB";
const OUTSIDE_TLAB: &str = "jdk.ObjectAllocationOutsideTLAB";

type Result<T> = std::result::Result<T, String>;

#[derive(Debug)]
enum Value {
    Null,
    Int(i64),
    Float,
    Str(String),
    /// A key into the constant pool of the type.
    Ref(u64, u64),
    /// The type and its field values, in the order of its fields.
    Struct(u64, Vec<Value>),
    Array(Vec<Value>),
}

#[derive(Debug)]
struct Field {
    name: String,
    class: u64,
    constant_pool: bool,
    array: bool,
}

#[derive(Debug, Default)]
struct Type {
    name: String,
    fields: Vec<Field>,
}

#[derive(Default)]
struct Chunk {
    types: HashMap<u64, Type>,
    pools: HashMap<(u64, u64), Value>,
    string_type: Option<u64>,
}

struct Reader<'a> {
    buf: &'a [u8],
    pos: usize,
    compressed: bool,
}

impl<'a> Reader<'a> {
    fn new(buf: &'a [u8], pos: usize, compressed: bool) -> Self {
        Self { buf, pos, compressed }
    }

    fn bytes(&mut self, n: usize) -> Result<&'a [u8]> {
        let end = self.pos.checked_add(n).filter(|e| *e <= self.buf.len()).ok_or("the recording is cut short")?;
        let out = &self.buf[self.pos..end];
        self.pos = end;
        Ok(out)
    }

    fn u8(&mut self) -> Result<u8> {
        Ok(self.bytes(1)?[0])
    }

    fn raw(&mut self, n: usize) -> Result<u64> {
        Ok(self.bytes(n)?.iter().fold(0u64, |acc, b| (acc << 8) | u64::from(*b)))
    }

    /// LEB128 with at most 9 bytes, the last one contributing all its 8 bits.
    fn varlong(&mut self) -> Result<u64> {
        let mut out = 0u64;
        for i in 0..8 {
            let b = self.u8()?;
            out |= u64::from(b & 0x7f) << (7 * i);
            if b & 0x80 == 0 {
                return Ok(out);
            }
        }
        Ok(out | (u64::from(self.u8()?) << 56))
    }

    /// An integer of `size` bytes when uncompressed.
    fn int(&mut self, size: usize) -> Result<u64> {
        if self.compressed { self.varlong() } else { self.raw(size) }
    }

    fn len(&mut self) -> Result<usize> {
        let n = self.int(4)? as usize;
        // Every element takes at least one byte: a larger count is a corrupt file.
        if n > self.buf.len() - self.pos {
            return Err("the recording is cut short".into());
        }
        Ok(n)
    }

    /// A string: null, empty, a constant-pool reference, UTF-8, UTF-16 chars or Latin-1.
    fn string(&mut self, string_type: Option<u64>) -> Result<Value> {
        Ok(match self.u8()? {
            0 => Value::Null,
            1 => Value::Str(String::new()),
            2 => Value::Ref(string_type.ok_or("a string refers to a missing pool")?, self.int(8)?),
            3 => {
                let n = self.len()?;
                Value::Str(String::from_utf8_lossy(self.bytes(n)?).into_owned())
            }
            4 => {
                let n = self.len()?;
                let mut units = Vec::with_capacity(n);
                for _ in 0..n {
                    units.push(self.int(2)? as u16);
                }
                Value::Str(String::from_utf16_lossy(&units))
            }
            5 => {
                let n = self.len()?;
                Value::Str(self.bytes(n)?.iter().map(|b| char::from(*b)).collect())
            }
            e => return Err(format!("unknown string encoding {e}")),
        })
    }
}

/// One element of the metadata tree.
struct Element {
    name: String,
    attributes: HashMap<String, String>,
    children: Vec<Element>,
}

fn element(r: &mut Reader, strings: &[String]) -> Result<Element> {
    let string = |i: u64| strings.get(i as usize).cloned().ok_or_else(|| "bad metadata string".to_string());
    let name = string(r.int(4)?)?;
    let mut attributes = HashMap::new();
    for _ in 0..r.len()? {
        let key = string(r.int(4)?)?;
        attributes.insert(key, string(r.int(4)?)?);
    }
    let mut children = Vec::new();
    for _ in 0..r.len()? {
        children.push(element(r, strings)?);
    }
    Ok(Element { name, attributes, children })
}

impl Chunk {
    fn read_metadata(&mut self, r: &mut Reader) -> Result<()> {
        // size, type, start, duration, metadata id
        for _ in 0..5 {
            r.int(8)?;
        }
        let mut strings = Vec::new();
        for _ in 0..r.len()? {
            strings.push(match r.string(None)? {
                Value::Str(s) => s,
                _ => String::new(),
            });
        }
        let root = element(r, &strings)?;
        let classes = root.children.iter().filter(|e| e.name == "metadata").flat_map(|m| &m.children);
        for class in classes.filter(|c| c.name == "class") {
            let attr = |k: &str| class.attributes.get(k).map(String::as_str).unwrap_or_default();
            let Ok(id) = attr("id").parse::<u64>() else { continue };
            let fields = class
                .children
                .iter()
                .filter(|f| f.name == "field")
                .map(|f| {
                    let attr = |k: &str| f.attributes.get(k).map(String::as_str).unwrap_or_default();
                    Field {
                        name: attr("name").to_owned(),
                        class: attr("class").parse().unwrap_or(u64::MAX),
                        constant_pool: attr("constantPool") == "true",
                        array: attr("dimension") == "1",
                    }
                })
                .collect();
            if attr("name") == "java.lang.String" {
                self.string_type = Some(id);
            }
            self.types.insert(id, Type { name: attr("name").to_owned(), fields });
        }
        Ok(())
    }

    fn value(&self, r: &mut Reader, ty: u64) -> Result<Value> {
        let t = self.types.get(&ty).ok_or_else(|| format!("unknown type {ty}"))?;
        Ok(match t.name.as_str() {
            "boolean" | "byte" => Value::Int(i64::from(r.u8()?)),
            "short" | "char" => Value::Int(r.int(2)? as i64),
            "int" => Value::Int(r.int(4)? as i64),
            "long" => Value::Int(r.int(8)? as i64),
            "float" => {
                r.bytes(4)?;
                Value::Float
            }
            "double" => {
                r.bytes(8)?;
                Value::Float
            }
            "java.lang.String" => r.string(self.string_type)?,
            _ => {
                let mut fields = Vec::with_capacity(t.fields.len());
                for f in &t.fields {
                    fields.push(if f.array {
                        let n = r.len()?;
                        let mut items = Vec::with_capacity(n);
                        for _ in 0..n {
                            items.push(self.field_value(r, f)?);
                        }
                        Value::Array(items)
                    } else {
                        self.field_value(r, f)?
                    });
                }
                Value::Struct(ty, fields)
            }
        })
    }

    fn field_value(&self, r: &mut Reader, f: &Field) -> Result<Value> {
        if f.constant_pool { Ok(Value::Ref(f.class, r.int(8)?)) } else { self.value(r, f.class) }
    }

    fn read_checkpoint(&mut self, r: &mut Reader) -> Result<()> {
        // start, duration, delta to the previous checkpoint
        for _ in 0..3 {
            r.int(8)?;
        }
        r.u8()?; // flush / checkpoint kind
        for _ in 0..r.len()? {
            let ty = r.int(8)?;
            for _ in 0..r.len()? {
                let key = r.int(8)?;
                let value = self.value(r, ty)?;
                self.pools.insert((ty, key), value);
            }
        }
        Ok(())
    }

    fn deref<'v>(&'v self, v: &'v Value) -> &'v Value {
        match v {
            Value::Ref(ty, key) => self.pools.get(&(*ty, *key)).unwrap_or(&Value::Null),
            other => other,
        }
    }

    fn get<'v>(&'v self, v: &'v Value, name: &str) -> &'v Value {
        match self.deref(v) {
            Value::Struct(ty, values) => self
                .types
                .get(ty)
                .and_then(|t| t.fields.iter().position(|f| f.name == name))
                .and_then(|i| values.get(i))
                .map_or(&Value::Null, |v| self.deref(v)),
            _ => &Value::Null,
        }
    }

    /// A string, or the string of a symbol (`jdk.types.Symbol { string }`).
    fn text(&self, v: &Value) -> Option<String> {
        match self.deref(v) {
            Value::Str(s) => Some(s.clone()),
            v @ Value::Struct(..) => self.text(self.get(v, "string")),
            _ => None,
        }
    }

    fn int(&self, v: &Value) -> Option<i64> {
        match self.deref(v) {
            Value::Int(i) => Some(*i),
            _ => None,
        }
    }

    fn class_name(&self, class: &Value) -> Option<String> {
        self.text(self.get(class, "name")).map(|n| java_name(&n))
    }

    /// Frames leaf first: `com.x.App.work` and the 1-based line.
    fn stack(&self, trace: &Value) -> Vec<(String, Option<u32>)> {
        let Value::Array(frames) = self.get(trace, "frames") else { return Vec::new() };
        frames
            .iter()
            .filter_map(|f| {
                let method = self.get(f, "method");
                let name = self.text(self.get(method, "name"))?;
                let class = self.class_name(self.get(method, "type")).unwrap_or_default();
                let line = self.int(self.get(f, "lineNumber")).filter(|l| *l > 0).map(|l| l as u32);
                Some((if class.is_empty() { name } else { format!("{class}.{name}") }, line))
            })
            .collect()
    }
}

/// `com/x/App$Inner` → `com.x.App$Inner`, `[I` → `int[]`, `[Ljava/lang/String;` → `java.lang.String[]`.
/// Hidden classes (`App$$Lambda/0x…`) are already dotted and keep their `/`.
fn java_name(internal: &str) -> String {
    let dims = internal.bytes().take_while(|b| *b == b'[').count();
    let base = &internal[dims..];
    let base = if dims == 0 {
        base.to_owned()
    } else {
        match base {
            "Z" => "boolean".into(),
            "B" => "byte".into(),
            "C" => "char".into(),
            "S" => "short".into(),
            "I" => "int".into(),
            "J" => "long".into(),
            "F" => "float".into(),
            "D" => "double".into(),
            _ => base.strip_prefix('L').and_then(|b| b.strip_suffix(';')).unwrap_or(base).to_owned(),
        }
    };
    let base = if base.contains('.') { base } else { base.replace('/', ".") };
    format!("{base}{}", "[]".repeat(dims))
}

/// Frames leaf first: the method (`com.x.App.work`) and its 1-based line.
type Stack = Rc<[(String, Option<u32>)]>;

/// A sample: its stack, the allocated type, and its weight.
struct Sample {
    stack: Stack,
    allocated: Option<String>,
    weight: f64,
}

/// What a recording holds for `mode`.
#[derive(Default)]
struct Samples {
    cpu: Vec<Sample>,
    allocation: Vec<Sample>,
    tlab: Vec<Sample>,
}

fn read_chunk(buf: &[u8], mode: ProfileMode, out: &mut Samples) -> Result<usize> {
    let mut h = Reader::new(buf, 0, false);
    if h.bytes(4)? != MAGIC {
        return Err("no JFR header".into());
    }
    let major = h.raw(2)?;
    if major != 2 {
        return Err(format!("JFR format {major}.x is not supported (JDK 8u262 / 11 or newer writes 2.x)"));
    }
    h.raw(2)?;
    let size = h.raw(8)? as usize;
    h.raw(8)?; // constant pool offset
    let metadata = h.raw(8)? as usize;
    for _ in 0..4 {
        h.raw(8)?; // start nanos, duration, start ticks, ticks per second
    }
    let compressed = h.raw(4)? & 1 != 0;
    // A chunk still being written (size 0) runs to the end of the file.
    let size = if size == 0 { buf.len() } else { size };
    if size < HEADER_SIZE || size > buf.len() {
        return Err("the recording is cut short".into());
    }
    let buf = &buf[..size];
    let mut chunk = Chunk::default();
    chunk.read_metadata(&mut Reader::new(buf, metadata, compressed))?;
    let wanted = |name: &str| match mode {
        ProfileMode::Cpu => name == EXECUTION_SAMPLE,
        _ => matches!(name, ALLOCATION_SAMPLE | NEW_TLAB | OUTSIDE_TLAB),
    };

    // Constant pools first: events refer to entries written later in the chunk.
    let mut events = Vec::new();
    let mut pos = HEADER_SIZE;
    while pos < size {
        let mut r = Reader::new(buf, pos, compressed);
        let len = r.int(4)? as usize;
        if len == 0 {
            return Err("an event of size 0".into());
        }
        let ty = r.int(8)?;
        match ty {
            METADATA_EVENT => {}
            CHECKPOINT_EVENT => {
                let mut r = Reader::new(&buf[..(pos + len).min(size)], pos, compressed);
                r.int(4)?;
                r.int(8)?;
                chunk.read_checkpoint(&mut r)?;
            }
            _ if chunk.types.get(&ty).is_some_and(|t| wanted(&t.name)) => events.push((pos, ty)),
            _ => {}
        }
        pos += len;
    }

    // Samples share stack traces: resolve each once.
    let mut stacks: HashMap<(u64, u64), Stack> = HashMap::new();
    for (pos, ty) in events {
        let mut r = Reader::new(buf, pos, compressed);
        r.int(4)?;
        r.int(8)?;
        // An event of a type with no fields would be a bare marker; every sampled event has some.
        let event = chunk.value(&mut r, ty)?;
        let name = chunk.types[&ty].name.as_str();
        let Value::Struct(_, values) = &event else { continue };
        let at = chunk.types[&ty].fields.iter().position(|f| f.name == "stackTrace");
        let stack = match at.and_then(|i| values.get(i)) {
            Some(Value::Ref(t, key)) => {
                stacks.entry((*t, *key)).or_insert_with(|| chunk.stack(&Value::Ref(*t, *key)).into()).clone()
            }
            Some(inline) => chunk.stack(inline).into(),
            None => continue,
        };
        if stack.is_empty() {
            continue;
        }
        let allocated = || chunk.class_name(chunk.get(&event, "objectClass"));
        let weight = |field: &str| chunk.int(chunk.get(&event, field)).unwrap_or(0).max(0) as f64;
        match name {
            EXECUTION_SAMPLE => out.cpu.push(Sample { stack, allocated: None, weight: 1.0 }),
            ALLOCATION_SAMPLE => {
                out.allocation.push(Sample { stack, allocated: allocated(), weight: weight("weight") })
            }
            NEW_TLAB => out.tlab.push(Sample { stack, allocated: allocated(), weight: weight("tlabSize") }),
            OUTSIDE_TLAB => out.tlab.push(Sample { stack, allocated: allocated(), weight: weight("allocationSize") }),
            _ => {}
        }
    }
    Ok(size)
}

/// Adds the samples of `mode` in the recording `bytes` to `b`. Returns the smallest line each
/// method was sampled at (1-based), by frame name.
/// Whether `bytes` start like a flight recording.
pub(crate) fn is_recording(bytes: &[u8]) -> bool {
    bytes.starts_with(MAGIC)
}

pub(crate) fn add_recording(b: &mut TreeBuilder, bytes: &[u8], mode: ProfileMode) -> Result<HashMap<String, u32>> {
    if !bytes.starts_with(MAGIC) {
        return Err("no JFR header".into());
    }
    let mut samples = Samples::default();
    let mut pos = 0;
    while pos < bytes.len() {
        match read_chunk(&bytes[pos..], mode, &mut samples) {
            Ok(size) => pos += size,
            // A later chunk cut short (a JVM ended while writing, a copy made while it recorded):
            // keep what came before, and say what was dropped.
            Err(e) if pos > 0 => {
                tracing::warn!(
                    "JFR recording: dropped the {} bytes from offset {pos}, a chunk that cannot be read: {e}",
                    bytes.len() - pos
                );
                break;
            }
            Err(e) => return Err(e),
        }
    }
    let list = match mode {
        ProfileMode::Cpu => samples.cpu,
        // The allocation sampler replaced the TLAB events (JDK 16); a recording has one or the other.
        _ if !samples.allocation.is_empty() => samples.allocation,
        _ => samples.tlab,
    };
    let mut lines: HashMap<String, u32> = HashMap::new();
    for s in list {
        for (name, line) in s.stack.iter() {
            if let Some(line) = line {
                lines.entry(name.clone()).and_modify(|l| *l = (*l).min(*line)).or_insert(*line);
            }
        }
        let leaf = s.allocated.map(FrameKey::allocated);
        b.add_stack(s.stack.iter().rev().map(|(name, _)| FrameKey::named(name.as_str())).chain(leaf), s.weight);
    }
    Ok(lines)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ProfileFrameKind;

    /// `testdata/Busy.java` run for 1.5 s on JDK 21 with only CPU and allocation sampling on:
    /// `java -XX:StartFlightRecording=filename=busy.jfr,settings=samples.jfc,dumponexit=true com.example.Busy`.
    const RECORDING: &[u8] = include_bytes!("../testdata/busy.jfr");

    fn profile(mode: ProfileMode) -> (crate::Profile, HashMap<String, u32>) {
        let mut b = TreeBuilder::new();
        let lines = add_recording(&mut b, RECORDING, mode).unwrap();
        let unit = if mode == ProfileMode::Cpu { "samples" } else { "bytes" };
        (b.finish("JFR", unit, mode), lines)
    }

    #[test]
    fn cpu_samples_become_a_call_tree() {
        let (p, lines) = profile(ProfileMode::Cpu);
        // `jfr print --events jdk.ExecutionSample busy.jfr`: 56 samples, 54 of them in `spin`.
        assert_eq!(p.total, 56.0);
        let name = |n: u32| p.frames[p.nodes[n as usize].frame as usize].name.as_str();
        let main = p.nodes[0].children[0];
        assert_eq!(name(main), "com.example.Busy.main");
        assert_eq!(p.nodes[main as usize].total, 56.0);
        let spin = p.nodes[main as usize].children[0];
        assert_eq!(name(spin), "com.example.Busy.spin");
        assert_eq!(p.nodes[spin as usize].self_weight, 54.0);
        assert_eq!(lines["com.example.Busy.spin"], 17);
        assert_eq!(lines["com.example.Busy.main"], 9);
    }

    #[test]
    fn allocation_samples_end_in_the_allocated_type() {
        let (p, _) = profile(ProfileMode::Allocations);
        // The sum of `weight` over the 107 `jdk.ObjectAllocationSample` events.
        assert_eq!(p.total, 108_864_152.0);
        let int_array = p.frames.iter().position(|f| f.name == "int[]").unwrap();
        assert_eq!(p.frames[int_array].kind, ProfileFrameKind::AllocatedType);
        let node = p.nodes.iter().find(|n| n.frame as usize == int_array).unwrap();
        let parent = p.nodes.iter().find(|n| n.children.iter().any(|c| p.nodes[*c as usize].frame == node.frame));
        assert_eq!(p.frames[parent.unwrap().frame as usize].name, "com.example.Busy.allocate");
        assert!(p.frames.iter().any(|f| f.name == "java.util.ArrayList$Itr"));
    }

    #[test]
    fn names_classes_as_java_does() {
        assert_eq!(java_name("com/x/App$Inner"), "com.x.App$Inner");
        assert_eq!(java_name("[I"), "int[]");
        assert_eq!(java_name("[[Ljava/lang/String;"), "java.lang.String[][]");
        assert_eq!(java_name("a.B$$Lambda/0x01"), "a.B$$Lambda/0x01");
        assert_eq!(java_name("Main"), "Main");
    }

    #[test]
    fn rejects_what_is_not_a_recording() {
        let mut b = TreeBuilder::new();
        assert!(add_recording(&mut b, b"{\"nodes\":[]}", ProfileMode::Cpu).is_err());
        // Cut inside the first chunk.
        let err = add_recording(&mut b, &RECORDING[..RECORDING.len() / 2], ProfileMode::Cpu).unwrap_err();
        assert!(err.contains("cut short"), "{err}");
        let mut v1 = RECORDING.to_vec();
        v1[5] = 1;
        let err = add_recording(&mut b, &v1, ProfileMode::Cpu).unwrap_err();
        assert!(err.contains("not supported"), "{err}");
    }

    #[test]
    fn a_cut_second_chunk_keeps_the_first() {
        let mut two = RECORDING.to_vec();
        two.extend_from_slice(&RECORDING[..100]);
        let mut b = TreeBuilder::new();
        add_recording(&mut b, &two, ProfileMode::Cpu).unwrap();
        assert_eq!(b.finish("JFR", "samples", ProfileMode::Cpu).total, 56.0);
    }
}
