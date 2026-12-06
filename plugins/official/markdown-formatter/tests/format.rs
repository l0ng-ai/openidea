use openidea_plugin::language_features::{Document, FormatOptions, LanguageFeatures};
use openidea_plugin::{Position, Range, text};
use openidea_plugin_markdown_formatter::MarkdownFormatter;

mod blank_line_matrix;

fn format(source: &str, range: Option<Range>) -> String {
    let _host = openidea_plugin::mock::MockHost::install();
    format_with_host(source, range)
}

fn format_with_host(source: &str, range: Option<Range>) -> String {
    let doc = Document { language: "markdown".into(), text: source.into(), ..Document::default() };
    let edits = MarkdownFormatter.format(&doc, range, FormatOptions { tab_size: 4, insert_spaces: true }).unwrap();
    let mut formatted = source.to_owned();
    for edit in edits.iter().rev() {
        let start = text::offset(source, edit.range.start).unwrap();
        let end = text::offset(source, edit.range.end).unwrap();
        formatted.replace_range(start..end, &edit.text);
    }
    formatted
}

#[test]
fn normalizes_heading_and_paragraph_spacing() {
    assert_eq!(format("#   Heading\nParagraph  text\n", None), "# Heading\n\nParagraph text\n");
}

#[test]
fn applies_the_configured_blank_lines_around_atx_headings() {
    let host = openidea_plugin::mock::MockHost::install();
    host.set_setting("blankLinesAroundHeading", "2");
    let input = "Intro\n#   Title\nNext\n\n\n\n#   Two\nEnd\n";
    let expected = "Intro\n\n\n# Title\n\n\nNext\n\n\n# Two\n\n\nEnd\n";
    assert_eq!(format_with_host(input, None), expected);
}

#[test]
fn applies_the_configured_blank_lines_between_paragraphs() {
    let host = openidea_plugin::mock::MockHost::install();
    host.set_setting("blankLinesBetweenParagraphs", "3");
    assert_eq!(
        format_with_host("First  part\n\n\n\nSecond  part\n\nThird  part\n", None),
        "First part\n\n\n\nSecond part\n\n\n\nThird part\n"
    );
}

#[test]
fn keeps_existing_paragraph_breaks_up_to_the_configured_limit() {
    let host = openidea_plugin::mock::MockHost::install();
    host.set_setting("keepBlankLinesBetweenParagraphs", "3");
    let input = "First  part\n\n\n\n\n\nSecond  part\n\nThird  part\n";
    let expected = "First part\n\n\n\nSecond part\n\nThird part\n";
    assert_eq!(format_with_host(input, None), expected);
}

#[test]
fn uses_the_retained_block_limit_as_the_minimum_between_adjacent_lists() {
    let host = openidea_plugin::mock::MockHost::install();
    host.set_setting("blankLinesAroundBlock", "3");
    host.set_setting("keepBlankLinesAroundBlock", "2");
    let input = "Before\n- One\n- Two\n\n\n\n\n\n1. Three\n+ Four\n\nEnd\n";
    let expected = "Before\n\n\n\n- One\n- Two\n\n\n1. Three\n\n\n+ Four\n\n\n\nEnd\n";
    assert_eq!(format_with_host(input, None), expected);
}

#[test]
fn uses_block_spacing_where_a_table_meets_an_atx_heading() {
    let host = openidea_plugin::mock::MockHost::install();
    host.set_setting("blankLinesAroundHeading", "2");
    let input = "#   Heading\n| key | value |\n| --- | --- |\n| x | longer |\n\n\n\n#   Heading\n";
    let expected = "# Heading\n\n| key | value  |\n|-----|--------|\n| x   | longer |\n\n# Heading\n";
    assert_eq!(format_with_host(input, None), expected);
}

#[test]
fn preserves_blank_lines_around_quotes_without_a_specific_spacing_rule() {
    let input = "Intro\n\n\n\n>Quote  words.\n\n\n\nAfter\n";
    assert_eq!(format(input, None), input.replace(">Quote  words", "> Quote words"));
}

