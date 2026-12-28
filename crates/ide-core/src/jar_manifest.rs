//! JAR manifest headers for built artifacts and launch classpaths.

/// A continuation's leading space counts towards the 72-byte limit.
pub fn push_header(out: &mut String, mut line: &str) {
    let mut width = 72;
    while line.len() > width {
        let (head, tail) = line.split_at(line.floor_char_boundary(width));
        out.push_str(head);
        out.push_str("\r\n ");
        line = tail;
        width = 71;
    }
    out.push_str(line);
    out.push_str("\r\n");
}
