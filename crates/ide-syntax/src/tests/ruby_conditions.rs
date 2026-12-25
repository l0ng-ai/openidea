use super::*;

/// The rewrite offered at the `|` in `src`, applied: the label's keywords and the new text.
fn rewrite(src: &str) -> Option<(String, String)> {
    let caret = src.find('|').expect("a caret");
    let text = format!("{}{}", &src[..caret], &src[caret + 1..]);
    rewrite_at(&text, caret)
}

pub(super) fn rewrite_at(text: &str, caret: usize) -> Option<(String, String)> {
    let ruby = lang("ruby");
    let found = service().rewrite_at(&Snapshot::text(&ruby, text), pos_of(text, caret), &none()).unwrap()?;
    let lines = crate::lines::Lines::new(text);
    let mut edits: Vec<_> = found.edits.iter().map(|e| (lines.bytes(e.range), &e.new_text)).collect();
    edits.sort();
    let (mut out, mut at) = (String::new(), 0);
    for ((from, to), new_text) in edits {
        assert!(from >= at, "overlapping edits");
        out += &text[at..from];
        out += new_text;
        at = to;
    }
    out += &text[at..];
    // Every result parses.
    let errors = service().syntax_errors(&Snapshot::text(&ruby, &out), &none()).unwrap();
    assert!(errors.errors.is_empty(), "{out}\n{errors:?}");
    Some((format!("{} -> {}", found.from, found.to), out))
}

#[track_caller]
pub(super) fn becomes(src: &str, keywords: &str, expected: &str) {
    assert_eq!(rewrite(src), Some((keywords.to_owned(), expected.to_owned())), "{src}");
}

#[track_caller]
pub(super) fn nothing(src: &str) {
    assert_eq!(rewrite(src), None, "{src}");
}

#[test]
fn drops_the_negation_of_a_condition() {
    becomes("|if !a\n  b\nend\n", "if -> unless", "unless a\n  b\nend\n");
    becomes("|unless !a\n  b\nend\n", "unless -> if", "if a\n  b\nend\n");
    becomes("|while !a do\n  b\nend\n", "while -> until", "until a do\n  b\nend\n");
    becomes("|until !a\n  b\nend\n", "until -> while", "while a\n  b\nend\n");
    becomes("if| not a == b then c end\n", "if -> unless", "unless a == b then c end\n");
    becomes("x = |if !a.b? c\n  d\nend\n", "if -> unless", "x = unless a.b? c\n  d\nend\n");
}

#[test]
fn drops_the_negation_of_a_modifier() {
    becomes("return 1 |if !a\n", "if -> unless", "return 1 unless a\n");
    becomes("x = y unless| !z", "unless -> if", "x = y if z");
    becomes("begin\n  a\nend |while !b\n", "while -> until", "begin\n  a\nend until b\n");
    becomes("\"é😀\" |if !é\n", "if -> unless", "\"é😀\" unless é\n");
}

#[test]
fn parentheses_go_with_the_negation_unless_needed() {
    becomes("a |if !(b && c)\n", "if -> unless", "a unless b && c\n");
    becomes("a |if not(b or c)\n", "if -> unless", "a unless b or c\n");
    becomes("|if (!a)\n  b\nend\n", "if -> unless", "unless (a)\n  b\nend\n");
    becomes("|if(!(a || b))\n  c\nend\n", "if -> unless", "unless(a || b)\n  c\nend\n");
    becomes("|if !(a = b)\n  c\nend\n", "if -> unless", "unless (a = b)\n  c\nend\n");
    becomes("|if !(a b:)\n  c\nend\n", "if -> unless", "unless (a b:)\n  c\nend\n");
    becomes("|if !(a; b)\n  c\nend\n", "if -> unless", "unless (a; b)\n  c\nend\n");
    becomes("a |if !(b rescue c)\n", "if -> unless", "a unless (b rescue c)\n");
    becomes("|if !(a &&\n     b)\n  c\nend\n", "if -> unless", "unless (a &&\n     b)\n  c\nend\n");
    becomes("|while !(a.any? do |x| x end)\n  c\nend\n", "while -> until", "until (a.any? do |x| x end)\n  c\nend\n");
}

#[test]
fn conditions_that_are_not_a_negation() {
    nothing("|if a\n  b\nend\n");
    nothing("|unless a\n  b\nend\n");
    nothing("|if !a && b\n  c\nend\n");
    nothing("|if !a == b\n  c\nend\n");
    nothing("|if a != b\n  c\nend\n");
    nothing("|if !!a\n  b\nend\n");
    nothing("|if -a\n  b\nend\n");
    nothing("|if !a rescue b\n  c\nend\n");
    nothing("|!a ? b : c\n");
}