#[test]
fn keeps_a_quote_adjacent_to_its_preceding_paragraph() {
    assert_eq!(format("Intro\n>Quote  words.\n\nAfter\n", None), "Intro\n> Quote words.\n\nAfter\n");
}

#[test]
fn preserves_blank_lines_before_setext_headings() {
    let input = "Title\n=====\n\n\n\nSome text.\n\n\n\nA second title\n-----\nEnd.\n";
    assert_eq!(format(input, None), input);
}

#[test]
fn bounds_blank_lines_between_lists_with_different_marker_kinds() {
    let input = "Before\n- One\n- Two\n\n\n\n1. Three\n\nEnd\n";
    assert_eq!(format(input, None), "Before\n\n- One\n- Two\n\n\n1. Three\n\nEnd\n");
}

#[test]
fn wraps_at_the_numeric_context_setting_from_the_host() {
    let host = openidea_plugin::mock::MockHost::install();
    host.set_setting("@openidea/format/right-margin", "20");
    let input = "Alpha beta gamma delta epsilon zeta.\n";
    assert_eq!(format_with_host(input, None), "Alpha beta gamma\ndelta epsilon zeta.\n");
}

#[test]
fn formats_a_selected_line_even_when_adjacent_lines_need_formatting() {
    let input = "Alpha  beta\nGamma  delta\n";
    let second_line = Range::new(Position::new(1, 0), Position::new(2, 0));
    assert_eq!(format(input, Some(second_line)), "Alpha  beta\nGamma delta\n");
}

#[test]
fn aligns_wide_bare_tables_without_turning_the_header_into_indented_code() {
    use pulldown_cmark::{Event, Options, Parser, Tag};
    for alignment in ["---:", ":---:"] {
        let input = format!("X | Y\n{alignment} | ---\nlongword | val\n");
        for selection in [None, Some(Range::new(Position::new(0, 0), Position::new(0, 1)))] {
            let actual = format(&input, selection);
            assert_ne!(actual, input);
            assert!(
                Parser::new_ext(&actual, Options::ENABLE_TABLES)
                    .any(|event| matches!(event, Event::Start(Tag::Table(_)))),
                "{actual:?}"
            );
            assert!(!actual.trim_start().starts_with('|'), "{actual:?}");
            assert_eq!(format(&actual, None), actual);
        }
    }
}

#[test]
fn moves_nested_item_continuations_with_their_marker() {
    let input = "- Parent\n  - Child\n\n    Second paragraph of child.\n\n    ```text\n    > Example\n    ```\n";
    let expected =
        "- Parent\n    - Child\n\n      Second paragraph of child.\n\n      ```text\n      > Example\n      ```\n";
    assert_eq!(format(input, None), expected);
    assert_eq!(format(expected, None), expected);
    let marker_line = Range::new(Position::new(1, 0), Position::new(2, 0));
    assert_eq!(format(input, Some(marker_line)), input);
}

#[test]
fn preserves_word_heading_and_list_spacing_when_their_rules_are_disabled() {
    let input = "#   Title\n\n*   Alpha  beta gamma.\n\nOne   two   three.\n\n>Quote  words.\n";
    let host = openidea_plugin::mock::MockHost::install();
    host.set_setting("spaceBetweenWords", "false");
    host.set_setting("spaceAfterHeadingMarker", "false");
    host.set_setting("spaceAfterListMarker", "false");
    let expected = input.replace(">Quote", "> Quote");
    assert_eq!(format_with_host(input, None), expected);
    assert_eq!(format_with_host(&expected, None), expected);
}

#[test]
fn wraps_compact_list_prose_at_the_content_column() {
    let input = "- Alpha beta gamma delta epsilon zeta eta theta.\n- Iota kappa lambda mu nu xi omicron.\n";
    let expected = "- Alpha beta gamma delta\n  epsilon zeta eta theta.\n- Iota kappa lambda mu nu\n  xi omicron.\n";
    let host = openidea_plugin::mock::MockHost::install();
    host.set_setting("@openidea/format/right-margin", "25");
    assert_eq!(format_with_host(input, None), expected);
    assert_eq!(format_with_host(expected, None), expected);
}

