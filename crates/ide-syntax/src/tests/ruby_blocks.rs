use super::ruby_conditions::{becomes, nothing, rewrite_at};

const TO_DO: &str = "{ } -> do end";
const TO_BRACES: &str = "do end -> { }";

/// `src` with the caret at `|`, which Ruby's block parameters need for themselves.
#[track_caller]
fn at(src: &str, caret: &str) -> Option<(String, String)> {
    rewrite_at(src, src.find(caret).expect("a caret"))
}

#[track_caller]
fn both_ways(braces: &str, keywords: &str) {
    assert_eq!(at(braces, "{ "), Some((TO_DO.to_owned(), keywords.to_owned())), "{braces}");
    assert_eq!(at(keywords, "do"), Some((TO_BRACES.to_owned(), braces.to_owned())), "{keywords}");
}

#[test]
fn exchanges_braces_and_do_end() {
    both_ways("a.each { |x|\n  p x\n}\n", "a.each do |x|\n  p x\nend\n");
    both_ways("a.each { |x| p x }\n", "a.each do |x| p x end\n");
    both_ways("loop { }", "loop do end");
    both_ways("b = a(1, 2) { # why\n  c }.d\n", "b = a(1, 2) do # why\n  c end.d\n");
    both_ways("f = ->(x) { x }\n", "f = ->(x) do x end\n");
    both_ways("puts(a.map { |x| x })\n", "puts(a.map do |x| x end)\n");
    both_ways("\"é😀#{a.map { |é| é }}\"\n", "\"é😀#{a.map do |é| é end}\"\n");
    both_ways("a(<<~B) { |x|\n  text }\nB\n  x\n}\n", "a(<<~B) do |x|\n  text }\nB\n  x\nend\n");
    both_ways("a { ; b; }\n", "a do ; b; end\n");
}

#[test]
fn the_caret_is_on_a_delimiter_or_the_parameters() {
    becomes("a {| b }\n", TO_DO, "a do b end\n");
    becomes("a { b |}\n", TO_DO, "a do b end\n");
    becomes("a { b }|\n", TO_DO, "a do b end\n");
    becomes("a do\n  b\nen|d\n", TO_BRACES, "a {\n  b\n}\n");
    nothing("|a { b }\n");
    nothing("a { b| }\n");
    let nested = "a { |x| b { |y| y } }\n";
    assert_eq!(at(nested, "x|").unwrap().1, "a do |x| b { |y| y } end\n");
    assert_eq!(at(nested, "y|").unwrap().1, "a { |x| b do |y| y end }\n");
}

#[test]
fn keywords_stay_apart_from_their_neighbours() {
    becomes("a|{b}\n", TO_DO, "a do b end\n");
    becomes("a|{}\n", TO_DO, "a do end\n");
    becomes("a(1)|{}if c\n", TO_DO, "a(1) do end if c\n");
    becomes("a|{b}? c : d\n", TO_DO, "a do b end ? c : d\n");
    becomes("c ? a|{b}: d\n", TO_DO, "c ? a do b end : d\n");
    becomes("a|{b}.c\n", TO_DO, "a do b end.c\n");
    assert_eq!(at("a{|x|x}\n", "{").unwrap().1, "a do |x|x end\n");
    assert_eq!(at("a do|x|x end\n", "do").unwrap().1, "a {|x|x }\n");
}

#[test]
fn not_where_the_block_would_go_to_another_call() {
    nothing("puts a.map |{ b }\n");
    nothing("puts a.map |do b end\n");
    nothing("puts 1, a |{ b }\n");
    nothing("it \"works\" |do\n  b\nend\n");
    nothing("a.b :c |do\n  d\nend\n");
    nothing("yield a.b |{ c }\n");
    nothing("yield 1, a(2) |{ c }\n");
    becomes("yield(a.b |{ c })\n", TO_DO, "yield(a.b do c end)\n");
    becomes("yield [a |{ c }]\n", TO_DO, "yield [a do c end]\n");
    becomes("yield -> |{ c }\n", TO_DO, "yield -> do c end\n");
    becomes("return a |{ c }\n", TO_DO, "return a do c end\n");
    nothing("while a.any? |{ b }\n  c\nend\n");
    nothing("until a |{ b } do\n  c\nend\n");
    nothing("for x in a.map |{ b }\n  c\nend\n");
    becomes("while (a.any? |{ b })\n  c\nend\n", TO_DO, "while (a.any? do b end)\n  c\nend\n");
}

#[test]
fn not_where_something_further_out_takes_the_do() {
    nothing("a E do\n  b\nend.to c |{ d }\n");
    nothing("a b do 1 end.c d |do 2 end\n");
    nothing("a x ? b |{ c } : d\n");
    nothing("a b: if x\n  c |{ d }\nend\n");
    nothing("a for x in y do b |{ c } end\n");
    nothing("while x ? a |{ b } : c\n  d\nend\n");
    nothing("until begin a |{ b } end\n  c\nend\n");
    nothing("while -> |{ a }\n  b\nend\n");
    becomes("while x\n  a |{ b }\nend\n", TO_DO, "while x\n  a do b end\nend\n");
    becomes("for x in y do a |{ b } end\n", TO_DO, "for x in y do a do b end end\n");
    becomes("private def a; b |{ c }; end\n", TO_DO, "private def a; b do c end; end\n");
    becomes("a b, -> |{ c }\n", TO_DO, "a b, -> do c end\n");
    becomes("a b, -> |do c end\n", TO_BRACES, "a b, -> { c }\n");
    becomes("x ? a |{ b } : c\n", TO_DO, "x ? a do b end : c\n");
}

#[test]
fn not_for_what_braces_cannot_hold() {
    nothing("a |do\n  b\nrescue\n  c\nend\n");
    nothing("a |do\n  b\nensure\n  c\nend\n");
    becomes(
        "a |do\n  begin\n    b\n  rescue\n    c\n  end\nend\n",
        TO_BRACES,
        "a {\n  begin\n    b\n  rescue\n    c\n  end\n}\n",
    );
}

#[test]
fn other_braces_and_broken_code() {
    nothing("a = |{ b: 1 }\n");
    nothing("BEGIN |{ a }\n");
    nothing("while a |do\n  b\nend\n");
    nothing("a |{ b( }\n");
}

#[test]
fn a_condition_keeps_its_own_rewrite() {
    becomes("a |if !b.any? { c }\n", "if -> unless", "a unless b.any? { c }\n");
    becomes("a if !b.any? |{ c }\n", TO_DO, "a if !b.any? do c end\n");
}
