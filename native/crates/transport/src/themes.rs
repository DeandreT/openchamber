//! The host's theme library and Open VSX catalog. Definitions are resolved by
//! the desktop's theme parser before they can paint or become a selected theme.

use crate::theme_json::{self, ThemeFields, object_json, read_string};
use openchamber_native_core::theme_document::{JsString, OpaqueThemeDocument};
use reqwest::{Method, Url};
use serde::{Deserialize, Serialize};
#[cfg(test)]
use serde_json::{Value, json};

use crate::client::ServerClient;
use crate::error::TransportError;

pub const MAX_THEME_BYTES: usize = 512 * 1024;
const MAX_RESPONSE_BYTES: usize = 64 * 1024 * 1024;

#[derive(Debug, thiserror::Error)]
pub enum ThemeError {
    #[error("the theme already exists with different content")]
    Conflict,
    #[error("the theme exceeds the size limit")]
    Size,
    #[error(transparent)]
    Transport(#[from] TransportError),
}

impl ThemeError {
    pub fn code(&self) -> &'static str {
        match self {
            Self::Conflict => "conflict",
            Self::Size => "size",
            Self::Transport(_) => "save",
        }
    }
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct ThemeExtension {
    #[serde(with = "theme_json::string")]
    pub namespace: JsString,
    #[serde(with = "theme_json::string")]
    pub name: JsString,
    #[serde(with = "theme_json::string")]
    pub version: JsString,
    #[serde(with = "theme_json::string")]
    pub label: JsString,
    #[serde(default, with = "theme_json::optional_string")]
    pub icon: Option<JsString>,
}

#[derive(Clone, Debug, Deserialize)]
pub struct ThemeSource {
    #[serde(with = "theme_json::string")]
    pub path: JsString,
    #[serde(with = "theme_json::string")]
    pub name: JsString,
    #[serde(with = "theme_json::string")]
    pub text: JsString,
    pub error: bool,
}

/// Per-instance selections share the canonical settings document.
#[derive(Clone, Debug, Default, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ThemePreferences {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub use_system_theme: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub theme_variant: Option<String>,
    #[serde(
        default,
        with = "theme_json::optional_string",
        skip_serializing_if = "Option::is_none"
    )]
    pub theme_id: Option<JsString>,
    #[serde(
        default,
        with = "theme_json::optional_string",
        skip_serializing_if = "Option::is_none"
    )]
    pub light_theme_id: Option<JsString>,
    #[serde(
        default,
        with = "theme_json::optional_string",
        skip_serializing_if = "Option::is_none"
    )]
    pub dark_theme_id: Option<JsString>,
}

fn malformed() -> TransportError {
    TransportError::Malformed("theme response".into())
}

impl ServerClient {
    pub async fn theme_preferences(&self) -> Result<ThemePreferences, ThemeError> {
        let text = self
            .theme_request(Method::GET, self.settings_url(), None)
            .await?;
        decode_preferences(&text)
    }

    pub async fn save_theme_preferences(
        &self,
        preferences: &ThemePreferences,
    ) -> Result<ThemePreferences, ThemeError> {
        let text = self
            .theme_request(
                Method::PUT,
                self.settings_url(),
                Some(serde_json::to_string(preferences).map_err(|_| malformed())?),
            )
            .await?;
        let saved = decode_preferences(&text)?;
        if saved != *preferences {
            return Err(malformed().into());
        }
        Ok(saved)
    }

    async fn theme_request(
        &self,
        method: Method,
        url: Url,
        body: Option<String>,
    ) -> Result<String, ThemeError> {
        let mut request = self
            .authorized(method, url)
            .header("Accept", "application/json");
        if let Some(body) = body {
            request = request
                .header("Content-Type", "application/json")
                .body(body.into_bytes());
        }
        let mut response = request.send().await.map_err(TransportError::from_request)?;
        let status = response.status();
        if !status.is_success() {
            return Err(match status.as_u16() {
                409 => ThemeError::Conflict,
                413 => ThemeError::Size,
                401 => TransportError::AuthenticationRequired.into(),
                300..=399 => TransportError::Redirected.into(),
                status => TransportError::Http { status }.into(),
            });
        }
        if response
            .content_length()
            .is_some_and(|length| length > MAX_RESPONSE_BYTES as u64)
        {
            return Err(malformed().into());
        }
        let mut bytes = Vec::new();
        while let Some(chunk) = response
            .chunk()
            .await
            .map_err(TransportError::from_request)?
        {
            if bytes.len() + chunk.len() > MAX_RESPONSE_BYTES {
                return Err(malformed().into());
            }
            bytes.extend_from_slice(&chunk);
        }
        String::from_utf8(bytes).map_err(|_| malformed().into())
    }