#[test]
fn if_with_another_branch_stays() {
    nothing("|if a\n  b\nelse\n  c\nend\n");
    nothing("|if !a\n  b\nelse\n  c\nend\n");
    nothing("|if !a\n  b\nelsif c\n  d\nend\n");
    nothing("if a\n  b\n|elsif !c\n  d\nend\n");
}

#[test]
fn the_caret_is_on_the_keyword_or_the_condition() {
    becomes("if !a|\n  b\nend\n", "if -> unless", "unless a\n  b\nend\n");
    becomes("b if !a|", "if -> unless", "b unless a");
    nothing("if !a\n  |b\nend\n");
    nothing("if !a\n  b\n|end\n");
    nothing("b| if !a\n");
    // The innermost statement decides.
    nothing("if !a\n  b |if c\nend\n");
    becomes("if a\n  b |if !c\nend\n", "if -> unless", "if a\n  b unless c\nend\n");
    nothing("# |if !a\n");
    nothing("x = '|if !a'\n");
}

#[test]
fn exchanges_the_branches_of_unless() {
    becomes("|unless a > 2\n  b\nelse\n  c\n  d\nend\n", "unless -> if", "if a > 2\n  c\n  d\nelse\n  b\nend\n");
    becomes("|unless a then b else c end\n", "unless -> if", "if a then c else b end\n");
    becomes("|unless a; b; else; c; end\n", "unless -> if", "if a; c; else; b; end\n");
    becomes("|unless a; b; else c end\n", "unless -> if", "if a then c else; b; end\n");
    becomes(
        "|unless a\n  case b\n  in [x] then p x\n  end\nelse\n  x = 1\nend\n",
        "unless -> if",
        "if a\n  x = 1\nelse\n  case b\n  in [x] then p x\n  end\nend\n",
    );
    becomes(
        "|unless a\n  case b\n  in {x:} then p x\n  end\nelse\n  x = 1\nend\n",
        "unless -> if",
        "if a\n  x = 1\nelse\n  case b\n  in {x:} then p x\n  end\nend\n",
    );
    becomes(
        "|unless a\n  case b\n  in {y: x} then p x\n  end\nelse\n  x = 1\nend\n",
        "unless -> if",
        "if a\n  x = 1\nelse\n  case b\n  in {y: x} then p x\n  end\nend\n",
    );
    becomes("|unless a\n  b\nelse\nend\n", "unless -> if", "if a\nelse\n  b\nend\n");
    becomes("|unless a\nelse\n  c\nend\n", "unless -> if", "if a\n  c\nelse\nend\n");
    becomes(
        "def m\n  x = |unless a\n        b\n      else\n        c\n      end\nend\n",
        "unless -> if",
        "def m\n  x = if a\n        c\n      else\n        b\n      end\nend\n",
    );
}

#[test]
fn a_negated_unless_keeps_its_branches() {
    becomes("|unless !a\n  b\nelse\n  c\nend\n", "unless -> if", "if a\n  b\nelse\n  c\nend\n");
}

#[test]
fn comments_move_with_their_branch() {
    becomes(
        "|unless a # why\n  # one\n  b\n\n  # two\nelse # three\n  # four\n  c\n  # five\nend\n",
        "unless -> if",
        "if a # why # three\n  # four\n  c\n  # five\nelse\n  # one\n  b\n\n  # two\nend\n",
    );
    // `c` would end up in the comment.
    nothing("|unless a # why\n  b\nelse c\nend\n");
}

#[test]
fn heredocs_move_with_their_text() {
    becomes(
        "|unless a\n  b\nelse\n  c(<<~X)\n    else\n  X\nend\n",
        "unless -> if",
        "if a\n  c(<<~X)\n    else\n  X\nelse\n  b\nend\n",
    );
    nothing("|unless a(<<~X)\n  t\nX\n  b\nelse\n  c\nend\n");
    nothing("|unless a then b(<<~X) else c end\n  t\nX\n");
    becomes("b(<<~X) |if !a\n  t\nX\n", "if -> unless", "b(<<~X) unless a\n  t\nX\n");
}