#[test]
fn wraps_a_task_list_continuation_under_the_bullet_not_the_checkbox() {
    let input = "- [ ] Alpha beta gamma delta epsilon zeta eta theta.\n";
    let expected = "- [ ] Alpha beta gamma\n  delta epsilon zeta eta\n  theta.\n";
    let host = openidea_plugin::mock::MockHost::install();
    host.set_setting("@openidea/format/right-margin", "25");
    assert_eq!(format_with_host(input, None), expected);
    assert_eq!(format_with_host(expected, None), expected);
}

#[test]
fn wraps_before_the_word_attached_to_a_link() {
    let input = "Alpha beta gamma delta over [x](https://example.test/a).\n";
    let expected = "Alpha beta gamma delta\nover [x](https://example.test/a).\n";
    let host = openidea_plugin::mock::MockHost::install();
    host.set_setting("@openidea/format/right-margin", "34");
    assert_eq!(format_with_host(input, None), expected);
}

#[test]
fn preserves_an_existing_soft_break_next_to_inline_code() {
    let input = "Read the `first example`\nthen proceed to the next part.\n\nRead this\n`second example`.\n";
    let host = openidea_plugin::mock::MockHost::install();
    host.set_setting("@openidea/format/right-margin", "120");
    host.set_setting("keepLineBreaks", "false");
    assert_eq!(format_with_host(input, None), input);
}

#[test]
fn wraps_before_an_initial_link_group_when_neither_part_can_break() {
    let input = "- Label: https://example.test/a-very-long-path\n- **Label:** [reference](https://example.test/a-very-long-path)\n- Two words [reference](https://example.test/a-very-long-path)\n";
    let expected = "-\nLabel: https://example.test/a-very-long-path\n-\n**Label:** [reference](https://example.test/a-very-long-path)\n- Two\n  words [reference](https://example.test/a-very-long-path)\n";
    let host = openidea_plugin::mock::MockHost::install();
    host.set_setting("@openidea/format/right-margin", "25");
    assert_eq!(format_with_host(input, None), expected);
}

#[test]
fn wraps_before_an_overlong_initial_list_word() {
    let input =
        "- abcdefghijklmnopqrstuvwxyz\n- Two words abcdefghijklmnopqrstuvwxyz\n\n- [ ] abcdefghijklmnopqrstuvwxyz\n";
    let expected = "-\nabcdefghijklmnopqrstuvwxyz\n- Two words\n  abcdefghijklmnopqrstuvwxyz\n\n- [ ] \n  abcdefghijklmnopqrstuvwxyz\n";
    let host = openidea_plugin::mock::MockHost::install();
    host.set_setting("@openidea/format/right-margin", "16");
    host.set_setting("keepLineBreaks", "false");
    assert_eq!(format_with_host(input, None), expected);
}

#[test]
fn recomposes_existing_soft_breaks_inside_list_items_when_requested() {
    let input = "- Alpha beta\n  gamma delta epsilon zeta eta theta.\n- Iota kappa lambda.\n";
    let expected = "- Alpha beta gamma delta\n  epsilon zeta eta theta.\n- Iota kappa lambda.\n";
    let host = openidea_plugin::mock::MockHost::install();
    host.set_setting("@openidea/format/right-margin", "25");
    host.set_setting("keepLineBreaks", "false");
    assert_eq!(format_with_host(input, None), expected);
    assert_eq!(format_with_host(expected, None), expected);
}

#[test]
fn keeps_list_attribute_lines_separate_when_recomposing_prose() {
    let input = "- Alpha\n  beta\n  {.feature}\n";
    let host = openidea_plugin::mock::MockHost::install();
    host.set_setting("keepLineBreaks", "false");
    assert_eq!(format_with_host(input, None), "- Alpha beta\n  {.feature}\n");
}

#[test]
fn keeps_a_line_starting_with_a_hash_separate_when_recomposing_prose() {
    let input = "Other paragraph with newline too early\n#Other header\n";
    let host = openidea_plugin::mock::MockHost::install();
    host.set_setting("@openidea/format/right-margin", "40");
    host.set_setting("keepLineBreaks", "false");
    assert_eq!(format_with_host(input, None), input);
}