    pub async fn custom_themes(&self) -> Result<Vec<OpaqueThemeDocument>, ThemeError> {
        let text = self
            .theme_request(Method::GET, self.endpoint().url("api/config/themes"), None)
            .await?;
        let response = ThemeFields::parse(&text).map_err(|_| malformed())?;
        let entries = theme_json::array(response.required("themes").map_err(|_| malformed())?)
            .map_err(|_| malformed())?;
        Ok(entries
            .into_iter()
            .map(|raw| OpaqueThemeDocument::from_validated_json(raw.get().to_owned()))
            .collect())
    }

    pub async fn import_theme(
        &self,
        definition: &OpaqueThemeDocument,
    ) -> Result<OpaqueThemeDocument, ThemeError> {
        // The core document is opaque; verify its syntax before embedding it.
        theme_json::document(definition.json()).map_err(|_| malformed())?;
        let text = self
            .theme_request(
                Method::POST,
                self.endpoint().url("api/config/themes"),
                Some(object_json([("theme", definition.json())])),
            )
            .await?;
        let response = ThemeFields::parse(&text).map_err(|_| malformed())?;
        Ok(OpaqueThemeDocument::from_validated_json(
            response
                .required("theme")
                .map_err(|_| malformed())?
                .get()
                .to_owned(),
        ))
    }

    pub async fn delete_theme(&self, id: &JsString) -> Result<(), ThemeError> {
        // The canonical encodeURIComponent throws for lone surrogates. Preserve
        // that refusal before sending any request, without a replacement URI.
        let id = id.scalar_text().ok_or_else(malformed)?;
        let mut url = self.endpoint().url("api/config/themes");
        url.path_segments_mut().expect("HTTP URL").push(&id);
        let text = self.theme_request(Method::DELETE, url, None).await?;
        let response = ThemeFields::parse(&text).map_err(|_| malformed())?;
        let success: bool =
            serde_json::from_str(response.required("success").map_err(|_| malformed())?.get())
                .map_err(|_| malformed())?;
        if !success {
            return Err(malformed().into());
        }
        Ok(())
    }

    pub async fn search_theme_catalog(
        &self,
        query: &str,
    ) -> Result<Vec<ThemeExtension>, ThemeError> {
        let text = self
            .theme_request(
                Method::POST,
                self.endpoint().url("api/config/themes/catalog/search"),
                Some(object_json([(
                    "query",
                    JsString::from(query).json().as_str(),
                )])),
            )
            .await?;
        let response = ThemeFields::parse(&text).map_err(|_| malformed())?;
        let items = theme_json::array(response.required("items").map_err(|_| malformed())?)
            .map_err(|_| malformed())?;
        let items = items
            .iter()
            .map(|item| decode_extension(item.get()))
            .collect::<Result<Vec<_>, _>>()?;
        if items.len() > 24
            || items.iter().any(|item| {
                item.icon.as_ref().is_some_and(|icon| {
                    Url::parse(&icon.display_text()).map_or(true, |url| {
                        url.scheme() != "https"
                            || !matches!(
                                url.host_str(),
                                Some("open-vsx.org" | "openvsx.eclipsecontent.org")
                            )
                    })
                })
            })
        {
            return Err(malformed().into());
        }
        Ok(items)
    }

    pub async fn theme_package(
        &self,
        extension: &ThemeExtension,
    ) -> Result<Vec<ThemeSource>, ThemeError> {
        let text = self
            .theme_request(
                Method::POST,
                self.endpoint().url("api/config/themes/catalog/package"),
                Some(serde_json::to_string(extension).map_err(|_| malformed())?),
            )
            .await?;
        let response = ThemeFields::parse(&text).map_err(|_| malformed())?;
        let items = theme_json::array(response.required("items").map_err(|_| malformed())?)
            .map_err(|_| malformed())?;
        if items.len() > 40 {
            return Err(malformed().into());
        }
        items
            .iter()
            .map(|item| {
                let fields = ThemeFields::parse(item.get()).map_err(|_| malformed())?;
                Ok(ThemeSource {
                    path: field_string(&fields, "path")?,
                    name: field_string(&fields, "name")?,
                    text: field_string(&fields, "text")?,
                    error: serde_json::from_str(
                        fields.required("error").map_err(|_| malformed())?.get(),
                    )
                    .map_err(|_| malformed())?,
                })
            })
            .collect()
    }
}

fn field_string(fields: &ThemeFields, key: &str) -> Result<JsString, ThemeError> {
    read_string(fields.required(key).map_err(|_| malformed())?).map_err(|_| malformed().into())
}

fn decode_extension(text: &str) -> Result<ThemeExtension, ThemeError> {
    let fields = ThemeFields::parse(text).map_err(|_| malformed())?;
    let icon = fields.required("icon").map_err(|_| malformed())?;
    Ok(ThemeExtension {
        namespace: field_string(&fields, "namespace")?,
        name: field_string(&fields, "name")?,
        version: field_string(&fields, "version")?,
        label: field_string(&fields, "label")?,
        icon: if icon.get() == "null" {
            None
        } else {
            Some(read_string(icon).map_err(|_| malformed())?)
        },
    })
}

