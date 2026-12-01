//! Schema-directed authored fields. Color arithmetic receives only validated
//! scalar color strings; authored metadata, config and record keys stay UTF-16.

use openchamber_native_core::theme_document::{JsString, OpaqueThemeDocument};
use openchamber_native_transport::theme_json::{self, ThemeFields, object_json, read_string};
use serde_json::value::RawValue;
use serde_json::{Value, json};
use std::collections::HashMap;

use super::{ImportError, definition};

pub(super) fn fields(text: &str) -> Result<ThemeFields, ImportError> {
    ThemeFields::parse(text).map_err(|_| ImportError::Invalid)
}
pub(super) fn required<'a>(
    fields: &'a ThemeFields,
    key: &str,
) -> Result<&'a RawValue, ImportError> {
    fields.required(key).map_err(|_| ImportError::Invalid)
}
pub(super) fn string(value: &RawValue) -> Result<JsString, ImportError> {
    read_string(value).map_err(|_| ImportError::Invalid)
}
pub(super) fn optional(fields: &ThemeFields, key: &str) -> Result<Option<JsString>, ImportError> {
    fields.get(key).map(string).transpose()
}

pub(super) struct Definition {
    pub(super) id: JsString,
    pub(super) name: JsString,
    pub(super) variant: String,
    pub(super) metadata: OpaqueThemeDocument,
    pub(super) colors: Value,
    extra_colors: Vec<(String, JsString, String)>,
    config: Option<String>,
}

impl Definition {
    pub(super) fn parse(document: &OpaqueThemeDocument) -> Result<Self, ImportError> {
        let root = fields(document.json())?;
        let metadata = fields(required(&root, "metadata")?.get())?;
        let id = string(required(&metadata, "id")?)?.trim();
        let name = string(required(&metadata, "name")?)?.trim();
        if id.is_empty() || name.is_empty() {
            return Err(ImportError::Invalid);
        }
        let variant = string(required(&metadata, "variant")?)?
            .scalar_text()
            .ok_or(ImportError::Invalid)?;
        if !matches!(variant.as_str(), "dark" | "light") {
            return Err(ImportError::Invalid);
        }
        let description = optional(&metadata, "description")?.unwrap_or_default();
        let version = optional(&metadata, "version")?.unwrap_or_else(|| "1.0.0".into());
        let author = optional(&metadata, "author")?;
        let tags = match metadata.get("tags") {
            None => Vec::new(),
            Some(value) => theme_json::array(value)
                .map_err(|_| ImportError::Invalid)?
                .iter()
                .map(|tag| string(tag))
                .collect::<Result<Vec<_>, _>>()?,
        };
        let metadata = metadata_json(
            &id,
            &name,
            &variant,
            &description,
            &version,
            author.as_ref(),
            &tags,
        );
        let mut extra_colors = Vec::new();
        let input = fields(required(&root, "colors")?.get())?;
        let mut colors = json!({});
        for (key, allowed, record) in [
            ("primary", definition::PRIMARY, false),
            ("surface", definition::SURFACE, false),
            ("interactive", definition::INTERACTIVE, false),
            ("status", definition::STATUS, false),
            (
                "pr",
                &["open", "draft", "blocked", "merged", "closed"][..],
                false,
            ),
            (
                "chat",
                &["background", "userMessageBackground", "divider"][..],
                true,
            ),
            (
                "markdown",
                &[
                    "link",
                    "linkHover",
                    "inlineCode",
                    "inlineCodeBackground",
                    "blockquote",
                    "blockquoteBorder",
                    "listMarker",
                    "bold",
                    "italic",
                    "strikethrough",
                    "hr",
                ][..],
                true,
            ),
        ] {
            if let Some(value) = input.get(key) {
                colors[key] = color_map(value, allowed, record, key, &mut extra_colors)?;
            }
        }
        let syntax = fields(required(&input, "syntax")?.get())?;
        colors["syntax"] = json!({"base": color_map(required(&syntax, "base")?, definition::BASE, false, "syntax.base", &mut extra_colors)?});
        for key in ["tokens", "highlights"] {
            if let Some(value) = syntax.get(key) {
                colors["syntax"][key] = color_map(
                    value,
                    &[],
                    true,
                    &format!("syntax.{key}"),
                    &mut extra_colors,
                )?;
            }
        }
        if let Some(tools) = input.get("tools") {
            colors["tools"] = color_map(
                tools,
                &["border", "icon", "title", "description"],
                false,
                "tools",
                &mut extra_colors,
            )?;
            if let Some(edit) = fields(tools.get())?.get("edit") {
                colors["tools"]["edit"] = color_map(
                    edit,
                    &[
                        "addedBackground",
                        "removedBackground",
                        "modifiedBackground",
                        "lineNumber",
                    ],
                    true,
                    "tools.edit",
                    &mut extra_colors,
                )?;
            }
        }
        let colors = definition::validate_colors(&colors)?;
        let config = root.get("config").map(config_json).transpose()?;
        Ok(Self {
            id,
            name,
            variant,
            metadata,
            colors,
            extra_colors,
            config,
        })
    }