#[test]
fn joins_a_list_continuation_immediately_after_an_opening_parenthesis() {
    let input = "- Read (\n  the short note) today.\n";
    let host = openidea_plugin::mock::MockHost::install();
    host.set_setting("@openidea/format/right-margin", "40");
    host.set_setting("keepLineBreaks", "false");
    assert_eq!(format_with_host(input, None), "- Read (the short note) today.\n");
}

#[test]
fn preserves_extra_blank_lines_between_separate_lists() {
    let input = "- Unordered item\n\n\n1. Ordered item\n";
    assert_eq!(format(input, None), input);
}

#[test]
fn preserves_the_existing_indent_of_an_independent_list_in_a_quote() {
    let input = "> 1. First\n>   + An indented bullet\n> 2. Second\n";
    assert_eq!(format(input, None), input);
}

#[test]
fn changes_markers_in_the_entire_selected_list_without_renumbering() {
    let input =
        "* First\n* Second\n\nText\n\n+ Third\n+ Fourth\n\n3. Three\n8. Eight\n\n```md\n* Literal\n3. Literal\n```\n";
    let host = openidea_plugin::mock::MockHost::install();
    host.set_setting("unorderedListMarker", "\"dash\"");
    host.set_setting("orderedListMarker", "\"parenthesis\"");
    let selection = Range::new(Position::new(1, 2), Position::new(1, 5));
    let partial = input.replacen("* First\n* Second", "- First\n- Second", 1);
    assert_eq!(format_with_host(input, Some(selection)), partial);
    let full = partial.replacen("+ Third\n+ Fourth", "- Third\n- Fourth", 1).replacen(
        "3. Three\n8. Eight",
        "3) Three\n8) Eight",
        1,
    );
    assert_eq!(format_with_host(input, None), full);
    assert_eq!(format_with_host(&full, None), full);
}

#[test]
fn merges_adjacent_lists_with_forced_markers_without_making_them_loose() {
    let input = "* Alpha\n- Beta\n+ Gamma\n  * Child\n  - Another child\n";
    let expected = "- Alpha\n- Beta\n- Gamma\n    - Child\n    - Another child\n";
    let host = openidea_plugin::mock::MockHost::install();
    host.set_setting("unorderedListMarker", "\"dash\"");
    assert_eq!(format_with_host(input, None), expected);
    assert_eq!(format_with_host(expected, None), expected);
}

#[test]
fn keeps_markers_when_a_rewrite_would_create_a_thematic_break() {
    let input = "+ - -\n+ Item\n\nText\n\n* Other\n";
    let host = openidea_plugin::mock::MockHost::install();
    host.set_setting("unorderedListMarker", "\"dash\"");
    let range = Range::new(Position::new(1, 2), Position::new(1, 6));
    assert_eq!(format_with_host(input, Some(range)), input);
}

#[test]
fn preserves_markers_and_normalizes_nested_indents() {
    let expected = "* Parent\n    * Child\n        * Leaf\n\n1. Numbered\n    - Nested\n";
    assert_eq!(format("*  Parent\n   *  Child\n      * Leaf\n\n1. Numbered\n   - Nested\n", None), expected);
    assert_eq!(format(expected, None), expected);
}

#[test]
fn formats_a_whole_table_when_the_selection_intersects_one_cell() {
    let input = "#   Outside before\n\n| key| Value |\n|---|----|\n| α | longer |\n\n#   Outside after\n";
    let expected = "#   Outside before\n\n| key | Value  |\n|-----|--------|\n| α   | longer |\n\n#   Outside after\n";
    let selected_key = Range::new(Position::new(2, 2), Position::new(2, 5));
    assert_eq!(format(input, Some(selected_key)), expected);
    let adjacent = Range::new(Position::new(1, 0), Position::new(2, 0));
    assert_eq!(format(input, Some(adjacent)), expected);
    let nearby = Range::new(Position::new(0, 0), Position::new(0, 2));
    assert_eq!(format(input, Some(nearby)), input.replacen("#   Outside before", "# Outside before", 1));
    let host = openidea_plugin::mock::MockHost::install();
    host.set_setting("formatTables", "false");
    assert_eq!(format_with_host(input, Some(selected_key)), input);
}

