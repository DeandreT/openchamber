//! Settings → Web search: which provider OpenCode's `websearch` tool uses and
//! how each provider is connected, as `lib/opencode/websearch.ts` and
//! `useWebSearchStore.ts` read and write them. OpenCode owns all of it: the
//! providers (`/api/websearch/provider`), the `websearch` config key, the
//! integrations behind the keys (`/api/integration`), and the credentials.
//! OpenChamber writes the config key (`/api/config/websearch`) and refuses a
//! new connection in enterprise mode.

use std::collections::BTreeMap;
use std::fmt;

use reqwest::Method;
use serde::Deserialize;
use serde_json::{Map, Value, json};

use crate::client::{ServerClient, encode_directory};
use crate::error::TransportError;
use crate::files::read_answer;
use crate::wire;

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct WebSearchProvider {
    pub id: String,
    pub name: String,
}

/// What the `websearch` config key says.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum WebSearchSelection {
    /// No entry: OpenCode uses the answer given in chat, or asks.
    Default,
    Off,
    /// Any provider, moving on when one is rate limited.
    Random,
    Provider(String),
}

impl WebSearchSelection {
    fn from_config(value: Option<&Value>) -> Self {
        match value {
            None | Some(Value::Null) => Self::Default,
            Some(Value::Bool(false)) => Self::Off,
            Some(value) => match value.get("provider").and_then(Value::as_str) {
                Some("random") => Self::Random,
                Some(id) => Self::Provider(id.to_owned()),
                None => Self::Default,
            },
        }
    }

    /// The body `PUT /api/config/websearch` takes; `null` removes the entry.
    fn to_config(&self) -> Value {
        match self {
            Self::Default => Value::Null,
            Self::Off => Value::Bool(false),
            Self::Random => json!("random"),
            Self::Provider(id) => json!(id),
        }
    }
}

/// How a provider's key is supplied.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum KeyStatus {
    /// The integration takes no key the page can enter.
    Unsupported,
    None,
    /// Stored credentials; `ids` are what removal needs.
    Stored {
        ids: Vec<String>,
    },
    /// An environment variable the server can see.
    Env {
        name: String,
    },
}

/// One text field a provider asks for when it connects.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ConnectField {
    pub key: String,
    pub label: String,
    pub description: Option<String>,
    pub placeholder: Option<String>,
    pub required: bool,
    pub url: bool,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum ConnectMethod {
    /// An API key, plus any fields the key method's form asks for.
    Key { fields: Vec<ConnectField> },
    /// Only form fields, saved as a reference (a server the user runs).
    Form {
        method_id: String,
        fields: Vec<ConnectField>,
    },
}

impl ConnectMethod {
    pub fn fields(&self) -> &[ConnectField] {
        match self {
            Self::Key { fields } | Self::Form { fields, .. } => fields,
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ProviderAccess {
    pub key: KeyStatus,
    /// Environment variables OpenCode reads a key from.
    pub env_names: Vec<String>,
    /// `None` exactly when `key` is `Unsupported`.
    pub connect: Option<ConnectMethod>,
}

/// The accounts behind the providers, and the marked plugin providers that
/// OpenCode lists only once connected.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct WebSearchAccounts {
    pub access: BTreeMap<String, ProviderAccess>,
    pub connectable: Vec<WebSearchProvider>,
}

/// One read of the page, scoped to a directory.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct WebSearchSnapshot {
    pub providers: Vec<WebSearchProvider>,
    pub selection: WebSearchSelection,
    /// `None` when the integration list could not be read: key status is
    /// unknown, not "no key".
    pub accounts: Option<WebSearchAccounts>,
    /// The project config whose `websearch` overrides what Settings writes;
    /// `None` also when the check failed.
    pub project_override: Option<String>,
}

/// What a connection submits. The key is a secret: `Debug` never shows it.
#[derive(Clone, Default, PartialEq, Eq)]
pub struct Connection {
    pub key: String,
    pub answer: BTreeMap<String, String>,
}

impl fmt::Debug for Connection {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("Connection")
            .field("key", &"<redacted>")
            .field("answer", &self.answer.keys().collect::<Vec<_>>())
            .finish()
    }
}