    pub(super) fn document(&self) -> OpaqueThemeDocument {
        let mut colors = self.colors.clone();
        // Scalar-only values are already validated. Preserve each non-scalar
        // key in the record itself, without an in-band substitute key.
        let mut syntax = Vec::new();
        for key in ["base", "tokens", "highlights"] {
            if let Some(value) = colors["syntax"].get(key) {
                let prefix = format!("syntax.{key}");
                let mut entries: Vec<(String, String)> = value
                    .as_object()
                    .expect("validated colors")
                    .iter()
                    .map(|(key, value)| (JsString::from(key).json(), value.to_string()))
                    .collect();
                entries.extend(
                    self.extra_colors
                        .iter()
                        .filter(|(group, _, _)| group == &prefix)
                        .map(|(_, key, value)| (key.json(), JsString::from(value).json())),
                );
                syntax.push((key, record_json(entries)));
            }
        }
        let syntax_json = object_json(syntax.iter().map(|(key, value)| (*key, value.as_str())));
        colors
            .as_object_mut()
            .expect("validated colors")
            .remove("syntax");
        let mut groups: Vec<(String, String)> = colors
            .as_object()
            .expect("colors")
            .iter()
            .map(|(key, value)| (key.clone(), value.to_string()))
            .collect();
        groups.push(("syntax".into(), syntax_json));
        let colors = object_json(
            groups
                .iter()
                .map(|(key, value)| (key.as_str(), value.as_str())),
        );
        let mut root = vec![
            ("metadata", self.metadata.json()),
            ("colors", colors.as_str()),
        ];
        if let Some(config) = &self.config {
            root.push(("config", config));
        }
        OpaqueThemeDocument::from_validated_json(object_json(root))
    }

    pub(super) fn lossless_colors(&self, colors: super::Colors) -> HashMap<JsString, String> {
        let mut result: HashMap<_, _> = colors
            .into_iter()
            .map(|(key, value)| (JsString::from(key), value))
            .collect();
        for (prefix, key, value) in &self.extra_colors {
            let mut units: Vec<_> = format!("{prefix}.").encode_utf16().collect();
            units.extend_from_slice(key.units());
            result.insert(JsString::from_units(units), value.clone());
        }
        result
    }
}

fn record_json(entries: impl IntoIterator<Item = (String, String)>) -> String {
    let mut result = String::from("{");
    for (index, (key, value)) in entries.into_iter().enumerate() {
        if index != 0 {
            result.push(',');
        }
        result.push_str(&key);
        result.push(':');
        result.push_str(&value);
    }
    result.push('}');
    result
}

pub(super) fn metadata_json(
    id: &JsString,
    name: &JsString,
    variant: &str,
    description: &JsString,
    version: &JsString,
    author: Option<&JsString>,
    tags: &[JsString],
) -> OpaqueThemeDocument {
    let tags = format!(
        "[{}]",
        tags.iter()
            .map(JsString::json)
            .collect::<Vec<_>>()
            .join(",")
    );
    let mut entries = vec![
        ("id", id.json()),
        ("name", name.json()),
        ("variant", JsString::from(variant).json()),
        ("description", description.json()),
        ("version", version.json()),
        ("tags", tags),
    ];
    if let Some(author) = author {
        entries.push(("author", author.json()));
    }
    OpaqueThemeDocument::from_validated_json(object_json(
        entries.iter().map(|(key, value)| (*key, value.as_str())),
    ))
}