#[test]
fn formats_tables_without_outer_pipes_without_adding_them() {
    let input = "#   Outside\n\nkey | Value\n--- | ----\nα | longer\n\n#   After\n";
    let expected = "#   Outside\n\n key | Value  \n-----|--------\n α   | longer \n\n#   After\n";
    let cell = Range::new(Position::new(2, 0), Position::new(2, 3));
    assert_eq!(format(input, Some(cell)), expected);
    assert_eq!(format(expected, Some(cell)), expected);
}

#[test]
fn keeps_container_indentation_when_reformatting_bare_tables_again() {
    for (input, expected) in [
        ("> key | Value\n> --- | ----\n> α | longer\n", ">  key | Value  \n> -----|--------\n>  α   | longer \n"),
        (
            "- Item\n\n  key | Value\n  --- | ----\n  α | longer\n",
            "- Item\n\n   key | Value  \n  -----|--------\n   α   | longer \n",
        ),
    ] {
        let line = u32::from(input.starts_with('-')) * 2;
        let cell = Range::new(Position::new(line, 2), Position::new(line, 5));
        assert_eq!(format(input, Some(cell)), expected);
        assert_eq!(format(expected, Some(cell)), expected);
    }
}

#[test]
fn normalizes_only_the_selected_text_with_utf16_positions() {
    let source = "😀  outside\n\n😀  inside\n\n#   Outside\n";
    let range = Range::new(Position::new(2, 2), Position::new(2, 10));
    assert_eq!(format(source, Some(range)), "😀  outside\n\n😀 inside\n\n#   Outside\n");
}

#[test]
fn leaves_code_and_hard_breaks_intact() {
    let source = "A  paragraph    \nstill here.\n\n```text\na  b\n```\n\n`a  b` and [link](https://example.test/)\n";
    let expected = source.replacen("A  paragraph", "A paragraph", 1);
    assert_eq!(format(source, None), expected);
}

#[test]
fn removes_top_level_paragraph_indentation_without_touching_indented_code() {
    let input = "  First paragraph.\n\n    a  b\n\n Paragraph with\n  another line.\n";
    let expected = "First paragraph.\n\n    a  b\n\nParagraph with\nanother line.\n";
    assert_eq!(format(input, None), expected);
    assert_eq!(format(expected, None), expected);
}

#[test]
fn removes_trailing_spaces_between_paragraphs_but_preserves_hard_breaks_within_them() {
    let input = "First line.   \nSecond line.   \n\nNext paragraph.\n";
    let expected = "First line.   \nSecond line.\n\nNext paragraph.\n";
    assert_eq!(format(input, None), expected);
    assert_eq!(format(expected, None), expected);
}

#[test]
fn keeps_existing_end_of_file_whitespace_without_a_line_ending() {
    assert_eq!(format("Alpha   beta ", None), "Alpha beta ");
}

#[test]
fn clears_whitespace_between_list_items_without_touching_code() {
    let input = "- First item\n  \n- Second item\n\n  ```text\n    \n  ```\n";
    let expected = "- First item\n\n- Second item\n\n  ```text\n    \n  ```\n";
    assert_eq!(format(input, None), expected);
    assert_eq!(format(expected, None), expected);
}

#[test]
fn trims_list_item_endings_without_removing_internal_hard_breaks() {
    let input = "- First line.   \n  Second line.   \n- Other item.   \n";
    let expected = "- First line.   \n  Second line.\n- Other item.\n";
    assert_eq!(format(input, None), expected);
    assert_eq!(format(expected, None), expected);
}

#[test]
fn trims_trailing_spaces_when_a_fence_ends_the_quoted_paragraph() {
    let input = "> Intro.   \n> ```text\n> a  b  \n> ```\n";
    let expected = "> Intro.\n> ```text\n> a  b  \n> ```\n";
    assert_eq!(format(input, None), expected);
    assert_eq!(format(expected, None), expected);
}