fn text(value: &Value, key: &str) -> Option<String> {
    value.get(key).and_then(Value::as_str).map(str::to_owned)
}

/// Plain text fields only (`toConnectFields`); any other field leaves the
/// form to OpenCode's own `/connect`.
fn connect_fields(form: Option<&Value>) -> Option<Vec<ConnectField>> {
    let mut fields = Vec::new();
    for field in form.and_then(Value::as_array).into_iter().flatten() {
        let listed = |key| {
            field
                .get(key)
                .and_then(Value::as_array)
                .is_some_and(|list| !list.is_empty())
        };
        if field.get("type").and_then(Value::as_str) != Some("string")
            || listed("options")
            || listed("when")
        {
            return None;
        }
        if field.get("hidden").and_then(Value::as_bool) == Some(true) {
            continue;
        }
        let key = text(field, "key")?;
        fields.push(ConnectField {
            label: text(field, "title").unwrap_or_else(|| key.clone()),
            key,
            description: text(field, "description"),
            placeholder: text(field, "placeholder"),
            required: field.get("required").and_then(Value::as_bool) == Some(true),
            url: field.get("format").and_then(Value::as_str) == Some("uri"),
        });
    }
    Some(fields)
}

fn connect_method(methods: &[Value]) -> Option<ConnectMethod> {
    let kind = |method: &Value| {
        method
            .get("type")
            .and_then(Value::as_str)
            .map(str::to_owned)
    };
    for method in methods
        .iter()
        .filter(|method| kind(method).as_deref() == Some("key"))
    {
        if let Some(fields) = connect_fields(method.get("form")) {
            return Some(ConnectMethod::Key { fields });
        }
    }
    for method in methods
        .iter()
        .filter(|method| kind(method).as_deref() == Some("external"))
    {
        let (Some(form), Some(method_id)) = (method.get("form"), text(method, "id")) else {
            continue;
        };
        if let Some(fields) = connect_fields(Some(form)).filter(|fields| !fields.is_empty()) {
            return Some(ConnectMethod::Form { method_id, fields });
        }
    }
    None
}

fn access(integration: Option<&Value>) -> ProviderAccess {
    let list = |key| {
        integration
            .and_then(|integration| integration.get(key))
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default()
    };
    let methods = list("methods");
    let env_names = methods
        .iter()
        .filter(|method| method.get("type").and_then(Value::as_str) == Some("env"))
        .flat_map(|method| {
            method
                .get("names")
                .and_then(Value::as_array)
                .into_iter()
                .flatten()
                .filter_map(Value::as_str)
                .map(str::to_owned)
        })
        .collect();
    let Some(connect) = connect_method(&methods) else {
        return ProviderAccess {
            key: KeyStatus::Unsupported,
            env_names,
            connect: None,
        };
    };
    let connections = list("connections");
    let of_type = |kind: &'static str| {
        connections
            .iter()
            .filter(move |connection| connection.get("type").and_then(Value::as_str) == Some(kind))
    };
    let stored: Vec<String> = of_type("credential")
        .filter_map(|connection| text(connection, "id"))
        .collect();
    let key = if !stored.is_empty() {
        KeyStatus::Stored { ids: stored }
    } else if let Some(name) = of_type("env").find_map(|connection| text(connection, "name")) {
        KeyStatus::Env { name }
    } else {
        KeyStatus::None
    };
    ProviderAccess {
        key,
        env_names,
        connect: Some(connect),
    }
}

/// `projectWebSearchAccounts`.
fn project_accounts(integrations: &[Value], provider_ids: &[String]) -> WebSearchAccounts {
    let mut connectable: Vec<WebSearchProvider> = integrations
        .iter()
        .filter(|integration| {
            integration.pointer("/metadata/websearch") == Some(&Value::Bool(true))
        })
        .filter_map(|integration| {
            let id = text(integration, "id")?;
            (!provider_ids.contains(&id)).then(|| WebSearchProvider {
                name: text(integration, "name")
                    .filter(|name| !name.is_empty())
                    .unwrap_or_else(|| id.clone()),
                id,
            })
        })
        .collect();
    connectable.sort_by_key(|provider| provider.name.to_lowercase());
    let access = provider_ids
        .iter()
        .chain(connectable.iter().map(|provider| &provider.id))
        .map(|id| {
            let integration = integrations
                .iter()
                .find(|integration| text(integration, "id").as_deref() == Some(id));
            (id.clone(), access(integration))
        })
        .collect();
    WebSearchAccounts {
        access,
        connectable,
    }
}

