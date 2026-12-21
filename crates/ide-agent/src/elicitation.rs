//! ACP elicitation in form and URL modes: form schemas as fields, external URLs as consent cards,
//! and the user's answer as the `elicitation/create` response.

use crate::model::{
    AgentForm, AgentFormField, AgentFormFieldKind, AgentFormOption, AgentPermissionOption, AgentQuestion,
    AgentQuestionOption, AgentUrlElicitation,
};
use serde::Deserialize;
use serde::de::{Deserializer, IgnoredAny, MapAccess, Visitor};
use serde_json::{Map, Value, json};

/// The reply that accepts a URL elicitation.
pub(crate) const ACCEPT: &str = "accept";

/// The reply that declines a form or URL elicitation; for forms a JSON object accepts it, and
/// anything else cancels it.
const DECLINE: &str = "decline";

/// What the question card sends for Skip.
const SKIP: &str = "reject";

/// Parsed payload of an `elicitation/create` request.
pub(crate) enum Elicitation {
    Form(AgentForm),
    Url(AgentUrlElicitation),
}

/// Parses an `elicitation/create` request in either form or URL mode.
pub(crate) fn parse(params: &Value) -> Result<Elicitation, String> {
    match params.get("mode").and_then(Value::as_str) {
        Some("form") => form_of(params).map(Elicitation::Form),
        Some("url") => url_of(params).map(Elicitation::Url),
        _ => Err("unsupported elicitation mode".to_owned()),
    }
}

/// The URL `elicitation/create` asks the user to open out of band.
pub(crate) fn url_of(params: &Value) -> Result<AgentUrlElicitation, String> {
    if params.get("mode").and_then(Value::as_str) != Some("url") {
        return Err("expected url elicitation".to_owned());
    }
    let elicitation_id = params
        .get("elicitationId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|id| !id.is_empty())
        .ok_or("elicitationId is missing")?
        .to_owned();
    let url = params
        .get("url")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|url| !url.is_empty())
        .ok_or("url is missing")?;
    let parsed = reqwest::Url::parse(url).map_err(|_| "url is invalid")?;
    if !matches!(parsed.scheme(), "http" | "https") || parsed.host_str().is_none() {
        return Err("only http and https URLs are supported".to_owned());
    }
    Ok(AgentUrlElicitation { elicitation_id, url: url.to_owned() })
}

/// The form `elicitation/create` asks for; `Err` when it asks for something else.
pub(crate) fn form_of(params: &Value) -> Result<AgentForm, String> {
    if params.get("mode").and_then(Value::as_str) != Some("form") {
        return Err("only form elicitation is supported".to_owned());
    }
    let schema = params.get("requestedSchema").ok_or("requestedSchema is missing")?;
    let required: Vec<&str> = schema
        .get("required")
        .and_then(Value::as_array)
        .map(|names| names.iter().filter_map(Value::as_str).collect())
        .unwrap_or_default();
    let properties = schema.get("properties").and_then(Value::as_object).ok_or("requestedSchema has no properties")?;
    let fields = properties
        .iter()
        .map(|(name, property)| field(name, property, required.contains(&name.as_str())))
        .collect::<Result<_, _>>()?;
    Ok(AgentForm { fields })
}

/// Orders the fields as the request's schema lists them: `Value` keeps object keys sorted, and
/// the agent's order is the one its form reads in.
pub(crate) fn in_schema_order(form: &mut AgentForm, raw: &[u8]) {
    #[derive(Deserialize)]
    struct Request {
        params: Params,
    }
    #[derive(Deserialize)]
    struct Params {
        #[serde(rename = "requestedSchema")]
        schema: Schema,
    }
    #[derive(Deserialize)]
    struct Schema {
        properties: Keys,
    }
    struct Keys(Vec<String>);
    impl<'de> Deserialize<'de> for Keys {
        fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
            struct Visit;
            impl<'de> Visitor<'de> for Visit {
                type Value = Keys;
                fn expecting(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result {
                    f.write_str("an object")
                }
                fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Keys, A::Error> {
                    let mut keys = Vec::new();
                    while let Some((key, IgnoredAny)) = map.next_entry::<String, IgnoredAny>()? {
                        keys.push(key);
                    }
                    Ok(Keys(keys))
                }
            }
            deserializer.deserialize_map(Visit)
        }
    }
    let Ok(request) = serde_json::from_slice::<Request>(raw) else { return };
    let order = request.params.schema.properties.0;
    form.fields.sort_by_key(|field| order.iter().position(|name| *name == field.name).unwrap_or(usize::MAX));
}

