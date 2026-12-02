//! Full-output comparisons use decoded UTF-16, never display text or Value.
//! The baseline and measured metadata cases come from the retained
//! json-representation/canonical-results.json, Bun 1.4.4, probe
//! d9325bb58e3545da22394e293b8e92f084a39f0a04e7212975ab37bcebd789fa.
//! Canonical source pins: import.ts 779725c393b154e0dd50e41de2362c123c464ee837fffb6540fb2cd9e718428f,
//! definition.ts e48bf40199a656102566add52d500efbd938007ea4f9c60a473925a50ec10cc0.
//! The actual native R12 rejected A\ud800B; canonical Electron R15 accepted it
//! in a separate job. These unit tests do not establish a paired runtime pass.

use super::*;
use openchamber_native_core::theme_document::{JsString, OpaqueThemeDocument};
use openchamber_native_transport::theme_json::{self, ThemeFields, read_string};
use std::collections::BTreeMap;

const INPUT: &str = r##"{"colors":{"editor.background":"#123"}}"##;
const BASELINE: &str = r##"{
"metadata":{"id":"vscode-import-dark","name":"synthetic","variant":"dark","description":"","version":"1.0.0","tags":["imported","vscode"]},
"colors":{
"primary":{"base":"#ffffff","muted":"#ffffff80"},
"surface":{"background":"#112233","foreground":"#eaebed","muted":"#0f1e2e","mutedForeground":"#8b939b","elevated":"#19293a","subtle":"#172838"},
"interactive":{"border":"#3543525f","selection":"#374554f7","borderHover":"#354352","focusRing":"#ffffff","cursor":"#ffffff","hover":"#2434439f","active":"#2e3d4b93"},
"status":{"error":"#de6f60","errorBackground":"#de6f6029","errorBorder":"#de6f6073","warning":"#c78116","warningBackground":"#c7811629","warningBorder":"#c7811673","success":"#76ad4f","successBackground":"#76ad4f29","successBorder":"#76ad4f73","info":"#479fe6","infoBackground":"#479fe629","infoBorder":"#479fe673"},
"syntax":{"base":{"comment":"#a0a7ad","keyword":"#eaebed","string":"#eaebed","number":"#eaebed","function":"#eaebed","variable":"#eaebed","type":"#eaebed","operator":"#eaebed"},"tokens":{"punctuation":"#eaebed"},"highlights":{"diffAdded":"#76ad4f","diffAddedBackground":"#76ad4f29","diffRemoved":"#da5b4a","diffRemovedBackground":"#da5b4a29","diffModified":"#479fe6","diffModifiedBackground":"#479fe629","lineNumber":"#a0a7ad","lineNumberActive":"#ffffff"}},
"pr":{"blocked":"#d99464","merged":"#b79bd9"},
"chat":{"background":"#112233","userMessageBackground":"#1e2b39","divider":"#354352bd"},
"markdown":{"link":"#ffffff","linkHover":"#ffffff","inlineCode":"#ffffff","inlineCodeBackground":"#172838","blockquote":"#8b939b","blockquoteBorder":"#354352bd","listMarker":"#ffffff99","bold":"#ededef","italic":"#eaebed","hr":"#3543525f"},
"tools":{"border":"#35435269","icon":"#8b939b","title":"#eaebed","description":"#8b939b","edit":{"addedBackground":"#76ad4f29","removedBackground":"#da5b4a29","modifiedBackground":"#479fe629","lineNumber":"#a0a7ad"}}
}}"##;

#[derive(Debug, PartialEq)]
enum Units {
    Object(BTreeMap<JsString, Units>),
    Array(Vec<Units>),
    String(JsString),
    Atom(String),
}

fn units(text: &str) -> Units {
    let raw = theme_json::document(text).expect("valid complete JSON");
    match raw.json().as_bytes()[0] {
        b'{' => Units::Object(
            ThemeFields::parse(raw.json())
                .expect("object")
                .entries()
                .map(|(key, value)| (key.clone(), units(value.get())))
                .collect(),
        ),
        b'[' => {
            let raw: Box<serde_json::value::RawValue> =
                serde_json::from_str(raw.json()).expect("raw array");
            Units::Array(
                theme_json::array(&raw)
                    .expect("array")
                    .iter()
                    .map(|value| units(value.get()))
                    .collect(),
            )
        }
        b'"' => {
            let raw: Box<serde_json::value::RawValue> =
                serde_json::from_str(raw.json()).expect("raw string");
            Units::String(read_string(&raw).expect("string"))
        }
        _ => Units::Atom(raw.json().to_owned()),
    }
}