#[test]
fn separates_prose_after_a_pipe_table_even_when_cell_alignment_is_disabled() {
    let input = "| A | B |\n| --- | --- |\n| red | blue |\nOrdinary paragraph.\n";
    let expected = "| A | B |\n| --- | --- |\n| red | blue |\n\nOrdinary paragraph.\n";
    let host = openidea_plugin::mock::MockHost::install();
    host.set_setting("formatTables", "false");
    assert_eq!(format_with_host(input, None), expected);
    assert_eq!(format_with_host(expected, None), expected);
}

#[test]
fn aligns_table_row_indentation_without_aligning_cells_when_disabled() {
    let input = "| A | B |\n| --- | --- |\n        | red |  blue |\n";
    let expected = "| A | B |\n| --- | --- |\n| red |  blue |\n";
    let host = openidea_plugin::mock::MockHost::install();
    host.set_setting("formatTables", "false");
    assert_eq!(format_with_host(input, None), expected);
    assert_eq!(format_with_host(expected, None), expected);
}

#[test]
fn preserves_leading_internal_and_trailing_tabs_when_aligning_cells() {
    let input = "| Key | Value |\n| --- | --- |\n| v | \tAB\tCD\t |\n";
    let expected = "| Key | Value |\n|-----|-------|\n| v   | \tAB\tCD\t  |\n";
    assert_eq!(format(input, None), expected);
    assert_eq!(format(expected, None), expected);
}

#[test]
fn aligns_table_columns_and_preserves_alignment_markers() {
    let source = "| Item| Value |\n|:-----|------:|\n| long item | 3 |\n";
    let expected = "| Item      | Value |\n|:----------|------:|\n| long item |     3 |\n";
    assert_eq!(format(source, None), expected);
    assert_eq!(format(expected, None), expected);
}

#[test]
fn preserves_admonition_body_indentation_without_protecting_other_paragraphs() {
    let input =
        "!!! info\n    my  info\n\nOrdinary  text\n\n???+ note \"Title\"\n    quoted  body\n\nAnother  paragraph\n";
    let expected =
        "!!! info\n    my  info\n\nOrdinary text\n\n???+ note \"Title\"\n    quoted  body\n\nAnother paragraph\n";
    assert_eq!(format(input, None), expected);
    assert_eq!(format(expected, None), expected);
    assert_eq!(format("!!! 123\nordinary  text\n", None), "!!! 123\nordinary text\n");
}

#[test]
fn follows_the_configured_table_style_or_leaves_tables_alone() {
    let source = "| Name|Meaning |\n|:-----|------:|\n| a| first |\n";
    let host = openidea_plugin::mock::MockHost::install();
    host.set_setting("formatTables", "false");
    assert_eq!(format_with_host(source, None), source);
    host.set_setting("formatTables", "true");
    host.set_setting("tableStyle", "\"compact\"");
    let compact = "| Name | Meaning |\n| :--- | ---: |\n| a | first |\n";
    assert_eq!(format_with_host(source, None), compact);
    assert_eq!(format_with_host(compact, None), compact);
    host.set_setting("tableStyle", "\"tight\"");
    let tight = "|Name|Meaning|\n|:---|---:|\n|a|first|\n";
    assert_eq!(format_with_host(source, None), tight);
    assert_eq!(format_with_host(tight, None), tight);
}

#[test]
fn fits_quote_content_before_adding_continuation_markers() {
    let input = "> Alpha beta aaa bbb ccc ddd eee\n";
    let expected = "> Alpha beta\n> aaa bbb ccc\n> ddd eee\n";
    let host = openidea_plugin::mock::MockHost::install();
    host.set_setting("@openidea/format/right-margin", "12");
    assert_eq!(format_with_host(input, None), expected);
}