fn field(name: &str, property: &Value, required: bool) -> Result<AgentFormField, String> {
    let text = |key: &str| property.get(key).and_then(Value::as_str).unwrap_or_default().trim().to_owned();
    let number = |key: &str| property.get(key).and_then(Value::as_f64);
    let unsupported = || format!("field {name} has an unsupported schema");
    let (kind, options, min, max) = match property.get("type").and_then(Value::as_str) {
        Some("string") => match choices(property) {
            Some(options) => (AgentFormFieldKind::Choice, options, None, None),
            None => (AgentFormFieldKind::Text, Vec::new(), number("minLength"), number("maxLength")),
        },
        Some("number") => (AgentFormFieldKind::Number, Vec::new(), number("minimum"), number("maximum")),
        Some("integer") => (AgentFormFieldKind::Integer, Vec::new(), number("minimum"), number("maximum")),
        Some("boolean") => (AgentFormFieldKind::Boolean, Vec::new(), None, None),
        Some("array") => {
            let options = property.get("items").and_then(choices).ok_or_else(unsupported)?;
            (AgentFormFieldKind::Choices, options, number("minItems"), number("maxItems"))
        }
        _ => return Err(unsupported()),
    };
    let default = match property.get("default") {
        Some(Value::Array(values)) => values.iter().filter_map(scalar).collect(),
        Some(value) => scalar(value).into_iter().collect(),
        None => Vec::new(),
    };
    let title = text("title");
    Ok(AgentFormField {
        name: name.to_owned(),
        title: if title.is_empty() { name.to_owned() } else { title },
        description: text("description"),
        required,
        kind,
        options,
        default,
        min,
        max,
    })
}

/// The values of a choice: `enum` (titled by the legacy `enumNames`), or `oneOf` / `anyOf`
/// of `{ const, title }`.
fn choices(schema: &Value) -> Option<Vec<AgentFormOption>> {
    let option = |value: &str, label: Option<&str>, description: Option<&str>| AgentFormOption {
        value: value.to_owned(),
        label: label.filter(|l| !l.trim().is_empty()).unwrap_or(value).to_owned(),
        description: description.unwrap_or_default().trim().to_owned(),
    };
    if let Some(values) = schema.get("enum").and_then(Value::as_array) {
        let names = schema.get("enumNames").and_then(Value::as_array);
        return Some(
            values
                .iter()
                .enumerate()
                .filter_map(|(i, value)| {
                    Some(option(value.as_str()?, names.and_then(|n| n.get(i)).and_then(Value::as_str), None))
                })
                .collect(),
        );
    }
    let listed = schema.get("oneOf").or_else(|| schema.get("anyOf"))?.as_array()?;
    Some(
        listed
            .iter()
            .filter_map(|o| {
                let text = |key: &str| o.get(key).and_then(Value::as_str);
                Some(option(text("const")?, text("title"), text("description")))
            })
            .collect(),
    )
}

fn scalar(value: &Value) -> Option<String> {
    match value {
        Value::String(text) => Some(text.clone()),
        Value::Number(number) => Some(number.to_string()),
        Value::Bool(flag) => Some(flag.to_string()),
        _ => None,
    }
}

/// The fields of an agent's question tool in form shape, one entry per question: its choice,
/// and the text field beside it for a typed answer. Either every choice is followed by its own
/// text field, named after it (`question_0` + `question_0_custom` from claude-agent-acp's
/// `AskUserQuestion`, `q0` + `q0__other` from OMP's `ask`), or the request names the tool
/// (`_meta.toolName` is `AskUserQuestion`) and every field is a choice, which then takes a
/// typed answer as its own value (`q0`, `q1` from Qoder), or a single choice field on its own
/// (jcode's `ask_user`). `None` for any other form.
fn question_fields<'a>(
    form: &'a AgentForm,
    params: &Value,
) -> Option<Vec<(&'a AgentFormField, Option<&'a AgentFormField>)>> {
    let is_choice = |field: &AgentFormField| {
        matches!(field.kind, AgentFormFieldKind::Choice | AgentFormFieldKind::Choices) && !field.options.is_empty()
    };
    if form.fields.is_empty() {
        return None;
    }
    let paired = form.fields.len().is_multiple_of(2)
        && form.fields.chunks(2).all(|pair| {
            let [choice, text] = pair else { return false };
            is_choice(choice)
                && text.kind == AgentFormFieldKind::Text
                && text.name.len() > choice.name.len()
                && text.name.starts_with(&choice.name)
        });
    if paired {
        return Some(form.fields.chunks(2).map(|pair| (&pair[0], Some(&pair[1]))).collect());
    }
    let tool = params.pointer("/_meta/toolName").and_then(Value::as_str);
    if tool == Some("AskUserQuestion") && form.fields.iter().all(is_choice) {
        return Some(form.fields.iter().map(|field| (field, None)).collect());
    }
    // The question card answers by label and has no default or selection limits.
    let [choice] = form.fields.as_slice() else { return None };
    let mut labels = std::collections::HashSet::new();
    (is_choice(choice)
        && choice.default.is_empty()
        && choice.min.is_none()
        && choice.max.is_none()
        && choice.options.iter().all(|option| labels.insert(&option.label)))
    .then(|| vec![(choice, None)])
}

