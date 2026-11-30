use crate::svn::types::SvnProperty;
use ide_core::{IdeError, IdeResult};
use quick_xml::events::{BytesStart, Event};
use quick_xml::{Reader, XmlVersion};

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub(crate) struct ParsedConflictFiles {
    pub prev_base_file: Option<String>,
    pub prev_wc_file: Option<String>,
    pub cur_base_file: Option<String>,
    pub prop_reject_file: Option<String>,
}

#[derive(Clone, Debug, Default, PartialEq)]
pub(crate) struct ParsedInfo {
    pub wc_root: Option<String>,
    pub url: String,
    pub repo_root_url: String,
    pub relative_url: Option<String>,
    pub uuid: Option<String>,
    pub kind: Option<String>,
    pub depth: Option<String>,
    pub schedule: Option<String>,
    pub wc_format: Option<String>,
    pub revision: u64,
    pub last_changed_rev: Option<u64>,
    pub last_changed_author: Option<String>,
    pub last_changed_time_ms: Option<f64>,
    pub lock_owner: Option<String>,
    pub lock_comment: Option<String>,
    pub conflict: Option<ParsedConflictFiles>,
}

#[derive(Clone, Debug, Default, PartialEq)]
pub(crate) struct ParsedStatusEntry {
    pub path: String,
    pub item: String,
    pub props: String,
    pub revision: Option<u64>,
    pub copied: bool,
    pub moved_from: Option<String>,
    pub moved_to: Option<String>,
    pub tree_conflicted: bool,
    pub lock_owner: Option<String>,
    pub repos_item: Option<String>,
    pub repos_props: Option<String>,
    pub repos_rev: Option<u64>,
    pub repos_author: Option<String>,
    pub repos_time_ms: Option<f64>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct ParsedLogPath {
    pub path: String,
    pub action: String,
    pub kind: Option<String>,
    pub copyfrom_path: Option<String>,
    pub copyfrom_rev: Option<u64>,
}

#[derive(Clone, Debug, Default, PartialEq)]
pub(crate) struct ParsedLogEntry {
    pub revision: u64,
    pub author: String,
    pub time_ms: f64,
    pub message: String,
    pub paths: Vec<ParsedLogPath>,
}

#[derive(Clone, Debug, Default, PartialEq)]
pub(crate) struct ParsedBlameLine {
    pub line_number: u32,
    pub revision: Option<u64>,
    pub author: String,
    pub time_ms: f64,
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub(crate) struct ParsedDiffSummary {
    pub item: String,
    pub props: String,
    pub kind: String,
    pub path: String,
}

#[derive(Clone, Debug, Default, PartialEq)]
pub(crate) struct ParsedListEntry {
    pub kind: String,
    pub name: String,
    pub size: Option<u64>,
    pub revision: Option<u64>,
    pub author: Option<String>,
    pub time_ms: Option<f64>,
}

fn attr(tag: &BytesStart<'_>, name: &str) -> Option<String> {
    tag.attributes()
        .flatten()
        .find(|a| a.key.as_ref() == name)
        .and_then(|a| a.normalized_value(XmlVersion::Implicit1_0).ok().map(|v| v.into_owned()))
}

fn xml_err(e: impl std::fmt::Display) -> IdeError {
    IdeError::internal(format!("invalid svn xml output: {e}"))
}

fn push_general_ref(buf: &mut String, reference: &quick_xml::events::BytesRef<'_>) -> IdeResult<()> {
    let name: &str = reference.as_ref();
    let escaped = format!("&{name};");
    let decoded = quick_xml::escape::unescape(&escaped).map_err(xml_err)?;
    buf.push_str(&decoded);
    Ok(())
}

/// Parses an ISO-8601 UTC timestamp produced by `svn --xml` (e.g. `2026-11-30T14:22:10.123456Z`)
/// into milliseconds since Unix epoch.
pub(crate) fn parse_svn_timestamp_ms(s: &str) -> Option<f64> {
    let s = s.trim();
    let s = s.strip_suffix('Z')?;
    let (date, time) = s.split_once('T')?;
    let mut d = date.split('-');
    let year: i64 = d.next()?.parse().ok()?;
    let month: u32 = d.next()?.parse().ok()?;
    let day: u32 = d.next()?.parse().ok()?;
    if d.next().is_some() || !(1..=12).contains(&month) || !(1..=31).contains(&day) {
        return None;
    }
    let (hms, frac) = match time.split_once('.') {
        Some((hms, frac)) => (hms, Some(frac)),
        None => (time, None),
    };
    let mut t = hms.split(':');
    let hour: u32 = t.next()?.parse().ok()?;
    let minute: u32 = t.next()?.parse().ok()?;
    let second: u32 = t.next()?.parse().ok()?;
    if t.next().is_some() || hour > 23 || minute > 59 || second > 60 {
        return None;
    }
    let millis: u32 = match frac {
        Some(f) if !f.is_empty() => {
            let mut padded = [b'0'; 3];
            for (dst, src) in padded.iter_mut().zip(f.bytes()) {
                if !src.is_ascii_digit() {
                    return None;
                }
                *dst = src;
            }
            std::str::from_utf8(&padded).ok()?.parse().ok()?
        }
        _ => 0,
    };
    // Howard Hinnant's civil_from_days inverse: days since 1970-01-01.
    let y = year - i64::from(month <= 2);
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = y - era * 400;
    let m = i64::from(month);
    let doy = (153 * (m + if m > 2 { -3 } else { 9 }) + 2) / 5 + i64::from(day) - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    let days = era * 146_097 + doe - 719_468;
    let secs = days * 86_400 + i64::from(hour) * 3_600 + i64::from(minute) * 60 + i64::from(second);
    Some(secs as f64 * 1000.0 + f64::from(millis))
}

/// Derives a concise branch/tag/location label from SVN's `relative-url` (e.g. `^/trunk`,
/// `^/branches/release-1.0/sub`, `^/tags/v1.0`) or falls back to `url`.
pub(crate) fn derive_branch_label(relative_url: Option<&str>, url: &str) -> Option<String> {
    if let Some(rel) = relative_url {
        let trimmed = rel.trim().trim_start_matches('^').trim_matches('/');
        if trimmed.is_empty() {
            return Some("root".to_owned());
        }
        let parts: Vec<&str> = trimmed.split('/').filter(|s| !s.is_empty()).collect();
        return match parts.as_slice() {
            ["trunk", ..] => Some("trunk".to_owned()),
            ["branches", name, ..] => Some(format!("branches/{name}")),
            ["tags", name, ..] => Some(format!("tags/{name}")),
            _ => Some(trimmed.to_owned()),
        };
    }
    url.trim_end_matches('/').rsplit('/').find(|s| !s.is_empty()).map(ToOwned::to_owned)
}

pub(crate) fn parse_info(xml: &[u8]) -> IdeResult<ParsedInfo> {
    let text = String::from_utf8_lossy(xml);
    let mut reader = Reader::from_str(&text);
    let mut info = ParsedInfo::default();
    let mut saw_entry = false;
    let mut in_entry = false;
    let mut in_wc_info = false;
    let mut in_repo = false;
    let mut in_commit = false;
    let mut in_lock = false;
    let mut in_conflict = false;
    let mut current_tag: Option<String> = None;
    let mut buf = String::new();
    let mut conflict = ParsedConflictFiles::default();
    let mut depth = 0usize;

    loop {
        match reader.read_event().map_err(xml_err)? {
            Event::Start(e) => {
                depth += 1;
                let name = e.local_name().into_inner();
                match name {
                    "entry" if !in_entry => {
                        saw_entry = true;
                        in_entry = true;
                        info.kind = attr(&e, "kind");
                        info.revision = attr(&e, "revision").and_then(|v| v.parse().ok()).unwrap_or(0);
                    }
                    "wc-info" if in_entry => in_wc_info = true,
                    "repository" if in_entry => in_repo = true,
                    "commit" if in_entry => {
                        in_commit = true;
                        info.last_changed_rev = attr(&e, "revision").and_then(|v| v.parse().ok());
                    }
                    "lock" if in_entry => in_lock = true,
                    "conflict" if in_entry => {
                        in_conflict = true;
                        conflict = ParsedConflictFiles::default();
                    }
                    _ => {
                        current_tag = Some(name.to_owned());
                        buf.clear();
                    }
                }
            }
            Event::Text(t) if current_tag.is_some() => {
                buf.push_str(&t.xml_content(XmlVersion::Implicit1_0));
            }
            Event::GeneralRef(r) if current_tag.is_some() => {
                push_general_ref(&mut buf, &r)?;
            }
            Event::End(e) => {
                depth = depth.saturating_sub(1);
                let name = e.local_name().into_inner();
                match name {
                    "entry" if in_entry => {
                        in_entry = false;
                        break;
                    }
                    "wc-info" => in_wc_info = false,
                    "repository" => in_repo = false,
                    "commit" => in_commit = false,
                    "lock" => in_lock = false,
                    "conflict" => {
                        in_conflict = false;
                        if info.conflict.is_none() {
                            info.conflict = Some(std::mem::take(&mut conflict));
                        }
                    }
                    _ => {
                        if let Some(tag) = current_tag.take()
                            && tag == name
                        {
                            let val = buf.trim().to_owned();
                            if in_conflict {
                                match tag.as_str() {
                                    "prev-base-file" if !val.is_empty() => conflict.prev_base_file = Some(val),
                                    "prev-wc-file" if !val.is_empty() => conflict.prev_wc_file = Some(val),
                                    "cur-base-file" if !val.is_empty() => conflict.cur_base_file = Some(val),
                                    "prop-reject-file" if !val.is_empty() => conflict.prop_reject_file = Some(val),
                                    _ => {}
                                }
                            } else if in_wc_info {
                                match tag.as_str() {
                                    "wcroot-abspath" if !val.is_empty() => info.wc_root = Some(val),
                                    "depth" if !val.is_empty() => info.depth = Some(val),
                                    "schedule" if !val.is_empty() => info.schedule = Some(val),
                                    "wc-format" if !val.is_empty() => info.wc_format = Some(val),
                                    _ => {}
                                }
                            } else if in_repo {
                                match tag.as_str() {
                                    "root" => info.repo_root_url = val,
                                    "uuid" if !val.is_empty() => info.uuid = Some(val),
                                    _ => {}
                                }
                            } else if in_commit {
                                match tag.as_str() {
                                    "author" if !val.is_empty() => info.last_changed_author = Some(val),
                                    "date" => info.last_changed_time_ms = parse_svn_timestamp_ms(&val),
                                    _ => {}
                                }
                            } else if in_lock {
                                match tag.as_str() {
                                    "owner" if !val.is_empty() => info.lock_owner = Some(val),
                                    "comment" if !val.is_empty() => info.lock_comment = Some(val),
                                    _ => {}
                                }
                            } else if in_entry {
                                match tag.as_str() {
                                    "url" => info.url = val,
                                    "relative-url" if !val.is_empty() => info.relative_url = Some(val),
                                    _ => {}
                                }
                            }
                        }
                        buf.clear();
                    }
                }
            }
            Event::Eof => {
                if depth != 0 {
                    return Err(xml_err("unexpected end of XML"));
                }
                break;
            }
            _ => {}
        }
    }
    if !saw_entry || in_entry {
        return Err(xml_err("incomplete or missing <entry> in svn info XML"));
    }
    Ok(info)
}

pub(crate) fn parse_status(xml: &[u8]) -> IdeResult<Vec<ParsedStatusEntry>> {
    let text = String::from_utf8_lossy(xml);
    let mut reader = Reader::from_str(&text);
    let mut entries = Vec::new();
    let mut current: Option<ParsedStatusEntry> = None;
    let mut in_wc_status = false;
    let mut in_repos_status = false;
    let mut in_lock = false;
    let mut current_tag: Option<String> = None;
    let mut buf = String::new();
    let mut depth = 0usize;

    loop {
        match reader.read_event().map_err(xml_err)? {
            Event::Start(e) => {
                depth += 1;
                let name = e.local_name().into_inner();
                match name {
                    "entry" => {
                        current = Some(ParsedStatusEntry {
                            path: attr(&e, "path").unwrap_or_default(),
                            ..Default::default()
                        });
                    }
                    "wc-status" if current.is_some() => {
                        in_wc_status = true;
                        if let Some(entry) = &mut current {
                            entry.item = attr(&e, "item").unwrap_or_default();
                            entry.props = attr(&e, "props").unwrap_or_else(|| "none".to_owned());
                            entry.revision = attr(&e, "revision").and_then(|v| v.parse().ok());
                            entry.copied = attr(&e, "copied").as_deref() == Some("true");
                            entry.moved_from = attr(&e, "moved-from");
                            entry.moved_to = attr(&e, "moved-to");
                            entry.tree_conflicted = attr(&e, "tree-conflicted").as_deref() == Some("true");
                        }
                    }
                    "repos-status" if current.is_some() => {
                        in_repos_status = true;
                        if let Some(entry) = &mut current {
                            entry.repos_item = attr(&e, "item");
                            entry.repos_props = attr(&e, "props");
                        }
                    }
                    "commit" if in_repos_status => {
                        if let Some(entry) = &mut current {
                            entry.repos_rev = attr(&e, "revision").and_then(|v| v.parse().ok());
                        }
                    }
                    "lock" if in_wc_status => in_lock = true,
                    _ => {
                        current_tag = Some(name.to_owned());
                        buf.clear();
                    }
                }
            }
            Event::Empty(e) => {
                let name = e.local_name().into_inner();
                if let Some(entry) = &mut current {
                    match name {
                        "wc-status" => {
                            entry.item = attr(&e, "item").unwrap_or_default();
                            entry.props = attr(&e, "props").unwrap_or_else(|| "none".to_owned());
                            entry.revision = attr(&e, "revision").and_then(|v| v.parse().ok());
                            entry.copied = attr(&e, "copied").as_deref() == Some("true");
                            entry.moved_from = attr(&e, "moved-from");
                            entry.moved_to = attr(&e, "moved-to");
                            entry.tree_conflicted = attr(&e, "tree-conflicted").as_deref() == Some("true");
                        }
                        "repos-status" => {
                            entry.repos_item = attr(&e, "item");
                            entry.repos_props = attr(&e, "props");
                        }
                        _ => {}
                    }
                }
            }
            Event::Text(t) if current_tag.is_some() => {
                buf.push_str(&t.xml_content(XmlVersion::Implicit1_0));
            }
            Event::GeneralRef(r) if current_tag.is_some() => {
                push_general_ref(&mut buf, &r)?;
            }
            Event::End(e) => {
                depth = depth.saturating_sub(1);
                let name = e.local_name().into_inner();
                match name {
                    "entry" => {
                        if let Some(entry) = current.take() {
                            entries.push(entry);
                        }
                    }
                    "wc-status" => in_wc_status = false,
                    "repos-status" => in_repos_status = false,
                    "lock" => in_lock = false,
                    _ => {
                        if let Some(tag) = current_tag.take()
                            && tag == name
                            && let Some(entry) = &mut current
                        {
                            let val = buf.trim().to_owned();
                            if in_lock && tag == "owner" && !val.is_empty() {
                                entry.lock_owner = Some(val);
                            } else if in_repos_status {
                                match tag.as_str() {
                                    "author" if !val.is_empty() => entry.repos_author = Some(val),
                                    "date" => entry.repos_time_ms = parse_svn_timestamp_ms(&val),
                                    _ => {}
                                }
                            }
                        }
                        buf.clear();
                    }
                }
            }
            Event::Eof => {
                if depth != 0 {
                    return Err(xml_err("unexpected end of XML"));
                }
                break;
            }
            _ => {}
        }
    }
    Ok(entries)
}

pub(crate) fn parse_log(xml: &[u8]) -> IdeResult<Vec<ParsedLogEntry>> {
    let text = String::from_utf8_lossy(xml);
    let mut reader = Reader::from_str(&text);
    let mut entries = Vec::new();
    let mut current: Option<ParsedLogEntry> = None;
    let mut current_path: Option<ParsedLogPath> = None;
    let mut current_tag: Option<String> = None;
    let mut buf = String::new();
    let mut depth = 0usize;

    loop {
        match reader.read_event().map_err(xml_err)? {
            Event::Start(e) => {
                depth += 1;
                let name = e.local_name().into_inner();
                match name {
                    "logentry" => {
                        current = Some(ParsedLogEntry {
                            revision: attr(&e, "revision").and_then(|v| v.parse().ok()).unwrap_or(0),
                            ..Default::default()
                        });
                    }
                    "path" if current.is_some() => {
                        current_path = Some(ParsedLogPath {
                            path: String::new(),
                            action: attr(&e, "action").unwrap_or_default(),
                            kind: attr(&e, "kind"),
                            copyfrom_path: attr(&e, "copyfrom-path"),
                            copyfrom_rev: attr(&e, "copyfrom-rev").and_then(|v| v.parse().ok()),
                        });
                        buf.clear();
                    }
                    _ => {
                        current_tag = Some(name.to_owned());
                        buf.clear();
                    }
                }
            }
            Event::Text(t) if current_path.is_some() || current_tag.is_some() => {
                buf.push_str(&t.xml_content(XmlVersion::Implicit1_0));
            }
            Event::GeneralRef(r) if current_path.is_some() || current_tag.is_some() => {
                push_general_ref(&mut buf, &r)?;
            }
            Event::End(e) => {
                depth = depth.saturating_sub(1);
                let name = e.local_name().into_inner();
                match name {
                    "logentry" => {
                        if let Some(entry) = current.take() {
                            entries.push(entry);
                        }
                    }
                    "path" => {
                        if let (Some(entry), Some(mut p)) = (&mut current, current_path.take()) {
                            p.path = buf.trim().to_owned();
                            entry.paths.push(p);
                        }
                        buf.clear();
                    }
                    _ => {
                        if let Some(tag) = current_tag.take()
                            && tag == name
                            && let Some(entry) = &mut current
                        {
                            match tag.as_str() {
                                "author" => entry.author = buf.trim().to_owned(),
                                "date" => entry.time_ms = parse_svn_timestamp_ms(&buf).unwrap_or(0.0),
                                "msg" => entry.message = buf.trim_end_matches(['\r', '\n']).to_owned(),
                                _ => {}
                            }
                        }
                        buf.clear();
                    }
                }
            }
            Event::Eof => {
                if depth != 0 {
                    return Err(xml_err("unexpected end of XML"));
                }
                break;
            }
            _ => {}
        }
    }
    Ok(entries)
}

pub(crate) fn parse_blame(xml: &[u8]) -> IdeResult<Vec<ParsedBlameLine>> {
    let text = String::from_utf8_lossy(xml);
    let mut reader = Reader::from_str(&text);
    let mut lines = Vec::new();
    let mut current: Option<ParsedBlameLine> = None;
    let mut in_commit = false;
    let mut current_tag: Option<String> = None;
    let mut buf = String::new();
    let mut depth = 0usize;

    loop {
        match reader.read_event().map_err(xml_err)? {
            Event::Start(e) => {
                depth += 1;
                let name = e.local_name().into_inner();
                match name {
                    "entry" => {
                        current = Some(ParsedBlameLine {
                            line_number: attr(&e, "line-number").and_then(|v| v.parse().ok()).unwrap_or(0),
                            ..Default::default()
                        });
                    }
                    "commit" if current.is_some() => {
                        in_commit = true;
                        if let Some(line) = &mut current {
                            line.revision = attr(&e, "revision").and_then(|v| v.parse().ok());
                        }
                    }
                    _ => {
                        current_tag = Some(name.to_owned());
                        buf.clear();
                    }
                }
            }
            Event::Empty(e) => {
                let name = e.local_name().into_inner();
                if name == "entry" {
                    lines.push(ParsedBlameLine {
                        line_number: attr(&e, "line-number").and_then(|v| v.parse().ok()).unwrap_or(0),
                        ..Default::default()
                    });
                }
            }
            Event::Text(t) if current_tag.is_some() => {
                buf.push_str(&t.xml_content(XmlVersion::Implicit1_0));
            }
            Event::GeneralRef(r) if current_tag.is_some() => {
                push_general_ref(&mut buf, &r)?;
            }
            Event::End(e) => {
                depth = depth.saturating_sub(1);
                let name = e.local_name().into_inner();
                match name {
                    "entry" => {
                        if let Some(line) = current.take() {
                            lines.push(line);
                        }
                    }
                    "commit" => in_commit = false,
                    _ => {
                        if let Some(tag) = current_tag.take()
                            && tag == name
                            && in_commit
                            && let Some(line) = &mut current
                        {
                            match tag.as_str() {
                                "author" => line.author = buf.trim().to_owned(),
                                "date" => line.time_ms = parse_svn_timestamp_ms(&buf).unwrap_or(0.0),
                                _ => {}
                            }
                        }
                        buf.clear();
                    }
                }
            }
            Event::Eof => {
                if depth != 0 {
                    return Err(xml_err("unexpected end of XML"));
                }
                break;
            }
            _ => {}
        }
    }
    Ok(lines)
}

pub(crate) fn parse_diff_summarize(xml: &[u8]) -> IdeResult<Vec<ParsedDiffSummary>> {
    let text = String::from_utf8_lossy(xml);
    let mut reader = Reader::from_str(&text);
    let mut out = Vec::new();
    let mut current: Option<ParsedDiffSummary> = None;
    let mut buf = String::new();
    let mut depth = 0usize;

    loop {
        match reader.read_event().map_err(xml_err)? {
            Event::Start(e) => {
                depth += 1;
                if e.local_name().as_ref() == "path" {
                    current = Some(ParsedDiffSummary {
                        item: attr(&e, "item").unwrap_or_default(),
                        props: attr(&e, "props").unwrap_or_else(|| "none".to_owned()),
                        kind: attr(&e, "kind").unwrap_or_else(|| "file".to_owned()),
                        path: String::new(),
                    });
                    buf.clear();
                }
            }
            Event::Text(t) if current.is_some() => {
                buf.push_str(&t.xml_content(XmlVersion::Implicit1_0));
            }
            Event::GeneralRef(r) if current.is_some() => {
                push_general_ref(&mut buf, &r)?;
            }
            Event::End(e) => {
                depth = depth.saturating_sub(1);
                if e.local_name().as_ref() == "path" {
                    if let Some(mut item) = current.take() {
                        item.path = buf.trim().to_owned();
                        out.push(item);
                    }
                    buf.clear();
                }
            }
            Event::Eof => {
                if depth != 0 {
                    return Err(xml_err("unexpected end of XML"));
                }
                break;
            }
            _ => {}
        }
    }
    Ok(out)
}

pub(crate) fn parse_list(xml: &[u8]) -> IdeResult<Vec<ParsedListEntry>> {
    let text = String::from_utf8_lossy(xml);
    let mut reader = Reader::from_str(&text);
    let mut out = Vec::new();
    let mut current: Option<ParsedListEntry> = None;
    let mut in_commit = false;
    let mut current_tag: Option<String> = None;
    let mut buf = String::new();
    let mut depth = 0usize;

    loop {
        match reader.read_event().map_err(xml_err)? {
            Event::Start(e) => {
                depth += 1;
                let name = e.local_name().into_inner();
                match name {
                    "entry" => {
                        current = Some(ParsedListEntry {
                            kind: attr(&e, "kind").unwrap_or_else(|| "file".to_owned()),
                            ..Default::default()
                        });
                    }
                    "commit" if current.is_some() => {
                        in_commit = true;
                        if let Some(entry) = &mut current {
                            entry.revision = attr(&e, "revision").and_then(|v| v.parse().ok());
                        }
                    }
                    _ => {
                        current_tag = Some(name.to_owned());
                        buf.clear();
                    }
                }
            }
            Event::Text(t) if current_tag.is_some() => {
                buf.push_str(&t.xml_content(XmlVersion::Implicit1_0));
            }
            Event::GeneralRef(r) if current_tag.is_some() => {
                push_general_ref(&mut buf, &r)?;
            }
            Event::End(e) => {
                depth = depth.saturating_sub(1);
                let name = e.local_name().into_inner();
                match name {
                    "entry" => {
                        if let Some(entry) = current.take() {
                            out.push(entry);
                        }
                    }
                    "commit" => in_commit = false,
                    _ => {
                        if let Some(tag) = current_tag.take()
                            && tag == name
                            && let Some(entry) = &mut current
                        {
                            let val = buf.trim().to_owned();
                            if in_commit {
                                match tag.as_str() {
                                    "author" if !val.is_empty() => entry.author = Some(val),
                                    "date" => entry.time_ms = parse_svn_timestamp_ms(&val),
                                    _ => {}
                                }
                            } else if tag == "name" {
                                entry.name = val;
                            } else if tag == "size" {
                                entry.size = val.parse().ok();
                            }
                        }
                        buf.clear();
                    }
                }
            }
            Event::Eof => {
                if depth != 0 {
                    return Err(xml_err("unexpected end of XML"));
                }
                break;
            }
            _ => {}
        }
    }
    Ok(out)
}

pub(crate) fn parse_proplist(xml: &[u8]) -> IdeResult<Vec<SvnProperty>> {
    let text = String::from_utf8_lossy(xml);
    let mut reader = Reader::from_str(&text);
    let mut out = Vec::new();
    let mut current_name: Option<String> = None;
    let mut buf = String::new();
    let mut depth = 0usize;

    loop {
        match reader.read_event().map_err(xml_err)? {
            Event::Start(e) => {
                depth += 1;
                if e.local_name().as_ref() == "property" {
                    current_name = attr(&e, "name");
                    buf.clear();
                }
            }
            Event::Empty(e) if e.local_name().as_ref() == "property" => {
                if let Some(name) = attr(&e, "name") {
                    out.push(SvnProperty { name, value: String::new() });
                }
            }
            Event::Text(t) if current_name.is_some() => {
                buf.push_str(&t.xml_content(XmlVersion::Implicit1_0));
            }
            Event::GeneralRef(r) if current_name.is_some() => {
                push_general_ref(&mut buf, &r)?;
            }
            Event::End(e) => {
                depth = depth.saturating_sub(1);
                if e.local_name().as_ref() == "property" {
                    if let Some(name) = current_name.take() {
                        out.push(SvnProperty { name, value: buf.clone() });
                    }
                    buf.clear();
                }
            }
            Event::Eof => {
                if depth != 0 {
                    return Err(xml_err("unexpected end of XML"));
                }
                break;
            }
            _ => {}
        }
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn timestamp_parsing() {
        assert_eq!(parse_svn_timestamp_ms("1970-01-01T00:00:00.000000Z"), Some(0.0));
        assert_eq!(parse_svn_timestamp_ms("1970-01-01T00:00:01.5Z"), Some(1500.0));
        assert_eq!(parse_svn_timestamp_ms("2026-11-30T14:22:10.123456Z"), Some(1796048530123.0));
        assert_eq!(parse_svn_timestamp_ms("invalid"), None);
    }

    #[test]
    fn branch_label_derivation() {
        assert_eq!(derive_branch_label(Some("^/trunk"), "svn://h/r/trunk").as_deref(), Some("trunk"));
        assert_eq!(derive_branch_label(Some("^/trunk/sub/dir"), "svn://h/r/trunk/sub/dir").as_deref(), Some("trunk"));
        assert_eq!(
            derive_branch_label(Some("^/branches/feat-1"), "svn://h/r/branches/feat-1").as_deref(),
            Some("branches/feat-1")
        );
        assert_eq!(
            derive_branch_label(Some("^/tags/v1.0/app"), "svn://h/r/tags/v1.0/app").as_deref(),
            Some("tags/v1.0")
        );
        assert_eq!(derive_branch_label(Some("^/"), "svn://h/r").as_deref(), Some("root"));
        assert_eq!(derive_branch_label(None, "svn://h/repo/custom/").as_deref(), Some("custom"));
    }

    #[test]
    fn info_parser_reads_wc_and_conflict_files() {
        let xml = br#"<?xml version="1.0" encoding="UTF-8"?>
<info>
<entry kind="file" path="a.txt" revision="42">
<url>file:///repo/trunk/a.txt</url>
<relative-url>^/trunk/a.txt</relative-url>
<repository><root>file:///repo</root><uuid>1111-2222</uuid></repository>
<wc-info><wcroot-abspath>/tmp/wc</wcroot-abspath></wc-info>
<commit revision="41"><author>alice</author><date>2026-11-30T14:22:10.000000Z</date></commit>
<lock><owner>bob</owner><comment>editing</comment></lock>
<conflict type="text">
<prev-base-file>/tmp/wc/a.txt.r40</prev-base-file>
<prev-wc-file>/tmp/wc/a.txt.mine</prev-wc-file>
<cur-base-file>/tmp/wc/a.txt.r42</cur-base-file>
</conflict>
</entry>
</info>"#;
        let info = parse_info(xml).unwrap();
        assert_eq!(info.revision, 42);
        assert_eq!(info.wc_root.as_deref(), Some("/tmp/wc"));
        assert_eq!(info.repo_root_url, "file:///repo");
        assert_eq!(info.relative_url.as_deref(), Some("^/trunk/a.txt"));
        assert_eq!(info.uuid.as_deref(), Some("1111-2222"));
        assert_eq!(info.last_changed_rev, Some(41));
        assert_eq!(info.last_changed_author.as_deref(), Some("alice"));
        assert_eq!(info.lock_owner.as_deref(), Some("bob"));
        let c = info.conflict.unwrap();
        assert_eq!(c.prev_base_file.as_deref(), Some("/tmp/wc/a.txt.r40"));
        assert_eq!(c.prev_wc_file.as_deref(), Some("/tmp/wc/a.txt.mine"));
        assert_eq!(c.cur_base_file.as_deref(), Some("/tmp/wc/a.txt.r42"));
    }

    #[test]
    fn status_parser_handles_renames_and_remote_status() {
        let xml = br#"<?xml version="1.0" encoding="UTF-8"?>
<status><target path=".">
<entry path="/wc/new.txt">
<wc-status item="added" copied="true" moved-from="/wc/old.txt" props="none" revision="-1"/>
</entry>
<entry path="/wc/old.txt">
<wc-status item="deleted" moved-to="/wc/new.txt" props="none" revision="3"/>
</entry>
<entry path="/wc/remote.txt">
<wc-status item="normal" props="none" revision="3"/>
<repos-status item="modified" props="none"><commit revision="5"><author>bob</author><date>2026-11-30T00:00:00.000000Z</date></commit></repos-status>
</entry>
</target></status>"#;
        let entries = parse_status(xml).unwrap();
        assert_eq!(entries.len(), 3);
        assert_eq!(entries[0].item, "added");
        assert!(entries[0].copied);
        assert_eq!(entries[0].moved_from.as_deref(), Some("/wc/old.txt"));
        assert_eq!(entries[1].moved_to.as_deref(), Some("/wc/new.txt"));
        assert_eq!(entries[2].repos_item.as_deref(), Some("modified"));
        assert_eq!(entries[2].repos_rev, Some(5));
        assert_eq!(entries[2].repos_author.as_deref(), Some("bob"));
    }

    #[test]
    fn log_and_blame_parsers_decode_xml_entities() {
        let log_xml = br#"<?xml version="1.0" encoding="UTF-8"?>
<log>
<logentry revision="7">
<author>alice</author>
<date>2026-11-30T10:00:00.000000Z</date>
<paths>
<path prop-mods="false" text-mods="true" kind="file" copyfrom-path="/trunk/old &amp; 1.txt" copyfrom-rev="6" action="A">/trunk/new &amp; 2.txt</path>
</paths>
<msg>fix &lt;tag&gt;
second line</msg>
</logentry>
</log>"#;
        let logs = parse_log(log_xml).unwrap();
        assert_eq!(logs.len(), 1);
        assert_eq!(logs[0].revision, 7);
        assert_eq!(logs[0].message, "fix <tag>\nsecond line");
        assert_eq!(logs[0].paths[0].path, "/trunk/new & 2.txt");
        assert_eq!(logs[0].paths[0].copyfrom_path.as_deref(), Some("/trunk/old & 1.txt"));
        assert_eq!(logs[0].paths[0].copyfrom_rev, Some(6));

        let blame_xml = br#"<?xml version="1.0" encoding="UTF-8"?>
<blame><target path="a.txt">
<entry line-number="1"><commit revision="3"><author>alice</author><date>2026-11-30T10:00:00.000000Z</date></commit></entry>
<entry line-number="2"/>
</target></blame>"#;
        let blame = parse_blame(blame_xml).unwrap();
        assert_eq!(blame.len(), 2);
        assert_eq!(blame[0].revision, Some(3));
        assert_eq!(blame[0].author, "alice");
        assert_eq!(blame[1].revision, None);
    }

    #[test]
    fn parsers_reject_malformed_xml() {
        for broken in [&b"<broken><unclosed>"[..], &b"<info></wrong>"[..]] {
            assert!(parse_info(broken).is_err());
            assert!(parse_status(broken).is_err());
            assert!(parse_log(broken).is_err());
            assert!(parse_blame(broken).is_err());
            assert!(parse_list(broken).is_err());
            assert!(parse_diff_summarize(broken).is_err());
            assert!(parse_proplist(broken).is_err());
        }
    }
}
