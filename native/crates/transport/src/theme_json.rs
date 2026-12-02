//! Theme-scoped, shallow JSON readers. Unknown values remain RawValue and are
//! syntax-checked iteratively by serde_json, including deep and overflow data.

use std::fmt;

use openchamber_native_core::theme_document::{JsString, OpaqueThemeDocument};
use serde::{
    Deserialize, Deserializer, Serialize, Serializer,
    de::{self, MapAccess, Visitor},
};
use serde_json::value::RawValue;

/// Serde adapter kept outside the standard-library-only core.
#[derive(Clone, Debug, PartialEq, Eq)]
struct WireString(JsString);

impl<'de> Deserialize<'de> for WireString {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct StringVisitor;
        impl Visitor<'_> for StringVisitor {
            type Value = WireString;
            fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                f.write_str("a theme string")
            }
            fn visit_bytes<E: de::Error>(self, bytes: &[u8]) -> Result<Self::Value, E> {
                let mut units = Vec::new();
                let mut at = 0;
                while at < bytes.len() {
                    let first = bytes[at];
                    let (count, mut code, minimum) = match first {
                        0..=0x7f => (1, u32::from(first), 0),
                        0xc2..=0xdf => (2, u32::from(first & 0x1f), 0x80),
                        0xe0..=0xef => (3, u32::from(first & 0x0f), 0x800),
                        0xf0..=0xf4 => (4, u32::from(first & 7), 0x10000),
                        _ => return Err(E::custom("invalid theme string encoding")),
                    };
                    for offset in 1..count {
                        let byte = bytes
                            .get(at + offset)
                            .copied()
                            .ok_or_else(|| E::custom("invalid theme string encoding"))?;
                        if byte & 0xc0 != 0x80 {
                            return Err(E::custom("invalid theme string encoding"));
                        }
                        code = (code << 6) | u32::from(byte & 0x3f);
                    }
                    if code < minimum || code > 0x10ffff {
                        return Err(E::custom("invalid theme string encoding"));
                    }
                    if code <= 0xffff {
                        units.push(code as u16);
                    } else {
                        code -= 0x10000;
                        units.push(0xd800 | (code >> 10) as u16);
                        units.push(0xdc00 | (code & 0x3ff) as u16);
                    }
                    at += count;
                }
                Ok(WireString(JsString::from_units(units)))
            }
        }
        deserializer.deserialize_bytes(StringVisitor)
    }
}

impl Serialize for WireString {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        let raw = RawValue::from_string(self.0.json()).map_err(serde::ser::Error::custom)?;
        raw.serialize(serializer)
    }
}

pub mod string {
    use super::*;
    pub fn serialize<S: Serializer>(value: &JsString, serializer: S) -> Result<S::Ok, S::Error> {
        WireString(value.clone()).serialize(serializer)
    }
    pub fn deserialize<'de, D: Deserializer<'de>>(deserializer: D) -> Result<JsString, D::Error> {
        WireString::deserialize(deserializer).map(|value| value.0)
    }
}

pub mod optional_string {
    use super::*;
    pub fn serialize<S: Serializer>(
        value: &Option<JsString>,
        serializer: S,
    ) -> Result<S::Ok, S::Error> {
        value
            .as_ref()
            .map(|value| WireString(value.clone()))
            .serialize(serializer)
    }
    pub fn deserialize<'de, D: Deserializer<'de>>(
        deserializer: D,
    ) -> Result<Option<JsString>, D::Error> {
        Option::<WireString>::deserialize(deserializer).map(|value| value.map(|value| value.0))
    }
}

/// Object entries with decoded UTF-16 keys and JavaScript's last-key-wins rule.
/// Only callers selecting schema fields descend into child values.
#[derive(Debug, Default)]
pub struct ThemeFields(Vec<(JsString, Box<RawValue>)>);