fn decode_preferences(text: &str) -> Result<ThemePreferences, ThemeError> {
    let fields = ThemeFields::parse(text).map_err(|_| malformed())?;
    let optional = |key| {
        fields
            .get(key)
            .filter(|value| value.get() != "null")
            .map(read_string)
            .transpose()
            .map_err(|_| malformed())
    };
    Ok(ThemePreferences {
        use_system_theme: fields
            .get("useSystemTheme")
            .filter(|value| value.get() != "null")
            .map(|value| serde_json::from_str(value.get()))
            .transpose()
            .map_err(|_| malformed())?,
        theme_variant: optional("themeVariant")?
            .map(|value| value.scalar_text().ok_or_else(malformed))
            .transpose()?,
        theme_id: optional("themeId")?,
        light_theme_id: optional("lightThemeId")?,
        dark_theme_id: optional("darkThemeId")?,
    })
}

#[cfg(test)]
#[path = "theme_raw_tests.rs"]
mod raw_tests;

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn preference_writes_use_the_canonical_settings_contract() {
        let (client, log) = crate::test_server::serve(Box::new(|request| {
            let mut saved = serde_json::Map::new();
            for key in [
                "themeId",
                "themeVariant",
                "useSystemTheme",
                "lightThemeId",
                "darkThemeId",
            ] {
                if let Some(value) = request.body.get(key) {
                    saved.insert(key.into(), value.clone());
                }
            }
            (200, Value::Object(saved))
        }))
        .await;
        let preferences = ThemePreferences {
            use_system_theme: Some(false),
            theme_variant: Some("dark".into()),
            theme_id: Some("custom-dark".into()),
            light_theme_id: Some("custom-light".into()),
            dark_theme_id: Some("custom-dark".into()),
        };
        assert_eq!(
            client
                .save_theme_preferences(&preferences)
                .await
                .expect("save preferences"),
            preferences
        );
        let log = log.lock().expect("request log");
        assert_eq!(log[0].method, "PUT");
        // The shared recorder retains Url::path(), without the query.
        assert_eq!(log[0].path, "/api/config/settings");
        assert_eq!(client.settings_url().query(), Some("surface=desktop"));
        assert_eq!(
            log[0].body,
            json!({"useSystemTheme":false,"themeVariant":"dark","themeId":"custom-dark","lightThemeId":"custom-light","darkThemeId":"custom-dark"})
        );
    }

    #[tokio::test]
    async fn silently_dropped_preference_updates_are_failed_saves() {
        let (client, _) = crate::test_server::serve(Box::new(|_| (200, json!({})))).await;
        assert!(
            client
                .save_theme_preferences(&ThemePreferences {
                    use_system_theme: Some(true),
                    ..ThemePreferences::default()
                })
                .await
                .is_err()
        );
    }

    #[tokio::test]
    async fn themes_keep_methods_bodies_and_encoded_identity() {
        let (client, log) =
            crate::test_server::serve(Box::new(|request| match request.method.as_str() {
                "GET" => (200, json!({"themes":[{"metadata":{"id":"custom"}}]})),
                "POST" if request.path.ends_with("search") => (200, json!({"items":[]})),
                "POST" => (201, json!({"theme":request.body["theme"]})),
                "DELETE" => (200, json!({"success":true})),
                _ => panic!("unexpected request"),
            }))
            .await;
        assert_eq!(
            client.custom_themes().await.expect("custom themes").len(),
            1
        );
        let value = json!({"metadata":{"name":"A"},"colors":{}});
        let definition = theme_json::document(&value.to_string()).expect("definition");
        assert_eq!(
            client
                .import_theme(&definition)
                .await
                .expect("import theme"),
            definition
        );
        client
            .delete_theme(&"a/b ?#".into())
            .await
            .expect("delete theme");
        assert!(
            client
                .search_theme_catalog("nord")
                .await
                .expect("catalog search")
                .is_empty()
        );
        let log = log.lock().expect("request log");
        assert_eq!(log[1].body, json!({"theme":value}));
        assert_eq!(log[2].path, "/api/config/themes/a%2Fb%20%3F%23");
        assert_eq!(log[3].body, json!({"query":"nord"}));
    }

    #[tokio::test]
    async fn malformed_and_refused_results_are_never_empty_success() {
        let (client, _) =
            crate::test_server::serve(Box::new(|request| match request.method.as_str() {
                "GET" => (200, json!({"themes":null})),
                "DELETE" => (200, json!({"success":false})),
                _ => (409, json!({"error":"conflict"})),
            }))
            .await;
        assert!(client.custom_themes().await.is_err());
        assert!(client.delete_theme(&"custom".into()).await.is_err());
        assert!(matches!(
            client
                .import_theme(&theme_json::document("{}").expect("document"))
                .await,
            Err(ThemeError::Conflict)
        ));
    }
}
