//! Font-style edition identity from `vscode/catalog.ts`.

use openchamber_native_core::theme_document::JsString;

pub(crate) fn catalog_base_name(name: impl Into<JsString>) -> JsString {
    let name = name.into();
    let units = name.units();
    let lowercase: Vec<_> = units
        .iter()
        .map(|unit| {
            if matches!(unit, 65..=90) {
                unit + 32
            } else {
                *unit
            }
        })
        .collect();
    let word = |c: u16| matches!(c, 48..=57 | 65..=90 | 97..=122 | 95);
    let space = |c: u16| char::from_u32(u32::from(c)).is_some_and(super::whitespace);
    let mut output = Vec::new();
    let mut at = 0;
    while at < name.len() {
        let boundary = at == 0 || !word(units[at - 1]);
        let mut end = None;
        if boundary {
            for prefix in ["without", "non", "no", ""] {
                let prefix_units: Vec<_> = prefix.encode_utf16().collect();
                if !lowercase[at..].starts_with(&prefix_units) {
                    continue;
                }
                let mut start = at + prefix.len();
                if !prefix.is_empty() {
                    for c in &units[start..] {
                        if *c == 45 || space(*c) {
                            start += 1;
                        } else {
                            break;
                        }
                    }
                }
                for style in ["italics", "italic", "bold"] {
                    let after = start + style.len();
                    let style_units: Vec<_> = style.encode_utf16().collect();
                    if lowercase[start..].starts_with(&style_units)
                        && !units.get(after).is_some_and(|unit| word(*unit))
                    {
                        end = Some(after);
                        break;
                    }
                }
                if end.is_some() {
                    break;
                }
            }
        }
        if let Some(end) = end {
            at = end;
        } else {
            output.push(units[at]);
            at += 1;
        }
    }
    let mut cleaned = Vec::new();
    let mut at = 0;
    while at < output.len() {
        if output[at] == 40 {
            let mut candidate = at + 1;
            while output.get(candidate).is_some_and(|unit| space(*unit)) {
                candidate += 1;
            }
            if output.get(candidate) == Some(&41) {
                at = candidate + 1;
                continue;
            }
        }
        if space(output[at]) {
            if cleaned.last().is_some_and(|unit| *unit != 32) {
                cleaned.push(32);
            }
        } else {
            cleaned.push(output[at]);
        }
        at += 1;
    }
    JsString::from_units(cleaned).trim().to_lowercase()
}

#[cfg(test)]
mod tests {
    use super::catalog_base_name;

    #[test]
    fn canonical_font_edition_names_keep_the_same_identity() {
        for value in [
            "Night Owl",
            "Night Owl (No Italics)",
            "Night Owl Bold",
            "Night Owl non-italic",
            "Night  Owl WITHOUT-bold",
        ] {
            assert_eq!(catalog_base_name(value), "night owl");
        }
        assert_eq!(catalog_base_name("Boldly Lit"), "boldly lit");
        assert_eq!(catalog_base_name("Eva Dark Vivid"), "eva dark vivid");
        assert_eq!(catalog_base_name("Eva Dark Italics ( )"), "eva dark");
    }
}