#[test]
fn keeps_breaks_before_code_but_not_emphasis_or_parentheses() {
    let input = "First line\n**bold** continues.\n\nFirst line\n(code) continues.\n\nFirst line\n`code` continues.\n";
    let expected = "First line **bold** continues.\n\nFirst line (code) continues.\n\nFirst line\n`code` continues.\n";
    let host = openidea_plugin::mock::MockHost::install();
    host.set_setting("@openidea/format/right-margin", "120");
    host.set_setting("keepLineBreaks", "true");
    assert_eq!(format_with_host(input, None), expected);
    assert_eq!(format_with_host(expected, None), expected);
}

#[test]
fn wraps_after_glued_emphasis_only_when_the_following_text_overflows() {
    let input = "ab**bold**abcdefghijklmnopqrstuv\n\nab**bold**cd\n";
    let expected = "ab**bold**\nabcdefghijklmnopqrstuv\n\nab**bold**cd\n";
    let host = openidea_plugin::mock::MockHost::install();
    host.set_setting("@openidea/format/right-margin", "15");
    host.set_setting("keepLineBreaks", "false");
    assert_eq!(format_with_host(input, None), expected);
    assert_eq!(format_with_host(expected, None), expected);
}

#[test]
fn aligns_quote_markers_to_the_first_marker_inside_and_outside_lists() {
    let input = "> First line\n > Second line\n\n- >First line\n   > Second line\n  >  Third line\n";
    let expected = "> First line\n> Second line\n\n- > First line\n  > Second line\n  > Third line\n";
    assert_eq!(format(input, None), expected);
    assert_eq!(format(expected, None), expected);
}

#[test]
fn keeps_prose_adjacent_to_setext_headings_and_empty_quote_markers() {
    assert_eq!(format("A title\n---\nA paragraph.\n", None), "A title\n---\nA paragraph.\n");
    let headings = "A title\n---\nAnother title\n---\n";
    assert_eq!(format(headings, None), headings);
    assert_eq!(format(">\nA paragraph.\n", None), ">\nA paragraph.\n");
}

#[test]
fn keeps_an_empty_nested_marker_on_its_own_line_when_reflowing() {
    let input = "- Parent\n    1.\n    Content to preserve.\n";
    let expected = "- Parent\n    1.\n  Content to preserve.\n";
    let host = openidea_plugin::mock::MockHost::install();
    host.set_setting("keepLineBreaks", "false");
    assert_eq!(format_with_host(input, None), expected);
}

#[test]
fn adds_an_empty_quote_marker_before_an_explicit_overflowing_link_line() {
    let input = "> First line stays.\n> See [link](https://example.test/a-very-long-path)\n";
    let expected = "> First line stays.\n>\n> See [link](https://example.test/a-very-long-path)\n";
    let host = openidea_plugin::mock::MockHost::install();
    host.set_setting("@openidea/format/right-margin", "25");
    assert_eq!(format_with_host(input, None), expected);
}

#[test]
fn wraps_quotes_without_inserting_continuation_markers_when_disabled() {
    let input = "> Alpha beta gamma delta epsilon zeta eta theta iota kappa lambda mu nu xi omicron pi rho sigma tau upsilon.\n";
    let expected = "> Alpha beta gamma delta epsilon zeta\neta theta iota kappa lambda mu nu xi\nomicron pi rho sigma tau upsilon.\n";
    let host = openidea_plugin::mock::MockHost::install();
    host.set_setting("@openidea/format/right-margin", "40");
    host.set_setting("insertQuoteArrows", "false");
    assert_eq!(format_with_host(input, None), expected);
    assert_eq!(format_with_host(expected, None), expected);
}

#[test]
fn wraps_prose_and_quotes_only_when_enabled() {
    let host = openidea_plugin::mock::MockHost::install();
    host.set_setting("@openidea/format/right-margin", "120");
    let prefix = "First words that should stay together on the original line. ".repeat(4);
    let body = format!("{} final words.", prefix.trim_end());
    let quoted = format!("> {body}");
    let source = format!("{body}\n\n{quoted}\n");
    assert!(format_with_host(&source, None).lines().filter(|line| line.starts_with('>')).count() > 1);
    host.set_setting("wrapBlockquotes", "false");
    let wrapped = format_with_host(&source, None);
    assert!(wrapped.ends_with(&format!("\n\n{quoted}\n")));
    assert_ne!(wrapped, source);
    host.set_setting("wrapText", "false");
    assert_eq!(format_with_host(&source, None), source);
}

