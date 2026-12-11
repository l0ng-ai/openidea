//! The embedded sources of a portable PDB (ECMA-335 metadata with the Portable PDB tables):
//! each `Document` name with the text of its `EmbeddedSource` custom debug information.
//! Only what ILSpy's generated PDBs need; anything unexpected reads as "no sources".

use std::io::Read;

/// `EmbeddedSource` kind GUID 0E8A571B-6926-466E-B4AD-8AB04611F5FE, as stored.
const EMBEDDED_SOURCE: [u8; 16] =
    [0x1b, 0x57, 0x8a, 0x0e, 0x26, 0x69, 0x6e, 0x46, 0xb4, 0xad, 0x8a, 0xb0, 0x46, 0x11, 0xf5, 0xfe];
const DOCUMENT: usize = 0x30;
const CUSTOM_DEBUG_INFORMATION: usize = 0x37;
/// HasCustomDebugInformation coded index: its tables (in tag order) and Document's tag.
const HAS_CDI: [usize; 27] = [
    0x06, 0x04, 0x01, 0x02, 0x08, 0x09, 0x0a, 0x00, 0x0e, 0x17, 0x14, 0x11, 0x1a, 0x1b, 0x20, 0x23, 0x26, 0x27, 0x28,
    0x2a, 0x2c, 0x2b, 0x30, 0x32, 0x33, 0x34, 0x35,
];
const DOCUMENT_TAG: u32 = 22;
const MAX_SOURCE: usize = 64 << 20;

fn u16_at(b: &[u8], o: usize) -> Option<usize> {
    Some(u16::from_le_bytes(b.get(o..o + 2)?.try_into().ok()?) as usize)
}

fn u32_at(b: &[u8], o: usize) -> Option<usize> {
    Some(u32::from_le_bytes(b.get(o..o + 4)?.try_into().ok()?) as usize)
}

/// ECMA-335 compressed unsigned integer at `o`: (value, length).
fn compressed(b: &[u8], o: usize) -> Option<(usize, usize)> {
    let first = *b.get(o)? as usize;
    match first {
        _ if first & 0x80 == 0 => Some((first, 1)),
        _ if first & 0xc0 == 0x80 => Some((((first & 0x3f) << 8) | *b.get(o + 1)? as usize, 2)),
        _ if first & 0xe0 == 0xc0 => {
            let rest = b.get(o + 1..o + 4)?;
            Some((((first & 0x1f) << 24) | (rest[0] as usize) << 16 | (rest[1] as usize) << 8 | rest[2] as usize, 4))
        }
        _ => None,
    }
}

struct Heaps<'a> {
    blob: &'a [u8],
    guid: &'a [u8],
}

impl Heaps<'_> {
    fn blob(&self, index: usize) -> Option<&[u8]> {
        let (len, n) = compressed(self.blob, index)?;
        self.blob.get(index + n..index + n + len)
    }

    fn guid(&self, index: usize) -> Option<&[u8]> {
        index.checked_sub(1).and_then(|i| self.guid.get(i * 16..i * 16 + 16))
    }

    /// A `Document` name blob: a separator byte, then blob indices of the UTF-8 parts.
    fn document_name(&self, index: usize) -> Option<String> {
        let b = self.blob(index)?;
        let sep = *b.first()?;
        let mut parts = Vec::new();
        let mut o = 1;
        while o < b.len() {
            let (part, n) = compressed(b, o)?;
            o += n;
            parts.push(if part == 0 { String::new() } else { String::from_utf8(self.blob(part)?.to_vec()).ok()? });
        }
        let sep = if sep == 0 { String::new() } else { char::from(sep).to_string() };
        Some(parts.join(&sep))
    }
}