/// The questions a form asks when it is an agent's question tool in form shape (see
/// [`question_fields`]). They are shown and answered as the agent's questions, one at a time
/// like a native `AskUserQuestion` (#7359); [`answer_questions`] turns the answers back into
/// the form's values.
pub(crate) fn questions_of(form: &AgentForm, params: &Value, message: &str) -> Option<Vec<AgentQuestion>> {
    let fields = question_fields(form, params)?;
    let properties = params.pointer("/requestedSchema/properties");
    let questions = fields.iter().map(|(choice, _)| question_of(choice, properties, fields.len(), message)).collect();
    Some(questions)
}

/// One question of a question-tool form, from its choice field: the message is the question
/// when it is the only one, otherwise the field's description stands for it and its title
/// heads the card.
fn question_of(choice: &AgentFormField, properties: Option<&Value>, questions: usize, message: &str) -> AgentQuestion {
    let (title, description) = (choice.title.trim(), choice.description.trim());
    let (header, question) = if questions == 1 && !message.is_empty() {
        (if title == message || title == choice.name { "" } else { title }, message)
    } else if description.is_empty() {
        ("", title)
    } else {
        (if title == choice.name { "" } else { title }, description)
    };
    let schema = properties.and_then(|p| p.get(&choice.name));
    let options = choice
        .options
        .iter()
        .map(|option| AgentQuestionOption {
            label: option.label.clone(),
            description: option.description.clone(),
            preview: schema.and_then(|s| option_preview(s, &option.value)),
        })
        .collect();
    AgentQuestion {
        answer_key: Some(choice.name.clone()),
        header: header.to_owned(),
        question: question.to_owned(),
        multi_select: choice.kind == AgentFormFieldKind::Choices,
        options,
    }
}

/// The preview claude-agent-acp forwards beside an option (`_meta["_claude/askUserQuestionOption"]`).
fn option_preview(schema: &Value, value: &str) -> Option<String> {
    let listed = schema.get("oneOf").or_else(|| schema.get("anyOf")).or_else(|| schema.pointer("/items/anyOf"));
    listed?
        .as_array()?
        .iter()
        .find(|o| o.get("const").and_then(Value::as_str) == Some(value))?
        .pointer("/_meta/_claude~1askUserQuestionOption/preview")?
        .as_str()
        .map(str::to_owned)
}

/// The form reply to the answers of [`questions_of`]'s questions (question key to the picked
/// labels and the typed text): picked options as the choice's values, the text in the field
/// beside it, or without one as the choice's own value (in place of the pick for a single
/// choice, after the picks for several). The question card's Skip declines the form; nothing
/// passes through.
pub(crate) fn answer_questions(form: &AgentForm, params: &Value, reply: Option<&str>) -> Option<String> {
    let reply = reply?;
    if reply == SKIP {
        return Some(DECLINE.to_owned());
    }
    let Ok(answers) = serde_json::from_str::<Map<String, Value>>(reply) else { return Some(reply.to_owned()) };
    let mut values = Map::new();
    for (choice, text) in question_fields(form, params).unwrap_or_default() {
        let items = answers.get(&choice.name).and_then(Value::as_array).into_iter().flatten().filter_map(Value::as_str);
        let (mut picked, mut typed) = (Vec::new(), Vec::new());
        for item in items {
            match choice.options.iter().find(|o| o.label == item) {
                Some(option) => picked.push(json!(option.value)),
                None => typed.push(item),
            }
        }
        let typed = typed.join("\n");
        match text {
            Some(text) => {
                values.insert(text.name.clone(), json!([typed]));
            }
            None if !typed.trim().is_empty() => {
                if choice.kind == AgentFormFieldKind::Choice {
                    picked.clear();
                }
                picked.push(json!(typed));
            }
            None => {}
        }
        values.insert(choice.name.clone(), Value::Array(picked));
    }
    Some(Value::Object(values).to_string())
}

