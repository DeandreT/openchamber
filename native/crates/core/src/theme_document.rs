//! Lossless theme text and host-owned JSON. JSON validation belongs to transport.

use std::fmt::{self, Write};

/// A JavaScript string, including unpaired UTF-16 units. Never use display text
/// for identity, persistence, equality or hashing.
#[derive(Clone, Default, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct JsString(Vec<u16>);

impl JsString {
    pub fn from_units(units: Vec<u16>) -> Self {
        Self(units)
    }

    pub fn units(&self) -> &[u16] {
        &self.0
    }

    pub fn len(&self) -> usize {
        self.0.len()
    }

    pub fn is_empty(&self) -> bool {
        self.0.is_empty()
    }

    pub fn trim(&self) -> Self {
        let start = self
            .0
            .iter()
            .position(|unit| !whitespace(*unit))
            .unwrap_or(self.len());
        let end = self
            .0
            .iter()
            .rposition(|unit| !whitespace(*unit))
            .map_or(start, |at| at + 1);
        Self(self.0[start..end].to_vec())
    }

    pub fn slice(&self, start: usize, end: usize) -> Self {
        let end = end.min(self.len());
        Self(self.0[start.min(end)..end].to_vec())
    }

    /// Use only when a protocol operation requires Unicode scalar values, such
    /// as encodeURIComponent. Failure must not choose a replacement identity.
    pub fn scalar_text(&self) -> Option<String> {
        String::from_utf16(&self.0).ok()
    }

    pub fn display_text(&self) -> String {
        String::from_utf16_lossy(&self.0)
    }

    /// TextEncoder's byte count, including 3 bytes for each lone unit.
    pub fn utf8_len(&self) -> usize {
        char::decode_utf16(self.0.iter().copied())
            .map(|c| c.map_or(3, char::len_utf8))
            .sum()
    }

    pub fn to_lowercase(&self) -> Self {
        let mut result = Vec::new();
        let mut scalar = String::new();
        for decoded in char::decode_utf16(self.0.iter().copied()) {
            match decoded {
                Ok(c) => scalar.push(c),
                Err(error) => {
                    result.extend(scalar.to_lowercase().encode_utf16());
                    scalar.clear();
                    result.push(error.unpaired_surrogate());
                }
            }
        }
        result.extend(scalar.to_lowercase().encode_utf16());
        Self(result)
    }

    pub fn strip_suffix(&self, suffix: &str) -> Self {
        let suffix: Vec<_> = suffix.encode_utf16().collect();
        if self.0.ends_with(&suffix) {
            self.slice(0, self.len() - suffix.len())
        } else {
            self.clone()
        }
    }

    /// An injective, separate key for toolkit elements that require UTF-8.
    /// Ordinary scalar IDs retain their existing keys; malformed UTF-16 IDs
    /// have a prefix scalar IDs cannot produce through this encoding.
    pub fn element_key(&self) -> String {
        match self.scalar_text() {
            Some(text) if !text.starts_with("~utf16:") => text,
            _ => {
                let mut result = String::from("~utf16:");
                for unit in &self.0 {
                    let _ = write!(result, "{unit:04x}");
                }
                result
            }
        }
    }

    /// A complete JSON string token. Valid pairs stay Unicode; lone units are
    /// escaped without passing through a scalar-only serializer.
    pub fn json(&self) -> String {
        let mut result = String::from("\"");
        for decoded in char::decode_utf16(self.0.iter().copied()) {
            match decoded {
                Err(error) => {
                    let _ = write!(result, "\\u{:04x}", error.unpaired_surrogate());
                }
                Ok('"') => result.push_str("\\\""),
                Ok('\\') => result.push_str("\\\\"),
                Ok('\n') => result.push_str("\\n"),
                Ok('\r') => result.push_str("\\r"),
                Ok('\t') => result.push_str("\\t"),
                Ok('\u{0008}') => result.push_str("\\b"),
                Ok('\u{000c}') => result.push_str("\\f"),
                Ok(c) if c <= '\u{001f}' => {
                    let _ = write!(result, "\\u{:04x}", u32::from(c));
                }
                Ok(c) => result.push(c),
            }
        }
        result.push('"');
        result
    }
}

fn whitespace(unit: u16) -> bool {
    matches!(unit, 0x0009..=0x000d | 0x0020 | 0x00a0 | 0x1680 | 0x2000..=0x200a | 0x2028 | 0x2029 | 0x202f | 0x205f | 0x3000 | 0xfeff)
}

impl From<&str> for JsString {
    fn from(value: &str) -> Self {
        Self(value.encode_utf16().collect())
    }
}
impl From<String> for JsString {
    fn from(value: String) -> Self {
        Self::from(value.as_str())
    }
}
impl From<&String> for JsString {
    fn from(value: &String) -> Self {
        Self::from(value.as_str())
    }
}
impl From<&JsString> for JsString {
    fn from(value: &JsString) -> Self {
        value.clone()
    }
}
impl PartialEq<str> for JsString {
    fn eq(&self, other: &str) -> bool {
        self.0.iter().copied().eq(other.encode_utf16())
    }
}
impl PartialEq<&str> for JsString {
    fn eq(&self, other: &&str) -> bool {
        self == *other
    }
}
impl PartialEq<&JsString> for JsString {
    fn eq(&self, other: &&JsString) -> bool {
        self == *other
    }
}
impl PartialEq<JsString> for &JsString {
    fn eq(&self, other: &JsString) -> bool {
        *self == other
    }
}
impl PartialEq<String> for JsString {
    fn eq(&self, other: &String) -> bool {
        self == other.as_str()
    }
}
impl fmt::Debug for JsString {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.json())
    }
}

/// Original, syntax-checked JSON, independent of a canonical validated theme.
/// The adapter constructing this value owns syntax validation. Keeping it
/// opaque avoids parsing host-owned extra fields into scalar-only JSON trees.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct OpaqueThemeDocument(String);

impl OpaqueThemeDocument {
    pub fn from_validated_json(json: String) -> Self {
        Self(json)
    }
    pub fn json(&self) -> &str {
        &self.0
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn identity_trim_slice_and_keys_use_code_units() {
        let value = JsString::from_units(vec![0xfeff, 65, 0xd800, 66, 0x2029]);
        assert_eq!(value.trim().units(), &[65, 0xd800, 66]);
        assert_eq!(value.trim().json(), r#""A\ud800B""#);
        assert_ne!(value.trim(), JsString::from("A�B"));
        let distinct: std::collections::HashSet<_> =
            [value.trim(), JsString::from("A�B")].into_iter().collect();
        assert_eq!(
            distinct.len(),
            2,
            "hash identity retains the original units"
        );
        assert_eq!(JsString::from("a😀").slice(0, 2).units(), &[97, 0xd83d]);
        assert_eq!(JsString::from("\u{0085}").trim().len(), 1);
        assert_ne!(
            value.element_key(),
            JsString::from(value.element_key()).element_key()
        );
        assert_eq!(JsString::from("ordinary").element_key(), "ordinary");
    }
}