#[test]
fn branches_that_share_a_new_variable_stay() {
    // `name` is a method in the first branch only while the assignment is below it.
    nothing("def m\n  |unless a\n    puts name\n  else\n    name = 1\n  end\nend\n");
    nothing("|unless a\n  x = 1\nelse\n  p x\nend\n");
    nothing("|unless a\n  x = 1\nelse\n  p(x:)\nend\n");
    let both = "|unless a\n  x = 1\n  p x\nelse\n  x = 2\n  p x\nend\n";
    becomes(both, "unless -> if", "if a\n  x = 2\n  p x\nelse\n  x = 1\n  p x\nend\n");
    // Known before the statement, or not a variable at all.
    becomes(
        "x = 0\n|unless a\n  x += 1\nelse\n  p x\nend\n",
        "unless -> if",
        "x = 0\nif a\n  p x\nelse\n  x += 1\nend\n",
    );
    becomes(
        "def m(x)\n  |unless a\n    x = 1\n  else\n    p x\n  end\nend\n",
        "unless -> if",
        "def m(x)\n  if a\n    p x\n  else\n    x = 1\n  end\nend\n",
    );
    becomes("|unless a\n  x = 1\nelse\n  b.x\nend\n", "unless -> if", "if a\n  b.x\nelse\n  x = 1\nend\n");
}

#[test]
fn broken_code_and_other_languages() {
    nothing("|unless a\n  b\nelse\n  c(\nend\n");
    nothing("|unless a\n  b\nelsif c\n  d\nend\n");
    let python = lang("python");
    let snap = Snapshot::text(&python, "if not a:\n    b\n");
    assert_eq!(service().rewrite_at(&snap, Pos::new(0, 0), &none()).unwrap(), None);
    assert_eq!(rewrite_at("", 0), None);
}

#[test]
fn keywords_stay_apart_from_what_moves_next_to_them() {
    becomes("|if !(a)then b end\n", "if -> unless", "unless (a)then b end\n");
    becomes("|while !(a)do b end\n", "while -> until", "until (a)do b end\n");
    becomes("|unless a then b;else c end\n", "unless -> if", "if a then c else b; end\n");
    becomes("|unless a then b;else end\n", "unless -> if", "if a then else b; end\n");
    // One branch ends its line, the other shares it with the keyword.
    nothing("|unless a\n  b\nelse c end\n");
    nothing("|unless a then b else c\nend\n");
}

#[test]
fn only_a_comment_behind_the_condition_stays_with_it() {
    becomes("|unless # why\n  a\n  b\nelse\n  c\nend\n", "unless -> if", "if # why\n  a\n  c\nelse\n  b\nend\n");
    becomes("|unless a; b; # x\nelse\n  c\nend\n", "unless -> if", "if a\n  c\nelse; b; # x\nend\n");
    // `; c` would end up in the comment.
    nothing("|unless a # why\n  b\nelse; c\nend\n");
}

#[test]
fn a_block_keeps_its_variables() {
    let before = "[1].each { |n| n }\nunless a\n  p n\nelse\n  n = 1\nend\n";
    assert_eq!(rewrite_at(before, before.find("unless").unwrap()), None);
    nothing("|unless a\n  [1].each { |n| n }\n  p n\nelse\n  n = 1\nend\n");
    becomes(
        "|unless a\n  p n\nelse\n  [1].each { |n| n }\nend\n",
        "unless -> if",
        "if a\n  [1].each { |n| n }\nelse\n  p n\nend\n",
    );
    // In a block of its own the assignment sets the variable above it, or makes another one.
    nothing("|unless a\n  n = 0\nelse\n  b.each { |i| n = i }\nend\n");
    becomes(
        "|unless a\n  n = 0\nelse\n  b.each { |n| n }\nend\n",
        "unless -> if",
        "if a\n  b.each { |n| n }\nelse\n  n = 0\nend\n",
    );
    let inside = "[1].each { |n|\n  unless a\n    p n\n  else\n    n = 1\n  end\n}\n";
    assert!(rewrite_at(inside, inside.find("unless").unwrap()).is_some());
}

#[test]
fn deep_code_does_not_overflow_the_stack() {
    let sum = vec!["a"; 20_000].join(" + ");
    let src = format!("unless a\n  x = {sum}\nelse\n  c\nend\n");
    let found = std::thread::Builder::new().stack_size(512 * 1024).spawn(move || {
        let ruby = lang("ruby");
        service().rewrite_at(&Snapshot::text(&ruby, &src), Pos::new(0, 0), &none()).unwrap()
    });
    assert_eq!(found.unwrap().join().unwrap().unwrap().to, "if");
}
