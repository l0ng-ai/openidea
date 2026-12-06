// Golden outputs from the Markdown CLI formatter, build PY-263.7307.351, margin 120.
use super::format_with_host;
use openidea_plugin::mock::MockHost;

// The reference scheme uses MIN_LINES_* for retention and MAX_LINES_* for insertion.
const KEEP_INSERT: [(usize, usize); 6] = [(0, 0), (0, 1), (1, 0), (2, 2), (2, 3), (3, 1)];

fn assert_matrix(input: &str, expected: [&str; KEEP_INSERT.len()]) {
    for ((keep, insert), expected) in KEEP_INSERT.into_iter().zip(expected) {
        let host = MockHost::install();
        host.set_setting("@openidea/format/right-margin", "120");
        for suffix in ["AroundHeading", "AroundBlock", "BetweenParagraphs"] {
            host.set_setting(&format!("keepBlankLines{suffix}"), &keep.to_string());
            host.set_setting(&format!("blankLines{suffix}"), &insert.to_string());
        }
        assert_eq!(format_with_host(input, None), expected, "keep={keep}, insert={insert}");
    }
}

#[test]
fn code() {
    assert_matrix(
        "Before\n```text\n a  b\n```\nAfter\n",
        [
            "Before\n```text\n a  b\n```\nAfter\n",
            "Before\n\n```text\n a  b\n```\n\nAfter\n",
            "Before\n```text\n a  b\n```\nAfter\n",
            "Before\n\n\n```text\n a  b\n```\n\n\nAfter\n",
            "Before\n\n\n\n```text\n a  b\n```\n\n\n\nAfter\n",
            "Before\n\n```text\n a  b\n```\n\nAfter\n",
        ],
    );
}

#[test]
fn heading() {
    assert_matrix(
        "Intro\n#   Title\nNext\n\n\n\n\n\n#   Two\nEnd\n",
        [
            "Intro\n# Title\nNext\n# Two\nEnd\n",
            "Intro\n\n# Title\n\nNext\n\n# Two\n\nEnd\n",
            "Intro\n# Title\nNext\n\n# Two\nEnd\n",
            "Intro\n\n\n# Title\n\n\nNext\n\n\n# Two\n\n\nEnd\n",
            "Intro\n\n\n\n# Title\n\n\n\nNext\n\n\n\n# Two\n\n\n\nEnd\n",
            "Intro\n\n# Title\n\nNext\n\n\n\n# Two\n\nEnd\n",
        ],
    );
}

#[test]
fn list() {
    assert_matrix(
        "Before\n- One\n- Two\n\n\n\n\n\n1. Three\n+ Four\n\nEnd\n",
        [
            "Before\n- One\n- Two\n\n\n1. Three\n+ Four\nEnd\n",
            "Before\n\n- One\n- Two\n\n\n1. Three\n+ Four\n\nEnd\n",
            "Before\n- One\n- Two\n\n\n1. Three\n\n+ Four\n\nEnd\n",
            "Before\n\n\n- One\n- Two\n\n\n1. Three\n\n\n+ Four\n\n\nEnd\n",
            "Before\n\n\n\n- One\n- Two\n\n\n1. Three\n\n\n+ Four\n\n\n\nEnd\n",
            "Before\n\n- One\n- Two\n\n\n\n1. Three\n\n\n\n+ Four\n\nEnd\n",
        ],
    );
}

#[test]
fn paragraph() {
    assert_matrix(
        "First  part\n\n\n\n\n\nSecond  part\n\nThird  part\n",
        [
            "First part\nSecond part\nThird part\n",
            "First part\n\nSecond part\n\nThird part\n",
            "First part\n\nSecond part\n\nThird part\n",
            "First part\n\n\nSecond part\n\n\nThird part\n",
            "First part\n\n\n\nSecond part\n\n\n\nThird part\n",
            "First part\n\n\n\nSecond part\n\nThird part\n",
        ],
    );
}

#[test]
fn quote_tight() {
    assert_matrix("Intro\n>Quote  words.\n\nAfter\n", ["Intro\n> Quote words.\n\nAfter\n"; KEEP_INSERT.len()]);
}

#[test]
fn table() {
    assert_matrix(
        "# Heading\n| x | y |\n|---|---|\n\n\n\n# Heading\n",
        [
            "# Heading\n| x | y |\n|---|---|\n# Heading\n",
            "# Heading\n\n| x | y |\n|---|---|\n\n# Heading\n",
            "# Heading\n| x | y |\n|---|---|\n\n# Heading\n",
            "# Heading\n\n\n| x | y |\n|---|---|\n\n\n# Heading\n",
            "# Heading\n\n\n\n| x | y |\n|---|---|\n\n\n\n# Heading\n",
            "# Heading\n\n| x | y |\n|---|---|\n\n\n\n# Heading\n",
        ],
    );
}