#[derive(Deserialize)]
struct ProviderWire {
    id: String,
    name: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SourceWire {
    project_path: Option<String>,
}

/// Why a write did not land; the server's explanation when it gave one.
#[derive(Debug, thiserror::Error)]
pub enum WebSearchError {
    #[error("the server refused the request (HTTP {status})")]
    Refused {
        status: u16,
        message: Option<String>,
    },
    #[error(transparent)]
    Transport(#[from] TransportError),
}

impl ServerClient {
    fn scoped(
        &self,
        method: Method,
        route: &str,
        directory: Option<&str>,
    ) -> crate::request::RequestBuilder {
        let request = self.authorized(method, self.opencode_url(route));
        match directory {
            Some(directory) => request.header("x-opencode-directory", encode_directory(directory)),
            None => request,
        }
    }

    async fn web_search_write(
        &self,
        request: crate::request::RequestBuilder,
    ) -> Result<(), WebSearchError> {
        let response = request.send().await.map_err(TransportError::from_request)?;
        match read_answer(response).await? {
            Ok(_) => Ok(()),
            Err(refusal) => Err(WebSearchError::Refused {
                status: refusal.status.as_u16(),
                message: refusal.message,
            }),
        }
    }

    /// Reads the page. Providers and the config fail the read; the accounts
    /// and the project check degrade on their own, as the reference does.
    pub async fn web_search(
        &self,
        directory: Option<&str>,
    ) -> Result<WebSearchSnapshot, TransportError> {
        let override_url = {
            let mut url = self.endpoint().url("api/config/websearch");
            if let Some(directory) = directory {
                url.query_pairs_mut().append_pair("directory", directory);
            }
            url
        };
        let (providers, config, project) = tokio::join!(
            self.get_json::<wire::Located<Vec<ProviderWire>>>(
                self.opencode_url("websearch/provider"),
                directory
            ),
            self.opencode_config(directory),
            self.get_json::<SourceWire>(override_url, None),
        );
        let providers: Vec<WebSearchProvider> = providers?
            .data
            .into_iter()
            .map(|provider| WebSearchProvider {
                id: provider.id,
                name: provider.name,
            })
            .collect();
        let config = config?;
        let ids: Vec<String> = providers
            .iter()
            .map(|provider| provider.id.clone())
            .collect();
        let accounts = self
            .get_json::<wire::Located<Vec<Value>>>(self.opencode_url("integration"), directory)
            .await
            .ok()
            .map(|integrations| project_accounts(&integrations.data, &ids));
        Ok(WebSearchSnapshot {
            providers,
            selection: WebSearchSelection::from_config(config.get("websearch")),
            accounts,
            project_override: project
                .ok()
                .and_then(|source| source.project_path)
                .filter(|path| !path.is_empty()),
        })
    }

    /// Writes the `websearch` choice into the global OpenCode config.
    pub async fn save_web_search_selection(
        &self,
        selection: &WebSearchSelection,
    ) -> Result<(), WebSearchError> {
        self.web_search_write(
            self.authorized(Method::PUT, self.endpoint().url("api/config/websearch"))
                .json(&json!({ "selection": selection.to_config() })),
        )
        .await
    }

    /// Connects a provider with its own method, scoped like the reads.
    pub async fn connect_web_search(
        &self,
        directory: Option<&str>,
        provider_id: &str,
        method: &ConnectMethod,
        connection: &Connection,
    ) -> Result<(), WebSearchError> {
        let id = encode_directory(provider_id);
        let mut body = Map::new();
        let route = match method {
            ConnectMethod::Key { .. } => {
                body.insert("key".into(), json!(connection.key));
                format!("integration/{id}/connect/key")
            }
            ConnectMethod::Form { method_id, .. } => {
                body.insert("methodID".into(), json!(method_id));
                format!("integration/{id}/connect/external")
            }
        };
        if !connection.answer.is_empty() {
            body.insert("answer".into(), json!(connection.answer));
        }
        self.web_search_write(
            self.scoped(Method::POST, &route, directory)
                .json(&Value::Object(body)),
        )
        .await
    }