fn color_map(
    raw: &RawValue,
    allowed: &[&str],
    record: bool,
    prefix: &str,
    extra: &mut Vec<(String, JsString, String)>,
) -> Result<Value, ImportError> {
    let source = fields(raw.get())?;
    let mut output = serde_json::Map::new();
    for (key, value) in source.entries() {
        let known = allowed.iter().any(|allowed| key == *allowed);
        if !record && !known {
            continue;
        }
        let text = string(value)?.scalar_text().ok_or(ImportError::Invalid)?;
        let parsed = definition::color(&Value::String(text))?;
        if allowed.is_empty() || known {
            if let Some(key) = key.scalar_text() {
                output.insert(key, parsed);
            } else {
                extra.push((
                    prefix.into(),
                    key.clone(),
                    parsed.as_str().expect("color").into(),
                ));
            }
        }
    }
    Ok(Value::Object(output))
}

fn config_json(raw: &RawValue) -> Result<String, ImportError> {
    let source = fields(raw.get())?;
    let mut output = Vec::new();
    for (group, keys) in [
        ("fonts", ["sans", "mono", "heading"]),
        ("transitions", ["fast", "normal", "slow"]),
    ] {
        if let Some(raw) = source.get(group) {
            let input = fields(raw.get())?;
            let mut entries = Vec::new();
            for key in keys {
                if let Some(value) = input.get(key) {
                    let text = string(value)?;
                    // Disallowed punctuation and resource names are ASCII. A
                    // non-ASCII unit cannot participate in either match.
                    if text
                        .units()
                        .iter()
                        .any(|unit| [59, 123, 125, 60, 62, 92].contains(unit))
                        || loads_resource(&text)
                    {
                        return Err(ImportError::Invalid);
                    }
                    entries.push((key, text.json()));
                }
            }
            output.push((
                group,
                object_json(entries.iter().map(|(key, value)| (*key, value.as_str()))),
            ));
        }
    }
    Ok(object_json(
        output.iter().map(|(key, value)| (*key, value.as_str())),
    ))
}

fn loads_resource(text: &JsString) -> bool {
    let lower = text.to_lowercase();
    let units = lower.units();
    if units
        .windows(7)
        .any(|part| part == [64, 105, 109, 112, 111, 114, 116])
    {
        return true;
    }
    for name in ["url", "image", "image-set", "cross-fade", "element"] {
        let name: Vec<_> = name.encode_utf16().collect();
        for at in 0..units.len() {
            let word = |unit: u16| matches!(unit, 48..=57 | 97..=122 | 65..=90 | 95);
            if at > 0 && word(units[at - 1]) {
                continue;
            }
            if units[at..].starts_with(&name) {
                let mut after = at + name.len();
                while units.get(after).is_some_and(|unit| {
                    char::from_u32(u32::from(*unit)).is_some_and(super::whitespace)
                }) {
                    after += 1;
                }
                if units.get(after) == Some(&40) {
                    return true;
                }
            }
        }
    }
    false
}

pub(crate) fn with_catalog_metadata(
    document: &OpaqueThemeDocument,
    name: &JsString,
    author: &JsString,
) -> Result<OpaqueThemeDocument, ImportError> {
    let root = fields(document.json())?;
    let metadata = fields(required(&root, "metadata")?.get())?;
    let mut entries: Vec<_> = metadata
        .entries()
        .filter(|entry| entry.0 != "name" && entry.0 != "author")
        .map(|(key, value)| (key.json(), value.get().to_owned()))
        .collect();
    entries.push((JsString::from("name").json(), name.json()));
    entries.push((JsString::from("author").json(), author.json()));
    let metadata = record_json(entries);
    let root = record_json(root.entries().map(|(key, value)| {
        (
            key.json(),
            if key == "metadata" {
                metadata.clone()
            } else {
                value.get().to_owned()
            },
        )
    }));
    Ok(OpaqueThemeDocument::from_validated_json(root))
}