#[test]
fn wraps_at_the_editors_effective_margin() {
    let host = openidea_plugin::mock::MockHost::install();
    let source =
        "Alpha beta gamma delta epsilon zeta eta theta iota kappa lambda mu nu xi omicron pi rho sigma tau upsilon.\n";
    host.set_setting("@openidea/format/right-margin", "40");
    let narrow = format_with_host(source, None);
    assert_eq!(
        narrow,
        "Alpha beta gamma delta epsilon zeta eta\ntheta iota kappa lambda mu nu xi omicron\npi rho sigma tau upsilon.\n"
    );
    host.set_setting("@openidea/format/right-margin", "70");
    let wide = format_with_host(source, None);
    assert_eq!(
        wide,
        "Alpha beta gamma delta epsilon zeta eta theta iota kappa lambda mu nu\nxi omicron pi rho sigma tau upsilon.\n"
    );
}

#[test]
fn recomposes_soft_line_breaks_when_requested_but_keeps_hard_breaks() {
    let source = "Alpha beta\ngamma delta  \nnext line\nand more.\n\nAnother paragraph\nstays separate.\n";
    assert_eq!(format(source, None), source);
    let host = openidea_plugin::mock::MockHost::install();
    host.set_setting("keepLineBreaks", "false");
    let expected = "Alpha beta gamma delta  \nnext line and more.\n\nAnother paragraph stays separate.\n";
    assert_eq!(format_with_host(source, None), expected);
    assert_eq!(format_with_host(expected, None), expected);
}

#[test]
fn normalizes_quote_markers_in_prose_without_editing_fenced_code() {
    let input = ">first\n>  second\n>> nested\n\n> ```text\n> >without spacing\n> ```\n";
    let expected = "> first\n> second\n> > nested\n\n> ```text\n> >without spacing\n> ```\n";
    assert_eq!(format(input, None), expected);
    assert_eq!(format(expected, None), expected);
    let host = openidea_plugin::mock::MockHost::install();
    host.set_setting("spaceAfterQuoteMarker", "false");
    assert_eq!(format_with_host(input, None), input);
}

#[test]
fn sublist_indent_tracks_the_parent_marker_when_requested_or_beside_a_table() {
    let input = "* Parent\n  * Child\n";
    assert_eq!(format(input, None), "* Parent\n    * Child\n");
    let host = openidea_plugin::mock::MockHost::install();
    host.set_setting("useFixedSublistIndent", "false");
    assert_eq!(format_with_host(input, None), input);
    host.set_setting("useFixedSublistIndent", "true");
    let beside_table = "* Parent\n\n  | Key | Value |\n  |-----|-------|\n  | red | blue  |\n\n  * Child\n";
    assert_eq!(format_with_host(beside_table, None), beside_table);
}

#[test]
fn does_not_panic_or_change_legacy_cr_documents() {
    let input = "#   Heading\rA  b\r";
    assert_eq!(format(input, None), input);
}

#[test]
fn wrapped_quoted_list_continuations_keep_the_item_indentation() {
    let input = "> - First line.\n>\n>   Another paragraph.\n";
    let host = openidea_plugin::mock::MockHost::install();
    host.set_setting("@openidea/format/right-margin", "16");
    let expected = "> - First line.\n>\n>   Another\n>   paragraph.\n";
    assert_eq!(format_with_host(input, None), expected);
    assert_eq!(format_with_host(expected, None), expected);
}

#[test]
fn keeps_escaped_pipes_and_crlf_in_tables() {
    let source = "| A | B |\r\n| --- | --- |\r\n| x\\|y | z |\r\n";
    let expected = "| A    | B |\r\n|------|---|\r\n| x\\|y | z |\r\n";
    assert_eq!(format(source, None), expected);
    assert_eq!(format(expected, None), expected);
}