/// `(document name, source text)` for every document whose source is embedded in `pdb`.
pub(crate) fn embedded_sources(pdb: &[u8]) -> Option<Vec<(String, Vec<u8>)>> {
    if pdb.get(..4)? != b"BSJB" {
        return None;
    }
    let version_len = u32_at(pdb, 12)?;
    let mut o = 16 + version_len + 2;
    let count = u16_at(pdb, o)?;
    o += 2;
    let (mut tables, mut pdb_stream, mut blob, mut guid) = (None, None, &[][..], &[][..]);
    for _ in 0..count {
        let (offset, size) = (u32_at(pdb, o)?, u32_at(pdb, o + 4)?);
        let rest = pdb.get(o + 8..)?;
        let name_end = rest.iter().position(|b| *b == 0)?;
        let name = &rest[..name_end];
        o += 8 + (name_end + 4) / 4 * 4;
        let data = pdb.get(offset..offset + size)?;
        match name {
            b"#~" => tables = Some(data),
            b"#Pdb" => pdb_stream = Some(data),
            b"#Blob" => blob = data,
            b"#GUID" => guid = data,
            _ => {}
        }
    }
    let (t, p) = (tables?, pdb_stream?);
    let heaps = Heaps { blob, guid };

    // Row counts: the type system's come from #Pdb, the PDB's own from #~.
    let mut rows = [0usize; 64];
    let referenced = u64::from_le_bytes(p.get(24..32)?.try_into().ok()?);
    let mut at = 32;
    for (i, r) in rows.iter_mut().enumerate() {
        if referenced & (1 << i) != 0 {
            *r = u32_at(p, at)?;
            at += 4;
        }
    }
    let heap_sizes = *t.get(6)?;
    let valid = u64::from_le_bytes(t.get(8..16)?.try_into().ok()?);
    let mut at = 24;
    for (i, r) in rows.iter_mut().enumerate() {
        if valid & (1 << i) != 0 {
            if i < DOCUMENT {
                return None;
            }
            *r = u32_at(t, at)?;
            at += 4;
        }
    }
    let wide = |n: usize| if n < 1 << 16 { 2 } else { 4 };
    let (string, guid_i, blob_i) = (
        if heap_sizes & 1 != 0 { 4 } else { 2 },
        if heap_sizes & 2 != 0 { 4 } else { 2 },
        if heap_sizes & 4 != 0 { 4 } else { 2 },
    );
    let has_cdi = if HAS_CDI.iter().map(|&i| rows[i]).max()? < 1 << 11 { 2 } else { 4 };
    let row_size = |table: usize| match table {
        0x30 => Some(blob_i + guid_i + blob_i + guid_i),
        0x31 => Some(wide(rows[0x30]) + blob_i),
        0x32 => Some(wide(rows[0x06]) + wide(rows[0x35]) + wide(rows[0x33]) + wide(rows[0x34]) + 8),
        0x33 => Some(4 + string),
        0x34 => Some(string + blob_i),
        0x35 => Some(wide(rows[0x35]) + blob_i),
        0x36 => Some(wide(rows[0x06]) * 2),
        0x37 => Some(has_cdi + guid_i + blob_i),
        _ => None,
    };
    let index = |b: &[u8], o: usize, size: usize| if size == 2 { u16_at(b, o) } else { u32_at(b, o) };
    let mut starts = [0usize; 64];
    for (table, start) in starts.iter_mut().enumerate().skip(DOCUMENT) {
        *start = at;
        if rows[table] > 0 {
            at += rows[table] * row_size(table)?;
        }
    }

    let doc_size = row_size(DOCUMENT)?;
    let cdi_size = row_size(CUSTOM_DEBUG_INFORMATION)?;
    let mut out = Vec::new();
    for row in 0..rows[CUSTOM_DEBUG_INFORMATION] {
        let r = starts[CUSTOM_DEBUG_INFORMATION] + row * cdi_size;
        let parent = index(t, r, has_cdi)?;
        if parent as u32 & 0x1f != DOCUMENT_TAG || heaps.guid(index(t, r + has_cdi, guid_i)?)? != EMBEDDED_SOURCE {
            continue;
        }
        let doc = (parent >> 5).checked_sub(1)?;
        let name = heaps.document_name(index(t, starts[DOCUMENT] + doc * doc_size, blob_i)?)?;
        let value = heaps.blob(index(t, r + has_cdi + guid_i, blob_i)?)?;
        let format = i32::from_le_bytes(value.get(..4)?.try_into().ok()?);
        let text = match format {
            0 => value[4..].to_vec(),
            n if n > 0 && n as usize <= MAX_SOURCE => {
                let mut text = Vec::with_capacity(n as usize);
                flate2::read::DeflateDecoder::new(&value[4..]).take(n as u64).read_to_end(&mut text).ok()?;
                text
            }
            _ => continue,
        };
        out.push((name, text));
    }
    Some(out)
}

#[cfg(test)]
mod tests {
    use super::*;
    use base64::Engine;

    /// `ilspycmd -genpdb` (ILSpy 11.2) of a one-type library: `Ext/Calc.cs` with `Twice`.
    const CALC_PDB: &str = include_str!("portable_pdb_calc.pdb.b64");

    #[test]
    fn reads_ilspy_embedded_sources() {
        let pdb = base64::engine::general_purpose::STANDARD.decode(CALC_PDB.trim()).unwrap();
        let sources = embedded_sources(&pdb).unwrap();
        assert_eq!(sources.len(), 1);
        assert_eq!(sources[0].0, "Ext/Calc.cs");
        let text = String::from_utf8(sources[0].1.clone()).unwrap();
        assert!(text.starts_with("// PDB and source generated by ICSharpCode.Decompiler"), "{text}");
        // The PDB's line 8 is the first statement of `Twice`.
        assert_eq!(text.lines().nth(7).map(str::trim), Some("int num = x * 2;"));
    }

    #[test]
    fn rejects_other_bytes() {
        assert!(embedded_sources(b"not a pdb").is_none());
        assert!(embedded_sources(b"BSJB").is_none());
    }

    #[test]
    fn compressed_integers() {
        assert_eq!(compressed(&[0x03], 0), Some((3, 1)));
        assert_eq!(compressed(&[0x80, 0x80], 0), Some((0x80, 2)));
        assert_eq!(compressed(&[0xc0, 0x00, 0x40, 0x00], 0), Some((0x4000, 4)));
        assert_eq!(compressed(&[0xff], 0), None);
    }
}