impl<'de> Deserialize<'de> for ThemeFields {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct FieldsVisitor;
        impl<'de> Visitor<'de> for FieldsVisitor {
            type Value = ThemeFields;
            fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                f.write_str("a theme object")
            }
            fn visit_map<M: MapAccess<'de>>(self, mut map: M) -> Result<Self::Value, M::Error> {
                let mut fields = ThemeFields::default();
                let mut positions = std::collections::HashMap::<JsString, usize>::new();
                while let Some(WireString(key)) = map.next_key()? {
                    let value = map.next_value::<Box<RawValue>>()?;
                    if let Some(&at) = positions.get(&key) {
                        fields.0[at].1 = value;
                    } else {
                        positions.insert(key.clone(), fields.0.len());
                        fields.0.push((key, value));
                    }
                }
                Ok(fields)
            }
        }
        deserializer.deserialize_map(FieldsVisitor)
    }
}

impl ThemeFields {
    pub fn parse(text: &str) -> Result<Self, serde_json::Error> {
        serde_json::from_str(text)
    }
    pub fn get(&self, key: &str) -> Option<&RawValue> {
        self.0
            .iter()
            .find(|(held, _)| held == key)
            .map(|(_, value)| value.as_ref())
    }
    pub fn entries(&self) -> impl Iterator<Item = (&JsString, &RawValue)> {
        self.0.iter().map(|(key, value)| (key, value.as_ref()))
    }
    pub fn required(&self, key: &str) -> Result<&RawValue, serde_json::Error> {
        self.get(key)
            .ok_or_else(|| <serde_json::Error as de::Error>::custom("missing theme field"))
    }
}

pub fn read_string(value: &RawValue) -> Result<JsString, serde_json::Error> {
    serde_json::from_str::<WireString>(value.get()).map(|value| value.0)
}

pub fn document(text: &str) -> Result<OpaqueThemeDocument, serde_json::Error> {
    let raw: Box<RawValue> = serde_json::from_str(text)?;
    Ok(OpaqueThemeDocument::from_validated_json(
        raw.get().to_owned(),
    ))
}

pub fn array(value: &RawValue) -> Result<Vec<Box<RawValue>>, serde_json::Error> {
    serde_json::from_str(value.get())
}

/// Assemble validated fields without ever reparsing them through Value.
pub fn object_json<'a>(fields: impl IntoIterator<Item = (&'a str, &'a str)>) -> String {
    let mut result = String::from("{");
    for (index, (key, value)) in fields.into_iter().enumerate() {
        if index != 0 {
            result.push(',');
        }
        result.push_str(&JsString::from(key).json());
        result.push(':');
        result.push_str(value);
    }
    result.push('}');
    result
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn raw_reader_retains_units_and_last_equivalent_key() {
        let fields = ThemeFields::parse(
            r#"{"name":1e400,"n\u0061me":"A\ud800B","\udc00":"\ud800\udc00","literal":"\\ud800"}"#,
        )
        .expect("JSON");
        assert_eq!(
            read_string(fields.required("name").expect("name"))
                .expect("string")
                .units(),
            &[65, 0xd800, 66]
        );
        let WireString(value): WireString =
            serde_json::from_str(r#""\ud800\ud800\udc00\udc00""#).expect("units");
        assert_eq!(value.units(), &[0xd800, 0xd800, 0xdc00, 0xdc00]);
        let encoded = serde_json::to_string(&WireString(value.clone())).expect("serialize");
        assert_eq!(
            serde_json::from_str::<WireString>(&encoded)
                .expect("roundtrip")
                .0,
            value
        );
        assert_eq!(
            read_string(fields.required("literal").expect("literal")).expect("string"),
            "\\ud800"
        );
    }

    #[test]
    fn ignored_values_accept_overflow_and_depth_but_reject_bad_grammar() {
        let deep = format!(
            "{{\"ignored\":{}1e400{}}}",
            "[".repeat(512),
            "]".repeat(512)
        );
        assert!(ThemeFields::parse(&deep).is_ok());
        for bad in [
            r#"{"x":01}"#,
            r#"{"x":1e}"#,
            r#"{"x":"\ud80x"}"#,
            r#"{"x":[1,]}"#,
            r#"{"ignored":[,]}"#,
            r#"{"x":true}false"#,
        ] {
            assert!(ThemeFields::parse(bad).is_err(), "{bad}");
        }
        assert!(serde_json::from_str::<WireString>("[]").is_err());
        assert!(serde_json::from_str::<WireString>("1e400").is_err());
    }
}