/// A form is submitted from its own card; this option only names a declined form.
pub(crate) fn options() -> Vec<AgentPermissionOption> {
    vec![AgentPermissionOption { id: DECLINE.to_owned(), name: "Decline".to_owned(), kind: "reject_once".to_owned() }]
}

/// The `elicitation/create` response to the user's `reply`, and what the conversation
/// records as chosen.
pub(crate) fn answer(form: &AgentForm, reply: Option<&str>) -> (Value, String) {
    let values = match reply {
        Some(DECLINE) => return (json!({ "action": "decline" }), "Decline".to_owned()),
        Some(reply) => serde_json::from_str::<Map<String, Value>>(reply).ok(),
        None => None,
    };
    let Some(values) = values else { return (json!({ "action": "cancel" }), "Cancelled".to_owned()) };
    let mut content = Map::new();
    let mut shown = Vec::new();
    for field in &form.fields {
        let given: Vec<&str> = match values.get(&field.name) {
            Some(Value::Array(items)) => items.iter().filter_map(Value::as_str).collect(),
            Some(Value::String(item)) => vec![item.as_str()],
            _ => Vec::new(),
        };
        let given: Vec<&str> = given.into_iter().map(str::trim).filter(|v| !v.is_empty()).collect();
        let Some(&first) = given.first() else { continue };
        let value = match field.kind {
            AgentFormFieldKind::Text | AgentFormFieldKind::Choice => json!(first),
            AgentFormFieldKind::Number => match first.parse::<f64>() {
                Ok(number) => json!(number),
                Err(_) => continue,
            },
            AgentFormFieldKind::Integer => match first.parse::<i64>() {
                Ok(number) => json!(number),
                Err(_) => continue,
            },
            AgentFormFieldKind::Boolean => json!(first == "true"),
            AgentFormFieldKind::Choices => json!(given),
        };
        let label = |value: &str| {
            field.options.iter().find(|o| o.value == value).map_or_else(|| value.to_owned(), |o| o.label.clone())
        };
        let text = match field.kind {
            AgentFormFieldKind::Boolean => (if first == "true" { "yes" } else { "no" }).to_owned(),
            AgentFormFieldKind::Choices => given.iter().map(|v| label(v)).collect::<Vec<_>>().join(", "),
            _ => label(first),
        };
        shown.push(format!("{}: {text}", field.title));
        content.insert(field.name.clone(), value);
    }
    let chosen = if shown.is_empty() { "Submitted".to_owned() } else { shown.join("; ") };
    (json!({ "action": "accept", "content": content }), chosen)
}