    /// Removes stored credentials one by one; the first failure stops.
    pub async fn remove_web_search_key(&self, ids: &[String]) -> Result<(), WebSearchError> {
        for id in ids {
            let route = format!("credential/{}", encode_directory(id));
            self.web_search_write(self.scoped(Method::DELETE, &route, None))
                .await?;
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn web_search_settings_selection_follows_the_config_key() {
        let read = |value: Value| WebSearchSelection::from_config(Some(&value));
        assert_eq!(
            WebSearchSelection::from_config(None),
            WebSearchSelection::Default
        );
        assert_eq!(read(json!(false)), WebSearchSelection::Off);
        assert_eq!(
            read(json!({"provider": "random"})),
            WebSearchSelection::Random
        );
        assert_eq!(
            read(json!({"provider": "exa"})),
            WebSearchSelection::Provider("exa".into())
        );
        assert_eq!(WebSearchSelection::Default.to_config(), Value::Null);
        assert_eq!(WebSearchSelection::Off.to_config(), json!(false));
        assert_eq!(WebSearchSelection::Random.to_config(), json!("random"));
    }

    #[test]
    fn web_search_settings_accounts_project_like_the_reference() {
        let integrations = vec![
            json!({"id": "exa", "methods": [{"type": "key"}, {"type": "env", "names": ["EXA_API_KEY"]}],
                   "connections": [{"type": "env", "name": "EXA_API_KEY"}]}),
            json!({"id": "tavily", "methods": [{"type": "key"}], "connections": [{"type": "credential", "id": "c1"}]}),
            json!({"id": "searx", "name": "SearXNG", "metadata": {"websearch": true},
                   "methods": [{"type": "external", "id": "url", "form": [
                       {"type": "string", "key": "url", "title": "Server URL", "format": "uri", "required": true},
                       {"type": "string", "key": "secret", "hidden": true}]}],
                   "connections": []}),
            json!({"id": "picky", "methods": [{"type": "key", "form": [{"type": "string", "key": "k", "options": [{}]}]}]}),
        ];
        let ids = vec![
            "exa".to_owned(),
            "tavily".to_owned(),
            "picky".to_owned(),
            "gone".to_owned(),
        ];
        let accounts = project_accounts(&integrations, &ids);
        assert_eq!(
            accounts.connectable,
            vec![WebSearchProvider {
                id: "searx".into(),
                name: "SearXNG".into()
            }]
        );
        assert_eq!(
            accounts.access["exa"].key,
            KeyStatus::Env {
                name: "EXA_API_KEY".into()
            }
        );
        assert_eq!(
            accounts.access["exa"].env_names,
            vec!["EXA_API_KEY".to_owned()]
        );
        assert_eq!(
            accounts.access["tavily"].key,
            KeyStatus::Stored {
                ids: vec!["c1".into()]
            }
        );
        assert_eq!(accounts.access["picky"].key, KeyStatus::Unsupported);
        assert_eq!(accounts.access["gone"].key, KeyStatus::Unsupported);
        let Some(ConnectMethod::Form { method_id, fields }) = &accounts.access["searx"].connect
        else {
            panic!("form method");
        };
        assert_eq!(method_id, "url");
        assert_eq!(fields.len(), 1, "hidden fields are left out");
        assert!(fields[0].required && fields[0].url);
    }

    #[test]
    fn web_search_settings_connection_debug_hides_the_key() {
        let connection = Connection {
            key: "sk-secret".into(),
            answer: BTreeMap::from([("url".into(), "https://example.test".into())]),
        };
        let debug = format!("{connection:?}");
        assert!(!debug.contains("sk-secret") && !debug.contains("example.test"));
    }
}