fn doc(text: &str) -> OpaqueThemeDocument {
    theme_json::document(text).expect("fixture JSON")
}

#[test]
fn complete_import_outputs_preserve_the_measured_metadata_units() {
    assert_eq!(
        units(
            import_vscode_theme(INPUT, "synthetic.jsonc")
                .expect("baseline")
                .json()
        ),
        units(BASELINE)
    );
    for name in [
        r#""A\ud800B""#,
        r#""\udc00""#,
        r#""\ud800\ud800\udc00\udc00""#,
        r#""\ud83d\ude00""#,
        r#""\\ud800""#,
    ] {
        let input = format!(
            r##"{{"name":{name},"author":"\udc00","description":"\ud800","colors":{{"editor.background":"#123"}}}}"##
        );
        let expected = BASELINE
            .replace(
                r#""name":"synthetic""#,
                &format!(r#""name":{name},"author":"\udc00""#),
            )
            .replace(r#""description":"""#, r#""description":"\ud800""#);
        let actual = import_vscode_theme(&input, "synthetic.jsonc").expect("accepted metadata");
        assert_eq!(units(actual.json()), units(&expected), "{name}");
        let resolved = resolve_theme(&actual).expect("resolve accepted metadata");
        assert_eq!(units(resolved.definition.json()), units(&expected));
    }
}

#[test]
fn ignored_overflow_lone_units_depth_and_jsonc_keep_the_entire_baseline() {
    let deep = format!("{}1e400{}", "[".repeat(512), "]".repeat(512));
    for ignored in [
        r#""\ud800""#.to_owned(),
        "1e400".into(),
        "-1e400".into(),
        deep,
    ] {
        let input = format!(
            r##"{{"ignored":{ignored},"\ud800":{ignored},"colors":{{"editor.background":"#123","unused":{ignored}}},"tokenColors":[{{"scope":"\ud800","settings":{{"ignored":{ignored}}}}}]}}"##
        );
        assert_eq!(
            units(
                import_vscode_theme(&input, "synthetic.jsonc")
                    .expect("discarded fields")
                    .json()
            ),
            units(BASELINE)
        );
        let jsonc = format!(
            "\u{feff}/* comment */{} // final comment",
            input
                .replace("\"ignored\":", "\"ignored\":/* value */")
                .replace("}]}", "},],}")
        );
        assert_eq!(
            units(
                import_vscode_theme(&jsonc, "synthetic.jsonc")
                    .expect("JSONC discarded fields")
                    .json()
            ),
            units(BASELINE)
        );
    }
}

#[test]
fn filename_slice_trim_limits_and_literal_source_units_match_js_strings() {
    let filename = format!("{}😀.json", "x".repeat(159));
    let actual = import_vscode_theme(INPUT, &filename).expect("split pair filename");
    let resolved = resolve_theme(&actual).expect("resolved filename");
    assert_eq!(resolved.name.len(), 160);
    assert_eq!(resolved.name.units()[159], 0xd83d);
    let expected_filename = BASELINE.replace(r#""synthetic""#, &resolved.name.json());
    assert_eq!(
        units(actual.json()),
        units(&expected_filename),
        "complete split-filename output"
    );
    let input = r##"{"name":"\ufeff A\ud800B\u2029","colors":{"editor.background":"#123"}}"##;
    let expected = BASELINE.replace("synthetic", r#"A\ud800B"#);
    assert_eq!(
        units(import_vscode_theme(input, "unused").expect("trim").json()),
        units(&expected)
    );
    let literal = JsString::from_units(
        [
            "{\"name\":\"A".encode_utf16().collect::<Vec<_>>(),
            vec![0xd800],
            "B\",\"colors\":{\"editor.background\":\"#123\"}}"
                .encode_utf16()
                .collect(),
        ]
        .concat(),
    );
    assert_eq!(
        units(
            import_vscode_theme(&literal, "unused")
                .expect("literal source unit")
                .json()
        ),
        units(&expected)
    );
    for count in [159, 160, 161] {
        let name = JsString::from_units(vec![0xd800; count]);
        let input = format!(
            r##"{{"name":{},"colors":{{"editor.background":"#123"}}}}"##,
            name.json()
        );
        assert_eq!(import_vscode_theme(&input, "unused").is_ok(), count <= 160);
    }
    for (field, limit) in [("author", 160), ("description", 1024)] {
        for count in [limit, limit + 1] {
            let value = JsString::from_units(vec![0xdc00; count]);
            let input = format!(
                r##"{{"{field}":{},"colors":{{"editor.background":"#123"}}}}"##,
                value.json()
            );
            assert_eq!(
                import_vscode_theme(&input, "unused").is_ok(),
                count <= limit,
                "{field} {count}"
            );
        }
    }
    let mut exact = INPUT.to_owned();
    exact.extend(std::iter::repeat_n(
        ' ',
        MAX_THEME_IMPORT_BYTES - exact.len(),
    ));
    assert!(import_vscode_theme(&exact, "synthetic.jsonc").is_ok());
    exact.push(' ');
    assert_eq!(
        import_vscode_theme(&exact, "unused"),
        Err(ImportError::Size)
    );
}

#[test]
fn line_comments_end_only_at_lf_and_do_not_change_string_or_outside_validation() {
    for (prefix, suffix) in [("//\r", "\n"), ("//", "\r\n"), ("//\r", "\r\n")] {
        let input = JsString::from_units(
            [
                prefix.encode_utf16().collect::<Vec<_>>(),
                vec![0xd800],
                format!("{suffix}{INPUT}").encode_utf16().collect(),
            ]
            .concat(),
        );
        let actual = import_vscode_theme(&input, "synthetic.jsonc")
            .expect("CR and lone units remain in the comment until LF");
        assert_eq!(units(actual.json()), units(BASELINE));
    }
    let no_lf = JsString::from_units(
        [
            "//\r".encode_utf16().collect::<Vec<_>>(),
            vec![0xd800],
            INPUT.encode_utf16().collect(),
        ]
        .concat(),
    );
    assert_eq!(
        import_vscode_theme(&no_lf, "unused"),
        Err(ImportError::Invalid)
    );
    let outside = JsString::from_units(
        [
            "//\r\n".encode_utf16().collect::<Vec<_>>(),
            vec![0xd800],
            INPUT.encode_utf16().collect(),
        ]
        .concat(),
    );
    assert_eq!(
        import_vscode_theme(&outside, "unused"),
        Err(ImportError::Invalid)
    );
    let string = |escaped_cr: bool| {
        JsString::from_units(
            [
                (if escaped_cr {
                    "{\"name\":\"//\\r"
                } else {
                    "{\"name\":\"//\r"
                })
                .encode_utf16()
                .collect::<Vec<_>>(),
                vec![0xd800],
                "\",\"colors\":{\"editor.background\":\"#123\"}}"
                    .encode_utf16()
                    .collect(),
            ]
            .concat(),
        )
    };
    let actual = import_vscode_theme(string(true), "synthetic.jsonc")
        .expect("comment marker and escaped CR inside a string retain lone units");
    let name = JsString::from_units(vec![47, 47, 13, 0xd800]);
    assert_eq!(
        units(actual.json()),
        units(&BASELINE.replace(r#""synthetic""#, &name.json())),
    );
    assert_eq!(
        import_vscode_theme(string(false), "unused"),
        Err(ImportError::Invalid)
    );
}

#[test]
fn schema_before_include_include_before_background_and_bad_grammar() {
    for (input, expected) in [
        (r#"{"include":"\ud800","name":1e400}"#, ImportError::Invalid),
        (r#"{"include":"\ud800"}"#, ImportError::Include),
        (r#"{"tokenColors":"\ud800"}"#, ImportError::Include),
        (r#"{}"#, ImportError::Background),
        (r#"{"name":"\ud80x"}"#, ImportError::Invalid),
        (r#"{"ignored":01}"#, ImportError::Invalid),
        (r#"{"ignored":1e}"#, ImportError::Invalid),
        // Canonical JSONC trailing-comma normalization turns [,] into [].
        (r#"{"ignored":[,]}"#, ImportError::Background),
        (
            r#"{"semanticTokenColors":{"unused":{"foreground":1e400}}}"#,
            ImportError::Invalid,
        ),
    ] {
        assert_eq!(
            import_vscode_theme(input, "unused"),
            Err(expected),
            "{input}"
        );
    }
    let duplicate = r##"{"name":1e400,"n\u0061me":"A\ud800B","colors":{"editor.background":"#000","editor\u002ebackground":"#123"}}"##;
    let normalized_empty_array = r##"{"ignored":[,],"colors":{"editor.background":"#123"}}"##;
    assert_eq!(
        units(
            import_vscode_theme(normalized_empty_array, "synthetic.jsonc")
                .expect("canonical JSONC normalizes the empty trailing-comma array")
                .json()
        ),
        units(BASELINE),
    );
    assert_eq!(
        units(
            import_vscode_theme(duplicate, "unused")
                .expect("last key wins")
                .json()
        ),
        units(&BASELINE.replace("synthetic", r#"A\ud800B"#))
    );
}

#[test]
fn authored_ids_config_and_arbitrary_syntax_keys_remain_lossless() {
    let source = BASELINE
        .replace("vscode-import-dark", r#"id\ud800"#)
        .replace(
            r#""name":"synthetic""#,
            r#""name":" A\ud800B ","author":"\udc00","discarded":1e400"#,
        )
        .replace(
            r##""punctuation":"#eaebed""##,
            r##""punctuation":"#eaebed","\ud800":"#123","\udc00":"#234","😀":"#345""##,
        )
        .replace(
            r##""diffAdded":"#76ad4f""##,
            r##""\udc00":"#456","diffAdded":"#76ad4f""##,
        );
    let source = format!(
        "{},\"config\":{{\"fonts\":{{\"sans\":\"font\\ud800\",\"unknown\":1e400}},\"transitions\":{{\"fast\":\"\\udc00\"}},\"unknown\":1e400}}}}",
        source.trim_end().strip_suffix('}').expect("root")
    );
    let raw = doc(&source);
    let resolved = resolve_theme(&raw).expect("canonical authored fields");
    assert_eq!(
        raw.json(),
        source,
        "validation never rewrites the host-owned raw document"
    );
    assert_eq!(resolved.id.units(), &[105, 100, 0xd800]);
    assert_eq!(resolved.name.units(), &[65, 0xd800, 66]);
    let expected = source.replace(r#""name":" A\ud800B ""#, r#""name":"A\ud800B""#);
    let expected = expected
        .replace(",\"discarded\":1e400", "")
        .replace(",\"unknown\":1e400", "");
    let canonical = resolved.definition.json();
    assert_eq!(
        units(canonical),
        units(&expected),
        "complete schema-normalized definition"
    );
    assert!(!canonical.contains("discarded"));
    assert!(!canonical.contains("unknown"));
    let reparsed = resolve_theme(&resolved.definition).expect("canonical reparse");
    assert_eq!(reparsed.id, resolved.id);
    assert_eq!(reparsed.colors, resolved.colors);
    assert_eq!(units(reparsed.definition.json()), units(canonical));
    let mut key: Vec<_> = "syntax.tokens.".encode_utf16().collect();
    key.push(0xd800);
    assert_eq!(
        resolved
            .colors
            .get(&JsString::from_units(key))
            .map(String::as_str),
        Some("#123")
    );
    for bad in [
        r#"font\ud800;bad"#,
        r#"url(\ud800)"#,
        r#"image-set(\ud800)"#,
    ] {
        let bad = source.replace(r#"font\ud800"#, bad);
        assert_eq!(resolve_theme(&doc(&bad)), Err(ImportError::Invalid));
    }
}

/// The explicit fixture path belongs to a fresh immutable qualification run.
/// Generated outer JSON contains only scalar strings and integer unit arrays;
/// authored input and expected inner JSON never pass through Value.
#[test]
#[ignore = "Generate fresh canonical JSON fixtures and set OPENCHAMBER_THEME_JSON_FIXTURES"]
fn canonical_generated_json_boundary() {
    let path = std::env::var_os("OPENCHAMBER_THEME_JSON_FIXTURES")
        .expect("explicit canonical fixture path");
    let bytes = std::fs::read(path).expect("read retained canonical fixtures");
    let fixtures: serde_json::Value =
        serde_json::from_slice(&bytes).expect("scalar fixture envelope");
    assert!(
        !fixtures["sources"]
            .as_object()
            .expect("source pins")
            .is_empty()
    );
    for binding in ["importerZod", "definitionZod", "importerStrip"] {
        assert_eq!(
            fixtures["closure"]["bindings"][binding].as_bool(),
            Some(true),
            "fresh verified canonical binding {binding}"
        );
    }
    let from_units = |value: &serde_json::Value| {
        JsString::from_units(
            value
                .as_array()
                .expect("UTF-16 array")
                .iter()
                .map(|value| u16::try_from(value.as_u64().expect("unit")).expect("u16"))
                .collect(),
        )
    };
    for corpus in ["imports", "guards"] {
        for (index, case) in fixtures[corpus]
            .as_array()
            .expect("import corpus")
            .iter()
            .enumerate()
        {
            let text = from_units(&case["textUnits"]);
            let context = generated_case_context(corpus, index, &text);
            let result = import_vscode_theme(text, from_units(&case["filenameUnits"]));
            if let Some(error) = case["error"].as_str()
                && case["failure"]["operation"].as_str() == Some("import")
            {
                assert_generated_refusal(result, error, &context);
                continue;
            }
            let definition = result.unwrap_or_else(|error| {
                panic!(
                    "{context}; expected Ok(import), actual Err({})",
                    error.code()
                )
            });
            assert_eq!(
                units(definition.json()),
                units(case["definition"].as_str().expect("canonical JSON text")),
                "complete {context}"
            );
            let result = resolve_theme(&definition);
            if let Some(error) = case["error"].as_str() {
                assert_generated_refusal(result, error, &context);
            } else {
                assert_generated_resolution(
                    result.unwrap_or_else(|error| {
                        panic!(
                            "{context}; expected Ok(resolution), actual Err({})",
                            error.code()
                        )
                    }),
                    &case["resolved"],
                    &context,
                );
            }
        }
    }
    for (index, case) in fixtures["definitions"]
        .as_array()
        .expect("definitions")
        .iter()
        .enumerate()
    {
        let text = from_units(&case["textUnits"]);
        let context = generated_case_context("definitions", index, &text);
        let source = text.scalar_text().expect("JSON.stringify fixture text");
        let result = theme_json::document(&source)
            .map_err(|_| ImportError::Invalid)
            .and_then(|source| resolve_theme(&source));
        if let Some(error) = case["error"].as_str() {
            assert_generated_refusal(result, error, &context);
        } else {
            assert_generated_resolution(
                result.unwrap_or_else(|error| {
                    panic!(
                        "{context}; expected Ok(resolution), actual Err({})",
                        error.code()
                    )
                }),
                &case["resolved"],
                &context,
            );
        }
    }
}

fn generated_case_context(corpus: &str, index: usize, text: &JsString) -> String {
    let input = text.units();
    format!(
        "{corpus} {index}; input UTF-16 len={} prefix={:04X?}",
        input.len(),
        &input[..input.len().min(48)]
    )
}

fn assert_generated_refusal<T>(result: Result<T, ImportError>, expected: &str, context: &str) {
    match result {
        Err(actual) => assert_eq!(
            actual.code(),
            expected,
            "{context}; expected Err({expected}), actual Err({})",
            actual.code()
        ),
        Ok(_) => panic!("{context}; expected Err({expected}), actual Ok"),
    }
}

#[test]
fn generated_failure_context_is_bounded_and_unit_safe() {
    let mut input = vec![47, 47, 13, 0xd800, 10];
    input.extend(std::iter::repeat_n(32, 4096));
    let context = generated_case_context("imports", 10, &JsString::from_units(input));
    assert!(context.contains("imports 10"));
    assert!(context.contains("len=4101"));
    assert!(context.contains("D800"));
    assert!(context.len() < 400);
    assert!(!context.chars().any(char::is_control));
}

fn assert_generated_resolution(actual: ResolvedTheme, expected: &serde_json::Value, context: &str) {
    assert_eq!(
        units(actual.metadata.json()),
        units(expected["metadata"].as_str().expect("metadata JSON")),
        "metadata {context}"
    );
    let colors = Units::Object(
        actual
            .colors
            .into_iter()
            .map(|(key, value)| (key, Units::String(value.into())))
            .collect(),
    );
    assert_eq!(
        colors,
        units(
            expected["colors"]
                .as_str()
                .expect("complete flattened colors")
        ),
        "colors {context}"
    );
    let palette: Vec<_> = actual
        .agent_palette
        .iter()
        .map(|role| serde_json::json!({"index":role.index,"colorful":role.colorful}))
        .collect();
    assert_eq!(
        units(&serde_json::to_string(&palette).expect("palette")),
        units(
            expected["agentPalette"]
                .as_str()
                .expect("canonical palette")
        ),
        "palette {context}"
    );
    let definition = ThemeFields::parse(actual.definition.json()).expect("canonical definition");
    assert_eq!(
        definition.get("config").map(|value| units(value.get())),
        expected["config"].as_str().map(units),
        "config {context}"
    );
}