/// The `elicitation/create` response to a URL elicitation's `reply`, and what the conversation
/// records as chosen.
pub(crate) fn answer_url(reply: Option<&str>) -> (Value, String) {
    match reply {
        Some(ACCEPT) => (json!({ "action": "accept" }), "Opened link".to_owned()),
        Some(DECLINE) => (json!({ "action": "decline" }), "Decline".to_owned()),
        _ => (json!({ "action": "cancel" }), "Cancelled".to_owned()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The form OMP's `ask` tool sends: a choice with a recommended default, then an
    /// optional typed answer beside it.
    fn ask() -> Value {
        json!({
            "sessionId": "s", "mode": "form", "message": "Which database?",
            "requestedSchema": { "type": "object", "properties": {
                "q0": { "type": "string", "title": "Which database?", "description": "Storage",
                        "oneOf": [{ "const": "pg", "title": "Postgres", "description": "Relational" },
                                  { "const": "sqlite", "title": "SQLite" }],
                        "default": "pg" },
                "q0__other": { "type": "string", "title": "Other (type your own)" }
            } }
        })
    }

    #[test]
    fn fields_follow_the_schema_order() {
        let raw = br#"{ "jsonrpc": "2.0", "id": 3, "method": "elicitation/create", "params": { "mode": "form",
            "requestedSchema": { "type": "object", "properties": {
                "strategy": { "type": "string" }, "tests": { "type": "boolean" }, "note": { "type": "string" }
            } } } }"#;
        let params = serde_json::from_slice::<Value>(raw).unwrap()["params"].take();
        let mut form = form_of(&params).unwrap();
        in_schema_order(&mut form, raw);
        assert_eq!(form.fields.iter().map(|f| f.name.as_str()).collect::<Vec<_>>(), ["strategy", "tests", "note"]);
    }

    #[test]
    fn reads_choices_and_text_fields() {
        let form = form_of(&ask()).unwrap();
        let [choice, other] = form.fields.as_slice() else { panic!("{form:?}") };
        assert_eq!((choice.name.as_str(), choice.kind, choice.required), ("q0", AgentFormFieldKind::Choice, false));
        assert_eq!(choice.options[0].label, "Postgres");
        assert_eq!(choice.options[0].description, "Relational");
        assert_eq!(choice.default, ["pg"]);
        assert_eq!((other.kind, other.title.as_str()), (AgentFormFieldKind::Text, "Other (type your own)"));
    }

    #[test]
    fn reads_every_restricted_schema_kind() {
        let form = form_of(&json!({ "mode": "form", "requestedSchema": {
            "type": "object", "required": ["count"],
            "properties": {
                "count": { "type": "integer", "minimum": 1, "maximum": 5 },
                "ratio": { "type": "number" },
                "ok": { "type": "boolean", "default": true },
                "size": { "type": "string", "enum": ["s", "l"], "enumNames": ["Small", "Large"] },
                "tags": { "type": "array", "items": { "anyOf": [{ "const": "a" }, { "const": "b" }] },
                          "default": ["b"], "maxItems": 2 }
            }
        } }))
        .unwrap();
        let field = |name: &str| form.fields.iter().find(|f| f.name == name).unwrap();
        use AgentFormFieldKind::*;
        let kinds: Vec<_> = ["count", "ratio", "ok", "size", "tags"].map(|name| field(name).kind).into();
        assert_eq!(kinds, [Integer, Number, Boolean, Choice, Choices]);
        assert!(field("count").required && !field("ratio").required);
        assert_eq!((field("count").min, field("count").max), (Some(1.0), Some(5.0)));
        assert_eq!(field("ok").default, ["true"]);
        assert_eq!(field("size").options[1].label, "Large");
        assert_eq!((field("tags").default.as_slice(), field("tags").max), (["b".to_owned()].as_slice(), Some(2.0)));
    }

    #[test]
    fn url_mode_and_unsupported_fields_are_refused() {
        assert!(form_of(&json!({ "mode": "url", "url": "https://example.com" })).is_err());
        let nested = json!({ "mode": "form", "requestedSchema": { "type": "object", "properties": {
            "address": { "type": "object" }
        } } });
        assert!(form_of(&nested).is_err());
    }

    #[test]
    fn an_answer_is_typed_by_its_field() {
        let form = form_of(&json!({ "mode": "form", "requestedSchema": { "type": "object", "properties": {
            "count": { "type": "integer" },
            "ok": { "type": "boolean" },
            "size": { "type": "string", "oneOf": [{ "const": "s", "title": "Small" }] },
            "tags": { "type": "array", "items": { "enum": ["a", "b"] } },
            "note": { "type": "string" }
        } } }))
        .unwrap();
        let reply = json!({ "count": ["3"], "ok": ["false"], "size": ["s"], "tags": ["a", "b"], "note": ["  "] });
        let (response, chosen) = answer(&form, Some(&reply.to_string()));
        assert_eq!(
            response,
            json!({ "action": "accept", "content": { "count": 3, "ok": false, "size": "s", "tags": ["a", "b"] } })
        );
        assert_eq!(chosen, "count: 3; ok: no; size: Small; tags: a, b");
    }

    /// What claude-agent-acp sends for `AskUserQuestion` with two questions.
    fn claude_questions() -> Value {
        json!({
            "sessionId": "s", "mode": "form", "message": "Please answer the following questions.",
            "requestedSchema": { "type": "object", "properties": {
                "question_0": { "type": "string", "title": "Delivery", "description": "How should it ship?",
                                "oneOf": [{ "const": "Util + table (Recommended)", "title": "Util + table (Recommended)",
                                            "description": "Tracks tasks",
                                            "_meta": { "_claude/askUserQuestionOption": { "preview": "```\nUtil\n```" } } },
                                          { "const": "Util only", "title": "Util only" }] },
                "question_0_custom": { "type": "string", "title": "Other" },
                "question_1": { "type": "array", "title": "Targets", "description": "Who receives it?",
                                "items": { "anyOf": [{ "const": "Members", "title": "Members" },
                                                     { "const": "Tags", "title": "Tags" }] } },
                "question_1_custom": { "type": "string", "title": "Other" }
            } }
        })
    }

    fn in_order(params: &Value, names: &[&str]) -> AgentForm {
        let mut form = form_of(params).unwrap();
        form.fields.sort_by_key(|f| names.iter().position(|n| *n == f.name));
        form
    }

    #[test]
    fn a_question_tool_form_is_asked_as_questions() {
        let params = claude_questions();
        let form = in_order(&params, &["question_0", "question_0_custom", "question_1", "question_1_custom"]);
        let questions = questions_of(&form, &params, "Please answer the following questions.").unwrap();
        let [delivery, targets] = questions.as_slice() else { panic!("{questions:?}") };
        assert_eq!(
            (
                delivery.answer_key.as_deref(),
                delivery.header.as_str(),
                delivery.question.as_str(),
                delivery.multi_select
            ),
            (Some("question_0"), "Delivery", "How should it ship?", false)
        );
        assert_eq!(delivery.options[0].description, "Tracks tasks");
        assert_eq!(delivery.options[0].preview.as_deref(), Some("```\nUtil\n```"));
        assert_eq!(delivery.options[1].preview, None);
        assert_eq!((targets.question.as_str(), targets.multi_select), ("Who receives it?", true));

        let reply = json!({ "question_0": ["Util only", "keep it small"], "question_1": ["Members", "Tags"] });
        let reply = answer_questions(&form, &params, Some(&reply.to_string()));
        let (response, chosen) = answer(&form, reply.as_deref());
        assert_eq!(
            response,
            json!({ "action": "accept", "content": {
                "question_0": "Util only", "question_0_custom": "keep it small", "question_1": ["Members", "Tags"]
            } })
        );
        assert_eq!(chosen, "Delivery: Util only; Other: keep it small; Targets: Members, Tags");
        assert_eq!(answer_questions(&form, &params, Some(SKIP)).as_deref(), Some(DECLINE));
        assert_eq!(answer_questions(&form, &params, None), None);
    }

    #[test]
    fn a_single_question_reads_from_the_message() {
        let params = ask();
        let form = in_order(&params, &["q0", "q0__other"]);
        let questions = questions_of(&form, &params, "Which database?").unwrap();
        assert_eq!((questions[0].header.as_str(), questions[0].question.as_str()), ("", "Which database?"));
        assert_eq!(questions[0].options[0].label, "Postgres");
        let reply = answer_questions(&form, &params, Some(&json!({ "q0": ["SQLite"] }).to_string()));
        assert_eq!(answer(&form, reply.as_deref()).0, json!({ "action": "accept", "content": { "q0": "sqlite" } }));
    }

    /// What Qoder sends for `AskUserQuestion` (#9338): one choice field per question, no text
    /// field, the tool named in `_meta`.
    fn qoder_questions() -> Value {
        json!({
            "sessionId": "s", "mode": "form", "message": "Answer the questions",
            "_meta": { "toolName": "AskUserQuestion" },
            "requestedSchema": { "type": "object", "properties": {
                "q0": { "type": "string", "title": "Layout", "description": "Which layout?",
                        "oneOf": [{ "const": "List", "title": "List" }, { "const": "Grid", "title": "Grid" }] },
                "q1": { "type": "array", "title": "Panels", "description": "Which panels?",
                        "items": { "anyOf": [{ "const": "Files", "title": "Files" }, { "const": "Git", "title": "Git" }] } }
            } }
        })
    }

    #[test]
    fn a_question_tool_without_text_fields_takes_typed_answers_as_values() {
        let params = qoder_questions();
        let form = in_order(&params, &["q0", "q1"]);
        let questions = questions_of(&form, &params, "Answer the questions").unwrap();
        assert_eq!(
            questions.iter().map(|q| (q.question.as_str(), q.multi_select)).collect::<Vec<_>>(),
            [("Which layout?", false), ("Which panels?", true)]
        );
        let reply = json!({ "q0": ["Cards"], "q1": ["Files", "Terminal"] });
        let reply = answer_questions(&form, &params, Some(&reply.to_string()));
        assert_eq!(
            answer(&form, reply.as_deref()).0,
            json!({ "action": "accept", "content": { "q0": "Cards", "q1": ["Files", "Terminal"] } })
        );
        let reply = answer_questions(&form, &params, Some(&json!({ "q0": ["Grid"], "q1": ["Git"] }).to_string()));
        assert_eq!(
            answer(&form, reply.as_deref()).0,
            json!({ "action": "accept", "content": { "q0": "Grid", "q1": ["Git"] } })
        );
        // Without the tool's name, choice fields alone are an ordinary form.
        let mut unnamed = params.clone();
        unnamed.as_object_mut().unwrap().remove("_meta");
        assert_eq!(questions_of(&form, &unnamed, "Answer the questions"), None);
    }

    #[test]
    fn other_forms_stay_forms() {
        let only_choices = form_of(&json!({ "mode": "form", "requestedSchema": { "type": "object", "properties": {
            "size": { "type": "string", "enum": ["s", "l"] }, "env": { "type": "string", "enum": ["dev"] }
        } } }))
        .unwrap();
        assert_eq!(questions_of(&only_choices, &json!({}), "Pick"), None);
        let unrelated_text = form_of(&json!({ "mode": "form", "requestedSchema": { "type": "object", "properties": {
            "size": { "type": "string", "enum": ["s", "l"] }, "note": { "type": "string" }
        } } }))
        .unwrap();
        assert_eq!(questions_of(&unrelated_text, &json!({}), "Pick"), None);
        let lone_text = form_of(&json!({ "mode": "form", "requestedSchema": { "type": "object", "properties": {
            "note": { "type": "string" }
        } } }))
        .unwrap();
        assert_eq!(questions_of(&lone_text, &json!({}), "Pick"), None);
        let empty =
            form_of(&json!({ "mode": "form", "requestedSchema": { "type": "object", "properties": {} } })).unwrap();
        assert_eq!(questions_of(&empty, &json!({}), "Pick"), None);
    }

    #[test]
    fn lone_choices_that_need_form_controls_stay_forms() {
        for field in [
            json!({ "type":"string", "enum":["a","b"], "default":"b" }),
            json!({ "type":"array", "items":{ "enum":["a","b"] }, "default":["b"] }),
            json!({ "type":"array", "items":{ "enum":["a","b"] }, "minItems":2 }),
            json!({ "type":"array", "items":{ "enum":["a","b"] }, "maxItems":1 }),
            json!({ "type":"string", "oneOf":[{"const":"a","title":"Same"},{"const":"b","title":"Same"}] }),
        ] {
            let params = json!({ "mode": "form", "requestedSchema": {
                "type": "object", "required": ["answer"], "properties": { "answer": field }
            } });
            let form = form_of(&params).unwrap();
            assert_eq!(questions_of(&form, &params, "Pick"), None, "{field}");
        }
    }

    /// jcode's released `ask_user`: one form, a lone choice field, the question as the message.
    fn lone_choice() -> Value {
        json!({
            "sessionId": "s", "mode": "form", "message": "How should I refactor?",
            "requestedSchema": { "type": "object", "required": ["answer"], "properties": {
                "answer": { "type": "string", "title": "How should I refactor?",
                            "oneOf": [{ "const": "safe", "title": "Conservative" },
                                      { "const": "bold", "title": "Aggressive" }] }
            } }
        })
    }

    #[test]
    fn a_lone_choice_form_is_asked_as_a_question() {
        let params = lone_choice();
        let form = form_of(&params).unwrap();
        let questions = questions_of(&form, &params, "How should I refactor?").unwrap();
        let [question] = questions.as_slice() else { panic!("{questions:?}") };
        assert_eq!(
            (
                question.answer_key.as_deref(),
                question.header.as_str(),
                question.question.as_str(),
                question.multi_select
            ),
            (Some("answer"), "", "How should I refactor?", false)
        );
        assert_eq!(
            question.options.iter().map(|o| o.label.as_str()).collect::<Vec<_>>(),
            ["Conservative", "Aggressive"]
        );

        let reply = answer_questions(&form, &params, Some(&json!({ "answer": ["Aggressive"] }).to_string()));
        let (response, chosen) = answer(&form, reply.as_deref());
        assert_eq!(response, json!({ "action": "accept", "content": { "answer": "bold" } }));
        assert_eq!(chosen, "How should I refactor?: Aggressive");

        let typed = answer_questions(&form, &params, Some(&json!({ "answer": ["some typed text"] }).to_string()));
        assert_eq!(
            answer(&form, typed.as_deref()).0,
            json!({ "action": "accept", "content": { "answer": "some typed text" } })
        );
        assert_eq!(answer_questions(&form, &params, Some(SKIP)).as_deref(), Some(DECLINE));
    }

    #[test]
    fn a_lone_multi_select_is_one_question() {
        let params = json!({
            "sessionId": "s", "mode": "form", "message": "Which checks?",
            "requestedSchema": { "type": "object", "required": ["answer"], "properties": {
                "answer": { "type": "array", "title": "Which checks?", "items": { "enum": ["disk", "gpu"] } }
            } }
        });
        let form = form_of(&params).unwrap();
        let questions = questions_of(&form, &params, "Which checks?").unwrap();
        assert_eq!((questions[0].question.as_str(), questions[0].multi_select), ("Which checks?", true));
        let reply = answer_questions(&form, &params, Some(&json!({ "answer": ["disk", "gpu"] }).to_string()));
        assert_eq!(
            answer(&form, reply.as_deref()).0,
            json!({ "action": "accept", "content": { "answer": ["disk", "gpu"] } })
        );
    }

    #[test]
    fn a_lone_choice_heads_the_card_with_its_title() {
        let params = json!({
            "sessionId": "s", "mode": "form", "message": "Which database?",
            "requestedSchema": { "type": "object", "required": ["answer"], "properties": {
                "answer": { "type": "string", "title": "Storage",
                            "description": "Which database?",
                            "oneOf": [{ "const": "pg", "title": "Postgres" },
                                      { "const": "sqlite", "title": "SQLite" }] }
            } }
        });
        let form = form_of(&params).unwrap();
        let questions = questions_of(&form, &params, "Which database?").unwrap();
        assert_eq!((questions[0].header.as_str(), questions[0].question.as_str()), ("Storage", "Which database?"));

        let params = json!({
            "sessionId": "s", "mode": "form", "message": "",
            "requestedSchema": { "type": "object", "required": ["answer"], "properties": {
                "answer": { "type": "string", "title": "answer",
                            "oneOf": [{ "const": "pg", "title": "Postgres" },
                                      { "const": "sqlite", "title": "SQLite" }] }
            } }
        });
        let form = form_of(&params).unwrap();
        let questions = questions_of(&form, &params, "").unwrap();
        assert_eq!((questions[0].header.as_str(), questions[0].question.as_str()), ("", "answer"));

        // A field without a title carries its name, which then stays out of the header.
        let params = json!({
            "sessionId": "s", "mode": "form", "message": "Which database?",
            "requestedSchema": { "type": "object", "required": ["answer"], "properties": {
                "answer": { "type": "string",
                            "oneOf": [{ "const": "pg", "title": "Postgres" },
                                      { "const": "sqlite", "title": "SQLite" }] }
            } }
        });
        let form = form_of(&params).unwrap();
        let questions = questions_of(&form, &params, "Which database?").unwrap();
        assert_eq!((questions[0].header.as_str(), questions[0].question.as_str()), ("", "Which database?"));

        let params = json!({
            "sessionId": "s", "mode": "form", "message": "",
            "requestedSchema": { "type": "object", "required": ["answer"], "properties": {
                "answer": { "type": "string", "description": "Which database?",
                            "oneOf": [{ "const": "pg", "title": "Postgres" },
                                      { "const": "sqlite", "title": "SQLite" }] }
            } }
        });
        let form = form_of(&params).unwrap();
        let questions = questions_of(&form, &params, "").unwrap();
        assert_eq!((questions[0].header.as_str(), questions[0].question.as_str()), ("", "Which database?"));
    }

    #[test]
    fn declining_and_dismissing_send_no_content() {
        let form = form_of(&ask()).unwrap();
        assert_eq!(answer(&form, Some(DECLINE)), (json!({ "action": "decline" }), "Decline".to_owned()));
        assert_eq!(answer(&form, None).0, json!({ "action": "cancel" }));
        assert_eq!(answer(&form, Some("cancel")).0, json!({ "action": "cancel" }));
    }

    #[test]
    fn url_mode_validates_scheme_and_id() {
        let ok = url_of(&json!({
            "mode": "url",
            "elicitationId": "oauth-1",
            "url": "https://example.com/auth?id=1",
            "message": "Sign in"
        }))
        .unwrap();
        assert_eq!(ok.elicitation_id, "oauth-1");
        assert_eq!(ok.url, "https://example.com/auth?id=1");
        assert!(matches!(
            parse(&json!({
                "mode": "url",
                "elicitationId": "oauth-1",
                "url": "http://localhost:8080/callback"
            })),
            Ok(Elicitation::Url(_))
        ));
        // Unsafe schemes, missing host, or missing id are rejected.
        for bad in [
            json!({ "mode": "url", "url": "https://example.com" }),
            json!({ "mode": "url", "elicitationId": "  ", "url": "https://example.com" }),
            json!({ "mode": "url", "elicitationId": "x", "url": "file:///etc/passwd" }),
            json!({ "mode": "url", "elicitationId": "x", "url": "javascript:alert(1)" }),
            json!({ "mode": "url", "elicitationId": "x", "url": "not a url" }),
        ] {
            assert!(url_of(&bad).is_err(), "{bad}");
        }
        assert_eq!(answer_url(Some(ACCEPT)), (json!({ "action": "accept" }), "Opened link".to_owned()));
        assert_eq!(answer_url(Some(DECLINE)), (json!({ "action": "decline" }), "Decline".to_owned()));
        assert_eq!(answer_url(None), (json!({ "action": "cancel" }), "Cancelled".to_owned()));
    }
}
